import { randomUUID } from 'node:crypto'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest'
import { createExecutionContext } from 'mokelay-server-core/utils/execution-context'
import { executeFragmentCommand } from 'mokelay-server-core/utils/orchestration'
import { createLarkTestDatabase } from '../helpers/lark-postgres'
import { recordLarkEvidence } from '../helpers/lark-evidence'

let db: Awaited<ReturnType<typeof createLarkTestDatabase>>
beforeAll(async () => { db = await createLarkTestDatabase() }, 120000)
beforeEach(async () => { await db.admin`TRUNCATE feishu_admin.tenant CASCADE` })
afterEach(async () => {
  recordLarkEvidence('database', {
    members: await db.admin`SELECT tenant_id,id,display_name,row_version FROM feishu_admin.member ORDER BY id`,
    preferences: await db.admin`SELECT tenant_id,member_id,allow_requests FROM feishu_admin.ct_preferences ORDER BY id`,
  })
})
afterAll(async () => { if (db) await db.close() })
const e = (path: string) => ({ template: '{{' + path + '}}' })
const eq = (fieldName: string, fieldValue: unknown) => ({ group: false, fieldName, conditionType: 'EQ', fieldValue })
const fragment = (uuid: string, blocks: any[] = [], extra: any = {}) => ({ schemaVersion: 2, module: 'people', uuid, fragment: true, params: [], blocks: [{ uuid: 'starter', nextBlock: blocks[0]?.uuid ?? null }, ...blocks], response: { ok: true }, ...extra })
const call = (uuid: string, target: string, nextBlock: string | null = null) => ({ uuid, functionName: 'executeFragment', inputs: { fragmentUuid: target, params: {} }, outputs: ['result'], nextBlock })
const fail = { uuid: 'fail', functionName: 'assert', inputs: { condition: false, code: 'BLOCK_UNIQUE_CONFLICT', message: 'fixture rejection', statusCode: 409 }, nextBlock: null }

async function fixture() {
  async function person(name: string, tenant?: string) {
    const tenantId = tenant ?? (await db.admin`INSERT INTO feishu_admin.tenant(code,name) VALUES (${randomUUID()},${name}) RETURNING id`)[0]!.id as string
    const [member] = await db.admin`INSERT INTO feishu_admin.member(tenant_id,public_id,display_name,account_status) VALUES (${tenantId},${randomUUID()},${name},'active') RETURNING id,public_id`
    await db.admin`INSERT INTO feishu_admin.ct_preferences(tenant_id,member_id,public_id,allow_requests) VALUES (${tenantId},${member!.id},${randomUUID()},true)`
    return { tenant: tenantId, member: member!.id as string, publicId: member!.public_id as string }
  }
  const a = await person('A'), b = await person('B'), other = await person('Other B', b.tenant)
  const write = { uuid: 'write', functionName: 'update', inputs: { datasource: 'Lark', table: 'feishu_admin.member', fields: { display_name: 'Changed A' }, conditions: [eq('id', e('identity.memberId'))] }, outputs: ['affected'], nextBlock: 'scope' }
  const read = { uuid: 'members', functionName: 'page', inputs: { datasource: 'Lark', table: 'feishu_admin.member', fields: ['id', 'tenant_id', 'display_name'], conditions: [], orderBy: [{ fieldName: 'id', direction: 'ASC' }], page: 1, pageSize: 100 }, outputs: ['datas', 'total'], nextBlock: null }
  const childWrite = { uuid: 'peer', functionName: 'update', inputs: { datasource: 'Lark', table: 'feishu_admin.member', fields: { display_name: 'Changed B' }, conditions: [eq('id', e('subject.memberId'))] }, outputs: ['affected'], nextBlock: 'preferences' }
  const preferenceWrite = { uuid: 'preferences', functionName: 'update', inputs: { datasource: 'Lark', table: 'feishu_admin.ct_preferences', fields: { allow_requests: false }, conditions: [eq('member_id', e('subject.memberId'))] }, outputs: ['affected'], nextBlock: null }
  const apis: Record<string, any> = {
    root: fragment('root', [write, { ...call('scope', 'child', 'members'), inputs: { fragmentUuid: 'child', params: {}, writeScope: { fragmentUuid: 'proof', params: {} } } }, read], { transaction: { datasource: 'Lark' }, response: { child: e('blocks.scope.outputs.result'), actor: e('identity'), members: e('blocks.members.outputs.datas') } }),
    proof: fragment('proof', [], { response: { tenantId: b.tenant, memberId: b.member } }),
    child: fragment('child', [childWrite, preferenceWrite], { response: { actor: e('identity'), subject: e('subject'), memberAffected: e('blocks.peer.outputs.affected'), preferenceAffected: e('blocks.preferences.outputs.affected') } }),
  }
  const grant = { fragments: ['child'], blocks: ['read', 'page', 'update', 'assert', 'executeFragment'], datasources: { Lark: { read: ['feishu_admin.member', 'feishu_admin.ct_preferences'], write: ['feishu_admin.member', 'feishu_admin.ct_preferences'] } } }
  const policy = { blocks: ['read', 'page', 'update', 'assert', 'executeFragment'], modules: ['people'], writeScopes: { proof: grant }, datasources: { Lark: { read: ['feishu_admin.member', 'feishu_admin.ct_preferences'], write: ['feishu_admin.member', 'feishu_admin.ct_preferences', 'feishu_admin.tenant'] } } }
  const context = createExecutionContext({ principal: { tenantId: a.tenant, memberId: a.member, memberPublicId: a.publicId }, databaseScope: { authFlow: 'pre_auth' } })
  const options = { context, resolveCapabilities: () => policy, loadApiJson: async (id: string) => apis[id] }
  return { a, b, other, apis, grant, policy, options, write, childWrite, preferenceWrite, read, run: () => executeFragmentCommand({ fragmentUuid: 'root', params: {} }, options) }
}
async function names() { return await db.admin`SELECT display_name FROM feishu_admin.member ORDER BY id` }
async function preferences() { return await db.admin`SELECT allow_requests FROM feishu_admin.ct_preferences ORDER BY id` }
async function original() {
  expect(await names()).toEqual([{ display_name: 'A' }, { display_name: 'B' }, { display_name: 'Other B' }])
  expect(await preferences()).toEqual([{ allow_requests: true }, { allow_requests: true }, { allow_requests: true }])
}

it('LARK-MYSQL-WRITE-SCOPE-001: commits both tenants and only the approved private owner without impersonating the peer', async () => {
  const f = await fixture(), result: any = (await f.run()).data
  expect(result.child).toEqual({ actor: f.options.context.principal, subject: { tenantId: f.b.tenant, memberId: f.b.member }, memberAffected: 1, preferenceAffected: 1 })
  expect(result.actor).toEqual(f.options.context.principal)
  expect(result.members).toEqual([{ id: f.a.member, tenant_id: f.a.tenant, display_name: 'Changed A' }])
  expect(await names()).toEqual([{ display_name: 'Changed A' }, { display_name: 'Changed B' }, { display_name: 'Other B' }])
  expect(await preferences()).toEqual([{ allow_requests: true }, { allow_requests: false }, { allow_requests: true }])
  expect(f.options.context.databaseScope).toEqual({ authFlow: 'pre_auth' })
})

it('LARK-MYSQL-WRITE-SCOPE-002: a business failure after both writes rolls back both tenants and peer-private data', async () => {
  const f = await fixture()
  f.apis.root.blocks[3].nextBlock = 'fail'; f.apis.root.blocks.push(fail)
  await expect(f.run()).rejects.toMatchObject({ data: { code: 'BLOCK_UNIQUE_CONFLICT' } })
  await original()
})

it('LARK-MYSQL-WRITE-SCOPE-003: a child SAVEPOINT rolls back peer writes while the restored actor error branch commits', async () => {
  const f = await fixture()
  f.apis.child.transaction = { datasource: 'Lark', mode: 'savepoint' }
  f.apis.child.blocks[2].nextBlock = 'fail'; f.apis.child.blocks.push(fail)
  f.apis.root.blocks[2].errorNextBlock = 'members'
  f.apis.root.response = { actor: e('identity'), members: e('blocks.members.outputs.datas') }
  expect((await f.run()).data).toEqual({ actor: f.options.context.principal, members: [{ id: f.a.member, tenant_id: f.a.tenant, display_name: 'Changed A' }] })
  expect(await names()).toEqual([{ display_name: 'Changed A' }, { display_name: 'B' }, { display_name: 'Other B' }])
  expect(await preferences()).toEqual([{ allow_requests: true }, { allow_requests: true }, { allow_requests: true }])
})

it('LARK-MYSQL-WRITE-SCOPE-004: an actual SQL failure rolls back both owners and connection reuse retains each caller tenant', async () => {
  const f = await fixture()
  f.apis.child.blocks[2].nextBlock = 'bad'
  f.apis.child.blocks.push({ uuid: 'bad', functionName: 'read', inputs: { datasource: 'Lark', table: 'feishu_admin.member', fields: ['no_such_column'], conditions: [] }, outputs: ['data'], nextBlock: null })
  await expect(f.run()).rejects.toBeDefined(); await original()
  const ordinary = fragment('ordinary', [f.read], { transaction: { datasource: 'Lark' }, response: { rows: e('blocks.members.outputs.datas') } })
  for (const person of [f.a, f.b, f.a]) {
    const result = (await executeFragmentCommand({ fragmentUuid: 'ordinary', params: {} }, { ...f.options, context: createExecutionContext({ principal: { tenantId: person.tenant, memberId: person.member } }), loadApiJson: async () => ordinary })).data
    const expected = person === f.a ? [{ id: f.a.member, tenant_id: f.a.tenant, display_name: 'A' }] : [{ id: f.b.member, tenant_id: f.b.tenant, display_name: 'B' }, { id: f.other.member, tenant_id: f.b.tenant, display_name: 'Other B' }]
    expect(result).toEqual({ rows: expected })
  }
})

it('LARK-MYSQL-WRITE-SCOPE-005: a table outside the scope grant is denied before the earlier caller write', async () => {
  const f = await fixture()
  f.apis.child = fragment('child', [{ ...f.childWrite, nextBlock: null, inputs: { ...f.childWrite.inputs, table: 'feishu_admin.tenant', fields: { name: 'forbidden' } } }])
  await expect(f.run()).rejects.toMatchObject({ data: { code: 'RUNTIME_CAPABILITY_DENIED' } }); await original()
  expect(await db.admin`SELECT name FROM feishu_admin.tenant ORDER BY id`).toEqual([{ name: 'A' }, { name: 'B' }])
})

it('LARK-MYSQL-WRITE-SCOPE-006: the current proof is revalidated under the actor and a stale proof rolls back prior work', async () => {
  const f = await fixture()
  f.apis.proof = fragment('proof', [{ uuid: 'proof_state', functionName: 'read', inputs: { datasource: 'Lark', table: 'feishu_admin.ct_preferences', fields: ['allow_requests'], conditions: [eq('member_id', e('identity.memberId'))] }, outputs: ['data'], nextBlock: 'fail' }, { ...fail, inputs: { ...fail.inputs, condition: e('blocks.proof_state.outputs.data.allow_requests') } }], { response: { tenantId: f.b.tenant, memberId: f.b.member } })
  await db.admin`UPDATE feishu_admin.ct_preferences SET allow_requests=false WHERE member_id=${f.a.member}`
  await expect(f.run()).rejects.toMatchObject({ data: { code: 'BLOCK_UNIQUE_CONFLICT' } })
  expect(await names()).toEqual([{ display_name: 'A' }, { display_name: 'B' }, { display_name: 'Other B' }])
  expect(await preferences()).toEqual([{ allow_requests: false }, { allow_requests: true }, { allow_requests: true }])
})

it('LARK-MYSQL-WRITE-SCOPE-007: subject RLS cannot update a caller tenant row or another private owner within the peer tenant', async () => {
  const f = await fixture()
  f.apis.child.blocks[1].inputs.conditions = [eq('id', f.a.member)]
  f.apis.child.blocks[2].inputs.conditions = [eq('member_id', f.other.member)]
  const result: any = (await f.run()).data
  expect(result.child).toEqual({ actor: f.options.context.principal, subject: { tenantId: f.b.tenant, memberId: f.b.member }, memberAffected: 0, preferenceAffected: 0 })
  expect(await names()).toEqual([{ display_name: 'Changed A' }, { display_name: 'B' }, { display_name: 'Other B' }])
  expect(await preferences()).toEqual([{ allow_requests: true }, { allow_requests: true }, { allow_requests: true }])
})

it('LARK-MYSQL-WRITE-SCOPE-008: a SQL failure recovered by SAVEPOINT restores actor scope for a following private write', async () => {
  const f = await fixture()
  f.apis.child.transaction = { datasource: 'Lark', mode: 'savepoint' }
  f.apis.child.blocks[2].nextBlock = 'bad'
  f.apis.child.blocks.push({ uuid: 'bad', functionName: 'read', inputs: { datasource: 'Lark', table: 'feishu_admin.member', fields: ['no_such_column'], conditions: [] }, outputs: ['data'], nextBlock: null })
  f.apis.root.blocks[2].errorNextBlock = 'actor_preferences'
  f.apis.root.blocks.push({ ...f.preferenceWrite, uuid: 'actor_preferences', inputs: { ...f.preferenceWrite.inputs, conditions: [eq('member_id', e('identity.memberId'))] }, nextBlock: 'members' })
  f.apis.root.response = { rows: e('blocks.members.outputs.datas'), changed: e('blocks.actor_preferences.outputs.affected') }
  expect((await f.run()).data).toEqual({ rows: [{ id: f.a.member, tenant_id: f.a.tenant, display_name: 'Changed A' }], changed: 1 })
  expect(await names()).toEqual([{ display_name: 'Changed A' }, { display_name: 'B' }, { display_name: 'Other B' }])
  expect(await preferences()).toEqual([{ allow_requests: false }, { allow_requests: true }, { allow_requests: true }])
})

import { randomUUID } from 'node:crypto'
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest'
import { createExecutionContext } from 'mokelay-server-core/utils/execution-context'
import { executeFragmentCommand } from 'mokelay-server-core/utils/orchestration'
import { createLarkMysqlTestDatabase } from '../helpers/lark-mysql'
import { recordLarkEvidence } from '../helpers/lark-evidence'

let database: Awaited<ReturnType<typeof createLarkMysqlTestDatabase>>
beforeAll(async () => { database = await createLarkMysqlTestDatabase() }, 120_000)
afterAll(async () => { await database?.close() })
afterEach(async () => {
  if (database) recordLarkEvidence('database', { members: await database.admin`SELECT id,tenant_id,display_name FROM feishu_admin.member ORDER BY id` })
})
const expr = (path: string) => ({ template: '{{' + path + '}}' })
const service = { id: 'test-scanner', authentication: 'mtls' as const, binding: 'test.scan', providers: [] }
const fragment = (uuid: string, blocks: any[] = [], extra: Record<string, unknown> = {}) => ({ schemaVersion: 2, uuid, module: 'sample', fragment: true, params: [],
  blocks: [{ uuid: 'starter', nextBlock: blocks[0]?.uuid ?? null }, ...blocks], response: { ok: true }, ...extra })
const read = { uuid: 'rows', functionName: 'page', inputs: { datasource: 'Lark', table: 'feishu_admin.member',
  fields: ['id','tenant_id','display_name'], conditions: [], page: 1, pageSize: 100 }, outputs: ['datas','total'], nextBlock: null }
async function fixture() {
  async function person(name: string) {
    const [tenant] = await database.admin`INSERT INTO feishu_admin.tenant(code,name) VALUES(${randomUUID()},${name}) RETURNING id`
    const [member] = await database.admin`INSERT INTO feishu_admin.member(tenant_id,public_id,display_name,account_status)
      VALUES(${tenant!.id},${randomUUID()},${name},'active') RETURNING id,public_id`
    return { tenantId: String(tenant!.id), memberId: String(member!.id), publicId: String(member!.public_id), name }
  }
  const a = await person('Actor ' + randomUUID()), b = await person('Target ' + randomUUID())
  const apis: Record<string, any> = {
    root: fragment('root', [{ uuid: 'routed', functionName: 'executeFragment',
      inputs: { fragmentUuid: 'child', params: {}, routing: { fragmentUuid: 'route', params: {} } }, outputs: ['result'], nextBlock: 'rows' }, read],
      { transaction: { datasource: 'Lark' }, response: { child: expr('blocks.routed.outputs.result'), parent: expr('blocks.rows.outputs.datas'), service: expr('service') } }),
    route: fragment('route', [], { response: { tenantId: b.tenantId } }),
    child: fragment('child', [read], { response: { rows: expr('blocks.rows.outputs.datas'), service: expr('service') } }),
  }
  const policy = { blocks: ['executeFragment','page','update','assert'], modules: ['sample'], routingFragments: ['route'],
    datasources: { Lark: { read: ['feishu_admin.member'], write: ['feishu_admin.member'] } } }
  const context = createExecutionContext({ entrypoint: 'http', service, databaseScope: { service: 'mtls', routingTenantId: a.tenantId } })
  const options = { context, resolveCapabilities: () => policy, loadApiJson: async (id: string) => apis[id] }
  const snapshot = () => database.admin`SELECT id,tenant_id,display_name FROM feishu_admin.member WHERE id IN (${a.memberId},${b.memberId}) ORDER BY id`
  return { a, b, apis, policy, options, snapshot, run: () => executeFragmentCommand({ fragmentUuid: 'root', params: {} }, options) }
}

it('LARK-MYSQL-SERVICE-ROUTE-001: a host service reads only the approved child partition and restores its caller partition', async () => {
  const f = await fixture()
  const result = (await f.run()).data
  const a = { id: f.a.memberId, tenant_id: f.a.tenantId, display_name: f.a.name }, b = { id: f.b.memberId, tenant_id: f.b.tenantId, display_name: f.b.name }
  expect(result).toEqual({ child: { rows: [b], service }, parent: [a], service })
  expect(f.options.context.principal).toBeUndefined()
  expect(f.options.context.databaseScope?.routingTenantId).toBe(f.a.tenantId)
  expect(await f.snapshot()).toEqual([a,b])
  const ordinary = fragment('ordinary', [read], { transaction: { datasource: 'Lark' }, response: { rows: expr('blocks.rows.outputs.datas') } })
  for (const person of [f.b, f.a, f.b]) {
    const context = createExecutionContext({ entrypoint: 'internal', principal: { tenantId: person.tenantId } })
    expect((await executeFragmentCommand({ fragmentUuid: 'ordinary', params: {} }, { ...f.options, context, loadApiJson: async () => ordinary })).data)
      .toEqual({ rows: [person === f.a ? a : b] })
  }
})

it('LARK-MYSQL-SERVICE-ROUTE-002: a failed child SAVEPOINT rolls back child data and restores scope before the parent error branch writes', async () => {
  const f = await fixture()
  const update = (uuid: string, id: string, name: string, nextBlock: string | null) => ({ uuid, functionName: 'update', inputs: { datasource: 'Lark', table: 'feishu_admin.member', fields: { display_name: name },
    conditions: [{ group: false, fieldName: 'id', conditionType: 'EQ', fieldValue: id }] }, outputs: ['affected'], nextBlock })
  f.apis.child = fragment('child', [update('write', f.b.memberId, 'must roll back', 'fail'),
    { uuid: 'fail', functionName: 'assert', inputs: { condition: false, code: 'BLOCK_UNIQUE_CONFLICT', message: 'controlled failure' }, nextBlock: null }], { transaction: { datasource: 'Lark', mode: 'savepoint' } })
  f.apis.root.blocks[1].errorNextBlock = 'parent_write'
  f.apis.root.blocks.push(update('parent_write', f.a.memberId, 'parent committed', 'rows'))
  f.apis.root.response = { parent: expr('blocks.rows.outputs.datas'), service: expr('service') }
  expect((await f.run()).data).toEqual({ parent: [{ id: f.a.memberId, tenant_id: f.a.tenantId, display_name: 'parent committed' }], service })
  expect(await f.snapshot()).toEqual([{ id: f.a.memberId, tenant_id: f.a.tenantId, display_name: 'parent committed' }, { id: f.b.memberId, tenant_id: f.b.tenantId, display_name: f.b.name }])
})

it('LARK-MYSQL-SERVICE-ROUTE-003: unapproved or mutating routing proofs cannot write either tenant', async () => {
  const f = await fixture(), before = await f.snapshot()
  f.policy.routingFragments = []
  await expect(f.run()).rejects.toMatchObject({ data: { code: 'RUNTIME_CAPABILITY_DENIED' } })
  expect(await f.snapshot()).toEqual(before)
  f.policy.routingFragments = ['route']
  f.apis.route = fragment('route', [{ uuid: 'write', functionName: 'update', inputs: { datasource: 'Lark', table: 'feishu_admin.member', fields: { display_name: 'forged' },
    conditions: [{ group: false, fieldName: 'id', conditionType: 'EQ', fieldValue: f.a.memberId }] }, nextBlock: null }], { response: { tenantId: f.b.tenantId } })
  await expect(f.run()).rejects.toMatchObject({ data: { code: 'RUNTIME_CAPABILITY_DENIED' } })
  expect(await f.snapshot()).toEqual(before)
})

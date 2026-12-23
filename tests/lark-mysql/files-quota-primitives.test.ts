import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest'
import { executeFragmentCommand } from 'mokelay-server-core/utils/orchestration'
import { createExecutionContext } from 'mokelay-server-core/utils/execution-context'
import { createLarkMysqlTestDatabase } from '../helpers/lark-mysql'
import { recordLarkEvidence } from '../helpers/lark-evidence'

// Internal quota DSL acceptance only. Public Files API/WS/Job acceptance is
// recorded separately after their authenticated complete flows are integrated.
let db: Awaited<ReturnType<typeof createLarkMysqlTestDatabase>>
const sqlDate = (value: string) => value.replace('T', ' ').replace('Z', '')
const AT = '2026-12-04T10:00:00.000Z', EXPIRY = '2026-12-05T10:00:00.000Z'
const errors = Object.fromEntries(['VALIDATION','QUOTA_RULE_AMBIGUOUS','POLICY_UNAVAILABLE','IDEMPOTENCY_CONFLICT','QUOTA_EXCEEDED','UPLOAD_EXPIRED','VERSION_CONFLICT','FILE_UNAVAILABLE','FILE_NOT_READY','ACCOUNT_OUTSIDE_PROOF'].map(code => [code, { statusCode: 409, message: code }]))
const tables = ['tenant','member','department','member_department','scope_set','scope_member','scope_group','scope_department','user_group','user_group_member','quota_rule','quota_reservation','stored_object','managed_resource','file_upload','file_reference'].map(name => 'feishu_admin.' + name)
beforeAll(async () => { db = await createLarkMysqlTestDatabase() }, 120000)
afterAll(async () => { await db?.close() })
async function snapshot() { return {
  reservations: await db.admin`SELECT id,tenant_id,quota_rule_id,stored_object_id,quota_code_snapshot,period_snapshot,member_id,idempotency_key,window_start,quantity,status,expires_at FROM feishu_admin.quota_reservation ORDER BY id`,
  objects: await db.admin`SELECT id,tenant_id,public_id,resource_id,size_bytes,object_state,bytes_committed_at FROM feishu_admin.stored_object ORDER BY id`,
  rules: await db.admin`SELECT id,tenant_id,scope_id,member_id,quota_code,period,limit_value,priority,enabled FROM feishu_admin.quota_rule ORDER BY id`,
} }
afterEach(async () => { recordLarkEvidence('database', { scope: 'Internal Files quota DSL; no public API acceptance', ...await snapshot() }) })
type Owner = { tenant: string; member: string; scope: string }
async function owner(): Promise<Owner> {
  const [t] = await db.admin`INSERT INTO feishu_admin.tenant(code,name) VALUES (${randomUUID()},'Quota fixture') RETURNING id`
  const [m] = await db.admin`INSERT INTO feishu_admin.member(tenant_id,public_id,display_name,account_status) VALUES (${t!.id},${randomUUID()},'Quota owner','active') RETURNING id`
  const [s] = await db.admin`INSERT INTO feishu_admin.scope_set(tenant_id,name,base_mode) VALUES (${t!.id},'Quota shared pool','all') RETURNING id`
  return { tenant: String(t!.id), member: String(m!.id), scope: String(s!.id) }
}
async function rule(o: Owner, limit = '100', period = 'total', options: { member?: string; priority?: number; code?: string; scope?: string; enforcement?: string } = {}) {
  const [r] = await db.admin`INSERT INTO feishu_admin.quota_rule(tenant_id,scope_id,member_id,quota_code,period,limit_value,priority,enforcement) VALUES (${o.tenant},${options.scope ?? o.scope},${options.member ?? null},${options.code ?? 'storage.bytes'},${period},${limit},${options.priority ?? 100},${options.enforcement ?? 'block'}) RETURNING id`
  return String(r!.id)
}
async function object(o: Owner, size = '0', options: { state?: string; committed?: string | null; resourceState?: string; purpose?: string; expected?: string } = {}) {
  const [r] = await db.admin`INSERT INTO feishu_admin.managed_resource(tenant_id,kind,external_key,title,owner_member_id,size_bytes,status) VALUES (${o.tenant},'file',${randomUUID()},'Quota object',${o.member},${size},${options.resourceState ?? 'active'}) RETURNING id`
  const publicId = randomUUID(), [s] = await db.admin`INSERT INTO feishu_admin.stored_object(tenant_id,public_id,resource_id,provider,bucket,object_key,content_type,size_bytes,object_state,scan_state,bytes_committed_at) VALUES (${o.tenant},${publicId},${r!.id},'s3','quota-tests',${randomUUID()},'application/octet-stream',${size},${options.state ?? 'uploading'},${options.state === 'ready' ? 'clean' : 'pending'},${options.committed ? sqlDate(options.committed) : null}) RETURNING id`
  await db.admin`INSERT INTO feishu_admin.file_upload(tenant_id,stored_object_id,uploader_tenant_id,uploader_member_id,purpose,expected_bytes,expected_sha256,state,expires_at,idempotency_key,request_hash) VALUES (${o.tenant},${s!.id},${o.tenant},${o.member},${options.purpose ?? 'organization_import'},${options.expected ?? size},${'a'.repeat(64)},'issued',${sqlDate(EXPIRY)},${randomUUID()},${'a'.repeat(64)})`
  return { id: String(s!.id), publicId, resource: String(r!.id) }
}
async function run(o: Owner, command: string, params: Record<string, unknown>, failAfter = false, physical?: { objectId: string; bytes: string; at: string }) {
  const uuid = 'platformadministration__file_quota_' + command, root = { schemaVersion: 2, module: 'files', uuid: 'files__quota_test', fragment: true, params: [], transaction: { datasource: 'Lark', isolationLevel: 'read committed', retries: 0 }, blocks: [
    { uuid: 'starter', nextBlock: physical ? 'physical' : 'command' },
    ...(physical ? [{ uuid: 'physical', functionName: 'update', inputs: { datasource: 'Lark', table: 'feishu_admin.stored_object', fields: { size_bytes: physical.bytes, bytes_committed_at: physical.at, object_state: 'processing' }, conditions: [{ group: false, fieldName: 'public_id', conditionType: 'EQ', fieldValue: physical.objectId }] }, outputs: ['affected'], nextBlock: 'command' }] : []),
    { uuid: 'command', functionName: 'executeFragment', inputs: { fragmentUuid: uuid, params }, outputs: ['result'], nextBlock: failAfter ? 'fail' : null },
    ...(failAfter ? [{ uuid: 'fail', functionName: 'assert', inputs: { condition: false, code: 'FILE_UNAVAILABLE' }, outputs: [], nextBlock: null }] : []),
  ], response: { template: '{{blocks.command.outputs.result}}' } }
  const result = await executeFragmentCommand({ fragmentUuid: root.uuid, params: {} }, {
    context: createExecutionContext({ entrypoint: 'internal', releaseId: 'files-quota-candidate', principal: { tenantId: o.tenant, memberId: o.member } }),
    loadApiJson: async id => {
      if (id === root.uuid) return root
      return JSON.parse(await readFile(resolve('server/assets/lark/apis/fragment', id + '.json'), 'utf8'))
    }, limits: { maxDepth: 40, maxSteps: 100000, maxItems: 1000 },
    resolveCapabilities: module => ({ errors, blocks: ['read','page','treeQuery','create','update','aggregate','executeFragment','assert'], modules: ['files','organization','platformadministration'], datasources: { Lark: { read: tables, write: (module === 'files' ? ['stored_object'] : module === 'platformadministration' ? ['quota_rule','quota_reservation'] : module === 'organization' ? ['tenant'] : []).map(name => 'feishu_admin.' + name) } } }),
  })
  return result.data
}
function reservations(result: Record<string, unknown>) {
  expect(result.reservations).toEqual(expect.any(Array))
  return result.reservations as { reservation_id: string | null; rule_id: string | null; exceeded: boolean }[]
}
const hold = (o: Owner, id: string, obj: string, quantity: string, extra = {}) => ({ tenant_id: o.tenant, rule_id: id, member_id: o.member, object_id: obj, quantity, used_bytes: '0', held_bytes: '0', at: AT, expires_at: EXPIRY, ...extra })
const reserve = (o: Owner, obj: string, quantity: string) => ({ tenant_id: o.tenant, member_id: o.member, object_id: obj, quota_code: 'storage.bytes', quantity, at: AT, expires_at: EXPIRY })
const meter = (o: Owner, id: string, at = AT) => run(o, 'meter', { rule_id: id, exclude_object_id: null, at })

it('FILES-QUOTA-001: capacity preserves values above JS safe integers and fractional limits; zero blocks, alert reports exceedance', async () => {
  const o = await owner(), base = { used_bytes: '9007199254740993', held_bytes: '1', quantity: '1', limit_value: '9007199254740994.999999', enforcement: 'block' }, before = await snapshot()
  expect(await run(o, 'capacity', base)).toEqual({ total_bytes: '9007199254740995', limit_value: base.limit_value, allowed: false, exceeded: true })
  expect(await run(o, 'capacity', { ...base, quantity: '0' })).toMatchObject({ total_bytes: '9007199254740994', allowed: true, exceeded: false })
  expect(await run(o, 'capacity', { ...base, enforcement: 'alert' })).toMatchObject({ allowed: true, exceeded: true })
  expect(await run(o, 'capacity', { used_bytes: '0', held_bytes: '0', quantity: '0', limit_value: '0', enforcement: 'block' })).toMatchObject({ allowed: false, exceeded: true })
  expect(await snapshot()).toEqual(before)
})

it('FILES-QUOTA-002: member rules override shared scope; scope exclusion and equal-priority ambiguity are enforced', async () => {
  const o = await owner(), global = await rule(o, '100'), personal = await rule(o, '20', 'total', { member: o.member, priority: 500 })
  const params = { tenant_id: o.tenant, member_id: o.member, quota_code: 'storage.bytes', period: 'total' }
  expect((await run(o, 'select', params)).rule).toMatchObject({ id: personal, limit_value: '20.000000' })
  await db.admin`UPDATE feishu_admin.quota_rule SET enabled=false WHERE id=${personal}`
  expect((await run(o, 'select', params)).rule).toMatchObject({ id: global })
  await rule(o, '30')
  const before = await snapshot(); await expect(run(o, 'select', params)).rejects.toMatchObject({ data: { code: 'QUOTA_RULE_AMBIGUOUS' } }); expect(await snapshot()).toEqual(before)
  await db.admin`INSERT INTO feishu_admin.scope_member(tenant_id,scope_id,target_id,effect) VALUES (${o.tenant},${o.scope},${o.member},'exclude')`
  expect(await run(o, 'select', params)).toEqual({ rule: null })
})

it('FILES-QUOTA-003: shared pool includes other members, trash and pre-rule objects; metadata references cannot multiply physical bytes', async () => {
  const o = await owner(), [m] = await db.admin`INSERT INTO feishu_admin.member(tenant_id,public_id,display_name) VALUES (${o.tenant},${randomUUID()},'Other pool member') RETURNING id`
  const peer = { ...o, member: String(m!.id) }, first = await object(o, '30', { committed: AT, state: 'ready', resourceState: 'trashed', purpose: 'docs' })
  await object(peer, '25', { committed: AT, state: 'ready' }); await object(o, '7', { committed: AT, state: 'purged' })
  for (let i = 0; i < 2; i++) await db.admin`INSERT INTO feishu_admin.file_reference(tenant_id,stored_object_id,resource_kind,resource_public_id,binding_public_id) VALUES (${o.tenant},${first.id},'doc',${randomUUID()},${randomUUID()})`
  const id = await rule(o, '60'), doc = await rule(o, '50', 'total', { code: 'docs.bytes' })
  expect(await meter(o, id)).toEqual({ used_bytes: '55', held_bytes: '0', window_start: '1970-01-01T00:00:00.000Z' })
  expect((await meter(o, doc)).used_bytes).toBe('30')
  const pending = await object(o, '0', { expected: '6' }), before = await snapshot()
  await expect(run(o, 'reserve', reserve(o, pending.publicId, '6'))).rejects.toMatchObject({ data: { code: 'QUOTA_EXCEEDED' } }); expect(await snapshot()).toEqual(before)
})

it('FILES-QUOTA-004: immutable object ledger replays across winning-rule changes; wrong quantity, lowered limit and parent failure leave exact rows unchanged', async () => {
  const o = await owner(), old = await rule(o), obj = await object(o, '0', { expected: '40' })
  const one = await run(o, 'reserve', reserve(o, obj.publicId, '40')), reservation = String(reservations(one)[0]!.reservation_id)
  expect((await snapshot()).reservations.filter(r => r.tenant_id === o.tenant)).toMatchObject([{ id: reservation, quota_rule_id: old, stored_object_id: obj.id, quota_code_snapshot: 'storage.bytes', period_snapshot: 'total', quantity: '40.000000', status: 'held' }])
  const newer = await rule(o, '100', 'total', { priority: 1 }); expect(reservations(await run(o, 'reserve', reserve(o, obj.publicId, '40')))[0]).toMatchObject({ reservation_id: reservation, rule_id: newer })
  const before = await snapshot(); await expect(run(o, 'reserve', reserve(o, obj.publicId, '41'))).rejects.toMatchObject({ data: { code: 'IDEMPOTENCY_CONFLICT' } }); expect(await snapshot()).toEqual(before)
  await db.admin`UPDATE feishu_admin.quota_rule SET limit_value='39' WHERE id=${newer}`
  const lowered = await snapshot(); await expect(run(o, 'reserve', reserve(o, obj.publicId, '40'))).rejects.toMatchObject({ data: { code: 'QUOTA_EXCEEDED' } }); expect(await snapshot()).toEqual(lowered)
  await db.admin`UPDATE feishu_admin.quota_rule SET limit_value='100' WHERE id=${newer}`
  const other = await object(o, '0', { expected: '5' }), rollback = await snapshot(); await expect(run(o, 'reserve', reserve(o, other.publicId, '5'), true)).rejects.toMatchObject({ data: { code: 'FILE_UNAVAILABLE' } }); expect(await snapshot()).toEqual(rollback)
})

it('FILES-QUOTA-005: commit replaces held once; total releases only after physical purge while monthly cumulative use survives purge and resets next month', async () => {
  const o = await owner(), total = await rule(o), month = await rule(o, '100', 'month'), obj = await object(o, '0', { expected: '20' }), result = await run(o, 'reserve', reserve(o, obj.publicId, '20'))
  const ids = [reservations(result)[0]!.reservation_id, reservations(result)[2]!.reservation_id].map(String)
  expect((await meter(o, total)).held_bytes).toBe('20'); expect((await meter(o, month)).held_bytes).toBe('20')
  await db.admin`UPDATE feishu_admin.stored_object SET size_bytes=20,bytes_committed_at=${sqlDate(AT)},object_state='ready',scan_state='clean' WHERE id=${obj.id}`
  for (const id of ids) {
    expect(await run(o, 'commit', { tenant_id: o.tenant, reservation_id: id, object_id: obj.publicId, quantity: '20', at: AT })).toEqual({ committed: true, replay: false })
    expect(await run(o, 'commit', { tenant_id: o.tenant, reservation_id: id, object_id: obj.publicId, quantity: '20', at: AT })).toEqual({ committed: true, replay: true })
  }
  expect((await meter(o, total)).used_bytes).toBe('20'); expect((await meter(o, total)).held_bytes).toBe('0')
  await expect(run(o, 'release', { tenant_id: o.tenant, reservation_id: ids[0], object_id: obj.publicId, reason: 'purged', at: AT })).rejects.toMatchObject({ data: { code: 'FILE_NOT_READY' } })
  await db.admin`UPDATE feishu_admin.stored_object SET object_state='purged' WHERE id=${obj.id}`
  expect(await run(o, 'release', { tenant_id: o.tenant, reservation_id: ids[0], object_id: obj.publicId, reason: 'purged', at: AT })).toEqual({ changed: true })
  expect(await run(o, 'release', { tenant_id: o.tenant, reservation_id: ids[1], object_id: obj.publicId, reason: 'purged', at: AT })).toEqual({ changed: false })
  expect((await meter(o, total)).used_bytes).toBe('0'); expect((await meter(o, month)).used_bytes).toBe('20'); expect((await meter(o, month, '2027-01-01T00:00:00.000Z')).used_bytes).toBe('0')
  expect((await snapshot()).reservations.filter(r => ids.includes(String(r.id))).map(r => r.status)).toEqual(['released','committed'])
})

it('FILES-QUOTA-006: cancellation and expiry release only held bytes; unknown legacy held remain charged and period without trusted byte timestamp fails closed', async () => {
  const o = await owner(), id = await rule(o), obj = await object(o, '0', { expected: '10' }), held = await run(o, 'hold', hold(o, id, obj.publicId, '10')), rid = String(held.reservation_id)
  const before = await snapshot(); await expect(run(o, 'release', { tenant_id: o.tenant, reservation_id: rid, object_id: obj.publicId, reason: 'expired', at: AT })).rejects.toMatchObject({ data: { code: 'VALIDATION' } }); expect(await snapshot()).toEqual(before)
  expect(await run(o, 'release', { tenant_id: o.tenant, reservation_id: rid, object_id: obj.publicId, reason: 'cancelled', at: AT })).toEqual({ changed: true })
  expect(await run(o, 'release', { tenant_id: o.tenant, reservation_id: rid, object_id: obj.publicId, reason: 'cancelled', at: AT })).toEqual({ changed: false })
  await db.admin`INSERT INTO feishu_admin.quota_reservation(tenant_id,quota_rule_id,idempotency_key,window_start,quantity,expires_at) VALUES (${o.tenant},${id},${randomUUID()},'1970-01-01 00:00:00','7',${sqlDate(EXPIRY)})`
  expect((await meter(o, id)).held_bytes).toBe('7')
  const month = await rule(o, '100', 'month'); await object(o, '3', { state: 'ready' })
  await expect(meter(o, month)).rejects.toMatchObject({ data: { code: 'POLICY_UNAVAILABLE' } })
})

it('FILES-QUOTA-007: concurrent reservations serialize the shared pool and restricted identities cannot write another tenant ledger', async () => {
  const o = await owner(), id = await rule(o, '60'), first = await object(o, '0', { expected: '40' }), second = await object(o, '0', { expected: '40' })
  const results = await Promise.allSettled([run(o, 'reserve', reserve(o, first.publicId, '40')), run(o, 'reserve', reserve(o, second.publicId, '40'))])
  expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1)
  expect(results.find(r => r.status === 'rejected')).toMatchObject({ reason: { data: { code: 'QUOTA_EXCEEDED' } } })
  expect((await meter(o, id)).held_bytes).toBe('40')
  const peer = await owner(), peerRule = await rule(peer), peerObject = await object(peer, '0', { expected: '1' }), before = await snapshot()
  await expect(run(o, 'hold', hold(peer, peerRule, peerObject.publicId, '1'))).rejects.toThrow(); expect(await snapshot()).toEqual(before)
  expect((await snapshot()).reservations.filter(r => r.tenant_id === o.tenant)).toHaveLength(1)
})

it('FILES-QUOTA-008: EXISTS sums more than 1000 physical objects completely and tenant-bound references cannot import another tenant bytes', async () => {
  const o = await owner(), ruleId = await rule(o, '20000'), prefix = 'quota-many-' + randomUUID()
  for (let offset = 0; offset < 1005; offset += 200) {
    const rows = Array.from({ length: Math.min(200, 1005 - offset) }, (_, i) => [o.tenant, prefix + '-' + (offset + i), o.member])
    await db.admin.unsafe('INSERT INTO feishu_admin.managed_resource(tenant_id,kind,external_key,title,owner_member_id) VALUES ' + rows.map(() => "(?,'file',?,'Bulk quota object',?)").join(','), rows.flat())
  }
  await db.admin`INSERT INTO feishu_admin.stored_object(tenant_id,resource_id,provider,bucket,object_key,content_type,size_bytes,object_state,scan_state,bytes_committed_at) SELECT tenant_id,id,'s3','quota-many',external_key,'application/octet-stream',7,'ready','clean',${sqlDate(AT)} FROM feishu_admin.managed_resource WHERE tenant_id=${o.tenant}`
  expect(await meter(o, ruleId)).toEqual({ used_bytes: '7035', held_bytes: '0', window_start: '1970-01-01T00:00:00.000Z' })
  const [count] = await db.admin`SELECT COUNT(*) AS n,CAST(SUM(size_bytes) AS CHAR) AS bytes FROM feishu_admin.stored_object WHERE tenant_id=${o.tenant}`
  expect(Number(count!.n)).toBe(1005); expect(count!.bytes).toBe('7035')
  const peer = await owner(), other = await object(peer, '900', { committed: AT, state: 'ready', purpose: 'docs' }), before = await snapshot()
  await expect(db.admin`INSERT INTO feishu_admin.quota_reservation(tenant_id,quota_rule_id,stored_object_id,quota_code_snapshot,period_snapshot,idempotency_key,window_start,quantity,expires_at) VALUES (${o.tenant},${ruleId},${other.id},'storage.bytes','total',${randomUUID()},'1970-01-01','900',${sqlDate(EXPIRY)})`).rejects.toThrow()
  expect(await snapshot()).toEqual(before); expect((await meter(o, ruleId)).used_bytes).toBe('7035')
}, 45000)

it('FILES-QUOTA-009: physical ownership transfer moves both current storage and monthly ledger into the new owner current scope without rewriting history', async () => {
  const o = await owner(), [m] = await db.admin`INSERT INTO feishu_admin.member(tenant_id,public_id,display_name) VALUES (${o.tenant},${randomUUID()},'Transfer recipient') RETURNING id`, peer = { ...o, member: String(m!.id) }
  const ownTotal = await rule(o, '100', 'total', { member: o.member }), ownMonth = await rule(o, '100', 'month', { member: o.member })
  const peerTotal = await rule(o, '100', 'total', { member: peer.member }), peerMonth = await rule(o, '100', 'month', { member: peer.member })
  const obj = await object(o, '0', { expected: '20' }), result = await run(o, 'reserve', reserve(o, obj.publicId, '20')), ids = [reservations(result)[0]!.reservation_id, reservations(result)[2]!.reservation_id].map(String)
  await db.admin`UPDATE feishu_admin.stored_object SET size_bytes=20,bytes_committed_at=${sqlDate(AT)},object_state='ready',scan_state='clean' WHERE id=${obj.id}`
  for (const id of ids) await run(o, 'commit', { tenant_id: o.tenant, reservation_id: id, object_id: obj.publicId, quantity: '20', at: AT })
  const ledger = (await snapshot()).reservations.filter(r => ids.includes(String(r.id)))
  expect((await meter(o, ownTotal)).used_bytes).toBe('20'); expect((await meter(o, ownMonth)).used_bytes).toBe('20')
  await db.admin`UPDATE feishu_admin.managed_resource SET owner_member_id=${peer.member} WHERE id=${obj.resource}`
  expect((await meter(o, ownTotal)).used_bytes).toBe('0'); expect((await meter(o, ownMonth)).used_bytes).toBe('0')
  expect((await meter(peer, peerTotal)).used_bytes).toBe('20'); expect((await meter(peer, peerMonth)).used_bytes).toBe('20')
  expect((await snapshot()).reservations.filter(r => ids.includes(String(r.id)))).toEqual(ledger)
})

it('FILES-QUOTA-010: Docs upload, historical doc references and doc-owned resources form disjoint physical categories for total and period accounting', async () => {
  const o = await owner(), docsTotal = await rule(o, '500', 'total', { code: 'docs.bytes' }), docsMonth = await rule(o, '500', 'month', { code: 'docs.bytes' })
  const upload = await object(o, '20', { state: 'ready', committed: AT, purpose: 'docs' }), referenced = await object(o, '30', { state: 'ready', committed: AT }), owned = await object(o, '40', { state: 'ready', committed: AT })
  await object(o, '50', { state: 'ready', committed: AT })
  for (const obj of [upload, referenced]) for (let i = 0; i < 2; i++) await db.admin`INSERT INTO feishu_admin.file_reference(tenant_id,stored_object_id,resource_kind,resource_public_id,binding_public_id,removed_at) VALUES (${o.tenant},${obj.id},'doc',${randomUUID()},${randomUUID()},${sqlDate(AT)})`
  await db.admin`UPDATE feishu_admin.managed_resource SET kind='doc' WHERE id=${owned.resource}`
  expect((await meter(o, docsTotal)).used_bytes).toBe('90'); expect((await meter(o, docsMonth)).used_bytes).toBe('90')
  const [actual] = await db.admin`SELECT CAST(SUM(size_bytes) AS CHAR) AS bytes FROM feishu_admin.stored_object WHERE tenant_id=${o.tenant}`
  expect(actual!.bytes).toBe('140')
})

it('FILES-QUOTA-011: month rollover rejects the old window and rolls back the physical metadata; fresh-window commit preserves historical reservation identity', async () => {
  const o = await owner(), month = await rule(o, '100', 'month'), obj = await object(o, '0', { expected: '20' }), beforeAt = '2026-12-31T23:59:00.000Z', nextAt = '2027-01-01T00:01:00.000Z', expiry = '2027-01-01T23:59:00.000Z'
  const before = await run(o, 'reserve', { ...reserve(o, obj.publicId, '20'), at: beforeAt, expires_at: expiry }), oldId = String(reservations(before)[2]!.reservation_id), snapshotBeforeCommit = await snapshot()
  await expect(run(o, 'commit', { tenant_id: o.tenant, reservation_id: oldId, object_id: obj.publicId, quantity: '20', at: nextAt }, false, { objectId: obj.publicId, bytes: '20', at: nextAt })).rejects.toMatchObject({ data: { code: 'UPLOAD_EXPIRED' } })
  expect(await snapshot()).toEqual(snapshotBeforeCommit)
  const after = await run(o, 'reserve', { ...reserve(o, obj.publicId, '20'), at: nextAt, expires_at: expiry }), newId = String(reservations(after)[2]!.reservation_id)
  expect(newId).not.toBe(oldId)
  expect(await run(o, 'commit', { tenant_id: o.tenant, reservation_id: newId, object_id: obj.publicId, quantity: '20', at: nextAt }, false, { objectId: obj.publicId, bytes: '20', at: nextAt })).toEqual({ committed: true, replay: false })
  expect((await meter(o, month, nextAt)).used_bytes).toBe('20')
  const rows = (await snapshot()).reservations.filter(r => r.tenant_id === o.tenant)
  expect(rows.map(r => ({ id: r.id, window_start: r.window_start instanceof Date ? r.window_start.toISOString() : r.window_start, status: r.status, quantity: r.quantity }))).toEqual([
    { id: oldId, window_start: '2026-12-01T00:00:00.000Z', status: 'held', quantity: '20.000000' },
    { id: newId, window_start: '2027-01-01T00:00:00.000Z', status: 'committed', quantity: '20.000000' },
  ])
})

it('FILES-QUOTA-012: immutable Docs metric history survives removal of upload/reference metadata; only physical purge frees total while period use remains', async () => {
  const o = await owner(), total = await rule(o, '100', 'total', { code: 'docs.bytes' }), month = await rule(o, '100', 'month', { code: 'docs.bytes' }), obj = await object(o, '0', { purpose: 'docs', expected: '20' })
  const result = await run(o, 'reserve', { ...reserve(o, obj.publicId, '20'), quota_code: 'docs.bytes' }), ids = [reservations(result)[0]!.reservation_id, reservations(result)[2]!.reservation_id].map(String)
  for (const id of ids) await run(o, 'commit', { tenant_id: o.tenant, reservation_id: id, object_id: obj.publicId, quantity: '20', at: AT }, false, { objectId: obj.publicId, bytes: '20', at: AT })
  const ledger = (await snapshot()).reservations.filter(r => ids.includes(String(r.id)))
  await db.admin`DELETE FROM feishu_admin.file_upload WHERE stored_object_id=${obj.id}`
  expect((await meter(o, total)).used_bytes).toBe('20'); expect((await meter(o, month)).used_bytes).toBe('20')
  await db.admin`UPDATE feishu_admin.stored_object SET object_state='purged' WHERE id=${obj.id}`
  expect((await meter(o, total)).used_bytes).toBe('0'); expect((await meter(o, month)).used_bytes).toBe('20')
  expect((await snapshot()).reservations.filter(r => ids.includes(String(r.id)))).toEqual(ledger)
})

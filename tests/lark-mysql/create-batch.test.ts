import { randomUUID } from 'node:crypto'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest'
import { executeFragmentCommand } from 'mokelay-server-core/utils/orchestration'
import { createExecutionContext } from 'mokelay-server-core/utils/execution-context'
import { createLarkMysqlTestDatabase } from '../helpers/lark-mysql'
import { recordLarkEvidence } from '../helpers/lark-evidence'
let db: Awaited<ReturnType<typeof createLarkMysqlTestDatabase>>
const tenants: string[] = [], members: string[] = [], table = 'feishu_admin.member_lifecycle_event'
beforeAll(async () => { db = await createLarkMysqlTestDatabase(); for (let i = 0; i < 2; i++) { const [t] = await db.admin`INSERT INTO feishu_admin.tenant(code,name) VALUES (${randomUUID()},'Batch test') RETURNING id`; const [m] = await db.admin`INSERT INTO feishu_admin.member(tenant_id,public_id,display_name,account_status) VALUES (${t!.id},${randomUUID()},'Batch member','active') RETURNING id`; tenants.push(String(t!.id)); members.push(String(m!.id)); } }, 120000)
beforeEach(async () => { await db.admin`TRUNCATE feishu_admin.member_lifecycle_event,feishu_admin.ct_preferences CASCADE`; })
afterEach(async () => { recordLarkEvidence('database', { events: await db.admin`SELECT tenant_id,member_id,event_type,snapshot,reason FROM feishu_admin.member_lifecycle_event ORDER BY id`, preferences: await db.admin`SELECT public_id,tenant_id,member_id,discover_phone FROM feishu_admin.ct_preferences ORDER BY id` }); })
afterAll(async () => { await db?.close() })
function event(index = 0, snapshot: unknown = {}) { return { tenant_id: tenants[index], member_id: members[index], event_type: 'transfer', effective_at: '2026-01-02T11:04:05.123456+08:00', snapshot, reason: null }; }
async function insert(rows: unknown, options: { table?: string, fail?: boolean, tenant?: number, writeFirst?: boolean } = {}) {
  const target = options.table ?? table, index = options.tenant ?? 0;
  const definition = { schemaVersion: 2, module: 'componenttest', uuid: 'batch_insert', fragment: true, params: [], transaction: { datasource: 'Lark' }, blocks: [
    { uuid: 'starter', nextBlock: options.writeFirst ? 'first' : 'insert' },
    ...(options.writeFirst ? [{ uuid: 'first', functionName: 'create', inputs: { datasource: 'Lark', table, idField: 'id', fields: event() }, outputs: ['uuid'], nextBlock: 'insert' }] : []),
    { uuid: 'insert', functionName: 'create', inputs: { datasource: 'Lark', table: target, rows }, outputs: ['affected'], nextBlock: options.fail ? 'fail' : null },
    ...(options.fail ? [{ uuid: 'fail', functionName: 'assert', inputs: { condition: false, code: 'REQUEST_INVALID_BODY', message: 'controlled batch rollback' }, outputs: [], nextBlock: null }] : [])
  ], response: { affected: { template: '{{blocks.insert.outputs.affected}}' } } };
  const result = await executeFragmentCommand({ fragmentUuid: definition.uuid, params: {} }, { context: createExecutionContext({ entrypoint: 'worker', principal: { tenantId: tenants[index], memberId: members[index] } }), loadApiJson: async () => definition, resolveCapabilities: () => ({ blocks: ['create', 'assert'], modules: ['componenttest'], datasources: { Lark: { read: [table, target], write: [table, target] } } }) }); recordLarkEvidence('database', { result }); return result;
}
it('MYSQL-CREATE-BATCH-001: encodes JSON scalars, nested objects and microsecond timestamps without changing text', async () => {
  const payload = "Robert'); DROP TABLE member;--";
  expect(await insert([event(0, false), event(0, 0), { ...event(0, { text: payload, empty: '', nil: null }), reason: payload }])).toMatchObject({ ok: true, data: { affected: 3 } });
  const rows = await db.admin`SELECT snapshot,reason,DATE_FORMAT(effective_at,'%Y-%m-%d %H:%i:%s.%f') AS instant FROM feishu_admin.member_lifecycle_event ORDER BY id`;
  expect(rows).toEqual([{ snapshot: false, reason: null, instant: '2026-01-02 03:04:05.123456' }, { snapshot: 0, reason: null, instant: '2026-01-02 03:04:05.123456' }, { snapshot: { text: payload, empty: '', nil: null }, reason: payload, instant: '2026-01-02 03:04:05.123456' }]);
})
it('MYSQL-CREATE-BATCH-002: duplicate in a later row rolls back the batch and an earlier single insertion', async () => {
  const row = { public_id: randomUUID(), tenant_id: tenants[0], member_id: members[0], discover_phone: false };
  await expect(insert([row, { ...row, public_id: randomUUID() }], { table: 'feishu_admin.ct_preferences', writeFirst: true })).rejects.toMatchObject({ data: { code: 'BLOCK_DUPLICATE_RECORD' } });
  expect(await db.admin`SELECT id FROM feishu_admin.ct_preferences`).toEqual([]); expect(await db.admin`SELECT id FROM feishu_admin.member_lifecycle_event`).toEqual([]);
})
it('MYSQL-CREATE-BATCH-003: foreign tenant in a later row rejects all writes and connection reuse retains isolation', async () => {
  await expect(insert([event(0), event(1)])).rejects.toThrow(); expect(await db.admin`SELECT id FROM feishu_admin.member_lifecycle_event`).toEqual([]);
  expect(await insert([event(1)], { tenant: 1 })).toMatchObject({ ok: true, data: { affected: 1 } }); expect(await insert([event(0)])).toMatchObject({ ok: true, data: { affected: 1 } });
  expect(await db.admin`SELECT tenant_id,member_id FROM feishu_admin.member_lifecycle_event ORDER BY id`).toEqual([{ tenant_id: tenants[1], member_id: members[1] }, { tenant_id: tenants[0], member_id: members[0] }]);
})
it('MYSQL-CREATE-BATCH-004: later DSL failure rolls back every inserted row', async () => { await expect(insert([event(), event()], { fail: true })).rejects.toThrow('controlled batch rollback'); expect(await db.admin`SELECT id FROM feishu_admin.member_lifecycle_event`).toEqual([]); })
it('MYSQL-CREATE-BATCH-005: invalid static row shapes fail preflight before earlier valid writes', async () => { await expect(insert([event(), { unexpected: 1 }], { writeFirst: true })).rejects.toThrow('相同'); expect(await db.admin`SELECT id FROM feishu_admin.member_lifecycle_event`).toEqual([]); })
it('MYSQL-CREATE-BATCH-006: maximum 1000-row insert returns and persists every exact snapshot', async () => { expect(await insert(Array.from({ length: 1000 }, (_, i) => event(0, { index: i })))).toMatchObject({ ok: true, data: { affected: 1000 } }); expect((await db.admin`SELECT snapshot FROM feishu_admin.member_lifecycle_event ORDER BY id`).map(r => r.snapshot)).toEqual(Array.from({ length: 1000 }, (_, i) => ({ index: i }))); })

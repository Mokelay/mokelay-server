import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { executeFragmentCommand } from 'mokelay-server-core/utils/orchestration'
import { createExecutionContext } from 'mokelay-server-core/utils/execution-context'
import { createLarkMysqlTestDatabase } from '../helpers/lark-mysql'
import { recordLarkEvidence } from '../helpers/lark-evidence'

let db: Awaited<ReturnType<typeof createLarkMysqlTestDatabase>>, tenantA: string, tenantB: string, firstReservation: string
const table = 'feishu_admin.quota_reservation'
beforeAll(async () => {
  db = await createLarkMysqlTestDatabase()
  for (const [index, values] of [[0, [['held', '9007199254740993.123456'], ['held', '0.876544'], ['committed', '10.000000'], ['released', '2.000000']]], [1, [['held', '99.000001']]]] as const) {
    const [tenant] = await db.admin`INSERT INTO feishu_admin.tenant(code,name) VALUES (${randomUUID()},'Aggregate fixture') RETURNING id`
    const [scope] = await db.admin`INSERT INTO feishu_admin.scope_set(tenant_id,name,base_mode) VALUES (${tenant!.id},'Aggregate scope','all') RETURNING id`
    const [rule] = await db.admin`INSERT INTO feishu_admin.quota_rule(tenant_id,scope_id,limit_value) VALUES (${tenant!.id},${scope!.id},'999999999999999999.000000') RETURNING id`
    if (index === 0) tenantA = String(tenant!.id); else tenantB = String(tenant!.id)
    for (const [status, quantity] of values) {
      const [row] = await db.admin`INSERT INTO feishu_admin.quota_reservation(tenant_id,quota_rule_id,idempotency_key,window_start,quantity,status,expires_at) VALUES (${tenant!.id},${rule!.id},${randomUUID()},now(),${quantity},${status},now()+interval '1 hour') RETURNING id`
      if (index === 0 && !firstReservation) firstReservation = String(row!.id)
    }
  }
}, 120_000)
afterAll(async () => { await db?.close() })

async function aggregate(tenant: string, inputs: Record<string, unknown>, writeFirst = false) {
  const definition = { schemaVersion: 2, module: 'componenttest', uuid: 'aggregate_test', fragment: true, params: [], transaction: { datasource: 'Lark' },
    blocks: [{ uuid: 'starter', nextBlock: writeFirst ? 'write' : 'totals' },
      ...(writeFirst ? [{ uuid: 'write', functionName: 'update', inputs: { datasource: 'Lark', table, fields: { quantity: '0.000001' }, conditions: [{ group: false, fieldName: 'id', conditionType: 'EQ', fieldValue: firstReservation }] }, outputs: ['affected'], nextBlock: 'totals' }] : []),
      { uuid: 'totals', functionName: 'aggregate', inputs: { datasource: 'Lark', table, ...inputs }, outputs: ['datas'], nextBlock: null }],
    response: { rows: { template: '{{blocks.totals.outputs.datas}}' } } }
  return await executeFragmentCommand({ fragmentUuid: definition.uuid, params: {} }, {
    context: createExecutionContext({ entrypoint: 'worker', principal: { tenantId: tenant } }),
    loadApiJson: async () => definition,
    resolveCapabilities: () => ({ blocks: ['aggregate', 'update'], modules: ['componenttest'], datasources: { Lark: { read: [table], write: writeFirst ? [table] : [] } } }),
  })
}
const total = { operation: 'sum', field: 'quantity', as: 'quantity' }

it('MYSQL-AGGREGATE-001: sums canonical quota decimals beyond safe integers and orders native numeric totals', async () => {
  const result = await aggregate(tenantA, { metrics: [total, { operation: 'count', as: 'count' }], groupBy: ['status'], orderBy: [{ fieldName: 'quantity', direction: 'DESC' }] })
  expect(result.data).toEqual({ rows: [{ status: 'held', quantity: '9007199254740994.000000', count: '2' }, { status: 'committed', quantity: '10.000000', count: '1' }, { status: 'released', quantity: '2.000000', count: '1' }] })
  const rows = await db.admin`SELECT quantity,status FROM feishu_admin.quota_reservation WHERE tenant_id=${tenantA} ORDER BY id`
  expect(rows.map(r => r.quantity)).toEqual(['9007199254740993.123456', '0.876544', '10.000000', '2.000000'])
  recordLarkEvidence('database', { aggregate: result.data, sourceRows: rows })
})
it('MYSQL-AGGREGATE-002: transaction context filters tenants and connection reuse never mixes totals', async () => {
  expect((await aggregate(tenantB, { metrics: [total] })).data).toEqual({ rows: [{ quantity: '99.000001' }] })
  expect((await aggregate(tenantA, { metrics: [total] })).data).toEqual({ rows: [{ quantity: '9007199254741006.000000' }] })
  expect((await aggregate(tenantB, { metrics: [total] })).data).toEqual({ rows: [{ quantity: '99.000001' }] })
  recordLarkEvidence('database', { tenantTotals: [{ tenant: tenantA, quantity: '9007199254741006.000000' }, { tenant: tenantB, quantity: '99.000001' }], reusedConnectionContext: true })
})
it('MYSQL-AGGREGATE-003: preserves exact AVG, null-member counts, DISTINCT and empty-set semantics', async () => {
  const metrics = [{ operation: 'avg', field: 'quantity', as: 'average' }, { operation: 'count', field: 'member_id', as: 'members' }, { operation: 'count', field: 'status', distinct: true, as: 'states' }, { operation: 'count', as: 'rows' }]
  const held = await aggregate(tenantA, { metrics, conditions: [{ group: false, fieldName: 'status', conditionType: 'EQ', fieldValue: 'held' }] })
  expect(held.data).toEqual({ rows: [{ average: '4503599627370497.0000000000', members: '0', states: '1', rows: '2' }] })
  const empty = await aggregate(tenantA, { metrics: [total, ...metrics], conditions: [{ group: false, fieldName: 'status', conditionType: 'EQ', fieldValue: "unknown' OR 1=1" }] })
  expect(empty.data).toEqual({ rows: [{ quantity: null, average: null, members: '0', states: '0', rows: '0' }] })
  recordLarkEvidence('database', { held: held.data, empty: empty.data })
})
it('MYSQL-AGGREGATE-004: group overflow rolls back a preceding real write in the same connection', async () => {
  await expect(aggregate(tenantA, { metrics: [total], groupBy: ['status'], maxGroups: 1 }, true)).rejects.toMatchObject({ data: { code: 'RUNTIME_LIMIT_EXCEEDED' } })
  const rows = await db.admin`SELECT quantity,row_version FROM feishu_admin.quota_reservation WHERE id=${firstReservation}`
  expect(rows).toEqual([{ quantity: '9007199254740993.123456', row_version: '1' }])
  recordLarkEvidence('database', { rolledBack: rows })
})
it('MYSQL-AGGREGATE-005: aggregate capability cannot read an unapproved authentication table', async () => {
  await expect(aggregate(tenantA, { table: 'feishu_admin.tenant_account_credential', metrics: [{ operation: 'count', as: 'count' }] })).rejects.toMatchObject({ data: { code: 'RUNTIME_CAPABILITY_DENIED' } })
})

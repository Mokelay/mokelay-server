import postgres from 'postgres'
import { expect } from 'vitest'
import { mysqlRole } from './lark-mysql-role'
import { MysqlWorkerDatabase } from '../../server/utils/lark/mysql-worker-database'
import type { WorkerDatabase } from '../../server/utils/lark/worker'

/** Native SQL privilege probes. No Worker or business SQL uses a fixture translator. */
export async function roleProbe(url = process.env.Lark_DATABASE_URL!) {
  if (new URL(url).protocol === 'mysql:') {
    const role = await mysqlRole(url)
    return { ...role, context: async (key: string, value: string) => {
      if (!/^(tenant_id|worker_scope|auth_flow_scope|operator_scope|staff_scope)$/.test(key)) throw new Error('Invalid context probe')
      await role.query('SET @mokelay_app_' + key + '=?', [value])
    }, read: (statement: string, values: unknown[] = []) => role.query(statement.replaceAll('feishu_admin.', 'lark_runtime.'), values) }
  }
  const sql = postgres(url, { max: 1 })
  const bound = (statement: string) => { let n = 0; return statement.replace(/\?/g, () => '$' + (++n)) }
  return {
    read: (statement: string, values: unknown[] = []) => sql.unsafe(bound(statement), values as never[]),
    async call(name: string, values: unknown[] = []) {
      if (!/^[a-z_]+$/.test(name)) throw new Error('Invalid test function')
      return await sql.unsafe('SELECT * FROM feishu_admin.' + name + '(' + values.map((_, i) => '$' + (i + 1)).join(',') + ')', values as never[])
    },
    async context(key: string, value: string) { await sql`SELECT set_config(${'app.' + key},${value},false)` },
    async close() { await sql.end() },
  }
}
export async function expectRoleDenied(action: PromiseLike<unknown>) {
  let failure: any
  try { await action } catch (error) { failure = error }
  expect(failure, 'The restricted database login must reject this operation').toBeTruthy()
  expect(['42501', 'ER_TABLEACCESS_DENIED_ERROR', 'ER_COLUMNACCESS_DENIED_ERROR', 'ER_PROCACCESS_DENIED_ERROR']).toContain(failure.code)
}
export async function workerQuery(database: WorkerDatabase, statement: string, parameters: unknown[] = []) {
  if (database instanceof MysqlWorkerDatabase) return await database.transaction(async tx => (await tx.query(statement.replaceAll('feishu_admin.', 'lark_runtime.'), parameters)).rows)
  let n = 0
  return await database.unsafe(statement.replace(/\?/g, () => '$' + (++n)), parameters as never[])
}

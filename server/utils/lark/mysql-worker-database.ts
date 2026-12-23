import mysql from 'mysql2/promise'
import { MySqlDialect } from 'drizzle-orm/mysql-core'
import type { SqlExecutor } from 'mokelay-server-core/utils/orchestration-schema'
import { assertExecutionActive, type ExecutionContext } from 'mokelay-server-core/utils/execution-context'
import { mapMysqlSchemas, mysqlContextResetSql } from 'mokelay-server-core/utils/mysql-runtime'
import { ensureLarkMysqlRuntime } from './mysql-runtime'

const dialect = new MySqlDialect()

/** One real connection shared by the job fence, receipt and business DSL. */
export class MysqlWorkerTransaction {
  context?: ExecutionContext
  constructor(private readonly connection: mysql.PoolConnection) {}

  async query<T extends Record<string, unknown> = Record<string, unknown>>(statement: string, parameters: unknown[] = []) {
    if (this.context) assertExecutionActive(this.context)
    const timeout = this.context?.deadline === undefined ? undefined : Math.max(1, this.context.deadline - Date.now())
    const [result] = await this.connection.query({ sql: statement, ...(timeout === undefined ? {} : { timeout }) }, parameters)
    if (Array.isArray(result)) {
      const sets = result.filter(Array.isArray)
      if (sets.length > 1) throw new Error('Worker procedures must return a single result set')
      return { rows: (sets.length ? sets[0] : result) as T[], affectedRows: undefined as number | undefined, insertId: undefined as number | string | undefined }
    }
    const header = result as mysql.ResultSetHeader
    return { rows: [] as T[], affectedRows: header.affectedRows, insertId: header.insertId }
  }

  readonly execute: SqlExecutor = async query => {
    const compiled = dialect.sqlToQuery(query)
    return { databaseType: 'mysql', ...await this.query(mapMysqlSchemas(compiled.sql, 'Lark'), compiled.params) }
  }
}

export class MysqlWorkerDatabase {
  private constructor(private readonly pool: mysql.Pool, readonly role: 'web' | 'worker' | 'retention' | 'operator') {}

  static async open(url: string, max = 4, role: 'web' | 'worker' | 'retention' | 'operator' = 'worker') {
    await ensureLarkMysqlRuntime(role, url)
    if (!Number.isInteger(max) || max < 1 || max > 32) throw new Error('Invalid Worker pool size')
    return new MysqlWorkerDatabase(mysql.createPool({ uri: url, connectionLimit: max, supportBigNumbers: true, bigNumberStrings: true, timezone: 'Z',
      typeCast(field, next) {
        if (field.type === 'TINY' && field.length === 1) { const value = field.string(); return value === null ? null : value === '1' }
        if (field.type === 'DATETIME' || field.type === 'TIMESTAMP') { const value = field.string(); return value === null ? null : value.replace(' ', 'T') + 'Z' }
        return next()
      },
    }), role)
  }

  async transaction<T>(run: (tx: MysqlWorkerTransaction) => Promise<T>, isolation = 'read committed'): Promise<T> {
    if (!['read committed', 'repeatable read', 'serializable'].includes(isolation)) throw new Error('Invalid Worker transaction isolation')
    const connection = await this.pool.getConnection()
    let reusable = true
    try {
      await connection.query(mysqlContextResetSql)
      await connection.query("SET time_zone='+00:00'")
      await connection.query('SET TRANSACTION ISOLATION LEVEL ' + isolation.toUpperCase())
      await connection.beginTransaction()
      const tx = new MysqlWorkerTransaction(connection)
      const result = await run(tx)
      if (tx.context) assertExecutionActive(tx.context)
      await connection.commit()
      return result
    } catch (error) {
      try { await connection.rollback() } catch { reusable = false }
      if ((error as { code?: string }).code === 'PROTOCOL_SEQUENCE_TIMEOUT') reusable = false
      throw error
    } finally {
      if (reusable) { try { await connection.query(mysqlContextResetSql) } catch { reusable = false } }
      if (reusable) connection.release(); else connection.destroy()
    }
  }

  async end(_options?: { timeout?: number }) { await this.pool.end() }
}

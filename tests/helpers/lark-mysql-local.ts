import { readFile, stat } from 'node:fs/promises'
import { parse } from 'dotenv'
import mysql, { type RowDataPacket, type ResultSetHeader } from 'mysql2/promise'
import { closeDatasourceConnection } from 'mokelay-server-core/utils/db'
import { ensureLarkMysqlRuntime } from '../../server/utils/lark/mysql-runtime'

/** Uses the installed local lark model. Tests clean only rows they created. */
export async function createLocalMysqlFixture() {
  const file = process.env.LARK_MYSQL_TEST_ENV ?? 'artifacts/lark-mysql-local.env'
  const info = await stat(file)
  if (info.mode & 0o077) throw new Error('Test database credentials must be private')
  const config = parse(await readFile(file))
  const keys = ['Lark_DATABASE_URL', 'LARK_MYSQL_VIEWS_SCHEMA', 'LARK_MYSQL_SECURITY_SHA256']
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]))
  const url = new URL(config.Lark_DATABASE_URL!)
  if (url.protocol !== 'mysql:' || url.hostname !== '127.0.0.1' || url.pathname !== '/lark_runtime') throw new Error('Tests require the installed local lark runtime')
  for (const key of keys) process.env[key] = config[key]
  const admin = await mysql.createConnection({ socketPath: process.env.LARK_MYSQL_ADMIN_SOCKET ?? '/tmp/mysql.sock', user: process.env.LARK_MYSQL_ADMIN_USER ?? 'root', database: 'lark', supportBigNumbers: true, bigNumberStrings: true, dateStrings: true, timezone: 'Z' })
  await admin.query("SET time_zone='+00:00'")
  await ensureLarkMysqlRuntime()
  return {
    admin,
    query: async <T = Record<string, unknown>>(statement: string, values: unknown[] = []): Promise<T[]> => {
      const [rows] = await admin.query<(T & RowDataPacket)[]>(statement, values)
      return rows
    },
    execute: async (statement: string, values: unknown[] = []) => (await admin.query<ResultSetHeader>(statement, values))[0],
    async close() {
      await closeDatasourceConnection('Lark')
      await admin.end()
      for (const key of keys) { if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key] }
    },
  }
}

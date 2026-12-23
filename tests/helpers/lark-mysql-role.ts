import mysql from 'mysql2/promise'
import { expect } from 'vitest'
import { isRestrictedMysqlGrant } from '../../server/utils/lark/mysql-runtime'

/** A real restricted runtime connection for database privilege assertions. */
export async function mysqlRole(url = process.env.Lark_DATABASE_URL!) {
  if (new URL(url).protocol !== 'mysql:') throw new Error('Expected a MySQL runtime connection')
  const connection = await mysql.createConnection({ uri: url, timezone: 'Z', supportBigNumbers: true, bigNumberStrings: true })
  return {
    async query(sql: string, values: unknown[] = []) {
      const [result] = await connection.query(sql, values)
      return result as mysql.RowDataPacket[]
    },
    async call(name: string, values: unknown[] = []) {
      if (!/^[a-z_]+$/.test(name)) throw new Error('Invalid test procedure')
      const [result] = await connection.query('CALL `' + name + '`(' + values.map(() => '?').join(',') + ')', values)
      return (result as unknown as mysql.RowDataPacket[][])[0]!
    },
    async assertRestricted(role: string) {
      const [status] = await connection.query<mysql.RowDataPacket[]>('SELECT role FROM _mokelay_runtime_status')
      expect(status).toEqual([{ role }])
      const [grants] = await connection.query<mysql.RowDataPacket[]>('SHOW GRANTS FOR CURRENT_USER')
      expect(grants.length).toBeGreaterThan(0)
      for (const row of grants) expect(isRestrictedMysqlGrant(String(Object.values(row)[0]), 'lark_runtime')).toBe(true)
      await expect(connection.query('SELECT id FROM lark.tenant')).rejects.toMatchObject({ code: 'ER_TABLEACCESS_DENIED_ERROR' })
    },
    async close() { await connection.end() },
  }
}

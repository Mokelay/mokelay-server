import 'dotenv/config'
import mysql from 'mysql2/promise'
import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'

const url = new URL(process.env.Lark_DATABASE_URL)
assert.ok(url.protocol === 'mysql:' && ['localhost','127.0.0.1','::1'].includes(url.hostname) && url.pathname === '/lark')
const data = JSON.parse(await readFile(resolve(process.env.LARK_SPEC_ROOT ?? '../../../mokelay-lark-workspace', 'design/platform/db/mysql/seed.manifest.json'), 'utf8'))
const db = await mysql.createConnection({ socketPath: process.env.LARK_MYSQL_ADMIN_SOCKET ?? '/tmp/mysql.sock', user: process.env.LARK_MYSQL_ADMIN_USER ?? 'root', database: 'lark' })
const result = { dialect: 'mysql', database: 'lark', status: 'running', inserted: 0, unchanged: 0 }
try {
  await db.query("SET time_zone='+00:00'")
  await db.beginTransaction()
  for (const row of data.permissions) {
    const [existing] = await db.query('SELECT `code`,`name`,`module`,`resource_kind`,`action`,`sensitive` FROM permission WHERE code=? FOR UPDATE', [row.code])
    if (existing.length) {
      assert.deepEqual({ ...existing[0], sensitive: Boolean(existing[0].sensitive) }, row, 'Existing permission differs; no definitions are overwritten')
      result.unchanged++
    } else {
      const keys = Object.keys(row)
      await db.query('INSERT INTO permission(' + keys.map(k => '`' + k + '`').join(',') + ') VALUES(' + keys.map(() => '?').join(',') + ')', Object.values(row))
      result.inserted++
    }
  }
  await db.commit()
  result.status = 'passed'
} catch (error) {
  await db.rollback(); result.status = 'failed'; result.error = { code: error.code, message: error.sqlMessage ?? error.message }; process.exitCode = 1
} finally {
  await db.end()
  result.completedAt = new Date().toISOString()
  await writeFile('artifacts/lark-mysql-seed.json', JSON.stringify(result, null, 2) + '\n')
  console.log(JSON.stringify(result, null, 2))
}

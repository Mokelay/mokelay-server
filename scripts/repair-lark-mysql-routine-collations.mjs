// Only for local incremental installs that created lark_runtime procedures while
// USE lark was active. MySQL binds implicit VARCHAR parameters at CREATE time.
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { parse } from 'dotenv'
import mysql from 'mysql2/promise'
import { probeDevelopmentCredentials } from './lark-dev/seed.mjs'

const apply = process.argv[2] === '--apply'
assert.equal(process.argv.length, apply ? 3 : 2)
assert.notEqual(process.env.NODE_ENV, 'production')
const env = parse(await readFile('artifacts/lark-mysql-local.env'))
const serverId = await probeDevelopmentCredentials(env)
const security = JSON.parse(await readFile(resolve(process.env.LARK_SPEC_ROOT ?? '../../../mokelay-lark-workspace',
  'design/platform/db/mysql/security.manifest.json'), 'utf8'))
const hash = text => createHash('sha256').update(text).digest('hex')
assert.equal(hash(JSON.stringify(security)), env.LARK_MYSQL_SECURITY_SHA256)
const db = await mysql.createConnection({ socketPath: process.env.LARK_MYSQL_ADMIN_SOCKET || '/tmp/mysql.sock',
  user: process.env.LARK_MYSQL_ADMIN_USER || 'root', database: 'lark_runtime' })
const query = async (sql, args = []) => (await db.query(sql, args))[0]
const affected = () => query("SELECT DISTINCT SPECIFIC_NAME AS name FROM information_schema.PARAMETERS WHERE SPECIFIC_SCHEMA='lark_runtime' AND DATA_TYPE='varchar' AND CHARACTER_SET_NAME='utf8mb4' AND COLLATION_NAME <> 'utf8mb4_0900_as_cs' ORDER BY name")
const grants = name => query("SELECT User AS user,Host AS host,Proc_priv AS rights FROM mysql.procs_priv WHERE Db='lark_runtime' AND Routine_name=? AND Routine_type='PROCEDURE' ORDER BY User,Host", [name])
const show = async name => (await query('SHOW CREATE PROCEDURE lark_runtime.??', [name]))[0]
const identity = name => mysql.escapeId(name)
const changes = []

async function prepare(name) {
  const step = security.statements.find(item => item.kind === 'procedure' && item.name === name)
  assert.ok(step && step.sha256 === hash(step.sql))
  const [receipt] = await query('SELECT statement_sha AS sha FROM lark._mokelay_schema_steps WHERE step_key=?', ['security:procedure:' + name])
  assert.equal(receipt?.sha, step.sha256)
  const live = await show(name)
  const definition = live['Create Procedure']
  const expected = step.sql.replace('CREATE PROCEDURE {{views}}.', 'CREATE PROCEDURE ')
    .replaceAll('{{views}}', identity('lark_runtime')).replaceAll('{{base}}', identity('lark'))
    .replace(' SQL SECURITY DEFINER ', '\n')
  const [owner] = await query('SELECT CURRENT_USER() AS account')
  const prefix = 'CREATE DEFINER=' + owner.account.split('@').map(identity).join('@') + ' PROCEDURE '
  assert.ok(definition.startsWith(prefix) && definition.replace(prefix, 'CREATE PROCEDURE ') === expected,
    'Refusing to change an unrecognized definition or owner for ' + name)
  const permissions = await grants(name)
  assert.ok(permissions.length && permissions.every(row => row.host === '127.0.0.1' && row.rights.toLowerCase() === 'execute'))
  const users = await query('SELECT username,role FROM lark._mokelay_runtime_identities')
  assert.deepEqual(permissions.map(row => row.user).sort(),
    users.filter(row => security.procedureGrants[row.role]?.includes(name)).map(row => row.username).sort())
  return { name, definition, permissions, sqlMode: live.sql_mode }
}

async function replace(item, schema) {
  const { name, definition, permissions, sqlMode } = item
  await query('USE ??', [schema])
  await query('SET SESSION sql_mode=?', [sqlMode])
  await query('DROP PROCEDURE IF EXISTS lark_runtime.??', [name])
  await query(definition.replace(' PROCEDURE ' + identity(name) + '(', ' PROCEDURE ' + identity('lark_runtime') + '.' + identity(name) + '('))
  for (const { user, host } of permissions) await query('GRANT EXECUTE ON PROCEDURE lark_runtime.?? TO ?@?', [name, user, host])
  assert.equal((await show(name))['Create Procedure'], definition)
  assert.deepEqual(await grants(name), permissions)
}

try {
  const [instance] = await query('SELECT @@server_uuid AS id, @@collation_database AS collationName')
  assert.equal(instance.id, serverId)
  assert.equal(instance.collationName, 'utf8mb4_0900_as_cs')
  assert.equal(Number((await query("SELECT GET_LOCK('mokelay:lark:model-install',10) AS acquired"))[0].acquired), 1)
  await query('SET NAMES utf8mb4 COLLATE utf8mb4_0900_as_cs')
  for (const { name } of await affected()) changes.push(await prepare(name))
  console.log('Local procedures with mismatched parameter collations:', changes.length)
  if (apply && changes.length) {
    const sessions = await query('SELECT ID FROM information_schema.PROCESSLIST p JOIN lark._mokelay_runtime_identities i ON p.USER=i.username')
    assert.equal(sessions.length, 0, 'Stop Lark Web and Worker before maintenance')
    const backup = 'artifacts/mysql-migrations/procedures-' + randomUUID() + '.json'
    await mkdir('artifacts/mysql-migrations', { recursive: true })
    await writeFile(backup, JSON.stringify(changes, null, 2), { mode: 0o600, flag: 'wx', flush: true })
    console.log('Private backup:', backup)
    // DDL commits implicitly. Check the replacement on this MySQL instance
    // before touching live names and restore the original context on failure.
    for (const item of changes) {
      const probe = '_mokelay_check_' + randomUUID().replaceAll('-', '')
      await query('SET SESSION sql_mode=?', [item.sqlMode])
      await query(item.definition.replace(' PROCEDURE ' + identity(item.name) + '(', ' PROCEDURE ' + identity(probe) + '('))
      try {
        assert.equal((await show(probe))['Create Procedure'].replace(identity(probe), identity(item.name)), item.definition)
        assert.ok(!(await affected()).some(row => row.name === probe))
      } finally { await query('DROP PROCEDURE ??', [probe]) }
    }
    const updated = []
    try {
      for (const item of changes) {
        updated.push(item)
        await replace(item, 'lark_runtime')
      }
      assert.equal((await affected()).length, 0)
      console.log('Verified procedure definitions, parameter collations and EXECUTE grants.')
    } catch (error) {
      for (const item of updated.reverse()) await replace(item, 'lark')
      throw error
    }
  }
} finally {
  await db.end() // also releases the installation lock
}

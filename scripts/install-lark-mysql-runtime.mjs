import 'dotenv/config'
import assert from 'node:assert/strict'
import mysql from 'mysql2/promise'
import { randomBytes, createHash } from 'node:crypto'
import { readFile, writeFile, mkdir, stat } from 'node:fs/promises'
import { resolve } from 'node:path'
import { parse } from 'dotenv'

const root = resolve(process.env.LARK_SPEC_ROOT ?? '../../../mokelay-lark-workspace')
const security = JSON.parse(await readFile(resolve(root, 'design/platform/db/mysql/security.manifest.json'), 'utf8'))
const digest = createHash('sha256').update(JSON.stringify(security)).digest('hex')
const validation = JSON.parse(await readFile('artifacts/lark-mysql-security-validation.json', 'utf8'))
assert.equal(validation.status, 'passed')
assert.equal(validation.securitySha256, digest, 'Validate the exact security installation first')
assert.ok(validation.cases.some(c => c.id === 'MYSQL-ROUTING-01' && c.status === 'passed'))
const configured = new URL(process.env.Lark_DATABASE_URL)
assert.equal(configured.protocol, 'mysql:')
assert.ok(['localhost', '127.0.0.1', '::1'].includes(configured.hostname))
assert.equal(configured.pathname, '/lark', 'Installer targets the explicitly configured local lark database')
const database = 'lark', views = 'lark_runtime'
const admin = await mysql.createConnection({ socketPath: process.env.LARK_MYSQL_ADMIN_SOCKET ?? '/tmp/mysql.sock', user: process.env.LARK_MYSQL_ADMIN_USER ?? 'root', database })
const query = async (sql, values = []) => (await admin.query(sql, values))[0]
const filename = resolve('artifacts/lark-mysql-local.env')
let credentials
await mkdir('artifacts', { recursive: true })
try {
  const info = await stat(filename)
  assert.equal(info.mode & 0o077, 0, 'Local runtime credentials must be private')
  credentials = parse(await readFile(filename))
} catch (error) {
  if (error.code !== 'ENOENT') throw error
  const suffix = randomBytes(6).toString('hex')
  credentials = { LARK_MYSQL_VIEWS_SCHEMA: views, LARK_MYSQL_SECURITY_SHA256: digest }
  for (const [role, key] of [['web', 'Lark_DATABASE_URL'], ['worker', 'LARK_WORKER_DATABASE_URL']]) {
    credentials[key] = 'mysql://lk_' + role + '_' + suffix + ':' + randomBytes(32).toString('hex') + '@127.0.0.1:3306/' + views
  }
  await writeFile(filename, Object.entries(credentials).map(([key, value]) => key + '=' + value).join('\n') + '\n', { mode: 0o600, flag: 'wx' })
}
assert.equal(credentials.LARK_MYSQL_SECURITY_SHA256, digest, 'Existing runtime needs an explicit security migration')
const report = { dialect: 'mysql', database, views, securitySha256: digest, status: 'running', applied: 0, alreadyApplied: 0, enabledRoles: ['web','worker'] }
let locked = false
try {
  assert.equal(Number((await query("SELECT GET_LOCK('mokelay:lark:model-install',10) AS acquired"))[0].acquired), 1)
  locked = true
  await query("SET time_zone='+00:00'")
  await query('SET NAMES utf8mb4 COLLATE utf8mb4_0900_as_cs')
  const previous = new Map((await query('SELECT step_key,statement_sha FROM _mokelay_schema_steps')).map(r => [r.step_key, r.statement_sha]))
  await query('CREATE DATABASE IF NOT EXISTS `' + views + '` CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_cs')
  for (const step of security.statements) {
    const key = 'security:' + step.kind + ':' + step.name
    if (previous.has(key)) { assert.equal(previous.get(key), step.sha256, 'Explicit migration required: ' + key); report.alreadyApplied++; continue }
    if (['function','procedure'].includes(step.kind)) await query('USE `' + views + '`')
    try { await query(step.sql.replaceAll('{{base}}', '`' + database + '`').replaceAll('{{views}}', '`' + views + '`')) }
    finally { await query('USE `' + database + '`') }
    await query('INSERT INTO _mokelay_schema_steps(step_key,statement_sha) VALUES (?,?)', [key, step.sha256])
    report.applied++
  }
  for (const [role, key] of [['web', 'Lark_DATABASE_URL'], ['worker', 'LARK_WORKER_DATABASE_URL']]) {
    const url = new URL(credentials[key]), user = decodeURIComponent(url.username), password = decodeURIComponent(url.password)
    assert.match(user, new RegExp('^lk_' + role + '_[a-f0-9]{12}$'))
    const identity = await query('SELECT role FROM _mokelay_runtime_identities WHERE username=?', [user])
    const exists = await query('SELECT User FROM mysql.user WHERE User=? AND Host=?', [user, '127.0.0.1'])
    if (exists.length) assert.equal(identity[0]?.role, role, 'Refusing to modify an unrelated account')
    if (!identity.length) await query('INSERT INTO _mokelay_runtime_identities(username,role) VALUES (?,?)', [user, role])
    if (!exists.length) await query('CREATE USER ?@? IDENTIFIED BY ?', [user, '127.0.0.1', password])
    const sourceRole = Object.entries(security.roles).find(([, value]) => value === role)[0]
    for (const [table, privileges] of Object.entries(security.grants[sourceRole])) {
      for (const [operation, fields] of Object.entries(privileges)) {
        const columns = fields.includes('*') ? '' : '(' + fields.map(c => '`' + c + '`').join(',') + ')'
        await query('GRANT ' + operation + columns + ' ON `' + views + '`.`' + table + '` TO ?@?', [user, '127.0.0.1'])
      }
    }
    for (const routine of security.procedureGrants[role] ?? []) await query('GRANT EXECUTE ON PROCEDURE `' + views + '`.`' + routine + '` TO ?@?', [user, '127.0.0.1'])
  }
  await query('CREATE OR REPLACE SQL SECURITY DEFINER VIEW `' + views + '`._mokelay_runtime_status AS SELECT `' + views + '`.actor_role() AS role,? AS security_sha256', [digest])
  for (const key of ['Lark_DATABASE_URL', 'LARK_WORKER_DATABASE_URL']) {
    const url = new URL(credentials[key])
    await query('GRANT SELECT ON `' + views + '`._mokelay_runtime_status TO ?@?', [decodeURIComponent(url.username), '127.0.0.1'])
    const client = await mysql.createConnection(url.href)
    try {
      const [[row]] = await client.query('SELECT * FROM _mokelay_runtime_status')
      assert.equal(row.security_sha256, digest)
      assert.equal(row.role, key === 'Lark_DATABASE_URL' ? 'web' : 'worker')
    } finally { await client.end() }
  }
  report.status = 'passed'
  report.credentialFile = 'artifacts/lark-mysql-local.env (0600; secrets omitted)'
  report.pending = ['Auth API and Job acceptance', 'dedicated retention/operator logins are provisioned only in isolated acceptance fixtures']
} catch (error) {
  report.status = 'failed'; report.error = { code: error.code, message: error.sqlMessage ?? error.message }; process.exitCode = 1
} finally {
  if (locked) await query("SELECT RELEASE_LOCK('mokelay:lark:model-install')")
  await admin.end()
  report.completedAt = new Date().toISOString()
  await writeFile('artifacts/lark-mysql-runtime-installation.json', JSON.stringify(report, null, 2) + '\n')
  console.log(JSON.stringify(report, null, 2))
}

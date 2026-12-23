import 'dotenv/config'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import mysql from 'mysql2/promise'

const sha = value => createHash('sha256').update(value).digest('hex')
const quote = value => {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(value)) throw new Error('Invalid database identifier')
  return '`' + value + '`'
}
const url = new URL(process.env.Lark_DATABASE_URL)
if (url.protocol !== 'mysql:' || !['localhost', '127.0.0.1', '::1'].includes(url.hostname) || url.pathname !== '/lark') {
  throw new Error('This installer requires the explicitly configured local MySQL lark database')
}
const root = resolve(process.env.LARK_SPEC_ROOT ?? '../../../mokelay-lark-workspace')
const schema = JSON.parse(await readFile(resolve(root, 'design/platform/db/mysql/schema.manifest.json'), 'utf8'))
const digest = sha(JSON.stringify(schema))
const validation = JSON.parse(await readFile('artifacts/lark-mysql-schema-validation.json', 'utf8'))
assert.equal(validation.status, 'passed', 'Validate the complete model before installing it')
assert.equal(validation.schemaSha256, digest, 'Validation belongs to a different model')
assert.ok(validation.cases.some(c => c.id === 'MYSQL-MODEL-BOOKING-CONCURRENCY-01' && c.status === 'passed'))
for (const source of schema.sources) {
  assert.equal(sha(await readFile(resolve(root, 'design', source.path))), source.sha256, 'Regenerate the MySQL model after changing ' + source.path)
}
const db = await mysql.createConnection({ ...(process.env.LARK_MYSQL_ADMIN_SOCKET
  ? { socketPath: process.env.LARK_MYSQL_ADMIN_SOCKET, user: process.env.LARK_MYSQL_ADMIN_USER ?? 'root', database: 'lark' }
  : { uri: url.href }), supportBigNumbers: true, bigNumberStrings: true, dateStrings: true, timezone: 'Z' })
const query = async (sql, params = []) => (await db.query(sql, params))[0]
const report = { database: 'lark', dialect: 'mysql', schemaSha256: digest, status: 'running', applied: 0, alreadyApplied: 0, businessTables: schema.tableCount, auxiliaryTables: schema.auxiliaryTables.map(t => t.name) }
let locked = false
try {
  const [lock] = await query("SELECT GET_LOCK('mokelay:lark:model-install',10) AS acquired")
  assert.equal(Number(lock.acquired), 1, 'Another model installation is running')
  locked = true
  const [version] = await query('SELECT VERSION() AS version')
  report.version = version.version
  await query("SET time_zone='+00:00'")
  const existing = await query("SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_TYPE='BASE TABLE'")
  const names = new Set(existing.map(t => t.name))
  const hasLedger = names.has('_mokelay_schema_steps')
  if (!hasLedger) {
    const conflicts = [...schema.tables, ...schema.auxiliaryTables].filter(t => names.has(t.name))
    assert.equal(conflicts.length, 0, 'Existing untracked business tables require an explicit migration: ' + conflicts.map(t => t.name).join(', '))
  }
  const retained = existing.filter(t => ![...schema.tables, ...schema.auxiliaryTables].some(model => model.name === t.name) && !t.name.startsWith('_mokelay_schema_'))
  report.preservedTables = []
  for (const table of retained) {
    const [count] = await query('SELECT COUNT(*) AS n FROM ' + quote(table.name))
    const [ddl] = await query('SHOW CREATE TABLE ' + quote(table.name))
    report.preservedTables.push({ name: table.name, rows: String(count.n), ddlSha256: sha(ddl['Create Table']) })
  }
  await query('CREATE TABLE IF NOT EXISTS _mokelay_schema_steps (step_key VARCHAR(150) PRIMARY KEY, statement_sha CHAR(64) NOT NULL, applied_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6)) ENGINE=InnoDB')
  await query('CREATE TABLE IF NOT EXISTS _mokelay_schema_objects (object_key VARCHAR(150) PRIMARY KEY, definition_sha CHAR(64) NOT NULL) ENGINE=InnoDB')
  const previous = new Map((await query('SELECT step_key,statement_sha FROM _mokelay_schema_steps')).filter(r => !r.step_key.startsWith('security:')).map(r => [r.step_key, r.statement_sha]))
  const expected = new Map(schema.statements.map(s => [s.kind + ':' + s.name, s.sha256]))
  for (const [key, value] of previous) assert.equal(expected.get(key), value, 'Schema changed; an explicit migration is required for ' + key)
  for (const step of schema.statements) {
    const key = step.kind + ':' + step.name
    assert.equal(sha(step.sql), step.sha256, 'DDL checksum mismatch')
    if (previous.has(key)) { report.alreadyApplied++; continue }
    // DDL commits implicitly. A crash between DDL and its journal insert fails
    // closed on the next run; it never drops/recreates an untracked object.
    await query(step.sql)
    await query('INSERT INTO _mokelay_schema_steps(step_key,statement_sha) VALUES (?,?)', [key, step.sha256])
    report.applied++
  }
  const fingerprints = new Map((await query('SELECT object_key,definition_sha FROM _mokelay_schema_objects')).map(r => [r.object_key, r.definition_sha]))
  for (const step of schema.statements.filter(s => s.kind === 'table' || s.kind === 'trigger')) {
    const key = step.kind + ':' + step.name
    const [ddl] = await query('SHOW CREATE ' + step.kind.toUpperCase() + ' ' + quote(step.name))
    const normalized = step.kind === 'table' ? ddl['Create Table'].replace(/ AUTO_INCREMENT=\d+/g, '') : ddl['SQL Original Statement']
    const fingerprint = sha(normalized)
    if (fingerprints.has(key)) assert.equal(fingerprint, fingerprints.get(key), 'Live schema drift: ' + key)
    else await query('INSERT INTO _mokelay_schema_objects(object_key,definition_sha) VALUES (?,?)', [key, fingerprint])
  }
  for (const table of report.preservedTables) {
    const [count] = await query('SELECT COUNT(*) AS n FROM ' + quote(table.name))
    const [ddl] = await query('SHOW CREATE TABLE ' + quote(table.name))
    assert.equal(String(count.n), table.rows, 'Unrelated table count changed')
    assert.equal(sha(ddl['Create Table']), table.ddlSha256, 'Unrelated table structure changed')
  }
  const [constraints] = await query('SELECT COUNT(*) AS n FROM information_schema.REFERENTIAL_CONSTRAINTS WHERE CONSTRAINT_SCHEMA=DATABASE()')
  report.foreignKeys = Number(constraints.n)
  report.status = 'passed'
  report.scope = 'Installed model and verified schema fingerprints; application API/WS/Job data acceptance remains separate.'
} catch (error) {
  report.status = 'failed'
  report.error = { code: error.code, message: error.sqlMessage ?? error.message }
  process.exitCode = 1
} finally {
  if (locked) await query("SELECT RELEASE_LOCK('mokelay:lark:model-install')")
  await db.end()
  report.completedAt = new Date().toISOString()
  await mkdir('artifacts', { recursive: true })
  await writeFile('artifacts/lark-mysql-installation.json', JSON.stringify(report, null, 2) + '\n')
  console.log(JSON.stringify(report, null, 2))
}

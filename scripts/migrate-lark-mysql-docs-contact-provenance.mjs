import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { readFile, writeFile, rename, stat, mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import mysql from 'mysql2/promise'
import { parse } from 'dotenv'

const sha = value => createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex')
const key = (domain, step) => (domain === 'security' ? 'security:' : '') + step.kind + ':' + step.name
const qid = value => { assert.match(value, /^[a-zA-Z_][a-zA-Z_0-9]*$/); return '`' + value + '`' }
const qualified = sql => sql.replaceAll('{{base}}', '`lark`').replaceAll('{{views}}', '`lark_runtime`')
const roleSources = { web: 'mokelay_app', worker: 'mokelay_worker', retention: 'auth_retention', operator: 'mokelay_job_operator' }

/** Add nullable provenance without inventing a historical contact relationship.
 * No legacy row is changed. Fault hooks belong only to isolated migration tests. */
export async function applyDocsContactProvenanceMigration({ connection, migration, model, security, credentialsFile, rollbackDirectory, fault }) {
 const query = async (sql, values = []) => (await connection.query(sql, values))[0]
 assert.equal(migration.id, '0032-docs-contact-provenance')
 assert.equal(sha(model), migration.toModelSha256); assert.equal(sha(security), migration.toSecuritySha256)
 assert.equal(security.modelSha256, migration.toModelSha256)
 for (const [name, digest] of [['grants', 'unchangedGrantsSha256'], ['procedureGrants', 'unchangedProcedureGrantsSha256'], ['roles', 'unchangedRolesSha256']]) assert.equal(sha(security[name]), migration[digest])
 assert.equal((await query('SELECT DATABASE() AS db'))[0].db, 'lark')
 assert.equal((await stat(credentialsFile)).mode & 0o077, 0)
 const originalCredentials = await readFile(credentialsFile, 'utf8'), credentials = parse(originalCredentials)
 assert.ok([migration.fromSecuritySha256, migration.toSecuritySha256].includes(credentials.LARK_MYSQL_SECURITY_SHA256))
 const already = credentials.LARK_MYSQL_SECURITY_SHA256 === migration.toSecuritySha256
 const replacements = [...migration.modelReplacements.map(s => ({ domain: 'model', ...s })), ...migration.securityReplacements.map(s => ({ domain: 'security', ...s }))]
 const additionKeys = new Set(migration.modelAdditions.map(step => key('model', step)))
 for (const replacement of replacements) {
  assert.equal(key(replacement.domain, replacement.before), key(replacement.domain, replacement.after))
  for (const step of [replacement.before, replacement.after]) assert.equal(sha(step.sql), step.sha256)
  assert.deepEqual((replacement.domain === 'model' ? model : security).statements.find(s => key(replacement.domain, s) === key(replacement.domain, replacement.after)), replacement.after)
 }
 for (const step of migration.modelAdditions) { assert.equal(step.kind, 'foreign-key'); assert.equal(sha(step.sql), step.sha256); assert.deepEqual(model.statements.find(s => key('model', s) === key('model', step)), step) }
 assert.deepEqual(migration.tableChanges.map(t => t.name).sort(), ['doc_acl', 'doc_space_member'])
 const report = { migration: migration.id, database: 'lark', dialect: 'mysql', status: 'running', dataMutation: false, fromModelSha256: migration.fromModelSha256, toModelSha256: migration.toModelSha256, fromSecuritySha256: migration.fromSecuritySha256, toSecuritySha256: migration.toSecuritySha256, applied: [], maintenanceRoles: [] }
 let acquired = false, safeToUnlock = true
 const lockedRoles = [], undo = [], fingerprints = new Map(), originalLedger = new Map(), beforeRows = new Map(), grantsBefore = new Map()
 let roles = []
 async function fingerprint(step) {
  const [row] = await query('SHOW CREATE ' + step.kind.toUpperCase() + ' lark.' + qid(step.name))
  return sha(step.kind === 'table' ? row['Create Table'].replace(/ AUTO_INCREMENT=\d+/g, '') : row['SQL Original Statement'])
 }
 async function replace(step) {
  if (step.kind === 'view') { await query(qualified(step.sql.replace('CREATE ALGORITHM=', 'CREATE OR REPLACE ALGORITHM='))); return }
  if (step.kind === 'function') { await query('DROP FUNCTION IF EXISTS lark_runtime.' + qid(step.name)); await query(qualified(step.sql)); return }
  assert.equal(step.kind, 'trigger'); await query('DROP TRIGGER IF EXISTS lark.' + qid(step.name)); await query(step.sql)
 }
 async function verifySecurityObject(step) {
  if (step.kind === 'view') return verifyView(step)
  assert.equal(step.kind, 'function')
  const probe = '_mokelay_verify_' + randomBytes(8).toString('hex')
  const source = qualified(step.sql), statement = source.replace(qid(step.name) + '(', qid(probe) + '(')
  assert.notEqual(statement, source)
  try {
   await query(statement)
   const [actual] = await query('SHOW CREATE FUNCTION lark_runtime.' + qid(step.name)), [expected] = await query('SHOW CREATE FUNCTION lark_runtime.' + qid(probe))
   assert.equal(actual['Create Function'].replace(qid(step.name), '`__probe__`'), expected['Create Function'].replace(qid(probe), '`__probe__`'), 'Live function drift: ' + step.name)
   for (const field of ['sql_mode', 'character_set_client', 'collation_connection', 'Database Collation']) assert.equal(actual[field], expected[field], 'Live function creation context drift: ' + step.name + ':' + field)
  } finally { await query('DROP FUNCTION IF EXISTS lark_runtime.' + qid(probe)) }
 }
 async function verifyView(step) {
  const probe = '_mokelay_verify_' + randomBytes(8).toString('hex')
  const source = qualified(step.sql), test = source.replace('`lark_runtime`.' + qid(step.name) + ' AS', '`lark_runtime`.' + qid(probe) + ' AS')
  assert.notEqual(test, source)
  try {
   await query(test)
   const [actual] = await query('SHOW CREATE VIEW lark_runtime.' + qid(step.name)), [expected] = await query('SHOW CREATE VIEW lark_runtime.' + qid(probe))
   const body = row => row['Create View'].slice(row['Create View'].indexOf(' AS ') + 4)
   assert.equal(body(actual), body(expected), 'Live view drift: ' + step.name)
   for (const row of [actual, expected]) assert.ok(row['Create View'].includes('ALGORITHM=MERGE') && row['Create View'].includes('SQL SECURITY DEFINER'))
  } finally { await query('DROP VIEW IF EXISTS lark_runtime.' + qid(probe)) }
 }
 async function viewStatus(digest) { await query('CREATE OR REPLACE SQL SECURITY DEFINER VIEW lark_runtime._mokelay_runtime_status AS SELECT lark_runtime.actor_role() AS role,? AS security_sha256', [digest]) }
 async function ledgerRestore() {
  for (const change of replacements) {
   const k = key(change.domain, change.after)
   await query('UPDATE _mokelay_schema_steps SET statement_sha=? WHERE step_key=?', [originalLedger.get(k), k])
  }
  for (const step of migration.modelAdditions) await query('DELETE FROM _mokelay_schema_steps WHERE step_key=?', [key('model', step)])
  for (const [k, digest] of fingerprints) await query('UPDATE _mokelay_schema_objects SET definition_sha=? WHERE object_key=?', [digest, k])
 }
 async function dataDigest(table) {
  // The projection deliberately excludes every added column. Decimal and binary
  // values remain driver values; this digest is never printed as business data.
  const old = migration.modelReplacements.find(s => s.before.kind === 'table' && s.before.name === table).before
  const columns = old.sql.split('\n').map(line => /^\s+`([a-z_]+)`\s/.exec(line)?.[1]).filter(Boolean)
  const rows = await query('SELECT ' + columns.map(qid).join(',') + ' FROM lark.' + qid(table) + ' ORDER BY id')
  return { count: rows.length, sha256: sha(rows) }
 }
 async function verifyGrants() {
  for (const role of roles) {
   const rows = await query('SHOW GRANTS FOR ?@?', [role.user, '127.0.0.1'])
   const texts = rows.map(row => String(Object.values(row)[0])).sort()
   assert.ok(texts.every(text => text.startsWith('GRANT USAGE ON *.* TO ') || text.includes(' ON `lark_runtime`.') || text.includes(' ON PROCEDURE `lark_runtime`.')), 'Unexpected runtime grants')
   if (grantsBefore.has(role.role)) assert.deepEqual(texts, grantsBefore.get(role.role), 'Runtime grants changed')
   else grantsBefore.set(role.role, texts)
   const expected = security.grants[roleSources[role.role]], expectedTables = [], expectedColumns = []
   for (const [table, permissions] of Object.entries(expected)) for (const [operation, fields] of Object.entries(permissions)) {
    if (fields.includes('*')) expectedTables.push(table + ':' + operation.toLowerCase())
    else for (const field of fields) expectedColumns.push(table + ':' + field + ':' + operation.toLowerCase())
   }
   expectedTables.push('_mokelay_runtime_status:select')
   const tableRows = await query('SELECT Db AS db,Table_name AS name,Table_priv AS privileges FROM mysql.tables_priv WHERE User=? AND Host=?', [role.user, '127.0.0.1'])
   const columnRows = await query('SELECT Db AS db,Table_name AS name,Column_name AS col,Column_priv AS privileges FROM mysql.columns_priv WHERE User=? AND Host=?', [role.user, '127.0.0.1'])
   for (const row of [...tableRows, ...columnRows]) assert.equal(row.db, 'lark_runtime')
   const actualTables = tableRows.flatMap(row => String(row.privileges).split(',').filter(Boolean).map(value => row.name + ':' + value.toLowerCase())).sort()
   const actualColumns = columnRows.flatMap(row => String(row.privileges).split(',').filter(Boolean).map(value => row.name + ':' + row.col + ':' + value.toLowerCase())).sort()
   assert.deepEqual(actualTables, expectedTables.sort(), 'Runtime table grants differ from published policy')
   assert.deepEqual(actualColumns, expectedColumns.sort(), 'Runtime column grants differ from published policy')
   const routines = await query('SELECT Db AS db,Routine_name AS name,Routine_type AS type,Proc_priv AS privileges FROM mysql.procs_priv WHERE User=? AND Host=?', [role.user, '127.0.0.1'])
   for (const row of routines) { assert.equal(row.db, 'lark_runtime'); assert.equal(row.type, 'PROCEDURE'); assert.equal(String(row.privileges).toLowerCase(), 'execute') }
   assert.deepEqual(routines.map(row => row.name).sort(), [...(security.procedureGrants[role.role] ?? [])].sort())
  }
 }
 try {
  assert.equal(Number((await query("SELECT GET_LOCK('mokelay:lark:model-install',10) AS acquired"))[0].acquired), 1); acquired = true
  await query("SET time_zone='+00:00'"); await query('SET NAMES utf8mb4 COLLATE utf8mb4_0900_as_cs')
  for (const row of await query('SELECT step_key,statement_sha FROM _mokelay_schema_steps')) originalLedger.set(row.step_key, row.statement_sha)
  const expectedKeys = new Set()
  for (const [domain, source] of [['model', model], ['security', security]]) for (const step of source.statements) {
   const k = key(domain, step); expectedKeys.add(k); assert.equal(sha(step.sql), step.sha256)
   const change = replacements.find(value => key(value.domain, value.after) === k)
   assert.equal(originalLedger.get(k), !already && additionKeys.has(k) ? undefined : (!already && change ? change.before : step).sha256, 'Unexpected installed revision: ' + k)
  }
  assert.ok([...originalLedger.keys()].every(k => expectedKeys.has(k)), 'Unexpected installed ledger object')
  assert.equal((await query('SELECT security_sha256 FROM lark_runtime._mokelay_runtime_status'))[0].security_sha256, credentials.LARK_MYSQL_SECURITY_SHA256)
  for (const change of replacements.filter(v => v.domain === 'model')) {
   const step = already ? change.after : change.before, k = key('model', step), [tracked] = await query('SELECT definition_sha FROM _mokelay_schema_objects WHERE object_key=?', [k])
   assert.equal(tracked?.definition_sha, await fingerprint(step), 'Live model drift: ' + step.name); fingerprints.set(k, tracked.definition_sha)
  }
  for (const change of migration.securityReplacements) await verifySecurityObject(already ? change.after : change.before)
  roles = (await query('SELECT username AS user,role FROM _mokelay_runtime_identities ORDER BY role')).map(row => ({ user: String(row.user), role: String(row.role) }))
  // Older local installations have only Web and Worker. Dedicated maintenance
  // accounts are optional; every account that is installed must be validated
  // and locked. This migration never invents or drops an account.
  const installedRoles = roles.map(r => r.role)
  assert.ok(installedRoles.includes('web') && installedRoles.includes('worker'), 'Web and Worker runtime roles are required')
  assert.equal(new Set(installedRoles).size, installedRoles.length, 'Duplicate runtime role registration')
  assert.ok(installedRoles.every(role => Object.hasOwn(roleSources, role)), 'Unrecognized runtime role registration')
  report.maintenanceRoles = installedRoles
  for (const role of roles) {
   assert.match(role.user, /^[a-zA-Z_][a-zA-Z_0-9]*$/)
   assert.equal((await query('SELECT ACCOUNT_LOCKED FROM mysql.user WHERE User=? AND Host=?', [role.user, '127.0.0.1']))[0]?.ACCOUNT_LOCKED, 'N')
   assert.equal((await query('SELECT ID FROM information_schema.PROCESSLIST WHERE USER=?', [role.user])).length, 0, 'Runtime has active connections: ' + role.role)
  }
  await verifyGrants()
  if (already) { report.status = 'already_applied'; return report }
  for (const role of roles) { await query('ALTER USER ?@? ACCOUNT LOCK', [role.user, '127.0.0.1']); lockedRoles.push(role) }
  for (const role of roles) assert.equal((await query('SELECT ID FROM information_schema.PROCESSLIST WHERE USER=?', [role.user])).length, 0, 'A runtime connected during maintenance preparation')
  for (const table of migration.tableChanges) beforeRows.set(table.name, await dataDigest(table.name))
  await mkdir(rollbackDirectory, { recursive: true })
  await writeFile(resolve(rollbackDirectory, migration.id + '.rollback.json'), JSON.stringify({ migration, fingerprints: Object.fromEntries(fingerprints), dataDigests: Object.fromEntries(beforeRows), roleGrants: Object.fromEntries(grantsBefore) }, null, 2) + '\n', { mode: 0o600 })
  safeToUnlock = false
  try {
   for (const table of migration.tableChanges) {
    await query(table.up)
    undo.push(async () => { const [row] = await query('SELECT COUNT(*) AS n FROM ' + qid(table.name) + ' WHERE ' + table.addedColumns.map(name => qid(name) + ' IS NOT NULL').join(' OR ')); assert.equal(Number(row.n), 0, 'New metadata appeared during maintenance; preserve it and keep roles locked'); await query(table.down) })
    report.applied.push('table:' + table.name); await fault?.('table:' + table.name)
   }
   for (const step of migration.modelAdditions) { await query(step.sql); undo.push(() => query('ALTER TABLE ' + qid(step.table) + ' DROP FOREIGN KEY ' + qid(step.name))); report.applied.push(key('model', step)); await fault?.(key('model', step)) }
   for (const change of replacements.filter(v => v.after.kind !== 'table')) { undo.push(() => replace(change.before)); await replace(change.after); report.applied.push(key(change.domain, change.after)); await fault?.(key(change.domain, change.after)) }
   for (const table of migration.tableChanges) assert.deepEqual(await dataDigest(table.name), beforeRows.get(table.name), 'Preexisting data changed')
   await verifyGrants(); for (const change of migration.securityReplacements) await verifySecurityObject(change.after)
   for (const change of replacements) await query('UPDATE _mokelay_schema_steps SET statement_sha=? WHERE step_key=?', [change.after.sha256, key(change.domain, change.after)])
   for (const step of migration.modelAdditions) await query('INSERT INTO _mokelay_schema_steps(step_key,statement_sha) VALUES (?,?)', [key('model', step), step.sha256])
   for (const change of replacements.filter(v => v.domain === 'model')) await query('UPDATE _mokelay_schema_objects SET definition_sha=? WHERE object_key=?', [await fingerprint(change.after), key('model', change.after)])
   await fault?.('ledgers'); await viewStatus(migration.toSecuritySha256); await fault?.('status')
   const digestLine = /^(?:export[ \t]+)?LARK_MYSQL_SECURITY_SHA256=[^\r\n]*$/gm
   assert.equal([...originalCredentials.matchAll(digestLine)].length, 1, 'Credentials require one explicit security fingerprint')
   const updatedCredentials = originalCredentials.replace(digestLine, 'LARK_MYSQL_SECURITY_SHA256=' + migration.toSecuritySha256)
   await writeFile(credentialsFile + '.next', updatedCredentials, { mode: 0o600 }); await rename(credentialsFile + '.next', credentialsFile)
   await fault?.('credentials'); safeToUnlock = true; report.status = 'passed'; report.preserved = Object.fromEntries(beforeRows)
  } catch (error) {
   for (const action of undo.reverse()) await action()
   await ledgerRestore(); await viewStatus(migration.fromSecuritySha256); await writeFile(credentialsFile, originalCredentials, { mode: 0o600 })
   for (const table of migration.tableChanges) assert.deepEqual(await dataDigest(table.name), beforeRows.get(table.name), 'Rollback changed preexisting data')
   for (const change of replacements.filter(v => v.domain === 'model')) assert.equal(await fingerprint(change.before), fingerprints.get(key('model', change.before)), 'Rollback did not restore exact definition')
   for (const change of migration.securityReplacements) await verifySecurityObject(change.before)
   await verifyGrants(); safeToUnlock = true; report.rolledBack = true; throw error
  }
  return report
 } catch (error) {
  report.status = 'failed'; report.maintenanceLocked = !safeToUnlock
  report.error = { code: error.code ?? 'MIGRATION_CHECK_FAILED', message: error.message }
  throw Object.assign(new Error('Docs contact provenance migration failed; ' + (safeToUnlock ? 'original state preserved' : 'runtime roles remain locked')), { cause: error, report })
 } finally {
  if (safeToUnlock) for (const role of lockedRoles) await query('ALTER USER ?@? ACCOUNT UNLOCK', [role.user, '127.0.0.1'])
  if (acquired) await query("SELECT RELEASE_LOCK('mokelay:lark:model-install')")
  report.completedAt = new Date().toISOString()
 }
}

async function main() {
 await import('dotenv/config')
 const root = resolve(process.env.LARK_SPEC_ROOT ?? '../../../mokelay-lark-workspace')
 const read = async name => JSON.parse(await readFile(resolve(root, 'design/platform/db/mysql', name), 'utf8'))
 const migration = await read('migrations/0032-docs-contact-provenance.json'), model = await read('schema.manifest.json'), security = await read('security.manifest.json')
 for (const [file, keyName, expected] of [['schema','schemaSha256',migration.toModelSha256],['security','securitySha256',migration.toSecuritySha256]]) {
  const result = JSON.parse(await readFile('artifacts/lark-mysql-' + file + '-validation.json', 'utf8')); assert.equal(result.status, 'passed'); assert.equal(result[keyName], expected)
 }
 const target = new URL(process.env.Lark_DATABASE_URL); assert.equal(target.protocol, 'mysql:'); assert.equal(target.pathname, '/lark'); assert.ok(['127.0.0.1','localhost','::1'].includes(target.hostname))
 const credentialsFile = resolve('artifacts/lark-mysql-local.env'), credentials = parse(await readFile(credentialsFile, 'utf8'))
 for (const [role, name] of [['web','Lark_DATABASE_URL'],['worker','LARK_WORKER_DATABASE_URL']]) { const url = new URL(credentials[name]); assert.equal(url.hostname,'127.0.0.1'); assert.equal(url.pathname,'/lark_runtime'); assert.match(decodeURIComponent(url.username),new RegExp('^lk_'+role+'_[a-f0-9]{12}$')) }
 const connection = await mysql.createConnection({ socketPath: process.env.LARK_MYSQL_ADMIN_SOCKET ?? '/tmp/mysql.sock', user: process.env.LARK_MYSQL_ADMIN_USER ?? 'root', database: 'lark', supportBigNumbers: true, bigNumberStrings: true, dateStrings: true })
 let report
 try {
 for (const [role,name] of [['web','Lark_DATABASE_URL'],['worker','LARK_WORKER_DATABASE_URL']]) { const [rows] = await connection.query('SELECT username FROM _mokelay_runtime_identities WHERE role=?',[role]); assert.deepEqual(rows,[{username:decodeURIComponent(new URL(credentials[name]).username)}], 'Credential must match its registered runtime role') }
 report = await applyDocsContactProvenanceMigration({ connection, migration, model, security, credentialsFile, rollbackDirectory: resolve('artifacts/mysql-migrations') }) }
 catch (error) { report = error.report ?? { migration:migration.id,status:'failed',error:{code:error.code??'MIGRATION_CHECK_FAILED',message:error.message} }; process.exitCode=1 }
 finally { await connection.end() }
 await writeFile('artifacts/lark-mysql-docs-contact-provenance-migration.json',JSON.stringify(report,null,2)+'\n',{mode:0o600});console.log(JSON.stringify(report,null,2))
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main()

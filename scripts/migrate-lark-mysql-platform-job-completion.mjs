import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parse } from 'dotenv'
import mysql from 'mysql2/promise'

const sha = value => createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex')
const qid = value => { assert.match(value, /^[a-zA-Z_][a-zA-Z_0-9]*$/); return '`' + value + '`' }
const qualified = sql => sql.replaceAll('{{base}}', '`lark`').replaceAll('{{views}}', '`lark_runtime`')
const key = step => 'security:' + step.kind + ':' + step.name
const allowed = ['mx_platform_job_completion', 'current_database_time']

/** Adds the completion guard and a read-only clock; only Web/Worker clock EXECUTE changes.
 * Fault injection is exclusively for the private MySQL migration regression. */
export async function applyPlatformJobCompletionMigration({ connection, migration, model, security, credentialsFile, rollbackDirectory, fault }) {
 const query = async (sql, values = []) => (await connection.query(sql, values))[0]
 assert.equal(migration.id, '0027-platform-job-completion')
 assert.equal(sha(security), migration.toSecuritySha256); assert.equal(sha(model), migration.modelSha256)
 assert.equal(security.modelSha256, migration.modelSha256)
 assert.equal(sha(security.grants), migration.unchangedGrantsSha256); assert.equal(sha(security.roles), migration.unchangedRolesSha256)
 assert.deepEqual(migration.additions.map(s => s.name).sort(), [...allowed].sort())
 assert.deepEqual(security.procedureGrants,migration.afterProcedureGrants)
 for(const role of ['web','worker']) assert.deepEqual([...migration.afterProcedureGrants[role]].sort(),[...migration.beforeProcedureGrants[role],'current_database_time'].sort())
 for(const role of Object.keys(migration.beforeProcedureGrants).filter(r=>!['web','worker'].includes(r))) assert.deepEqual(migration.beforeProcedureGrants[role],migration.afterProcedureGrants[role])
 for (const step of migration.additions) {
  assert.equal(step.kind,step.name==='current_database_time'?'procedure':'guard'); if(step.kind==='guard') assert.equal(step.table,'platform_job'); assert.equal(sha(step.sql),step.sha256)
  assert.deepEqual(security.statements.find(s => key(s) === key(step)), step)
 }
 assert.equal((await query('SELECT DATABASE() AS name'))[0].name, 'lark')
 assert.equal((await stat(credentialsFile)).mode & 0o077, 0)
 const original = await readFile(credentialsFile, 'utf8'), credentials = parse(original)
 assert.ok([migration.fromSecuritySha256, migration.toSecuritySha256].includes(credentials.LARK_MYSQL_SECURITY_SHA256))
 const already = credentials.LARK_MYSQL_SECURITY_SHA256 === migration.toSecuritySha256
 const report = { migration: migration.id, database: 'lark', dialect: 'mysql', status: 'running', dataMutation: false,
  fromSecuritySha256: migration.fromSecuritySha256, toSecuritySha256: migration.toSecuritySha256, maintenanceRoles: [], applied: [] }
 let acquired = false, safeToUnlock = true, roles = []
 const locked = [], created = [], grants = new Map()
 const normalize = sql => sql.replace(/^CREATE DEFINER=`[^`]+`@`[^`]+` /,'CREATE ').replaceAll('`','').replace(/\blark\./g,'').replace(/\s+/g,' ').trim()
 async function verifyGuard(step) {
  const [actual] = await query('SHOW CREATE TRIGGER lark.' + qid(step.name))
  assert.equal(normalize(actual['SQL Original Statement']), normalize(qualified(step.sql)), 'Live completion guard drift')
 }
 async function verifyProcedure(step) {
  const probe='_mokelay_verify_'+randomBytes(8).toString('hex')
  try {
   await query(qualified(step.sql).replace(qid(step.name)+'(',qid(probe)+'('))
   const [actual]=await query('SHOW CREATE PROCEDURE lark_runtime.'+qid(step.name)),[expected]=await query('SHOW CREATE PROCEDURE lark_runtime.'+qid(probe))
   assert.equal(actual['Create Procedure'].replace(qid(step.name),'`__probe__`'),expected['Create Procedure'].replace(qid(probe),'`__probe__`'),'Live database clock drift')
  } finally {await query('DROP PROCEDURE IF EXISTS lark_runtime.'+qid(probe))}
 }
 const verify=step=>step.kind==='guard'?verifyGuard(step):verifyProcedure(step)
 async function verifyGrants(expected) {
  for (const role of roles) {
   const rows = await query('SELECT Db AS db,Routine_name AS name,Routine_type AS kind,Proc_priv AS privileges FROM mysql.procs_priv WHERE User=? AND Host=?', [role.user, '127.0.0.1'])
   for (const row of rows) { assert.equal(row.db, 'lark_runtime'); assert.equal(row.kind, 'PROCEDURE'); assert.equal(String(row.privileges).toLowerCase(), 'execute') }
   assert.deepEqual(rows.map(r => r.name).sort(), [...(expected[role.role] ?? [])].sort())
   const tableGrants = (await query('SHOW GRANTS FOR ?@?', [role.user, '127.0.0.1'])).map(r => String(Object.values(r)[0])).filter(s => !s.startsWith('GRANT EXECUTE ON PROCEDURE ')).sort()
   assert.ok(tableGrants.every(s => s.startsWith('GRANT USAGE ON *.* TO ') || s.includes(' ON `lark_runtime`.')), 'Unexpected runtime table authority')
   if (grants.has(role.role)) assert.deepEqual(tableGrants, grants.get(role.role), 'Table grants changed')
   else grants.set(role.role, tableGrants)
  }
 }
 async function status(digest) { await query('CREATE OR REPLACE SQL SECURITY DEFINER VIEW lark_runtime._mokelay_runtime_status AS SELECT lark_runtime.actor_role() AS role,? AS security_sha256', [digest]) }
 try {
  assert.equal(Number((await query("SELECT GET_LOCK('mokelay:lark:model-install',10) AS acquired"))[0].acquired), 1); acquired = true
  await query("SET time_zone='+00:00'"); await query('SET NAMES utf8mb4 COLLATE utf8mb4_0900_as_cs')
  const ledger = new Map((await query('SELECT step_key,statement_sha FROM _mokelay_schema_steps')).map(row => [row.step_key, row.statement_sha]))
  const expectedKeys = new Set()
  for (const [domain, definition] of [['model', model], ['security', security]]) for (const step of definition.statements) {
   const k = (domain === 'security' ? 'security:' : '') + step.kind + ':' + step.name; expectedKeys.add(k)
   assert.equal(sha(step.sql), step.sha256)
   const fresh = domain === 'security' && allowed.includes(step.name)
   assert.equal(ledger.get(k), !already && fresh ? undefined : step.sha256, 'Unexpected installed revision: ' + k)
  }
  assert.ok([...ledger.keys()].every(k => expectedKeys.has(k)), 'Unexpected journal entries')
  assert.equal((await query('SELECT security_sha256 FROM lark_runtime._mokelay_runtime_status'))[0].security_sha256, credentials.LARK_MYSQL_SECURITY_SHA256)
  roles = (await query('SELECT username AS user,role FROM _mokelay_runtime_identities ORDER BY role')).map(r => ({ user: String(r.user), role: String(r.role) }))
  assert.equal(new Set(roles.map(r => r.role)).size, roles.length)
  assert.ok(roles.some(r => r.role === 'web') && roles.some(r => r.role === 'worker'))
  assert.ok(roles.every(r => ['web', 'worker', 'retention', 'operator'].includes(r.role)))
  report.maintenanceRoles = roles.map(r => r.role)
  for (const role of roles) {
   assert.match(role.user, /^[a-zA-Z_][a-zA-Z_0-9]*$/)
   assert.equal((await query('SELECT ACCOUNT_LOCKED FROM mysql.user WHERE User=? AND Host=?', [role.user, '127.0.0.1']))[0]?.ACCOUNT_LOCKED, 'N')
   assert.equal((await query('SELECT ID FROM information_schema.PROCESSLIST WHERE USER=?', [role.user])).length, 0, 'Runtime has active connections: ' + role.role)
  }
  await verifyGrants(already?migration.afterProcedureGrants:migration.beforeProcedureGrants)
  for (const step of migration.additions) {
   if (already) await verify(step)
   else assert.equal((await query(step.kind==='guard'?"SELECT TRIGGER_NAME FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA='lark' AND TRIGGER_NAME=?":"SELECT ROUTINE_NAME FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA='lark_runtime' AND ROUTINE_NAME=?",[step.name])).length,0,'Untracked migration object exists')
  }
  if (already) { report.status = 'already_applied'; return report }
  for (const role of roles) { await query('ALTER USER ?@? ACCOUNT LOCK', [role.user, '127.0.0.1']); locked.push(role) }
  for (const role of roles) assert.equal((await query('SELECT ID FROM information_schema.PROCESSLIST WHERE USER=?', [role.user])).length, 0, 'Runtime connected during maintenance')
  await mkdir(rollbackDirectory, { recursive: true })
  await writeFile(resolve(rollbackDirectory, migration.id + '.rollback.json'), JSON.stringify({ migration, tableGrants: Object.fromEntries(grants) }, null, 2) + '\n', { mode: 0o600 })
  safeToUnlock = false
  try {
   for (const step of migration.additions) {
    await query(qualified(step.sql)); created.push(step); await fault?.('create:' + step.name)
    if(step.kind==='procedure') for(const role of roles.filter(r=>['web','worker'].includes(r.role))) {await query('GRANT EXECUTE ON PROCEDURE lark_runtime.'+qid(step.name)+' TO ?@?',[role.user,'127.0.0.1']);await fault?.('grant:'+role.role)}
    await verify(step)
    await query('INSERT INTO _mokelay_schema_steps(step_key,statement_sha) VALUES (?,?)', [key(step), step.sha256]); report.applied.push(key(step))
   }
   await verifyGrants(migration.afterProcedureGrants); await fault?.('ledgers')
   await status(migration.toSecuritySha256); await fault?.('status')
   const next = original.replace(/^LARK_MYSQL_SECURITY_SHA256=.*$/m, 'LARK_MYSQL_SECURITY_SHA256=' + migration.toSecuritySha256)
   assert.equal(parse(next).LARK_MYSQL_SECURITY_SHA256, migration.toSecuritySha256)
   await writeFile(credentialsFile + '.next', next, { mode: 0o600 }); await rename(credentialsFile + '.next', credentialsFile); await fault?.('credentials')
   safeToUnlock = true; report.status = 'passed'
  } catch (error) {
   for (const step of created.reverse()) {
    if(step.kind==='procedure') {for(const role of roles.filter(r=>['web','worker'].includes(r.role))) {const grant=await query("SELECT Routine_name FROM mysql.procs_priv WHERE Db='lark_runtime' AND User=? AND Host=? AND Routine_name=?",[role.user,'127.0.0.1',step.name]);if(grant.length)await query('REVOKE EXECUTE ON PROCEDURE lark_runtime.'+qid(step.name)+' FROM ?@?',[role.user,'127.0.0.1'])}await query('DROP PROCEDURE lark_runtime.'+qid(step.name))} else await query('DROP TRIGGER lark.'+qid(step.name))
    await query('DELETE FROM _mokelay_schema_steps WHERE step_key=?',[key(step)])
   }
   await status(migration.fromSecuritySha256); await writeFile(credentialsFile, original, { mode: 0o600 })
   await verifyGrants(migration.beforeProcedureGrants)
   safeToUnlock = true; report.rolledBack = true; throw error
  }
  return report
 } catch (error) {
  report.status = 'failed'; report.maintenanceLocked = !safeToUnlock; report.error = { code: error.code ?? 'MIGRATION_CHECK_FAILED', message: error.message }
  throw Object.assign(new Error('Job completion migration failed; ' + (safeToUnlock ? 'original state preserved' : 'runtime roles remain locked')), { cause: error, report })
 } finally {
  if (safeToUnlock) for (const role of locked) await query('ALTER USER ?@? ACCOUNT UNLOCK', [role.user, '127.0.0.1'])
  if (acquired) await query("SELECT RELEASE_LOCK('mokelay:lark:model-install')")
  report.completedAt = new Date().toISOString()
 }
}

async function main() {
 await import('dotenv/config')
 const root = resolve(process.env.LARK_SPEC_ROOT ?? '../../../mokelay-lark-workspace')
 const read = async name => JSON.parse(await readFile(resolve(root, 'design/platform/db/mysql', name), 'utf8'))
 const migration = await read('migrations/0027-platform-job-completion.json'), model = await read('schema.manifest.json'), security = await read('security.manifest.json')
 const validation = JSON.parse(await readFile('artifacts/lark-mysql-security-validation.json', 'utf8'))
 assert.equal(validation.status, 'passed'); assert.equal(validation.securitySha256, migration.toSecuritySha256)
 const target = new URL(process.env.Lark_DATABASE_URL)
 assert.equal(target.protocol, 'mysql:'); assert.equal(target.pathname, '/lark'); assert.ok(['localhost', '127.0.0.1', '::1'].includes(target.hostname))
 const connection = await mysql.createConnection({ socketPath: process.env.LARK_MYSQL_ADMIN_SOCKET ?? '/tmp/mysql.sock', user: process.env.LARK_MYSQL_ADMIN_USER ?? 'root', database: 'lark' })
 let report
 try { report = await applyPlatformJobCompletionMigration({ connection, migration, model, security, credentialsFile: resolve('artifacts/lark-mysql-local.env'), rollbackDirectory: resolve('artifacts/mysql-migrations') }) }
 catch (error) { report = error.report ?? { status: 'failed', error: { code: error.code ?? 'MIGRATION_CHECK_FAILED', message: error.message } }; process.exitCode = 1 }
 finally { await connection.end() }
 await writeFile('artifacts/lark-mysql-platform-job-completion-migration.json', JSON.stringify(report, null, 2) + '\n', { mode: 0o600 }); console.log(JSON.stringify(report, null, 2))
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main()

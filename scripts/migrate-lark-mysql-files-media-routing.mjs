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
const media = Object.freeze({id:'0031-files-media-routing', procedure:'resolve_file_media_owner', report:'files-media-routing'})
const scan = Object.freeze({id:'0036-messenger-scan-routing', procedure:'resolve_messenger_scan_object', report:'messenger-scan-routing'})

const docsSpaceMember = Object.freeze({id:'0047-docs-space-member',report:'docs-space-member',procedure:'read_docs_space_member'})
const docsContributors = Object.freeze({id:'0046-docs-contributors',report:'docs-contributors',procedures:[
 'read_docs_content_actor','read_docs_comment_actor','read_docs_request_actor','read_docs_grant_tenant',
]})
const docsVisibility = Object.freeze({id:'0045-docs-visibility',report:'docs-visibility',procedures:[
 'read_docs_visible_resources','read_docs_visible_spaces','read_docs_space_route','read_docs_relation_target','read_docs_ticket_target',
]})
const calendarBusy = Object.freeze({id:'0044-calendar-busy-facts',report:'calendar-busy-facts',procedure:'read_calendar_busy_facts'})
const calendarGrants = Object.freeze({id:'0043-calendar-grants-audit',report:'calendar-grants-audit',procedures:['read_calendar_visible_grants','read_calendar_audit_facts']})
const calendarReminder = Object.freeze({id:'0042-calendar-reminder-routing',report:'calendar-reminder-routing',procedure:'read_calendar_reminder_recipient'})
const calendarVisibility = Object.freeze({id:'0041-calendar-visibility',report:'calendar-visibility',procedures:[
 'read_calendar_facts','read_visible_calendars_after','read_calendar_grant_facts','read_calendar_grant_target',
 'read_calendar_busy_subject','read_calendar_event_facts','read_calendar_attendee_facts','read_visible_calendar_events_after',
 'read_calendar_occurrence_target','read_calendar_preview_target','read_calendar_relation_target',
]})
const taskRelations = Object.freeze({id:'0040-tasks-relations',report:'tasks-relations',procedures:[
 'read_task_schedule_target','read_task_notification_target','read_task_field_editor',
]})
const taskGrants = Object.freeze({id:'0039-tasks-grants',report:'tasks-grants',procedures:[
 'read_task_grant_facts','read_task_activity_facts','read_task_group_facts','read_task_request_facts',
 'read_task_orphan_notifications','read_task_access_request_route',
]})
const taskRelation = Object.freeze({id:'0038-tasks-relation-target',procedures:['read_task_relation_target','read_task_list_audience_facts'],report:'tasks-relation-target'})
const taskVisibility = Object.freeze({id:'0037-tasks-visibility',report:'tasks-visibility',procedures:[
 'read_task_list_facts','read_visible_task_lists','read_task_visibility_facts','read_visible_tasks',
 'read_visible_tasks_after','read_task_participant_facts','read_web_task_assignment_facts','read_web_task_lock_tenants',
]})

/** Only adds approved metadata procedures and their exact Web EXECUTE grants.
 * Fault injection is exclusively for the private MySQL migration regression. */
export function applyFilesMediaRoutingMigration(options) { return applyRoutingMigration(media, options) }
export function applyMessengerScanRoutingMigration(options) { return applyRoutingMigration(scan, options) }
export function applyDocsSpaceMemberMigration(options) { return applyRoutingMigration(docsSpaceMember, options) }
export function applyDocsContributorsMigration(options) { return applyRoutingMigration(docsContributors, options) }
export function applyDocsVisibilityMigration(options) { return applyRoutingMigration(docsVisibility, options) }
export function applyCalendarBusyFactsMigration(options) { return applyRoutingMigration(calendarBusy, options) }
export function applyCalendarGrantsAuditMigration(options) { return applyRoutingMigration(calendarGrants, options) }
export function applyCalendarReminderRoutingMigration(options) { return applyRoutingMigration(calendarReminder, options) }
export function applyCalendarVisibilityMigration(options) { return applyRoutingMigration(calendarVisibility, options) }
export function applyTasksRelationsMigration(options) { return applyRoutingMigration(taskRelations, options) }
export function applyTasksGrantsMigration(options) { return applyRoutingMigration(taskGrants, options) }
export function applyTasksRelationMigration(options) { return applyRoutingMigration(taskRelation, options) }
export function applyTasksVisibilityMigration(options) { return applyRoutingMigration(taskVisibility, options) }
async function applyRoutingMigration(plan, { connection, migration, model, security, credentialsFile, rollbackDirectory, fault }) {
 const query = async (sql, values = []) => (await connection.query(sql, values))[0]
 assert.equal(migration.id, plan.id)
 const allowed = plan.procedures ?? [plan.procedure]
 assert.equal(sha(security), migration.toSecuritySha256); assert.equal(sha(model), migration.modelSha256)
 assert.equal(security.modelSha256, migration.modelSha256)
 assert.equal(sha(security.grants), migration.unchangedGrantsSha256); assert.equal(sha(security.roles), migration.unchangedRolesSha256)
 assert.deepEqual(migration.additions.map(s => s.name).sort(), [...allowed].sort())
 assert.deepEqual(security.procedureGrants, migration.afterProcedureGrants)
 assert.deepEqual(migration.beforeProcedureGrants.worker, migration.afterProcedureGrants.worker)
 assert.deepEqual([...migration.afterProcedureGrants.web].sort(), [...migration.beforeProcedureGrants.web, ...migration.additions.map(s => s.name)].sort())
 for (const step of migration.additions) {
  assert.equal(step.kind, 'procedure'); assert.equal(sha(step.sql), step.sha256)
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
 // MySQL binds implicit VARCHAR parameter collations to the current database,
 // even for a fully qualified routine name. Match the clean runtime installer.
 async function createRoutine(statement) {
  await query('USE lark_runtime')
  try { await query(statement) } finally { await query('USE lark') }
 }
 async function verifyProcedure(step) {
  const probe = '_mokelay_verify_' + randomBytes(8).toString('hex')
  const statement = qualified(step.sql).replace(qid(step.name) + '(', qid(probe) + '(')
  assert.notEqual(statement, qualified(step.sql))
  try {
   await createRoutine(statement)
   const [actual] = await query('SHOW CREATE PROCEDURE lark_runtime.' + qid(step.name)), [expected] = await query('SHOW CREATE PROCEDURE lark_runtime.' + qid(probe))
   assert.equal(actual['Create Procedure'].replace(qid(step.name), '`__probe__`'), expected['Create Procedure'].replace(qid(probe), '`__probe__`'), 'Live routing procedure drift')
  } finally { await query('DROP PROCEDURE IF EXISTS lark_runtime.' + qid(probe)) }
 }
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
   const fresh = domain === 'security' && allowed.includes(step.name) && step.kind === 'procedure'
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
  await verifyGrants(already ? migration.afterProcedureGrants : migration.beforeProcedureGrants)
  for (const step of migration.additions) {
   if (already) await verifyProcedure(step)
   else assert.equal((await query("SELECT ROUTINE_NAME FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA='lark_runtime' AND ROUTINE_NAME=?", [step.name])).length, 0, 'Untracked routine exists')
  }
  if (already) { report.status = 'already_applied'; return report }
  for (const role of roles) { await query('ALTER USER ?@? ACCOUNT LOCK', [role.user, '127.0.0.1']); locked.push(role) }
  for (const role of roles) assert.equal((await query('SELECT ID FROM information_schema.PROCESSLIST WHERE USER=?', [role.user])).length, 0, 'Runtime connected during maintenance')
  await mkdir(rollbackDirectory, { recursive: true })
  await writeFile(resolve(rollbackDirectory, migration.id + '.rollback.json'), JSON.stringify({ migration, tableGrants: Object.fromEntries(grants) }, null, 2) + '\n', { mode: 0o600 })
  safeToUnlock = false
  try {
   for (const step of migration.additions) {
    await createRoutine(qualified(step.sql)); created.push(step); await fault?.('create:' + step.name)
    await query('GRANT EXECUTE ON PROCEDURE lark_runtime.' + qid(step.name) + ' TO ?@?', [roles.find(r => r.role === 'web').user, '127.0.0.1'])
    await fault?.('grant:' + step.name); await verifyProcedure(step)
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
    const web = roles.find(r => r.role === 'web')
    const grant = await query("SELECT Routine_name FROM mysql.procs_priv WHERE Db='lark_runtime' AND User=? AND Host=? AND Routine_name=?", [web.user, '127.0.0.1', step.name])
    if (grant.length) await query('REVOKE EXECUTE ON PROCEDURE lark_runtime.' + qid(step.name) + ' FROM ?@?', [web.user, '127.0.0.1'])
    await query('DROP PROCEDURE lark_runtime.' + qid(step.name)); await query('DELETE FROM _mokelay_schema_steps WHERE step_key=?', [key(step)])
   }
   await status(migration.fromSecuritySha256); await writeFile(credentialsFile, original, { mode: 0o600 })
   await verifyGrants(migration.beforeProcedureGrants)
   safeToUnlock = true; report.rolledBack = true; throw error
  }
  return report
 } catch (error) {
  report.status = 'failed'; report.maintenanceLocked = !safeToUnlock; report.error = { code: error.code ?? 'MIGRATION_CHECK_FAILED', message: error.message }
  throw Object.assign(new Error('Files routing migration failed; ' + (safeToUnlock ? 'original state preserved' : 'runtime roles remain locked')), { cause: error, report })
 } finally {
  if (safeToUnlock) for (const role of locked) await query('ALTER USER ?@? ACCOUNT UNLOCK', [role.user, '127.0.0.1'])
  if (acquired) await query("SELECT RELEASE_LOCK('mokelay:lark:model-install')")
  report.completedAt = new Date().toISOString()
 }
}

export async function runRoutingMigration(command) {
 const plan = command === docsSpaceMember.id ? docsSpaceMember : command === docsContributors.id ? docsContributors : command === docsVisibility.id ? docsVisibility : command === calendarBusy.id ? calendarBusy : command === calendarGrants.id ? calendarGrants : command === calendarReminder.id ? calendarReminder : command === calendarVisibility.id ? calendarVisibility : command === taskRelations.id ? taskRelations : command === taskGrants.id ? taskGrants : command === taskRelation.id ? taskRelation : command === taskVisibility.id ? taskVisibility : command === scan.id ? scan : media
 assert.equal(command, plan.id)
 await import('dotenv/config')
 const root = resolve(process.env.LARK_SPEC_ROOT ?? '../../../mokelay-lark-workspace')
 const read = async name => JSON.parse(await readFile(resolve(root, 'design/platform/db/mysql', name), 'utf8'))
 const migration = await read('migrations/'+plan.id+'.json'), model = await read('schema.manifest.json'), security = await read('security.manifest.json')
 const validation = JSON.parse(await readFile('artifacts/lark-mysql-security-validation.json', 'utf8'))
 assert.equal(validation.status, 'passed'); assert.equal(validation.securitySha256, sha(security))
 // Reconstruct earlier validated snapshots from append-only migrations.
 // Every intermediate snapshot is SHA-checked before any database is opened.
 for (const later of [docsSpaceMember,docsContributors,docsVisibility,calendarBusy,calendarGrants,calendarReminder,calendarVisibility,taskRelations,taskGrants,taskRelation,taskVisibility]) {
  if (sha(security)===migration.toSecuritySha256) break
  const addition=await read('migrations/'+later.id+'.json')
  if (sha(security)!==addition.toSecuritySha256) continue
  assert.deepEqual(addition.afterProcedureGrants,security.procedureGrants)
  for(const step of addition.additions) {
   const index=security.statements.findIndex(s=>key(s)===key(step))
   assert.deepEqual(security.statements[index],step)
   security.statements.splice(index,1)
  }
  security.procedureGrants=addition.beforeProcedureGrants
  for(const patch of addition.securityReverseMetadata) {
   assert.deepEqual(patch.path,['sources'])
   security.sources=patch.value
  }
  assert.equal(sha(security),addition.fromSecuritySha256)
 }
 assert.equal(sha(security),migration.toSecuritySha256)
 const target = new URL(process.env.Lark_DATABASE_URL)
 assert.equal(target.protocol, 'mysql:'); assert.equal(target.pathname, '/lark'); assert.ok(['localhost', '127.0.0.1', '::1'].includes(target.hostname))
 const connection = await mysql.createConnection({ socketPath: process.env.LARK_MYSQL_ADMIN_SOCKET ?? '/tmp/mysql.sock', user: process.env.LARK_MYSQL_ADMIN_USER ?? 'root', database: 'lark' })
 let report
 try { report = await applyRoutingMigration(plan, { connection, migration, model, security, credentialsFile: resolve('artifacts/lark-mysql-local.env'), rollbackDirectory: resolve('artifacts/mysql-migrations') }) }
 catch (error) { report = error.report ?? { status: 'failed', error: { code: error.code ?? 'MIGRATION_CHECK_FAILED', message: error.message } }; process.exitCode = 1 }
 finally { await connection.end() }
 await writeFile('artifacts/lark-mysql-'+plan.report+'-migration.json', JSON.stringify(report, null, 2) + '\n', { mode: 0o600 }); console.log(JSON.stringify(report, null, 2))
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await runRoutingMigration(media.id)

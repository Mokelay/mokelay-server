import 'dotenv/config'
import assert from 'node:assert/strict'
import mysql from 'mysql2/promise'
import { createHash, randomBytes } from 'node:crypto'
import { readFile, writeFile, rename, stat, mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import { parse } from 'dotenv'

const root = resolve(process.env.LARK_SPEC_ROOT ?? '../../../mokelay-lark-workspace')
const migration = JSON.parse(await readFile(resolve(root, 'design/platform/db/mysql/migrations/0019-contact-channel-index.json'), 'utf8'))
const security = JSON.parse(await readFile(resolve(root, 'design/platform/db/mysql/security.manifest.json'), 'utf8'))
const sha = value => createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex')
assert.equal(migration.toSecuritySha256, sha(security))
assert.equal(migration.modelSha256, security.modelSha256)
assert.deepEqual(migration.beforeProcedureGrants.web,migration.afterProcedureGrants.web)
const validation = JSON.parse(await readFile('artifacts/lark-mysql-security-validation.json', 'utf8'))
assert.equal(validation.status, 'passed'); assert.equal(validation.securitySha256, migration.toSecuritySha256)
const configured = new URL(process.env.Lark_DATABASE_URL)
assert.equal(configured.protocol, 'mysql:'); assert.equal(configured.pathname, '/lark')
assert.ok(['127.0.0.1', 'localhost', '::1'].includes(configured.hostname))
const file = resolve('artifacts/lark-mysql-local.env')
assert.equal((await stat(file)).mode & 0o077, 0)
const originalCredentials = await readFile(file, 'utf8'), credentials = parse(originalCredentials)
assert.ok([migration.fromSecuritySha256, migration.toSecuritySha256].includes(credentials.LARK_MYSQL_SECURITY_SHA256))
const roles = [['web','Lark_DATABASE_URL'],['worker','LARK_WORKER_DATABASE_URL']].map(([role,key]) => {
  const url = new URL(credentials[key]); assert.equal(url.pathname, '/lark_runtime'); assert.equal(url.hostname, '127.0.0.1')
  const user = decodeURIComponent(url.username); assert.match(user, new RegExp('^lk_' + role + '_[a-f0-9]{12}$'))
  return { role, user, key }
})
const admin = await mysql.createConnection({ socketPath: process.env.LARK_MYSQL_ADMIN_SOCKET ?? '/tmp/mysql.sock', user: process.env.LARK_MYSQL_ADMIN_USER ?? 'root', database: 'lark' })
const query = async (sql, values = []) => (await admin.query(sql, values))[0]
// Include any independently provisioned operator login because this migration
// replaces its Job visibility policy. Credentials never enter migration output.
for (const row of await query("SELECT username FROM _mokelay_runtime_identities WHERE role='operator'")) {
  assert.match(row.username, /^lk_operator_[a-f0-9]{12}$/)
  roles.push({role:'operator',user:row.username,key:'LARK_OPERATOR_DATABASE_URL'})
}
const key = step => 'security:' + step.kind + ':' + step.name
const qualified = sql => sql.replaceAll('{{base}}','`lark`').replaceAll('{{views}}','`lark_runtime`')
const report = { dialect:'mysql', database:'lark', migration:migration.id, fromSecuritySha256:migration.fromSecuritySha256, toSecuritySha256:migration.toSecuritySha256, status:'running', applied:[], dataMutation:false }
let locked = false, accountsLocked = false, safeToUnlock = true
const replaced = [], created = [], granted = []
const worker = roles.find(role => role.role === 'worker')
const qualifiedUser = "'" + worker.user + "'@'127.0.0.1'"
assert.deepEqual(migration.beforeGrants.mokelay_app,migration.afterGrants.mokelay_app)
assert.deepEqual(security.grants,migration.afterGrants)
const grantChanges = ['INSERT','UPDATE'].map(operation=>({table:'ct_verified_channel',operation,columns:migration.afterGrants.mokelay_worker.ct_verified_channel[operation]}))
assert.deepEqual(migration.beforeGrants.mokelay_worker.ct_verified_channel,{SELECT:['*']})
assert.deepEqual(migration.afterGrants.mokelay_worker.ct_verified_channel,{SELECT:['*'],INSERT:['kind','lookup_hmac','member_id','public_id','tenant_id','verified_at'],UPDATE:['lookup_hmac','revoked_at','row_version','updated_at','verified_at']})
for(const [table,grants] of Object.entries(migration.afterGrants.mokelay_worker)) if(table!=='ct_verified_channel')assert.deepEqual(grants,migration.beforeGrants.mokelay_worker[table])
const normalize = sql => sql.replace(/^CREATE DEFINER=`[^`]+`@`[^`]+` /,'CREATE ').replaceAll('`','').replace(/\blark\./g,'').replace(/\s+/g,' ').trim()
async function verifyGuard(step) {
  if (step.kind === 'procedure') {
    const probe = '_mokelay_verify_' + randomBytes(8).toString('hex')
    try {
      await query(qualified(step.sql).replace('`'+step.name+'`','`'+probe+'`'))
      const [actual] = await query('SHOW CREATE PROCEDURE lark_runtime.`'+step.name+'`'), [expected] = await query('SHOW CREATE PROCEDURE lark_runtime.`'+probe+'`')
      assert.equal(actual['Create Procedure'].replace('`'+step.name+'`','`__probe__`'),expected['Create Procedure'].replace('`'+probe+'`','`__probe__`'))
    } finally { await query('DROP PROCEDURE IF EXISTS lark_runtime.`'+probe+'`') }
    return
  }
  if (step.kind === 'view') {
    // Compare MySQL's canonical live definition against an isolated expected
    // view, rather than comparing server-rewritten SQL with source formatting.
    const probe = '_mokelay_verify_' + randomBytes(8).toString('hex')
    const statement = qualified(step.sql).replace('`lark_runtime`.`' + step.name + '` AS', '`lark_runtime`.`' + probe + '` AS')
    assert.notEqual(statement, qualified(step.sql))
    try {
      await query(statement)
      const [expected] = await query('SHOW CREATE VIEW `lark_runtime`.`' + probe + '`')
      const [actual] = await query('SHOW CREATE VIEW `lark_runtime`.`' + step.name + '`')
      for (const row of [expected, actual]) {
        assert.ok(row['Create View'].includes('ALGORITHM=MERGE'))
        assert.ok(row['Create View'].includes('SQL SECURITY DEFINER'))
      }
      const body = row => row['Create View'].slice(row['Create View'].indexOf(' AS ') + 4)
      assert.equal(body(actual), body(expected), 'Live security view drift: ' + step.name)
    } finally { await query('DROP VIEW IF EXISTS `lark_runtime`.`' + probe + '`') }
    return
  }
  const [row] = await query('SHOW CREATE TRIGGER `lark`.`' + step.name + '`')
  assert.equal(normalize(row['SQL Original Statement']), normalize(qualified(step.sql)), 'Live security guard drift: ' + step.name)
}
async function verifyGrants(expected) {
  for (const role of roles) {
    const rows = await query("SELECT Routine_name AS name,Proc_priv AS privileges FROM mysql.procs_priv WHERE Db='lark_runtime' AND User=? AND Host='127.0.0.1' AND Routine_type='PROCEDURE'",[role.user])
    assert.deepEqual(rows.filter(row=>String(row.privileges).split(',').includes('Execute')).map(row=>row.name).sort(),[...(expected[role.role]??[])].sort())
  }
}
async function verifyWorkerColumns(expected) {
  for (const [table, grants] of Object.entries(expected)) {
    const actual = {}
    for (const row of await query("SELECT PRIVILEGE_TYPE AS operation FROM information_schema.TABLE_PRIVILEGES WHERE GRANTEE=? AND TABLE_SCHEMA='lark_runtime' AND TABLE_NAME=?", [qualifiedUser, table])) actual[row.operation] = ['*']
    for (const row of await query("SELECT PRIVILEGE_TYPE AS operation,COLUMN_NAME AS field FROM information_schema.COLUMN_PRIVILEGES WHERE GRANTEE=? AND TABLE_SCHEMA='lark_runtime' AND TABLE_NAME=?", [qualifiedUser, table])) {
      if (!actual[row.operation]?.includes('*')) (actual[row.operation] ??= []).push(row.field)
    }
    for (const fields of Object.values(actual)) fields.sort()
    assert.deepEqual(actual, grants, 'Unexpected Worker privileges: ' + table)
  }
}
async function changeGrant(change, forward) {
  assert.ok(['INSERT','UPDATE','DELETE'].includes(change.operation))
  for (const field of [change.table, ...change.columns.filter(field => field !== '*')]) assert.match(field, /^[a-z_][a-z_0-9]*$/)
  const columns = change.columns.includes('*') ? '' : '(' + change.columns.map(field => '`' + field + '`').join(',') + ')'
  await query((forward ? 'GRANT ' : 'REVOKE ') + change.operation + columns + ' ON lark_runtime.`' + change.table + '` ' + (forward ? 'TO' : 'FROM') + ' ?@?', [worker.user, '127.0.0.1'])
}
const grantsTouched = []

async function replace(step) {
  assert.ok(['function','procedure','view','guard'].includes(step.kind)); assert.match(step.name,/^[a-zA-Z_][a-zA-Z_0-9]*$/)
  if (step.kind === 'view') { await query(qualified(step.sql.replace('CREATE ALGORITHM=', 'CREATE OR REPLACE ALGORITHM='))); return }
  const kind = step.kind === 'guard' ? 'TRIGGER' : step.kind.toUpperCase(), schema = step.kind === 'guard' ? 'lark' : 'lark_runtime'
  await query('DROP ' + kind + ' IF EXISTS `' + schema + '`.`' + step.name + '`')
  await query('USE `' + schema + '`')
  try { await query(qualified(step.sql)) } finally { await query('USE lark') }
  if (step.kind === 'procedure') for (const role of roles) if (migration.afterProcedureGrants[role.role]?.includes(step.name)) await query('GRANT EXECUTE ON PROCEDURE lark_runtime.`'+step.name+'` TO ?@?',[role.user,'127.0.0.1'])
}
try {
  assert.equal(Number((await query("SELECT GET_LOCK('mokelay:lark:model-install',10) AS acquired"))[0].acquired),1); locked=true
  await query("SET time_zone='+00:00'"); await query('SET NAMES utf8mb4 COLLATE utf8mb4_0900_as_cs')
  const ledger = new Map((await query('SELECT step_key,statement_sha FROM _mokelay_schema_steps')).map(r=>[r.step_key,r.statement_sha]))
  for (const step of migration.steps) {
    assert.equal(key(step.before),key(step.after)); assert.equal(sha(step.before.sql),step.before.sha256); assert.equal(sha(step.after.sql),step.after.sha256)
    assert.deepEqual(security.statements.find(s=>key(s)===key(step.after)),step.after)
    assert.equal(ledger.get(key(step.before)), credentials.LARK_MYSQL_SECURITY_SHA256===migration.toSecuritySha256?step.after.sha256:step.before.sha256, 'Unexpected installed object revision')
    await verifyGuard(credentials.LARK_MYSQL_SECURITY_SHA256 === migration.toSecuritySha256 ? step.after : step.before)
  }
  const already = credentials.LARK_MYSQL_SECURITY_SHA256 === migration.toSecuritySha256
  assert.deepEqual(security.procedureGrants,migration.afterProcedureGrants)
  for (const step of migration.additions) {
    assert.equal(step.kind,'procedure');assert.match(step.name,/^[a-z_][a-z_0-9]*$/);assert.equal(sha(step.sql),step.sha256)
    assert.deepEqual(security.statements.find(current=>key(current)===key(step)),step)
    assert.ok(migration.afterProcedureGrants.worker.includes(step.name));assert.ok(!migration.afterProcedureGrants.web.includes(step.name))
    if(already) await verifyGuard(step)
    else assert.equal((await query("SELECT ROUTINE_NAME FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA='lark_runtime' AND ROUTINE_NAME=?",[step.name])).length,0)
  }
  for (const step of security.statements) {
    const before = !already ? migration.steps.find(change => key(change.after) === key(step))?.before : undefined
    assert.equal(ledger.get(key(step)), !already&&migration.additions.some(add=>key(add)===key(step))?undefined:(before ?? step).sha256, 'Unexpected installed security revision: ' + key(step))
  }
  assert.equal((await query('SELECT security_sha256 FROM lark_runtime._mokelay_runtime_status'))[0].security_sha256,credentials.LARK_MYSQL_SECURITY_SHA256)
  await verifyGrants(already ? migration.afterProcedureGrants : migration.beforeProcedureGrants)
  await verifyWorkerColumns({ct_verified_channel:(already?migration.afterGrants:migration.beforeGrants).mokelay_worker.ct_verified_channel})
  if (already) {
    assert.equal((await query('SELECT security_sha256 FROM lark_runtime._mokelay_runtime_status'))[0].security_sha256,migration.toSecuritySha256)
    report.status='already_applied'
  } else {
    for (const role of roles) {
      assert.deepEqual(await query('SELECT role FROM _mokelay_runtime_identities WHERE username=?',[role.user]),[{role:role.role}])
      assert.equal((await query("SELECT ACCOUNT_LOCKED FROM mysql.user WHERE User=? AND Host='127.0.0.1'",[role.user]))[0].ACCOUNT_LOCKED,'N')
      assert.equal((await query('SELECT ID FROM information_schema.PROCESSLIST WHERE USER=?',[role.user])).length,0,'Local runtime must have no active connections during migration')
    }
    // Only the owned runtime accounts are locked; no tables or user data are removed.
    accountsLocked=true
    for (const role of roles) await query('ALTER USER ?@? ACCOUNT LOCK',[role.user,'127.0.0.1'])
    for (const role of roles) assert.equal((await query('SELECT ID FROM information_schema.PROCESSLIST WHERE USER=?',[role.user])).length,0,'A runtime connected during migration preparation')
    await mkdir('artifacts/mysql-migrations',{recursive:true})
    await writeFile('artifacts/mysql-migrations/'+migration.id+'.rollback.json',JSON.stringify({migration,beforeGrants:migration.beforeProcedureGrants},null,2)+'\n',{mode:0o600})
    try {
      for (const step of migration.steps) { replaced.push(step); await replace(step.after); await query('UPDATE _mokelay_schema_steps SET statement_sha=? WHERE step_key=?',[step.after.sha256,key(step.after)]);report.applied.push(key(step.after)) }
      for (const step of migration.additions) {
        await query(qualified(step.sql));created.push(step)
        await query('GRANT EXECUTE ON PROCEDURE lark_runtime.`'+step.name+'` TO ?@?',[worker.user,'127.0.0.1']);granted.push(step)
        await verifyGuard(step);await query('INSERT INTO _mokelay_schema_steps(step_key,statement_sha) VALUES(?,?)',[key(step),step.sha256]);report.applied.push(key(step))
      }
      for(const change of grantChanges){await changeGrant(change,true);grantsTouched.push(change);report.applied.push('grant:'+change.table+':'+change.operation)}
      await verifyWorkerColumns({ct_verified_channel:migration.afterGrants.mokelay_worker.ct_verified_channel})
      await verifyGrants(migration.afterProcedureGrants)
      for (const step of migration.steps) await verifyGuard(step.after)
      await query('CREATE OR REPLACE SQL SECURITY DEFINER VIEW lark_runtime._mokelay_runtime_status AS SELECT lark_runtime.actor_role() AS role,? AS security_sha256',[migration.toSecuritySha256])
      credentials.LARK_MYSQL_SECURITY_SHA256=migration.toSecuritySha256
      await writeFile(file+'.next',Object.entries(credentials).map(([k,v])=>k+'='+v).join('\n')+'\n',{mode:0o600})
      await rename(file+'.next',file)
      report.status='passed'
    } catch (error) {
      safeToUnlock=false
      for(const change of grantsTouched.reverse())await changeGrant(change,false)
      await verifyWorkerColumns({ct_verified_channel:migration.beforeGrants.mokelay_worker.ct_verified_channel})
      for (const step of replaced.reverse()) { await replace(step.before); await query('UPDATE _mokelay_schema_steps SET statement_sha=? WHERE step_key=?',[step.before.sha256,key(step.before)]) }
      for (const step of granted.reverse()) await query('REVOKE EXECUTE ON PROCEDURE lark_runtime.`'+step.name+'` FROM ?@?',[worker.user,'127.0.0.1'])
      for (const step of created.reverse()) {await query('DROP PROCEDURE lark_runtime.`'+step.name+'`');await query('DELETE FROM _mokelay_schema_steps WHERE step_key=?',[key(step)])}
      await verifyGrants(migration.beforeProcedureGrants)
      for (const step of migration.steps) await verifyGuard(step.before)
      await query('CREATE OR REPLACE SQL SECURITY DEFINER VIEW lark_runtime._mokelay_runtime_status AS SELECT lark_runtime.actor_role() AS role,? AS security_sha256',[migration.fromSecuritySha256])
      await writeFile(file,originalCredentials,{mode:0o600}); safeToUnlock=true; report.rolledBack=true
      throw error
    }
  }
} catch (error) {
  report.status='failed';report.error={code:error.code,message:error.sqlMessage??error.message};process.exitCode=1
} finally {
  if (accountsLocked && safeToUnlock) for(const role of roles) await query('ALTER USER ?@? ACCOUNT UNLOCK',[role.user,'127.0.0.1'])
  if (locked) await query("SELECT RELEASE_LOCK('mokelay:lark:model-install')")
  await admin.end();report.completedAt=new Date().toISOString()
  await writeFile('artifacts/lark-mysql-contact-pair-locks-migration.json',JSON.stringify(report,null,2)+'\n')
  console.log(JSON.stringify(report,null,2))
}

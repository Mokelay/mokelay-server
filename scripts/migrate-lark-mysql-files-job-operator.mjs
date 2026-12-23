import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parse } from 'dotenv'
import mysql from 'mysql2/promise'
const sha = v => createHash('sha256').update(typeof v === 'string' ? v : JSON.stringify(v)).digest('hex')
const q = v => { assert.match(v, /^[a-zA-Z_][a-zA-Z_0-9]*$/); return '`' + v + '`' }
const qualified = sql => sql.replaceAll('{{base}}', '`lark`').replaceAll('{{views}}', '`lark_runtime`')
const roleNames = { web: 'mokelay_app', worker: 'mokelay_worker', retention: 'auth_retention', operator: 'mokelay_job_operator' }

/** Add bounded queue-derived operator reads without domain write authority.
 * All installed accounts remain locked throughout policy changes and rollback. */
export async function applyFilesJobOperatorMigration({ connection, migration, model, security, credentialsFile, rollbackDirectory, fault }) {
 const query = async (sql, values = []) => (await connection.query(sql, values))[0]
 assert.equal(migration.id, '0033-files-job-operator'); assert.equal(sha(model), migration.modelSha256)
 assert.equal(sha(security), migration.toSecuritySha256); assert.equal(security.modelSha256, migration.modelSha256)
 assert.equal(sha(security.roles), migration.unchangedRolesSha256); assert.deepEqual(security.procedureGrants, migration.afterProcedureGrants)
 assert.equal(sha(security.grants), migration.afterGrantsSha256)
 const old = structuredClone(security)
 for (const patch of migration.securityReverseMetadata) { assert.equal(patch.path.length, 1); old[patch.path[0]] = patch.value }
 for (const change of migration.replacements) {
  assert.ok(['view','guard'].includes(change.after.kind)); assert.ok(['tenant','stored_object','managed_resource','file_upload','msg_upload','msg_conversation','platform_job','platform_consumer_receipt'].includes(change.after.table)); assert.equal(change.before.name, change.after.name); assert.equal(change.before.kind, change.after.kind)
  for (const step of [change.before, change.after]) assert.equal(sha(step.sql), step.sha256)
  assert.deepEqual(security.statements.find(s => s.kind === change.after.kind && s.name === change.after.name), change.after)
 }
 old.statements = old.statements.map(s => migration.replacements.find(c => c.after.name === s.name && c.after.kind === s.kind)?.before ?? s)
 assert.equal(sha(old), migration.fromSecuritySha256); assert.deepEqual(old.grants, migration.beforeGrants)
 const expectedGrants = structuredClone(old.grants)
 const readColumns = {
  tenant:['id','status'],managed_resource:['id','status','tenant_id'],
  stored_object:['bytes_committed_at','id','object_state','public_id','resource_id','scan_state','scan_version','sha256','size_bytes','tenant_id'],
  msg_conversation:['id','owner_tenant_id'],msg_upload:['conversation_id','expires_at','id','media_kind','owner_tenant_id','public_id','sha256','size_bytes','state'],
  file_upload:['expected_bytes','expected_sha256','expires_at','id','public_id','purpose','state','stored_object_id','tenant_id'],
 }
 for (const [table, columns] of Object.entries(readColumns)) { assert.deepEqual(old.grants.mokelay_job_operator[table],{}); expectedGrants.mokelay_job_operator[table]={SELECT:columns} }
 assert.deepEqual(security.grants, expectedGrants)
 assert.deepEqual([...migration.grantDelta].sort((a,b)=>a.table.localeCompare(b.table)),Object.entries(readColumns).map(([table,columns])=>({table,operation:'SELECT',columns})).sort((a,b)=>a.table.localeCompare(b.table)))
 assert.deepEqual(old.procedureGrants,migration.beforeProcedureGrants)
 const procedures=structuredClone(old.procedureGrants);procedures.operator=[...(procedures.operator??[]),'current_database_time'];assert.deepEqual(security.procedureGrants,procedures)
 assert.equal((await query('SELECT DATABASE() AS db'))[0].db, 'lark'); assert.equal((await stat(credentialsFile)).mode & 0o077, 0)
 const original = await readFile(credentialsFile, 'utf8'), credentials = parse(original)
 assert.ok([migration.fromSecuritySha256, migration.toSecuritySha256].includes(credentials.LARK_MYSQL_SECURITY_SHA256))
 const already = credentials.LARK_MYSQL_SECURITY_SHA256 === migration.toSecuritySha256
 const report = { migration:migration.id,dialect:'mysql',database:'lark',status:'running',dataMutation:false,fromSecuritySha256:migration.fromSecuritySha256,toSecuritySha256:migration.toSecuritySha256,grantDelta:migration.grantDelta,maintenanceRoles:[] }
 let acquired=false,safe=true; const locked=[],undo=[]
 const status = digest => query('CREATE OR REPLACE SQL SECURITY DEFINER VIEW lark_runtime._mokelay_runtime_status AS SELECT lark_runtime.actor_role() AS role,? AS security_sha256',[digest])
 async function verifyObject(step) {
  if(step.kind==='view') {
   const probe='_mokelay_verify_'+randomBytes(8).toString('hex'),source=qualified(step.sql),statement=source.replace('`lark_runtime`.'+q(step.name)+' AS','`lark_runtime`.'+q(probe)+' AS');assert.notEqual(source,statement)
   try{await query(statement);const[a]=await query('SHOW CREATE VIEW lark_runtime.'+q(step.name)),[b]=await query('SHOW CREATE VIEW lark_runtime.'+q(probe));const body=row=>row['Create View'].slice(row['Create View'].indexOf(' AS ')+4);assert.equal(body(a),body(b),'Live view drift: '+step.name);for(const row of[a,b])assert.ok(row['Create View'].includes('ALGORITHM=MERGE')&&row['Create View'].includes('SQL SECURITY DEFINER'))}
   finally{await query('DROP VIEW IF EXISTS lark_runtime.'+q(probe))}return
  }
  assert.equal(step.kind,'guard');const match=qualified(step.sql).match(/ (BEFORE|AFTER) (INSERT|UPDATE|DELETE) ON [\s\S]+? FOR EACH ROW ([\s\S]+)$/);assert.ok(match)
  const rows=await query("SELECT EVENT_MANIPULATION AS operation,ACTION_TIMING AS timing,EVENT_OBJECT_TABLE AS name,ACTION_STATEMENT AS body FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA='lark' AND TRIGGER_NAME=?",[step.name])
  assert.deepEqual(rows,[{operation:match[2],timing:match[1],name:step.table,body:match[3]}],'Live row guard drift: '+step.name)
 }
 async function replace(step) {if(step.kind==='view'){await query(qualified(step.sql.replace('CREATE ALGORITHM=','CREATE OR REPLACE ALGORITHM=')));return}await query('DROP TRIGGER IF EXISTS lark.'+q(step.name));await query(qualified(step.sql))}
 async function verifyGrants(roles, definition) {
  for (const role of roles) {
   const allowed=definition.grants[roleNames[role.role]],expectedTables=['_mokelay_runtime_status:select'],expectedColumns=[]
   for (const [table, ops] of Object.entries(allowed)) for (const [op, fields] of Object.entries(ops)) {
    if (fields.includes('*')) expectedTables.push(table+':'+op.toLowerCase())
    else for (const field of fields) expectedColumns.push(table+':'+field+':'+op.toLowerCase())
   }
   const t=await query('SELECT Db AS db,Table_name AS name,Table_priv AS privileges FROM mysql.tables_priv WHERE User=? AND Host=?',[role.user,'127.0.0.1'])
   const c=await query('SELECT Db AS db,Table_name AS name,Column_name AS col,Column_priv AS privileges FROM mysql.columns_priv WHERE User=? AND Host=?',[role.user,'127.0.0.1'])
   for (const row of [...t,...c]) assert.equal(row.db,'lark_runtime')
   assert.deepEqual(t.flatMap(r=>String(r.privileges).split(',').filter(Boolean).map(p=>r.name+':'+p.toLowerCase())).sort(),expectedTables.sort(),'Runtime table authority drift')
   assert.deepEqual(c.flatMap(r=>String(r.privileges).split(',').filter(Boolean).map(p=>r.name+':'+r.col+':'+p.toLowerCase())).sort(),expectedColumns.sort(),'Runtime column authority drift')
   const g=(await query('SHOW GRANTS FOR ?@?',[role.user,'127.0.0.1'])).map(r=>String(Object.values(r)[0]))
   assert.ok(g.every(v=>v.startsWith('GRANT USAGE ON *.* TO ')||v.includes(' ON `lark_runtime`.')||v.includes(' ON PROCEDURE `lark_runtime`.')),'Unexpected global/schema authority')
   const p=await query('SELECT Db AS db,Routine_name AS name,Routine_type AS type,Proc_priv AS privileges FROM mysql.procs_priv WHERE User=? AND Host=?',[role.user,'127.0.0.1'])
   for (const row of p) { assert.equal(row.db,'lark_runtime');assert.equal(row.type,'PROCEDURE');assert.equal(String(row.privileges).toLowerCase(),'execute') }
   assert.deepEqual(p.map(r=>r.name).sort(),[...(definition.procedureGrants[role.role]??[])].sort())
  }
 }
 try {
  assert.equal(Number((await query("SELECT GET_LOCK('mokelay:lark:model-install',10) AS acquired"))[0].acquired),1);acquired=true
  await query("SET time_zone='+00:00'");await query('SET NAMES utf8mb4 COLLATE utf8mb4_0900_as_cs')
  const ledger=new Map((await query('SELECT step_key,statement_sha FROM _mokelay_schema_steps')).map(r=>[r.step_key,r.statement_sha]));let count=0
  for (const [prefix,definition] of [['',model],['security:',already?security:old]]) for (const step of definition.statements) { assert.equal(sha(step.sql),step.sha256);assert.equal(ledger.get(prefix+step.kind+':'+step.name),step.sha256);count++ }
  assert.equal(ledger.size,count);assert.equal((await query('SELECT security_sha256 FROM lark_runtime._mokelay_runtime_status'))[0].security_sha256,credentials.LARK_MYSQL_SECURITY_SHA256)
  for (const change of migration.replacements) await verifyObject(already?change.after:change.before)
  const roles=(await query('SELECT username AS user,role FROM _mokelay_runtime_identities ORDER BY role')).map(r=>({user:String(r.user),role:String(r.role)}))
  assert.equal(new Set(roles.map(r=>r.role)).size,roles.length);assert.ok(roles.some(r=>r.role==='web'));const worker=roles.find(r=>r.role==='worker');assert.ok(worker);const operator=roles.find(r=>r.role==='operator');report.operatorInstalled=Boolean(operator)
  assert.ok(roles.every(r=>Object.hasOwn(roleNames,r.role)));report.maintenanceRoles=roles.map(r=>r.role)
  for (const role of roles) { q(role.user);assert.equal((await query('SELECT ACCOUNT_LOCKED FROM mysql.user WHERE User=? AND Host=?',[role.user,'127.0.0.1']))[0]?.ACCOUNT_LOCKED,'N');assert.equal((await query('SELECT ID FROM information_schema.PROCESSLIST WHERE USER=?',[role.user])).length,0,'Runtime has active connections: '+role.role) }
  await verifyGrants(roles,already?security:old)
  if(already){report.status='already_applied';return report}
  for(const role of roles){await query('ALTER USER ?@? ACCOUNT LOCK',[role.user,'127.0.0.1']);locked.push(role)}
  for(const role of roles)assert.equal((await query('SELECT ID FROM information_schema.PROCESSLIST WHERE USER=?',[role.user])).length,0,'Runtime connected during maintenance')
  await mkdir(rollbackDirectory,{recursive:true});await writeFile(resolve(rollbackDirectory,migration.id+'.rollback.json'),JSON.stringify({migration},null,2)+'\n',{mode:0o600});safe=false
  try {
   for(const change of migration.replacements){undo.push(()=>replace(change.before));await replace(change.after);await fault?.(change.after.kind+':'+change.after.name)}
   for(const delta of operator?migration.grantDelta:[]){const columns=delta.columns.map(q).join(',');await query('GRANT '+delta.operation+' ('+columns+') ON lark_runtime.'+q(delta.table)+' TO ?@?',[operator.user,'127.0.0.1']);undo.push(()=>query('REVOKE '+delta.operation+' ('+columns+') ON lark_runtime.'+q(delta.table)+' FROM ?@?',[operator.user,'127.0.0.1']));await fault?.('grant:'+delta.table)}
   if(operator){await query('GRANT EXECUTE ON PROCEDURE lark_runtime.current_database_time TO ?@?',[operator.user,'127.0.0.1']);undo.push(()=>query('REVOKE EXECUTE ON PROCEDURE lark_runtime.current_database_time FROM ?@?',[operator.user,'127.0.0.1']));await fault?.('procedure:current_database_time')}
   await query('FLUSH PRIVILEGES');await fault?.('privileges');await verifyGrants(roles,security)
   for(const change of migration.replacements){await verifyObject(change.after);await query('UPDATE _mokelay_schema_steps SET statement_sha=? WHERE step_key=?',[change.after.sha256,'security:'+change.after.kind+':'+change.after.name])}
   await fault?.('ledger');await status(migration.toSecuritySha256);await fault?.('status')
   const pattern=/^(?:export[ \t]+)?LARK_MYSQL_SECURITY_SHA256=[^\r\n]*$/gm;assert.equal([...original.matchAll(pattern)].length,1)
   const next=original.replace(pattern,'LARK_MYSQL_SECURITY_SHA256='+migration.toSecuritySha256);await writeFile(credentialsFile+'.next',next,{mode:0o600});await rename(credentialsFile+'.next',credentialsFile);await fault?.('credentials')
   safe=true;report.status='passed'
  } catch(error) {
   for(const action of undo.reverse())await action();await query('FLUSH PRIVILEGES')
   for(const change of migration.replacements){await verifyObject(change.before);await query('UPDATE _mokelay_schema_steps SET statement_sha=? WHERE step_key=?',[change.before.sha256,'security:'+change.before.kind+':'+change.before.name])}
   await status(migration.fromSecuritySha256);await writeFile(credentialsFile,original,{mode:0o600});await verifyGrants(roles,old);safe=true;report.rolledBack=true;throw error
  }
  return report
 } catch(error){report.status='failed';report.maintenanceLocked=!safe;report.error={code:error.code??'MIGRATION_CHECK_FAILED',message:error.message};throw Object.assign(new Error('Files Job operator migration failed; '+(safe?'original state preserved':'runtime roles remain locked')),{cause:error,report})}
 finally{if(safe)for(const role of locked)await query('ALTER USER ?@? ACCOUNT UNLOCK',[role.user,'127.0.0.1']);if(acquired)await query("SELECT RELEASE_LOCK('mokelay:lark:model-install')");report.completedAt=new Date().toISOString()}
}
async function main(){
 await import('dotenv/config');const root=resolve(process.env.LARK_SPEC_ROOT??'../../../mokelay-lark-workspace'),read=async n=>JSON.parse(await readFile(resolve(root,'design/platform/db/mysql',n),'utf8'))
 const migration=await read('migrations/0033-files-job-operator.json'),model=await read('schema.manifest.json'),security=await read('security.manifest.json')
 const schemaResult=JSON.parse(await readFile('artifacts/lark-mysql-schema-validation.json','utf8'));assert.equal(schemaResult.status,'passed');assert.equal(schemaResult.schemaSha256,migration.modelSha256)
 const v=JSON.parse(await readFile('artifacts/lark-mysql-security-validation.json','utf8'));assert.equal(v.status,'passed');assert.equal(v.securitySha256,migration.toSecuritySha256)
 const target=new URL(process.env.Lark_DATABASE_URL);assert.equal(target.protocol,'mysql:');assert.equal(target.pathname,'/lark');assert.ok(['127.0.0.1','localhost','::1'].includes(target.hostname))
 const connection=await mysql.createConnection({socketPath:process.env.LARK_MYSQL_ADMIN_SOCKET??'/tmp/mysql.sock',user:process.env.LARK_MYSQL_ADMIN_USER??'root',database:'lark'});let report
 try{report=await applyFilesJobOperatorMigration({connection,migration,model,security,credentialsFile:resolve('artifacts/lark-mysql-local.env'),rollbackDirectory:resolve('artifacts/mysql-migrations')})}
 catch(e){report=e.report??{status:'failed',error:{code:e.code??'MIGRATION_CHECK_FAILED',message:e.message}};process.exitCode=1}finally{await connection.end()}
 await writeFile('artifacts/lark-mysql-files-job-operator-migration.json',JSON.stringify(report,null,2)+'\n',{mode:0o600});console.log(JSON.stringify(report,null,2))
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href)await main()

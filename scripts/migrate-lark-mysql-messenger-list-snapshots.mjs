import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { readFile, writeFile, rename, stat, mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import mysql from 'mysql2/promise'
import { parse } from 'dotenv'

const sha = value => createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex')
const q = value => { assert.match(value, /^[a-zA-Z_][a-zA-Z_0-9]*$/); return '`' + value + '`' }
const qualify = value => value.replaceAll('{{base}}', '`lark`').replaceAll('{{views}}', '`lark_runtime`')
const key = (domain, s) => (domain === 'security' ? 'security:' : '') + s.kind + ':' + s.name
const roleNames = { web: 'mokelay_app', worker: 'mokelay_worker', retention: 'auth_retention', operator: 'mokelay_job_operator' }
const tableNames = ['msg_list_snapshot', 'msg_list_snapshot_item']

/** Restore only explicit, pinned reverse metadata. The old revision is never
 * inferred from whichever current workspace manifest happens to be installed. */
export function snapshotMigrationBefore(migration, model, security) {
  assert.equal(migration.id, '0034-messenger-list-snapshots')
  assert.deepEqual(migration.newTechnicalTables, tableNames)
  assert.equal(sha(model), migration.toModelSha256); assert.equal(sha(security), migration.toSecuritySha256)
  assert.equal(security.modelSha256, migration.toModelSha256)
  const oldModel = structuredClone(model), oldSecurity = structuredClone(security)
  const remove = (source, additions, domain) => source.statements.filter(s => !additions.some(a => key(domain, a) === key(domain, s)))
  oldModel.statements = remove(oldModel, migration.modelAdditions, 'model')
  oldModel.tables = oldModel.tables.filter(t => !tableNames.includes(t.name))
  oldSecurity.statements = remove(oldSecurity, migration.securityAdditions, 'security').map(s => migration.securityReplacements.find(r => key('security', r.after) === key('security', s))?.before ?? s)
  for (const [target, patches, allowed] of [[oldModel, migration.schemaReverseMetadata, ['tableCount', 'sources']], [oldSecurity, migration.securityReverseMetadata, ['modelSha256', 'sources']]]) {
    assert.deepEqual(patches.map(p => p.path.join('.')).sort(), [...allowed].sort())
    for (const patch of patches) { assert.equal(patch.path.length, 1); target[patch.path[0]] = patch.value }
  }
  for (const grants of Object.values(oldSecurity.grants)) for (const name of tableNames) delete grants[name]
  assert.equal(oldModel.tableCount, 229); assert.equal(model.tableCount, 231)
  assert.equal(sha(oldModel), migration.fromModelSha256); assert.equal(sha(oldSecurity), migration.fromSecuritySha256)
  assert.equal(sha(security.roles), migration.unchangedRolesSha256); assert.deepEqual(oldSecurity.roles, security.roles)
  assert.equal(sha(security.procedureGrants), migration.unchangedProcedureGrantsSha256); assert.deepEqual(oldSecurity.procedureGrants, security.procedureGrants)
  assert.equal(migration.securityReplacements.length, 1)
  assert.equal(migration.securityReplacements[0].after.kind, 'function'); assert.equal(migration.securityReplacements[0].after.name, 'context_value')
  const permittedNewFunctions = new Set(['current_app_account_id', 'current_app_session_id'])
  for (const [domain, source, additions] of [['model', model, migration.modelAdditions], ['security', security, migration.securityAdditions]]) for (const step of additions) {
    assert.equal(sha(step.sql), step.sha256); assert.deepEqual(source.statements.find(s => key(domain, s) === key(domain, step)), step)
    if (domain === 'model') { assert.ok(['table','trigger','foreign-key'].includes(step.kind)); assert.ok(tableNames.includes(step.table ?? step.name)) }
    else { assert.ok(['view','guard','function'].includes(step.kind)); assert.ok(step.kind === 'function' ? permittedNewFunctions.has(step.name) : tableNames.includes(step.table)) }
  }
  for (const change of migration.securityReplacements) { assert.equal(key('security',change.before),key('security',change.after)); for(const step of [change.before,change.after])assert.equal(sha(step.sql),step.sha256);assert.deepEqual(security.statements.find(s=>key('security',s)===key('security',change.after)),change.after) }
  const required = { mokelay_app:{msg_list_snapshot:{SELECT:['*'],INSERT:['*']},msg_list_snapshot_item:{SELECT:['*'],INSERT:['*']}}, mokelay_worker:{msg_list_snapshot:{SELECT:['expires_at','id','public_id'],DELETE:['*']},msg_list_snapshot_item:{SELECT:['id','snapshot_id'],DELETE:['*']}}, auth_retention:{msg_list_snapshot:{},msg_list_snapshot_item:{}}, mokelay_job_operator:{msg_list_snapshot:{},msg_list_snapshot_item:{}} }
  const expected = structuredClone(oldSecurity.grants)
  for(const [role, grants] of Object.entries(required))Object.assign(expected[role],grants)
  assert.deepEqual(security.grants,expected,'Only the new snapshot grants may change')
  const deltas=Object.entries(roleNames).flatMap(([role,name])=>tableNames.flatMap(table=>Object.entries(required[name][table]).map(([operation,columns])=>({role,table,operation,columns}))))
  assert.deepEqual([...migration.grantDelta].sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b))),deltas.sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b))))
  return { oldModel, oldSecurity }
}

/** Add two empty technical tables. Fault hooks are for private fixture tests only.
 * Existing business rows are never read for rewriting, backfilled, or deleted. */
export async function applyMessengerListSnapshotMigration({ connection, migration, model, security, credentialsFile, rollbackDirectory, fault }) {
  const { oldModel, oldSecurity } = snapshotMigrationBefore(migration, model, security)
  const query = async (statement, params=[]) => (await connection.query(statement,params))[0]
  // MySQL derives routine parameter/return collation from the selected
  // database, even for qualified CREATE FUNCTION names. Match the installer.
  async function createRuntimeRoutine(statement) {
    await query('USE lark_runtime')
    try { await query(statement) } finally { await query('USE lark') }
  }
  assert.equal((await query('SELECT DATABASE() AS db'))[0].db,'lark')
  assert.equal((await stat(credentialsFile)).mode & 0o077,0)
  const originalCredentials=await readFile(credentialsFile,'utf8'),credentials=parse(originalCredentials)
  assert.ok([migration.fromSecuritySha256,migration.toSecuritySha256].includes(credentials.LARK_MYSQL_SECURITY_SHA256))
  const already=credentials.LARK_MYSQL_SECURITY_SHA256===migration.toSecuritySha256
  const report={migration:migration.id,status:'running',database:'lark',dialect:'mysql',existingBusinessDataMutation:false,fromModelSha256:migration.fromModelSha256,toModelSha256:migration.toModelSha256,fromSecuritySha256:migration.fromSecuritySha256,toSecuritySha256:migration.toSecuritySha256,applied:[],maintenanceRoles:[]}
  let acquired=false,safe=true,roles=[]
  const undo=[],locked=[],priorLedger=new Map(),priorFingerprints=new Map()
  const allAdds=[...migration.modelAdditions.map(step=>({domain:'model',step})),...migration.securityAdditions.map(step=>({domain:'security',step}))]
  async function fingerprint(step) {
    const[row]=await query('SHOW CREATE '+step.kind.toUpperCase()+' lark.'+q(step.name))
    return sha(step.kind==='table'?row['Create Table'].replace(/ AUTO_INCREMENT=\d+/g,''):row['SQL Original Statement'])
  }
  async function verifyLedger(defModel,defSecurity) {
    const rows=await query('SELECT step_key,statement_sha FROM _mokelay_schema_steps'),actual=new Map(rows.map(r=>[r.step_key,r.statement_sha]));let count=0
    for(const[domain,definition]of[['model',defModel],['security',defSecurity]])for(const step of definition.statements){assert.equal(sha(step.sql),step.sha256);assert.equal(actual.get(key(domain,step)),step.sha256,'Installed ledger drift: '+key(domain,step));count++}
    assert.equal(actual.size,count,'Unexpected ledger object')
  }
  async function verifyExistingModel(definition) {
    const rows=await query('SELECT object_key,definition_sha FROM _mokelay_schema_objects'),stored=new Map(rows.map(r=>[r.object_key,r.definition_sha]))
    for(const step of definition.statements.filter(s=>['table','trigger'].includes(s.kind))){const k=key('model',step);assert.equal(stored.get(k),await fingerprint(step),'Live model drift: '+k)}
  }
  async function verifyFunction(step) {
    const probe='_mokelay_verify_'+randomBytes(8).toString('hex'),source=qualify(step.sql)
    const pattern=new RegExp('(CREATE FUNCTION\\s+`lark_runtime`\\.)`?'+step.name+'`?(\\s*\\()','i')
    const statement=source.replace(pattern,(_,prefix,tail)=>prefix+q(probe)+tail);assert.notEqual(statement,source)
    try{await createRuntimeRoutine(statement);const[a]=await query('SHOW CREATE FUNCTION lark_runtime.'+q(step.name)),[b]=await query('SHOW CREATE FUNCTION lark_runtime.'+q(probe));assert.equal(a['Create Function'].replace(q(step.name),'`__function__`'),b['Create Function'].replace(q(probe),'`__function__`'),'Live function drift: '+step.name);for(const field of ['sql_mode','character_set_client','collation_connection','Database Collation'])assert.equal(a[field],b[field],'Function context drift: '+step.name+':'+field)}
    finally{await query('DROP FUNCTION IF EXISTS lark_runtime.'+q(probe))}
  }
  async function verifyView(step) {
    const probe='_mokelay_verify_'+randomBytes(8).toString('hex'),source=qualify(step.sql),statement=source.replace('`lark_runtime`.'+q(step.name)+' AS','`lark_runtime`.'+q(probe)+' AS');assert.notEqual(statement,source)
    try{await query(statement);const[a]=await query('SHOW CREATE VIEW lark_runtime.'+q(step.name)),[b]=await query('SHOW CREATE VIEW lark_runtime.'+q(probe));const body=r=>r['Create View'].slice(r['Create View'].indexOf(' AS ')+4);assert.equal(body(a),body(b),'Live view drift: '+step.name);for(const row of[a,b])assert.ok(row['Create View'].includes('ALGORITHM=MERGE')&&row['Create View'].includes('SQL SECURITY DEFINER'))}
    finally{await query('DROP VIEW IF EXISTS lark_runtime.'+q(probe))}
  }
  async function verifyTrigger(step) {
    const source=qualify(step.sql),match=source.match(/ (BEFORE|AFTER) (INSERT|UPDATE|DELETE) ON [\s\S]+? FOR EACH ROW ([\s\S]+)$/);assert.ok(match)
    const rows=await query("SELECT EVENT_MANIPULATION AS operation,ACTION_TIMING AS timing,EVENT_OBJECT_TABLE AS name,ACTION_STATEMENT AS body FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA='lark' AND TRIGGER_NAME=?",[step.name])
    assert.deepEqual(rows,[{operation:match[2],timing:match[1],name:step.table,body:match[3]}],'Live trigger drift: '+step.name)
  }
  async function verifyTable(step) {
    const probe='_mokelay_verify_'+randomBytes(8).toString('hex'),source=step.sql,statement=source.replace('CREATE TABLE '+q(step.name)+' (','CREATE TABLE '+q(probe)+' (');assert.notEqual(statement,source)
    const fks=migration.modelAdditions.filter(s=>s.kind==='foreign-key'&&s.table===step.name),symbols=[]
    try{await query(statement);for(const fk of fks){const symbol='_mokelay_fk_'+randomBytes(8).toString('hex');symbols.push([symbol,fk.name]);await query(fk.sql.replace('ALTER TABLE '+q(step.name),'ALTER TABLE '+q(probe)).replace('CONSTRAINT '+q(fk.name),'CONSTRAINT '+q(symbol)))}const[a]=await query('SHOW CREATE TABLE lark.'+q(step.name)),[b]=await query('SHOW CREATE TABLE lark.'+q(probe));let expected=b['Create Table'].replace(q(probe),q(step.name)).replace(/ AUTO_INCREMENT=\d+/g,'');for(const[temporary,final]of symbols)expected=expected.replace(q(temporary),q(final));assert.equal(a['Create Table'].replace(/ AUTO_INCREMENT=\d+/g,''),expected,'Live new table drift: '+step.name)}
    finally{await query('DROP TABLE IF EXISTS lark.'+q(probe))}
  }
  async function verifyNewObjects() {
    for(const step of migration.modelAdditions.filter(s=>s.kind==='table'))await verifyTable(step)
    for(const step of migration.modelAdditions.filter(s=>s.kind==='trigger'))await verifyTrigger(step)
    for(const step of migration.securityAdditions){if(step.kind==='function')await verifyFunction(step);else if(step.kind==='view')await verifyView(step);else await verifyTrigger(step)}
    await verifyFunction(migration.securityReplacements[0].after)
  }
  async function verifyGrants(definition) {
    for(const role of roles){const allowed=definition.grants[roleNames[role.role]],expectedTables=['_mokelay_runtime_status:select'],expectedColumns=[]
      for(const[table,ops]of Object.entries(allowed))for(const[op,fields]of Object.entries(ops)){if(fields.includes('*'))expectedTables.push(table+':'+op.toLowerCase());else for(const field of fields)expectedColumns.push(table+':'+field+':'+op.toLowerCase())}
      const tables=await query('SELECT Db AS db,Table_name AS name,Table_priv AS privileges FROM mysql.tables_priv WHERE User=? AND Host=?',[role.user,'127.0.0.1']),columns=await query('SELECT Db AS db,Table_name AS name,Column_name AS col,Column_priv AS privileges FROM mysql.columns_priv WHERE User=? AND Host=?',[role.user,'127.0.0.1'])
      for(const row of[...tables,...columns])assert.equal(row.db,'lark_runtime')
      assert.deepEqual(tables.flatMap(r=>String(r.privileges).split(',').filter(Boolean).map(p=>r.name+':'+p.toLowerCase())).sort(),expectedTables.sort(),'Runtime table grant drift')
      assert.deepEqual(columns.flatMap(r=>String(r.privileges).split(',').filter(Boolean).map(p=>r.name+':'+r.col+':'+p.toLowerCase())).sort(),expectedColumns.sort(),'Runtime column grant drift')
      const grants=(await query('SHOW GRANTS FOR ?@?',[role.user,'127.0.0.1'])).map(r=>String(Object.values(r)[0]));assert.ok(grants.every(g=>g.startsWith('GRANT USAGE ON *.* TO ')||g.includes(' ON `lark_runtime`.')||g.includes(' ON PROCEDURE `lark_runtime`.')),'Unexpected schema/global grants')
      const routines=await query('SELECT Db AS db,Routine_name AS name,Routine_type AS type,Proc_priv AS privileges FROM mysql.procs_priv WHERE User=? AND Host=?',[role.user,'127.0.0.1']);for(const r of routines){assert.equal(r.db,'lark_runtime');assert.equal(r.type,'PROCEDURE');assert.equal(String(r.privileges).toLowerCase(),'execute')}assert.deepEqual(routines.map(r=>r.name).sort(),[...(definition.procedureGrants[role.role]??[])].sort())
    }
  }
  async function absence() {
    for(const name of tableNames)for(const schema of['lark','lark_runtime'])assert.equal((await query('SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA=? AND TABLE_NAME=?',[schema,name])).length,0,'Unexpected existing snapshot object')
    for(const step of migration.securityAdditions.filter(s=>s.kind==='function'))assert.equal((await query("SELECT ROUTINE_NAME FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA='lark_runtime' AND ROUTINE_NAME=?",[step.name])).length,0)
    for(const step of allAdds.map(x=>x.step).filter(s=>['guard','trigger'].includes(s.kind)))assert.equal((await query("SELECT TRIGGER_NAME FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA='lark' AND TRIGGER_NAME=?",[step.name])).length,0)
  }
  async function replaceFunction(step) {await query('DROP FUNCTION IF EXISTS lark_runtime.'+q(step.name));await createRuntimeRoutine(qualify(step.sql))}
  const status=digest=>query('CREATE OR REPLACE SQL SECURITY DEFINER VIEW lark_runtime._mokelay_runtime_status AS SELECT lark_runtime.actor_role() AS role,? AS security_sha256',[digest])
  async function restoreLedgers() {
    for(const{domain,step}of allAdds){await query('DELETE FROM _mokelay_schema_steps WHERE step_key=?',[key(domain,step)]);if(domain==='model'&&['table','trigger'].includes(step.kind))await query('DELETE FROM _mokelay_schema_objects WHERE object_key=?',[key(domain,step)])}
    for(const change of migration.securityReplacements)await query('UPDATE _mokelay_schema_steps SET statement_sha=? WHERE step_key=?',[change.before.sha256,key('security',change.before)])
  }
  try {
    assert.equal(Number((await query("SELECT GET_LOCK('mokelay:lark:model-install',10) AS acquired"))[0].acquired),1);acquired=true
    await query("SET time_zone='+00:00'");await query('SET NAMES utf8mb4 COLLATE utf8mb4_0900_as_cs')
    await verifyLedger(already?model:oldModel,already?security:oldSecurity)
    for(const row of await query('SELECT step_key,statement_sha FROM _mokelay_schema_steps'))priorLedger.set(row.step_key,row.statement_sha)
    for(const row of await query('SELECT object_key,definition_sha FROM _mokelay_schema_objects'))priorFingerprints.set(row.object_key,row.definition_sha)
    assert.equal((await query('SELECT security_sha256 FROM lark_runtime._mokelay_runtime_status'))[0].security_sha256,credentials.LARK_MYSQL_SECURITY_SHA256)
    await verifyExistingModel(already?model:oldModel);await verifyFunction(migration.securityReplacements[0][already?'after':'before'])
    if(already)await verifyNewObjects();else await absence()
    roles=(await query('SELECT username AS user,role FROM _mokelay_runtime_identities ORDER BY role')).map(r=>({user:String(r.user),role:String(r.role)}))
    assert.equal(new Set(roles.map(r=>r.role)).size,roles.length);assert.ok(roles.some(r=>r.role==='web')&&roles.some(r=>r.role==='worker'));assert.ok(roles.every(r=>Object.hasOwn(roleNames,r.role)));report.maintenanceRoles=roles.map(r=>r.role)
    for(const role of roles){q(role.user);const[row]=await query('SELECT ACCOUNT_LOCKED FROM mysql.user WHERE User=? AND Host=?',[role.user,'127.0.0.1']);assert.ok(row&&['N','Y'].includes(row.ACCOUNT_LOCKED));role.wasLocked=row.ACCOUNT_LOCKED==='Y';assert.equal((await query('SELECT ID FROM information_schema.PROCESSLIST WHERE USER=?',[role.user])).length,0,'Runtime has active connections: '+role.role)}
    await verifyGrants(already?security:oldSecurity)
    if(already){report.status='already_applied';return report}
    for(const role of roles)if(!role.wasLocked){await query('ALTER USER ?@? ACCOUNT LOCK',[role.user,'127.0.0.1']);locked.push(role)}
    for(const role of roles)assert.equal((await query('SELECT ID FROM information_schema.PROCESSLIST WHERE USER=?',[role.user])).length,0,'Runtime connected during maintenance preparation')
    await mkdir(rollbackDirectory,{recursive:true});await writeFile(resolve(rollbackDirectory,migration.id+'.rollback.json'),JSON.stringify({migration,roles,originalLedger:Object.fromEntries(priorLedger),originalFingerprints:Object.fromEntries(priorFingerprints)},null,2)+'\n',{mode:0o600})
    safe=false
    try {
      // Target statement order is canonical: tables, FK, integrity triggers.
      for(const step of migration.modelAdditions){await query(step.sql)
        if(step.kind==='table')undo.push(async()=>{const[row]=await query('SELECT COUNT(*) AS n FROM lark.'+q(step.name));assert.equal(Number(row.n),0,'Unexpected new metadata: preserve table and keep roles locked');await query('DROP TABLE lark.'+q(step.name))})
        else if(step.kind==='foreign-key')undo.push(()=>query('ALTER TABLE lark.'+q(step.table)+' DROP FOREIGN KEY '+q(step.name)))
        else undo.push(()=>query('DROP TRIGGER lark.'+q(step.name)))
        report.applied.push(key('model',step));await fault?.(key('model',step))
      }
      for(const change of migration.securityReplacements){undo.push(()=>replaceFunction(change.before));await replaceFunction(change.after);report.applied.push(key('security',change.after));await fault?.(key('security',change.after))}
      // Functions precede views; guards follow views according to canonical order.
      for(const step of migration.securityAdditions){if(step.kind==='function')await createRuntimeRoutine(qualify(step.sql));else await query(qualify(step.sql));undo.push(()=>query('DROP '+(step.kind==='guard'?'TRIGGER':step.kind.toUpperCase())+' '+(step.kind==='guard'?'lark.':'lark_runtime.')+q(step.name)));report.applied.push(key('security',step));await fault?.(key('security',step))}
      for(const delta of migration.grantDelta){const role=roles.find(r=>r.role===delta.role);if(!role)continue;const clause=delta.operation+(delta.columns.includes('*')?'':' ('+delta.columns.map(q).join(',')+')');await query('GRANT '+clause+' ON lark_runtime.'+q(delta.table)+' TO ?@?',[role.user,'127.0.0.1']);undo.push(()=>query('REVOKE '+clause+' ON lark_runtime.'+q(delta.table)+' FROM ?@?',[role.user,'127.0.0.1']));await fault?.('grant:'+delta.role+':'+delta.table+':'+delta.operation)}
      await verifyNewObjects();await verifyGrants(security)
      for(const{domain,step}of allAdds)await query('INSERT INTO _mokelay_schema_steps(step_key,statement_sha) VALUES (?,?)',[key(domain,step),step.sha256])
      for(const change of migration.securityReplacements)await query('UPDATE _mokelay_schema_steps SET statement_sha=? WHERE step_key=?',[change.after.sha256,key('security',change.after)])
      for(const step of migration.modelAdditions.filter(s=>['table','trigger'].includes(s.kind)))await query('INSERT INTO _mokelay_schema_objects(object_key,definition_sha) VALUES (?,?)',[key('model',step),await fingerprint(step)])
      await fault?.('ledgers');await verifyLedger(model,security);await status(migration.toSecuritySha256);await fault?.('status')
      const pattern=/^(?:export[ \t]+)?LARK_MYSQL_SECURITY_SHA256=[^\r\n]*$/gm;assert.equal([...originalCredentials.matchAll(pattern)].length,1,'Expected one explicit security fingerprint')
      await writeFile(credentialsFile+'.next',originalCredentials.replace(pattern,'LARK_MYSQL_SECURITY_SHA256='+migration.toSecuritySha256),{mode:0o600});await rename(credentialsFile+'.next',credentialsFile);await fault?.('credentials')
      safe=true;report.status='passed';report.newTechnicalTables=tableNames;report.existingOwnedTablesPreserved=229
    } catch(error) {
      report.originalError={code:error.code??'MIGRATION_CHECK_FAILED',message:error.message}
      for(const action of undo.reverse())await action()
      await restoreLedgers();await status(migration.fromSecuritySha256);await writeFile(credentialsFile,originalCredentials,{mode:0o600})
      await verifyLedger(oldModel,oldSecurity);await verifyExistingModel(oldModel);await verifyFunction(migration.securityReplacements[0].before);await verifyGrants(oldSecurity);await absence()
      assert.deepEqual(new Map((await query('SELECT object_key,definition_sha FROM _mokelay_schema_objects')).map(r=>[r.object_key,r.definition_sha])),priorFingerprints)
      safe=true;report.rolledBack=true;throw error
    }
    return report
  } catch(error) {
    report.status='failed';report.maintenanceLocked=!safe;report.error={code:error.code??'MIGRATION_CHECK_FAILED',message:error.message}
    throw Object.assign(new Error('Messenger snapshot migration failed; '+(safe?'original state preserved':'runtime roles remain locked')),{cause:error,report})
  } finally {
    const cleanupErrors=[]
    if(safe)for(const role of locked)try{await query('ALTER USER ?@? ACCOUNT UNLOCK',[role.user,'127.0.0.1'])}catch(error){cleanupErrors.push({action:'restore-role-lock',role:role.role,message:error.message});report.maintenanceLocked=true}
    if(acquired)try{await query("SELECT RELEASE_LOCK('mokelay:lark:model-install')")}catch(error){cleanupErrors.push({action:'release-maintenance-lock',message:error.message})}
    report.completedAt=new Date().toISOString()
    if(cleanupErrors.length){report.cleanupErrors=cleanupErrors;const previousFailure=report.status==='failed';report.status='failed';if(!previousFailure)throw Object.assign(new Error('Migration completed but maintenance cleanup failed'),{report})}
  }
}

async function main() {
  await import('dotenv/config')
  const root=resolve(process.env.LARK_SPEC_ROOT??'../../../mokelay-lark-workspace'),read=async name=>JSON.parse(await readFile(resolve(root,'design/platform/db/mysql',name),'utf8'))
  const migration=await read('migrations/0034-messenger-list-snapshots.json'),model=await read('schema.manifest.json'),security=await read('security.manifest.json')
  for(const[file,keyName,expected]of[['schema','schemaSha256',migration.toModelSha256],['security','securitySha256',migration.toSecuritySha256]]){const result=JSON.parse(await readFile('artifacts/lark-mysql-'+file+'-validation.json','utf8'));assert.equal(result.status,'passed');assert.equal(result[keyName],expected)}
  const target=new URL(process.env.Lark_DATABASE_URL);assert.equal(target.protocol,'mysql:');assert.equal(target.pathname,'/lark');assert.ok(['127.0.0.1','localhost','::1'].includes(target.hostname))
  const credentialsFile=resolve('artifacts/lark-mysql-local.env'),credentials=parse(await readFile(credentialsFile,'utf8'))
  const connection=await mysql.createConnection({socketPath:process.env.LARK_MYSQL_ADMIN_SOCKET??'/tmp/mysql.sock',user:process.env.LARK_MYSQL_ADMIN_USER??'root',database:'lark',supportBigNumbers:true,bigNumberStrings:true,dateStrings:true})
  let report
  try{for(const[role,name]of[['web','Lark_DATABASE_URL'],['worker','LARK_WORKER_DATABASE_URL']]){const url=new URL(credentials[name]);assert.equal(url.hostname,'127.0.0.1');assert.equal(url.pathname,'/lark_runtime');const[rows]=await connection.query('SELECT username FROM _mokelay_runtime_identities WHERE role=?',[role]);assert.deepEqual(rows,[{username:decodeURIComponent(url.username)}])}report=await applyMessengerListSnapshotMigration({connection,migration,model,security,credentialsFile,rollbackDirectory:resolve('artifacts/mysql-migrations')})}
  catch(error){report=error.report??{migration:migration.id,status:'failed',error:{code:error.code??'MIGRATION_CHECK_FAILED',message:error.message}};process.exitCode=1}
  finally{await connection.end()}
  await writeFile('artifacts/lark-mysql-messenger-list-snapshots-migration.json',JSON.stringify(report,null,2)+'\n',{mode:0o600});console.log(JSON.stringify(report,null,2))
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href)await main()

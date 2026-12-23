import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir,readFile,rename,stat,writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parse } from 'dotenv'
import mysql from 'mysql2/promise'

const sha=value=>createHash('sha256').update(typeof value==='string'?value:JSON.stringify(value)).digest('hex')
/** Grant-only maintenance migration. No business rows, table definitions, views,
 * guards, routines, other columns or other roles change. Test fault points are
 * restricted to the injected executor, never exposed by the CLI. */
export async function applyFilesGcQuotaMigration({connection,migration,model,security,credentialsFile,rollbackDirectory,fault}){
 const query=async(sql,values=[])=>(await connection.query(sql,values))[0]
 assert.equal(migration.id,'0028-files-gc-quota-release')
 assert.equal(sha(security),migration.toSecuritySha256);assert.equal(sha(model),migration.modelSha256)
 assert.equal(security.modelSha256,migration.modelSha256)
 assert.equal(sha(security.statements),migration.unchangedStatementsSha256)
 assert.equal(sha(security.roles),migration.unchangedRolesSha256)
 assert.equal(sha(security.procedureGrants),migration.unchangedProcedureGrantsSha256)
 assert.equal(sha(security.grants),migration.afterGrantsSha256)
 assert.deepEqual(security.grants.mokelay_worker.quota_reservation,{SELECT:['*'],UPDATE:['status']})
 const beforeGrants=structuredClone(security.grants);delete beforeGrants.mokelay_worker.quota_reservation.UPDATE
 assert.equal(sha(beforeGrants),migration.beforeGrantsSha256)
 assert.equal((await query('SELECT DATABASE() AS name'))[0].name,'lark')
 assert.equal((await stat(credentialsFile)).mode&0o077,0)
 const original=await readFile(credentialsFile,'utf8'),credentials=parse(original)
 assert.ok([migration.fromSecuritySha256,migration.toSecuritySha256].includes(credentials.LARK_MYSQL_SECURITY_SHA256))
 const already=credentials.LARK_MYSQL_SECURITY_SHA256===migration.toSecuritySha256
 const report={migration:migration.id,database:'lark',dialect:'mysql',status:'running',dataMutation:false,
  fromSecuritySha256:migration.fromSecuritySha256,toSecuritySha256:migration.toSecuritySha256,grantDelta:{role:'worker',table:'quota_reservation',operation:'UPDATE',columns:['status']},maintenanceRoles:[]}
 let acquired=false,safeToUnlock=true,granted=false,worker;const locked=[],before=new Map()
 const columns=()=>query("SELECT User,Host,Db,Table_name,Column_name,Column_priv FROM mysql.columns_priv WHERE Db='lark_runtime' AND Table_name='quota_reservation' ORDER BY User,Column_name")
 const grants=async role=>(await query('SHOW GRANTS FOR ?@?',[role.user,'127.0.0.1'])).map(row=>String(Object.values(row)[0])).sort()
 const status=digest=>query('CREATE OR REPLACE SQL SECURITY DEFINER VIEW lark_runtime._mokelay_runtime_status AS SELECT lark_runtime.actor_role() AS role,? AS security_sha256',[digest])
 async function checkDelta(roles,after){
  const rows=await columns();const own=rows.filter(row=>row.User===worker.user&&row.Host==='127.0.0.1')
  assert.deepEqual(own.map(row=>({column:row.Column_name,privileges:String(row.Column_priv).toLowerCase()})),after?[{column:'status',privileges:'update'}]:[],'Worker quota column grant drift')
  for(const role of roles){const current=await grants(role);if(role.role!=='worker')assert.deepEqual(current,before.get(role.role),'Unrelated role authority changed')
   else{const normalize=lines=>lines.filter(line=>!line.startsWith('GRANT UPDATE (`status`) ON `lark_runtime`.`quota_reservation` TO ')).map(line=>line.includes(' ON `lark_runtime`.`quota_reservation` TO ')?line.replace(', UPDATE (`status`)','').replace('UPDATE (`status`), ',''):line).sort()
    assert.deepEqual(normalize(current),normalize(before.get(role.role)),'Unrelated Worker authority changed')}}
 }
 try{
  assert.equal(Number((await query("SELECT GET_LOCK('mokelay:lark:model-install',10) AS acquired"))[0].acquired),1);acquired=true
  await query("SET time_zone='+00:00'");await query('SET NAMES utf8mb4 COLLATE utf8mb4_0900_as_cs')
  const ledger=new Map((await query('SELECT step_key,statement_sha FROM _mokelay_schema_steps')).map(row=>[row.step_key,row.statement_sha])),expected=new Set()
  for(const[domain,definition]of[['model',model],['security',security]])for(const step of definition.statements){const key=(domain==='security'?'security:':'')+step.kind+':'+step.name;expected.add(key);assert.equal(sha(step.sql),step.sha256);assert.equal(ledger.get(key),step.sha256,'Installed statement drift: '+key)}
  assert.equal(ledger.size,expected.size)
  assert.equal((await query('SELECT security_sha256 FROM lark_runtime._mokelay_runtime_status'))[0].security_sha256,credentials.LARK_MYSQL_SECURITY_SHA256)
  const roles=(await query('SELECT username AS user,role FROM _mokelay_runtime_identities ORDER BY role')).map(row=>({user:String(row.user),role:String(row.role)}))
  assert.equal(new Set(roles.map(row=>row.role)).size,roles.length)
  assert.ok(roles.some(row=>row.role==='web'));worker=roles.find(row=>row.role==='worker');assert.ok(worker)
  assert.ok(roles.every(row=>['web','worker','retention','operator'].includes(row.role)));report.maintenanceRoles=roles.map(row=>row.role)
  for(const role of roles){assert.match(role.user,/^[a-zA-Z_][a-zA-Z_0-9]*$/);assert.equal((await query('SELECT ACCOUNT_LOCKED FROM mysql.user WHERE User=? AND Host=?',[role.user,'127.0.0.1']))[0]?.ACCOUNT_LOCKED,'N');assert.equal((await query('SELECT ID FROM information_schema.PROCESSLIST WHERE USER=?',[role.user])).length,0,'Runtime has active connections: '+role.role);before.set(role.role,await grants(role))}
  // Existing full/table-level UPDATE would defeat the intended one-column grant.
  const direct=await query("SELECT Table_priv FROM mysql.tables_priv WHERE User=? AND Host='127.0.0.1' AND Db='lark_runtime' AND Table_name='quota_reservation'",[worker.user])
  assert.ok(direct.every(row=>String(row.Table_priv).toLowerCase()==='select'),'Unexpected Worker table authority')
  await checkDelta(roles,already)
  if(already){report.status='already_applied';return report}
  for(const role of roles){await query('ALTER USER ?@? ACCOUNT LOCK',[role.user,'127.0.0.1']);locked.push(role)}
  for(const role of roles)assert.equal((await query('SELECT ID FROM information_schema.PROCESSLIST WHERE USER=?',[role.user])).length,0,'Runtime connected during maintenance')
  await mkdir(rollbackDirectory,{recursive:true});await writeFile(resolve(rollbackDirectory,migration.id+'.rollback.json'),JSON.stringify({migration,grants:Object.fromEntries(before)},null,2)+'\n',{mode:0o600})
  safeToUnlock=false
  try{
   await query('GRANT UPDATE (status) ON lark_runtime.quota_reservation TO ?@?',[worker.user,'127.0.0.1']);granted=true;await fault?.('grant')
   // The target MySQL fixture can retain a stale column-privilege bitmap after
   // grant/revoke maintenance even though SHOW GRANTS reflects the new grant.
   // Reload it before unlocking roles; no accounts or additional grants change.
   await query('FLUSH PRIVILEGES');await fault?.('privileges')
   await checkDelta(roles,true);await fault?.('verified')
   await status(migration.toSecuritySha256);await fault?.('status')
   const next=original.replace(/^LARK_MYSQL_SECURITY_SHA256=.*$/m,'LARK_MYSQL_SECURITY_SHA256='+migration.toSecuritySha256);assert.equal(parse(next).LARK_MYSQL_SECURITY_SHA256,migration.toSecuritySha256)
   await writeFile(credentialsFile+'.next',next,{mode:0o600});await rename(credentialsFile+'.next',credentialsFile);await fault?.('credentials')
   safeToUnlock=true;report.status='passed'
  }catch(error){
   if(granted)await query('REVOKE UPDATE (status) ON lark_runtime.quota_reservation FROM ?@?',[worker.user,'127.0.0.1'])
   await query('FLUSH PRIVILEGES')
   await status(migration.fromSecuritySha256);await writeFile(credentialsFile,original,{mode:0o600});await checkDelta(roles,false)
   safeToUnlock=true;report.rolledBack=true;throw error
  }
  return report
 }catch(error){report.status='failed';report.maintenanceLocked=!safeToUnlock;report.error={code:error.code??'MIGRATION_CHECK_FAILED',message:error.message};throw Object.assign(new Error('Files GC quota migration failed; '+(safeToUnlock?'original state preserved':'runtime roles remain locked')),{cause:error,report})}
 finally{if(safeToUnlock)for(const role of locked)await query('ALTER USER ?@? ACCOUNT UNLOCK',[role.user,'127.0.0.1']);if(acquired)await query("SELECT RELEASE_LOCK('mokelay:lark:model-install')");report.completedAt=new Date().toISOString()}
}
async function main(){
 await import('dotenv/config');const root=resolve(process.env.LARK_SPEC_ROOT??'../../../mokelay-lark-workspace'),read=async name=>JSON.parse(await readFile(resolve(root,'design/platform/db/mysql',name),'utf8'))
 const migration=await read('migrations/0028-files-gc-quota-release.json'),model=await read('schema.manifest.json'),security=await read('security.manifest.json')
 const validation=JSON.parse(await readFile('artifacts/lark-mysql-security-validation.json','utf8'));assert.equal(validation.status,'passed');assert.equal(validation.securitySha256,migration.toSecuritySha256)
 const target=new URL(process.env.Lark_DATABASE_URL);assert.equal(target.protocol,'mysql:');assert.equal(target.pathname,'/lark');assert.ok(['localhost','127.0.0.1','::1'].includes(target.hostname))
 const connection=await mysql.createConnection({socketPath:process.env.LARK_MYSQL_ADMIN_SOCKET??'/tmp/mysql.sock',user:process.env.LARK_MYSQL_ADMIN_USER??'root',database:'lark'});let report
 try{report=await applyFilesGcQuotaMigration({connection,migration,model,security,credentialsFile:resolve('artifacts/lark-mysql-local.env'),rollbackDirectory:resolve('artifacts/mysql-migrations')})}
 catch(error){report=error.report??{status:'failed',error:{code:error.code??'MIGRATION_CHECK_FAILED',message:error.message}};process.exitCode=1}
 finally{await connection.end()}
 await writeFile('artifacts/lark-mysql-files-gc-quota-migration.json',JSON.stringify(report,null,2)+'\n',{mode:0o600});console.log(JSON.stringify(report,null,2))
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href)await main()

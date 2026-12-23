import 'dotenv/config'
import assert from 'node:assert/strict'
import mysql from 'mysql2/promise'
import { createHash } from 'node:crypto'
import { readFile, writeFile, rename, stat, mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import { parse } from 'dotenv'

// Explicit local migration. The existing identity registry moves to model
// ownership without recreating it; only tracked triggers are replaced/added.
const root=resolve(process.env.LARK_SPEC_ROOT??'../../../mokelay-lark-workspace')
const read=async path=>JSON.parse(await readFile(resolve(root,'design/platform/db/mysql',path),'utf8'))
const migration=await read('migrations/0003-maintenance-guards.json'),model=await read('schema.manifest.json'),security=await read('security.manifest.json')
const sha=value=>createHash('sha256').update(typeof value==='string'?value:JSON.stringify(value)).digest('hex')
assert.equal(sha(model),migration.toModelSha256);assert.equal(sha(security),migration.toSecuritySha256)
assert.equal(security.modelSha256,migration.toModelSha256)
for(const [file,key,value]of [['artifacts/lark-mysql-schema-validation.json','schemaSha256',migration.toModelSha256],['artifacts/lark-mysql-security-validation.json','securitySha256',migration.toSecuritySha256]]){
  const result=JSON.parse(await readFile(file,'utf8'));assert.equal(result.status,'passed');assert.equal(result[key],value)
}
const url=new URL(process.env.Lark_DATABASE_URL)
assert.equal(url.protocol,'mysql:');assert.equal(url.pathname,'/lark');assert.ok(['localhost','127.0.0.1','::1'].includes(url.hostname))
const file=resolve('artifacts/lark-mysql-local.env');assert.equal((await stat(file)).mode&0o077,0)
const original=await readFile(file,'utf8'),credentials=parse(original)
assert.ok([migration.fromSecuritySha256,migration.toSecuritySha256].includes(credentials.LARK_MYSQL_SECURITY_SHA256))
const roles=[['web','Lark_DATABASE_URL'],['worker','LARK_WORKER_DATABASE_URL']].map(([role,key])=>{
  const address=new URL(credentials[key]);assert.equal(address.hostname,'127.0.0.1');assert.equal(address.pathname,'/lark_runtime')
  const user=decodeURIComponent(address.username);assert.match(user,new RegExp('^lk_'+role+'_[a-f0-9]{12}$'));return{role,user}
})
const admin=await mysql.createConnection({socketPath:process.env.LARK_MYSQL_ADMIN_SOCKET??'/tmp/mysql.sock',user:process.env.LARK_MYSQL_ADMIN_USER??'root',database:'lark'})
const query=async(sql,args=[])=>(await admin.query(sql,args))[0]
const key=(domain,step)=>(domain==='security'?'security:':'')+step.kind+':'+step.name
const qualified=sql=>sql.replaceAll('{{base}}','`lark`').replaceAll('{{views}}','`lark_runtime`')
const transfer=migration.registryTransfer,changed=migration.triggerReplacements,added=migration.addedGuards
const report={dialect:'mysql',database:'lark',migration:migration.id,status:'running',dataMutation:false,applied:[]}
let locked=false,accountsLocked=false,safeToUnlock=true
const touched=[],previousFingerprints=new Map()
async function fingerprint(step){
  const [row]=await query('SHOW CREATE '+step.kind.toUpperCase()+' `'+step.name+'`')
  return sha(step.kind==='table'?row['Create Table'].replace(/ AUTO_INCREMENT=\d+/g,''):row['SQL Original Statement'])
}
async function storeFingerprint(step){
  await query('INSERT INTO _mokelay_schema_objects(object_key,definition_sha) VALUES (?,?) ON DUPLICATE KEY UPDATE definition_sha=VALUES(definition_sha)',[key('model',step),await fingerprint(step)])
}
async function replaceTrigger(step){
  assert.ok(['trigger','guard'].includes(step.kind));assert.match(step.name,/^[a-zA-Z_][a-zA-Z_0-9]*$/)
  await query('DROP TRIGGER IF EXISTS `lark`.`'+step.name+'`');await query(qualified(step.sql))
}
async function setStatus(digest){await query('CREATE OR REPLACE SQL SECURITY DEFINER VIEW lark_runtime._mokelay_runtime_status AS SELECT lark_runtime.actor_role() AS role,? AS security_sha256',[digest])}
try{
  assert.equal(Number((await query("SELECT GET_LOCK('mokelay:lark:model-install',10) AS acquired"))[0].acquired),1);locked=true
  await query("SET time_zone='+00:00'");await query('SET NAMES utf8mb4 COLLATE utf8mb4_0900_as_cs')
  const ledger=new Map((await query('SELECT step_key,statement_sha FROM _mokelay_schema_steps')).map(row=>[row.step_key,row.statement_sha]))
  for(const step of [...model.statements,...security.statements])assert.equal(sha(step.sql),step.sha256)
  assert.deepEqual(model.statements.find(step=>step.name===transfer.after.name&&step.kind==='table'),transfer.after)
  for(const step of changed){assert.equal(step.before.kind,'trigger');assert.equal(step.before.name,step.after.name);assert.deepEqual(model.statements.find(item=>key('model',item)===key('model',step.after)),step.after)}
  for(const step of added){assert.equal(step.kind,'guard');assert.deepEqual(security.statements.find(item=>key('security',item)===key('security',step)),step)}
  const already=credentials.LARK_MYSQL_SECURITY_SHA256===migration.toSecuritySha256
  for(const [domain,list]of [['model',model.statements],['security',security.statements]])for(const step of list){
    if(!already&&domain==='model'&&step.name===transfer.after.name){assert.equal(ledger.get(key('security',transfer.before)),transfer.before.sha256);assert.ok(!ledger.has(key(domain,step)));continue}
    if(!already&&domain==='security'&&added.some(item=>item.name===step.name)){assert.ok(!ledger.has(key(domain,step)));continue}
    const previous=!already&&domain==='model'?changed.find(item=>item.after.name===step.name)?.before:undefined
    assert.equal(ledger.get(key(domain,step)),(previous??step).sha256,'Unexpected installed revision: '+key(domain,step))
  }
  if(already){assert.equal((await query('SELECT security_sha256 FROM lark_runtime._mokelay_runtime_status'))[0].security_sha256,migration.toSecuritySha256);report.status='already_applied'}
  else{
    for(const step of changed){const k=key('model',step.before),[row]=await query('SELECT definition_sha FROM _mokelay_schema_objects WHERE object_key=?',[k]);assert.equal(row?.definition_sha,await fingerprint(step.before));previousFingerprints.set(k,row.definition_sha)}
    for(const role of roles){
      assert.deepEqual(await query('SELECT role FROM _mokelay_runtime_identities WHERE username=?',[role.user]),[{role:role.role}])
      assert.equal((await query("SELECT ACCOUNT_LOCKED FROM mysql.user WHERE User=? AND Host='127.0.0.1'",[role.user]))[0].ACCOUNT_LOCKED,'N')
      assert.equal((await query('SELECT ID FROM information_schema.PROCESSLIST WHERE USER=?',[role.user])).length,0,'Stop local runtime connections before migrating')
    }
    accountsLocked=true;for(const role of roles)await query('ALTER USER ?@? ACCOUNT LOCK',[role.user,'127.0.0.1'])
    for(const role of roles)assert.equal((await query('SELECT ID FROM information_schema.PROCESSLIST WHERE USER=?',[role.user])).length,0)
    for(const step of added)assert.equal((await query('SELECT TRIGGER_NAME FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=DATABASE() AND TRIGGER_NAME=?',[step.name])).length,0,'Untracked trigger exists')
    const registry=await query('SELECT username,role FROM _mokelay_runtime_identities ORDER BY username')
    await mkdir('artifacts/mysql-migrations',{recursive:true});await writeFile('artifacts/mysql-migrations/'+migration.id+'.rollback.json',JSON.stringify({migration,fingerprints:Object.fromEntries(previousFingerprints)},null,2)+'\n',{mode:0o600})
    try{
      for(const step of changed){touched.push({domain:'model',...step});await replaceTrigger(step.after);await query('UPDATE _mokelay_schema_steps SET statement_sha=? WHERE step_key=?',[step.after.sha256,key('model',step.after)]);await storeFingerprint(step.after)}
      for(const step of added){touched.push({domain:'security',after:step});await query(qualified(step.sql));await query('INSERT INTO _mokelay_schema_steps(step_key,statement_sha) VALUES (?,?)',[key('security',step),step.sha256])}
      await query('DELETE FROM _mokelay_schema_steps WHERE step_key=?',[key('security',transfer.before)])
      await query('INSERT INTO _mokelay_schema_steps(step_key,statement_sha) VALUES (?,?)',[key('model',transfer.after),transfer.after.sha256]);await storeFingerprint(transfer.after)
      assert.deepEqual(await query('SELECT username,role FROM _mokelay_runtime_identities ORDER BY username'),registry)
      await setStatus(migration.toSecuritySha256);credentials.LARK_MYSQL_SECURITY_SHA256=migration.toSecuritySha256
      await writeFile(file+'.next',Object.entries(credentials).map(([k,v])=>k+'='+v).join('\n')+'\n',{mode:0o600});await rename(file+'.next',file)
      report.status='passed';report.applied=[...touched.map(step=>key(step.domain,step.after)),'registry-ownership-transfer']
    }catch(error){
      safeToUnlock=false
      for(const step of touched.reverse()){
        if(step.before){await replaceTrigger(step.before);await query('UPDATE _mokelay_schema_steps SET statement_sha=? WHERE step_key=?',[step.before.sha256,key(step.domain,step.before)]);await query('UPDATE _mokelay_schema_objects SET definition_sha=? WHERE object_key=?',[previousFingerprints.get(key('model',step.before)),key('model',step.before)])}
        else{await query('DROP TRIGGER IF EXISTS `lark`.`'+step.after.name+'`');await query('DELETE FROM _mokelay_schema_steps WHERE step_key=?',[key(step.domain,step.after)])}
      }
      await query('DELETE FROM _mokelay_schema_steps WHERE step_key=?',[key('model',transfer.after)]);await query('DELETE FROM _mokelay_schema_objects WHERE object_key=?',[key('model',transfer.after)])
      await query('INSERT INTO _mokelay_schema_steps(step_key,statement_sha) VALUES (?,?) ON DUPLICATE KEY UPDATE statement_sha=VALUES(statement_sha)',[key('security',transfer.before),transfer.before.sha256])
      await setStatus(migration.fromSecuritySha256);await writeFile(file,original,{mode:0o600});safeToUnlock=true;report.rolledBack=true;throw error
    }
  }
}catch(error){report.status='failed';report.error={code:error.code,message:error.sqlMessage??error.message};process.exitCode=1}
finally{
  if(accountsLocked&&safeToUnlock)for(const role of roles)await query('ALTER USER ?@? ACCOUNT UNLOCK',[role.user,'127.0.0.1'])
  if(locked)await query("SELECT RELEASE_LOCK('mokelay:lark:model-install')")
  await admin.end();report.completedAt=new Date().toISOString();await writeFile('artifacts/lark-mysql-maintenance-migration.json',JSON.stringify(report,null,2)+'\n');console.log(JSON.stringify(report,null,2))
}

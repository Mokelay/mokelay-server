import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { gunzipSync } from 'node:zlib'
import { resolve, join } from 'node:path'
import mysql from 'mysql2/promise'
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest'
import { closeDatasourceConnection } from 'mokelay-server-core/utils/db'
import { createLarkMysqlTestDatabase } from '../helpers/lark-mysql'
import { recordLarkEvidence } from '../helpers/lark-evidence'
// @ts-expect-error JavaScript migration intentionally exports a testable executor.
import { applyFilesQuotaLedgerMigration } from '../../scripts/migrate-lark-mysql-files-quota-ledger.mjs'
const sha=(v:unknown)=>createHash('sha256').update(typeof v==='string'?v:JSON.stringify(v)).digest('hex')
let db:Awaited<ReturnType<typeof createLarkMysqlTestDatabase>>,admin:mysql.Connection,directory:string,credentialsFile:string,migration:any,model:any,security:any,oldModel:any,oldSecurity:any
const key=(domain:string,s:any)=>(domain==='security'?'security:':'')+s.kind+':'+s.name
const liveSpec=resolve(process.env.LARK_SPEC_ROOT??'../../../mokelay-lark-workspace')
let before:any
beforeAll(async()=>{
 directory=await mkdtemp(join(tmpdir(),'lark-quota-migration-'));const specs=join(directory,'specs'),target=join(specs,'design/platform/db/mysql');await mkdir(target,{recursive:true})
 migration=JSON.parse(await readFile(join(liveSpec,'design/platform/db/mysql/migrations/0025-files-quota-ledger.json'),'utf8'))
 // Historical migration verification is pinned to its actual target. Later
 // model/security releases must not silently alter this old-to-new fixture.
 const pinned=JSON.parse(gunzipSync(await readFile(new URL('../fixtures/lark-mysql/files-quota-ledger-v25.json.gz',import.meta.url))).toString('utf8'))
 model=pinned.schema;security=pinned.security
 expect(sha(model)).toBe(migration.toModelSha256);expect(sha(security)).toBe(migration.toSecuritySha256)
 function previous(current:any,domain:string,replacements:any[],additions:any[]){const value=structuredClone(current);for(const patch of migration[domain+'ReverseMetadata']){let parent=value;for(const part of patch.path.slice(0,-1))parent=parent[part];parent[patch.path.at(-1)]=patch.value}value.statements=value.statements.filter((s:any)=>!additions.some(a=>a.kind===s.kind&&a.name===s.name)).map((s:any)=>replacements.find(r=>r.after.kind===s.kind&&r.after.name===s.name)?.before??s);return value}
 oldModel=previous(model,'schema',migration.modelReplacements,migration.modelAdditions);oldSecurity=previous(security,'security',migration.securityReplacements,[])
 expect(sha(oldModel)).toBe(migration.fromModelSha256);expect(sha(oldSecurity)).toBe(migration.fromSecuritySha256)
 for(const[name,value]of[['schema',oldModel],['security',oldSecurity]])await writeFile(join(target,name+'.manifest.json'),JSON.stringify(value))
 await writeFile(join(target,'seed.manifest.json'),JSON.stringify(pinned.seed))
 const prior=process.env.LARK_SPEC_ROOT;process.env.LARK_SPEC_ROOT=specs
 try{db=await createLarkMysqlTestDatabase()}finally{if(prior===undefined)delete process.env.LARK_SPEC_ROOT;else process.env.LARK_SPEC_ROOT=prior}
 await closeDatasourceConnection('Lark')
 admin=await mysql.createConnection({socketPath:db.socketPath,user:'root',database:'lark',supportBigNumbers:true,bigNumberStrings:true,dateStrings:true})
 await query('CREATE TABLE _mokelay_schema_steps(step_key VARCHAR(150) PRIMARY KEY,statement_sha CHAR(64) NOT NULL,applied_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6)) ENGINE=InnoDB')
 await query('CREATE TABLE _mokelay_schema_objects(object_key VARCHAR(150) PRIMARY KEY,definition_sha CHAR(64) NOT NULL) ENGINE=InnoDB')
 for(const[domain,source]of [['model',oldModel],['security',oldSecurity]]as const){const entries=source.statements.map((s:any)=>[key(domain,s),s.sha256]);await query('INSERT INTO _mokelay_schema_steps(step_key,statement_sha) VALUES '+entries.map(()=>'(?,?)').join(','),entries.flat())}
 for(const change of migration.modelReplacements){const s=change.before,[row]=await query('SHOW CREATE '+s.kind.toUpperCase()+' `'+s.name+'`');await query('INSERT INTO _mokelay_schema_objects VALUES(?,?)',[key('model',s),sha(s.kind==='table'?row['Create Table'].replace(/ AUTO_INCREMENT=\d+/g,''):row['SQL Original Statement'])])}
 credentialsFile=join(directory,'local.env');await writeFile(credentialsFile,'LARK_MYSQL_SECURITY_SHA256='+migration.fromSecuritySha256+'\n# Preserve formatting and unrelated quoted settings\nSYNTHETIC_UNCHANGED_SETTING="literal value"\n',{mode:0o600})
 const[tenant]=await db.admin`INSERT INTO feishu_admin.tenant(code,name) VALUES(${randomUUID()},'Migration historical tenant') RETURNING id`
 const[member]=await db.admin`INSERT INTO feishu_admin.member(tenant_id,public_id,display_name,account_status) VALUES(${tenant!.id},${randomUUID()},'Historical member','active') RETURNING id`
 const[scope]=await db.admin`INSERT INTO feishu_admin.scope_set(tenant_id,name,domain,base_mode) VALUES(${tenant!.id},'Historical resource quota','resource','all') RETURNING id`
 const[rule]=await db.admin`INSERT INTO feishu_admin.quota_rule(tenant_id,quota_code,scope_id,period,limit_value,enabled) VALUES(${tenant!.id},'storage.bytes',${scope!.id},'total',999999,true) RETURNING id`
 await db.admin`INSERT INTO feishu_admin.quota_reservation(tenant_id,quota_rule_id,member_id,idempotency_key,window_start,quantity,status,expires_at) VALUES(${tenant!.id},${rule!.id},${member!.id},'legacy-upload-key',now(),123.456789,'held',now()+interval '1 hour')`
 const[resource]=await db.admin`INSERT INTO feishu_admin.managed_resource(tenant_id,public_id,kind,external_key,title,owner_member_id,size_bytes,status) VALUES(${tenant!.id},${randomUUID()},'file','migration-historical','Old file',${member!.id},321,'active') RETURNING id`
 await db.admin`INSERT INTO feishu_admin.stored_object(public_id,tenant_id,resource_id,provider,bucket,object_key,content_type,size_bytes,sha256,scan_state,object_state,scan_version) VALUES(${randomUUID()},${tenant!.id},${resource!.id},'s3','test-private','historical-object','text/plain',321,${'a'.repeat(64)},'clean','ready',2)`
 before=await snapshot()
},120000)
afterAll(async()=>{await admin?.end();await db?.close();if(directory)await rm(directory,{recursive:true,force:true})})
afterEach(async()=>{if(admin)recordLarkEvidence('database',{scope:'Files quota additive migration, private full old-model MySQL',...await snapshot()})})
async function query(sql:string,values:unknown[]=[]):Promise<any[]>{return(await admin.query(sql,values))[0]as any[]}
async function snapshot(){return {ledger:await query('SELECT step_key,statement_sha FROM _mokelay_schema_steps ORDER BY step_key'),fingerprints:await query('SELECT * FROM _mokelay_schema_objects ORDER BY object_key'),identities:await query('SELECT * FROM _mokelay_runtime_identities ORDER BY role'),locks:await query("SELECT User,account_locked FROM mysql.user WHERE User LIKE 'lark_test_%' ORDER BY User"),quota:await query('SELECT id,tenant_id,quota_rule_id,member_id,idempotency_key,window_start,quantity,status,expires_at,created_at,updated_at,row_version FROM quota_reservation ORDER BY id'),objects:await query('SELECT id,public_id,tenant_id,resource_id,provider,bucket,object_key,content_type,size_bytes,sha256,scan_state,object_state,scan_version,created_at,updated_at,row_version FROM stored_object ORDER BY id'),status:await query('SELECT security_sha256 FROM lark_runtime._mokelay_runtime_status'),credentialsSha256:sha(await readFile(credentialsFile,'utf8'))}}
function run(fault?: (step:string)=>void|Promise<void>){return applyFilesQuotaLedgerMigration({connection:admin,migration,model,security,credentialsFile,rollbackDirectory:join(directory,'rollback'),fault})}
it('FILES-QUOTA-MIGRATION-001: unexpected source ledger and live object drift refuse changes and retain four unlocked roles',async()=>{
 const victim=migration.modelReplacements[0].before,k=key('model',victim)
 await query('UPDATE _mokelay_schema_steps SET statement_sha=? WHERE step_key=?',['0'.repeat(64),k]);await expect(run()).rejects.toMatchObject({report:{status:'failed',maintenanceLocked:false}});await query('UPDATE _mokelay_schema_steps SET statement_sha=? WHERE step_key=?',[victim.sha256,k]);expect(await snapshot()).toEqual(before)
 await query('ALTER TABLE quota_reservation ADD COLUMN synthetic_drift INT NULL');await expect(run()).rejects.toMatchObject({report:{status:'failed',maintenanceLocked:false}});await query('ALTER TABLE quota_reservation DROP COLUMN synthetic_drift');expect(await snapshot()).toEqual(before)
})
it('FILES-QUOTA-MIGRATION-002: any active restricted runtime role prevents DDL before account locking',async()=>{
 const urls=[process.env.Lark_DATABASE_URL!,db.workerUrl,db.retentionUrl,db.operatorUrl]
 for(const url of urls){const peer=await mysql.createConnection(url);try{await expect(run()).rejects.toMatchObject({report:{status:'failed',maintenanceLocked:false}});expect(await snapshot()).toEqual(before)}finally{await peer.end()}}
})
it('FILES-QUOTA-MIGRATION-003: failure after each DDL/ledger/status/credentials phase restores old data, definitions, roles and receipts exactly',async()=>{
 const phases=['table:quota_reservation','table:stored_object',...migration.modelAdditions.map((s:any)=>key('model',s)),...migration.modelReplacements.filter((s:any)=>s.after.kind==='trigger').map((s:any)=>key('model',s.after)),...migration.securityReplacements.map((s:any)=>key('security',s.after)),'ledgers','status','credentials']
 for(const phase of phases){await expect(run(async step=>{if(step===phase){expect((await query("SELECT account_locked FROM mysql.user WHERE User LIKE 'lark_test_%'")).every(r=>r.account_locked==='Y')).toBe(true);throw new Error('Controlled migration phase failure')}})).rejects.toMatchObject({report:{status:'failed',rolledBack:true,maintenanceLocked:false}});expect(await snapshot()).toEqual(before)}
},60000)
it('FILES-QUOTA-MIGRATION-004: migration preserves every legacy value, installs nullable metadata/FK/indexes/views and is safely repeatable',async()=>{
 const result=await run();expect(result.status).toBe('passed');expect(result.maintenanceRoles.sort()).toEqual(['operator','retention','web','worker'])
 expect(await readFile(credentialsFile,'utf8')).toBe('LARK_MYSQL_SECURITY_SHA256='+migration.toSecuritySha256+'\n# Preserve formatting and unrelated quoted settings\nSYNTHETIC_UNCHANGED_SETTING="literal value"\n')
 const after=await snapshot();for(const k of['quota','objects','identities','locks'])expect(after[k as keyof typeof after]).toEqual(before[k]);expect(after.status).toEqual([{security_sha256:migration.toSecuritySha256}])
 expect(await query('SELECT stored_object_id,quota_code_snapshot,period_snapshot FROM quota_reservation')).toEqual([{stored_object_id:null,quota_code_snapshot:null,period_snapshot:null}]);expect(await query('SELECT bytes_committed_at FROM stored_object')).toEqual([{bytes_committed_at:null}])
 expect((await query("SELECT CONSTRAINT_NAME FROM information_schema.REFERENTIAL_CONSTRAINTS WHERE CONSTRAINT_SCHEMA='lark' AND CONSTRAINT_NAME=?",[migration.modelAdditions[0].name]))).toHaveLength(1)
 expect((await query("SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA='lark_runtime' AND TABLE_NAME='quota_reservation' AND COLUMN_NAME IN ('stored_object_id','quota_code_snapshot','period_snapshot')"))).toHaveLength(3)
 const quota=before.quota[0],object=before.objects[0]
 await query('START TRANSACTION')
 try{
  await query('UPDATE quota_reservation SET stored_object_id=?,quota_code_snapshot=?,period_snapshot=? WHERE id=?',[object.id,'storage.bytes','total',quota.id])
  expect(await query('SELECT stored_object_id,quota_code_snapshot,period_snapshot FROM quota_reservation WHERE id=?',[quota.id])).toEqual([{stored_object_id:object.id,quota_code_snapshot:'storage.bytes',period_snapshot:'total'}])
  const insert='INSERT INTO quota_reservation(tenant_id,quota_rule_id,member_id,stored_object_id,quota_code_snapshot,period_snapshot,idempotency_key,window_start,quantity,status,expires_at) VALUES(?,?,?,?,?,?,?, ?,1,\'held\',?)'
  const values=(objectId:unknown,code:unknown,period:string,key:string)=>[quota.tenant_id,quota.quota_rule_id,quota.member_id,objectId,code,period,key,quota.window_start,quota.expires_at]
  await expect(query(insert,values(object.id,'storage.bytes','total','duplicate-object'))).rejects.toMatchObject({code:'ER_DUP_ENTRY'})
  await expect(query(insert,values(object.id,null,'total','incomplete-snapshot'))).rejects.toMatchObject({code:'ER_SIGNAL_EXCEPTION'})
  await expect(query(insert,values('9223372036854775807','storage.bytes','total','missing-object'))).rejects.toMatchObject({code:'ER_NO_REFERENCED_ROW_2'})
  await expect(query(insert,values(object.id,'storage.bytes','week','invalid-period'))).rejects.toMatchObject({code:'ER_SIGNAL_EXCEPTION'})
  await query('UPDATE stored_object SET bytes_committed_at=? WHERE id=?',['2026-12-04 00:00:00.000000',object.id])
  expect(await query('SELECT bytes_committed_at FROM stored_object WHERE id=?',[object.id])).toEqual([{bytes_committed_at:'2026-12-04 00:00:00.000000'}])
 }finally{await query('ROLLBACK')}
 expect(await snapshot()).toEqual(after)
 expect((await run()).status).toBe('already_applied');expect(await snapshot()).toEqual(after)
})
it('FILES-QUOTA-MIGRATION-005: older installations without optional maintenance accounts remain supported without creating privileges',async()=>{
 const beforeOptional=await snapshot()
 const accounts=[]
 for(const [role,url]of [['retention',db.retentionUrl],['operator',db.operatorUrl]]){
  const address=new URL(url!),user=decodeURIComponent(address.username)
  const grants=(await query('SHOW GRANTS FOR ?@?',[user,'127.0.0.1'])).map(row=>String(Object.values(row)[0]))
  accounts.push({role,user,password:decodeURIComponent(address.password),grants})
  await query('DROP USER ?@?',[user,'127.0.0.1']);await query('DELETE FROM _mokelay_runtime_identities WHERE username=?',[user])
 }
 try{
  const limited=await snapshot(), result=await run()
  expect(result.status).toBe('already_applied');expect(result.maintenanceRoles.sort()).toEqual(['web','worker'])
  expect(await snapshot()).toEqual(limited)
 }finally{
  for(const account of accounts){
   await query('CREATE USER ?@? IDENTIFIED BY ?',[account.user,'127.0.0.1',account.password])
   for(const grant of account.grants){expect(grant.startsWith('GRANT ')).toBe(true);await query(grant)}
   await query('INSERT INTO _mokelay_runtime_identities(username,role) VALUES (?,?)',[account.user,account.role])
  }
 }
 expect(await snapshot()).toEqual(beforeOptional)
})

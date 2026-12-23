import {createHash,randomUUID} from 'node:crypto'
import {mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises'
import {gunzipSync} from 'node:zlib'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import mysql from 'mysql2/promise'
import {afterAll,afterEach,beforeAll,expect,it} from 'vitest'
import {closeDatasourceConnection} from 'mokelay-server-core/utils/db'
import {createLarkMysqlTestDatabase} from '../helpers/lark-mysql'
import {recordLarkEvidence} from '../helpers/lark-evidence'
// @ts-expect-error JavaScript maintenance executor is tested on a private database.
import {applyFilesJobOperatorMigration} from '../../scripts/migrate-lark-mysql-files-job-operator.mjs'
const sha=(v:unknown)=>createHash('sha256').update(typeof v==='string'?v:JSON.stringify(v)).digest('hex')
let db:Awaited<ReturnType<typeof createLarkMysqlTestDatabase>>,admin:mysql.Connection,directory:string,credentialsFile:string,migration:any,model:any,security:any,before:any,operatorUser:string,own:any,media:any,sibling:any,foreign:any,pending:any,wrongKind:any
async function query(sql:string,values:unknown[]=[]):Promise<any[]>{return(await admin.query(sql,values))[0]as any[]}
beforeAll(async()=>{
 directory=await mkdtemp(join(tmpdir(),'lark-files-operator-migration-'));const specs=join(directory,'specs'),target=join(specs,'design/platform/db/mysql');await mkdir(target,{recursive:true})
 const pinned=JSON.parse(gunzipSync(await readFile(new URL('../fixtures/lark-mysql/files-job-operator-v33.json.gz',import.meta.url))).toString())
 migration=JSON.parse(await readFile(resolve(process.env.LARK_SPEC_ROOT??'../../../mokelay-lark-workspace','design/platform/db/mysql/migrations/0033-files-job-operator.json'),'utf8'));model=pinned.schema;security=pinned.security
 expect(sha(model)).toBe(migration.modelSha256);expect(sha(security)).toBe(migration.toSecuritySha256)
 const old=structuredClone(security);for(const patch of migration.securityReverseMetadata)old[patch.path[0]]=patch.value;old.statements=old.statements.map((s:any)=>migration.replacements.find((c:any)=>c.after.kind===s.kind&&c.after.name===s.name)?.before??s);expect(sha(old)).toBe(migration.fromSecuritySha256)
 for(const[name,value]of[['schema',model],['security',old],['seed',pinned.seed]])await writeFile(join(target,name+'.manifest.json'),JSON.stringify(value))
 const prior=process.env.LARK_SPEC_ROOT;process.env.LARK_SPEC_ROOT=specs;try{db=await createLarkMysqlTestDatabase()}finally{if(prior===undefined)delete process.env.LARK_SPEC_ROOT;else process.env.LARK_SPEC_ROOT=prior}
 await closeDatasourceConnection('Lark');admin=await mysql.createConnection({socketPath:db.socketPath,user:'root',database:'lark',supportBigNumbers:true,bigNumberStrings:true,dateStrings:true})
 await query('CREATE TABLE _mokelay_schema_steps(step_key VARCHAR(150) PRIMARY KEY,statement_sha CHAR(64) NOT NULL,applied_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6)) ENGINE=InnoDB')
 for(const[domain,definition]of[['model',model],['security',old]]){const rows=definition.statements.map((s:any)=>[(domain==='security'?'security:':'')+s.kind+':'+s.name,s.sha256]);await query('INSERT INTO _mokelay_schema_steps(step_key,statement_sha)VALUES '+rows.map(()=>'(?,?)').join(','),rows.flat())}
 credentialsFile=join(directory,'local.env');await writeFile(credentialsFile,'# Preserve original setting\nLARK_MYSQL_SECURITY_SHA256='+migration.fromSecuritySha256+'\nSYNTHETIC="unchanged value"\n',{mode:0o600})
 const actor=await person(),peer=await person();own=await fixture(actor,'dead','files.scan');media=await fixture(actor,'dead','messenger.media');sibling=await fixture(actor);foreign=await fixture(peer);pending=await fixture(actor,'pending','files.scan');wrongKind=await fixture(actor,'dead','files.gc')
 await db.admin`INSERT INTO feishu_admin.platform_job(tenant_id,kind,source_event_id,dedupe_key,payload,state,finished_at,last_error_code) VALUES(${actor.tenant},'files.scan',${randomUUID()},${randomUUID()},${db.admin.json({object_id:foreign.object.public_id,scan_version:'2'})},'dead',now(),'FIXTURE_FAILURE')`
 for(const f of [own,media])await db.admin`INSERT INTO feishu_admin.platform_consumer_receipt(consumer,source_event_id,result_hash) VALUES(${f.kind},${f.job.public_id+':'+randomUUID()},${'a'.repeat(64)})`
 await db.admin`INSERT INTO feishu_admin.platform_consumer_receipt(consumer,source_event_id,result_hash) VALUES('files.scan',${randomUUID()+':'+randomUUID()},${'b'.repeat(64)})`
 operatorUser=(await query("SELECT username FROM _mokelay_runtime_identities WHERE role='operator'"))[0].username;before=await snapshot()
},120000)
async function person(){const[t]=await db.admin`INSERT INTO feishu_admin.tenant(code,name) VALUES(${randomUUID()},'Private operator fixture') RETURNING id`;const[m]=await db.admin`INSERT INTO feishu_admin.member(tenant_id,public_id,display_name,account_status) VALUES(${t!.id},${randomUUID()},'Synthetic member','active') RETURNING id`;return{tenant:String(t!.id),member:String(m!.id)}}
async function fixture(actor:{tenant:string,member:string},state?:string,kind='files.scan'){
 const pub=randomUUID(),[c]=await db.admin`INSERT INTO feishu_admin.msg_conversation(public_id,owner_tenant_id,owner_member_id,kind,name,next_seq,member_limit,settings) VALUES(${randomUUID()},${actor.tenant},${actor.member},'group','Private conversation',1,100,'{}') RETURNING id`
 const[part]=await db.admin`INSERT INTO feishu_admin.msg_participant(public_id,conversation_id,identity_tenant_id,member_id,role,history_from_seq,joined_at,membership_version) VALUES(${randomUUID()},${c!.id},${actor.tenant},${actor.member},'owner',1,now(),1) RETURNING id`
 const[mu]=await db.admin`INSERT INTO feishu_admin.msg_upload(public_id,owner_tenant_id,conversation_id,uploader_participant_id,file_name,mime_type,size_bytes,sha256,storage_key,expires_at,state,media_kind) VALUES(${pub},${actor.tenant},${c!.id},${part!.id},'private.mp4','video/mp4',12,${'a'.repeat(64)},${randomUUID()},now()+interval '1 day','processing','video') RETURNING id`
 const[r]=await db.admin`INSERT INTO feishu_admin.managed_resource(tenant_id,kind,external_key,title,owner_member_id,status,size_bytes) VALUES(${actor.tenant},'file',${randomUUID()},'Private bytes',${actor.member},'active',12) RETURNING id`
 const[o]=await db.admin`INSERT INTO feishu_admin.stored_object(public_id,tenant_id,resource_id,provider,bucket,object_key,content_type,size_bytes,sha256,scan_state,object_state,scan_version,bytes_committed_at) VALUES(${randomUUID()},${actor.tenant},${r!.id},'s3','private',${randomUUID()},'video/mp4',12,${'a'.repeat(64)},'scanning','processing',2,now()) RETURNING id,public_id`
 const[u]=await db.admin`INSERT INTO feishu_admin.file_upload(public_id,tenant_id,stored_object_id,uploader_tenant_id,uploader_member_id,purpose,expected_sha256,expected_bytes,state,idempotency_key,request_hash,expires_at) VALUES(${pub},${actor.tenant},${o!.id},${actor.tenant},${actor.member},'messenger',${'a'.repeat(64)},12,'scanning',${randomUUID()},${'b'.repeat(64)},now()+interval '1 day') RETURNING id`
 let job:any;if(state){const payload={object_id:o!.public_id,scan_version:'2',...(kind==='messenger.media'?{upload_id:pub,sha256:'a'.repeat(64)}:{})};[job]=await db.admin`INSERT INTO feishu_admin.platform_job(tenant_id,kind,source_event_id,dedupe_key,payload,state,finished_at,last_error_code) VALUES(${actor.tenant},${kind},${randomUUID()},${randomUUID()},${db.admin.json(payload)},${state},${state==='dead'?new Date():null},${state==='dead'?'FIXTURE_FAILURE':null}) RETURNING public_id,id`}
 return{...actor,kind,job,object:o!,upload:u!,resource:r!,conversation:c!,messageUpload:mu!}
}
afterAll(async()=>{await admin?.end();await db?.close();if(directory)await rm(directory,{recursive:true,force:true})})
afterEach(async()=>{if(before)recordLarkEvidence('database',{scope:'Private Files operator migration; no identity invention or domain writes',...await snapshot()})})
async function domainRows(){const rows:Record<string,unknown>={};for(const table of ['tenant','stored_object','managed_resource','file_upload','msg_conversation','msg_upload','platform_job','platform_consumer_receipt'])rows[table]=await query('SELECT * FROM '+table+' ORDER BY id');return rows}
async function snapshot(){return{rows:await domainRows(),ledger:await query('SELECT * FROM _mokelay_schema_steps ORDER BY step_key'),identities:await query('SELECT * FROM _mokelay_runtime_identities ORDER BY role'),locks:await query("SELECT User,account_locked FROM mysql.user WHERE User LIKE 'lark_test_%' ORDER BY User"),grants:await query("SELECT User,Db,Table_name,Column_name,Column_priv FROM mysql.columns_priv WHERE Db='lark_runtime' ORDER BY User,Table_name,Column_name"),procedures:await query("SELECT User,Db,Routine_name,Routine_type,Proc_priv FROM mysql.procs_priv WHERE User LIKE 'lark_test_%' ORDER BY User,Routine_name"),status:await query('SELECT security_sha256 FROM lark_runtime._mokelay_runtime_status'),credentials:sha(await readFile(credentialsFile,'utf8'))}}
const run=(fault?:(step:string)=>void|Promise<void>)=>applyFilesJobOperatorMigration({connection:admin,migration,model,security,credentialsFile,rollbackDirectory:join(directory,'rollback'),fault})
const qualified=(sql:string)=>sql.replaceAll('{{base}}','`lark`').replaceAll('{{views}}','`lark_runtime`')
it('FILES-OPERATOR-MIGRATION-001: all four active role connections block policy maintenance',async()=>{for(const url of [process.env.Lark_DATABASE_URL!,db.workerUrl,db.retentionUrl,db.operatorUrl]){const c=await mysql.createConnection(url);try{await expect(run()).rejects.toMatchObject({report:{status:'failed',maintenanceLocked:false}});expect(await snapshot()).toEqual(before)}finally{await c.end()}}})
it('FILES-OPERATOR-MIGRATION-002: full ledger, actual view/guard and wider authority drift fail closed',async()=>{
 const first=migration.replacements[0],key='security:'+first.before.kind+':'+first.before.name
 await query('UPDATE _mokelay_schema_steps SET statement_sha=? WHERE step_key=?',['0'.repeat(64),key]);await expect(run()).rejects.toMatchObject({report:{maintenanceLocked:false}});await query('UPDATE _mokelay_schema_steps SET statement_sha=? WHERE step_key=?',[first.before.sha256,key])
 const guard=migration.replacements.find((x:any)=>x.before.kind==='guard').before;await query('DROP TRIGGER `'+guard.name+'`');await query('CREATE TRIGGER `'+guard.name+'` BEFORE INSERT ON tenant FOR EACH ROW BEGIN SET @synthetic_drift=1; END');await expect(run()).rejects.toMatchObject({report:{maintenanceLocked:false}});await query('DROP TRIGGER `'+guard.name+'`');await query(qualified(guard.sql))
 await query('CREATE OR REPLACE ALGORITHM=MERGE SQL SECURITY DEFINER VIEW lark_runtime.tenant AS SELECT * FROM lark.tenant');await expect(run()).rejects.toMatchObject({report:{maintenanceLocked:false}});await query(qualified(first.before.sql.replace('CREATE ALGORITHM=','CREATE OR REPLACE ALGORITHM=')))
 await query('GRANT SELECT(object_key) ON lark_runtime.stored_object TO ?@?',[operatorUser,'127.0.0.1']);await expect(run()).rejects.toMatchObject({report:{maintenanceLocked:false}});await query('REVOKE SELECT(object_key) ON lark_runtime.stored_object FROM ?@?',[operatorUser,'127.0.0.1']);expect(await snapshot()).toEqual(before)
})
it('FILES-OPERATOR-MIGRATION-003: every policy, column/routine grant and metadata phase rolls back with all roles locked',async()=>{
 const phases=[...migration.replacements.map((c:any)=>c.after.kind+':'+c.after.name),...migration.grantDelta.map((d:any)=>'grant:'+d.table),'procedure:current_database_time','privileges','ledger','status','credentials']
 for(const phase of phases){await expect(run(async step=>{if(step===phase){expect((await query("SELECT account_locked FROM mysql.user WHERE User LIKE 'lark_test_%'")).map(x=>x.account_locked)).toEqual(['Y','Y','Y','Y']);throw Error('Controlled operator migration failure')}})).rejects.toMatchObject({report:{status:'failed',rolledBack:true,maintenanceLocked:false}});expect(await snapshot()).toEqual(before)}
 recordLarkEvidence('database',{check:'Every changed security object and privilege phase rolled back',phases})
},120000)
it('FILES-OPERATOR-MIGRATION-003A: a Web/Worker-only installation does not invent maintenance accounts or grant absent operators',async()=>{
 const optional=await query("SELECT username,role FROM _mokelay_runtime_identities WHERE role IN ('operator','retention') ORDER BY role")
 await query("DELETE FROM _mokelay_runtime_identities WHERE role IN ('operator','retention')")
 const reduced=await snapshot()
 try{await expect(run(step=>{if(step==='status')throw Error('Controlled two-role rollback')})).rejects.toMatchObject({report:{status:'failed',rolledBack:true,maintenanceLocked:false,operatorInstalled:false,maintenanceRoles:['web','worker']}});expect(await snapshot()).toEqual(reduced)}finally{for(const row of optional)await query('INSERT INTO _mokelay_runtime_identities(username,role) VALUES(?,?)',[row.username,row.role])}
 expect(await snapshot()).toEqual(before)
})
it('FILES-OPERATOR-MIGRATION-004: additive authority and policies preserve all business rows and role identities; repeated install is verified',async()=>{
 expect((await run()).status).toBe('passed');const after=await snapshot();for(const name of ['rows','identities','locks'])expect(after[name as keyof typeof after]).toEqual(before[name]);expect(after.status).toEqual([{security_sha256:migration.toSecuritySha256}]);expect((await run()).status).toBe('already_applied');expect(await snapshot()).toEqual(after)
})
async function operator(){const c=await mysql.createConnection({uri:db.operatorUrl,supportBigNumbers:true,bigNumberStrings:true});await c.query("SET @mokelay_app_operator_scope='jobs'");return c}
it('FILES-OPERATOR-MIGRATION-005: real operator reads only exact dead-job object graph, never sibling, pending, unsupported-kind or forged-tenant objects',async()=>{
 const c=await operator();try{
  const expected:{[key:string]:string[]}={tenant:[own.tenant],stored_object:[own.object.id,media.object.id],managed_resource:[own.resource.id,media.resource.id],file_upload:[own.upload.id,media.upload.id],msg_upload:[own.messageUpload.id,media.messageUpload.id],msg_conversation:[own.conversation.id,media.conversation.id]}
  for(const[table,ids]of Object.entries(expected)){const[rows]=await c.query('SELECT id FROM lark_runtime.'+table+' ORDER BY id');expect(rows).toEqual(ids.map(id=>({id:String(id)})))}
  await c.query('SET @mokelay_app_tenant_id=?',[foreign.tenant]);const[rows]=await c.query('SELECT id FROM lark_runtime.stored_object ORDER BY id');expect(rows).toEqual([own,media].map(f=>({id:String(f.object.id)})))
  await c.query("SET @mokelay_app_operator_scope=NULL");const[hidden]=await c.query('SELECT id FROM lark_runtime.stored_object');expect(hidden).toEqual([])
 }finally{await c.end()}
 const web=await mysql.createConnection(process.env.Lark_DATABASE_URL!);try{await web.query("SET @mokelay_app_operator_scope='jobs'");expect((await web.query('SELECT id FROM lark_runtime.stored_object'))[0]).toEqual([])}finally{await web.end()}
 expect(await domainRows()).toEqual(before.rows)
})
it('FILES-OPERATOR-MIGRATION-006: metadata grants omit keys/person data; real SHARE lock works and restrictive guards reject writes even after synthetic grant drift',async()=>{
 const c=await operator();try{
  for(const sql of ['SELECT object_key FROM lark_runtime.stored_object','SELECT bucket FROM lark_runtime.stored_object','SELECT original_name FROM lark_runtime.stored_object','SELECT uploader_member_id FROM lark_runtime.file_upload','SELECT name FROM lark_runtime.msg_conversation','SELECT * FROM lark.stored_object','SELECT id FROM lark_runtime.member'])await expect(c.query(sql)).rejects.toBeTruthy()
  const[clock]=await c.query<any[]>('CALL lark_runtime.current_database_time()');expect(clock[0][0].at).toBeTruthy()
  await c.beginTransaction();await c.query('SELECT id FROM lark_runtime.stored_object WHERE id=? FOR SHARE',[own.object.id]);await query('START TRANSACTION');try{await expect(query('SELECT id FROM stored_object WHERE id=? FOR UPDATE NOWAIT',[own.object.id])).rejects.toMatchObject({code:'ER_LOCK_NOWAIT'})}finally{await query('ROLLBACK');await c.rollback()}
  for(const[table,id]of Object.entries({tenant:own.tenant,stored_object:own.object.id,managed_resource:own.resource.id,file_upload:own.upload.id,msg_upload:own.messageUpload.id,msg_conversation:own.conversation.id})){
   await expect(c.query('UPDATE lark_runtime.'+table+' SET id=id WHERE id=?',[id])).rejects.toBeTruthy()
   await query('GRANT UPDATE(id) ON lark_runtime.'+table+' TO ?@?',[operatorUser,'127.0.0.1']);try{await expect(c.query('UPDATE lark_runtime.'+table+' SET id=id WHERE id=?',[id])).rejects.toMatchObject({code:'ER_SIGNAL_EXCEPTION'})}finally{await query('REVOKE UPDATE(id) ON lark_runtime.'+table+' FROM ?@?',[operatorUser,'127.0.0.1'])}
  }
 }finally{await c.end()}
 expect(await domainRows()).toEqual(before.rows);expect((await run()).status).toBe('already_applied')
})
it('FILES-OPERATOR-MIGRATION-007: canonical result receipts are read-only; only existing manual-retry receipts may be inserted',async()=>{
 const c=await operator();try{
  const[rows]=await c.query<mysql.RowDataPacket[]>('SELECT consumer,source_event_id FROM lark_runtime.platform_consumer_receipt ORDER BY id');expect(rows).toHaveLength(2);expect(rows.map(r=>r.consumer)).toEqual(['files.scan','messenger.media']);for(let i=0;i<rows.length;i++)expect(rows[i]!.source_event_id).toMatch(new RegExp('^'+[own,media][i].job.public_id+':'))
  await c.beginTransaction();await c.query("INSERT INTO lark_runtime.platform_consumer_receipt(consumer,source_event_id,result_hash) VALUES('platformjobs.manual_retry',?,?)",[randomUUID(),'a'.repeat(64)]);expect((await c.query<mysql.RowDataPacket[]>("SELECT id FROM lark_runtime.platform_consumer_receipt WHERE consumer='platformjobs.manual_retry'"))[0]).toHaveLength(1);await c.rollback()
  await expect(c.query("INSERT INTO lark_runtime.platform_consumer_receipt(consumer,source_event_id,result_hash) VALUES('files.scan',?,?)",[own.job.public_id+':'+randomUUID(),'a'.repeat(64)])).rejects.toMatchObject({code:'ER_SIGNAL_EXCEPTION'})
  await expect(c.query('DELETE FROM lark_runtime.platform_consumer_receipt')).rejects.toBeTruthy();await expect(c.query("UPDATE lark_runtime.platform_consumer_receipt SET result_hash=?",['0'.repeat(64)])).rejects.toBeTruthy()
 }finally{await c.end()}
 expect(await domainRows()).toEqual(before.rows)
})
it('FILES-OPERATOR-MIGRATION-008: existing immutable Job guard permits only fenced dead-to-pending reset, not payload edits or successful state',async()=>{
 const c=await operator();try{
  await c.beginTransaction();await expect(c.query("UPDATE lark_runtime.platform_job SET state='succeeded' WHERE public_id=?",[own.job.public_id])).rejects.toMatchObject({code:'ER_SIGNAL_EXCEPTION'});await expect(c.query('UPDATE lark_runtime.platform_job SET payload=? WHERE public_id=?',['{}',own.job.public_id])).rejects.toBeTruthy()
  await c.query("UPDATE lark_runtime.platform_job SET state='pending',retry_base_attempts=attempts,manual_retry_generation=manual_retry_generation+1,retry_window_started_at=CURRENT_TIMESTAMP(6),available_at=CURRENT_TIMESTAMP(6),last_error_code=NULL,finished_at=NULL,row_version=row_version+1 WHERE public_id=?",[own.job.public_id]);const[rows]=await c.query('SELECT state,manual_retry_generation,retry_base_attempts FROM lark_runtime.platform_job WHERE public_id=?',[own.job.public_id]);expect(rows).toEqual([{state:'pending',manual_retry_generation:1,retry_base_attempts:0}]);await c.rollback()
 }finally{await c.end()}
 expect(await domainRows()).toEqual(before.rows)
})

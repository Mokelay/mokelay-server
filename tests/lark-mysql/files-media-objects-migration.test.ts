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
import { applyFilesMediaObjectsMigration } from '../../scripts/migrate-lark-mysql-files-media-objects.mjs'
const sha=(v:unknown)=>createHash('sha256').update(typeof v==='string'?v:JSON.stringify(v)).digest('hex')
let db:Awaited<ReturnType<typeof createLarkMysqlTestDatabase>>,admin:mysql.Connection,directory:string,credentialsFile:string,migration:any,model:any,security:any,oldModel:any,oldSecurity:any
const key=(domain:string,s:any)=>(domain==='security'?'security:':'')+s.kind+':'+s.name
const liveSpec=resolve(process.env.LARK_SPEC_ROOT??'../../../mokelay-lark-workspace')
let before:any
beforeAll(async()=>{
 directory=await mkdtemp(join(tmpdir(),'lark-media-migration-'));const specs=join(directory,'specs'),target=join(specs,'design/platform/db/mysql');await mkdir(target,{recursive:true})
 migration=JSON.parse(await readFile(join(liveSpec,'design/platform/db/mysql/migrations/0029-files-media-objects.json'),'utf8'))
 // Historical migration verification is pinned to its actual target. Later
 // model/security releases must not silently alter this old-to-new fixture.
 const pinned=JSON.parse(gunzipSync(await readFile(new URL('../fixtures/lark-mysql/files-media-objects-v29.json.gz',import.meta.url))).toString('utf8'))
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

 owner=await fixture('Owner');peer=await fixture('Other owner')
 await query("INSERT INTO msg_media_variant(public_id,conversation_id,upload_id,job_id,variant_kind,object_key,mime_type,size_bytes,width,height,duration_ms) VALUES(?,?,?,?,'legacy','legacy-private','video/mp4',12,640,360,1000)",[randomUUID(),owner.conversation,owner.upload,owner.job])
 before=await snapshot()
},120000)
let owner:any,peer:any
async function fixture(label:string){
 const[t]=await db.admin`INSERT INTO feishu_admin.tenant(code,name)VALUES(${randomUUID()},${label}) RETURNING id`
 const[m]=await db.admin`INSERT INTO feishu_admin.member(tenant_id,public_id,display_name,account_status)VALUES(${t!.id},${randomUUID()},${label},'active') RETURNING id`
 const[c]=await db.admin`INSERT INTO feishu_admin.msg_conversation(public_id,owner_tenant_id,owner_member_id,kind,name,next_seq,member_limit,settings)VALUES(${randomUUID()},${t!.id},${m!.id},'group',${label},1,100,'{}') RETURNING id`
 const[p]=await db.admin`INSERT INTO feishu_admin.msg_participant(public_id,conversation_id,identity_tenant_id,member_id,role,history_from_seq,joined_at,membership_version)VALUES(${randomUUID()},${c!.id},${t!.id},${m!.id},'owner',1,now(),1) RETURNING id`
 const[u]=await db.admin`INSERT INTO feishu_admin.msg_upload(public_id,owner_tenant_id,conversation_id,uploader_participant_id,file_name,mime_type,size_bytes,sha256,storage_key,expires_at,state,media_kind)VALUES(${randomUUID()},${t!.id},${c!.id},${p!.id},'original.mp4','video/mp4',12,${'a'.repeat(64)},${randomUUID()},now()+interval '1 day','processing','video') RETURNING id`
 const[j]=await db.admin`INSERT INTO feishu_admin.platform_job(public_id,tenant_id,kind,source_event_id,dedupe_key,payload,state,available_at)VALUES(${randomUUID()},${t!.id},'messenger.media',${randomUUID()},${randomUUID()},'{}','pending',now()) RETURNING public_id`
 const[r]=await db.admin`INSERT INTO feishu_admin.managed_resource(tenant_id,kind,external_key,title,owner_member_id,status,size_bytes)VALUES(${t!.id},'file',${randomUUID()},'Media candidate',${m!.id},'active',12) RETURNING id`
 const[o]=await db.admin`INSERT INTO feishu_admin.stored_object(public_id,tenant_id,resource_id,provider,bucket,object_key,content_type,size_bytes,sha256,scan_state,object_state)VALUES(${randomUUID()},${t!.id},${r!.id},'s3','private',${randomUUID()},'video/mp4',12,${'a'.repeat(64)},'clean','ready') RETURNING id`
 return{tenant:String(t!.id),conversation:String(c!.id),upload:String(u!.id),job:String(j!.public_id),object:String(o!.id)}
}
afterAll(async()=>{await admin?.end();await db?.close();if(directory)await rm(directory,{recursive:true,force:true})})
afterEach(async()=>{if(admin)recordLarkEvidence('database',{scope:'Private full-model additive media object migration; legacy rows unchanged',...await snapshot()})})
async function query(sql:string,values:unknown[]=[]):Promise<any[]>{return(await admin.query(sql,values))[0]as any[]}
async function snapshot(){return{variants:await query('SELECT id,public_id,conversation_id,upload_id,job_id,variant_kind,object_key,mime_type,size_bytes,width,height,duration_ms,created_at,updated_at,row_version FROM msg_media_variant ORDER BY id'),objects:await query('SELECT * FROM stored_object ORDER BY id'),ledger:await query('SELECT step_key,statement_sha FROM _mokelay_schema_steps ORDER BY step_key'),fingerprints:await query('SELECT * FROM _mokelay_schema_objects ORDER BY object_key'),identities:await query('SELECT * FROM _mokelay_runtime_identities ORDER BY role'),locks:await query("SELECT User,account_locked FROM mysql.user WHERE User LIKE 'lark_test_%' ORDER BY User"),status:await query('SELECT security_sha256 FROM lark_runtime._mokelay_runtime_status'),credentialsSha256:sha(await readFile(credentialsFile,'utf8'))}}
const run=(fault?:(step:string)=>void|Promise<void>)=>applyFilesMediaObjectsMigration({connection:admin,migration,model,security,credentialsFile,rollbackDirectory:join(directory,'rollback'),fault})
it('FILES-MEDIA-MIGRATION-001: source ledger and live object drift are rejected before maintenance',async()=>{
 const victim=migration.modelReplacements[0].before,k=key('model',victim)
 await query('UPDATE _mokelay_schema_steps SET statement_sha=? WHERE step_key=?',['0'.repeat(64),k]);await expect(run()).rejects.toMatchObject({report:{status:'failed',maintenanceLocked:false}});await query('UPDATE _mokelay_schema_steps SET statement_sha=? WHERE step_key=?',[victim.sha256,k]);expect(await snapshot()).toEqual(before)
 await query('ALTER TABLE msg_media_variant ADD COLUMN synthetic_drift INT NULL');await expect(run()).rejects.toMatchObject({report:{status:'failed',maintenanceLocked:false}});await query('ALTER TABLE msg_media_variant DROP COLUMN synthetic_drift');expect(await snapshot()).toEqual(before)
})
it('FILES-MEDIA-MIGRATION-002: all active runtime roles block DDL; original data and four roles remain unchanged',async()=>{
 for(const url of [process.env.Lark_DATABASE_URL!,db.workerUrl,db.retentionUrl,db.operatorUrl]){const client=await mysql.createConnection(url);try{await expect(run()).rejects.toMatchObject({report:{status:'failed',maintenanceLocked:false}});expect(await snapshot()).toEqual(before)}finally{await client.end()}}
})
it('FILES-MEDIA-MIGRATION-003: every partial DDL and metadata phase rolls back exactly, including implicit FK indexes',async()=>{
 const phases=['table:msg_media_variant',...migration.modelAdditions.map((s:any)=>key('model',s)),...migration.modelReplacements.filter((s:any)=>s.after.kind==='trigger').map((s:any)=>key('model',s.after)),...migration.securityReplacements.map((s:any)=>key('security',s.after)),'ledgers','status','credentials']
 for(const phase of phases){await expect(run(step=>{if(step===phase)throw Error('Controlled media migration fault')})).rejects.toMatchObject({report:{status:'failed',rolledBack:true,maintenanceLocked:false}});expect(await snapshot()).toEqual(before)}
},60000)
it('FILES-MEDIA-MIGRATION-004: nullable historical links preserve values, grant boundaries and repeatability',async()=>{
 expect((await run()).status).toBe('passed');const after=await snapshot();for(const name of ['variants','objects','identities','locks'])expect(after[name as keyof typeof after]).toEqual(before[name]);expect(after.status).toEqual([{security_sha256:migration.toSecuritySha256}])
 expect(await query('SELECT owner_tenant_id,stored_object_id FROM msg_media_variant')).toEqual([{owner_tenant_id:null,stored_object_id:null}]);expect((await run()).status).toBe('already_applied');expect(await snapshot()).toEqual(after)
})
it('FILES-MEDIA-MIGRATION-005: real Worker inserts exact owning bytes; duplicate, foreign tenant, wrong conversation/upload and partial links are rejected',async()=>{
 const client=await mysql.createConnection({uri:db.workerUrl,supportBigNumbers:true,bigNumberStrings:true})
 const sql="INSERT INTO lark_runtime.msg_media_variant(public_id,conversation_id,upload_id,job_id,variant_kind,object_key,mime_type,size_bytes,width,height,duration_ms,owner_tenant_id,stored_object_id) VALUES(?,?,?,?,?,?,'video/mp4',12,640,360,1000,?,?)"
 const values=(kind:string,patch:any={})=>{const p={...owner,...patch};return[randomUUID(),p.conversation,p.upload,p.job,kind,'media:'+randomUUID(),p.tenant,p.object]}
 try{
  await client.query('SET @mokelay_app_tenant_id=?,@mokelay_app_worker_scope=?',[owner.tenant,'1']);await client.beginTransaction()
  await client.query(sql,values('mp4'));expect(await query('SELECT COUNT(*) AS n FROM msg_media_variant WHERE stored_object_id=?',[owner.object])).toEqual([{n:'0'}])
  const [own]=await client.query('SELECT owner_tenant_id,stored_object_id,size_bytes,variant_kind FROM lark_runtime.msg_media_variant WHERE stored_object_id=?',[owner.object]);expect(own).toEqual([{owner_tenant_id:owner.tenant,stored_object_id:owner.object,size_bytes:'12',variant_kind:'mp4'}])
  await expect(client.query(sql,values('duplicate'))).rejects.toMatchObject({code:'ER_DUP_ENTRY'})
  await client.rollback()
  for(const patch of [{object:peer.object},{tenant:peer.tenant,object:peer.object},{conversation:peer.conversation},{upload:peer.upload},{object:null},{tenant:null}]){
   await client.beginTransaction();await expect(client.query(sql,values('bad',patch))).rejects.toBeTruthy();await client.rollback()
  }
  await expect(client.query(sql.replace('lark_runtime.','lark.'),values('base-denied'))).rejects.toBeTruthy()
 }finally{await client.end()}
 const after=await snapshot();expect(after.variants).toEqual(before.variants);expect(after.objects).toEqual(before.objects)
})

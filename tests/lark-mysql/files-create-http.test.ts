import { createHash,createHmac,randomBytes,randomUUID } from 'node:crypto'
import { createServer,type Server } from 'node:http'
import { createApp,createRouter,toNodeListener } from 'h3'
import { afterAll,afterEach,beforeAll,expect,it } from 'vitest'
import { createLarkApplication } from '../../server/utils/lark/application'
import { createLarkMysqlTestDatabase } from '../helpers/lark-mysql'
import { larkCandidateRelease } from '../helpers/lark-candidate-release'
import { candidateCapabilities,limits } from '../helpers/files-create-authorization'
import { auditedFetch as fetch,recordLarkEvidence } from '../helpers/lark-evidence'
// Each case makes several real authenticated requests and database assertions.
// This is a case budget, not an API latency/SLO assertion.
const scenario=(name:string,run:()=>Promise<void>)=>it(name,run,30_000)
const uuid='6c7a3490-674d-523a-b663-8c7018975f4d',cancelUuid='6f1f3208-d94d-564a-83d4-d36ebc3f7e61',csrf=randomBytes(32),env:Record<string,string|undefined>={}
let db:Awaited<ReturnType<typeof createLarkMysqlTestDatabase>>,server:Server,base:string
beforeAll(async()=>{
 db=await createLarkMysqlTestDatabase()
 for(const[k,v]of Object.entries({LARK_AUTH_CSRF_KEY_B64:csrf.toString('base64'),LARK_FILES_S3_CONFIG:JSON.stringify({endpoint:'http://127.0.0.1:1',region:'test-region',bucket:'private-files',accessKeyId:'fixture-access',secretAccessKey:'fixture-secret'})})){env[k]=process.env[k];process.env[k]=v}env.LARK_PUBLIC_ORIGINS=process.env.LARK_PUBLIC_ORIGINS
 const release=await larkCandidateRelease([{uuid,module:'files',method:'POST',path:'/api/lark/'+uuid,transport:'json',auth:'session',credentialKinds:['cookie','bearer'],origin:{method:'POST',path:'/api/files/v1/uploads',operationId:'fileUploadCreate'}},{uuid:cancelUuid,module:'files',method:'POST',path:'/api/lark/'+cancelUuid,transport:'json',auth:'session',credentialKinds:['cookie','bearer'],origin:{method:'DELETE',path:'/api/files/v1/uploads/{upload_id}',operationId:'fileUploadCancel'}}],{[uuid]:'apis/files_upload_create.json',[cancelUuid]:'apis/files_upload_cancel.json'},'files-create-development')
 const app=createLarkApplication({readAsset:release.readAsset});await app.snapshot()
 const h3=createApp(),router=createRouter();router.use('/api/lark/:apiJsonUuid',app.handler);h3.use(router);server=createServer(toNodeListener(h3));await new Promise<void>(done=>server.listen(0,'127.0.0.1',done));base='http://127.0.0.1:'+(server.address()as{port:number}).port;process.env.LARK_PUBLIC_ORIGINS=base
},120000)
afterAll(async()=>{if(server){server.closeAllConnections();await new Promise<void>(done=>server.close(()=>done()))}await db?.close();for(const[k,v]of Object.entries(env))if(v===undefined)delete process.env[k];else process.env[k]=v})
async function person(tenantId?:string){
 const browserSecret=randomBytes(32).toString('base64url'),secret=randomBytes(32).toString('base64url')
 if(!tenantId){const[t]=await db.admin`INSERT INTO feishu_admin.tenant(code,name) VALUES(${randomUUID()},'Files create HTTP') RETURNING id`;tenantId=String(t!.id)}
 const[m]=await db.admin`INSERT INTO feishu_admin.member(tenant_id,public_id,display_name,account_status) VALUES(${tenantId},${randomUUID()},'Create actor','active') RETURNING id`
 const[a]=await db.admin`INSERT INTO feishu_admin.tenant_account(tenant_id,member_id,status) VALUES(${tenantId},${m!.id},'active') RETURNING id`
 await db.admin`INSERT INTO feishu_admin.tenant_account_credential(tenant_id,tenant_account_id,kind,credential_key,status,verifier,enabled_at) VALUES(${tenantId},${a!.id},'password',${randomUUID()},'enabled','synthetic-proven-password',now())`
 const[b]=await db.admin`INSERT INTO feishu_admin.browser_session(binding_hash,display_name,expires_at) VALUES(${createHash('sha256').update(browserSecret).digest('hex')},'File browser',now()+interval '1 hour') RETURNING id`
 const[s]=await db.admin`INSERT INTO feishu_admin.login_session(tenant_id,member_id,tenant_account_id,browser_session_id,token_hash,auth_method,expires_at,token_family_id,auth_version,auth_level,auth_time,absolute_expires_at,idle_expires_at) VALUES(${tenantId},${m!.id},${a!.id},${b!.id},${createHash('sha256').update(secret).digest('hex')},'password',now()+interval '1 hour',${randomUUID()},1,'single',now(),now()+interval '1 day',now()+interval '1 hour') RETURNING id,public_id`
 return{tenant:tenantId,member:String(m!.id),session:String(s!.id),headers:{cookie:'__Host-auth_browser='+browserSecret+'; __Host-auth_'+s!.public_id+'='+secret,'x-account-context':String(s!.public_id),'x-csrf-token':createHmac('sha256',csrf).update('lark.auth.csrf.v1:'+browserSecret).digest('base64url'),origin:base}}
}
type Person=Awaited<ReturnType<typeof person>>
const body=(extra={})=>({purpose:'task',name:'验收.txt',bytes:7,mime_type:'text/plain',sha256:'a'.repeat(64),...extra})
async function request(p:Person,value=body(),key=randomUUID(),headers:Record<string,string>=p.headers){const r=await fetch(base+'/api/lark/'+uuid,{method:'POST',headers:{...headers,'content-type':'application/json','Idempotency-Key':key},body:JSON.stringify(value)});return{status:r.status,body:await r.json()}}
async function cancel(p:Person,uploadId:string){const r=await fetch(base+'/api/lark/'+cancelUuid,{method:'POST',headers:{...p.headers,'content-type':'application/json','Idempotency-Key':randomUUID()},body:JSON.stringify({upload_id:uploadId})});return{status:r.status,body:await r.json()}}
async function snapshot(){return{resources:await db.admin`SELECT id,public_id,tenant_id,owner_member_id,size_bytes,status,title FROM feishu_admin.managed_resource ORDER BY id`,objects:await db.admin`SELECT id,public_id,tenant_id,resource_id,bucket,object_key,size_bytes,sha256,object_state,scan_state FROM feishu_admin.stored_object ORDER BY id`,uploads:await db.admin`SELECT public_id,tenant_id,stored_object_id,uploader_tenant_id,uploader_member_id,purpose,target_public_id,expected_bytes,expected_sha256,state,idempotency_key,request_hash FROM feishu_admin.file_upload ORDER BY id`,holds:await db.admin`SELECT tenant_id,stored_object_id,quota_code_snapshot,quantity,status FROM feishu_admin.quota_reservation ORDER BY id`,messenger:await db.admin`SELECT public_id,owner_tenant_id,conversation_id,uploader_participant_id,size_bytes,state,storage_key FROM feishu_admin.msg_upload ORDER BY id`,jobs:await db.admin`SELECT public_id,tenant_id,kind,payload,state FROM feishu_admin.platform_job ORDER BY id`,audits:await db.admin`SELECT public_id,tenant_id,action,changes FROM feishu_admin.audit_event ORDER BY id`,events:await db.admin`SELECT event_key,tenant_id,event_type,payload FROM feishu_admin.outbox_event ORDER BY id`}}
afterEach(async()=>recordLarkEvidence('database',{scope:'Actual candidate Files create HTTP operation and exact MySQL data; incomplete module, not accepted release',...await snapshot()}))
scenario('FILES-HTTP-CREATE-001: actual Cookie session creates safe public projection with exact original uploader and host-owned storage rows',async()=>{
 const p=await person(),before=await snapshot(),r=await request(p);expect(r.body,JSON.stringify(r)).toMatchObject({ok:true,data:{state:'issued',object:{name:'验收.txt',bytes:0,scan_state:'pending',object_state:'uploading'}}});expect(r.status).toBe(200)
 const after=await snapshot();expect(after.resources.length-before.resources.length).toBe(1);expect(after.objects.length-before.objects.length).toBe(1);expect(after.uploads.length-before.uploads.length).toBe(1)
 expect(after.objects.at(-1)).toMatchObject({public_id:r.body.data.object.object_id,tenant_id:p.tenant,bucket:'private-files',size_bytes:'0',sha256:null});expect(after.uploads.at(-1)).toMatchObject({public_id:r.body.data.upload_id,uploader_tenant_id:p.tenant,uploader_member_id:p.member,expected_bytes:'7',expected_sha256:'a'.repeat(64),state:'issued'})
 expect(r.body.data.upload_url).toBe('/api/lark/2a348009-3c1e-5526-b1ec-28e4133000b8?upload_id='+r.body.data.upload_id);expect(JSON.stringify(r.body)).not.toMatch(/private-files|object_key|owner_member_id|bucket/)
})
scenario('FILES-HTTP-CREATE-002: concurrent actual same-key requests replay one allocation; changed body retains conflict and exact rows',async()=>{
 const p=await person(),key=randomUUID(),before=await snapshot(),rs=await Promise.all([request(p,body(),key),request(p,body(),key)])
 expect(rs.map(r=>r.body.ok),JSON.stringify(rs)).toEqual([true,true]);expect(rs[0]!.body.data).toEqual(rs[1]!.body.data);const after=await snapshot();expect(after.uploads.length-before.uploads.length).toBe(1);expect(after.objects.length-before.objects.length).toBe(1);expect(after.resources.length-before.resources.length).toBe(1)
 expect((await request(p,body({bytes:8}),key)).body).toMatchObject({ok:false,error:{code:'IDEMPOTENCY_CONFLICT'}});expect(await snapshot()).toEqual(after)
})
scenario('FILES-HTTP-CREATE-003: cross-tenant task editor writes only authoritative owner scope; outsider and revoked grant have no effects',async()=>{
 const owner=await person(),editor=await person(),outsider=await person(),[task]=await db.admin`INSERT INTO feishu_admin.task_item(public_id,tenant_id,creator_tenant_id,creator_member_id,title,description_ast) VALUES(${randomUUID()},${owner.tenant},${owner.tenant},${owner.member},'Foreign task','{}') RETURNING id,public_id`
 const[g]=await db.admin`INSERT INTO feishu_admin.task_grant(public_id,tenant_id,task_id,subject_kind,subject_tenant_id,subject_member_id,role,grantor_tenant_id,grantor_member_id) VALUES(${randomUUID()},${owner.tenant},${task!.id},'member',${editor.tenant},${editor.member},'editor',${owner.tenant},${owner.member}) RETURNING id`
 const input=body({target_id:task!.public_id}),created=await request(editor,input);expect(created.body,JSON.stringify(created)).toMatchObject({ok:true});const after=await snapshot();expect(after.uploads.at(-1)).toMatchObject({tenant_id:owner.tenant,uploader_tenant_id:editor.tenant,uploader_member_id:editor.member,target_public_id:task!.public_id});expect(after.resources.at(-1)).toMatchObject({tenant_id:owner.tenant,owner_member_id:owner.member})
 expect((await request(outsider,input)).body).toMatchObject({ok:false});expect(await snapshot()).toEqual(after);await db.admin`UPDATE feishu_admin.task_grant SET revoked_at=now() WHERE id=${g!.id}`;expect((await request(editor,input)).body).toMatchObject({ok:false});expect(await snapshot()).toEqual(after)
})
scenario('FILES-HTTP-CREATE-004: quota rejection and invalid or forged request fields persist no storage data',async()=>{
 const p=await person(),[scope]=await db.admin`INSERT INTO feishu_admin.scope_set(tenant_id,name,base_mode) VALUES(${p.tenant},'All','all') RETURNING id`
 await db.admin`INSERT INTO feishu_admin.quota_rule(tenant_id,scope_id,quota_code,period,limit_value,priority,enforcement) VALUES(${p.tenant},${scope!.id},'storage.bytes','total',5,100,'block')`
 const before=await snapshot();expect((await request(p)).body).toMatchObject({ok:false,error:{code:'QUOTA_EXCEEDED'}})
 for(const input of [body({bucket:'other-bucket'}),body({owner_tenant_id:'999'}),body({purpose:'docs'}),body({purpose:'organization_import',target_id:randomUUID()}),body({bytes:52428801})])expect((await request(p,input)).body).toMatchObject({ok:false})
 expect(await snapshot()).toEqual(before)
})
scenario('FILES-HTTP-CREATE-005: CSRF and current revoked session cannot create even with a known idempotency key',async()=>{
 const p=await person(),key=randomUUID();expect((await request(p,body(),key)).body).toMatchObject({ok:true});const before=await snapshot()
 expect((await request(p,body(),key,{...p.headers,'x-csrf-token':'x'.repeat(43)})).body).toMatchObject({ok:false});await db.admin`UPDATE feishu_admin.login_session SET revoked_at=now() WHERE id=${p.session}`
 expect((await request(p,body(),key)).body).toMatchObject({ok:false});expect(await snapshot()).toEqual(before)
})
scenario('FILES-HTTP-CANCEL-001: original uploader cancels once; exact object generation, durable GC, audit and outbox commit together',async()=>{
 const p=await person(),created=await request(p);expect(created.body).toMatchObject({ok:true});const upload=created.body.data.upload_id,object=created.body.data.object.object_id
 const before=await snapshot(),r=await cancel(p,upload);expect(r.body,JSON.stringify(r)).toMatchObject({ok:true,data:{upload_id:upload,state:'cancelled',object:{object_id:object,object_state:'deleting'}}})
 const [row]=await db.admin`SELECT id,tenant_id,scan_version,object_state,row_version FROM feishu_admin.stored_object WHERE public_id=${object}`;expect(row).toMatchObject({tenant_id:p.tenant,scan_version:'2',object_state:'deleting',row_version:'2'})
 const jobs=await db.admin`SELECT kind,payload,state FROM feishu_admin.platform_job WHERE tenant_id=${p.tenant}`;expect(jobs).toEqual([{kind:'files.gc',payload:{object_id:object,scan_version:'1',candidate_key:null},state:'pending'},{kind:'files.gc',payload:{object_id:object,scan_version:'2',candidate_key:null},state:'pending'}])
 const audit=await db.admin`SELECT action,actor_member_id,object_key,changes FROM feishu_admin.audit_event WHERE tenant_id=${p.tenant} AND action='files.upload.cancelled'`;expect(audit).toHaveLength(1);expect(audit[0]).toMatchObject({action:'files.upload.cancelled',actor_member_id:p.member,object_key:object,changes:{actor_tenant_id:p.tenant,actor_member_id:p.member,upload_id:upload,scan_version:'2'}})
 const events=await db.admin`SELECT event_type,payload FROM feishu_admin.outbox_event WHERE tenant_id=${p.tenant}`;expect(events).toEqual([{event_type:'files.upload.created',payload:{upload_id:upload,object_id:object,scan_version:'1'}},{event_type:'files.upload.cancelled',payload:{upload_id:upload,object_id:object,scan_version:'2'}}]);const after=await snapshot();expect(after.uploads.length).toBe(before.uploads.length)
 expect((await cancel(p,upload)).body).toEqual(r.body);expect(await snapshot()).toEqual(after);expect(await db.admin`SELECT kind,payload,state FROM feishu_admin.platform_job WHERE tenant_id=${p.tenant}`).toEqual(jobs);expect(await db.admin`SELECT event_type,payload FROM feishu_admin.outbox_event WHERE tenant_id=${p.tenant}`).toEqual(events)
})
scenario('FILES-HTTP-CANCEL-002: stranger, revoked identity, and active references prevent every cancellation effect',async()=>{
 const p=await person(),other=await person(),created=await request(p);expect(created.body).toMatchObject({ok:true});const upload=created.body.data.upload_id,object=created.body.data.object.object_id
 const before=await snapshot();expect((await cancel(other,upload)).body).toMatchObject({ok:false,error:{code:'FILE_UNAVAILABLE'}});expect(await snapshot()).toEqual(before)
 const [row]=await db.admin`SELECT id FROM feishu_admin.stored_object WHERE public_id=${object}`;await db.admin`INSERT INTO feishu_admin.file_reference(tenant_id,stored_object_id,resource_kind,resource_public_id,binding_public_id) VALUES(${p.tenant},${row!.id},'task',${randomUUID()},${randomUUID()})`
 expect((await cancel(p,upload)).body).toMatchObject({ok:false,error:{code:'VERSION_CONFLICT'}});expect(await snapshot()).toEqual(before)
 await db.admin`UPDATE feishu_admin.login_session SET revoked_at=now() WHERE id=${p.session}`;expect((await cancel(p,upload)).body).toMatchObject({ok:false});expect(await snapshot()).toEqual(before)
 expect((await snapshot()).jobs).toEqual(before.jobs);expect((await snapshot()).audits).toEqual(before.audits);expect((await snapshot()).events).toEqual(before.events)
})

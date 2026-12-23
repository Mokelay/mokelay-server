import type {ApplicationRelease} from 'mokelay-server-core/utils/application-release'
import {createHash,createHmac,randomBytes,randomUUID} from 'node:crypto'
import {createServer,type Server} from 'node:http'
import {createApp,createRouter,toNodeListener} from 'h3'
import {afterAll,afterEach,beforeAll,expect,it} from 'vitest'
import {createLarkApplication} from '../../server/utils/lark/application'
import {createLarkMysqlTestDatabase} from '../helpers/lark-mysql'
import {larkCandidateRelease} from '../helpers/lark-candidate-release'
import {candidateCapabilities,limits} from '../helpers/files-upload-write-authorization'
import {auditedFetch as fetch,recordLarkEvidence} from '../helpers/lark-evidence'
import {assertLarkFileBytes} from '../helpers/lark-file-evidence'

// Real fixed-UUID HTTP operations, real Auth cookies and restricted MySQL.
// Actual create/PUT/complete pipeline with controlled S3 and scanner adapters.
// Provider sandboxes and Worker outcomes remain separate acceptance evidence.
const ids={content:'2a348009-3c1e-5526-b1ec-28e4133000b8',create:'6c7a3490-674d-523a-b663-8c7018975f4d',get:'7ff8a983-d378-5a2d-b2fc-5bef787d71b4',complete:'36b25453-0eb8-5438-8fc0-2e5b6457696c',cancel:'6f1f3208-d94d-564a-83d4-d36ebc3f7e61'}
const env:Record<string,string|undefined>={},csrf=randomBytes(32),servers:Server[]=[],hash=createHash('sha256').update('hello').digest('hex')
const objects=new Map<string,{bytes:Buffer,version:string}>();let putHook:undefined|((key:string)=>Promise<void>)
let db:Awaited<ReturnType<typeof createLarkMysqlTestDatabase>>,base:string,scans=0,inspectHook:undefined|((key:string)=>Promise<void>),inspectOverride:undefined|Record<string,unknown>,inspectStatus=200
const scenario=(name:string,run:()=>Promise<void>)=>it(name,run,45000)
async function listen(server:Server){servers.push(server);await new Promise<void>(done=>server.listen(0,'127.0.0.1',done));return'http://127.0.0.1:'+(server.address()as{port:number}).port}
beforeAll(async()=>{
 db=await createLarkMysqlTestDatabase()
 const storage=await listen(createServer(async(req,res)=>{const key=new URL(req.url!,'http://storage.test').pathname
  if(req.method!=='PUT'){res.writeHead(405);res.end();return}if(objects.has(key)){res.writeHead(412);res.end();return}
  const chunks:Buffer[]=[];for await(const part of req)chunks.push(part);const bytes=Buffer.concat(chunks),version=randomUUID();objects.set(key,{bytes,version});await putHook?.(key);res.writeHead(200,{'x-amz-version-id':version,etag:'"fixture-etag"'});res.end()
 }))
 const scanner=await listen(createServer(async(req,res)=>{let raw='';for await(const p of req)raw+=p;const body=JSON.parse(raw);scans++;expect(req.headers['x-mokelay-profile']).toBe('inspect');expect(req.headers['x-mokelay-object-key']).toBe(body.object_key);await inspectHook?.(body.object_key);res.writeHead(inspectStatus,{'content-type':'application/json'});res.end(JSON.stringify({object_key:body.object_key,version_key:body.version_key,sha256:hash,bytes:5,actual_mime:'text/plain',...inspectOverride}))}))
 for(const[k,v]of Object.entries({LARK_AUTH_CSRF_KEY_B64:csrf.toString('base64'),LARK_FILES_ACCESS_KEY_B64:randomBytes(32).toString('base64'),LARK_FILES_S3_CONFIG:JSON.stringify({endpoint:storage,region:'test-region',bucket:'private-files',accessKeyId:'fixture',secretAccessKey:'fixture-secret'}),LARK_FILES_SCANNER_CONFIG:JSON.stringify({url:scanner,token:'controlled-test-scanner-token',storageProfile:'files-test',bucket:'private-files',allowLoopbackTest:true})})){env[k]=process.env[k];process.env[k]=v}env.LARK_PUBLIC_ORIGINS=process.env.LARK_PUBLIC_ORIGINS
 const entries=Object.entries(ids).map(([name,uuid]):ApplicationRelease['http'][number]=>({uuid,module:'files',method:name==='get'?'GET':name==='content'?'PUT':'POST',path:'/api/lark/'+uuid,transport:name==='content'?'protocol' as const:'json' as const,...(name==='content'?{protocolPolicy:'files.upload'}:{}),auth:'session' as const,credentialKinds:['cookie','bearer'] as ('cookie'|'bearer')[],origin:{method:name==='get'?'GET':name==='cancel'?'DELETE':name==='content'?'PUT':'POST',path:'/api/files/v1/uploads'+(name==='create'?'':'/{upload_id}')+(name==='complete'?'/complete':name==='content'?'/content':''),operationId:'fileUpload'+name[0]!.toUpperCase()+name.slice(1)}}))
 const release=await larkCandidateRelease(entries,Object.fromEntries(Object.entries(ids).map(([n,id])=>[id,'apis/files_upload_'+n+'.json'])),'files-put-http-development')
 const app=createLarkApplication({readAsset:release.readAsset});await app.snapshot();const h3=createApp(),router=createRouter();router.use('/api/lark/:apiJsonUuid',app.handler);h3.use(router);base=await listen(createServer(toNodeListener(h3)));process.env.LARK_PUBLIC_ORIGINS=base
},120000)
afterAll(async()=>{for(const server of servers.reverse()){server.closeAllConnections();await new Promise<void>(done=>server.close(()=>done()))}await db?.close();for(const[k,v]of Object.entries(env))if(v===undefined)delete process.env[k];else process.env[k]=v})
afterEach(async()=>{putHook=undefined;inspectHook=undefined;inspectOverride=undefined;inspectStatus=200;if(db)recordLarkEvidence('database',{scope:'Actual Files create/PUT/complete against controlled S3 and restricted MySQL; no vendor/Worker acceptance claim',...await snapshot()})})
async function person(){
 const browser=randomBytes(32).toString('base64url'),secret=randomBytes(32).toString('base64url')
 const[t]=await db.admin`INSERT INTO feishu_admin.tenant(code,name) VALUES(${randomUUID()},'Files lifecycle') RETURNING id`
 const[m]=await db.admin`INSERT INTO feishu_admin.member(tenant_id,public_id,display_name,account_status) VALUES(${t!.id},${randomUUID()},'Lifecycle actor','active') RETURNING id`
 const[a]=await db.admin`INSERT INTO feishu_admin.tenant_account(tenant_id,member_id,status) VALUES(${t!.id},${m!.id},'active') RETURNING id`
 await db.admin`INSERT INTO feishu_admin.tenant_account_credential(tenant_id,tenant_account_id,kind,credential_key,status,verifier,enabled_at) VALUES(${t!.id},${a!.id},'password',${randomUUID()},'enabled','fixture-only-password',now())`
 const[b]=await db.admin`INSERT INTO feishu_admin.browser_session(binding_hash,display_name,expires_at) VALUES(${createHash('sha256').update(browser).digest('hex')},'Lifecycle browser',now()+interval '1 hour') RETURNING id`
 const[s]=await db.admin`INSERT INTO feishu_admin.login_session(tenant_id,member_id,tenant_account_id,browser_session_id,token_hash,auth_method,expires_at,token_family_id,auth_version,auth_level,auth_time,absolute_expires_at,idle_expires_at) VALUES(${t!.id},${m!.id},${a!.id},${b!.id},${createHash('sha256').update(secret).digest('hex')},'password',now()+interval '1 hour',${randomUUID()},1,'single',now(),now()+interval '1 day',now()+interval '1 hour') RETURNING id,public_id`
 return{tenant:String(t!.id),member:String(m!.id),session:String(s!.id),headers:{cookie:'__Host-auth_browser='+browser+'; __Host-auth_'+s!.public_id+'='+secret,'x-account-context':String(s!.public_id),'x-csrf-token':createHmac('sha256',csrf).update('lark.auth.csrf.v1:'+browser).digest('base64url'),origin:base}}
}
type Person=Awaited<ReturnType<typeof person>>
async function request(p:Person,kind:keyof typeof ids,input:Record<string,unknown>){const r=await fetch(base+'/api/lark/'+ids[kind]+(kind==='get'?'?'+new URLSearchParams(input as Record<string,string>):''),{method:kind==='get'?'GET':'POST',headers:{...p.headers,'content-type':'application/json','Idempotency-Key':randomUUID()},...(kind==='get'?{}:{body:JSON.stringify(input)})});return{status:r.status,body:await r.json()}}
async function fixture(uploaded=false){const p=await person(),r=await request(p,'create',{purpose:'task',name:'uploaded.txt',bytes:5,mime_type:'text/plain',sha256:hash});expect(r.body,JSON.stringify(r)).toMatchObject({ok:true});const upload=r.body.data.upload_id,object=r.body.data.object.object_id
 if(uploaded){await db.admin`UPDATE feishu_admin.stored_object SET size_bytes=5,sha256=${hash},version_key='immutable-version-1',bytes_committed_at=now() WHERE public_id=${object}`;await db.admin`UPDATE feishu_admin.file_upload SET state='uploaded',row_version=row_version+1,updated_at=now() WHERE public_id=${upload}`;await db.admin`UPDATE feishu_admin.managed_resource SET size_bytes=5 WHERE id=(SELECT resource_id FROM feishu_admin.stored_object WHERE public_id=${object})`}
 return{p,upload,object}
}
async function snapshot(){return{objects:await db.admin`SELECT public_id,tenant_id,resource_id,object_key,version_key,size_bytes,sha256,bytes_committed_at,content_type,object_state,scan_state,scan_version,row_version FROM feishu_admin.stored_object ORDER BY id`,uploads:await db.admin`SELECT public_id,tenant_id,stored_object_id,state,completed_at,row_version FROM feishu_admin.file_upload ORDER BY id`,jobs:await db.admin`SELECT public_id,tenant_id,kind,payload,state,source_event_id,dedupe_key,available_at FROM feishu_admin.platform_job ORDER BY id`,audits:await db.admin`SELECT public_id,tenant_id,action,changes FROM feishu_admin.audit_event ORDER BY id`,holds:await db.admin`SELECT tenant_id,stored_object_id,quota_code_snapshot,period_snapshot,status,quantity FROM feishu_admin.quota_reservation ORDER BY id`,events:await db.admin`SELECT event_key,tenant_id,event_type,payload FROM feishu_admin.outbox_event ORDER BY id`}}
async function put(f:Awaited<ReturnType<typeof fixture>>,bytes=Buffer.from('hello'),actor=f.p){const r=await fetch(base+'/api/lark/'+ids.content+'?upload_id='+f.upload,{method:'PUT',headers:{...actor.headers,'Idempotency-Key':randomUUID(),'content-type':'application/octet-stream'},body:new Blob([new Uint8Array(bytes)])});return{status:r.status,body:await r.json()}}
scenario('FILES-HTTP-PUT-001: actual create to streamed PUT to complete preserves exact S3 bytes, immutable version, MySQL state and Jobs',async()=>{
 const f=await fixture(),before=await snapshot(),r=await put(f);expect(r,JSON.stringify(r)).toMatchObject({status:200,body:{ok:true,data:{upload_id:f.upload,state:'uploaded',object:{object_id:f.object,bytes:5,scan_state:'pending'}}}})
 const s=await snapshot(),o=s.objects.find(o=>o.public_id===f.object)!;expect(o).toMatchObject({sha256:hash,size_bytes:'5',row_version:'2',scan_version:'1',object_state:'uploading'});expect(o.bytes_committed_at).not.toBeNull();expect(o.object_key).not.toBe(before.objects.find(o=>o.public_id===f.object)!.object_key)
 expect(objects.get('/private-files/'+o.object_key)).toEqual({bytes:Buffer.from('hello'),version:o.version_key});expect(s.uploads.find(u=>u.public_id===f.upload)).toMatchObject({state:'uploaded',row_version:'2'})
 assertLarkFileBytes('fileUploadContent','exact committed upload bytes',objects.get('/private-files/'+o.object_key)!.bytes,{size_bytes:String(o.size_bytes),sha256:String(o.sha256),version_key:o.version_key===null?null:String(o.version_key)},{bytes:Buffer.from('hello'),versionKey:String(o.version_key)})
 const jobs=s.jobs.filter(j=>j.tenant_id===f.p.tenant);expect(jobs).toHaveLength(2);expect(jobs.find(j=>j.source_event_id.startsWith('candidate:'))!.payload).toMatchObject({object_id:f.object,upload_id:f.upload,scan_version:'1',object_version:'1',upload_version:'1'})
 expect(s.audits.filter(a=>a.tenant_id===f.p.tenant).map(a=>a.action)).toEqual(['files.upload.created','files.upload.uploaded']);expect(JSON.stringify(r.body)).not.toMatch(/private-files|provider_ref|object_key|version_key/)
 const done=await request(f.p,'complete',{upload_id:f.upload,sha256:hash});expect(done.body,JSON.stringify(done)).toMatchObject({ok:true,data:{state:'scanning'}});const completed=await snapshot();expect(completed.objects.find(o=>o.public_id===f.object)).toMatchObject({scan_version:'2',row_version:'3',sha256:hash,version_key:o.version_key});expect(completed.jobs.filter(j=>j.tenant_id===f.p.tenant)).toHaveLength(4)
 expect((await put(f)).body).toMatchObject({ok:false,error:{code:'VERSION_CONFLICT'}});expect(await snapshot()).toEqual(completed);expect(objects.get('/private-files/'+o.object_key)!.bytes).toEqual(Buffer.from('hello'))
})
scenario('FILES-HTTP-PUT-002: bad size/digest leave issued authority unchanged with durable failed-candidate cleanup',async()=>{
 for(const bytes of [Buffer.from('bad'),Buffer.from('other')]){const f=await fixture(),before=await snapshot(),r=await put(f,bytes);expect(r).toMatchObject({status:422,body:{ok:false,error:{code:'VALIDATION'}}});const after=await snapshot();expect(after.objects).toEqual(before.objects);expect(after.uploads).toEqual(before.uploads);expect(after.audits).toEqual(before.audits);expect(after.events).toEqual(before.events);expect(after.jobs.length).toBe(before.jobs.length+1);expect(after.jobs.at(-1)).toMatchObject({kind:'files.gc',state:'pending'})}
})
scenario('FILES-HTTP-PUT-003: cancellation while S3 holds bytes cannot resurrect intent; candidate and cancellation cleanup remain durable',async()=>{
 const f=await fixture();putHook=async()=>{expect((await request(f.p,'cancel',{upload_id:f.upload})).body).toMatchObject({ok:true,data:{state:'cancelled'}})}
 const r=await put(f);expect(r.body,JSON.stringify(r)).toMatchObject({ok:false,error:{code:'VERSION_CONFLICT'}});const s=await snapshot();expect(s.objects.find(o=>o.public_id===f.object)).toMatchObject({object_state:'deleting',sha256:null,size_bytes:'0',scan_version:'2'});expect(s.uploads.find(u=>u.public_id===f.upload)).toMatchObject({state:'cancelled',row_version:'2'});expect(s.jobs.filter(j=>j.tenant_id===f.p.tenant)).toHaveLength(3);expect(s.audits.filter(a=>a.tenant_id===f.p.tenant).map(a=>a.action)).toEqual(['files.upload.created','files.upload.cancelled'])
})
scenario('FILES-HTTP-PUT-004: current session revocation during storage rejects metadata commit and keeps the original object unmodified',async()=>{
 const f=await fixture(),before=await snapshot();putHook=async()=>{await db.admin`UPDATE feishu_admin.login_session SET revoked_at=now() WHERE id=${f.p.session}`};const r=await put(f);expect(r.body).toMatchObject({ok:false});const s=await snapshot();expect(s.objects).toEqual(before.objects);expect(s.uploads).toEqual(before.uploads);expect(s.audits).toEqual(before.audits);expect(s.events).toEqual(before.events);expect(s.jobs.length).toBe(before.jobs.length+1)
})
scenario('FILES-HTTP-PUT-005: stranger and CSRF reject before storage and candidate allocation',async()=>{
 const f=await fixture(),other=await person(),before=await snapshot(),count=objects.size;expect((await put(f,Buffer.from('hello'),other)).body).toMatchObject({ok:false,error:{code:'FILE_UNAVAILABLE'}});expect((await put(f,Buffer.from('hello'),{...f.p,headers:{...f.p.headers,'x-csrf-token':'x'.repeat(43)}})).body).toMatchObject({ok:false,error:{code:'CSRF_INVALID'}});expect(await snapshot()).toEqual(before);expect(objects.size).toBe(count)
})
scenario('FILES-HTTP-PUT-006: quota lowered during external storage rejects final bytes and preserves unconsumed held quantity',async()=>{
 const f=await fixture(),[scope]=await db.admin`INSERT INTO feishu_admin.scope_set(tenant_id,name,base_mode) VALUES(${f.p.tenant},'PUT shared','all') RETURNING id`;const[q]=await db.admin`INSERT INTO feishu_admin.quota_rule(tenant_id,scope_id,quota_code,period,limit_value,priority,enforcement) VALUES(${f.p.tenant},${scope!.id},'storage.bytes','total',10,100,'block') RETURNING id`
 putHook=async()=>{await db.admin`UPDATE feishu_admin.quota_rule SET limit_value=4 WHERE id=${q!.id}`};const r=await put(f);expect(r.body,JSON.stringify(r)).toMatchObject({ok:false,error:{code:'QUOTA_EXCEEDED'}});const s=await snapshot();expect(s.objects.find(o=>o.public_id===f.object)).toMatchObject({size_bytes:'0',sha256:null,bytes_committed_at:null});expect(s.uploads.find(u=>u.public_id===f.upload)).toMatchObject({state:'issued'});expect(s.holds.filter(q=>q.tenant_id===f.p.tenant)).toEqual([expect.objectContaining({status:'held',quantity:'5.000000'})]);expect(s.audits.filter(a=>a.tenant_id===f.p.tenant).map(a=>a.action)).toEqual(['files.upload.created'])
})

import type {ApplicationRelease} from 'mokelay-server-core/utils/application-release'
import {createHash,createHmac,randomBytes,randomUUID} from 'node:crypto'
import {createServer,type Server} from 'node:http'
import {createApp,createRouter,toNodeListener} from 'h3'
import {afterAll,afterEach,beforeAll,expect,it} from 'vitest'
import {createLarkApplication} from '../../server/utils/lark/application'
import {createLarkMysqlTestDatabase} from '../helpers/lark-mysql'
import {larkCandidateRelease} from '../helpers/lark-candidate-release'
import {candidateCapabilities,limits} from '../helpers/files-create-authorization'
import {auditedFetch as fetch,recordLarkEvidence} from '../helpers/lark-evidence'

// Real fixed-UUID HTTP operations, real Auth cookies and restricted MySQL.
// Uploaded bytes are preconditions seeded explicitly; this suite does not
// replace PUT/S3 or Worker end-to-end acceptance.
const ids={create:'6c7a3490-674d-523a-b663-8c7018975f4d',get:'7ff8a983-d378-5a2d-b2fc-5bef787d71b4',complete:'36b25453-0eb8-5438-8fc0-2e5b6457696c',cancel:'6f1f3208-d94d-564a-83d4-d36ebc3f7e61'}
const env:Record<string,string|undefined>={},csrf=randomBytes(32),servers:Server[]=[],hash=createHash('sha256').update('hello').digest('hex')
let db:Awaited<ReturnType<typeof createLarkMysqlTestDatabase>>,base:string,scans=0,inspectHook:undefined|((key:string)=>Promise<void>),inspectOverride:undefined|Record<string,unknown>,inspectStatus=200
const scenario=(name:string,run:()=>Promise<void>)=>it(name,run,45000)
async function listen(server:Server){servers.push(server);await new Promise<void>(done=>server.listen(0,'127.0.0.1',done));return'http://127.0.0.1:'+(server.address()as{port:number}).port}
beforeAll(async()=>{
 db=await createLarkMysqlTestDatabase()
 const scanner=await listen(createServer(async(req,res)=>{let raw='';for await(const p of req)raw+=p;const body=JSON.parse(raw);scans++;expect(req.headers['x-mokelay-profile']).toBe('inspect');expect(req.headers['x-mokelay-object-key']).toBe(body.object_key);await inspectHook?.(body.object_key);res.writeHead(inspectStatus,{'content-type':'application/json'});res.end(JSON.stringify({object_key:body.object_key,version_key:body.version_key,sha256:hash,bytes:5,actual_mime:'text/plain',...inspectOverride}))}))
 for(const[k,v]of Object.entries({LARK_AUTH_CSRF_KEY_B64:csrf.toString('base64'),LARK_FILES_ACCESS_KEY_B64:randomBytes(32).toString('base64'),LARK_FILES_S3_CONFIG:JSON.stringify({endpoint:'http://127.0.0.1:1',region:'test-region',bucket:'private-files',accessKeyId:'fixture',secretAccessKey:'fixture-secret'}),LARK_FILES_SCANNER_CONFIG:JSON.stringify({url:scanner,token:'controlled-test-scanner-token',storageProfile:'files-test',bucket:'private-files',allowLoopbackTest:true})})){env[k]=process.env[k];process.env[k]=v}env.LARK_PUBLIC_ORIGINS=process.env.LARK_PUBLIC_ORIGINS
 const entries=Object.entries(ids).map(([name,uuid]):ApplicationRelease['http'][number]=>({uuid,module:'files',method:name==='get'?'GET':'POST',path:'/api/lark/'+uuid,transport:'json' as const,auth:'session' as const,credentialKinds:['cookie','bearer'] as ('cookie'|'bearer')[],origin:{method:name==='get'?'GET':name==='cancel'?'DELETE':'POST',path:'/api/files/v1/uploads'+(name==='create'?'':'/{upload_id}')+(name==='complete'?'/complete':''),operationId:'fileUpload'+name[0]!.toUpperCase()+name.slice(1)}}))
 const release=await larkCandidateRelease(entries,Object.fromEntries(Object.entries(ids).map(([n,id])=>[id,'apis/files_upload_'+n+'.json'])),'files-lifecycle-development')
 const app=createLarkApplication({readAsset:release.readAsset});await app.snapshot();const h3=createApp(),router=createRouter();router.use('/api/lark/:apiJsonUuid',app.handler);h3.use(router);base=await listen(createServer(toNodeListener(h3)));process.env.LARK_PUBLIC_ORIGINS=base
},120000)
afterAll(async()=>{for(const server of servers.reverse()){server.closeAllConnections();await new Promise<void>(done=>server.close(()=>done()))}await db?.close();for(const[k,v]of Object.entries(env))if(v===undefined)delete process.env[k];else process.env[k]=v})
afterEach(async()=>{inspectHook=undefined;inspectOverride=undefined;inspectStatus=200;if(db)recordLarkEvidence('database',{scope:'Files upload GET/complete actual HTTP operations; PUT precondition seeded, no Worker acceptance claim',...await snapshot()})})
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
async function fixture(uploaded=true){const p=await person(),r=await request(p,'create',{purpose:'task',name:'uploaded.txt',bytes:5,mime_type:'text/plain',sha256:hash});expect(r.body,JSON.stringify(r)).toMatchObject({ok:true});const upload=r.body.data.upload_id,object=r.body.data.object.object_id
 if(uploaded){await db.admin`UPDATE feishu_admin.stored_object SET size_bytes=5,sha256=${hash},version_key='immutable-version-1',bytes_committed_at=now() WHERE public_id=${object}`;await db.admin`UPDATE feishu_admin.file_upload SET state='uploaded',row_version=row_version+1,updated_at=now() WHERE public_id=${upload}`;await db.admin`UPDATE feishu_admin.managed_resource SET size_bytes=5 WHERE id=(SELECT resource_id FROM feishu_admin.stored_object WHERE public_id=${object})`}
 return{p,upload,object}
}
async function snapshot(){return{objects:await db.admin`SELECT public_id,tenant_id,resource_id,object_key,version_key,size_bytes,sha256,content_type,object_state,scan_state,scan_version,row_version FROM feishu_admin.stored_object ORDER BY id`,uploads:await db.admin`SELECT public_id,tenant_id,stored_object_id,state,completed_at,row_version FROM feishu_admin.file_upload ORDER BY id`,jobs:await db.admin`SELECT public_id,tenant_id,kind,payload,state,source_event_id,dedupe_key,available_at FROM feishu_admin.platform_job ORDER BY id`,audits:await db.admin`SELECT public_id,tenant_id,action,changes FROM feishu_admin.audit_event ORDER BY id`,events:await db.admin`SELECT event_key,tenant_id,event_type,payload FROM feishu_admin.outbox_event ORDER BY id`}}
scenario('FILES-HTTP-GET-001: owner reads current safe projection; stranger and revoked session cannot use the upload UUID',async()=>{
 const f=await fixture(),stranger=await person(),before=await snapshot();const r=await request(f.p,'get',{upload_id:f.upload});expect(r.body).toMatchObject({ok:true,data:{upload_id:f.upload,state:'uploaded',object:{object_id:f.object,bytes:5}}});expect(JSON.stringify(r.body)).not.toMatch(/object_key|private-files|version_key|sha256/)
 expect((await request(stranger,'get',{upload_id:f.upload})).body).toMatchObject({ok:false,error:{code:'FILE_UNAVAILABLE'}});await db.admin`UPDATE feishu_admin.login_session SET revoked_at=now() WHERE id=${f.p.session}`;expect((await request(f.p,'get',{upload_id:f.upload})).body).toMatchObject({ok:false});expect(await snapshot()).toEqual(before)
})
scenario('FILES-HTTP-COMPLETE-001: inspection then one atomic scanning transition, durable scan/expiry Jobs, audit and outbox; replay skips inspection',async()=>{
 const f=await fixture(),n=scans,r=await request(f.p,'complete',{upload_id:f.upload,sha256:hash});expect(r.body,JSON.stringify(r)).toMatchObject({ok:true,data:{state:'scanning',object:{object_id:f.object,scan_state:'scanning',object_state:'processing'}}});expect(scans).toBe(n+1)
 const s=await snapshot(),o=s.objects.find(o=>o.public_id===f.object)!;expect(o).toMatchObject({scan_version:'2',row_version:'3',size_bytes:'5',sha256:hash,version_key:'immutable-version-1',content_type:'text/plain'});expect(s.uploads.find(u=>u.public_id===f.upload)).toMatchObject({state:'scanning',row_version:'3'});expect(s.uploads.find(u=>u.public_id===f.upload)!.completed_at).not.toBeNull()
 const jobs=s.jobs.filter(j=>j.tenant_id===f.p.tenant);expect(jobs).toHaveLength(3);expect(jobs.find(j=>j.kind==='files.scan')!.payload).toEqual({object_id:f.object,scan_version:'2'});expect(jobs.find(j=>j.kind==='files.gc'&&(j.payload as any).scan_version==='2')!.payload).toEqual({object_id:f.object,scan_version:'2',candidate_key:null});expect(s.audits.filter(a=>a.tenant_id===f.p.tenant)).toHaveLength(2);expect(s.events.filter(e=>e.tenant_id===f.p.tenant)).toHaveLength(2)
 expect((await request(f.p,'complete',{upload_id:f.upload,sha256:hash})).body).toEqual(r.body);expect(scans).toBe(n+1);expect(await snapshot()).toEqual(s)
})
scenario('FILES-HTTP-COMPLETE-002: changed declared hash, not-uploaded intent and expiry fail before inspection without data changes',async()=>{
 const f=await fixture(),issued=await fixture(false),n=scans,before=await snapshot();expect((await request(f.p,'complete',{upload_id:f.upload,sha256:'0'.repeat(64)})).body).toMatchObject({ok:false,error:{code:'VALIDATION'}});expect((await request(issued.p,'complete',{upload_id:issued.upload,sha256:hash})).body).toMatchObject({ok:false,error:{code:'FILE_NOT_READY'}});expect(await snapshot()).toEqual(before)
 await db.admin`UPDATE feishu_admin.file_upload SET expires_at=now()-interval '1 second' WHERE public_id=${f.upload}`;const expired=await snapshot();expect((await request(f.p,'complete',{upload_id:f.upload,sha256:hash})).body).toMatchObject({ok:false,error:{code:'UPLOAD_EXPIRED'}});expect(scans).toBe(n);expect(await snapshot()).toEqual(expired)
})
scenario('FILES-HTTP-COMPLETE-003: invalid inspector bytes/hash/version, policy size, and provider refusal never publish scanning or Jobs',async()=>{
 const f=await fixture(),before=await snapshot()
 for(const change of [{bytes:6},{sha256:'0'.repeat(64)},{version_key:'other-version'},{actual_mime:'image/png',bytes:52428801}]){inspectOverride=change;const r=await request(f.p,'complete',{upload_id:f.upload,sha256:hash});expect(r.body).toMatchObject({ok:false});expect(await snapshot()).toEqual(before)}
 inspectOverride=undefined;inspectStatus=503;expect((await request(f.p,'complete',{upload_id:f.upload,sha256:hash})).body).toMatchObject({ok:false,error:{code:'FILE_SCAN_UNAVAILABLE'}});expect(await snapshot()).toEqual(before)
})
scenario('FILES-HTTP-COMPLETE-004: cancellation while inspection is outside locks wins; old completion cannot resurrect the object',async()=>{
 const f=await fixture();inspectHook=async()=>{const r=await request(f.p,'cancel',{upload_id:f.upload});expect(r.body,JSON.stringify(r)).toMatchObject({ok:true,data:{state:'cancelled'}})}
 const r=await request(f.p,'complete',{upload_id:f.upload,sha256:hash});expect(r.body).toMatchObject({ok:false,error:{code:'FILE_UNAVAILABLE'}});const s=await snapshot();expect(s.objects.find(o=>o.public_id===f.object)).toMatchObject({object_state:'deleting',scan_version:'2'});expect(s.jobs.filter(j=>j.tenant_id===f.p.tenant).map(j=>j.kind)).toEqual(['files.gc','files.gc']);expect(s.events.filter(e=>e.tenant_id===f.p.tenant).map(e=>e.event_type)).toEqual(['files.upload.created','files.upload.cancelled'])
})
scenario('FILES-HTTP-COMPLETE-005: session revocation during inspection blocks commit and leaves bytes and generation unchanged',async()=>{
 const f=await fixture(),before=await snapshot();inspectHook=async()=>{await db.admin`UPDATE feishu_admin.login_session SET revoked_at=now() WHERE id=${f.p.session}`};expect((await request(f.p,'complete',{upload_id:f.upload,sha256:hash})).body).toMatchObject({ok:false});expect(await snapshot()).toEqual(before)
})
scenario('FILES-HTTP-COMPLETE-006: concurrent completions share one generation and one pair of durable Jobs',async()=>{
 const f=await fixture(),rs=await Promise.all([request(f.p,'complete',{upload_id:f.upload,sha256:hash}),request(f.p,'complete',{upload_id:f.upload,sha256:hash})]);expect(rs.map(r=>r.body.ok),JSON.stringify(rs)).toEqual([true,true]);expect(rs[0]!.body.data).toEqual(rs[1]!.body.data);const s=await snapshot();expect(s.jobs.filter(j=>j.tenant_id===f.p.tenant)).toHaveLength(3);expect(s.audits.filter(a=>a.tenant_id===f.p.tenant)).toHaveLength(2);expect(s.events.filter(e=>e.tenant_id===f.p.tenant)).toHaveLength(2);expect(s.objects.find(o=>o.public_id===f.object)!.scan_version).toBe('2')
})

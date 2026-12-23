import { createHash,createHmac,randomBytes,randomUUID } from 'node:crypto'
import { createServer,type Server } from 'node:http'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { createApp,createRouter,toNodeListener } from 'h3'
import { beforeAll,afterAll,afterEach,it,expect } from 'vitest'
import { assetDigest,type ApplicationRelease } from 'mokelay-server-core/utils/application-release'
import { createLarkApplication } from '../../server/utils/lark/application'
import { singleByteRange } from '../../server/utils/binary-transport'
import { createLarkMysqlTestDatabase } from '../helpers/lark-mysql'
import { recordLarkEvidence } from '../helpers/lark-evidence'
import { assertLarkFileBytes } from '../helpers/lark-file-evidence'
const root=resolve('server/assets/lark'),ids={meta:'01f4f406-30d2-5603-bd36-0b8847684583',content:'1889a3c5-83e8-52a6-abea-48022886a100'}
const env:Record<string,string|undefined>={},servers:Server[]=[],lookup=randomBytes(32),csrfKey=randomBytes(32)
const objects=new Map<string,{bytes:Buffer,version:string}>(),calls:string[]=[]
let db:Awaited<ReturnType<typeof createLarkMysqlTestDatabase>>,base:string,files:Record<string,string>,manifest:ApplicationRelease
async function listen(server:Server){servers.push(server);await new Promise<void>((done,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',()=>{server.off('error',reject);done()})});return'http://127.0.0.1:'+(server.address() as {port:number}).port}
async function release(){
 const active=JSON.parse(await readFile(resolve(root,'manifest.json'),'utf8')) as ApplicationRelease,definitions=new Map<string,any>()
 const paths=new Map([[ids.meta,'apis/files_object_get.json'],[ids.content,'apis/files_object_content.json']])
 const names=['auth.browser.identity','auth.session.route','auth.session.identity','auth.native.route','auth.native.identity'],internal=active.internal!.filter(i=>names.includes(i.name))
 const pending=[...paths.keys(),...internal.map(i=>i.fragmentUuid)]
 function deps(v:unknown){if(!v||typeof v!=='object')return;for(const[k,x]of Object.entries(v)){if(k==='fragmentUuid'&&typeof x==='string')pending.push(x);else deps(x)}}
 while(pending.length){const id=pending.pop()!;if(definitions.has(id))continue;const path=paths.get(id)??'apis/fragment/'+id+'.json',data=JSON.parse(await readFile(resolve(root,path),'utf8'));definitions.set(id,data);paths.set(id,path);deps(data)}
 files={};const assets=[...definitions].map(([uuid,data])=>{const path=paths.get(uuid)!;files[path]=JSON.stringify(data);return{path,kind:data.fragment?'fragment':'endpoint',uuid,module:data.module,sha256:assetDigest(files[path]!)}})
 for(const a of active.assets.filter(a=>a.kind==='contract')){files[a.path]=await readFile(resolve(root,a.path),'utf8');assets.push(a as any)}
 const http=[{uuid:ids.meta,operation:'fileObjectGet',transport:'json',path:'/api/files/v1/objects/{object_id}'},{uuid:ids.content,operation:'fileObjectContent',transport:'protocol',path:'/api/files/v1/objects/{object_id}/content'}].map(e=>({uuid:e.uuid,module:'files',method:'GET',path:'/api/lark/'+e.uuid,transport:e.transport,auth:'session',credentialKinds:['cookie','bearer'],errorMap:{PROCESSOR_VALIDATION_FAILED:'VALIDATION',FRAGMENT_PARAMETER_MISSING:'VALIDATION',UNAUTHENTICATED:'SESSION_REVOKED'},...(e.transport==='protocol'?{protocolPolicy:'files.download'}:{}),origin:{method:'GET',path:e.path,operationId:e.operation}}))
 manifest={schemaVersion:1,application:'lark',releaseId:'files-object-api-git',status:'published',http,internal,assets} as ApplicationRelease;files['manifest.json']=JSON.stringify(manifest)
}
beforeAll(async()=>{
 db=await createLarkMysqlTestDatabase()
 const endpoint=await listen(createServer((req,res)=>{const url=new URL(req.url!,'http://test.invalid'),key=decodeURIComponent(url.pathname);calls.push(req.method+' '+key);const value=objects.get(key);if(!req.headers.authorization?.startsWith('AWS4-HMAC-SHA256 ')||!value||url.searchParams.get('versionId')!==value.version){res.writeHead(404).end();return}const range=singleByteRange(req.headers.range,value.bytes.length),bytes=value.bytes.subarray(range.start,range.end+1);res.writeHead(range.status,{'content-length':bytes.length,'x-amz-version-id':value.version,...(range.contentRange?{'content-range':range.contentRange}:{})});res.end(bytes)}))
 const configured={LARK_AUTH_CSRF_KEY_B64:csrfKey.toString('base64'),LARK_AUTH_LOOKUP_KEY_B64:lookup.toString('base64'),LARK_FILES_ACCESS_KEY_B64:randomBytes(32).toString('base64'),LARK_FILES_S3_CONFIG:JSON.stringify({endpoint,region:'test-region',bucket:'private-files',accessKeyId:'test-access',secretAccessKey:'test-secret'}),LARK_AUTH_NATIVE_AUTHORIZE_URL:'https://auth.test/authorize',LARK_AUTH_NATIVE_CLIENTS:JSON.stringify([{client_id:'host.ios',platform:'ios',redirect_uris:['https://native.test/callback']}])}
 for(const[k,v]of Object.entries(configured)){env[k]=process.env[k];process.env[k]=v}env.LARK_PUBLIC_ORIGINS=process.env.LARK_PUBLIC_ORIGINS
 await release();const app=createLarkApplication({readAsset:async p=>files[p]!});await app.snapshot().catch(error=>{console.error(error.stack);throw error});const h3=createApp(),router=createRouter();router.use('/api/lark/:apiJsonUuid',app.handler);h3.use(router);base=await listen(createServer(toNodeListener(h3)));process.env.LARK_PUBLIC_ORIGINS=base
},120000)
afterAll(async()=>{for(const server of servers.reverse()){server.closeAllConnections();await new Promise<void>(done=>server.close(()=>done()))}await db?.close();for(const[k,v]of Object.entries(env))if(v===undefined)delete process.env[k];else process.env[k]=v})
async function snapshot(){return {objects:await db.admin`SELECT id,public_id,tenant_id,resource_id,size_bytes,sha256,object_state,scan_state,row_version,scan_version FROM feishu_admin.stored_object ORDER BY id`,resources:await db.admin`SELECT id,tenant_id,owner_member_id,status,row_version FROM feishu_admin.managed_resource ORDER BY id`,uploads:await db.admin`SELECT id,tenant_id,stored_object_id,state,row_version FROM feishu_admin.file_upload ORDER BY id`,references:await db.admin`SELECT id,tenant_id,stored_object_id,resource_kind,resource_public_id,binding_public_id,removed_at,row_version FROM feishu_admin.file_reference ORDER BY id`}}
afterEach(async()=>{if(db)await recordLarkEvidence('database',{scope:'Files metadata/download Git APIs, exact restricted MySQL rows',...await snapshot()})})
async function person(tenantId?:string){
 const browserSecret=randomBytes(32).toString('base64url'),secret=randomBytes(32).toString('base64url'),access='nat_'+randomBytes(32).toString('base64url')
 const [tenant]=tenantId?await db.admin`SELECT id FROM feishu_admin.tenant WHERE id=${tenantId}`:await db.admin`INSERT INTO feishu_admin.tenant(code,name) VALUES(${randomUUID()},'Object API') RETURNING id`
 const [member]=await db.admin`INSERT INTO feishu_admin.member(tenant_id,public_id,display_name,account_status) VALUES(${tenant!.id},${randomUUID()},'Host member','active') RETURNING id`
 const [account]=await db.admin`INSERT INTO feishu_admin.tenant_account(tenant_id,member_id,status) VALUES(${tenant!.id},${member!.id},'active') RETURNING id`
 await db.admin`INSERT INTO feishu_admin.tenant_account_credential(tenant_id,tenant_account_id,kind,credential_key,status,verifier,enabled_at) VALUES(${tenant!.id},${account!.id},'password',${randomUUID()},'enabled','fixture-proven-password',now())`
 const [browser]=await db.admin`INSERT INTO feishu_admin.browser_session(display_name,binding_hash,expires_at) VALUES('Host browser',${createHash('sha256').update(browserSecret).digest('hex')},now()+interval '1 day') RETURNING id`
 const [session]=await db.admin`INSERT INTO feishu_admin.login_session(tenant_id,member_id,tenant_account_id,browser_session_id,token_hash,auth_method,expires_at,token_family_id,auth_version,auth_level,auth_time,absolute_expires_at,idle_expires_at) VALUES(${tenant!.id},${member!.id},${account!.id},${browser!.id},${createHash('sha256').update(secret).digest('hex')},'password',now()+interval '1 hour',${randomUUID()},1,'single',now(),now()+interval '1 day',now()+interval '1 hour') RETURNING id,public_id`
 const [device]=await db.admin`INSERT INTO feishu_admin.managed_device(tenant_id,member_id,device_key,platform) VALUES(${tenant!.id},${member!.id},${randomUUID()},'ios') RETURNING id`
 const [native]=await db.admin`INSERT INTO feishu_admin.login_session(tenant_id,member_id,tenant_account_id,device_id,client_kind,native_client_id,token_hash,auth_method,expires_at,token_family_id,auth_version,auth_level,auth_time,absolute_expires_at,idle_expires_at) VALUES(${tenant!.id},${member!.id},${account!.id},${device!.id},'ios','host.ios',${randomUUID()},'password',now()+interval '1 hour',${randomUUID()},1,'single',now(),now()+interval '1 day',now()+interval '1 hour') RETURNING id`
 await db.admin`INSERT INTO feishu_admin.native_access_token(tenant_id,session_id,token_hash,auth_version,audience,expires_at) VALUES(${tenant!.id},${native!.id},${createHmac('sha256',lookup).update('lark.auth.native.access.v1:'+access).digest('base64url')},1,'mokelay.workspace',now()+interval '5 minutes')`

 const cookie='__Host-auth_browser='+browserSecret+'; __Host-auth_'+session!.public_id+'='+secret
 return {tenant:String(tenant!.id),member:String(member!.id),account:String(account!.id),session:String(session!.id),sessionPublic:String(session!.public_id),native:String(native!.id),access,headers:{cookie,'x-account-context':String(session!.public_id)},bearer:{authorization:'Bearer '+access}}
}
type Person=Awaited<ReturnType<typeof person>>
async function object(owner:Person,uploader=owner,bytes=Buffer.from('文件API精确字节😀')){
 const[r]=await db.admin`INSERT INTO feishu_admin.managed_resource(tenant_id,kind,external_key,title,owner_member_id,status) VALUES(${owner.tenant},'file',${randomUUID()},'Read API bytes',${owner.member},'active') RETURNING id`
 const key='lark/'+owner.tenant+'/objects/'+randomUUID(),version=randomUUID(),hash=createHash('sha256').update(bytes).digest('hex'),publicId=randomUUID()
 const[o]=await db.admin`INSERT INTO feishu_admin.stored_object(tenant_id,resource_id,public_id,provider,bucket,object_key,version_key,sha256,content_type,original_name,size_bytes,object_state,scan_state,expires_at) VALUES(${owner.tenant},${r!.id},${publicId},'s3','private-files',${key},${version},${hash},'text/html','下载.html',${String(bytes.length)},'ready','clean',now()+interval '1 day') RETURNING id`
 const[u]=await db.admin`INSERT INTO feishu_admin.file_upload(tenant_id,stored_object_id,uploader_tenant_id,uploader_member_id,purpose,expected_sha256,expected_bytes,idempotency_key,request_hash,state,expires_at) VALUES(${owner.tenant},${o!.id},${uploader.tenant},${uploader.member},'task',${hash},${String(bytes.length)},${randomUUID()},${hash},'ready',now()+interval '1 day') RETURNING id,public_id`
 objects.set('/private-files/'+key,{bytes,version});return{id:String(o!.id),publicId,owner,resource:String(r!.id),upload:String(u!.id),uploadPublic:String(u!.public_id),key,bytes,hash,version}
}
type File=Awaited<ReturnType<typeof object>>
type Binding={kind:string,resource:string,reference:string,id:string}
async function reference(f:File,kind:string,resource:string,binding:string){const[r]=await db.admin`INSERT INTO feishu_admin.file_reference(tenant_id,stored_object_id,resource_kind,resource_public_id,binding_public_id) VALUES(${f.owner.tenant},${f.id},${kind},${resource},${binding}) RETURNING id`;return String(r!.id)}
async function task(f:File,actor=f.owner){const[t]=await db.admin`INSERT INTO feishu_admin.task_item(public_id,tenant_id,creator_tenant_id,creator_member_id,title,description_ast) VALUES(${randomUUID()},${f.owner.tenant},${f.owner.tenant},${f.owner.member},'Read task','{}') RETURNING id,public_id`;const[a]=await db.admin`INSERT INTO feishu_admin.task_attachment(public_id,tenant_id,task_id,stored_object_id,display_name) VALUES(${randomUUID()},${f.owner.tenant},${t!.id},${f.id},'下载.html') RETURNING id,public_id`;if(actor.member!==f.owner.member)await db.admin`INSERT INTO feishu_admin.task_grant(public_id,tenant_id,task_id,subject_kind,subject_tenant_id,subject_member_id,role,grantor_tenant_id,grantor_member_id) VALUES(${randomUUID()},${f.owner.tenant},${t!.id},'member',${actor.tenant},${actor.member},'viewer',${f.owner.tenant},${f.owner.member})`;return{kind:'task',resource:String(t!.public_id),id:String(t!.id),binding:String(a!.id),reference:await reference(f,'task',String(t!.public_id),String(a!.public_id))}}
const url=(f:File,b?:Pick<Binding,'kind'|'resource'>,content=false)=>base+'/api/lark/'+(content?ids.content:ids.meta)+'?'+new URLSearchParams({object_id:f.publicId,...(b?{resource_kind:b.kind,resource_id:b.resource}:{})})
async function request(actor:Person,f:File,b?:Binding,options:{content?:boolean,bearer?:boolean,range?:string,extra?:string}={}){
 const address=url(f,b,options.content)+(options.extra??''),res=await fetch(address,{headers:{...(options.bearer?actor.bearer:actor.headers),...(options.range?{range:options.range}:{})}}),bytes=Buffer.from(await res.arrayBuffer());let data:any;try{data=JSON.parse(bytes.toString())}catch{data=null}
 await recordLarkEvidence('http',{request:{method:'GET',path:new URL(address).pathname,query:Object.fromEntries(new URL(address).searchParams),headers:{...(options.bearer?actor.bearer:actor.headers),...(options.range?{range:options.range}:{})}},response:{status:res.status,headers:Object.fromEntries(res.headers),body:data??{bytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')}}});return {res,bytes,data}
}
async function metadata(actor:Person,f:File,b?:Binding){const before=await snapshot(),r=await request(actor,f,b);expect(r.res.status).toBe(200);expect(r.data,JSON.stringify(r.data)).toEqual({ok:true,data:{object_id:f.publicId,name:'下载.html',bytes:f.bytes.length,scan_state:'clean',object_state:'ready',version:1}});expect(await snapshot()).toEqual(before);return r}
async function download(actor:Person,f:File,b:Binding,options:{bearer?:boolean,range?:string}={}){const before=await snapshot(),r=await request(actor,f,b,{content:true,...options});expect(r.res.status,JSON.stringify(r.data)).toBe(options.range?206:200);expect(r.bytes).toEqual(options.range?f.bytes.subarray(0,4):f.bytes);const [committed]=await db.admin`SELECT size_bytes,sha256,version_key FROM feishu_admin.stored_object WHERE id=${f.id}`;expect(committed).toBeDefined();assertLarkFileBytes('fileObjectContent',options.range?'Range bytes equal committed MySQL object':'Full bytes equal committed MySQL object',r.bytes,committed as {size_bytes:string;sha256:string;version_key:string|null},{bytes:f.bytes,versionKey:f.version},options.range?{start:0,end:3}:undefined);expect(r.res.headers.get('content-disposition')).toMatch(/^attachment;/);expect(r.res.headers.get('x-content-type-options')).toBe('nosniff');expect(JSON.stringify([...r.res.headers])).not.toContain(f.key);expect(await snapshot()).toEqual(before);return r}
async function denied(actor:Person,f:File,b?:Binding,content=false,code='FILE_UNAVAILABLE'){const before=await snapshot(),count=calls.length,r=await request(actor,f,b,{content});expect(r.data,JSON.stringify(r.data)).toMatchObject({ok:false,error:{code}});expect(r.res.status).toBe(content?404:200);expect(calls.length).toBe(count);expect(await snapshot()).toEqual(before)}
it('FILES-OBJECT-001: exact original uploader metadata, missing pair validation and bound objects cannot use the draft path',async()=>{
 const owner=await person(),other=await person(owner.tenant),f=await object(owner);await metadata(owner,f);await denied(other,f)
 const before=await snapshot();for(const extra of ['&resource_kind=task','&resource_id='+randomUUID(),'&object_id='+randomUUID(),'&resource_kind=unknown&resource_id='+randomUUID()]){const r=await request(owner,f,undefined,{extra});expect(r.data,JSON.stringify(r.data)).toMatchObject({ok:false,error:{code:'VALIDATION'}})};expect(await snapshot()).toEqual(before)
 const b=await task(f);await denied(owner,f);await metadata(owner,f,b);await download(owner,f,b)
})
it('FILES-OBJECT-002: viewer Cookie/Bearer metadata and Range use exact task binding, no upload permission or database write',async()=>{
 const owner=await person(),viewer=await person(owner.tenant),f=await object(owner),b=await task(f,viewer);await metadata(viewer,f,b);await download(viewer,f,b,{bearer:true,range:'bytes=0-3'});await download(viewer,f,b)
 const before=await snapshot();for(const range of ['bytes=99999-','bytes=0-1,3-4']){const r=await request(viewer,f,b,{content:true,range});expect(r.res.status).toBe(416);expect(r.data.error.code).toBe('RANGE_NOT_SATISFIABLE')};expect(await snapshot()).toEqual(before)
 await denied(viewer,f,{...b,resource:randomUUID()});await db.admin`UPDATE feishu_admin.file_reference SET removed_at=now() WHERE id=${b.reference}`;await denied(viewer,f,b);await denied(viewer,f,b,true)
})
it('FILES-OBJECT-003: cross-tenant viewer preserves actor, physical owner transfer/null and expired unbound GC clock do not bypass or narrow bound rights',async()=>{
 const owner=await person(),viewer=await person(),physical=await person(owner.tenant),f=await object(owner,viewer),b=await task(f,viewer);await db.admin`UPDATE feishu_admin.managed_resource SET owner_member_id=${physical.member} WHERE id=${f.resource}`;await db.admin`UPDATE feishu_admin.stored_object SET expires_at=now()-interval '1 day' WHERE id=${f.id}`;await download(viewer,f,b,{bearer:true})
 await db.admin`UPDATE feishu_admin.managed_resource SET owner_member_id=NULL WHERE id=${f.resource}`;await download(viewer,f,b);await denied(viewer,f)
 await db.admin`UPDATE feishu_admin.task_grant SET revoked_at=now() WHERE task_id=${b.id}`;await denied(viewer,f,b,true)
})
async function calendar(f:File,actor:Person){
 const[c]=await db.admin`INSERT INTO feishu_admin.cal_calendar(public_id,tenant_id,owner_tenant_id,owner_member_id,kind,name,timezone) VALUES(${randomUUID()},${f.owner.tenant},${f.owner.tenant},${f.owner.member},'shared','Read Calendar','UTC') RETURNING id`
 const[e]=await db.admin`INSERT INTO feishu_admin.cal_event(public_id,tenant_id,calendar_id,organizer_tenant_id,organizer_member_id,title,description_ast,time_kind,timezone,start_at,end_at,visibility) VALUES(${randomUUID()},${f.owner.tenant},${c!.id},${f.owner.tenant},${f.owner.member},'Read event','{}','timed','UTC',now(),now()+interval '1 hour','private') RETURNING id,public_id`
 const[a]=await db.admin`INSERT INTO feishu_admin.cal_attendee(public_id,tenant_id,event_id,attendee_tenant_id,attendee_member_id) VALUES(${randomUUID()},${f.owner.tenant},${e!.id},${actor.tenant},${actor.member}) RETURNING id`
 const[b]=await db.admin`INSERT INTO feishu_admin.cal_attachment(public_id,tenant_id,event_id,stored_object_id,display_name) VALUES(${randomUUID()},${f.owner.tenant},${e!.id},${f.id},'下载.html') RETURNING public_id`
 return{kind:'calendar',resource:String(e!.public_id),id:String(e!.id),calendar:String(c!.id),attendee:String(a!.id),reference:await reference(f,'calendar',String(e!.public_id),String(b!.public_id))}
}
it('FILES-OBJECT-004: Calendar attendee reads private cancelled/archived history and immediately loses attachment on leaving',async()=>{
 const owner=await person(),actor=await person(owner.tenant),outsider=await person(owner.tenant),f=await object(owner),b=await calendar(f,actor);await metadata(actor,f,b);await download(actor,f,b,{bearer:true});await denied(outsider,f,b)
 await db.admin`UPDATE feishu_admin.cal_calendar SET archived_at=now() WHERE id=${b.calendar}`;await db.admin`UPDATE feishu_admin.cal_event SET state='cancelled',cancelled_at=now() WHERE id=${b.id}`;await download(actor,f,b)
 await db.admin`UPDATE feishu_admin.cal_attendee SET left_at=now() WHERE id=${b.attendee}`;await denied(actor,f,b,true)
})
async function doc(f:File,actor:Person){
 await db.admin`INSERT INTO feishu_admin.doc_policy(tenant_id) VALUES(${f.owner.tenant}) ON CONFLICT(tenant_id) DO NOTHING`
 const[s]=await db.admin`INSERT INTO feishu_admin.doc_space(tenant_id,kind,name,owner_member_id) VALUES(${f.owner.tenant},'shared','Read Docs',${f.owner.member}) RETURNING id`
 const publicId=randomUUID(),[m]=await db.admin`INSERT INTO feishu_admin.managed_resource(tenant_id,kind,external_key,title,owner_member_id) VALUES(${f.owner.tenant},'doc',${'docs:'+publicId},'Read Docs',${f.owner.member}) RETURNING id`
 const[r]=await db.admin`INSERT INTO feishu_admin.doc_resource(public_id,tenant_id,managed_resource_id,space_id,kind,title,owner_member_id) VALUES(${publicId},${f.owner.tenant},${m!.id},${s!.id},'document','Read document',${f.owner.member}) RETURNING id`
 const[member]=await db.admin`SELECT public_id FROM feishu_admin.member WHERE id=${actor.member}`
 const[a]=await db.admin`INSERT INTO feishu_admin.doc_acl(tenant_id,resource_id,principal_kind,principal_tenant_id,principal_public_id,role) VALUES(${f.owner.tenant},${r!.id},'member',${actor.tenant},${member!.public_id},'viewer') RETURNING id`
 const[b]=await db.admin`INSERT INTO feishu_admin.doc_file_binding(tenant_id,resource_id,stored_object_id,\`usage\`) VALUES(${f.owner.tenant},${r!.id},${f.id},'attachment') RETURNING public_id`
 return{kind:'doc',resource:publicId,id:String(r!.id),acl:String(a!.id),reference:await reference(f,'doc',publicId,String(b!.public_id))}
}
it('FILES-OBJECT-005: Docs viewer metadata/download honor current download threshold and exact binding',async()=>{
 const owner=await person(),viewer=await person(owner.tenant),f=await object(owner),b=await doc(f,viewer);await metadata(viewer,f,b);await download(viewer,f,b,{bearer:true});await db.admin`UPDATE feishu_admin.doc_resource SET download_role='editor' WHERE id=${b.id}`;await denied(viewer,f,b);await denied(viewer,f,b,true)
 await db.admin`UPDATE feishu_admin.doc_acl SET role='editor' WHERE id=${b.acl}`;await download(viewer,f,b);await db.admin`DELETE FROM feishu_admin.doc_acl WHERE id=${b.acl}`;await denied(viewer,f,b,true)
})
const settings={edit_info:'all',invite:'all',speak:'owner',mention_all:'all',urgent:'all',pin:'all',announcement:'all',join_approval:false,history_visible:true,searchable:false,mode:'dialogue',version:1}
async function message(f:File,actor:Person){
 const[c]=await db.admin`INSERT INTO feishu_admin.msg_conversation(public_id,owner_tenant_id,owner_member_id,kind,name,next_seq,member_limit,settings,active_member_count,member_set_version) VALUES(${randomUUID()},${f.owner.tenant},${f.owner.member},'group','Read Messenger',50,5000,${JSON.stringify(settings)},2,5) RETURNING id`
 const participants:string[]=[]
 for(const a of [f.owner,actor]){const[p]=await db.admin`INSERT INTO feishu_admin.msg_participant(public_id,conversation_id,identity_tenant_id,member_id,role,history_from_seq,joined_at,membership_version) VALUES(${randomUUID()},${c!.id},${a.tenant},${a.member},${a===f.owner?'owner':'member'},25,now(),3) RETURNING id`;participants.push(String(p!.id));await db.admin`INSERT INTO feishu_admin.msg_membership_epoch(public_id,conversation_id,participant_id,membership_version,valid_from_version,history_from_seq,unread_from_seq,joined_at) VALUES(${randomUUID()},${c!.id},${p!.id},3,4,25,25,now())`}
 const[m]=await db.admin`INSERT INTO feishu_admin.msg_message(public_id,conversation_id,sender_participant_id,client_message_id,request_hash,seq,message_type,body_json,plain_text,sent_at,member_set_version,recipient_count,created_event_seq) VALUES(${randomUUID()},${c!.id},${participants[0]},${randomUUID()},${'a'.repeat(64)},30,'file','{"schema_version":1,"blocks":[]}','File API',now(),5,1,30) RETURNING id,public_id`
 const[u]=await db.admin`INSERT INTO feishu_admin.msg_upload(public_id,owner_tenant_id,conversation_id,uploader_participant_id,file_name,mime_type,size_bytes,sha256,storage_key,expires_at,state,media_kind) VALUES(${f.uploadPublic},${f.owner.tenant},${c!.id},${participants[0]},'下载.html','text/html',${String(f.bytes.length)},${f.hash},${f.key},now()+interval '1 day','attached','file') RETURNING id`
 const[b]=await db.admin`INSERT INTO feishu_admin.msg_attachment(public_id,owner_tenant_id,conversation_id,message_id,upload_id,stored_object_id,ordinal,state) VALUES(${randomUUID()},${f.owner.tenant},${c!.id},${m!.id},${u!.id},${f.id},0,'available') RETURNING public_id`
 return{kind:'message',resource:String(m!.public_id),id:String(m!.id),participant:participants[1]!,reference:await reference(f,'message',String(m!.public_id),String(b!.public_id))}
}
it('FILES-OBJECT-006: Messenger cross-tenant history requires current epoch, ignores speak permission, denies recall before provider call',async()=>{
 const owner=await person(),actor=await person(),f=await object(owner),b=await message(f,actor);await metadata(actor,f,b);await download(actor,f,b,{bearer:true})
 await db.admin`UPDATE feishu_admin.msg_membership_epoch SET history_from_seq=31,unread_from_seq=31 WHERE participant_id=${b.participant}`;await db.admin`UPDATE feishu_admin.msg_participant SET history_from_seq=31 WHERE id=${b.participant}`;await denied(actor,f,b,true)
 await db.admin`UPDATE feishu_admin.msg_membership_epoch SET history_from_seq=25,unread_from_seq=25 WHERE participant_id=${b.participant}`;await db.admin`UPDATE feishu_admin.msg_participant SET history_from_seq=25 WHERE id=${b.participant}`
 await db.admin`UPDATE feishu_admin.msg_message SET status='recalled',recalled_at=now(),body_json=NULL,plain_text=NULL WHERE id=${b.id}`;await denied(actor,f,b);await denied(actor,f,b,true)
})
async function admin(actor:Person){
 const[s]=await db.admin`INSERT INTO feishu_admin.scope_set(tenant_id,name,base_mode) VALUES(${actor.tenant},'Files import','all') RETURNING id`,[r]=await db.admin`INSERT INTO feishu_admin.admin_role(tenant_id,code,name) VALUES(${actor.tenant},${randomUUID()},'File administrator') RETURNING id`
 await db.admin`INSERT INTO feishu_admin.admin_role_grant(tenant_id,role_id,permission_id,scope_id) SELECT ${actor.tenant},${r!.id},id,${s!.id} FROM feishu_admin.permission WHERE code='organization.member.manage'`
 const[a]=await db.admin`INSERT INTO feishu_admin.admin_assignment(tenant_id,role_id,member_id) VALUES(${actor.tenant},${r!.id},${actor.member}) RETURNING id`
 await db.admin`UPDATE feishu_admin.tenant_account SET mfa_enabled=true WHERE id=${actor.account}`;await db.admin`INSERT INTO feishu_admin.tenant_account_credential(tenant_id,tenant_account_id,kind,credential_key,status,secret_ref,enabled_at) VALUES(${actor.tenant},${actor.account},'totp',${randomUUID()},'enabled','synthetic-enabled-totp',now())`;await db.admin`UPDATE feishu_admin.login_session SET auth_level='admin_mfa',auth_method='password+totp',mfa_at=now() WHERE id=${actor.session}`;return String(a!.id)
}
it('FILES-OBJECT-007: import requires active admin, original uploader, exact admin_job source and active reference',async()=>{
 const owner=await person(),other=await person(owner.tenant),assignment=await admin(owner);await admin(other);const f=await object(owner);await db.admin`UPDATE feishu_admin.file_upload SET purpose='organization_import' WHERE id=${f.upload}`
 const[j]=await db.admin`INSERT INTO feishu_admin.admin_job(tenant_id,kind,requested_by_id,idempotency_key,status,parameters) VALUES(${owner.tenant},'import',${owner.member},${randomUUID()},'queued',${JSON.stringify({operation:'memberImportCreate',object_id:f.publicId})}) RETURNING id,public_id`
 const b={kind:'organization_import',resource:String(j!.public_id),id:String(j!.id),reference:await reference(f,'organization_import',String(j!.public_id),String(j!.public_id))};await metadata(owner,f,b);await download(owner,f,b);await denied(other,f,b)
 await db.admin`UPDATE feishu_admin.admin_job SET parameters=${JSON.stringify({operation:'memberImportCreate',object_id:randomUUID()})} WHERE id=${b.id}`;await denied(owner,f,b,true)
 await db.admin`UPDATE feishu_admin.admin_job SET parameters=${JSON.stringify({operation:'memberImportCreate',object_id:f.publicId})} WHERE id=${b.id}`;await db.admin`UPDATE feishu_admin.admin_assignment SET revoked_at=now() WHERE id=${assignment}`;const r=await request(owner,f,b,{content:true});expect(r.res.status).toBe(403);expect(r.data).toMatchObject({ok:false,error:{code:'ADMIN_ACCESS_DENIED'}})
})
it('FILES-OBJECT-008: every content request checks current session and object lifecycle; storage failure never leaks coordinates',async()=>{
 const owner=await person(),viewer=await person(owner.tenant),f=await object(owner),b=await task(f,viewer);await download(viewer,f,b)
 for(const state of ['scanning','rejected']){await db.admin`UPDATE feishu_admin.stored_object SET scan_state=${state},object_state=${state==='rejected'?'rejected':'processing'} WHERE id=${f.id}`;await denied(viewer,f,b,true)}
 await db.admin`UPDATE feishu_admin.stored_object SET scan_state='clean',object_state='deleting' WHERE id=${f.id}`;await denied(viewer,f,b,true);await db.admin`UPDATE feishu_admin.stored_object SET object_state='ready' WHERE id=${f.id}`
 objects.get('/private-files/'+f.key)!.version=randomUUID();const before=await snapshot(),unavailable=await request(viewer,f,b,{content:true});expect(unavailable.res.status).toBe(503);expect(unavailable.data).toMatchObject({ok:false,error:{code:'FILE_STORAGE_UNAVAILABLE'}});expect(JSON.stringify(unavailable.data)).not.toContain(f.key);expect(await snapshot()).toEqual(before)
 const count=calls.length;await db.admin`UPDATE feishu_admin.login_session SET revoked_at=now() WHERE id=${viewer.session}`;const revoked=await request(viewer,f,b,{content:true,range:'bytes=0-3'});expect(revoked.res.status).toBe(401);expect(revoked.data).toMatchObject({ok:false,error:{code:'SESSION_REVOKED'}});expect(calls.length).toBe(count);expect(await snapshot()).toEqual(before)
})
async function waitForLock(){const until=Date.now()+3000;let count=0;do{const[r]=await db.admin`SELECT COUNT(*) AS count FROM performance_schema.data_lock_waits`;count=Number(r!.count);if(count)break;await new Promise(done=>setTimeout(done,20))}while(Date.now()<until);expect(count).toBeGreaterThan(0)}
it('FILES-OBJECT-009: a real concurrent task revocation fences Range authorization under the same MySQL locks',async()=>{
 const owner=await person(),actor=await person(owner.tenant),f=await object(owner),b=await task(f,actor);await download(actor,f,b);const before=await snapshot(),count=calls.length;let release!:()=>void,held!:()=>void
 const releaseGate=new Promise<void>(done=>{release=done}),heldGate=new Promise<void>(done=>{held=done})
 const revoking=db.admin.begin(async tx=>{await tx`SELECT id FROM feishu_admin.tenant WHERE id=${owner.tenant} FOR SHARE`;await tx`SELECT id FROM feishu_admin.task_item WHERE id=${b.id} FOR UPDATE`;held();await releaseGate;await tx`UPDATE feishu_admin.task_grant SET revoked_at=now(),row_version=row_version+1 WHERE task_id=${b.id} AND subject_member_id=${actor.member}`})
 await Promise.race([heldGate,revoking.then(()=>{throw new Error('unexpected early revocation')})]);const pending=request(actor,f,b,{content:true,range:'bytes=0-3'})
 try{await waitForLock()}finally{release();await revoking}
 const result=await pending;expect(result.res.status).toBe(404);expect(result.data).toMatchObject({ok:false,error:{code:'FILE_UNAVAILABLE'}});expect(calls.length).toBe(count);expect(await snapshot()).toEqual(before)
 expect(await db.admin`SELECT (revoked_at IS NOT NULL) AS revoked,row_version FROM feishu_admin.task_grant WHERE task_id=${b.id}`).toEqual([{revoked:true,row_version:'2'}])
},15000)
it('FILES-OBJECT-010: cross-owner draft uploader routing checks tenant freeze/expiry and never reverts a removed binding to a draft',async()=>{
 const owner=await person(),uploader=await person(),f=await object(owner,uploader);await metadata(uploader,f);await denied(owner,f)
 const before=await snapshot();await db.admin`UPDATE feishu_admin.tenant SET status='suspended' WHERE id=${owner.tenant}`;await denied(uploader,f);await db.admin`UPDATE feishu_admin.tenant SET status='active' WHERE id=${owner.tenant}`;expect(await snapshot()).toEqual(before)
 await db.admin`UPDATE feishu_admin.stored_object SET expires_at=now()-interval '1 microsecond' WHERE id=${f.id}`;await denied(uploader,f);await db.admin`UPDATE feishu_admin.stored_object SET expires_at=now()+interval '1 day' WHERE id=${f.id}`
 const b=await task(f,uploader);await db.admin`UPDATE feishu_admin.file_reference SET removed_at=now() WHERE id=${b.reference}`;await denied(uploader,f);await denied(uploader,f,b,true)
})
it('FILES-OBJECT-011: Docs link cookie is hashed server-side, bound to current member and denied after revocation',async()=>{
 const owner=await person(),actor=await person(owner.tenant),f=await object(owner),b=await doc(f,actor);await db.admin`DELETE FROM feishu_admin.doc_acl WHERE id=${b.acl}`
 const[t]=await db.admin`SELECT public_id FROM feishu_admin.tenant WHERE id=${owner.tenant}`,raw=String(t!.public_id)+'.'+randomBytes(32).toString('base64url')
 const[l]=await db.admin`INSERT INTO feishu_admin.doc_share_link(tenant_id,resource_id,token_hash,scope,role,expires_at,creator_member_id) VALUES(${owner.tenant},${b.id},${randomBytes(32).toString('hex')},'tenant','viewer',now()+interval '1 day',${owner.member}) RETURNING id`
 await db.admin`INSERT INTO feishu_admin.doc_link_session(tenant_id,link_id,session_hash,member_id,expires_at) VALUES(${owner.tenant},${l!.id},${createHash('sha256').update(raw).digest('hex')},${actor.member},now()+interval '4 minutes')`
 const linked={...actor,headers:{...actor.headers,cookie:actor.headers.cookie+'; __Host-doc_link='+raw}};await denied(actor,f,b);await metadata(linked,f,b);await download(linked,f,b)
 await db.admin`UPDATE feishu_admin.doc_share_link SET revoked_at=now() WHERE id=${l!.id}`;await denied(linked,f,b,true)
})

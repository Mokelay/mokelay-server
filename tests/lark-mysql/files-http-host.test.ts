import { createHash,createHmac,randomBytes,randomUUID } from 'node:crypto'
import { createServer,type Server } from 'node:http'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { createApp,createRouter,toNodeListener } from 'h3'
import { afterAll,afterEach,beforeAll,expect,it } from 'vitest'
import { createLarkApplication,larkCapabilities } from '../../server/utils/lark/application'
import { recordLarkEvidence } from '../helpers/lark-evidence'
import { createLarkMysqlTestDatabase } from '../helpers/lark-mysql'
import { startServiceListener,closeServiceListener } from '../../server/utils/service-listener'
import { fileErrors } from '../../server/utils/lark/file-errors'
import { singleByteRange } from '../../server/utils/binary-transport'
import type { CapabilityPolicy,ExecutionContext } from 'mokelay-server-core/utils/execution-context'
import { assetDigest,type ApplicationRelease } from 'mokelay-server-core/utils/application-release'

// These private test-release commands exercise host wiring using actual Auth
// DSL, restricted MySQL and S3 SDK bytes. They are not the eight Files APIs and
// intentionally do not claim scanning, quota or domain authorization acceptance.
const ids={put:'2a348009-3c1e-5526-b1ec-28e4133000b8',get:'1889a3c5-83e8-52a6-abea-48022886a100',json:'files_host_metadata',receipt:'ea85e747-2318-53b5-a7f1-f4e710238bb8'}
const root=resolve('server/assets/lark'),env:Record<string,string|undefined>={},servers:Server[]=[],lookup=randomBytes(32),csrfKey=randomBytes(32)
const objects=new Map<string,{bytes:Buffer,version:string}>(),calls:string[]=[]
let db:Awaited<ReturnType<typeof createLarkMysqlTestDatabase>>,application:ReturnType<typeof createLarkApplication>,base:string,serviceBase:string,serviceServer:Awaited<ReturnType<typeof startServiceListener>>
let files:Record<string,string>,manifest:ApplicationRelease
const expr=(path:string,processors?:unknown[])=>({template:'{{'+path+'}}',...(processors?{processors}:{})})
const condition=(fieldName:string,fieldValue:unknown)=>({group:false,fieldName,fieldValue,conditionType:'EQ'})
const node=(uuid:string,functionName:string,inputs:unknown,outputs:string[]=[])=>({uuid,functionName,inputs,outputs,nextBlock:null as string|null})
const assertion=(uuid:string,value:unknown)=>node(uuid,'assert',{condition:value,code:'FILE_UNAVAILABLE'})
const read=(uuid:string,table:string,conditions:unknown[])=>node(uuid,'read',{datasource:'Lark',table:'feishu_admin.'+table,fields:({stored_object:['id','public_id','tenant_id','resource_id','object_key','version_key','sha256','size_bytes','content_type','original_name'],file_upload:['id','public_id','stored_object_id','uploader_member_id','expected_sha256','expected_bytes'],managed_resource:['id','owner_member_id']} as Record<string,string[]>)[table],conditions},['data'])
const call=(uuid:string,fragmentUuid:string,params:unknown)=>node(uuid,'executeFragment',{fragmentUuid,params},['result'])
const equal=(path:string,value:unknown)=>expr(path,[{processor:'compare',param:{operator:'eq',value}}])
function graph(nodes:ReturnType<typeof node>[]){for(let i=0;i<nodes.length-1;i++)nodes[i]!.nextBlock=nodes[i+1]!.uuid;return[{uuid:'starter',nextBlock:nodes[0]?.uuid??null},...nodes]}
const fields=['stored_object','file_upload','managed_resource'].map(x=>'feishu_admin.'+x)
const testPolicy:CapabilityPolicy={errors:fileErrors,blocks:['read','update','assert','executeFragment','secretCrypto','putObject'],modules:['files'],datasources:{Lark:{read:fields,write:fields}},
 writeScopes:{files__host_subject:{fragments:['files__host_grant'],blocks:['secretCrypto'],datasources:{Lark:{read:[],write:[]}}}}}
function capabilities(module:string,context?:ExecutionContext){
 if(module!=='files')return larkCapabilities(module,context)
 if(context?.principal&&context.databaseScope?.authFlow)throw new Error('Files business execution retained authentication bootstrap')
 if(context?.service)return{errors:fileErrors,blocks:[],modules:['files'],datasources:{}}
 return testPolicy
}
async function makeRelease(){
 const active=JSON.parse(await readFile(resolve(root,'manifest.json'),'utf8')) as ApplicationRelease,definitions=new Map<string,any>()
 const add=(value:any)=>{definitions.set(value.uuid,value)}
 const fragment=(uuid:string,params:string[],blocks:any[],response:unknown,tx=true)=>add({schemaVersion:2,module:'files',uuid,fragment:true,params,blocks:graph(blocks),response,...(tx?{transaction:{datasource:'Lark',retries:0}}:{})})
 fragment('files__host_subject',['object_id'],[read('object','stored_object',[condition('public_id',expr('params.object_id'))]),assertion('visible',expr('blocks.object.outputs.data',['not_null'])),read('resource','managed_resource',[condition('id',expr('blocks.object.outputs.data.resource_id'))])],{tenantId:expr('blocks.object.outputs.data.tenant_id'),memberId:expr('blocks.resource.outputs.data.owner_member_id')},false)
 fragment('files__host_grant',['intent','key','tenant','member'],[node('proof','secretCrypto',{operation:'hmac',credentialRef:{template:'lark.files.{{params.intent}}'},data:expr('params.key')},['value','valid'])],{provider_ref:{template:'lark.files.{{params.intent}}:{{params.tenant}}:{{params.member}}:{{blocks.proof.outputs.value}}'}},false)
 for(const intent of ['write','read'] as const){
  const object=read('object','stored_object',[condition(intent==='write'?'id':'public_id',expr(intent==='write'?'blocks.upload.outputs.data.stored_object_id':'params.id'))])
  const upload=read('upload','file_upload',[condition(intent==='write'?'public_id':'stored_object_id',expr(intent==='write'?'params.id':'blocks.object.outputs.data.id'))])
  const nodes=[...(intent==='write'?[upload,assertion('upload_exists',expr('blocks.upload.outputs.data',['not_null'])),object]:[object,assertion('object_exists',expr('blocks.object.outputs.data',['not_null'])),upload]),assertion('visible',expr('blocks.upload.outputs.data',['not_null'])),assertion('owner',equal('blocks.upload.outputs.data.uploader_member_id',expr('identity.memberId')))]
  const grant=call('grant','files__host_grant',{intent,key:expr('blocks.object.outputs.data.object_key'),tenant:expr('blocks.object.outputs.data.tenant_id'),member:expr('identity.memberId')})
  Object.assign(grant.inputs as object,{writeScope:{fragmentUuid:'files__host_subject',params:{object_id:expr('blocks.object.outputs.data.public_id')}}});nodes.push(grant)
  fragment('files__host_'+intent,['id'],nodes,{provider_ref:expr('blocks.grant.outputs.result.provider_ref'),object_key:expr('blocks.object.outputs.data.object_key'),version_key:expr('blocks.object.outputs.data.version_key'),sha256:expr(intent==='write'?'blocks.upload.outputs.data.expected_sha256':'blocks.object.outputs.data.sha256'),bytes:expr(intent==='write'?'blocks.upload.outputs.data.expected_bytes':'blocks.object.outputs.data.size_bytes'),mime_type:expr('blocks.object.outputs.data.content_type'),name:expr('blocks.object.outputs.data.original_name')})
 }
 fragment('files__host_uploaded',['upload_id','stored'],[read('upload','file_upload',[condition('public_id',expr('params.upload_id'))]),assertion('owner',equal('blocks.upload.outputs.data.uploader_member_id',expr('identity.memberId'))),node('object','update',{datasource:'Lark',table:'feishu_admin.stored_object',fields:{size_bytes:expr('params.stored.sizeBytes'),sha256:expr('params.stored.sha256'),version_key:expr('params.stored.versionKey')},conditions:[condition('id',expr('blocks.upload.outputs.data.stored_object_id'))]},['affected']),node('upload_state','update',{datasource:'Lark',table:'feishu_admin.file_upload',fields:{state:'uploaded'},conditions:[condition('id',expr('blocks.upload.outputs.data.id'))]},['affected'])],{stored:true})
 const endpoint=(uuid:string,method:string,query:string[],blocks:any[],response:unknown)=>add({schemaVersion:2,module:'files',uuid,method,request:{header:[],query,body:[]},blocks:graph(blocks),response})
 endpoint(ids.put,'PUT',['upload_id'],[call('prepared','files__host_write',{id:expr('request.query.upload_id')}),node('put','putObject',{providerRef:expr('blocks.prepared.outputs.result.provider_ref'),objectKey:expr('blocks.prepared.outputs.result.object_key'),sourceRef:'lark.files.upload.body',expectedBytes:expr('blocks.prepared.outputs.result.bytes',[{processor:'integer_add',param:0}]),expectedSha256:expr('blocks.prepared.outputs.result.sha256'),maxBytes:104857600},['sizeBytes','sha256','versionKey','etag','errorCode']),assertion('stored',equal('blocks.put.outputs.errorCode',null)),call('committed','files__host_uploaded',{upload_id:expr('request.query.upload_id'),stored:expr('blocks.put.outputs')})],{stored:expr('blocks.committed.outputs.result.stored')})
 endpoint(ids.get,'GET',['object_id','resource_kind','resource_id'],[call('selection','files__host_read',{id:expr('request.query.object_id')})],expr('blocks.selection.outputs.result'))
 endpoint(ids.json,'GET',['object_id'],[call('selection','files__host_read',{id:expr('request.query.object_id')})],{bytes:expr('blocks.selection.outputs.result.bytes'),actor:expr('identity.memberId'),credential:expr('identity.credentialKind')})
 endpoint(ids.receipt,'POST',[],[],{binding:expr('service.binding'),authenticated:expr('service.authentication')})
 const credentialKinds=['cookie','bearer'] as const
 const http=[{uuid:ids.put,method:'PUT',transport:'protocol',protocolPolicy:'files.upload',operation:'fileUploadContent'},{uuid:ids.get,method:'GET',transport:'protocol',protocolPolicy:'files.download',operation:'fileObjectContent'},{uuid:ids.json,method:'GET',transport:'json',operation:'HOST_METADATA'},{uuid:ids.receipt,method:'POST',transport:'json',operation:'fileScanResult'}].map(e=>({uuid:e.uuid,module:'files',method:e.method,path:'/api/lark/'+e.uuid,transport:e.transport,...(e.protocolPolicy?{protocolPolicy:e.protocolPolicy}:{}),...(e.uuid===ids.receipt?{auth:'service',servicePolicy:'files.scan.result'}:{auth:'session',credentialKinds:[...credentialKinds]}),origin:{method:e.method,path:'/private-host-test/'+e.operation,operationId:e.operation}}))
 const names=['auth.browser.identity','auth.session.route','auth.session.identity','auth.native.route','auth.native.identity'],internal=active.internal!.filter(i=>names.includes(i.name))
 const pending=internal.map(i=>i.fragmentUuid),source=new Map(active.assets.filter(a=>a.uuid).map(a=>[a.uuid!,a]))
 function deps(value:unknown){if(!value||typeof value!=='object')return;for(const[k,v]of Object.entries(value)){if(k==='fragmentUuid'&&typeof v==='string')pending.push(v);else deps(v)}}
 while(pending.length){const id=pending.pop()!;if(definitions.has(id))continue;const entry=source.get(id);if(!entry)throw new Error('Missing fixture Auth dependency '+id);const value=JSON.parse(await readFile(resolve(root,entry.path),'utf8'));definitions.set(id,value);deps(value)}
 files={};const assets=[...definitions].map(([uuid,value])=>{const path=value.fragment?'apis/fragment/'+uuid+'.json':'apis/'+uuid+'.json';files[path]=JSON.stringify(value);return{path,kind:value.fragment?'fragment':'endpoint',uuid,module:value.module,sha256:assetDigest(files[path]!)}})
 manifest={schemaVersion:1,application:'lark',releaseId:'files-host-test',status:'published',http,internal,assets} as ApplicationRelease
 files['manifest.json']=JSON.stringify(manifest)
}
async function listen(server:Server){servers.push(server);await new Promise<void>(done=>server.listen(0,'127.0.0.1',done));return'http://127.0.0.1:'+(server.address() as {port:number}).port}
beforeAll(async()=>{
 db=await createLarkMysqlTestDatabase()
 const s3=createServer(async(req,res)=>{
  const url=new URL(req.url!,'http://test.invalid'),key=decodeURIComponent(url.pathname);calls.push(req.method+' '+key)
  if(!req.headers.authorization?.startsWith('AWS4-HMAC-SHA256 ')){res.writeHead(403).end();return}
  if(req.method==='PUT'){
   if(req.headers['if-none-match']!=='*'||objects.has(key)){res.writeHead(412).end();return}
   const chunks:Buffer[]=[];for await(const part of req)chunks.push(Buffer.from(part));const bytes=Buffer.concat(chunks),version=randomUUID()
   if(createHash('sha256').update(bytes).digest('base64')!==req.headers['x-amz-checksum-sha256']){res.writeHead(400).end();return}
   objects.set(key,{bytes,version});res.writeHead(200,{'x-amz-version-id':version});res.end();return
  }
  const value=objects.get(key)
  if(!value||url.searchParams.get('versionId')!==value.version){res.writeHead(404).end();return}
  const range=singleByteRange(req.headers.range,value.bytes.length),bytes=value.bytes.subarray(range.start,range.end+1)
  res.writeHead(range.status,{'content-length':bytes.length,'x-amz-version-id':value.version,...(range.contentRange?{'content-range':range.contentRange}:{})});res.end(bytes)
 })
 const endpoint=await listen(s3),registry=JSON.parse(process.env.LARK_SERVICE_REGISTRY_JSON!);registry.services[0].bindings.push('files.scan.result')
 const configured={LARK_AUTH_CSRF_KEY_B64:csrfKey.toString('base64'),LARK_AUTH_LOOKUP_KEY_B64:lookup.toString('base64'),LARK_FILES_ACCESS_KEY_B64:randomBytes(32).toString('base64'),LARK_FILES_S3_CONFIG:JSON.stringify({endpoint,region:'test-region',bucket:'private-files',accessKeyId:'test-access',secretAccessKey:'test-secret'}),LARK_SERVICE_REGISTRY_JSON:JSON.stringify(registry),LARK_AUTH_NATIVE_AUTHORIZE_URL:'https://auth.test/authorize',LARK_AUTH_NATIVE_CLIENTS:JSON.stringify([{client_id:'host.ios',platform:'ios',redirect_uris:['https://native.test/callback']}])}
 for(const[k,v]of Object.entries(configured)){env[k]=process.env[k];process.env[k]=v}env.LARK_PUBLIC_ORIGINS=process.env.LARK_PUBLIC_ORIGINS
 await makeRelease();application=createLarkApplication({readAsset:async path=>files[path]!,runtime:{resolveCapabilities:capabilities}});await application.snapshot()
 const h3=createApp(),router=createRouter();router.use('/api/lark/:apiJsonUuid',application.handler);h3.use(router);base=await listen(createServer(toNodeListener(h3)));process.env.LARK_PUBLIC_ORIGINS=base
 serviceServer=await startServiceListener({...db.service.certs.server,ca:db.service.certs.ca,host:'127.0.0.1',port:0},['/api/lark/'+ids.receipt],application.handler);serviceBase='https://127.0.0.1:'+(serviceServer.address() as {port:number}).port
},120000)
afterAll(async()=>{if(serviceServer)await closeServiceListener(serviceServer);for(const server of servers.reverse()){server.closeAllConnections();await new Promise<void>(done=>server.close(()=>done()))}await db?.close();for(const[k,v]of Object.entries(env))if(v===undefined)delete process.env[k];else process.env[k]=v})
afterEach(async()=>{if(db)recordLarkEvidence('database',{scope:'Files host transport fixture, not public API acceptance',objects:await db.admin`SELECT public_id,tenant_id,size_bytes,sha256,(version_key IS NOT NULL) AS has_version,scan_state,object_state,row_version FROM feishu_admin.stored_object ORDER BY id`,uploads:await db.admin`SELECT public_id,tenant_id,state,expected_bytes,row_version FROM feishu_admin.file_upload ORDER BY id`})})
async function fixture(bytes=Buffer.from('Files\0真实字节😀')){
 const browserSecret=randomBytes(32).toString('base64url'),secret=randomBytes(32).toString('base64url'),access='nat_'+randomBytes(32).toString('base64url')
 const [tenant]=await db.admin`INSERT INTO feishu_admin.tenant(code,name) VALUES(${randomUUID()},'Host test') RETURNING id`
 const [member]=await db.admin`INSERT INTO feishu_admin.member(tenant_id,public_id,display_name,account_status) VALUES(${tenant!.id},${randomUUID()},'Host member','active') RETURNING id`
 const [account]=await db.admin`INSERT INTO feishu_admin.tenant_account(tenant_id,member_id,status) VALUES(${tenant!.id},${member!.id},'active') RETURNING id`
 await db.admin`INSERT INTO feishu_admin.tenant_account_credential(tenant_id,tenant_account_id,kind,credential_key,status,verifier,enabled_at) VALUES(${tenant!.id},${account!.id},'password',${randomUUID()},'enabled','fixture-proven-password',now())`
 const [browser]=await db.admin`INSERT INTO feishu_admin.browser_session(display_name,binding_hash,expires_at) VALUES('Host browser',${createHash('sha256').update(browserSecret).digest('hex')},now()+interval '1 day') RETURNING id`
 const [session]=await db.admin`INSERT INTO feishu_admin.login_session(tenant_id,member_id,tenant_account_id,browser_session_id,token_hash,auth_method,expires_at,token_family_id,auth_version,auth_level,auth_time,absolute_expires_at,idle_expires_at) VALUES(${tenant!.id},${member!.id},${account!.id},${browser!.id},${createHash('sha256').update(secret).digest('hex')},'password',now()+interval '1 hour',${randomUUID()},1,'single',now(),now()+interval '1 day',now()+interval '1 hour') RETURNING id,public_id`
 const [device]=await db.admin`INSERT INTO feishu_admin.managed_device(tenant_id,member_id,device_key,platform) VALUES(${tenant!.id},${member!.id},${randomUUID()},'ios') RETURNING id`
 const [native]=await db.admin`INSERT INTO feishu_admin.login_session(tenant_id,member_id,tenant_account_id,device_id,client_kind,native_client_id,token_hash,auth_method,expires_at,token_family_id,auth_version,auth_level,auth_time,absolute_expires_at,idle_expires_at) VALUES(${tenant!.id},${member!.id},${account!.id},${device!.id},'ios','host.ios',${randomUUID()},'password',now()+interval '1 hour',${randomUUID()},1,'single',now(),now()+interval '1 day',now()+interval '1 hour') RETURNING id`
 await db.admin`INSERT INTO feishu_admin.native_access_token(tenant_id,session_id,token_hash,auth_version,audience,expires_at) VALUES(${tenant!.id},${native!.id},${createHmac('sha256',lookup).update('lark.auth.native.access.v1:'+access).digest('base64url')},1,'mokelay.workspace',now()+interval '5 minutes')`
 const [resource]=await db.admin`INSERT INTO feishu_admin.managed_resource(tenant_id,kind,external_key,title,owner_member_id,status) VALUES(${tenant!.id},'file',${randomUUID()},'Host bytes',${member!.id},'active') RETURNING id,public_id`
 const objectId=randomUUID(),key='lark/'+tenant!.id+'/objects/'+randomUUID(),hash=createHash('sha256').update(bytes).digest('hex')
 const [object]=await db.admin`INSERT INTO feishu_admin.stored_object(tenant_id,resource_id,public_id,provider,bucket,object_key,content_type,original_name,size_bytes) VALUES(${tenant!.id},${resource!.id},${objectId},'s3','private-files',${key},'text/html','不可信.html',0) RETURNING id`
 const [upload]=await db.admin`INSERT INTO feishu_admin.file_upload(tenant_id,stored_object_id,uploader_tenant_id,uploader_member_id,purpose,expected_sha256,expected_bytes,idempotency_key,request_hash,expires_at) VALUES(${tenant!.id},${object!.id},${tenant!.id},${member!.id},'docs',${hash},${String(bytes.length)},${randomUUID()},${hash},now()+interval '1 day') RETURNING public_id`
 const cookie='__Host-auth_browser='+browserSecret+'; __Host-auth_'+session!.public_id+'='+secret
 const headers={cookie,'x-account-context':String(session!.public_id),'x-csrf-token':createHmac('sha256',csrfKey).update('lark.auth.csrf.v1:'+browserSecret).digest('base64url'),origin:base}
 return{tenant:tenant!,member:member!,session:session!,native:native!,access,headers,bytes,key,hash,objectId,uploadId:String(upload!.public_id),resourceId:String(resource!.public_id),
  snapshot:async()=>({object:(await db.admin`SELECT public_id,tenant_id,size_bytes,sha256,version_key,object_key,row_version FROM feishu_admin.stored_object WHERE id=${object!.id}`)[0],upload:(await db.admin`SELECT public_id,tenant_id,state,row_version FROM feishu_admin.file_upload WHERE stored_object_id=${object!.id}`)[0]})}
}
// Blob owns a fresh immutable source. Node 22's fetch can detach a Buffer body
// while inspecting an early 401 for auth retry; that client bug must not replace
// the server's expected status/body assertion with a transport exception.
async function upload(f:Awaited<ReturnType<typeof fixture>>,headers:Record<string,string>=f.headers,bytes=f.bytes){return fetch(base+'/api/lark/'+ids.put+'?upload_id='+f.uploadId,{method:'PUT',headers:{...headers,'content-type':'application/octet-stream'},body:new Blob([new Uint8Array(bytes)])})}
const downloadUrl=(f:Awaited<ReturnType<typeof fixture>>)=>base+'/api/lark/'+ids.get+'?object_id='+f.objectId+'&resource_kind=doc&resource_id='+f.resourceId
it('FILES-HOST-001: real Cookie authentication, untouched binary PUT and exact MySQL metadata commit',async()=>{
 const f=await fixture(),response=await upload(f);const payload=await response.json();expect(response.status,JSON.stringify(payload)).toBe(200);expect(payload).toMatchObject({ok:true,data:{stored:true}})
 const state=await f.snapshot(),stored=objects.get('/private-files/'+f.key)!
 expect(stored.bytes).toEqual(f.bytes);expect(state.object).toMatchObject({public_id:f.objectId,tenant_id:f.tenant.id,size_bytes:String(f.bytes.length),sha256:f.hash,version_key:stored.version,object_key:f.key});expect(state.upload).toMatchObject({state:'uploaded',tenant_id:f.tenant.id})
 const before=await f.snapshot(),json=await fetch(base+'/api/lark/'+ids.json+'?object_id='+f.objectId,{headers:f.headers});expect(await json.json()).toMatchObject({ok:true,data:{actor:f.member.id,bytes:String(f.bytes.length),credential:'cookie'}});expect(await f.snapshot()).toEqual(before)
})
it('FILES-HOST-002: whole/Range/empty downloads keep private coordinates off the wire and retain 416',async()=>{
 for(const bytes of [Buffer.from('下载精确字节😀'),Buffer.alloc(0)]){
  const f=await fixture(bytes);const put=await upload(f);expect(put.status,JSON.stringify(await put.json())).toBe(200);const before=await f.snapshot()
  for(const range of [undefined,...(bytes.length?['bytes=0-3','bytes=-4']:[])]){
   const response=await fetch(downloadUrl(f),{headers:{...f.headers,...(range?{range}:{})}}),actual=Buffer.from(await response.arrayBuffer())
   expect(response.status).toBe(range?206:200);expect(actual).toEqual(range==='bytes=0-3'?bytes.subarray(0,4):range==='bytes=-4'?bytes.subarray(-4):bytes)
   expect(response.headers.get('content-disposition')).toMatch(/^attachment;/);expect(response.headers.get('x-content-type-options')).toBe('nosniff');expect(JSON.stringify([...response.headers])).not.toContain(f.key)
  }
  const bad=await fetch(downloadUrl(f),{headers:{...f.headers,range:'bytes=999999-'}});expect(bad.status).toBe(416);expect(bad.headers.get('content-range')).toBe('bytes */'+bytes.length);expect((await bad.json()).error.code).toBe('RANGE_NOT_SATISFIABLE');expect(await f.snapshot()).toEqual(before)
 }
})
it('FILES-HOST-003: CSRF, forged context, cross-tenant and revoked Cookie never mutate files or reach S3',async()=>{
 const f=await fixture(),peer=await fixture(),before=await f.snapshot(),count=calls.length
 for(const headers of [{...f.headers,'x-csrf-token':'x'.repeat(43)},{...f.headers,origin:'https://evil.invalid'},{...f.headers,'x-account-context':String(peer.session.public_id)},peer.headers]){const response=await upload(f,headers);expect(response.status).toBeGreaterThanOrEqual(400);expect((await response.json()).ok).toBe(false)}
 await db.admin`UPDATE feishu_admin.login_session SET revoked_at=now() WHERE id=${f.session.id}`
 const revoked=await upload(f);expect(revoked.status).toBe(401);expect((await revoked.json()).ok).toBe(false);expect(calls).toHaveLength(count);expect(await f.snapshot()).toEqual(before)
})
it('FILES-HOST-004: real Bearer identity supports PUT/GET, rejects mixed browser identity and immediate token revocation',async()=>{
 const f=await fixture(),headers={authorization:'Bearer '+f.access};const put=await upload(f,headers);const reply=await put.json();expect(reply,JSON.stringify(reply)).toMatchObject({ok:true})
 const before=await f.snapshot(),json=await fetch(base+'/api/lark/'+ids.json+'?object_id='+f.objectId,{headers});expect(await json.json()).toMatchObject({ok:true,data:{actor:f.member.id,credential:'bearer'}})
 const streamed=await fetch(downloadUrl(f),{headers});expect(streamed.status).toBe(200);expect(Buffer.from(await streamed.arrayBuffer())).toEqual(f.bytes)
 for(const mixed of [{...headers,cookie:f.headers.cookie},{...headers,'x-account-context':String(f.session.public_id)}])expect((await fetch(downloadUrl(f),{headers:mixed})).status).toBe(401)
 await db.admin`UPDATE feishu_admin.native_access_token SET revoked_at=now() WHERE session_id=${f.native.id}`
 expect((await fetch(downloadUrl(f),{headers})).status).toBe(401);expect(await f.snapshot()).toEqual(before)
})
it('FILES-HOST-005: mTLS scan binding uses the real listener, rejects public spoofing and leaves MySQL domain rows unchanged',async()=>{
 const f=await fixture(),before=await f.snapshot(),path='/api/lark/'+ids.receipt
 const verified=await db.service.send(serviceBase,path,{}, {signed:false});expect(verified.body).toMatchObject({ok:true,data:{binding:'files.scan.result',authenticated:'mtls'}})
 const spoof=await fetch(base+path,{method:'POST',headers:{'content-type':'application/json','x-verified-service':'files.scan.result'},body:'{}'});expect(await spoof.json()).toMatchObject({ok:false,error:{code:'INVALID_SERVICE_SIGNATURE'}})
 const mixed=await db.service.send(serviceBase,path,{}, {signed:false,headers:{authorization:'Bearer '+f.access}});expect(mixed.body).toMatchObject({ok:false,error:{code:'INVALID_SERVICE_SIGNATURE'}});expect(await f.snapshot()).toEqual(before)
})
it('FILES-HOST-006: missing authentication dependencies and withdrawals fail closed without binary JSON-200 fallback',async()=>{
 const broken={...manifest,releaseId:'files-host-missing',internal:manifest.internal!.filter(i=>i.name!=='auth.session.route')}
 const bad=createLarkApplication({readAsset:async path=>path==='manifest.json'?JSON.stringify(broken):files[path]!,runtime:{resolveCapabilities:capabilities}})
 await expect(bad.snapshot()).rejects.toMatchObject({data:{code:'APPLICATION_RELEASE_INVALID'}})
 const wrongCallback={...manifest,releaseId:'files-host-wrong-callback',http:manifest.http.map(e=>e.servicePolicy?{...e,origin:{...e.origin,operationId:'anotherCallback'}}:e)}
 await expect(createLarkApplication({readAsset:async path=>path==='manifest.json'?JSON.stringify(wrongCallback):files[path]!,runtime:{resolveCapabilities:capabilities}}).snapshot()).rejects.toMatchObject({data:{code:'APPLICATION_RELEASE_INVALID'}})
 const f=await fixture(),before=await f.snapshot();files['manifest.json']=JSON.stringify({...manifest,status:'withdrawn'})
 try{expect((await upload(f)).status).toBe(503);expect((await fetch(downloadUrl(f),{headers:f.headers})).status).toBe(503)}finally{files['manifest.json']=JSON.stringify(manifest)}
 expect(await f.snapshot()).toEqual(before)
})
it('FILES-HOST-007: authenticated malformed binary requests fail before provider or database mutations',async()=>{
 const f=await fixture(),before=await f.snapshot(),count=calls.length,url=base+'/api/lark/'+ids.put+'?upload_id='+f.uploadId
 for(const [address,headers,status] of [[url,{'content-type':'application/json'},415],[url,{'content-type':'application/octet-stream','content-encoding':'gzip'},415],[url+'&upload_id='+f.uploadId,{'content-type':'application/octet-stream'},400],[url+'&tenant_id='+f.tenant.id,{'content-type':'application/octet-stream'},400]] as [string,Record<string,string>,number][]){
  const response=await fetch(address,{method:'PUT',headers:{...f.headers,...headers},body:new Blob([new Uint8Array(f.bytes)])});expect(response.status).toBe(status);expect((await response.json()).error.code).toBe('VALIDATION')
 }
 expect(calls).toHaveLength(count);expect(await f.snapshot()).toEqual(before)
})
it('FILES-HOST-008: changed provider version fails with sanitized 503 and no domain changes',async()=>{
 const f=await fixture();expect((await upload(f)).status).toBe(200);const before=await f.snapshot(),stored=objects.get('/private-files/'+f.key)!
 stored.version=randomUUID()
 const response=await fetch(downloadUrl(f),{headers:f.headers}),body=await response.json();expect(response.status).toBe(503);expect(body).toMatchObject({ok:false,error:{code:'FILE_STORAGE_UNAVAILABLE'}});expect(JSON.stringify(body)).not.toContain(f.key);expect(await f.snapshot()).toEqual(before)
})

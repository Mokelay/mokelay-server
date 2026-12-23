import { execFile,type ChildProcess } from 'node:child_process'
import { createHash,createHmac,randomBytes,randomUUID } from 'node:crypto'
import { createServer,type Server } from 'node:http'
import { createServer as createPortListener } from 'node:net'
import { mkdtemp,readFile,writeFile,rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join,resolve } from 'node:path'
import { promisify } from 'node:util'
import { afterAll,beforeAll,expect,it } from 'vitest'
import { createLarkMysqlTestDatabase } from '../helpers/lark-mysql'
import { startLarkWeb,startLarkWorker,stopLarkProcess } from '../helpers/lark-process'
import { assertLarkApiData,recordLarkEvidence } from '../helpers/lark-evidence'
import { canonicalJson } from 'mokelay-server-core/utils/processors/canonical_json'
import { assertLarkFileBytes } from '../helpers/lark-file-evidence'
import { singleByteRange } from '../../server/utils/binary-transport'

// Runs only after the release/docs and .output are built together. No source
// override, candidate manifest, runtime capability overlay or in-process host.
const mediaDocs=resolve(process.env.LARK_SPEC_ROOT??'../../../mokelay-lark-workspace','design/messenger/tech-doc/api')
const docs=resolve(process.env.LARK_SPEC_ROOT??'../../../mokelay-lark-workspace','design/platform/api')
const ids={fileUploadCreate:'6c7a3490-674d-523a-b663-8c7018975f4d',fileUploadGet:'7ff8a983-d378-5a2d-b2fc-5bef787d71b4',fileUploadContent:'2a348009-3c1e-5526-b1ec-28e4133000b8',fileUploadComplete:'36b25453-0eb8-5438-8fc0-2e5b6457696c',fileUploadCancel:'6f1f3208-d94d-564a-83d4-d36ebc3f7e61',fileObjectGet:'01f4f406-30d2-5603-bd36-0b8847684583',fileObjectContent:'1889a3c5-83e8-52a6-abea-48022886a100',fileScanResult:'ea85e747-2318-53b5-a7f1-f4e710238bb8'}
type Operation=keyof typeof ids
const methods:Record<Operation,string>={fileUploadCreate:'POST',fileUploadGet:'GET',fileUploadContent:'PUT',fileUploadComplete:'POST',fileUploadCancel:'POST',fileObjectGet:'GET',fileObjectContent:'GET',fileScanResult:'POST'}
const bytes=Buffer.from('Packaged video original bytes\0真实视频😀\n'),hash=createHash('sha256').update(bytes).digest('hex'),csrf=randomBytes(32),token='controlled-packaged-scanner-token'
const objects=new Map<string,{bytes:Buffer,version:string}>(),reports=new Map<string,any>(),providerCalls:{method:string;key:string}[]=[],scannerCalls:{profile:string;job?:string}[]=[]
let rejectPersistedPut=false
const servers:Server[]=[],children:ChildProcess[]=[]
const mediaReports=new Map<string,any>(),mediaCalls:any[]=[]
let mediaEntered!:(r:any)=>void,releaseMedia!:()=>void
const mediaReady=new Promise<any>(done=>mediaEntered=done),mediaGate=new Promise<void>(done=>releaseMedia=done)
let db:Awaited<ReturnType<typeof createLarkMysqlTestDatabase>>,base:string,serviceBase:string,directory:string,env:NodeJS.ProcessEnv,spec:any,release:any,docHashes:{openapiSha256:string;callsSha256:string;releaseSha256:string;artifactSha256:string}
const digest=(value:Buffer|string)=>createHash('sha256').update(value).digest('hex')
const iso=(value:unknown)=>value instanceof Date?value.toISOString():new Date(String(value)).toISOString()
async function listen(server:Server){servers.push(server);await new Promise<void>((done,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',()=>{server.off('error',reject);done()})});return'http://127.0.0.1:'+(server.address() as {port:number}).port}
async function port(){const server=createPortListener();await new Promise<void>((done,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',done)});const value=(server.address() as {port:number}).port;await new Promise<void>(done=>server.close(()=>done()));return value}
beforeAll(async()=>{
 db=await createLarkMysqlTestDatabase();directory=await mkdtemp(join(tmpdir(),'lark-files-artifact-'))
 const endpoint=await listen(createServer(async(req,res)=>{try{
  const url=new URL(req.url!,'http://storage.test'),key=decodeURIComponent(url.pathname);providerCalls.push({method:req.method!,key})
  if(!req.headers.authorization?.startsWith('AWS4-HMAC-SHA256 ')){res.writeHead(403).end();return}
  // Controlled versioned S3 protocol, including physical candidate-version
  // enumeration/deletion. A missing version listing must never fake success.
  if(req.method==='GET'&&url.searchParams.has('versions')){
   const prefix=url.searchParams.get('prefix')??'',versions=[...objects].filter(([name])=>name.startsWith('/private-files/'+prefix)).map(([name,value])=>'<Version><Key>'+name.slice('/private-files/'.length)+'</Key><VersionId>'+value.version+'</VersionId><IsLatest>true</IsLatest><Size>'+value.bytes.length+'</Size></Version>').join('')
   res.writeHead(200,{'content-type':'application/xml'}).end('<ListVersionsResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>private-files</Name><Prefix>'+prefix+'</Prefix><IsTruncated>false</IsTruncated>'+versions+'</ListVersionsResult>');return
  }
  if(req.method==='POST'&&url.searchParams.has('delete')){
   const chunks:Buffer[]=[];for await(const c of req)chunks.push(Buffer.from(c));const xml=Buffer.concat(chunks).toString()
   for(const match of xml.matchAll(/<Object>[\s\S]*?<Key>([^<]+)<\/Key>[\s\S]*?<VersionId>([^<]+)<\/VersionId>[\s\S]*?<\/Object>/g)){const target='/private-files/'+match[1];if(objects.get(target)?.version===match[2])objects.delete(target)}
   res.writeHead(200,{'content-type':'application/xml'}).end('<DeleteResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"/>');return
  }
  if(req.method==='PUT'){
   if(req.headers['if-none-match']!=='*'||objects.has(key)){res.writeHead(412).end();return}
   const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(Buffer.from(chunk));const data=Buffer.concat(chunks)
   if(createHash('sha256').update(data).digest('base64')!==req.headers['x-amz-checksum-sha256']){res.writeHead(400).end();return}
   const version=randomUUID();objects.set(key,{bytes:data,version});if(rejectPersistedPut){rejectPersistedPut=false;res.writeHead(503,{'content-type':'application/xml'}).end('<Error><Code>ServiceUnavailable</Code></Error>');return}res.writeHead(200,{'x-amz-version-id':version,etag:'"controlled-artifact"'}).end();return
  }
  if(req.method==='DELETE'){if(!url.searchParams.has('versionId')||objects.get(key)?.version===url.searchParams.get('versionId'))objects.delete(key);res.writeHead(204).end();return}
  const object=objects.get(key);if(!object||(url.searchParams.has('versionId')&&url.searchParams.get('versionId')!==object.version)){res.writeHead(404).end();return}
  const range=singleByteRange(req.headers.range,object.bytes.length),data=object.bytes.subarray(range.start,range.end+1)
  res.writeHead(range.status,{'content-length':data.length,'x-amz-version-id':object.version,'content-type':'video/mp4',...(range.contentRange?{'content-range':range.contentRange}:{})});res.end(req.method==='HEAD'?undefined:data)
 }catch{res.writeHead(500).end()}}))
 const scanner=await listen(createServer(async(req,res)=>{try{
  if(req.headers.authorization!=='Bearer '+token){res.writeHead(403).end('{}');return}
  const chunks:Buffer[]=[];for await(const c of req)chunks.push(Buffer.from(c));const body=JSON.parse(Buffer.concat(chunks).toString()),profile=String(req.headers['x-mokelay-profile']);scannerCalls.push({profile,job:req.headers['x-mokelay-job'] as string|undefined})
  if(profile==='scan-report'){
   const report=reports.get(body.job_id+':'+body.lease_token);if(req.headers['x-mokelay-source']!=='mtls'||req.headers['x-mokelay-service-binding']!=='files.scan.result'||Object.keys(body).sort().join(',')!=='job_id,lease_token'||!report){res.writeHead(403).end('{}');return}res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(report));return
  }
  const object=objects.get('/private-files/'+body.object_key)
  if(!object||object.version!==body.version_key||req.headers['x-mokelay-storage-bucket']!=='private-files'){res.writeHead(404).end('{}');return}
  const data={object_key:body.object_key,version_key:object.version,sha256:digest(object.bytes),bytes:object.bytes.length,actual_mime:'video/mp4'}
  if(profile==='inspect'){
   if(req.headers['x-mokelay-source']!=='authenticated'||req.headers['x-mokelay-object-key']!==body.object_key){res.writeHead(403).end('{}');return}res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(data));return
  }
  if(profile!=='scan'||req.headers['x-mokelay-source']!=='worker'||body.sha256!==data.sha256||body.bytes!==data.bytes){res.writeHead(403).end('{}');return}
  const report={...data,job_id:String(req.headers['x-mokelay-job']),lease_token:String(req.headers['x-mokelay-lease']),object_id:body.object_id,scan_version:String(body.scan_version),result:'clean'};reports.set(report.job_id+':'+report.lease_token,report);res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(report))
 }catch{res.writeHead(500).end('{}')}}))
 const media=await listen(createServer(async(req,res)=>{try{
  const chunks:Buffer[]=[];for await(const c of req)chunks.push(Buffer.from(c));const body=JSON.parse(Buffer.concat(chunks).toString()),s=body.selection,profile=String(req.headers['x-mokelay-profile']);mediaCalls.push({profile})
  if(req.headers.authorization!=='Bearer '+token||req.headers['x-mokelay-request-sha256']!==digest(canonicalJson(body))||req.headers['x-mokelay-storage-bucket']!=='private-files'){res.writeHead(403).end('{}');return}
  if(profile==='media-report'){const report=mediaReports.get(s.claim.job_id+':'+s.claim.lease_token);if(req.headers['x-mokelay-service-binding']!=='messenger.media.result'||!report){res.writeHead(403).end('{}');return}res.writeHead(200).end(JSON.stringify(report));return}
  if(profile!=='media'||req.headers['x-mokelay-job']!==s.claim.job_id||req.headers['x-mokelay-lease']!==s.claim.lease_token){res.writeHead(403).end('{}');return}
  const original=objects.get('/private-files/'+s.source.object_key);if(!original||digest(original.bytes)!==s.source.sha256||original.version!==s.source.version_key){res.writeHead(409).end('{}');return}
  const variants=s.candidates.map((c:any,i:number)=>{const data=Buffer.from(i?'packaged-poster-bytes':'packaged-mp4-bytes'),version=randomUUID();objects.set('/private-files/'+c.object_key,{bytes:data,version});return{variant_id:c.variant_id,variant_kind:c.variant_kind,object_key:c.object_key,version_key:version,sha256:digest(data),mime_type:i?'image/jpeg':'video/mp4',size_bytes:data.length,width:640,height:360,duration_ms:i?0:1000}})
  const report={job_id:s.claim.job_id,lease_token:s.claim.lease_token,object_id:s.source.object_id,upload_id:s.source.upload_id,scan_version:s.source.scan_version,sha256:s.source.sha256,verdict:'ready',duration_ms:1000,variants};mediaReports.set(report.job_id+':'+report.lease_token,report);mediaEntered(report);await mediaGate;res.writeHead(200).end(JSON.stringify(report))
 }catch{res.writeHead(500).end('{}')}}))
 const manifest=await readFile('server/assets/lark/manifest.json'),specification=await readFile(join(docs,'openapi.json')),commands=await readFile(join(docs,'dsl-calls.sh'));release=JSON.parse(manifest.toString());spec=JSON.parse(specification.toString())
 docHashes={openapiSha256:digest(specification),callsSha256:digest(commands),releaseSha256:digest(manifest),artifactSha256:digest(await readFile('.output/server/index.mjs'))}
 const registry=JSON.parse(process.env.LARK_SERVICE_REGISTRY_JSON!);registry.services[0].bindings.push('files.scan.result','messenger.media.result')
 env={...process.env,LARK_AUTH_CSRF_KEY_B64:csrf.toString('base64'),LARK_FILES_ACCESS_KEY_B64:randomBytes(32).toString('base64'),LARK_FILES_S3_CONFIG:JSON.stringify({endpoint,region:'test-region',bucket:'private-files',accessKeyId:'controlled-artifact-access',secretAccessKey:'controlled-artifact-secret'}),LARK_FILES_SCANNER_CONFIG:JSON.stringify({url:scanner,token,storageProfile:'artifact-test',bucket:'private-files',allowLoopbackTest:true}),LARK_MESSENGER_MEDIA_CONFIG:JSON.stringify({url:media,token,storageProfile:'artifact-test',bucket:'private-files',allowLoopbackTest:true,timeoutMs:30000}),LARK_SERVICE_REGISTRY_JSON:JSON.stringify(registry),LARK_WORKER_DATABASE_URL:db.workerUrl}
 delete env.LARK_ASSET_DIR
 const servicePort=await port();serviceBase='https://127.0.0.1:'+servicePort;const web=await startLarkWeb(env,{servicePort});children.push(web.child);base=web.base
 await Promise.all([writeFile(join(directory,'client.crt'),db.service.certs.delivery.cert,{mode:0o600}),writeFile(join(directory,'client.key'),db.service.certs.delivery.key,{mode:0o600}),writeFile(join(directory,'ca.crt'),db.service.certs.ca,{mode:0o600}),writeFile(join(directory,'upload.bin'),bytes,{mode:0o600})])
 recordLarkEvidence('documentation',{runtime:'packaged Node Web; no LARK_ASSET_DIR; complete MySQL model',startupMs:web.startupMs,releaseId:release.releaseId,...docHashes})
},120000)
afterAll(async()=>{releaseMedia?.();for(const child of children.reverse())await stopLarkProcess(child);for(const server of servers.reverse()){server.closeAllConnections();await new Promise<void>(done=>server.close(()=>done()))}await db?.close();if(directory)await rm(directory,{recursive:true,force:true})})
async function person(){
 const browser=randomBytes(32).toString('base64url'),secret=randomBytes(32).toString('base64url')
 const[t]=await db.admin`INSERT INTO feishu_admin.tenant(code,name) VALUES(${randomUUID()},'Packaged Files') RETURNING id`,tenant=String(t!.id)
 const[m]=await db.admin`INSERT INTO feishu_admin.member(tenant_id,public_id,display_name,account_status) VALUES(${tenant},${randomUUID()},'Packaged actor','active') RETURNING id`,member=String(m!.id)
 const[a]=await db.admin`INSERT INTO feishu_admin.tenant_account(tenant_id,member_id,status) VALUES(${tenant},${member},'active') RETURNING id`
 await db.admin`INSERT INTO feishu_admin.tenant_account_credential(tenant_id,tenant_account_id,kind,credential_key,status,verifier,enabled_at) VALUES(${tenant},${a!.id},'password',${randomUUID()},'enabled','fixture-only-password',now())`
 const[b]=await db.admin`INSERT INTO feishu_admin.browser_session(binding_hash,display_name,expires_at) VALUES(${digest(browser)},'Packaged browser',now()+interval '1 hour') RETURNING id`
 const[s]=await db.admin`INSERT INTO feishu_admin.login_session(tenant_id,member_id,tenant_account_id,browser_session_id,token_hash,auth_method,expires_at,token_family_id,auth_version,auth_level,auth_time,absolute_expires_at,idle_expires_at) VALUES(${tenant},${member},${a!.id},${b!.id},${digest(secret)},'password',now()+interval '1 hour',${randomUUID()},1,'single',now(),now()+interval '1 day',now()+interval '1 hour') RETURNING public_id`
 const[scope]=await db.admin`INSERT INTO feishu_admin.scope_set(tenant_id,name,base_mode) VALUES(${tenant},'Artifact storage pool','all') RETURNING id`
 await db.admin`INSERT INTO feishu_admin.quota_rule(tenant_id,scope_id,quota_code,period,limit_value,priority,enforcement) VALUES(${tenant},${scope!.id},'storage.bytes','total',${bytes.length*3},100,'block')`
 return{tenant,member,env:{...env,LARK_BASE_URL:base,LARK_AUTH_MODE:'cookie',LARK_ORIGIN:base,LARK_BROWSER_COOKIE:'__Host-auth_browser='+browser,LARK_ACCOUNT_COOKIE:'__Host-auth_'+s!.public_id+'='+secret,LARK_X_ACCOUNT_CONTEXT:String(s!.public_id),LARK_CSRF_TOKEN:createHmac('sha256',csrf).update('lark.auth.csrf.v1:'+browser).digest('base64url')}}
}
type Person=Awaited<ReturnType<typeof person>>
async function command(p:Person,operation:Operation,extra:Record<string,string>={},body?:unknown){
 const path='/api/lark/'+ids[operation],method=methods[operation],entry=release.http.find((x:any)=>x.uuid===ids[operation]);expect(entry).toMatchObject({module:'files',path,method,origin:{operationId:operation}});expect(spec.paths[path]?.[method.toLowerCase()]?.operationId).toBe(operation)
 const output=await promisify(execFile)('sh',[join(docs,'dsl-calls.sh'),operation],{env:{...p.env,LARK_IDEMPOTENCY_KEY:randomUUID(),...extra,...(body===undefined?{}:{LARK_REQUEST_JSON:JSON.stringify(body)})},timeout:30000,maxBuffer:2*1024*1024}),reply=JSON.parse(output.stdout)
 if(operation!=='fileObjectContent')expect(reply,JSON.stringify(reply)).toMatchObject({ok:true})
 recordLarkEvidence('documentation',{operationId:operation,runtime:'packaged Node .output; generated curl; no source asset override',...docHashes})
 recordLarkEvidence('http',{source:'generated-curl',operationId:operation,request:{method,path,query:Object.fromEntries(Object.entries(extra).filter(([key])=>key.startsWith('LARK_QUERY_')).map(([key,value])=>[key.slice(11).toLowerCase(),value])),...(body===undefined?{}:{body}),...(operation==='fileUploadContent'?{bodyBytes:bytes.length,bodySha256:hash}:{})},response:{status:reply.http_status??200,body:reply}})
 return operation==='fileObjectContent'?reply:reply.data
}
async function state(uploadId:string){const[u]=await db.admin`SELECT * FROM feishu_admin.file_upload WHERE public_id=${uploadId}`;expect(u).toBeDefined();const[o]=await db.admin`SELECT * FROM feishu_admin.stored_object WHERE id=${u!.stored_object_id}`;const[r]=await db.admin`SELECT * FROM feishu_admin.managed_resource WHERE id=${o!.resource_id}`;return{upload:u!,object:o!,resource:r!,quota:await db.admin`SELECT stored_object_id,quantity,status,quota_code_snapshot,period_snapshot FROM feishu_admin.quota_reservation WHERE stored_object_id=${o!.id} ORDER BY id`}}
function publicObject(o:Record<string,any>){return{object_id:o.public_id,name:o.original_name,bytes:Number(o.size_bytes),scan_state:o.scan_state,object_state:o.object_state,version:Number(o.row_version)}}
function publicUpload(s:Awaited<ReturnType<typeof state>>){return{upload_id:s.upload.public_id,object:publicObject(s.object),state:s.upload.state,upload_url:'/api/lark/'+ids.fileUploadContent+'?upload_id='+s.upload.public_id,expires_at:iso(s.upload.expires_at)}}

async function mediaSnapshot(tenant:string){return{resources:await db.admin`SELECT * FROM feishu_admin.managed_resource WHERE tenant_id=${tenant} ORDER BY id`,objects:await db.admin`SELECT * FROM feishu_admin.stored_object WHERE tenant_id=${tenant} ORDER BY id`,uploads:await db.admin`SELECT * FROM feishu_admin.file_upload WHERE tenant_id=${tenant} ORDER BY id`,variants:await db.admin`SELECT * FROM feishu_admin.msg_media_variant WHERE owner_tenant_id=${tenant} ORDER BY id`,msg:await db.admin`SELECT * FROM feishu_admin.msg_upload WHERE owner_tenant_id=${tenant} ORDER BY id`,quota:await db.admin`SELECT * FROM feishu_admin.quota_reservation WHERE tenant_id=${tenant} ORDER BY id`,receipts:await db.admin`SELECT consumer,source_event_id,result_hash,resource_version FROM feishu_admin.platform_consumer_receipt WHERE consumer='messenger.media' ORDER BY id`,audit:await db.admin`SELECT * FROM feishu_admin.audit_event WHERE tenant_id=${tenant} AND action='messenger.media.completed'`,outbox:await db.admin`SELECT * FROM feishu_admin.outbox_event WHERE tenant_id=${tenant} AND event_type='messenger.media.completed'`}}
async function mediaCommand(body:any){const path='/api/lark/a592492e-8091-53c0-b01a-8b7becd693ae',specification=await readFile(join(mediaDocs,'openapi.json')),commands=await readFile(join(mediaDocs,'dsl-calls.sh')),spec=JSON.parse(specification.toString());expect(spec.paths[path].post).toMatchObject({operationId:'mediaResult',security:[{ServiceMTLS:[]}]})
 const output=await promisify(execFile)('sh',[join(mediaDocs,'dsl-calls.sh'),'mediaResult'],{env:{...env,LARK_SERVICE_BASE_URL:serviceBase,LARK_SERVICE_CERT_FILE:join(directory,'client.crt'),LARK_SERVICE_KEY_FILE:join(directory,'client.key'),LARK_SERVICE_CA_FILE:join(directory,'ca.crt'),LARK_REQUEST_JSON:JSON.stringify(body)},timeout:30000,maxBuffer:1024*1024}),reply=JSON.parse(output.stdout)
 recordLarkEvidence('documentation',{operationId:'mediaResult',runtime:'packaged Node .output; generated curl; no source asset override',openapiSha256:digest(specification),callsSha256:digest(commands),releaseSha256:docHashes.releaseSha256,artifactSha256:docHashes.artifactSha256})
 recordLarkEvidence('http',{source:'generated-curl',operationId:'mediaResult',request:{method:'POST',path,body},response:{status:200,body:reply}});expect(reply,JSON.stringify(reply)).toMatchObject({ok:true});return reply.data}
it('MEDIA-ARTIFACT-001: packaged Files video upload produces scan then media Job, Worker commits exact variants/quota/receipt and generated mTLS curl replays',async()=>{
 const p=await person(),settings={edit_info:'all',invite:'all',speak:'all',mention_all:'all',urgent:'all',pin:'all',announcement:'all',join_approval:false,history_visible:true,searchable:false,mode:'dialogue',version:1}
 const[c]=await db.admin`INSERT INTO feishu_admin.msg_conversation(public_id,owner_tenant_id,owner_member_id,kind,name,next_seq,member_limit,settings,active_member_count,member_set_version) VALUES(${randomUUID()},${p.tenant},${p.member},'group','Packaged video',1,5000,${JSON.stringify(settings)},1,1) RETURNING id,public_id`
 const[m]=await db.admin`INSERT INTO feishu_admin.msg_participant(public_id,conversation_id,identity_tenant_id,member_id,role,history_from_seq,joined_at,membership_version) VALUES(${randomUUID()},${c!.id},${p.tenant},${p.member},'owner',1,now(),1) RETURNING id`
 await db.admin`INSERT INTO feishu_admin.msg_membership_epoch(public_id,conversation_id,participant_id,membership_version,valid_from_version,history_from_seq,unread_from_seq,joined_at) VALUES(${randomUUID()},${c!.id},${m!.id},1,1,1,1,now())`
 const input={purpose:'messenger',target_id:c!.public_id,name:'packaged-video.mp4',bytes:bytes.length,mime_type:'video/mp4',sha256:hash},created=await command(p,'fileUploadCreate',{},input),uploadId=created.upload_id
 let source=await state(uploadId);expect(source.upload).toMatchObject({purpose:'messenger',target_public_id:c!.public_id,state:'issued'});expect((await db.admin`SELECT public_id,state,conversation_id FROM feishu_admin.msg_upload WHERE public_id=${uploadId}`)[0]).toMatchObject({public_id:uploadId,state:'uploading',conversation_id:c!.id})
 await command(p,'fileUploadContent',{LARK_QUERY_UPLOAD_ID:uploadId,LARK_UPLOAD_FILE:join(directory,'upload.bin')});source=await state(uploadId);const original=objects.get('/private-files/'+source.object.object_key)!;assertLarkFileBytes('fileUploadContent','packaged video source equals exact immutable MySQL/provider bytes',original.bytes,source.object as any,{bytes,versionKey:original.version})
 await command(p,'fileUploadComplete',{}, {upload_id:uploadId,sha256:hash});source=await state(uploadId);expect(source.upload.state).toBe('scanning');const[scan]=await db.admin`SELECT * FROM feishu_admin.platform_job WHERE tenant_id=${p.tenant} AND kind='files.scan'`;expect(scan).toMatchObject({state:'pending',payload:{object_id:source.object.public_id,scan_version:'2'}})
 const worker=await startLarkWorker(env);children.push(worker.child);const report=await Promise.race([mediaReady,new Promise<never>((_,reject)=>{const timer=setTimeout(()=>reject(Error('Packaged media provider not reached')),20000);timer.unref()})])
 expect(report).toMatchObject({object_id:source.object.public_id,upload_id:uploadId,scan_version:'2',sha256:hash});const pending=await mediaSnapshot(p.tenant);expect(pending.objects.slice(1).map(o=>[o.object_state,o.size_bytes,o.bytes_committed_at])).toEqual([['uploading','0',null],['uploading','0',null]]);expect(pending.quota).toHaveLength(1);expect(pending.variants).toHaveLength(0)
 const body={...report,scan_version:Number(report.scan_version)};releaseMedia()
 const until=Date.now()+10000;let job:any;do{[job]=await db.admin`SELECT * FROM feishu_admin.platform_job WHERE public_id=${report.job_id}`;if(job.state==='succeeded')break;await new Promise(done=>setTimeout(done,50))}while(Date.now()<until)
 expect(job).toMatchObject({kind:'messenger.media',state:'succeeded',payload:{object_id:source.object.public_id,upload_id:uploadId,scan_version:'2',sha256:hash},lease_token:null,lease_until:null});await stopLarkProcess(worker.child)
 const s=await mediaSnapshot(p.tenant);expect(s.variants).toHaveLength(2);expect(s.receipts).toHaveLength(1);expect(s.audit).toHaveLength(1);expect(s.outbox).toHaveLength(1);expect(s.objects[0]).toMatchObject({object_state:'ready',sha256:hash,size_bytes:String(bytes.length),version_key:original.version,object_key:source.object.object_key});expect(s.uploads[0]!.state).toBe('ready');expect(s.msg[0]).toMatchObject({state:'ready',duration_ms:'1000'});expect(s.receipts[0]).toMatchObject({resource_version:'2',result_hash:digest(canonicalJson(body))});expect(s.quota).toHaveLength(3)
 for(const v of s.variants){const o=s.objects.find(o=>o.id===v.stored_object_id)!,stored=objects.get('/private-files/'+o.object_key)!;expect(o).toMatchObject({public_id:v.public_id,object_state:'ready',scan_state:'clean',size_bytes:String(stored.bytes.length),sha256:digest(stored.bytes),version_key:stored.version});expect(s.quota.find(q=>q.stored_object_id===o.id)).toMatchObject({quantity:stored.bytes.length.toFixed(6),status:'committed'});assertLarkFileBytes('mediaResult','authoritative '+v.variant_kind+' child bytes match exact provider output',stored.bytes,o as any,{bytes:Buffer.from(v.variant_kind==='mp4'?'packaged-mp4-bytes':'packaged-poster-bytes'),versionKey:stored.version});expect(v.owner_tenant_id).toBe(p.tenant);expect(s.resources.find(r=>r.id===o.resource_id)).toMatchObject({parent_resource_id:source.resource.id,owner_member_id:p.member,tenant_id:p.tenant,size_bytes:String(stored.bytes.length),status:'active'});expect(v).toMatchObject({variant_kind:body.variants.find((r:any)=>r.variant_id===v.public_id).variant_kind,size_bytes:o.size_bytes,object_key:o.object_key})}
 const reply=await mediaCommand(body);assertLarkApiData('mediaResult','generated mTLS callback response equals actual authoritative Messenger upload',reply,{id:uploadId,state:'ready',expires_at:iso(s.msg[0]!.expires_at)})
 assertLarkApiData('mediaResult','two physical child variants, exact quota and one canonical receipt commit together',{variants:s.variants.length,quantities:s.quota.map(q=>q.quantity),receipt:s.receipts[0]!.result_hash,audit:s.audit.length,outbox:s.outbox.length},{variants:2,quantities:[bytes.length.toFixed(6),...body.variants.map((v:any)=>v.size_bytes.toFixed(6))],receipt:digest(canonicalJson(body)),audit:1,outbox:1})
 expect(objects.get('/private-files/'+source.object.object_key)?.bytes).toEqual(bytes);assertLarkApiData('fileUploadComplete','real Files completion produces clean scan and fenced media job from exact immutable source',{kind:job.kind,payload:job.payload,state:job.state},{kind:'messenger.media',payload:{object_id:source.object.public_id,upload_id:uploadId,scan_version:'2',sha256:hash},state:'succeeded'});const count=mediaCalls.length;expect(await mediaCommand(body)).toEqual(reply);expect(await mediaSnapshot(p.tenant)).toEqual(s);expect(mediaCalls).toHaveLength(count)
 recordLarkEvidence('worker',{runtime:'packaged Web + Worker',kind:'messenger.media',jobId:report.job_id,state:'succeeded',producer:'fileUploadComplete',startupMs:worker.startupMs,job,receipts:s.receipts,provider:'controlled HTTP provider, not codec/vendor sandbox'});recordLarkEvidence('database',{operationId:'mediaResult',producer:'fileUploadComplete',jobKind:'messenger.media',jobs:[job],...s})
},120000)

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
import { assertLarkFileBytes } from '../helpers/lark-file-evidence'
import { singleByteRange } from '../../server/utils/binary-transport'

// Runs only after the release/docs and .output are built together. No source
// override, candidate manifest, runtime capability overlay or in-process host.
const docs=resolve(process.env.LARK_SPEC_ROOT??'../../../mokelay-lark-workspace','design/platform/api')
const ids={fileUploadCreate:'6c7a3490-674d-523a-b663-8c7018975f4d',fileUploadGet:'7ff8a983-d378-5a2d-b2fc-5bef787d71b4',fileUploadContent:'2a348009-3c1e-5526-b1ec-28e4133000b8',fileUploadComplete:'36b25453-0eb8-5438-8fc0-2e5b6457696c',fileUploadCancel:'6f1f3208-d94d-564a-83d4-d36ebc3f7e61',fileObjectGet:'01f4f406-30d2-5603-bd36-0b8847684583',fileObjectContent:'1889a3c5-83e8-52a6-abea-48022886a100',fileScanResult:'ea85e747-2318-53b5-a7f1-f4e710238bb8'}
type Operation=keyof typeof ids
const methods:Record<Operation,string>={fileUploadCreate:'POST',fileUploadGet:'GET',fileUploadContent:'PUT',fileUploadComplete:'POST',fileUploadCancel:'POST',fileObjectGet:'GET',fileObjectContent:'GET',fileScanResult:'POST'}
const bytes=Buffer.from('Packaged Files\0真实字节😀\n'),hash=createHash('sha256').update(bytes).digest('hex'),csrf=randomBytes(32),token='controlled-packaged-scanner-token'
const objects=new Map<string,{bytes:Buffer,version:string}>(),reports=new Map<string,any>(),providerCalls:{method:string;key:string}[]=[],scannerCalls:{profile:string;job?:string}[]=[]
let rejectPersistedPut=false
const servers:Server[]=[],children:ChildProcess[]=[]
let db:Awaited<ReturnType<typeof createLarkMysqlTestDatabase>>,base:string,serviceBase:string,directory:string,env:NodeJS.ProcessEnv,spec:any,release:any,docHashes:{openapiSha256:string;callsSha256:string;releaseSha256:string;artifactSha256:string}
const digest=(value:Buffer|string)=>createHash('sha256').update(value).digest('hex')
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
  res.writeHead(range.status,{'content-length':data.length,'x-amz-version-id':object.version,'content-type':'text/plain',...(range.contentRange?{'content-range':range.contentRange}:{})});res.end(req.method==='HEAD'?undefined:data)
 }catch{res.writeHead(500).end()}}))
 const scanner=await listen(createServer(async(req,res)=>{try{
  if(req.headers.authorization!=='Bearer '+token){res.writeHead(403).end('{}');return}
  const chunks:Buffer[]=[];for await(const c of req)chunks.push(Buffer.from(c));const body=JSON.parse(Buffer.concat(chunks).toString()),profile=String(req.headers['x-mokelay-profile']);scannerCalls.push({profile,job:req.headers['x-mokelay-job'] as string|undefined})
  if(profile==='scan-report'){
   const report=reports.get(body.job_id+':'+body.lease_token);if(req.headers['x-mokelay-source']!=='mtls'||req.headers['x-mokelay-service-binding']!=='files.scan.result'||Object.keys(body).sort().join(',')!=='job_id,lease_token'||!report){res.writeHead(403).end('{}');return}res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(report));return
  }
  const object=objects.get('/private-files/'+body.object_key)
  if(!object||object.version!==body.version_key||req.headers['x-mokelay-storage-bucket']!=='private-files'){res.writeHead(404).end('{}');return}
  const data={object_key:body.object_key,version_key:object.version,sha256:digest(object.bytes),bytes:object.bytes.length,actual_mime:'text/plain'}
  if(profile==='inspect'){
   if(req.headers['x-mokelay-source']!=='authenticated'||req.headers['x-mokelay-object-key']!==body.object_key){res.writeHead(403).end('{}');return}res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(data));return
  }
  if(profile!=='scan'||req.headers['x-mokelay-source']!=='worker'||body.sha256!==data.sha256||body.bytes!==data.bytes){res.writeHead(403).end('{}');return}
  const report={...data,job_id:String(req.headers['x-mokelay-job']),lease_token:String(req.headers['x-mokelay-lease']),object_id:body.object_id,scan_version:String(body.scan_version),result:'clean'};reports.set(report.job_id+':'+report.lease_token,report);res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(report))
 }catch{res.writeHead(500).end('{}')}}))
 const manifest=await readFile('server/assets/lark/manifest.json'),specification=await readFile(join(docs,'openapi.json')),commands=await readFile(join(docs,'dsl-calls.sh'));release=JSON.parse(manifest.toString());spec=JSON.parse(specification.toString())
 docHashes={openapiSha256:digest(specification),callsSha256:digest(commands),releaseSha256:digest(manifest),artifactSha256:digest(await readFile('.output/server/index.mjs'))}
 const registry=JSON.parse(process.env.LARK_SERVICE_REGISTRY_JSON!);registry.services[0].bindings.push('files.scan.result','messenger.media.result')
 env={...process.env,LARK_AUTH_CSRF_KEY_B64:csrf.toString('base64'),LARK_FILES_ACCESS_KEY_B64:randomBytes(32).toString('base64'),LARK_FILES_S3_CONFIG:JSON.stringify({endpoint,region:'test-region',bucket:'private-files',accessKeyId:'controlled-artifact-access',secretAccessKey:'controlled-artifact-secret'}),LARK_FILES_SCANNER_CONFIG:JSON.stringify({url:scanner,token,storageProfile:'artifact-test',bucket:'private-files',allowLoopbackTest:true}),LARK_SERVICE_REGISTRY_JSON:JSON.stringify(registry),LARK_WORKER_DATABASE_URL:db.workerUrl}
 delete env.LARK_ASSET_DIR
 const servicePort=await port();serviceBase='https://127.0.0.1:'+servicePort;const web=await startLarkWeb(env,{servicePort});children.push(web.child);base=web.base
 await Promise.all([writeFile(join(directory,'client.crt'),db.service.certs.delivery.cert,{mode:0o600}),writeFile(join(directory,'client.key'),db.service.certs.delivery.key,{mode:0o600}),writeFile(join(directory,'ca.crt'),db.service.certs.ca,{mode:0o600}),writeFile(join(directory,'upload.bin'),bytes,{mode:0o600})])
 recordLarkEvidence('documentation',{runtime:'packaged Node Web; no LARK_ASSET_DIR; complete MySQL model',startupMs:web.startupMs,releaseId:release.releaseId,...docHashes})
},120000)
afterAll(async()=>{for(const child of children.reverse())await stopLarkProcess(child);for(const server of servers.reverse()){server.closeAllConnections();await new Promise<void>(done=>server.close(()=>done()))}await db?.close();if(directory)await rm(directory,{recursive:true,force:true})})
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
 recordLarkEvidence('http',{source:'generated-curl',operationId:operation,request:{method,path,...(body===undefined?{}:{body}),...(operation==='fileUploadContent'?{bodyBytes:bytes.length,bodySha256:hash}:{})},response:{status:reply.http_status??200,body:reply}})
 return operation==='fileObjectContent'?reply:reply.data
}
async function state(uploadId:string){const[u]=await db.admin`SELECT * FROM feishu_admin.file_upload WHERE public_id=${uploadId}`;expect(u).toBeDefined();const[o]=await db.admin`SELECT * FROM feishu_admin.stored_object WHERE id=${u!.stored_object_id}`;const[r]=await db.admin`SELECT * FROM feishu_admin.managed_resource WHERE id=${o!.resource_id}`;return{upload:u!,object:o!,resource:r!,quota:await db.admin`SELECT stored_object_id,quantity,status,quota_code_snapshot,period_snapshot FROM feishu_admin.quota_reservation WHERE stored_object_id=${o!.id} ORDER BY id`}}
function publicObject(o:Record<string,any>){return{object_id:o.public_id,name:o.original_name,bytes:Number(o.size_bytes),scan_state:o.scan_state,object_state:o.object_state,version:Number(o.row_version)}}
function publicUpload(s:Awaited<ReturnType<typeof state>>){return{upload_id:s.upload.public_id,object:publicObject(s.object),state:s.upload.state,upload_url:'/api/lark/'+ids.fileUploadContent+'?upload_id='+s.upload.public_id,expires_at:(s.upload.expires_at instanceof Date?s.upload.expires_at:new Date(String(s.upload.expires_at))).toISOString()}}

it('FILES-ARTIFACT-001: all eight generated Files curls execute on packaged Web, with real Worker scan, mTLS replay and exact MySQL/byte assertions',async()=>{
 const p=await person(),input={purpose:'task',name:'packaged-文件.txt',bytes:bytes.length,mime_type:'text/plain',sha256:hash},created=await command(p,'fileUploadCreate',{},input),uploadId=created.upload_id
 let s=await state(uploadId);assertLarkApiData('fileUploadCreate','issued response equals the newly persisted scoped upload and resource',created,publicUpload(s));assertLarkApiData('fileUploadCreate','create holds exact declared bytes but commits no physical bytes',{tenant:s.object.tenant_id,owner:s.resource.owner_member_id,physical:s.object.size_bytes,hash:s.object.sha256,time:s.object.bytes_committed_at,state:s.upload.state,quantity:s.quota.map(q=>[q.quantity,q.status])},{tenant:p.tenant,owner:p.member,physical:'0',hash:null,time:null,state:'issued',quantity:[[bytes.length.toFixed(6),'held']]})
 const beforeGet=s,get=await command(p,'fileUploadGet',{LARK_QUERY_UPLOAD_ID:uploadId});assertLarkApiData('fileUploadGet','generated query reproduces current upload with no data writes',get,publicUpload(s));assertLarkApiData('fileUploadGet','read preserves exact persisted upload/object/resource/allocation',await state(uploadId),beforeGet)
 const uploaded=await command(p,'fileUploadContent',{LARK_QUERY_UPLOAD_ID:uploadId,LARK_UPLOAD_FILE:join(directory,'upload.bin')});s=await state(uploadId);assertLarkApiData('fileUploadContent','raw PUT commits exact state/version/resource/quota',{reply:uploaded,uploadVersion:s.upload.row_version,resourceBytes:s.resource.size_bytes,quantity:s.quota.map(q=>[q.quantity,q.status])},{reply:publicUpload(s),uploadVersion:'2',resourceBytes:String(bytes.length),quantity:[[bytes.length.toFixed(6),'committed']]});expect(s.object.bytes_committed_at).not.toBeNull();const stored=objects.get('/private-files/'+s.object.object_key)!;expect(stored).toBeDefined();assertLarkFileBytes('fileUploadContent','generated binary upload agrees with provider bytes and MySQL immutable version',stored.bytes,s.object as any,{bytes,versionKey:stored.version})
 const completed=await command(p,'fileUploadComplete',{}, {upload_id:uploadId,sha256:hash});s=await state(uploadId);assertLarkApiData('fileUploadComplete','completion schedules durable scanning with verified bytes',{reply:completed,uploadState:s.upload.state,scanVersion:s.object.scan_version,scanState:s.object.scan_state,objectState:s.object.object_state,hasCompletedAt:s.upload.completed_at!==null},{reply:publicUpload(s),uploadState:'scanning',scanVersion:'2',scanState:'scanning',objectState:'processing',hasCompletedAt:true});const[job]=await db.admin`SELECT public_id,kind,payload,state FROM feishu_admin.platform_job WHERE tenant_id=${p.tenant} AND kind='files.scan' AND JSON_UNQUOTE(JSON_EXTRACT(payload,'$.object_id'))=${s.object.public_id}`;assertLarkApiData('fileUploadComplete','exact scan generation is durably enqueued before Worker starts',job,{public_id:job!.public_id,kind:'files.scan',payload:{object_id:s.object.public_id,scan_version:'2'},state:'pending'})
 const abandoned=await command(p,'fileUploadCreate',{}, {...input,name:'cancelled.txt'}),cancel=await command(p,'fileUploadCancel',{}, {upload_id:abandoned.upload_id}),cancelled=await state(abandoned.upload_id);assertLarkApiData('fileUploadCancel','cancelled upload response and held-only release are durable',{reply:cancel,state:cancelled.upload.state,objectState:cancelled.object.object_state,quota:cancelled.quota.map(q=>q.status)},{reply:publicUpload(cancelled),state:'cancelled',objectState:'deleting',quota:['released']});const beforeCancelReplay=await state(abandoned.upload_id);await command(p,'fileUploadCancel',{}, {upload_id:abandoned.upload_id});assertLarkApiData('fileUploadCancel','repeat cancellation has no extra data mutation',await state(abandoned.upload_id),beforeCancelReplay)
 const running=await startLarkWorker(env);children.push(running.child);const end=Date.now()+20000;let finished:any
 do{[finished]=await db.admin`SELECT public_id,kind,state,payload,lease_owner,lease_token,lease_until,finished_at,last_error_code FROM feishu_admin.platform_job WHERE public_id=${job!.public_id}`;if(finished.state==='succeeded'||finished.state==='dead')break;await new Promise(done=>setTimeout(done,100))}while(Date.now()<end)
 expect(finished,JSON.stringify(finished)).toMatchObject({state:'succeeded',last_error_code:null,lease_owner:null,lease_token:null,lease_until:null});s=await state(uploadId);const receipts=await db.admin`SELECT consumer,source_event_id,result_hash,resource_version FROM feishu_admin.platform_consumer_receipt WHERE consumer='files.scan' AND source_event_id LIKE ${String(job!.public_id)+':%'}`;expect(receipts).toHaveLength(1);expect(receipts[0]).toMatchObject({consumer:'files.scan',resource_version:'2'});assertLarkApiData('fileUploadComplete','actual packaged Worker commits ready/clean state and one generation receipt',{state:s.upload.state,objectState:s.object.object_state,scanState:s.object.scan_state,objectVersion:s.object.row_version,receiptCount:receipts.length},{state:'ready',objectState:'ready',scanState:'clean',objectVersion:'4',receiptCount:1});recordLarkEvidence('worker',{runtime:'packaged Web + Worker',kind:'files.scan',state:'succeeded',producer:'fileUploadComplete',startupMs:running.startupMs,job:finished,receipts})
 const cancelledGc=await poll(async()=>await objectJobs(String(cancelled.object.public_id),'files.gc'),rows=>rows.some(r=>r.state==='succeeded'&&r.payload.candidate_key===null),'cancel GC completion')
 const gc=cancelledGc.find(r=>r.state==='succeeded'&&r.payload.candidate_key===null)!;await jobEvidence(gc.public_id,'files.gc','fileUploadCancel')
 const purged=await state(abandoned.upload_id);assertLarkApiData('fileUploadCancel','packaged cancellation GC purges exact resource and releases no committed allocation',{upload:purged.upload.state,object:purged.object.object_state,resource:purged.resource.status,size:purged.object.size_bytes,quota:purged.quota.map(q=>q.status)},{upload:'cancelled',object:'purged',resource:'purged',size:'0',quota:['released']});await completedRechecks(String(purged.resource.public_id),'files.gc')
 await stopLarkProcess(running.child)
 const beforeRead=await state(uploadId),meta=await command(p,'fileObjectGet',{LARK_QUERY_OBJECT_ID:s.object.public_id});assertLarkApiData('fileObjectGet','unbound original uploader metadata equals the clean current object',meta,publicObject(s.object));assertLarkApiData('fileObjectGet','metadata does not change business storage',await state(uploadId),beforeRead)
 // Tasks API is a separate module delivery. Seed a valid owning-module binding
 // explicitly; Files still resolves its current Task permission and reference.
 const[task]=await db.admin`INSERT INTO feishu_admin.task_item(public_id,tenant_id,creator_tenant_id,creator_member_id,title,description_ast) VALUES(${randomUUID()},${p.tenant},${p.tenant},${p.member},'Packaged download fixture','{}') RETURNING id,public_id`
 const[attachment]=await db.admin`INSERT INTO feishu_admin.task_attachment(public_id,tenant_id,task_id,stored_object_id,display_name) VALUES(${randomUUID()},${p.tenant},${task!.id},${s.object.id},'packaged-文件.txt') RETURNING id,public_id`
 await db.admin`INSERT INTO feishu_admin.file_reference(tenant_id,stored_object_id,resource_kind,resource_public_id,binding_public_id) VALUES(${p.tenant},${s.object.id},'task',${task!.public_id},${attachment!.public_id})`
 for(const range of [undefined,'bytes=0-3']){
  const output=join(directory,'download-'+randomUUID()+'.bin'),headers=join(directory,'headers-'+randomUUID()+'.txt'),download=await command(p,'fileObjectContent',{LARK_QUERY_OBJECT_ID:s.object.public_id,LARK_QUERY_RESOURCE_KIND:'task',LARK_QUERY_RESOURCE_ID:String(task!.public_id),LARK_DOWNLOAD_FILE:output,LARK_RESPONSE_HEADERS:headers,...(range?{LARK_RANGE:range}:{})});expect(download.http_status).toBe(range?206:200);const data=await readFile(output),rawHeaders=await readFile(headers,'utf8');expect(rawHeaders).toMatch(/content-disposition: inline; filename="packaged-__\.txt"; filename\*=UTF-8''packaged-%E6%96%87%E4%BB%B6\.txt/i);expect(rawHeaders).toMatch(/content-security-policy: default-src 'none'; frame-ancestors 'none'/i);expect(rawHeaders).toMatch(/x-content-type-options: nosniff/i);expect(rawHeaders).not.toContain(s.object.object_key);assertLarkFileBytes('fileObjectContent',range?'generated Range download equals exact persisted object slice':'generated full download equals exact persisted object',data,s.object as any,{bytes,versionKey:stored.version},range?{start:0,end:3}:undefined);assertLarkApiData('fileObjectContent','download leaves MySQL business rows untouched',await state(uploadId),beforeRead)
 }
 const report=[...reports.values()].find(r=>r.job_id===job!.public_id);expect(report).toBeDefined();const callback={job_id:report.job_id,lease_token:report.lease_token,object_id:report.object_id,sha256:report.sha256,scan_version:Number(report.scan_version),result:report.result},scanCount=scannerCalls.length
 const replay=await command(p,'fileScanResult',{LARK_SERVICE_BASE_URL:serviceBase,LARK_SERVICE_CERT_FILE:join(directory,'client.crt'),LARK_SERVICE_KEY_FILE:join(directory,'client.key'),LARK_SERVICE_CA_FILE:join(directory,'ca.crt')},callback);assertLarkApiData('fileScanResult','private mTLS generated callback replays the committed Worker receipt',replay,publicObject(s.object));assertLarkApiData('fileScanResult','same receipt preserves all canonical state and performs no provider request',{state:await state(uploadId),receiptCount:(await db.admin`SELECT id FROM feishu_admin.platform_consumer_receipt WHERE consumer='files.scan' AND source_event_id=${report.job_id+':'+report.lease_token}`).length,scannerCalls:scannerCalls.length},{state:beforeRead,receiptCount:1,scannerCalls:scanCount})
 expect(scannerCalls.filter(c=>c.profile==='inspect')).toHaveLength(1);expect(scannerCalls.filter(c=>c.profile==='scan')).toHaveLength(1);expect(providerCalls.some(c=>c.method==='PUT')).toBe(true);expect(providerCalls.some(c=>c.method==='GET')).toBe(true)
},120000)


async function poll<T>(read:()=>Promise<T>,ready:(value:T)=>boolean,label:string,timeout=20000):Promise<T>{const until=Date.now()+timeout;let value=await read();while(!ready(value)&&Date.now()<until){await new Promise(done=>setTimeout(done,100));value=await read()}expect(ready(value),label+': '+JSON.stringify(value)).toBe(true);return value}
async function objectJobs(objectId:string,kind='files.gc'){return await db.admin`SELECT * FROM feishu_admin.platform_job WHERE kind=${kind} AND JSON_UNQUOTE(JSON_EXTRACT(payload,'$.object_id'))=${objectId} ORDER BY id`}
async function jobEvidence(jobId:string,kind:string,producer:string){
 const[job]=await db.admin`SELECT public_id,tenant_id,kind,payload,state,attempts,max_attempts,lease_owner,lease_token,lease_until,finished_at,last_error_code,source_event_id,dedupe_key FROM feishu_admin.platform_job WHERE public_id=${jobId}`
 expect(job).toMatchObject({kind,state:'succeeded',lease_owner:null,lease_token:null,lease_until:null,last_error_code:null});expect(job!.finished_at).not.toBeNull()
 const receipts=await db.admin`SELECT consumer,source_event_id,result_hash,resource_version FROM feishu_admin.platform_consumer_receipt WHERE consumer=${kind} AND source_event_id LIKE ${jobId+':%'}`;expect(receipts).toHaveLength(1);expect(receipts[0]!.result_hash).toMatch(/^[a-f0-9]{64}$/)
 recordLarkEvidence('worker',{runtime:'packaged Web + Worker',kind,state:'succeeded',producer,job,receipts,...docHashes});recordLarkEvidence('database',{producer,jobKind:kind,jobs:[job],receipts});return{job,receipts}
}
async function completedRechecks(resourceId:string,producer:string){
 const rows=await poll(async()=>await db.admin`SELECT * FROM feishu_admin.platform_job WHERE kind='files.retention_recheck' AND JSON_UNQUOTE(JSON_EXTRACT(payload,'$.resource_id'))=${resourceId} ORDER BY id`,rows=>rows.length===2&&rows.every(r=>r.state==='succeeded'),'packaged recheck object and child pages')
 expect(rows.map(r=>r.payload.phase??'objects')).toEqual(['objects','children']);expect(rows[0]!.payload.run_id).toBe(rows[1]!.payload.run_id)
 for(const row of rows)await jobEvidence(String(row.public_id),'files.retention_recheck',producer)
}

it('FILES-ARTIFACT-002: generated upload creation expires through its durable GC and packaged subtree recheck without physical bytes',async()=>{
 const p=await person(),created=await command(p,'fileUploadCreate',{}, {purpose:'task',name:'never-uploaded.txt',bytes:bytes.length,mime_type:'text/plain',sha256:hash}),before=await state(created.upload_id)
 assertLarkApiData('fileUploadCreate','expiry fixture starts as an actual issued upload with exact held bytes',created,publicUpload(before))
 const[original]=await objectJobs(String(before.object.public_id));expect(original).toMatchObject({tenant_id:p.tenant,kind:'files.gc',state:'pending',payload:{object_id:before.object.public_id,scan_version:'1',candidate_key:null}})
 // Only the fixture clock boundary is advanced; the business command/queue is
 // produced by the actual API and cleanup runs entirely from packaged DSL.
 await db.admin`UPDATE feishu_admin.file_upload SET expires_at=now()-interval '1 second' WHERE id=${before.upload.id}`;await db.admin`UPDATE feishu_admin.stored_object SET expires_at=now()-interval '1 second' WHERE id=${before.object.id}`;await db.admin`UPDATE feishu_admin.platform_job SET available_at=now()-interval '1 second' WHERE public_id=${original!.public_id}`
 recordLarkEvidence('database',{fixtureClock:'advance original upload/object expiry and durable GC availability beyond 24-hour boundary',producer:'fileUploadCreate',jobKind:'files.gc',jobs:[original]})
 const running=await startLarkWorker(env);children.push(running.child)
 await poll(async()=>await state(created.upload_id),s=>s.object.object_state==='purged','issued upload expiry GC');const after=await state(created.upload_id)
 assertLarkApiData('fileUploadCreate','expired upload releases held bytes and purges resource without inventing storage',{state:after.upload.state,object:after.object.object_state,resource:after.resource.status,size:after.object.size_bytes,committed:after.object.bytes_committed_at,quota:after.quota.map(q=>[q.quantity,q.status])},{state:'cancelled',object:'purged',resource:'purged',size:'0',committed:null,quota:[[bytes.length.toFixed(6),'released']]})
 await jobEvidence(String(original!.public_id),'files.gc','fileUploadCreate');await completedRechecks(String(after.resource.public_id),'files.gc');await stopLarkProcess(running.child)
},120000)

it('FILES-ARTIFACT-003: actual private rejected scan callback produces packaged physical GC, one receipt and exact total quota release',async()=>{
 const p=await person(),created=await command(p,'fileUploadCreate',{}, {purpose:'task',name:'rejected.txt',bytes:bytes.length,mime_type:'text/plain',sha256:hash})
 await command(p,'fileUploadContent',{LARK_QUERY_UPLOAD_ID:created.upload_id,LARK_UPLOAD_FILE:join(directory,'upload.bin')});await command(p,'fileUploadComplete',{}, {upload_id:created.upload_id,sha256:hash})
 const before=await state(created.upload_id),[scan]=await objectJobs(String(before.object.public_id),'files.scan'),lease=randomUUID(),leaseOwner='packaged-callback-fixture'
 // Simulate the remote scanner's current claim. The callback verifies the
 // persisted lease and independently fetches this controlled provider report.
 await db.admin`UPDATE feishu_admin.platform_job SET state='running',attempts=1,lease_owner=${leaseOwner},lease_token=${lease},lease_until=now()+interval '1 minute' WHERE public_id=${scan!.public_id}`
 const physical=objects.get('/private-files/'+before.object.object_key)!;expect(physical.bytes).toEqual(bytes)
 const report={job_id:String(scan!.public_id),lease_token:lease,object_id:before.object.public_id,object_key:before.object.object_key,version_key:physical.version,sha256:hash,bytes:bytes.length,actual_mime:'text/plain',scan_version:'2',result:'rejected'};reports.set(report.job_id+':'+lease,report)
 const result=await command(p,'fileScanResult',{LARK_SERVICE_BASE_URL:serviceBase,LARK_SERVICE_CERT_FILE:join(directory,'client.crt'),LARK_SERVICE_KEY_FILE:join(directory,'client.key'),LARK_SERVICE_CA_FILE:join(directory,'ca.crt')},{job_id:report.job_id,lease_token:lease,object_id:report.object_id,sha256:hash,scan_version:2,result:'rejected'}),rejected=await state(created.upload_id)
 assertLarkApiData('fileScanResult','private callback commits the provider rejection and keeps physical bytes accounted until GC',{reply:result,upload:rejected.upload.state,state:rejected.object.object_state,scan:rejected.object.scan_state,quota:rejected.quota.map(q=>q.status)},{reply:publicObject(rejected.object),upload:'rejected',state:'rejected',scan:'rejected',quota:['committed']})
 const jobs=await objectJobs(String(before.object.public_id)),scanGcKey='scan:'+before.object.public_id+':2',scanJobs=jobs.filter(j=>j.source_event_id===scanGcKey&&j.dedupe_key===scanGcKey);expect(scanJobs).toHaveLength(1);const gc=scanJobs[0]!;expect(gc).toMatchObject({tenant_id:p.tenant,state:'pending',payload:{object_id:before.object.public_id,scan_version:'2',candidate_key:null}})
 const running=await startLarkWorker(env);children.push(running.child);await poll(async()=>await state(created.upload_id),s=>s.object.object_state==='purged','rejected object physical GC')
 const after=await state(created.upload_id);assertLarkApiData('fileScanResult','reject GC releases current storage allocation only after physical deletion',{object:after.object.object_state,resource:after.resource.status,quota:after.quota.map(q=>q.status),physicalExists:objects.has('/private-files/'+before.object.object_key),size:after.object.size_bytes,committedAt:after.object.bytes_committed_at},{object:'purged',resource:'purged',quota:['released'],physicalExists:false,size:String(bytes.length),committedAt:before.object.bytes_committed_at})
 await jobEvidence(String(gc.public_id),'files.gc','fileScanResult');await completedRechecks(String(after.resource.public_id),'files.gc');await stopLarkProcess(running.child)
 const receipts=await db.admin`SELECT consumer,source_event_id,resource_version FROM feishu_admin.platform_consumer_receipt WHERE consumer='files.scan' AND source_event_id=${report.job_id+':'+lease}`;expect(receipts).toEqual([{consumer:'files.scan',source_event_id:report.job_id+':'+lease,resource_version:'2'}])
 recordLarkEvidence('database',{producer:'fileScanResult',jobKind:'files.gc',jobs:[gc],scanReceipts:receipts,physicalRemoved:true})
},120000)

it('FILES-ARTIFACT-004: failed physical PUT candidate is collected and a later packaged scheduled sweep deletes late bytes without repeating business writes',async()=>{
 const p=await person(),created=await command(p,'fileUploadCreate',{}, {purpose:'task',name:'uncertain-put.txt',bytes:bytes.length,mime_type:'text/plain',sha256:hash});rejectPersistedPut=true
 let failure:any;try{await command(p,'fileUploadContent',{LARK_QUERY_UPLOAD_ID:created.upload_id,LARK_UPLOAD_FILE:join(directory,'upload.bin')})}catch(error){failure=error}expect(failure).toBeDefined();expect(rejectPersistedPut).toBe(false)
 const before=await state(created.upload_id),candidate=(await objectJobs(String(before.object.public_id))).find(j=>j.payload.candidate_key!==null)!
 expect(before.upload.state).toBe('issued');expect(before.object.size_bytes).toBe('0');expect(before.object.bytes_committed_at).toBeNull();expect(before.quota.map(q=>q.status)).toEqual(['held']);expect(candidate).toMatchObject({state:'pending',tenant_id:p.tenant,payload:{object_id:before.object.public_id,scan_version:'1',upload_id:before.upload.public_id,object_version:'1',upload_version:'1'}})
 const key='/private-files/lark/'+p.tenant+'/objects/'+candidate.payload.candidate_key;expect(objects.get(key)?.bytes).toEqual(bytes)
 await db.admin`UPDATE feishu_admin.platform_job SET available_at=now()-interval '1 second' WHERE public_id=${candidate.public_id}`
 recordLarkEvidence('database',{fixtureClock:'advance the immutable failed candidate GC deadline; no pending physical PUT remains',candidate,upload:before.upload,object:before.object,quota:before.quota})
 const running=await startLarkWorker(env);children.push(running.child)
 await poll(async()=>await objectJobs(String(before.object.public_id)),rows=>rows.some(j=>j.public_id===candidate.public_id&&j.state==='succeeded'),'first candidate GC');expect(objects.has(key)).toBe(false);expect(await state(created.upload_id)).toEqual(before);const first=await jobEvidence(String(candidate.public_id),'files.gc','failed PUT candidate')
 const original=(await objectJobs(String(before.object.public_id))).find(j=>j.public_id===candidate.public_id)!,audit=await db.admin`SELECT * FROM feishu_admin.audit_event WHERE tenant_id=${p.tenant} ORDER BY id`,outbox=await db.admin`SELECT * FROM feishu_admin.outbox_event WHERE tenant_id=${p.tenant} ORDER BY id`
 objects.set(key,{bytes:Buffer.from('late bytes after first GC'),version:randomUUID()})
 // Persist a subsequent scheduler period after the original record. The real
 // packaged Worker supplies global identity/lease and derives tenant from DB.
 const[period]=await db.admin`SELECT CONCAT('scan:3600:',FLOOR(UNIX_TIMESTAMP(CURRENT_TIMESTAMP(6))/3600)+1) AS next_period`;const sweep=randomUUID(),source=String(period!.next_period);recordLarkEvidence('database',{fixtureClock:'next persisted hourly scheduler period made available now',source});await db.admin`INSERT INTO feishu_admin.platform_job(public_id,kind,source_event_id,dedupe_key,payload,max_attempts) VALUES(${sweep},'files.candidate_sweep',${source},${source},'{}',100)`
 const recheckKey='candidate-recheck:'+sweep+':'+candidate.public_id
 const copies=await poll(async()=>await db.admin`SELECT * FROM feishu_admin.platform_job WHERE kind='files.gc' AND dedupe_key=${recheckKey}`,rows=>rows.length===1&&rows[0]!.state==='succeeded','late candidate sweep and recheck')
 expect(copies[0]).toMatchObject({tenant_id:p.tenant,payload:candidate.payload,source_event_id:recheckKey,dedupe_key:recheckKey,state:'succeeded'});expect(objects.has(key)).toBe(false);expect(await state(created.upload_id)).toEqual(before)
 expect((await objectJobs(String(before.object.public_id))).find(j=>j.public_id===candidate.public_id)).toEqual(original);expect(await db.admin`SELECT * FROM feishu_admin.audit_event WHERE tenant_id=${p.tenant} ORDER BY id`).toEqual(audit);expect(await db.admin`SELECT * FROM feishu_admin.outbox_event WHERE tenant_id=${p.tenant} ORDER BY id`).toEqual(outbox)
 await jobEvidence(sweep,'files.candidate_sweep','persistent periodic scan');await jobEvidence(String(copies[0]!.public_id),'files.gc','files.candidate_sweep');const[firstReceipt]=await db.admin`SELECT result_hash FROM feishu_admin.platform_consumer_receipt WHERE consumer='files.gc' AND source_event_id=${first.receipts[0]!.source_event_id}`;expect(firstReceipt!.result_hash).toBe(first.receipts[0]!.result_hash)
 recordLarkEvidence('database',{scope:'Packaged late-write recovery; original queue record, held quota and domain audit remain unchanged',candidateOriginal:original,recheck:copies[0],heldQuota:before.quota,physicalRemoved:true})
 await stopLarkProcess(running.child)
},120000)

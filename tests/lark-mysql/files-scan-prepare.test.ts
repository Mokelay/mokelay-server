import { createHash, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest'
import { resolve } from 'node:path'
import { executeFragmentCommand } from 'mokelay-server-core/utils/orchestration'
import { createExecutionContext, type ExecutionContext } from 'mokelay-server-core/utils/execution-context'
import { initializeTransactionContext } from 'mokelay-server-core/utils/db'
import { blockDefinitions } from 'mokelay-server-core/utils/blocks'
import { loadApplicationRelease, assetDigest } from 'mokelay-server-core/utils/application-release'
import { redactDebugValue } from 'mokelay-server-core/utils/debug'
import type { OrchestrationHandlerOptions } from 'mokelay-server-core/utils/orchestration-schema'
import { createLarkMysqlTestDatabase } from '../helpers/lark-mysql'
import { recordLarkEvidence } from '../helpers/lark-evidence'
import { MysqlWorkerDatabase } from '../../server/utils/lark/mysql-worker-database'
import { createFileScannerTarget, createFileInspectionAuthority, createFileScanReportTarget, fileScanErrors, parseFileScannerConfiguration } from '../../server/utils/lark/file-scanner'

const digest=(value:Buffer)=>createHash('sha256').update(value).digest('hex')
const objects=new Map<string,Buffer>(), requests:Record<string,unknown>[]=[]
const reports=new Map<string,unknown>()
const token='local-controlled-scanner-token', bucket='private-files'
let mode='clean', tenant:string, member:string, peer:string, peerMember:string, url:string, inSql=false, oldLease=''
let db:Awaited<ReturnType<typeof createLarkMysqlTestDatabase>>,sql:MysqlWorkerDatabase
// This controlled service is deliberately test-only. It reads immutable byte
// fixtures, never treats a request's expected digest or verdict as evidence.
const server=createServer(async(req,res)=>{
 const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(Buffer.from(chunk))
 const body=JSON.parse(Buffer.concat(chunks).toString());requests.push({body,headers:req.headers})
 if(req.headers.authorization!==`Bearer ${token}`||req.headers['x-mokelay-storage-profile']!=='test-private'||req.headers['x-mokelay-storage-bucket']!==bucket){res.writeHead(403).end('{}');return}
 if(req.headers['x-mokelay-profile']==='scan-report'){
  if(req.headers['x-mokelay-source']!=='mtls'||req.headers['x-mokelay-service-binding']!=='files.scan.result'||Object.keys(body).sort().join(',')!=='job_id,lease_token'){res.writeHead(403).end('{}');return}
  const report=reports.get(body.job_id+':'+body.lease_token);res.writeHead(report?200:404).end(JSON.stringify(report??{}));return
 }
 const inspecting=req.headers['x-mokelay-profile']==='inspect'
 if(body.bucket!==bucket||!body.object_key.startsWith('lark/'+(inspecting?req.headers['x-mokelay-owner-tenant']:req.headers['x-mokelay-tenant'])+'/objects/')
   ||(inspecting&&(req.headers['x-mokelay-source']!=='authenticated'||body.object_key!==req.headers['x-mokelay-object-key']))){res.writeHead(403).end('{}');return}
 const bytes=objects.get(body.object_key+':'+body.version_key)
 if(!bytes){res.writeHead(404).end('{}');return}
 if(inspecting){res.end(JSON.stringify({object_key:body.object_key,version_key:body.version_key,sha256:digest(bytes),bytes:bytes.length,actual_mime:'text/plain'}));return}
 const report:any={job_id:req.headers['x-mokelay-job'],lease_token:req.headers['x-mokelay-lease'],object_id:body.object_id,object_key:body.object_key,version_key:body.version_key,
 scan_version:body.scan_version,sha256:digest(bytes),bytes:bytes.length,actual_mime:bytes.subarray(0,4).equals(Buffer.from([137,80,78,71]))?'image/png':'text/plain',result:bytes.includes(Buffer.from('TEST-INFECTED'))?'rejected':'clean'}
 if(mode==='timeout'){setTimeout(()=>res.end(JSON.stringify(report)),150).unref();return}
 if(mode==='refuse'){res.writeHead(503).end('{}');return}
 if(mode==='redirect'){res.writeHead(302,{location:url}).end();return}
 if(mode==='malformed'){res.end('{');return}
 if(mode==='oversize'){res.end(JSON.stringify({padding:'x'.repeat(5000)}));return}
 if(mode==='extra')report.unregistered=true
 if(mode==='sha256')report.sha256='f'.repeat(64)
 if(mode==='bytes')report.bytes++
 if(mode==='object_key')report.object_key='lark/'+peer+'/objects/'+body.object_id
 if(mode==='version_key')report.version_key='different'
 if(mode==='job_id'||mode==='lease_token'||mode==='object_id')report[mode]=randomUUID()
 if(mode==='old_lease')report.lease_token=oldLease
 if(mode==='scan_version')report.scan_version='2'
 if(mode==='actual_mime')report.actual_mime='text/html;X-Injected: true'
 if(mode==='mime_changed')report.actual_mime='image/png'
 reports.set(report.job_id+':'+report.lease_token,report)
 res.setHeader('Content-Type','application/json');res.end(JSON.stringify(report))
})
beforeAll(async()=>{
 db=await createLarkMysqlTestDatabase();sql=await MysqlWorkerDatabase.open(db.workerUrl)
 for(let i=0;i<2;i++){
  const [t]=await db.admin`INSERT INTO feishu_admin.tenant(code,name) VALUES(${randomUUID()},'Files scan test') RETURNING id`
  const [m]=await db.admin`INSERT INTO feishu_admin.member(tenant_id,public_id,display_name,account_status) VALUES(${t!.id},${randomUUID()},'Uploader','active') RETURNING id`
  if(i===0){tenant=String(t!.id);member=String(m!.id)}else{peer=String(t!.id);peerMember=String(m!.id)}
 }
 await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));url='http://127.0.0.1:'+(server.address() as {port:number}).port+'/scan'
},120000)
afterAll(async()=>{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));await sql?.end();await db?.close()})
beforeEach(()=>{mode='clean';requests.length=0})
afterEach(async()=>{if(db)recordLarkEvidence('database',{scope:'Files scanner preparation, not public API or full Job acceptance',
 objects:await db.admin`SELECT public_id,tenant_id,size_bytes,sha256,scan_state,object_state,scan_version,row_version FROM feishu_admin.stored_object ORDER BY id`,
 uploads:await db.admin`SELECT public_id,tenant_id,state,expected_bytes,row_version FROM feishu_admin.file_upload ORDER BY id`,
 jobs:await db.admin`SELECT public_id,kind,state,attempts FROM feishu_admin.platform_job ORDER BY id`,
 receipts:await db.admin`SELECT consumer,resource_version,result_hash FROM feishu_admin.platform_consumer_receipt ORDER BY id`})})
const tables=['platform_job','stored_object','file_upload','managed_resource'].map(v=>'feishu_admin.'+v)
function runtime(context:ExecutionContext):OrchestrationHandlerOptions & {context:ExecutionContext}{return{
 context,
 loadApiJson:async id=>JSON.parse(await readFile(resolve('server/assets/lark/apis/fragment',id+'.json'),'utf8')),
 resolveCapabilities:()=>({errors:fileScanErrors,blocks:['read','assert','executeFragment','currentTime','httpRequest'],modules:['files'],datasources:{Lark:{read:tables,write:[]}}}),
 resolveHttpTarget:async(...args)=>{expect(inSql).toBe(false);return createFileScannerTarget(()=>({url,token,storageProfile:'test-private',bucket,allowLoopbackTest:true,timeoutMs:mode==='timeout'?20:1000}))(...args)},
 executeSql:async()=>{throw new Error('SQL outside transaction')},
 executeTransaction:async(_name,run,options)=>sql.transaction(async tx=>{inSql=true;tx.context=context;try{await initializeTransactionContext(tx.execute,{...options,rls:true,context},'Lark');return await run(tx.execute)}finally{inSql=false}}),
}}
async function fixture(bytes=Buffer.from('actual test bytes'),version:string|null='immutable-v1'){
 const id=randomUUID(),job=randomUUID(),lease=randomUUID(),key='lark/'+tenant+'/objects/'+randomUUID(),payload={object_id:id,scan_version:'1'}
 const [resource]=await db.admin`INSERT INTO feishu_admin.managed_resource(tenant_id,kind,external_key,title,owner_member_id,size_bytes,status) VALUES(${tenant},'file',${'files:'+id},'Candidate',${member},${String(bytes.length)},'active') RETURNING id`
 const [object]=await db.admin`INSERT INTO feishu_admin.stored_object(tenant_id,resource_id,public_id,provider,bucket,object_key,version_key,content_type,size_bytes,sha256,scan_state,object_state,scan_version,row_version) VALUES(${tenant},${resource!.id},${id},'s3',${bucket},${key},${version},${bytes.subarray(0,4).equals(Buffer.from([137,80,78,71]))?'image/png':'text/plain'},${String(bytes.length)},${digest(bytes)},'scanning','uploading',1,9007199254740997) RETURNING id`
 await db.admin`INSERT INTO feishu_admin.file_upload(tenant_id,stored_object_id,uploader_tenant_id,uploader_member_id,purpose,expected_sha256,expected_bytes,state,idempotency_key,request_hash,expires_at) VALUES(${tenant},${object!.id},${tenant},${member},'docs',${digest(bytes)},${String(bytes.length)},'scanning',${randomUUID()},${'a'.repeat(64)},clock_timestamp()+interval '1 day')`
 await db.admin`INSERT INTO feishu_admin.platform_job(public_id,tenant_id,kind,source_event_id,dedupe_key,payload,state,attempts,lease_owner,lease_token,lease_until) VALUES(${job},${tenant},'files.scan',${id},${id},${db.admin.json(payload)},'running',1,'scan-worker',${lease},clock_timestamp()+interval '1 minute')`
 objects.set(key+':'+version,bytes)
 const context=createExecutionContext({entrypoint:'worker',releaseId:'files-scanner-candidate',principal:{tenantId:tenant},databaseScope:{worker:true},job:{publicId:job,token:lease,kind:'files.scan',owner:'scan-worker',attempt:1,phase:'prepare',workerRole:'default'}})
 return{id,job,lease,key,payload,context,bytes,version,objectId:object!.id,
 run:async(c=context)=>executeFragmentCommand({fragmentUuid:'files__scan_prepare',params:{payload}},runtime(c)),
 snapshot:async()=>({objects:await db.admin`SELECT * FROM feishu_admin.stored_object WHERE public_id=${id}`,uploads:await db.admin`SELECT * FROM feishu_admin.file_upload WHERE stored_object_id=${object!.id}`,jobs:await db.admin`SELECT * FROM feishu_admin.platform_job WHERE public_id=${job}`,receipts:await db.admin`SELECT * FROM feishu_admin.platform_consumer_receipt WHERE source_event_id=${job+':'+lease}`})}
}
it('FILES-SCAN-PREPARE-001: actual bytes/digest/MIME and exact int64 candidate; read-only MySQL data; stable retry key',async()=>{
 const f=await fixture(),before=await f.snapshot(),a=await f.run(),b=await f.run()
 expect(a.data).toEqual({result:{job_id:f.job,lease_token:f.lease,object_id:f.id,sha256:digest(f.bytes),scan_version:1,result:'clean'},object_version:'9007199254740997',object_key:f.key,version_key:f.version,actual_mime:'text/plain',bytes:f.bytes.length,policy_rejection:null})
 expect(b.data).toEqual(a.data);expect(await f.snapshot()).toEqual(before)
 expect(requests).toHaveLength(2);expect((requests[0]!.headers as any)['idempotency-key']).toBe('files.scan:'+f.id+':1')
 expect((requests[1]!.headers as any)['idempotency-key']).toBe((requests[0]!.headers as any)['idempotency-key'])
})
it.each(['sha256','bytes','object_key','version_key','job_id','lease_token','object_id','scan_version','actual_mime','mime_changed','extra','timeout','refuse','redirect','malformed','oversize'])('FILES-SCAN-PREPARE-002: rejects %s without any state/receipt writes',async invalid=>{
 const f=await fixture(),before=await f.snapshot();mode=invalid
 await expect(f.run()).rejects.toMatchObject({data:{code:['actual_mime','extra'].includes(invalid)?'PROCESSOR_VALIDATION_FAILED':['timeout','refuse','redirect'].includes(invalid)?'FILE_SCAN_UNAVAILABLE':'FILE_SCAN_RESULT_INVALID'}});expect(await f.snapshot()).toEqual(before)
})
it('FILES-SCAN-PREPARE-003: reports infection and zero-byte clean truthfully; nullable immutable version',async()=>{
 for(const bytes of [Buffer.from('TEST-INFECTED'),Buffer.alloc(0)]){const f=await fixture(bytes,null),before=await f.snapshot(),r=await f.run();expect(r.data.result).toMatchObject({result:bytes.length?'rejected':'clean',sha256:digest(bytes)});expect(r.data.bytes).toBe(bytes.length);expect(r.data.version_key).toBeNull();expect(await f.snapshot()).toEqual(before)}
})
it.each(['cancelled','generation','lease','tenant','expected_hash'])('FILES-SCAN-PREPARE-004: rejects stale %s before external scan',async invalid=>{
 const f=await fixture();let context=f.context
 if(invalid==='cancelled')await db.admin`UPDATE feishu_admin.file_upload SET state='cancelled' WHERE stored_object_id=${f.objectId}`
 if(invalid==='generation')await db.admin`UPDATE feishu_admin.stored_object SET scan_version=2 WHERE id=${f.objectId}`
 if(invalid==='lease')await db.admin`UPDATE feishu_admin.platform_job SET lease_token=${randomUUID()} WHERE public_id=${f.job}`
 if(invalid==='tenant')context=createExecutionContext({...context,principal:{tenantId:peer}})
 if(invalid==='expected_hash')await db.admin`UPDATE feishu_admin.file_upload SET expected_sha256=${'b'.repeat(64)} WHERE stored_object_id=${f.objectId}`
 const before=await f.snapshot();await expect(f.run(context)).rejects.toMatchObject({data:{code:invalid==='expected_hash'?'FILE_SCAN_RESULT_INVALID':'FILE_SCAN_OBSOLETE'}});expect(requests).toHaveLength(0);expect(await f.snapshot()).toEqual(before)
})
it('FILES-SCAN-PREPARE-005: actual image MIME applies lower size policy without changing canonical scanner verdict',async()=>{
 const bytes=Buffer.alloc(20971521);bytes.set([137,80,78,71]);const f=await fixture(bytes)
 await db.admin`UPDATE feishu_admin.file_upload SET purpose='messenger' WHERE stored_object_id=${f.objectId}`
 const before=await f.snapshot(),r=await f.run();expect(r.data).toMatchObject({actual_mime:'image/png',policy_rejection:'FILE_LIMIT_EXCEEDED',result:{result:'clean'}});expect(await f.snapshot()).toEqual(before)
})
it('FILES-SCAN-PREPARE-006: host restricts origin, scheme, identity and abort without revealing configuration',async()=>{
 const f=await fixture(),resolve=runtime(f.context).resolveHttpTarget!
 for(const [ref,module,c] of [['lark.files.scan','contacts',f.context],['https://untrusted','files',f.context],['lark.files.scan','files',{...f.context,job:{...f.context.job!,phase:'commit'}}]] as const)await expect(resolve(ref,module,c as ExecutionContext)).rejects.toThrow()
 const controller=new AbortController();controller.abort();await expect(resolve('lark.files.scan','files',{...f.context,signal:controller.signal})).rejects.toThrow()
 for(const config of [{url:'http://untrusted'}, {url:' '+url}, {url:url+' '}, {url:'ftp://host/file'}, {url:'https://user:secret@host'}, {url:'https://host/?token=secret'}, {token:'bad\r\nsecret'}, {bucket:'../private'}, {url,allowLoopbackTest:false}, {timeoutMs:60000}, {extra:'secret'}])expect(()=>parseFileScannerConfiguration({url,token,storageProfile:'test-private',bucket,allowLoopbackTest:true,...config})).toThrow()
 expect(requests).toHaveLength(0)
})

it('FILES-SCAN-PREPARE-007: inspection proof binds authorized owner, immutable key, actor, request, release and intent',async()=>{
 const f=await fixture(),config=()=>({url,token,storageProfile:'test-private',bucket,allowLoopbackTest:true})
 const before=await f.snapshot()
 const authority=createFileInspectionAuthority(Buffer.alloc(32,7),config)
 const context=createExecutionContext({entrypoint:'http',releaseId:'files-scan-stage',principal:{tenantId:peer,memberId:peerMember,accountId:'91',authVersion:'3'}})
 const scoped=createExecutionContext({...context,databaseScope:{subject:{tenantId:tenant,memberId:member}}})
 const key=authority.resolveCredential('lark.files.inspect','hmac','files',scoped)
 const mac=(await import('node:crypto')).createHmac('sha256',key).update(f.key).digest('base64url')
 const reference='lark.files.inspect:'+tenant+':'+f.key.split('/').at(-1)+':'+mac
 expect(reference.length).toBeLessThanOrEqual(128)
 const target=await authority.resolveTarget(reference,'files',context)
 expect(target.headers).toMatchObject({'x-mokelay-tenant':peer,'x-mokelay-owner-tenant':tenant,'x-mokelay-object-key':f.key,'x-mokelay-source':'authenticated'})
 const response=await blockDefinitions.httpRequest!.executor({inputs:{targetRef:reference,body:{bucket,object_key:f.key,version_key:f.version}},resolveHttpTarget:(ref:string)=>authority.resolveTarget(ref,'files',context),execution:context} as any)
 expect(response).toMatchObject({status:200,data:{object_key:f.key,version_key:f.version,bytes:f.bytes.length,sha256:digest(f.bytes),actual_mime:'text/plain'}})
 const inspected=await executeFragmentCommand({fragmentUuid:'files__inspect_candidate',params:{expected:{object_key:f.key,version_key:f.version},report:response.data}},runtime(context))
 expect(inspected.data).toEqual(response.data)
 await expect(executeFragmentCommand({fragmentUuid:'files__inspect_candidate',params:{expected:{object_key:f.key,version_key:'out-of-order'},report:response.data}},runtime(context))).rejects.toMatchObject({data:{code:'FILE_SCAN_RESULT_INVALID'}})
 for(const changed of [{...context,traceId:randomUUID()},{...context,releaseId:'another'},{...context,principal:{...context.principal!,accountId:'92'}},{...context,principal:{...context.principal!,authVersion:'4'}},scoped])await expect(authority.resolveTarget(reference,'files',changed)).rejects.toThrow()
 for(const ref of [reference.replace(tenant+':',peer+':'),reference.replace(f.key.split('/').at(-1)!,randomUUID()),reference.replace(/.$/,'!')])await expect(authority.resolveTarget(ref,'files',context)).rejects.toThrow()
 expect(()=>authority.resolveCredential('lark.files.inspect','hmac','files',context)).toThrow()
 expect(()=>authority.resolveCredential('lark.files.inspect','hmac','files',createExecutionContext({...context,databaseScope:{subject:{tenantId:tenant,partition:'tenant'}}}))).toThrow()
 expect(()=>authority.resolveCredential('lark.files.inspect','decrypt','files',scoped)).toThrow()
 expect(()=>authority.resolveCredential('lark.files.read','hmac','files',scoped)).toThrow()
 const wrong=await blockDefinitions.httpRequest!.executor({inputs:{targetRef:reference,body:{bucket,object_key:'lark/'+tenant+'/objects/'+randomUUID(),version_key:f.version}},resolveHttpTarget:(ref:string)=>authority.resolveTarget(ref,'files',context),execution:context} as any)
 expect(wrong.status).toBe(403)
 expect(await f.snapshot()).toEqual(before)
})

it('FILES-SCAN-PREPARE-008: mTLS callback retrieves persisted report; arbitrary clean/old lease cannot fabricate one',async()=>{
 const f=await fixture(),before=await f.snapshot();await f.run()
 const context=createExecutionContext({entrypoint:'http',releaseId:'files-stage',service:{id:'test-scanner',authentication:'mtls',binding:'files.scan.result',providers:['files']},databaseScope:{service:'mtls'}})
 const resolve=createFileScanReportTarget(()=>({url,token,storageProfile:'test-private',bucket,allowLoopbackTest:true}))
 const request=async(body:unknown)=>blockDefinitions.httpRequest!.executor({inputs:{targetRef:'lark.files.scanReport',body},resolveHttpTarget:(ref:string)=>resolve(ref,'files',context),execution:context} as any)
 expect(await request({job_id:f.job,lease_token:f.lease})).toMatchObject({status:200,data:{job_id:f.job,lease_token:f.lease,sha256:digest(f.bytes),bytes:f.bytes.length,actual_mime:'text/plain'}})
 expect(await request({job_id:f.job,lease_token:randomUUID()})).toMatchObject({status:404})
 expect(await request({job_id:f.job,lease_token:f.lease,result:'clean'})).toMatchObject({status:403})
 await expect(resolve('lark.files.scanReport','files',f.context)).rejects.toThrow()
 await expect(resolve('lark.files.scanReport','files',{...context,service:{...context.service!,binding:'other.callback'}})).rejects.toThrow()
 await expect(resolve('lark.files.scanReport','contacts',context)).rejects.toThrow()
 expect(await f.snapshot()).toEqual(before)
})

it('FILES-SCAN-PREPARE-009: release closure preflights all candidate contracts and pins inline runtime schema copies',async()=>{
 const files:Record<string,string>={},assets:any[]=[]
 for(const [dir,kind] of [['apis/fragment','fragment'],['contracts/files','contract']] as const){
  for(const name of (kind==='fragment'?['files__scan_load','files__scan_policy','files__scan_candidate','files__scan_prepare','files__inspect_candidate','files__media_kind','files__size_limit']:['scan-payload','scan-result','scan-loaded','scan-report','scan-prepared','inspection-report']).map(name=>name+'.json')){
   const path=dir+'/'+name,text=await readFile(resolve('server/assets/lark',path),'utf8'),value=JSON.parse(text)
   files[path]=text;assets.push({path,kind,module:'files',sha256:assetDigest(text),...(kind==='fragment'?{uuid:value.uuid}:{})})
  }
 }
 const f=await fixture(),options=runtime(f.context)
 const release=await loadApplicationRelease({schemaVersion:1,application:'lark',releaseId:'files-scan-candidate',status:'published',http:[],
  internal:[{name:'files.scan.prepare',module:'files',fragmentUuid:'files__scan_prepare'},{name:'files.inspect.candidate',module:'files',fragmentUuid:'files__inspect_candidate'}],assets},async path=>files[path]!,options)
 const fragment=(name:string)=>JSON.parse(files['apis/fragment/'+name+'.json']!)
 const contract=(name:string)=>JSON.parse(files['contracts/files/'+name+'.json']!)
 expect(fragment('files__scan_prepare').inputSchema.properties.payload).toEqual(contract('scan-payload'))
 expect(fragment('files__scan_prepare').resultSchema).toEqual(contract('scan-prepared'))
 expect(fragment('files__scan_load').resultSchema).toEqual(contract('scan-loaded'))
 expect(fragment('files__scan_candidate').inputSchema.properties.report).toEqual(contract('scan-report'))
 expect(fragment('files__scan_candidate').resultSchema.properties.result).toEqual(contract('scan-result'))
 expect(fragment('files__inspect_candidate').resultSchema).toEqual(contract('inspection-report'))
 const before=await f.snapshot(),result=await executeFragmentCommand({fragmentUuid:'files__scan_prepare',params:{payload:f.payload}},{...options,loadApiJson:release.loadApiJson})
 expect(result.data.result).toMatchObject({object_id:f.id,result:'clean'});expect(await f.snapshot()).toEqual(before)
})

it('FILES-SCAN-PREPARE-010: reclaimed generation keeps scan-work idempotency but rejects out-of-order old lease reports',async()=>{
 const f=await fixture();const first=await f.run();oldLease=f.lease
 const replacement=randomUUID();await db.admin`UPDATE feishu_admin.platform_job SET lease_token=${replacement},attempts=2 WHERE public_id=${f.job}`
 const context=createExecutionContext({...f.context,job:{...f.context.job!,token:replacement,attempt:2}}),before=await f.snapshot()
 mode='old_lease';await expect(f.run(context)).rejects.toMatchObject({data:{code:'FILE_SCAN_RESULT_INVALID'}})
 mode='clean';const next=await f.run(context)
 expect(next.data.result).toEqual({...first.data.result as object,lease_token:replacement})
 expect(requests.map(r=>(r.headers as any)['idempotency-key'])).toEqual(Array(3).fill('files.scan:'+f.id+':1'))
 expect((requests[2]!.headers as any)['x-mokelay-lease']).toBe(replacement)
 expect(await f.snapshot()).toEqual(before)
})

it('FILES-SCAN-PREPARE-011: installed runtime redacts private SQL/Fragment coordinates, capability refs and provider bodies',async()=>{
 const f=await fixture(),before=await f.snapshot(),result=await f.run(),proof='lark.files.inspect:'+tenant+':'+f.key.split('/').at(-1)+':'+'p'.repeat(43)
 const debug=redactDebugValue({sql:{outputs:{data:before.objects[0]}},fragment:{outputs:{result:result.data}},targetRef:proof})
 const serialized=JSON.stringify(debug)
 for(const secret of [f.key,f.version!,bucket,proof])expect(serialized).not.toContain(secret)
 expect(debug).toMatchObject({sql:{outputs:{data:{object_key:'[redacted]',version_key:'[redacted]',bucket:'[redacted]'}}},fragment:{outputs:{result:{object_key:'[redacted]',version_key:'[redacted]',bytes:f.bytes.length}}},targetRef:'[redacted]'})
 expect(redactDebugValue({targetRef:proof,body:{object_key:f.key}},blockDefinitions.httpRequest!.sensitiveInputs)).toMatchObject({targetRef:'[redacted]',body:'[redacted]'})
 expect(redactDebugValue({status:200,data:result.data},blockDefinitions.httpRequest!.sensitiveOutputs)).toMatchObject({status:200,data:'[redacted]'})
 expect(await f.snapshot()).toEqual(before)
})

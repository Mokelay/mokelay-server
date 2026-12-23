import { createHash,randomUUID } from 'node:crypto'
import { createServer,type Server } from 'node:http'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { createApp,createRouter,toNodeListener } from 'h3'
import { beforeAll,afterAll,afterEach,beforeEach,it,expect } from 'vitest'
import { createLarkApplication } from '../../server/utils/lark/application'
import { createLarkMysqlTestDatabase } from '../helpers/lark-mysql'
import { larkCandidateRelease } from '../helpers/lark-candidate-release'
import { recordLarkEvidence } from '../helpers/lark-evidence'
import { startServiceListener,closeServiceListener } from '../../server/utils/service-listener'
import { MysqlWorkerDatabase } from '../../server/utils/lark/mysql-worker-database'
import { DslWorker } from '../../server/utils/lark/worker'
import { resolveJobReceipt } from 'mokelay-server-core/utils/job-receipt'
import type { ApplicationRelease } from 'mokelay-server-core/utils/application-release'
const id='ea85e747-2318-53b5-a7f1-f4e710238bb8',path='/api/lark/'+id,env:Record<string,string|undefined>={},servers:Server[]=[]
const bytesByKey=new Map<string,Buffer>(),reports=new Map<string,any>(),requests:any[]=[],events:any[]=[]
let db:Awaited<ReturnType<typeof createLarkMysqlTestDatabase>>,sql:MysqlWorkerDatabase,app:ReturnType<typeof createLarkApplication>,worker:DslWorker,tls:Awaited<ReturnType<typeof startServiceListener>>,serviceBase:string,webBase:string
let mode='ok',onScan:((report:any)=>Promise<void>)|undefined
const digest=(v:Buffer)=>createHash('sha256').update(v).digest('hex')
const contract=JSON.parse(await readFile(resolve('server/assets/lark/contracts/files/scan-result.json'),'utf8'))
async function listen(server:Server){servers.push(server);await new Promise<void>((done,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',()=>{server.off('error',reject);done()})});return'http://127.0.0.1:'+(server.address() as {port:number}).port}
beforeAll(async()=>{
 db=await createLarkMysqlTestDatabase();sql=await MysqlWorkerDatabase.open(db.workerUrl)
 const provider=await listen(createServer(async(req,res)=>{
  const chunks:Buffer[]=[];for await(const c of req)chunks.push(Buffer.from(c));const body=JSON.parse(Buffer.concat(chunks).toString());requests.push({profile:req.headers['x-mokelay-profile'],job:req.headers['x-mokelay-job'],body})
  if(req.headers.authorization!=='Bearer isolated-scanner-token'||req.headers['x-mokelay-storage-profile']!=='runtime-test'||req.headers['x-mokelay-storage-bucket']!=='private-files'){res.writeHead(403).end('{}');return}
  if(mode==='refuse'){res.writeHead(503).end('{}');return}
  if(req.headers['x-mokelay-profile']==='scan-report'){
   if(req.headers['x-mokelay-source']!=='mtls'||req.headers['x-mokelay-service-binding']!=='files.scan.result'||Object.keys(body).sort().join(',')!=='job_id,lease_token'){res.writeHead(403).end('{}');return}
   const r=reports.get(body.job_id+':'+body.lease_token);res.writeHead(r?200:404).end(JSON.stringify(r??{}));return
  }
  if(req.headers['x-mokelay-profile']!=='scan'||req.headers['x-mokelay-source']!=='worker'||!body.object_key.startsWith('lark/'+req.headers['x-mokelay-tenant']+'/objects/')){res.writeHead(403).end('{}');return}
  const bytes=bytesByKey.get(body.object_key+':'+body.version_key);if(!bytes){res.writeHead(404).end('{}');return}
  const report={job_id:String(req.headers['x-mokelay-job']),lease_token:String(req.headers['x-mokelay-lease']),object_id:body.object_id,object_key:body.object_key,version_key:body.version_key,scan_version:body.scan_version,sha256:digest(bytes),bytes:bytes.length,actual_mime:'text/plain',result:bytes.includes(Buffer.from('TEST-INFECTED'))?'rejected':'clean'}
  reports.set(report.job_id+':'+report.lease_token,report);if(onScan)await onScan(report);res.end(JSON.stringify(report))
 }))
 const registry=JSON.parse(process.env.LARK_SERVICE_REGISTRY_JSON!);registry.services[0].bindings.push('files.scan.result')
 const config={LARK_SERVICE_REGISTRY_JSON:JSON.stringify(registry),LARK_FILES_SCANNER_CONFIG:JSON.stringify({url:provider+'/scan',token:'isolated-scanner-token',storageProfile:'runtime-test',bucket:'private-files',allowLoopbackTest:true,timeoutMs:10000})}
 for(const[k,v]of Object.entries(config)){env[k]=process.env[k];process.env[k]=v}
 const entries:ApplicationRelease['http']=[{uuid:id,module:'files',method:'POST',path,transport:'json',auth:'service',servicePolicy:'files.scan.result',origin:{method:'POST',path:'/api/files/v1/internal/scan-results',operationId:'fileScanResult'},errorMap:{PROCESSOR_VALIDATION_FAILED:'VALIDATION',FRAGMENT_PARAMETER_MISSING:'VALIDATION'}}]
 const release=await larkCandidateRelease(entries,{[id]:'apis/files_scan_result.json'},'files-scan-runtime-git',['jobs/files.scan.json'])
 app=createLarkApplication({readAsset:release.readAsset});await app.snapshot()
 const h3=createApp(),router=createRouter();router.use('/api/lark/:apiJsonUuid',app.handler);h3.use(router);webBase=await listen(createServer(toNodeListener(h3)))
 tls=await startServiceListener({...db.service.certs.server,ca:db.service.certs.ca,host:'127.0.0.1',port:0},[path],app.handler);serviceBase='https://127.0.0.1:'+(tls.address()as{port:number}).port
 worker=new DslWorker(sql,'scan-runtime-worker',()=>app.snapshot(),app.runtime,e=>{events.push(e);recordLarkEvidence('worker',e)})
},120000)
beforeEach(()=>{mode='ok';onScan=undefined;requests.length=0;events.length=0})
afterEach(async()=>{
 if(!db)return
 await recordLarkEvidence('database',{scope:'Real fixed Files mTLS callback and DslWorker Git job',objects:await db.admin`SELECT public_id,scan_state,object_state,scan_version,row_version FROM feishu_admin.stored_object ORDER BY id`,jobs:await db.admin`SELECT public_id,kind,state,attempts,last_error_code FROM feishu_admin.platform_job ORDER BY id`,receipts:await db.admin`SELECT consumer,result_hash,resource_version FROM feishu_admin.platform_consumer_receipt ORDER BY id`})
 await db.admin`UPDATE feishu_admin.platform_job SET available_at=clock_timestamp()+interval '1 day' WHERE state='pending'`;await db.admin`UPDATE feishu_admin.platform_job SET lease_until=clock_timestamp()+interval '1 day' WHERE state='running'`
})
afterAll(async()=>{await worker?.stop();if(tls)await closeServiceListener(tls);for(const s of servers.reverse()){s.closeAllConnections();await new Promise<void>(done=>s.close(()=>done()))}await sql?.end();await db?.close();for(const[k,v]of Object.entries(env))if(v===undefined)delete process.env[k];else process.env[k]=v})
async function fixture(bytes=Buffer.from('actual isolated scanner bytes'),purpose='docs'){
 const[t]=await db.admin`INSERT INTO feishu_admin.tenant(code,name) VALUES(${randomUUID()},'Scan runtime') RETURNING id`,tenant=String(t!.id)
 const[m]=await db.admin`INSERT INTO feishu_admin.member(tenant_id,public_id,display_name,account_status) VALUES(${tenant},${randomUUID()},'Uploader','active') RETURNING id`,member=String(m!.id)
 const objectId=randomUUID(),job=randomUUID(),key='lark/'+tenant+'/objects/'+randomUUID(),sha=digest(bytes),payload={object_id:objectId,scan_version:'1'}
 const[r]=await db.admin`INSERT INTO feishu_admin.managed_resource(tenant_id,kind,external_key,title,owner_member_id,size_bytes,status) VALUES(${tenant},'file',${'files:'+objectId},'File',${member},${bytes.length},'active') RETURNING id`
 const[o]=await db.admin`INSERT INTO feishu_admin.stored_object(tenant_id,resource_id,public_id,provider,bucket,object_key,version_key,content_type,size_bytes,sha256,original_name,scan_state,object_state,scan_version,row_version) VALUES(${tenant},${r!.id},${objectId},'s3','private-files',${key},'version-1','text/plain',${bytes.length},${sha},'file.txt','scanning','uploading',1,3) RETURNING id`
 const[u]=await db.admin`INSERT INTO feishu_admin.file_upload(tenant_id,stored_object_id,uploader_tenant_id,uploader_member_id,purpose,expected_sha256,expected_bytes,state,idempotency_key,request_hash,expires_at) VALUES(${tenant},${o!.id},${tenant},${member},${purpose},${sha},${bytes.length},'scanning',${randomUUID()},${'a'.repeat(64)},clock_timestamp()+interval '1 day') RETURNING id,public_id`
 if(purpose==='messenger'){
  const[c]=await db.admin`INSERT INTO feishu_admin.msg_conversation(public_id,owner_tenant_id,owner_member_id,kind,name,next_seq,member_limit,settings) VALUES(${randomUUID()},${tenant},${member},'group','Scanning',1,100,'{}') RETURNING id`
  const[p]=await db.admin`INSERT INTO feishu_admin.msg_participant(public_id,conversation_id,identity_tenant_id,member_id,role,history_from_seq,joined_at,membership_version) VALUES(${randomUUID()},${c!.id},${tenant},${member},'owner',1,clock_timestamp(),1) RETURNING id`
  await db.admin`INSERT INTO feishu_admin.msg_upload(public_id,owner_tenant_id,conversation_id,uploader_participant_id,file_name,mime_type,size_bytes,sha256,storage_key,expires_at,state,media_kind) VALUES(${u!.public_id},${tenant},${c!.id},${p!.id},'file.txt','text/plain',${bytes.length},${sha},${key},clock_timestamp()+interval '1 day','scanning','file')`
 }
 await db.admin`INSERT INTO feishu_admin.platform_job(public_id,tenant_id,kind,source_event_id,dedupe_key,payload,state,available_at) VALUES(${job},${tenant},'files.scan',${objectId},${objectId},${db.admin.json(payload)},'pending',clock_timestamp())`
 bytesByKey.set(key+':version-1',bytes)
 const snapshot=async()=>({object:(await db.admin`SELECT * FROM feishu_admin.stored_object WHERE id=${o!.id}`)[0],upload:(await db.admin`SELECT * FROM feishu_admin.file_upload WHERE id=${u!.id}`)[0],resource:(await db.admin`SELECT * FROM feishu_admin.managed_resource WHERE id=${r!.id}`)[0],jobs:await db.admin`SELECT * FROM feishu_admin.platform_job WHERE public_id=${job} OR JSON_UNQUOTE(JSON_EXTRACT(payload,'$.object_id'))=${objectId} ORDER BY id`,receipts:await db.admin`SELECT * FROM feishu_admin.platform_consumer_receipt WHERE source_event_id LIKE ${job+':%'}`,audit:await db.admin`SELECT * FROM feishu_admin.audit_event WHERE object_key=${objectId}`,events:await db.admin`SELECT * FROM feishu_admin.outbox_event WHERE aggregate_key=${objectId}`,messenger:await db.admin`SELECT * FROM feishu_admin.msg_upload WHERE public_id=${u!.public_id}`})
 return{objectId,object:String(o!.id),job,key,sha,tenant,payload,snapshot}
}
const result=(r:any)=>({job_id:r.job_id,lease_token:r.lease_token,object_id:r.object_id,sha256:r.sha256,scan_version:Number(r.scan_version),result:r.result})
async function callback(r:any){return db.service.send(serviceBase,path,r,{signed:false})}
async function heldWorker(f:Awaited<ReturnType<typeof fixture>>){let ready!:(v:any)=>void,release!:()=>void;const entered=new Promise<any>(r=>{ready=r}),gate=new Promise<void>(r=>{release=r});onScan=async r=>{ready(r);await gate};const pending=worker.runOnce();const report=await Promise.race([entered,pending.then(()=>{throw Error('Worker did not call scanner: '+JSON.stringify(events))})]);expect(report.object_id).toBe(f.objectId);return{report,pending,release}}
async function committed(f:Awaited<ReturnType<typeof fixture>>,r:any,rejected=false){const s=await f.snapshot();expect(s.object).toMatchObject({scan_state:rejected?'rejected':'clean',object_state:rejected?'rejected':'ready',row_version:'4',sha256:f.sha,object_key:f.key});expect(s.upload).toMatchObject({state:rejected?'rejected':'ready',row_version:'2'});expect(s.resource).toMatchObject({source_version:'1',row_version:'2'});expect(s.audit).toHaveLength(1);expect(s.events).toHaveLength(1);expect(s.receipts).toHaveLength(1);expect(s.receipts[0]).toMatchObject({consumer:'files.scan',resource_version:'1',result_hash:resolveJobReceipt({payload:f.payload,prepared:{result:result(r)}},{valuePath:'prepared.result',contract:'contracts/files/scan-result.json',resourceVersionPath:'payload.scan_version'},()=>contract).resultHash});expect(s.jobs.find(j=>j.public_id===f.job)).toMatchObject({state:'succeeded',lease_owner:null,lease_token:null,lease_until:null});return s}
it('FILES-SCAN-RUNTIME-001: real Worker claims Git job, scans immutable bytes, commits one typed receipt and mTLS callback replays it',async()=>{
 const f=await fixture();expect(await worker.runOnce()).toBe(true);expect(events).toContainEqual(expect.objectContaining({event:'completed',jobId:f.job}));const r=[...reports.values()].find(r=>r.job_id===f.job),s=await committed(f,r);const count=requests.length
 expect((await callback(result(r))).body).toMatchObject({ok:true,data:{object_id:f.objectId,object_state:'ready',version:4}});expect(requests).toHaveLength(count);expect(await f.snapshot()).toEqual(s)
 const conflict=await callback({...result(r),result:'rejected'});expect(conflict.body).toMatchObject({ok:false,error:{code:'JOB_RECEIPT_CONFLICT'}});expect(await f.snapshot()).toEqual(s)
})
it('FILES-SCAN-RUNTIME-002: mTLS callback wins while Worker preparation is in flight, and identical Worker result does not duplicate writes',async()=>{
 const f=await fixture(),held=await heldWorker(f)
 try{expect((await callback(result(held.report))).body).toMatchObject({ok:true,data:{object_state:'ready'}})}finally{held.release();await held.pending}
 const s=await committed(f,held.report);expect(s.audit).toHaveLength(1);expect(events).toContainEqual(expect.objectContaining({event:'completed',jobId:f.job}));expect((await callback(result(held.report))).body.ok).toBe(true);expect(await f.snapshot()).toEqual(s)
})
it('FILES-SCAN-RUNTIME-003: duplicate callbacks race on the same live lease and persist only one rejection, GC intent and receipt',async()=>{
 const f=await fixture(Buffer.from('TEST-INFECTED synthetic fixture')),held=await heldWorker(f)
 try{const replies=await Promise.all([callback(result(held.report)),callback(result(held.report))]);for(const r of replies)expect(r.body).toMatchObject({ok:true,data:{object_state:'rejected'}})}finally{held.release();await held.pending}
 const s=await committed(f,held.report,true);expect(s.jobs.filter(j=>j.kind==='files.gc')).toHaveLength(1);expect(s.jobs.find(j=>j.kind==='files.gc')!.payload).toEqual({object_id:f.objectId,scan_version:'1',candidate_key:null})
})
it('FILES-SCAN-RUNTIME-004: expired then superseded lease cannot commit through callback or the old Worker',async()=>{
 const f=await fixture(),held=await heldWorker(f)
 try{await db.admin`UPDATE feishu_admin.platform_job SET lease_until=clock_timestamp()-interval '1 second' WHERE public_id=${f.job}`;const expired=await f.snapshot();expect((await callback(result(held.report))).body).toMatchObject({ok:false,error:{code:'FILE_SCAN_OBSOLETE'}});expect(await f.snapshot()).toEqual(expired)
  await db.admin`UPDATE feishu_admin.platform_job SET lease_token=${randomUUID()},lease_owner='replacement-worker',attempts=attempts+1,lease_until=clock_timestamp()+interval '1 minute' WHERE public_id=${f.job}`;const replaced=await f.snapshot();expect((await callback(result(held.report))).body.ok).toBe(false);expect(await f.snapshot()).toEqual(replaced)
 }finally{held.release();await held.pending}
 const s=await f.snapshot();expect(s.object).toMatchObject({scan_state:'scanning',object_state:'uploading',row_version:'3'});expect(s.receipts).toHaveLength(0);expect(s.audit).toHaveLength(0);expect(s.events).toHaveLength(0);expect(s.jobs[0]).toMatchObject({lease_owner:'replacement-worker',attempts:2});expect(events).toContainEqual(expect.objectContaining({event:'lease_lost',jobId:f.job}))
})
it('FILES-SCAN-RUNTIME-005: current scan version rejects an old callback and old prepared Worker candidate',async()=>{
 const f=await fixture(),held=await heldWorker(f)
 try{await db.admin`UPDATE feishu_admin.stored_object SET scan_version=2,row_version=row_version+1 WHERE id=${f.object}`;const changed=await f.snapshot();expect((await callback(result(held.report))).body).toMatchObject({ok:false,error:{code:'FILE_SCAN_OBSOLETE'}});expect(await f.snapshot()).toEqual(changed)}finally{held.release();await held.pending}
 const s=await f.snapshot();expect(s.object).toMatchObject({scan_version:'2',scan_state:'scanning',row_version:'4'});expect(s.receipts).toHaveLength(0);expect(s.audit).toHaveLength(0);expect(s.events).toHaveLength(0);expect(s.jobs[0]).toMatchObject({state:'pending',last_error_code:'FILE_SCAN_OBSOLETE'})
})
it('FILES-SCAN-RUNTIME-006: provider refusal creates a retry without business writes; a fresh lease later succeeds',async()=>{
 const f=await fixture(),before=await f.snapshot();mode='refuse';expect(await worker.runOnce()).toBe(true);const failed=await f.snapshot();expect(failed.object).toEqual(before.object);expect(failed.upload).toEqual(before.upload);expect(failed.receipts).toHaveLength(0);expect(failed.audit).toHaveLength(0);expect(failed.jobs[0]).toMatchObject({state:'pending',last_error_code:'FILE_SCAN_UNAVAILABLE',attempts:1})
 mode='ok';await db.admin`UPDATE feishu_admin.platform_job SET available_at=clock_timestamp() WHERE public_id=${f.job}`;expect(await worker.runOnce()).toBe(true);const r=[...reports.values()].find(r=>r.job_id===f.job);expect((await committed(f,r)).jobs[0]).toMatchObject({attempts:2})
})
it('FILES-SCAN-RUNTIME-007: public spoofing, missing client certificate, mixed identity and invalid callback fields never mutate domain data',async()=>{
 const f=await fixture(),before=await f.snapshot(),body={job_id:f.job,lease_token:randomUUID(),object_id:f.objectId,sha256:f.sha,scan_version:1,result:'clean'},count=requests.length
 const spoof=await fetch(webBase+path,{method:'POST',headers:{'content-type':'application/json','x-verified-service':'files.scan.result'},body:JSON.stringify(body)});expect(await spoof.json()).toMatchObject({ok:false,error:{code:'INVALID_SERVICE_SIGNATURE'}})
 await expect(db.service.send(serviceBase,path,body,{peer:null,signed:false})).rejects.toThrow()
 expect((await db.service.send(serviceBase,path,body,{signed:false,headers:{authorization:'Bearer forged'}})).body).toMatchObject({ok:false,error:{code:'INVALID_SERVICE_SIGNATURE'}})
 for(const invalid of [{...body,object_id:'invalid'},{...body,scan_version:'1'},{...body,tenant_id:f.tenant}])expect((await callback(invalid)).body).toMatchObject({ok:false,error:{code:'VALIDATION'}})
 expect(requests).toHaveLength(count);expect(await f.snapshot()).toEqual(before)
})

it.each(['clean','rejected'])('FILES-SCAN-RUNTIME-008: actual Messenger %s scan synchronizes its owned upload under restricted module policy',async verdict=>{
 const f=await fixture(Buffer.from(verdict==='rejected'?'TEST-INFECTED Messenger fixture':'Messenger clean fixture'),'messenger');expect(await worker.runOnce()).toBe(true);const r=[...reports.values()].find(r=>r.job_id===f.job),s=await committed(f,r,verdict==='rejected');expect(s.messenger).toHaveLength(1);expect(s.messenger[0]).toMatchObject({state:verdict==='rejected'?'rejected':'ready',failure_code:verdict==='rejected'?'FILE_SCAN_REJECTED':null,size_bytes:String(Buffer.from(verdict==='rejected'?'TEST-INFECTED Messenger fixture':'Messenger clean fixture').length),sha256:f.sha,storage_key:f.key});const before=await f.snapshot();expect((await callback(result(r))).body.ok).toBe(true);expect(await f.snapshot()).toEqual(before)
})

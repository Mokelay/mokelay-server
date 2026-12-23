import {randomUUID} from 'node:crypto'
import {converter} from '../helpers/docs-converter'
import {expect,it} from 'vitest'
import type {ApplicationRelease} from 'mokelay-server-core/utils/application-release'
import {assertLarkApiData,recordLarkEvidence,auditedFetch} from '../helpers/lark-evidence'
import {docsFixture,docsErrorMap} from '../helpers/docs-fixture'
import {blobs,digest,scannerCalls} from '../helpers/messenger-m2-storage'
import {DslWorker} from '../../server/utils/lark/worker'
import {MysqlWorkerDatabase} from '../../server/utils/lark/mysql-worker-database'

const uuid='a37ede5b-3600-5168-9279-ec90a4305cbf'
const entry:ApplicationRelease['http'][number]={uuid,method:'GET',module:'docs',transport:'protocol',auth:'session',credentialKinds:['cookie'],
 path:'/api/lark/'+uuid,protocolPolicy:'files.download',origin:{operationId:'docExportDownload',method:'GET',path:'/api/docs/v1/jobs/{job_id}/content'},errorMap:docsErrorMap}
const f=docsFixture(['docExportCreate','docExportDownload','docJobGet','docJobRetry','docImportCreate'],{entries:[entry],
 jobs:['jobs/docs.import.json','jobs/docs.export.json'],extraContracts:['contracts/docs/db-read-docs-relation-target.json']})
async function run(kind:string){
 const sql=await MysqlWorkerDatabase.open(f.database.workerUrl),events:any[]=[]
 const worker=new DslWorker(sql,'docs-transform',()=>f.app.snapshot(),f.app.runtime,e=>{events.push(e);recordLarkEvidence('worker',e)})
 try{
   for(let i=0;i<40;i++){
     if(!await worker.runOnce())break
     if(events.at(-1)?.kind===kind)break
   }
   expect(events.at(-1),JSON.stringify(events.at(-1))).toMatchObject({kind,event:'completed'})
 }finally{await worker.stop();await sql.end()}
}
it('TC-DOC-EXPORT-01/02 and JOBS-02 · pinned revision, conversion rejection, retry, independent scan, Range and expiry',async()=>{
 const {owner,viewer,db,id,resource_id}=await f.seed(),title='Frozen bytes for Docs'
 const content=JSON.stringify({schema_version:1,blocks:[{id:randomUUID(),text:title,type:'paragraph'}]})
 await db.admin`UPDATE feishu_admin.doc_content SET render_json=${content},block_count=1,head_seq=1 WHERE resource_id=${id}`
 const body={resource_id,format:'md'},key=randomUUID()
 const created=await f.request(owner,'docExportCreate',body,{key})
 expect(created,created.error?.code).toMatchObject({ok:true,data:{resource_id,kind:'export',format:'md',state:'pending',version:1}})
 expect(await f.request(owner,'docExportCreate',body,{key})).toEqual(created)
 const job_id=created.data.id,cmd={job_id}
 const path=f.base+entry.path+'?job_id='+job_id
 expect(await f.request(viewer,'docJobGet',cmd)).toMatchObject({ok:false,error:{code:'FORBIDDEN'}})
 assertLarkApiData('docExportCreate','One command retains a frozen export snapshot and durable queue',
   await db.admin`SELECT v.render_json,v.reason,q.kind,q.state FROM feishu_admin.doc_job j JOIN feishu_admin.doc_version v ON v.id=j.version_id JOIN feishu_admin.platform_job q ON q.id=j.platform_job_id WHERE j.public_id=${job_id}`,
   [{render_json:JSON.parse(content),reason:'export',kind:'docs.export',state:'pending'}])
 await db.admin`UPDATE feishu_admin.doc_content SET render_json='{"schema_version":1,"blocks":[]}',block_count=0,head_seq=2 WHERE resource_id=${id}`
 converter.mode='reject';await run('docs.export')
 const state=()=>f.request(owner,'docJobGet',cmd)
 const failed=await state()
 expect(failed,JSON.stringify(failed)).toMatchObject({ok:true,data:{state:'failed',version:2,error_code:'CONVERSION_REJECTED'}})
 assertLarkApiData('docJobGet','Job state reflects the exact domain error without exposing object storage details',
   await db.admin`SELECT state,error_code,row_version FROM feishu_admin.doc_job WHERE public_id=${job_id}`,
   [{state:failed.data.state,error_code:failed.data.error_code,row_version:String(failed.data.version)}])
 const options={ifMatch:'"2"',key:randomUUID()}
 expect(await f.request(owner,'docJobRetry',cmd,{ifMatch:'"1"'})).toMatchObject({ok:false,error:{code:'VERSION_CONFLICT'}})
 const retry=await f.request(owner,'docJobRetry',cmd,options)
 expect(retry,retry.error?.code).toMatchObject({ok:true,data:{state:'pending',version:3,id:job_id}})
 expect(await f.request(owner,'docJobRetry',cmd,options)).toEqual(retry)
 converter.mode='accept';await run('docs.export')
 const completed=await state()
 expect(completed,JSON.stringify(completed)).toMatchObject({ok:true,data:{state:'succeeded',version:4,id:job_id}})
 expect(scannerCalls).toContain('scan')
 assertLarkApiData('docJobRetry','One domain job and two confirmed queue receipts with distinct generations',
   await db.admin`SELECT j.state,j.source_event_id FROM feishu_admin.platform_job j JOIN feishu_admin.platform_consumer_receipt r ON r.consumer=j.kind
     AND r.source_event_id LIKE CONCAT(j.public_id,':%') WHERE j.kind='docs.export' AND j.tenant_id=${owner.t} ORDER BY j.id`,
   [1,3].map(n=>({state:'succeeded',source_event_id:'docs.export:'+job_id+':'+n})))
 const response=await auditedFetch(path,{headers:{...owner.cookie,Range:'bytes=0-5'}})
 expect(response.status,response.status!==206?await response.text():'').toBe(206)
 expect(response.headers.get('content-range')).toBe('bytes 0-5/'+Buffer.byteLength(title))
 expect(Buffer.from(await response.arrayBuffer()).toString()).toBe('Frozen')
 const download=await auditedFetch(path,{headers:owner.cookie})
 const bytes=Buffer.from(await download.arrayBuffer())
 expect(bytes.toString()).toBe(title)
 const stored=await db.admin`SELECT o.sha256,o.size_bytes,o.scan_state,o.object_state,b.usage FROM feishu_admin.doc_job j JOIN feishu_admin.stored_object o ON o.id=j.result_object_id
    JOIN feishu_admin.doc_file_binding b ON b.stored_object_id=o.id AND b.version_id=j.version_id JOIN feishu_admin.file_reference r ON r.binding_public_id=b.public_id
    WHERE j.public_id=${job_id} AND r.removed_at IS NULL`
 assertLarkApiData('docExportDownload','Full stream digest equals authorized object version',{bytes:bytes.length,objectSha256:stored[0]!.sha256,sha256:digest(bytes),range:null},
  {bytes:Buffer.byteLength(title),objectSha256:digest(Buffer.from(title)),sha256:digest(Buffer.from(title)),range:null})
 assertLarkApiData('docExportDownload','Authorized bytes match the scanner digest and currently active Files reference',stored,[{sha256:digest(bytes),size_bytes:String(bytes.length),scan_state:'clean',object_state:'ready',usage:'export'}])
 await db.admin`UPDATE feishu_admin.doc_job SET expires_at=now()-interval '1 day' WHERE public_id=${job_id}`
 expect((await auditedFetch(path,{headers:{...owner.cookie,Range:'bytes=6-7'}})).status).toBe(404)
},80000)

it('TC-DOC-IMPORT-01 · commit a scanned import to the initial empty target and reject changes made during conversion',async()=>{
 const {owner,db,editor,resource_id,id}=await f.seed()
 async function prepare(rid:string){
   const bytes=Buffer.from('已导入的正文'),sha=digest(bytes),version=randomUUID(),object_id=randomUUID()
   const key='lark/'+owner.t+'/objects/'+object_id
   const [managed]=await db.admin`INSERT INTO feishu_admin.managed_resource(tenant_id,kind,external_key,title,owner_member_id,status)
      VALUES(${owner.t},'file',${randomUUID()},'Import',${owner.m},'active') RETURNING id`
   const [object]=await db.admin`INSERT INTO feishu_admin.stored_object(tenant_id,resource_id,public_id,provider,bucket,object_key,version_key,sha256,content_type,original_name,size_bytes,object_state,scan_state,expires_at)
      VALUES(${owner.t},${managed!.id},${object_id},'s3','private-files',${key},${version},${sha},'text/markdown','import.md',${String(bytes.length)},'ready','clean',now()+interval '1 day') RETURNING id`
   await db.admin`INSERT INTO feishu_admin.file_upload(tenant_id,stored_object_id,uploader_tenant_id,uploader_member_id,purpose,target_public_id,expected_sha256,expected_bytes,idempotency_key,request_hash,state,expires_at)
      VALUES(${owner.t},${object!.id},${owner.t},${owner.m},'docs',${rid},${sha},${String(bytes.length)},${randomUUID()},${sha},'ready',now()+interval '1 day')`
   blobs.set('/private-files/'+key,{bytes,version})
   return {resource_id:rid,object_id,format:'md'}
 }
 converter.mode='accept'
 const args=await prepare(resource_id),opts={key:randomUUID(),ifMatch:'"1"'}
 expect(await f.request(editor,'docImportCreate',args,opts)).toMatchObject({ok:false,error:{code:'FORBIDDEN'}})
 const job=await f.request(owner,'docImportCreate',args,opts)
 expect(job,job.error?.code).toMatchObject({ok:true,data:{kind:'import',format:'md',version:1,state:'pending'}})
 expect(await f.request(owner,'docImportCreate',args,opts)).toEqual(job)
 await run('docs.import')
 const after=await f.request(owner,'docJobGet',{job_id:job.data.id})
 expect(after,JSON.stringify(after)).toMatchObject({ok:true,data:{state:'succeeded',version:2}})
 const [row]=await db.admin`SELECT c.epoch,c.render_json,c.block_count,r.row_version FROM feishu_admin.doc_content c JOIN feishu_admin.doc_resource r ON r.id=c.resource_id WHERE c.resource_id=${id}`
 assertLarkApiData('docImportCreate','Successful conversion installs a fresh document epoch and one resource version increment',
    [row!.epoch,row!.row_version,row!.block_count,(row!.render_json as any).blocks[0].text],['2','2',1,'已导入的正文'])
 const retried=await f.resource(owner,{title:'Retry after an unavailable converter'})
 const retryJob=await f.request(owner,'docImportCreate',await prepare(retried.publicId),{ifMatch:'"1"'})
 expect(retryJob).toMatchObject({ok:true,data:{kind:'import',state:'pending',version:1}})
 converter.mode='reject'
 await run('docs.import')
 const command={job_id:retryJob.data.id}
 expect(await f.request(owner,'docJobGet',command)).toMatchObject({ok:true,data:{state:'failed',version:2,error_code:'CONVERSION_REJECTED'}})
 expect(await db.admin`SELECT epoch,block_count FROM feishu_admin.doc_content WHERE resource_id=${retried.id}`).toEqual([{epoch:'1',block_count:0}])
 const retryOptions={ifMatch:'"2"',key:randomUUID()}
 const next=await f.request(owner,'docJobRetry',command,retryOptions)
 expect(next).toMatchObject({ok:true,data:{state:'pending',version:3,id:command.job_id}})
 expect(await f.request(owner,'docJobRetry',command,retryOptions)).toEqual(next)
 converter.mode='accept'
 await run('docs.import')
 expect(await f.request(owner,'docJobGet',command)).toMatchObject({ok:true,data:{state:'succeeded',version:4}})
 assertLarkApiData('docJobRetry','Rejected import retried once with distinct receipts, applied exactly once',
   await db.admin`SELECT j.source_event_id,j.state,c.epoch,c.head_seq,c.block_count FROM feishu_admin.platform_job j
     JOIN feishu_admin.platform_consumer_receipt r ON r.consumer=j.kind AND r.source_event_id LIKE CONCAT(j.public_id,':%')
     JOIN feishu_admin.doc_content c ON c.resource_id=${retried.id}
     WHERE j.kind='docs.import' AND j.tenant_id=${owner.t} AND j.source_event_id LIKE ${'docs.import:'+command.job_id+':%'} ORDER BY j.id`,
   [1,3].map(n=>({source_event_id:'docs.import:'+command.job_id+':'+n,state:'succeeded',epoch:'2',head_seq:'0',block_count:1})))
 const target=await f.resource(owner,{title:'Edit while importing'}),body=await prepare(target.publicId)
 const second=await f.request(owner,'docImportCreate',body,{ifMatch:'"1"'})
 expect(second).toMatchObject({ok:true})
 await db.admin`UPDATE feishu_admin.doc_content SET head_seq=1 WHERE resource_id=${target.id}`
 await run('docs.import')
 expect(await f.request(owner,'docJobGet',{job_id:second.data.id})).toMatchObject({ok:true,data:{state:'failed'}})
 expect(converter.requests).not.toContain(second.data.id)
 expect(await db.admin`SELECT head_seq,epoch FROM feishu_admin.doc_content WHERE resource_id=${target.id}`).toEqual([{head_seq:'1',epoch:'1'}])
},80000)


it('TC-DOC-EXPORT-02 · scanner rejection and quota rollback never publish a candidate object',async()=>{
 const {owner,db,id,resource_id}=await f.seed(),text='Shared quotas'
 const content=JSON.stringify({schema_version:1,blocks:[{id:randomUUID(),type:'paragraph',text}]})
 await db.admin`UPDATE feishu_admin.doc_content SET render_json=${content},block_count=1,head_seq=1 WHERE resource_id=${id}`
 const [scope]=await db.admin`INSERT INTO feishu_admin.scope_set(tenant_id,name,base_mode) VALUES(${owner.t},'Export scope','all') RETURNING id`
 for(const code of ['storage.bytes','docs.bytes'])await db.admin`INSERT INTO feishu_admin.quota_rule(tenant_id,scope_id,quota_code,period,limit_value,priority,enforcement)
   VALUES(${owner.t},${scope!.id},${code},'total',100,100,'block')`
 const attempt=async()=>{
   const cmd=await f.request(owner,'docExportCreate',{resource_id,format:'md'})
   expect(cmd,cmd.error?.message).toMatchObject({ok:true})
   await run('docs.export')
   const status=await f.request(owner,'docJobGet',{job_id:cmd.data.id})
   expect(status.ok,status.error?.message).toBe(true)
   return status.data
 }
 const unpublished=async(job:any)=>{
   assertLarkApiData('docJobGet','Failure leaves no readable object or download reference',
      await db.admin`SELECT state,error_code,result_object_id FROM feishu_admin.doc_job WHERE public_id=${job.id}`,
      [{state:'failed',error_code:job.error_code,result_object_id:null}])
   expect(await db.admin`SELECT id FROM feishu_admin.doc_file_binding WHERE resource_id=${id}`).toEqual([])
   expect(await db.admin`SELECT id FROM feishu_admin.quota_reservation WHERE tenant_id=${owner.t}`).toEqual([])
   const unavailable=await auditedFetch(f.base+entry.path+'?job_id='+job.id,{headers:owner.cookie})
   expect(unavailable.status).toBe(409)
   expect(await unavailable.json()).toMatchObject({ok:false,error:{code:'JOB_NOT_READY'}})
 }
 converter.mode='malicious'
 const scanned=await attempt()
 expect(scanned).toMatchObject({state:'failed',error_code:'SCAN_REJECTED'})
 await unpublished(scanned)
 converter.mode='accept'
 await db.admin`UPDATE feishu_admin.quota_rule SET limit_value=2 WHERE tenant_id=${owner.t} AND quota_code='docs.bytes'`
 const blocked=await attempt()
 expect(blocked).toMatchObject({state:'failed'})
 await unpublished(blocked)
 await db.admin`UPDATE feishu_admin.quota_rule SET limit_value=100 WHERE tenant_id=${owner.t} AND quota_code='docs.bytes'`
 const accepted=await attempt()
 expect(accepted).toMatchObject({state:'succeeded'})
 assertLarkApiData('docExportCreate','Only accepted bytes count toward each of Docs and storage total quota',
   await db.admin`SELECT quota_code_snapshot,quantity,status FROM feishu_admin.quota_reservation WHERE tenant_id=${owner.t} ORDER BY quota_code_snapshot`,
   ['docs.bytes','storage.bytes'].map(quota_code_snapshot=>({quota_code_snapshot,quantity:Buffer.byteLength(text)+'.000000',status:'committed'})))
},80000)

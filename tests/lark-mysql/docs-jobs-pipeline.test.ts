import {randomUUID,randomBytes} from 'node:crypto'
import {readFile} from 'node:fs/promises'
import {expect,it,vi} from 'vitest'
import type {ApplicationRelease} from 'mokelay-server-core/utils/application-release'
import {login} from '../helpers/messenger-m2-login'
import {converter} from '../helpers/docs-converter'
import {blobs,digest,scannerCalls} from '../helpers/messenger-m2-storage'
import {assertLarkApiData,auditedFetch,recordLarkEvidence,recordTestRelease} from '../helpers/lark-evidence'
import {assertLarkFileBytes} from '../helpers/lark-file-evidence'
import {createLarkMysqlTestDatabase} from '../helpers/lark-mysql'
import {startLarkWeb,startLarkWorker,stopLarkProcess} from '../helpers/lark-process'

it('DOC-PACK-02 · password login, upload and scan, import, watched rename, search, export and receipts through packaged Web and Worker',async()=>{
 const db=await createLarkMysqlTestDatabase()
 let web:Awaited<ReturnType<typeof startLarkWeb>>|undefined,worker:Awaited<ReturnType<typeof startLarkWorker>>|undefined
 try{
  const bytes=await readFile('server/assets/lark/manifest.json'),manifest=JSON.parse(bytes.toString()) as ApplicationRelease
  recordTestRelease(manifest.releaseId,digest(bytes))
  if(process.env.LARK_DOCS_RELEASE)expect(manifest.releaseId).toBe(process.env.LARK_DOCS_RELEASE)
  const path=(id:string)=>{
    const module=id.startsWith('doc')?'docs':id.startsWith('file')?'files':'auth'
    const entry=manifest.http.find(e=>e.module===module&&e.origin.operationId===id)
    if(!entry)throw Error('Missing registered operation '+id)
    return entry.path
  }
  const env:NodeJS.ProcessEnv={...process.env,LARK_AUTH_NATIVE_AUTHORIZE_URL:'https://auth.example.test'+path('NATIVE_AUTH_AUTHORIZE'),
    LARK_AUTH_NATIVE_CLIENTS:JSON.stringify([{client_id:'host.ios',platform:'ios',redirect_uris:['https://native.test/callback']}])}
  for(const k of ['ORGANIZATION_CURSOR','ORGANIZATION_FIELD','MESSENGER_CURSOR','MESSENGER_TICKET','TASKS_CURSOR','CALENDAR_CURSOR','DOCS_CURSOR','DOCS_LINK'])
    env['LARK_'+k+'_KEY_B64']=randomBytes(32).toString('base64')
  delete env.LARK_ASSET_DIR
  web=await startLarkWeb(env)
  const base=web.base,route=(id:string)=>base+path(id)
  const owner=await login(db.admin,base,route),watcher=await login(db.admin,base,route,owner.t)
  const tenant=owner.t
  async function json(id:string,args:Record<string,unknown>,actor=owner,verb:'GET'|'POST'='POST',version?:number){
    const endpoint=new URL(route(id))
    const headers:Record<string,string>={...actor.cookie}
    if(verb==='GET'){
      for(const [k,v] of Object.entries(args))endpoint.searchParams.set(k,String(v))
    }else{
      headers['content-type']='application/json'
      headers['idempotency-key']=randomUUID()
      if(version)headers['if-match']='"'+version+'"'
    }
    const response=await auditedFetch(endpoint,{method:verb,headers,...(verb==='POST'?{body:JSON.stringify(args)}:{})})
    const value=await response.json()
    expect(value.ok,id+': '+JSON.stringify(value.error)).toBe(true)
    return value.data
  }
  const space=await json('docSpaceCreate',{name:'Personal',kind:'personal'})
  const doc=await json('docCreate',{space_id:space.id,kind:'document',title:'Pipeline source'})
  const resource_id=doc.id
  const [resource]=await db.admin`SELECT id,owner_member_id FROM feishu_admin.doc_resource WHERE tenant_id=${tenant} AND public_id=${resource_id}`
  assertLarkApiData('docCreate','The authenticated account owns the initial document',resource!.owner_member_id,owner.m)
  const id=resource!.id
  const text='完整性验证 '+randomUUID(),source=Buffer.from(text),sha256=digest(source)
  const intent=await json('fileUploadCreate',{purpose:'docs',target_id:resource_id,name:'input.txt',mime_type:'text/plain',bytes:source.length,sha256})
  const upload_id=intent.upload_id,object_id=intent.object.object_id
  const stored=async()=>{
    const [r]=await db.admin`SELECT u.state,u.purpose,u.target_public_id,u.uploader_member_id,s.object_key,s.version_key,s.sha256,s.size_bytes,s.object_state,s.scan_state
      FROM feishu_admin.file_upload u JOIN feishu_admin.stored_object s ON s.id=u.stored_object_id AND s.tenant_id=u.tenant_id
      WHERE u.public_id=${upload_id} AND s.tenant_id=${tenant} AND s.public_id=${object_id}`
    return r!
  }
  const registered=await stored()
  assertLarkApiData('fileUploadCreate','Registered attachment intent bound to the newly created document',[registered.purpose,registered.target_public_id,registered.uploader_member_id],['docs',resource_id,owner.m])
  const put=await auditedFetch(route('fileUploadContent')+'?upload_id='+upload_id,{
    method:'PUT',headers:{...owner.cookie,'Content-Type':'application/octet-stream','Idempotency-Key':randomUUID()},
    body:new Blob([new Uint8Array(source)])})
  const uploaded=await put.json()
  expect(uploaded,uploaded.error?.message).toMatchObject({ok:true,data:{state:'uploaded',upload_id}})
  const saved=await stored(),immutable=blobs.get('/private-files/'+saved.object_key)!
  assertLarkFileBytes('fileUploadContent','S3 candidate version and bytes',immutable.bytes,
     {size_bytes:String(saved.size_bytes),sha256:String(saved.sha256),version_key:String(saved.version_key)},{bytes:source,versionKey:immutable.version})
  const complete=await json('fileUploadComplete',{upload_id,sha256})
  expect(complete).toMatchObject({state:'scanning',upload_id})
  worker=await startLarkWorker({...env,LARK_WORKER_DATABASE_URL:db.workerUrl})
  const wait={timeout:35000,interval:250}
  await vi.waitFor(async()=>expect(await stored()).toMatchObject({state:'ready',object_state:'ready',scan_state:'clean'}),wait)
  assertLarkApiData('fileUploadComplete','Immutable input passed the scanner before import',[(await stored()).scan_state,...scannerCalls],['clean','inspect','scan'])
  const imported=await json('docImportCreate',{resource_id,object_id,format:'md'},owner,'POST',1)
  const state=async(job_id:string)=>{
    const [r]=await db.admin`SELECT state,error_code FROM feishu_admin.doc_job WHERE tenant_id=${tenant} AND public_id=${job_id}`
    return r
  }
  await vi.waitFor(async()=>expect(await state(imported.id)).toEqual({state:'succeeded',error_code:null}),wait)
  const status=await json('docJobGet',{job_id:imported.id},owner,'GET')
  assertLarkApiData('docJobGet','Public import status matches domain job in MySQL',await state(imported.id),{state:status.state,error_code:status.error_code})
  const [body]=await db.admin`SELECT epoch,head_seq,render_json,block_count FROM feishu_admin.doc_content WHERE resource_id=${id}`
  assertLarkApiData('docImportCreate','Committed import replaces the empty revision with the exact uploaded text',
   [body!.epoch,body!.head_seq,body!.block_count,(body!.render_json as any).blocks[0].text],['2','0',1,text])
  const [principal]=await db.admin`SELECT m.public_id AS principal_id,t.public_id AS principal_tenant_id FROM feishu_admin.member m JOIN feishu_admin.tenant t ON t.id=m.tenant_id WHERE m.id=${watcher.m}`
  await json('docGrantUpsert',{resource_id,principal_kind:'member',...principal,role:'viewer'})
  assertLarkApiData('docGrantUpsert','Grant binds the second signed-in member',await db.admin`SELECT principal_public_id,role FROM feishu_admin.doc_acl WHERE resource_id=${id}`,[{principal_public_id:principal!.principal_id,role:'viewer'}])
  await json('docWatchSet',{resource_id,watching:true},watcher)
  assertLarkApiData('docWatchSet','Only the intended account subscribes to this document',
     await db.admin`SELECT member_id FROM feishu_admin.doc_personal WHERE resource_id=${id} AND watching=true`,[{member_id:watcher.m}])
  const title='更新后的文档 '+randomUUID()
  const docVersion=await json('docGet',{resource_id},owner,'GET')
  const renamed=await json('docRename',{resource_id,title},owner,'POST',docVersion.version)
  assertLarkApiData('docRename','Rename commits on the latest resource version',
     await db.admin`SELECT title,row_version FROM feishu_admin.doc_resource WHERE id=${id}`,[{title,row_version:String(renamed.version)}])
  const notify=async()=>db.admin`SELECT n.public_id,n.state FROM feishu_admin.doc_notification n JOIN feishu_admin.doc_event e ON e.id=n.event_id
    WHERE n.recipient_member_id=${watcher.m} AND e.resource_id=${id} AND e.resource_version=${String(renamed.version)}`
  await vi.waitFor(async()=>expect(await notify()).toHaveLength(1),wait)
  const feed=await json('docNotificationList',{},watcher,'GET')
  const notification=feed.items.find((item:any)=>item.resource_id===resource_id&&item.summary===title)
  assertLarkApiData('docNotificationList','Committed metadata event delivered to the authorized watcher',await notify(),[{public_id:notification.id,state:'delivered'}])
  await json('docNotificationRead',{notification_id:notification.id},watcher)
  assertLarkApiData('docNotificationRead','Recipient acknowledgement is durable',await db.admin`SELECT public_id FROM feishu_admin.doc_notification WHERE public_id=${notification.id} AND read_at IS NOT NULL`,[{public_id:notification.id}])
  const search=()=>db.admin`SELECT title,body_text FROM feishu_admin.doc_search WHERE resource_id=${id}`
  await vi.waitFor(async()=>expect(await search()).toEqual([{title,body_text:text}]),wait)
  const results=await json('docSearch',{q:'完整性验证'},watcher,'GET')
  expect(results.items[0]).toMatchObject({resource:{id:resource_id,title},snippet:text})
  assertLarkApiData('docSearch','Visible search result equals the authoritative title and body projection',await search(),[{title:results.items[0].resource.title,body_text:results.items[0].snippet}])
  const exported=await json('docExportCreate',{resource_id,format:'md'})
  await vi.waitFor(async()=>expect(await state(exported.id)).toEqual({state:'succeeded',error_code:null}),wait)
  const [out]=await db.admin`SELECT s.sha256,s.size_bytes,s.scan_state,s.object_state FROM feishu_admin.stored_object s JOIN feishu_admin.doc_job j ON j.result_object_id=s.id WHERE j.public_id=${exported.id}`
  assertLarkApiData('docExportCreate','Export processed independently of the upload and rescanned before release',out,
      {sha256,size_bytes:String(source.length),scan_state:'clean',object_state:'ready'})
  expect(converter.requests).toEqual([imported.id,exported.id])
  expect(scannerCalls).toEqual(['inspect','scan','scan'])
  const download=await auditedFetch(route('docExportDownload')+'?job_id='+exported.id,{headers:owner.cookie})
  expect(download.status).toBe(200)
  const output=Buffer.from(await download.arrayBuffer())
  assertLarkApiData('docExportDownload','Packaged round-trip preserves source bytes',
      {bytes:output.length,objectSha256:out!.sha256,sha256:digest(output),range:null},{bytes:source.length,objectSha256:sha256,sha256,range:null})
  const receipts=async()=>db.admin`SELECT j.public_id,j.kind,j.state,j.attempts,r.consumer,r.source_event_id,r.resource_version FROM feishu_admin.platform_job j
       LEFT JOIN feishu_admin.platform_consumer_receipt r ON r.consumer=j.kind AND r.source_event_id LIKE CONCAT(j.public_id,':%')
       WHERE j.tenant_id=${tenant} AND j.kind IN ('docs.import','docs.export','docs.search','docs.notify') ORDER BY j.id`
  await vi.waitFor(async()=>{
    const rows=await receipts()
    expect(new Set(rows.map(r=>r.kind))).toEqual(new Set(['docs.import','docs.export','docs.search','docs.notify']))
    expect(new Set(rows.map(r=>r.public_id)).size).toBe(rows.length)
    for(const r of rows){
     expect(r).toMatchObject({state:'succeeded',attempts:1,consumer:r.kind})
     expect(String(r.source_event_id).startsWith(String(r.public_id)+':')).toBe(true)
    }
  },wait)
  const confirmed=await receipts()
  assertLarkApiData('docRename','Packaged worker completed each enqueued job and wrote exactly one receipt per job',confirmed,
     confirmed.map(item=>({...item,consumer:item.kind,state:'succeeded',attempts:1})))
  for(const receipt of confirmed)recordLarkEvidence('worker',{runtime:'packaged Web + Worker',state:'succeeded',event:'completed',kind:receipt.kind,
      releaseId:manifest.releaseId,webStartupMs:web.startupMs,workerStartupMs:worker.startupMs,receipt})
  recordLarkEvidence('worker',{releaseId:manifest.releaseId,webStartupMs:web.startupMs,workerStartupMs:worker.startupMs,
     receipts:confirmed,conversionRequests:converter.requests,scans:scannerCalls,providers:'controlled loopback scanner, converter and S3'})
 }finally{
  if(worker)await stopLarkProcess(worker.child)
  if(web)await stopLarkProcess(web.child)
  await db.close()
 }
},420000)

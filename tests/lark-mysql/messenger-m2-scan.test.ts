import { createServer } from 'node:http'
import { createHash, randomUUID, randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import type { ApplicationRelease } from 'mokelay-server-core/utils/application-release'
import { createLarkApplication } from '../../server/utils/lark/application'
import { startServiceListener, closeServiceListener } from '../../server/utils/service-listener'
import { createLarkMysqlTestDatabase } from '../helpers/lark-mysql'
import { larkCandidateRelease } from '../helpers/lark-candidate-release'
import { assertLarkApiData } from '../helpers/lark-evidence'
import { scanEntry } from '../helpers/messenger-m2-scan'
const {path,uuid} = scanEntry
let db: Awaited<ReturnType<typeof createLarkMysqlTestDatabase>>, tls: Awaited<ReturnType<typeof startServiceListener>>, base:string
const reports=new Map<string,unknown>()
let requests=0
const provider=createServer(async (req,res)=>{
 const chunks:Buffer[]=[]
 for await(const part of req) chunks.push(Buffer.from(part))
 const body=JSON.parse(Buffer.concat(chunks).toString())
 if(req.headers.authorization!=='Bearer controlled-private-test'||req.headers['x-mokelay-profile']!=='scan-report'
    ||req.headers['x-mokelay-source']!=='mtls'||req.headers['x-mokelay-service-binding']!=='files.scan.result'
    ||Object.keys(body).sort().join(',')!=='job_id,lease_token'){ res.writeHead(403).end('{}');return }
 requests++
 const report=reports.get(body.job_id+':'+body.lease_token)
 res.writeHead(report?200:404).end(JSON.stringify(report??{}))
})
beforeAll(async()=>{
  db=await createLarkMysqlTestDatabase()
  await new Promise<void>(done=>provider.listen(0,'127.0.0.1',done))
  vi.stubEnv('LARK_FILES_SCANNER_CONFIG',JSON.stringify({url:'http://127.0.0.1:'+(provider.address() as {port:number}).port+'/scan', token:'controlled-private-test', storageProfile:'runtime-test',bucket:'private-files',allowLoopbackTest:true,timeoutMs:10000}))
  const current=JSON.parse(await readFile('server/assets/lark/manifest.json','utf8')) as ApplicationRelease
  const expected=process.env.LARK_MESSENGER_RELEASE
  let app: ReturnType<typeof createLarkApplication>
  if (expected) {
    expect(current.releaseId).toBe(expected)
    expect(current.http.find(e=>e.uuid===uuid)).toEqual(scanEntry)
    for (const key of ['LARK_ORGANIZATION_CURSOR_KEY_B64','LARK_ORGANIZATION_FIELD_KEY_B64','LARK_MESSENGER_CURSOR_KEY_B64']) vi.stubEnv(key,randomBytes(32).toString('base64'))
    vi.stubEnv('LARK_AUTH_NATIVE_AUTHORIZE_URL','https://auth.example.test'+current.http.find(e=>e.origin.operationId==='NATIVE_AUTH_AUTHORIZE')!.path)
    vi.stubEnv('LARK_AUTH_NATIVE_CLIENTS',JSON.stringify([{client_id:'host.ios',platform:'ios',redirect_uris:['https://native.test/callback']}]))
    app=createLarkApplication({readAsset:path=>readFile('server/assets/lark/'+path,'utf8')})
  } else {
    const contracts=current.assets.filter(a=>a.kind==='contract').map(a=>a.path)
    const release=await larkCandidateRelease([scanEntry],{[uuid]:'apis/messenger_scan_result.json'},
      'messenger-m2-scan-development',['jobs/files.scan.json'],[...contracts,'contracts/messenger/m2-scan-result.request.json','contracts/messenger/m2-scan-result.response.json'])
    app=createLarkApplication({readAsset:release.readAsset})
  }
  await app.snapshot()
  tls=await startServiceListener({...db.service.certs.server,ca:db.service.certs.ca,host:'127.0.0.1',port:0},[path],app.handler)
  base='https://127.0.0.1:'+(tls.address() as {port:number}).port
},120000)
afterAll(async()=>{ if(tls) await closeServiceListener(tls); provider.closeAllConnections(); if (provider.listening) await new Promise<void>(done=>provider.close(()=>done())); vi.unstubAllEnvs(); await db?.close() })
async function fixture(purpose='docs',mime='text/plain',verdict='clean',bytes=12,rowVersion='3'){
 const[t]=await db.admin`INSERT INTO feishu_admin.tenant(code,name) VALUES(${randomUUID()},'Scan callbacks') RETURNING id`,tenant=String(t!.id)
 const[m]=await db.admin`INSERT INTO feishu_admin.member(tenant_id,public_id,display_name,account_status) VALUES(${tenant},${randomUUID()},'Scanner member','active') RETURNING id`,member=String(m!.id)
 const id=randomUUID(),uploadId=randomUUID(),job=randomUUID(),lease=randomUUID(),key='lark/'+tenant+'/objects/'+randomUUID(),sha=createHash('sha256').update('immutable bytes '+id).digest('hex'),payload={object_id:id,scan_version:'1'}
 const[r]=await db.admin`INSERT INTO feishu_admin.managed_resource(tenant_id,kind,external_key,title,owner_member_id,size_bytes,status) VALUES(${tenant},'file',${'files:'+id},'File',${member},${bytes},'active') RETURNING id`
 const[o]=await db.admin`INSERT INTO feishu_admin.stored_object(tenant_id,resource_id,public_id,provider,bucket,object_key,version_key,content_type,size_bytes,sha256,original_name,scan_state,object_state,scan_version,row_version) VALUES(${tenant},${r!.id},${id},'s3','private-files',${key},'version-1',${mime},${bytes},${sha},'file.bin','scanning','uploading',1,${rowVersion}) RETURNING id`
 await db.admin`INSERT INTO feishu_admin.file_upload(public_id,tenant_id,stored_object_id,uploader_tenant_id,uploader_member_id,purpose,expected_sha256,expected_bytes,state,idempotency_key,request_hash,expires_at) VALUES(${uploadId},${tenant},${o!.id},${tenant},${member},${purpose},${sha},${bytes},'scanning',${randomUUID()},${'a'.repeat(64)},clock_timestamp()+interval '1 day')`
 await db.admin`INSERT INTO feishu_admin.platform_job(public_id,tenant_id,kind,source_event_id,dedupe_key,payload,state,attempts,lease_owner,lease_token,lease_until) VALUES(${job},${tenant},'files.scan',${id},${id},${db.admin.json(payload)},'running',1,'scan-worker',${lease},clock_timestamp()+interval '1 minute')`
 if(purpose==='messenger'){
 const[c]=await db.admin`INSERT INTO feishu_admin.msg_conversation(public_id,owner_tenant_id,owner_member_id,kind,name,next_seq,member_limit,settings) VALUES(${randomUUID()},${tenant},${member},'group','Files',1,100,${db.admin.json({})}) RETURNING id`
 const[p]=await db.admin`INSERT INTO feishu_admin.msg_participant(public_id,conversation_id,identity_tenant_id,member_id,role,history_from_seq,joined_at,membership_version) VALUES(${randomUUID()},${c!.id},${tenant},${member},'owner',1,clock_timestamp(),1) RETURNING id`
 await db.admin`INSERT INTO feishu_admin.msg_upload(public_id,owner_tenant_id,conversation_id,uploader_participant_id,file_name,mime_type,size_bytes,sha256,storage_key,expires_at,state,media_kind) VALUES(${uploadId},${tenant},${c!.id},${p!.id},'File',${mime},${bytes},${sha},${key},clock_timestamp()+interval '1 day','scanning',${mime.startsWith('video/')?'video':'file'})`
 }
 const result={job_id:job,lease_token:lease,object_id:id,sha256:sha,scan_version:1,result:verdict}
 reports.set(job+':'+lease,{...result,scan_version:'1',object_key:key,version_key:'version-1',actual_mime:mime,bytes})
 const command={upload_id:uploadId,job_id:job,lease_token:lease,scan_version:1,sha256:sha,verdict:verdict==='rejected'?'infected':'clean'}
 const state=async()=>({
   jobs:await db.admin`SELECT kind,state,lease_owner,lease_token,lease_until FROM feishu_admin.platform_job WHERE tenant_id=${tenant} ORDER BY id`,
   receipt:await db.admin`SELECT consumer,source_event_id,resource_version,result_hash FROM feishu_admin.platform_consumer_receipt WHERE source_event_id LIKE ${job+':%'}`,
   object:await db.admin`SELECT public_id,object_state,scan_state,scan_version,row_version FROM feishu_admin.stored_object WHERE public_id=${id}`,
   upload:await db.admin`SELECT public_id,state,row_version FROM feishu_admin.file_upload WHERE public_id=${uploadId}`,
   projection:await db.admin`SELECT public_id,state,failure_code,row_version FROM feishu_admin.msg_upload WHERE public_id=${uploadId}`,
   audit:await db.admin`SELECT action,object_key FROM feishu_admin.audit_event WHERE object_key=${id}`,
   events:await db.admin`SELECT event_type,aggregate_key FROM feishu_admin.outbox_event WHERE aggregate_key=${id}`,
   messages:await db.admin`SELECT m.id FROM feishu_admin.msg_message m JOIN feishu_admin.msg_conversation c ON c.id=m.conversation_id WHERE c.owner_tenant_id=${tenant}`,
 })
 return {command,tenant,job,lease,id,state,result}
}
const callback=(command:object,key:string=randomUUID())=>db.service.send(base,path,command,
 {signed:false,peer:db.service.certs.files,headers:{'Idempotency-Key':key}})
function verified(response:Awaited<ReturnType<typeof callback>>){
 expect(response.body,JSON.stringify(response.body)).toMatchObject({ok:true})
 return response.body.data
}
function denied(response:Awaited<ReturnType<typeof callback>>,code:string) {
 expect(response.body,JSON.stringify(response.body)).toMatchObject({ok:false,error:{code}})
}
it('MSG-M2-SCAN-001: authenticated clean scan consumes the live lease and replays without another scanner report',async()=>{
 const f=await fixture('messenger'), key=randomUUID(),calls=requests
 const out=verified(await callback(f.command,key)), s=await f.state()
 expect(out).toEqual({id:f.command.upload_id,state:'ready',expires_at:expect.any(String)})
 expect(requests).toBe(calls+1)
 expect(s.messages).toHaveLength(0)
 expect(s.audit).toHaveLength(1)
 expect(s.events).toHaveLength(1)
 expect(s.receipt).toHaveLength(1)
 const canonical=Object.fromEntries(Object.keys(f.result).sort().map(k=>[k,f.result[k as keyof typeof f.result]]))
 const result_hash=createHash('sha256').update(JSON.stringify(canonical)).digest('hex')
 expect(s.receipt[0]).toEqual({consumer:'files.scan',source_event_id:f.job+':'+f.lease,resource_version:'1',result_hash})
 assertLarkApiData('scanResult','clean authoritative object and both projections advance exactly once and release lease',
   {objects:s.object,uploads:s.upload,projections:s.projection,jobs:s.jobs},
   {objects:[{public_id:f.id,object_state:'ready',scan_state:'clean',scan_version:'1',row_version:'4'}],
    uploads:[{public_id:out.id,state:'ready',row_version:'2'}],projections:[{public_id:out.id,state:'ready',failure_code:null,row_version:'2'}],
    jobs:[{kind:'files.scan',state:'succeeded',lease_owner:null,lease_token:null,lease_until:null}]})
 expect(verified(await callback(f.command,key))).toEqual(out)
 denied(await callback({...f.command,verdict:'infected'}),'IDEMPOTENCY_CONFLICT')
 expect(requests).toBe(calls+1)
 expect(await f.state()).toEqual(s)
})


it('MSG-M2-SCAN-002: duplicate infected callbacks create one rejection and one receipt',async()=>{
 const f=await fixture('messenger','text/plain','rejected')
 const [a,b]=await Promise.all([callback(f.command),callback(f.command)])
 const out=verified(a)
 expect(verified(b)).toEqual(out)
 expect(out).toMatchObject({id:f.command.upload_id,state:'rejected',failure_code:'FILE_SCAN_REJECTED'})
 const s=await f.state()
 expect(s.object).toMatchObject([{object_state:'rejected',scan_state:'rejected'}])
 expect(s.receipt).toHaveLength(1)
 expect(s.events).toHaveLength(1)
 expect(s.audit).toHaveLength(1)
 expect(s.messages).toHaveLength(0)
 assertLarkApiData('scanResult','duplicate infected callbacks retain rejection for Files and Messenger and cannot create a message',
  [s.upload[0]!.state,s.projection[0]!.state,s.projection[0]!.failure_code,s.jobs[0]!.state],['rejected','rejected','FILE_SCAN_REJECTED','succeeded'])
})
it('MSG-M2-SCAN-003: accepted video waits for one media job and cannot be sent as a ready file',async()=>{
 const f=await fixture('messenger','video/mp4')
 const out=verified(await callback(f.command)),s=await f.state()
 expect(out).toMatchObject({state:'processing'})
 expect(s.receipt).toHaveLength(1)
 expect(s.messages).toHaveLength(0)
 expect(verified(await callback(f.command))).toEqual(out)
 expect(await f.state()).toEqual(s)
 assertLarkApiData('scanResult','clean video is still processing until the deduplicated media job completes',
   [s.object[0]!.object_state,s.object[0]!.scan_state,s.projection[0]!.state,s.jobs.map(j=>[j.kind,j.state])],
   ['processing','clean','processing',[['files.scan','succeeded'],['messenger.media','pending']]])
})
it('MSG-M2-SCAN-004: wrong certificate, upload, purpose, lease or tenant never trigger a report request',async()=>{
 const f=await fixture('messenger'),other=await fixture('messenger'),docs=await fixture('docs'),n=requests
 const before=await Promise.all([f.state(),other.state(),docs.state()])
 const wrong=await db.service.send(base,path,f.command,{signed:false,peer:db.service.certs.messenger,headers:{'Idempotency-Key':randomUUID()}})
 expect(wrong.body).toMatchObject({ok:false})
 denied(await callback({...f.command,upload_id:other.command.upload_id}),'NOT_FOUND')
 denied(await callback({...f.command,job_id:other.job}),'NOT_FOUND')
 denied(await callback({...f.command,object_id:f.id}),'VALIDATION_FAILED')
 denied(await callback(docs.command),'NOT_FOUND')
 denied(await callback({...f.command,lease_token:randomUUID()}),'NOT_FOUND')
 expect(requests).toBe(n)
 assertLarkApiData('scanResult','service scope and upload-job-lease ownership checks reject before any effects',
   await Promise.all([f.state(),other.state(),docs.state()]),before)
})
it('MSG-M2-SCAN-005: expired and superseded leases cannot commit the old report',async()=>{
 const f=await fixture('messenger'),n=requests
 await db.admin`UPDATE feishu_admin.platform_job SET lease_until=clock_timestamp()-interval '1 second' WHERE public_id=${f.job}`
 const expired=await f.state()
 denied(await callback(f.command),'NOT_FOUND')
 expect(await f.state()).toEqual(expired)
 await db.admin`UPDATE feishu_admin.platform_job SET lease_token=${randomUUID()},lease_owner='replacement-worker',attempts=attempts+1,lease_until=clock_timestamp()+interval '1 minute' WHERE public_id=${f.job}`
 const replaced=await f.state()
 denied(await callback(f.command),'NOT_FOUND')
 expect(requests).toBe(n)
 assertLarkApiData('scanResult','old callback cannot modify the replacement job or commit Files and Messenger state',await f.state(),replaced)
})
it('MSG-M2-SCAN-006: callback verdict is not authoritative and a generation mismatch cannot write a receipt',async()=>{
 const f=await fixture('messenger'),before=await f.state()
 denied(await callback({...f.command,verdict:'infected'}),'ATTACHMENT_REJECTED')
 denied(await callback({...f.command,scan_version:2}),'NOT_FOUND')
 assertLarkApiData('scanResult','report disagreement and wrong generation retain the original lease and both scanning projections',await f.state(),before)
})


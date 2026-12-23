import { documentedRequest } from '../helpers/messenger-documented'
import { randomBytes, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { createApp, createRouter, toNodeListener } from 'h3'
import type { ApplicationRelease } from 'mokelay-server-core/utils/application-release'
import { createLarkApplication } from '../../server/utils/lark/application'
import { MysqlWorkerDatabase } from '../../server/utils/lark/mysql-worker-database'
import { DslWorker } from '../../server/utils/lark/worker'
import { createLarkMysqlTestDatabase } from '../helpers/lark-mysql'
import { larkCandidateRelease } from '../helpers/lark-candidate-release'
import { assertLarkApiData, auditedFetch, recordLarkEvidence } from '../helpers/lark-evidence'
import { assertLarkFileBytes } from '../helpers/lark-file-evidence'
import { blobs, digest, listen, objectReads, scannerCalls } from '../helpers/messenger-m2-storage'
import { login } from '../helpers/messenger-m2-login'
import { attachmentEntries } from '../helpers/messenger-m2-attachments'
type Actor = Awaited<ReturnType<typeof login>>
let db: Awaited<ReturnType<typeof createLarkMysqlTestDatabase>>, sql: MysqlWorkerDatabase, worker: DslWorker
let base: string, routes: Record<string,string>, owner: Actor, reader: Actor, outsider: Actor, conversation: string
const route = (operation: string) => base + routes[operation]
beforeAll(async () => {
  db = await createLarkMysqlTestDatabase()
  sql = await MysqlWorkerDatabase.open(db.workerUrl)
  for (const key of ['LARK_ORGANIZATION_CURSOR_KEY_B64', 'LARK_ORGANIZATION_FIELD_KEY_B64','LARK_MESSENGER_CURSOR_KEY_B64']) {
    vi.stubEnv(key, randomBytes(32).toString('base64'))
  }
  const current = JSON.parse(await readFile('server/assets/lark/manifest.json','utf8')) as ApplicationRelease
  const selected = ['AUTH_BOOTSTRAP','AUTH_FLOW_CREATE','AUTH_PASSWORD_VERIFY','AUTH_COMPLETE','groupCreate','messageSend','messageRecall']
  const expected = process.env.LARK_MESSENGER_RELEASE
  let app: ReturnType<typeof createLarkApplication>
  if (expected) {
    expect(current.releaseId).toBe(expected)
    for (const entry of attachmentEntries) expect(current.http.find(e=>e.uuid===entry.uuid)).toEqual(entry)
    const entries = current.http.filter(e => e.module === 'messenger' || e.module === 'auth')
    routes = Object.fromEntries(entries.map(e => [e.origin.operationId,e.path]))
    expect(routes.attachmentGet).toBe(current.http.find(e=>e.module==='messenger' && e.origin.operationId==='attachmentGet')!.path)
    vi.stubEnv('LARK_AUTH_NATIVE_AUTHORIZE_URL','https://auth.example.test'+routes.NATIVE_AUTH_AUTHORIZE)
    vi.stubEnv('LARK_AUTH_NATIVE_CLIENTS',JSON.stringify([{client_id:'host.ios',platform:'ios',redirect_uris:['https://native.test/callback']}]))
    app = createLarkApplication({readAsset:path=>readFile('server/assets/lark/'+path,'utf8')})
  } else {
    const entries = [...current.http.filter(e => (e.module === 'messenger' || e.module === 'auth') && selected.includes(e.origin.operationId)), ...attachmentEntries]
    routes = Object.fromEntries(entries.map(e => [e.origin.operationId,e.path]))
    const paths = Object.fromEntries(attachmentEntries.map(e => [e.uuid,'apis/messenger_'+e.origin.operationId.replace(/[A-Z]/g, c=>'_'+c.toLowerCase())+'.json']))
    const release = await larkCandidateRelease(entries, paths, 'messenger-m2-attachments-development',
      ['jobs/files.scan.json'], current.assets.filter(a=>a.kind==='contract').map(a=>a.path), ['auth.flow.route'])
    app = createLarkApplication({readAsset:release.readAsset})
  }
  const ready = await app.snapshot()
  if (expected) expect(ready.releaseId).toBe(expected)
  const web = createApp(), router = createRouter()
  router.use('/api/lark/:apiJsonUuid',app.handler); web.use(router)
  base = await listen(createServer(toNodeListener(web)))
  vi.stubEnv('LARK_PUBLIC_ORIGINS',base)
  worker = new DslWorker(sql,'attachment-test',()=>app.snapshot(),app.runtime,event=>recordLarkEvidence('worker',event))
},120000)
afterAll(async () => { await worker?.stop(); await sql?.end(); await db?.close(); vi.unstubAllEnvs() })

function success(body:any) {
  expect(body,JSON.stringify(body)).toMatchObject({ok:true})
  return body.data
}
async function post(user: Actor, op:string, body:object, key:string=randomUUID()) {
  const response = await auditedFetch(route(op), {method:'POST',headers:{...user.cookie,'content-type':'application/json','Idempotency-Key':key},body:JSON.stringify(body)})
  expect(response.status).toBe(200)
  return response.json()
}
async function status(user:Actor, upload_id:string) {
  return (await auditedFetch(route('uploadStatus')+'?'+new URLSearchParams({upload_id}),{headers:user.cookie})).json()
}
async function put(user: Actor, url:string, bytes:Buffer) {
  const response=await auditedFetch(base+url,{method:'PUT',headers:{...user.cookie,'Idempotency-Key':randomUUID(),'content-type':'application/octet-stream'},body:new Blob([new Uint8Array(bytes)])})
  return {status:response.status,body:await response.json()}
}
const download=(user: Actor, attachment_id:string, range?:string)=>auditedFetch(route('attachmentGet')+'?'+new URLSearchParams({attachment_id}),{
  headers:{...user.cookie,...(range?{range}:{})},
})
async function state(id:string) {
  const [row]=await db.admin`SELECT u.public_id,u.state,u.failure_code,u.storage_key,u.uploader_participant_id,u.expires_at,
    f.state AS intent_state,f.expected_sha256,f.uploader_member_id,f.purpose,f.target_public_id,o.object_key,
    o.version_key,o.size_bytes,o.sha256,o.scan_state,o.object_state,o.scan_version FROM feishu_admin.msg_upload u
    JOIN feishu_admin.file_upload f ON f.public_id=u.public_id AND f.tenant_id=u.owner_tenant_id
    JOIN feishu_admin.stored_object o ON o.id=f.stored_object_id AND o.tenant_id=f.tenant_id WHERE u.public_id=${id}`
  expect(row).toBeDefined()
  return row!
}
function meta(row:Awaited<ReturnType<typeof state>>) {
  return {size_bytes:String(row.size_bytes),sha256:String(row.sha256),version_key:String(row.version_key)}
}
async function processScan(uploadId: string) {
  // In the full release, scheduled maintenance and login notices may be
  // leased first. Run the actual scheduler until this generation terminates.
  for (let i=0; i<32; i++) {
    if ((await state(uploadId)).intent_state !== 'scanning') break
    expect(await worker.runOnce()).toBe(true)
  }
  const jobs=await db.admin`SELECT j.public_id,j.state,j.attempts,r.consumer,r.resource_version FROM feishu_admin.platform_job j
    JOIN feishu_admin.stored_object s ON s.public_id=JSON_UNQUOTE(JSON_EXTRACT(j.payload,'$.object_id'))
    JOIN feishu_admin.file_upload u ON u.stored_object_id=s.id
    JOIN feishu_admin.platform_consumer_receipt r ON r.source_event_id LIKE CONCAT(j.public_id,':%')
    WHERE u.public_id=${uploadId} AND j.kind='files.scan'`
  expect(jobs).toHaveLength(1)
  expect(jobs[0]).toMatchObject({state:'succeeded',attempts:1,consumer:'files.scan',resource_version:'2'})
  recordLarkEvidence('worker',{action:'persisted scan and generation-fenced receipt',uploadId,jobs})
}
async function intent(bytes:Buffer, actor:Actor=owner) {
  const key=randomUUID()
  const input={conversation_id:conversation,file_name:'Attachment.txt',mime_type:'text/plain',size_bytes:bytes.length,sha256:digest(bytes)}
  const created=success(await post(actor,'uploadCreate',input,key))
  expect(created).toMatchObject({state:'uploading',upload_url:routes.uploadContent+'?upload_id='+created.id})
  expect(JSON.stringify(created)).not.toMatch(/bucket|object_key|storage_key|version_key|provider|sha256/)
  return {input,created,key,id:created.id as string,url:created.upload_url as string}
}
const scenario = (title:string, run:()=>Promise<void>) => it(title,async () => {
  if(!conversation) {
    const createdOwner=await login(db.admin,base,route)
    owner=createdOwner
    reader=await login(db.admin,base,route,createdOwner.t)
    outsider=await login(db.admin,base,route,createdOwner.t)
    const [identity]=await db.admin`SELECT t.public_id AS tenant_id,m.public_id AS member_id FROM feishu_admin.tenant t JOIN feishu_admin.member m ON m.tenant_id=t.id WHERE t.id=${owner.t} AND m.id=${reader.m}`
    conversation=success(await post(owner,'groupCreate',{name:'Messenger attachments',member_ids:[identity]})).id
    const [row]=await db.admin`SELECT public_id,owner_member_id,active_member_count FROM feishu_admin.msg_conversation WHERE public_id=${conversation}`
    assertLarkApiData('groupCreate','current membership includes the reader',row,{public_id:conversation,owner_member_id:owner.m,active_member_count:'2'})
  }
  await run()
},60000)

scenario('MSG-M2-UPLOAD-001: authenticated creator, one scoped intent, immutable retries, scan and Range-authorized recipient',async()=>{
  const bytes=Buffer.from('A real authenticated upload. 附件')
  const {input,key,created,id,url}=await intent(bytes)
  const first=await state(id)
  assertLarkApiData('uploadCreate','Files intent and Messenger projection share uploader, purpose, expiry and conversation',
    [first.public_id,first.state,first.intent_state,first.expected_sha256,first.uploader_member_id,first.purpose,first.target_public_id,(first.expires_at as Date).getTime()],
    [id,'uploading','issued',input.sha256,owner.m,'messenger',conversation,Date.parse(created.expires_at)])
  expect(success(await post(owner,'uploadCreate',input,key))).toEqual(created)
  expect(await post(owner,'uploadCreate',{...input,file_name:'other.txt'},key)).toMatchObject({ok:false,error:{code:'IDEMPOTENCY_CONFLICT'}})
  expect(await state(id)).toEqual(first)
  const uploaded=await put(owner,url,bytes)
  expect(uploaded,JSON.stringify(uploaded)).toMatchObject({status:200,body:{ok:true,data:{id,state:'uploading'}}})
  const stored=await state(id),blob=blobs.get('/private-files/'+stored.object_key)!
  expect(stored.storage_key).toBe(stored.object_key)
  assertLarkFileBytes('uploadContent','committed exact bytes and immutable S3 version',blob.bytes,meta(stored),{bytes,versionKey:blob.version})
  const count=blobs.size
  expect(await put(owner,url,bytes)).toEqual(uploaded)
  const different=Buffer.from(bytes);different[0]^=1
  expect(await put(owner,url,different)).toMatchObject({status:409,body:{ok:false,error:{code:'VERSION_CONFLICT'}}})
  expect(await put(owner,url,bytes.subarray(1))).toMatchObject({status:409,body:{ok:false,error:{code:'VERSION_CONFLICT'}}})
  expect(blobs.size).toBe(count)
  expect(await state(id)).toEqual(stored)
  const complete={upload_id:id,sha256:digest(bytes)}
  const scanning=success(await post(owner,'uploadComplete',complete))
  expect(scanning).toMatchObject({id,state:'scanning'})
  expect(scanning).not.toHaveProperty('upload_url')
  const queued=await state(id)
  const jobs=await db.admin`SELECT j.public_id,j.state,j.payload FROM feishu_admin.platform_job j JOIN feishu_admin.stored_object s
    ON s.public_id=JSON_UNQUOTE(JSON_EXTRACT(j.payload,'$.object_id')) JOIN feishu_admin.file_upload u ON u.stored_object_id=s.id
    WHERE u.public_id=${id} AND j.kind='files.scan'`
  assertLarkApiData('uploadComplete','one scan in the current generation queues both projections',
    [queued.state,queued.scan_state,queued.intent_state,queued.scan_version,jobs.map(j=>j.state)],
    ['scanning','scanning','scanning','2',['pending']])
  expect(success(await post(owner,'uploadComplete',complete))).toEqual(scanning)
  await processScan(id)
  const ready=success(await status(owner,id)), committed=await state(id)
  assertLarkApiData('uploadStatus','ready reflects clean authoritative bytes', [ready.id,ready.state,committed.state,committed.scan_state,committed.object_state,committed.intent_state],
    [id,'ready','ready','clean','ready','ready'])
  expect(await put(owner,url,bytes)).toMatchObject({status:200,body:{ok:true,data:ready}})
  expect(await state(id)).toEqual(committed)
  const sent=success(await post(owner,'messageSend',{type:'file',client_message_id:randomUUID(),attachment_ids:[id],conversation_id:conversation}))
  const attachment_id=sent.attachments[0].id
  const [proof]=await db.admin`SELECT a.public_id,m.public_id AS message_id,u.state,r.resource_public_id FROM feishu_admin.msg_attachment a
    JOIN feishu_admin.msg_upload u ON a.upload_id=u.id JOIN feishu_admin.msg_message m ON m.id=a.message_id
    JOIN feishu_admin.file_reference r ON r.binding_public_id=a.public_id AND r.removed_at IS NULL WHERE u.public_id=${id}`
  assertLarkApiData('messageSend','the recipient gets a newly bound attachment id',proof,
    {public_id:attachment_id,message_id:sent.id,state:'attached',resource_public_id:sent.id})
  expect(success(await status(owner,id)).state).toBe('attached')
  for(const range of [undefined,'bytes=4-13']) {
    const endpoint=new URL(route('attachmentGet')+'?'+new URLSearchParams({attachment_id}))
    const res=await documentedRequest(endpoint,{headers:{...reader.cookie,...(range?{range}:{})}},undefined,'attachment')
      ?? await download(reader,attachment_id,range)
    if(res.status>299) throw new Error('download failed '+await res.text())
    expect(res.status).toBe(range?206:200)
    expect(res.headers.get('cache-control')).toContain('no-store')
    if(range)expect(res.headers.get('content-range')).toBe('bytes 4-13/'+bytes.length)
    assertLarkFileBytes('attachmentGet','same version and requested range',Buffer.from(await res.arrayBuffer()),meta(committed),
      {bytes,versionKey:blob.version},range?{start:4,end:13}:undefined)
  }
  const before=objectReads()
  const unsatisfiable=await download(reader,attachment_id,'bytes='+bytes.length+'-')
  expect(unsatisfiable.status).toBe(416)
  expect(unsatisfiable.headers.get('content-range')).toBe('bytes */'+bytes.length)
  expect(await unsatisfiable.json()).toMatchObject({ok:false,error:{code:'RANGE_NOT_SATISFIABLE'}})
  expect(objectReads()).toBe(before)
  async function denied(user:Actor) {
    const res=await download(user,attachment_id)
    expect(res.status).toBe(404)
    expect(await res.json()).toMatchObject({ok:false,error:{code:'NOT_FOUND'}})
    expect(objectReads()).toBe(before)
  }
  await denied(outsider)
  const removed=success(await post(owner,'messageRecall',{message_id:sent.id,expected_version:1}))
  const after=await db.admin`SELECT a.state,m.status FROM feishu_admin.msg_attachment a JOIN feishu_admin.msg_message m ON m.id=a.message_id
    JOIN feishu_admin.file_reference r ON r.binding_public_id=a.public_id AND r.removed_at IS NOT NULL WHERE a.public_id=${attachment_id}`
  assertLarkApiData('messageRecall','same binding has lost its file authority',after,[{state:'unavailable',status:removed.status}])
  await denied(reader)
})
scenario('MSG-M2-UPLOAD-002: actor binding, foreign requests and invalid bodies never reserve provider bytes',async()=>{
  const bytes=Buffer.from('Uncommitted bytes'), {id,url,input}=await intent(bytes)
  const before=await state(id),count=blobs.size,calls=scannerCalls.length
  expect(await post(owner,'uploadCreate',{...input,purpose:'task'})).toMatchObject({ok:false,error:{code:'VALIDATION_FAILED'}})
  expect(await post(outsider,'uploadCreate',input)).toMatchObject({ok:false})
  expect(await status(reader,id)).toMatchObject({ok:false,error:{code:'NOT_FOUND'}})
  expect(await put(reader,url,bytes)).toMatchObject({status:404,body:{ok:false,error:{code:'NOT_FOUND'}}})
  expect(await post(reader,'uploadComplete',{upload_id:id,sha256:digest(bytes)})).toMatchObject({ok:false,error:{code:'NOT_FOUND'}})
  expect(await put(owner,url+'&upload_id='+randomUUID(),bytes)).toMatchObject({status:400,body:{ok:false}})
  expect(await post(owner,'uploadComplete',{upload_id:id,sha256:digest(bytes)})).toMatchObject({ok:false,error:{code:'ATTACHMENT_NOT_READY'}})
  expect(await state(id)).toEqual(before)
  expect(blobs.size).toBe(count);expect(scannerCalls.length).toBe(calls)
  assertLarkApiData('uploadStatus','denied mutations preserve uploader and state',
    [before.uploader_member_id,before.state,before.intent_state,before.scan_state],[owner.m,'uploading','issued','pending'])
})

scenario('MSG-M2-UPLOAD-003: a rejected scan persists one failure, no sender can attach the blocked object',async()=>{
  const bytes=Buffer.from('REJECT-ME controlled scanner fixture')
  const {id,url}=await intent(bytes)
  expect((await put(owner,url,bytes)).body).toMatchObject({ok:true,data:{id,state:'uploading'}})
  const complete={upload_id:id,sha256:digest(bytes)}
  expect(success(await post(owner,'uploadComplete',complete))).toMatchObject({id,state:'scanning'})
  await processScan(id)
  const row=await state(id)
  const publicStatus=success(await status(owner,id))
  assertLarkApiData('uploadStatus','rejected bytes cannot become a usable message upload',
    [publicStatus.state,publicStatus.failure_code,row.state,row.failure_code,row.object_state,row.scan_state,row.intent_state],
    ['rejected','FILE_SCAN_REJECTED','rejected','FILE_SCAN_REJECTED','rejected','rejected','rejected'])
  expect(publicStatus).not.toHaveProperty('upload_url')
  const command={type:'file',client_message_id:randomUUID(),attachment_ids:[id],conversation_id:conversation}
  expect(await post(owner,'messageSend',command)).toMatchObject({ok:false,error:{code:'ATTACHMENT_REJECTED'}})
  expect(await db.admin`SELECT id FROM feishu_admin.msg_message WHERE client_message_id=${command.client_message_id}`).toEqual([])
  const counts=await db.admin`SELECT u.id,a.public_id FROM feishu_admin.msg_upload u JOIN feishu_admin.msg_attachment a ON a.upload_id=u.id WHERE u.public_id=${id}`
  expect(counts).toEqual([])
  expect(await state(id)).toEqual(row)
})

scenario('MSG-M2-UPLOAD-004: read status survives lost speaking rights; transfer and completion enforce live policy',async()=>{
  const bytes=Buffer.from('Check before bytes and check again before completion')
  const issued=await intent(bytes,reader),uploaded=await intent(bytes,reader)
  expect((await put(reader,uploaded.url,bytes)).body).toMatchObject({ok:true})
  const before=[await state(issued.id),await state(uploaded.id)],count=blobs.size,calls=scannerCalls.length
  const sql=db.admin
  const [c]=await sql`SELECT id,settings FROM feishu_admin.msg_conversation WHERE public_id=${conversation}`
  const settings=c!.settings as Record<string,unknown>
  try {
    await sql`UPDATE feishu_admin.msg_conversation SET settings=${JSON.stringify({...settings,speak:'managers'})} WHERE id=${c!.id}`
    expect(await post(reader,'uploadCreate',issued.input)).toMatchObject({ok:false,error:{code:'SPEAK_FORBIDDEN'}})
    expect(await put(reader,issued.url,bytes)).toMatchObject({status:403,body:{ok:false,error:{code:'SPEAK_FORBIDDEN'}}})
    expect(await post(reader,'uploadComplete',{upload_id:uploaded.id,sha256:digest(bytes)})).toMatchObject({ok:false,error:{code:'SPEAK_FORBIDDEN'}})
    expect(success(await status(reader,issued.id))).toMatchObject({id:issued.id,state:'uploading'})
    expect([await state(issued.id),await state(uploaded.id)]).toEqual(before)
    expect(blobs.size).toBe(count)
    expect(scannerCalls.length).toBe(calls)
  } finally {
    await sql`UPDATE feishu_admin.msg_conversation SET settings=${JSON.stringify(settings)} WHERE id=${c!.id}`
  }
})

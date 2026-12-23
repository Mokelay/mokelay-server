import { randomBytes, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { createApp, createRouter, toNodeListener } from 'h3'
import type { ApplicationRelease } from 'mokelay-server-core/utils/application-release'
import { executeDatasourceTransaction } from 'mokelay-server-core/utils/db'
import { createLarkApplication } from '../../server/utils/lark/application'
import { MysqlWorkerDatabase } from '../../server/utils/lark/mysql-worker-database'
import { DslWorker } from '../../server/utils/lark/worker'
import { createLarkMysqlTestDatabase } from '../helpers/lark-mysql'
import { larkCandidateRelease } from '../helpers/lark-candidate-release'
import { assertLarkApiData, auditedFetch, recordLarkEvidence } from '../helpers/lark-evidence'
import { assertLarkFileBytes } from '../helpers/lark-file-evidence'
import { digest, listen } from '../helpers/messenger-m2-storage'
import { login } from '../helpers/messenger-m2-login'
import { forwardEntry } from '../helpers/messenger-m2-forward'
type Actor = Awaited<ReturnType<typeof login>>
let db: Awaited<ReturnType<typeof createLarkMysqlTestDatabase>>, sql: MysqlWorkerDatabase, worker: DslWorker
let failBundle=false
let destination:string, base: string, routes: Record<string,string>, owner: Actor, reader: Actor, outsider: Actor, conversation: string
const route = (operation: string) => base + routes[operation]
beforeAll(async () => {
  db = await createLarkMysqlTestDatabase()
  sql = await MysqlWorkerDatabase.open(db.workerUrl)
  for (const key of ['LARK_ORGANIZATION_CURSOR_KEY_B64', 'LARK_ORGANIZATION_FIELD_KEY_B64','LARK_MESSENGER_CURSOR_KEY_B64']) {
    vi.stubEnv(key, randomBytes(32).toString('base64'))
  }
  const current = JSON.parse(await readFile('server/assets/lark/manifest.json','utf8')) as ApplicationRelease
  const selected = ['uploadCreate','uploadContent','uploadComplete','uploadStatus','attachmentGet','messageContext','messageList','messageEdit','AUTH_BOOTSTRAP','AUTH_FLOW_CREATE','AUTH_PASSWORD_VERIFY','AUTH_COMPLETE','groupCreate','messageSend','messageRecall']
  const expected = process.env.LARK_MESSENGER_RELEASE
  let app: ReturnType<typeof createLarkApplication>
  const runtime={executeTransaction: ((source,callback,options)=>executeDatasourceTransaction(source,async execute=>{
    const value=await callback(execute)
    if (failBundle && value && typeof value==='object' && 'type' in value && value.type==='bundle') {
      failBundle=false
      throw Error('synthetic precommit rollback of all target writes')
    }
    return value
  },options)) as typeof executeDatasourceTransaction}
  if (expected) {
    expect(current.releaseId).toBe(expected)
    expect(current.http.find(e=>e.uuid===forwardEntry.uuid)).toEqual(forwardEntry)
    const entries = current.http.filter(e => e.module === 'messenger' || e.module === 'auth')
    routes = Object.fromEntries(entries.map(e => [e.origin.operationId,e.path]))
    expect(routes.attachmentGet).toBe(current.http.find(e=>e.module==='messenger' && e.origin.operationId==='attachmentGet')!.path)
    vi.stubEnv('LARK_AUTH_NATIVE_AUTHORIZE_URL','https://auth.example.test'+routes.NATIVE_AUTH_AUTHORIZE)
    vi.stubEnv('LARK_AUTH_NATIVE_CLIENTS',JSON.stringify([{client_id:'host.ios',platform:'ios',redirect_uris:['https://native.test/callback']}]))
    app = createLarkApplication({runtime,readAsset:path=>readFile('server/assets/lark/'+path,'utf8')})
  } else {
    const entries = [...current.http.filter(e => (e.module === 'messenger' || e.module === 'auth') && selected.includes(e.origin.operationId)), forwardEntry]
    routes = Object.fromEntries(entries.map(e => [e.origin.operationId,e.path]))
    const paths = {[forwardEntry.uuid]:'apis/messenger_message_forward.json'}
    const release = await larkCandidateRelease(entries, paths, 'messenger-m2-forward-development',
      ['jobs/files.scan.json'], [...current.assets.filter(a=>a.kind==='contract').map(a=>a.path),'contracts/messenger/m2-message-forward.request.json','contracts/messenger/m2-message-forward.response.json'], ['auth.flow.route'])
    app = createLarkApplication({runtime,readAsset:release.readAsset})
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
    const [targetIdentity]=await db.admin`SELECT t.public_id AS tenant_id,m.public_id AS member_id FROM feishu_admin.tenant t JOIN feishu_admin.member m ON m.tenant_id=t.id WHERE t.id=${owner.t} AND m.id=${outsider.m}`
    destination=success(await post(owner,'groupCreate',{name:'Forward target',member_ids:[targetIdentity]})).id
    const [row]=await db.admin`SELECT public_id,owner_member_id,active_member_count FROM feishu_admin.msg_conversation WHERE public_id=${conversation}`
    assertLarkApiData('groupCreate','current membership includes the reader',row,{public_id:conversation,owner_member_id:owner.m,active_member_count:'2'})
  }
  await run()
},60000)


async function sendText(text:string,actor:Actor=owner,target:string=conversation){
 const input={conversation_id:target,type:'text',client_message_id:randomUUID(),content:{schema_version:1,blocks:[
  {node_id:'p',type:'paragraph',children:[{node_id:'t',type:'text',text}]}
 ]}}
 return success(await post(actor,'messageSend',input))
}
function bundle(source_message_ids:string[],conversation_id:string=destination) {
 return {conversation_id,source_message_ids,client_message_id:randomUUID()}
}
async function table() {
 const result:Record<string,Record<string,unknown>[]>={}
 for(const [key,fields] of Object.entries({
  msg_conversation:'public_id,next_seq,next_event_seq,row_version',msg_message:'id,public_id,status,request_hash,seq,created_event_seq,row_version,body_json,plain_text',
  msg_attachment:'public_id,message_id,stored_object_id,upload_id,ordinal,state',msg_upload:'public_id,conversation_id,state',
  file_reference:'stored_object_id,resource_public_id,binding_public_id,removed_at',
  msg_forward_item:'bundle_message_id,ordinal,source_message_public_id,source_author_label,body_json,plain_text',
  msg_event:'conversation_id,event_type,event_seq,payload',msg_audit:'conversation_id,action,outcome',msg_idempotency:'operation_id,state,result_json',
  platform_job:'public_id,kind,source_event_id,state',
 }))result[key]=await db.admin.unsafe('SELECT '+fields+' FROM feishu_admin.'+key+' ORDER BY id')
 return result
}
scenario('MSG-M2-FORWARD-001: ordered source snapshots create one independent bundle with stable unique node IDs',async()=>{
 const one=await sendText('first'),two=await sendText('second',reader)
 const input=bundle([two.id,one.id]),key=randomUUID()
 const out=success(await post(owner,'messageForward',input,key))
 expect(out).toMatchObject({type:'bundle',conversation_id:destination,status:'active',version:1,recipient_count:1,capabilities:{can_edit:false,can_recall:true}})
 expect(out.content.blocks.map((b:any)=>b.children[0].text)).toEqual(['second','first'])
 expect(new Set(out.content.blocks.flatMap((b:any)=>[b.node_id,b.children[0].node_id])).size).toBe(4)
 const items=await db.admin`SELECT i.ordinal,i.source_message_public_id,i.plain_text,i.body_json,m.public_id,m.seq,m.created_event_seq
   FROM feishu_admin.msg_forward_item i JOIN feishu_admin.msg_message m ON m.id=i.bundle_message_id WHERE m.public_id=${out.id} ORDER BY i.ordinal`
 assertLarkApiData('messageForward','selection order and contents match independent snapshot rows and a single event sequence',
   items,[two,one].map((item,i)=>({ordinal:String(i),source_message_public_id:item.id,plain_text:item.fallback_text,
      body_json:{schema_version:1,blocks:[out.content.blocks[i]]},public_id:out.id,seq:out.seq,created_event_seq:out.event_seq})))
 const before=await table()
 expect(await post(owner,'messageEdit',{message_id:out.id,expected_version:1,content:out.content})).toMatchObject({ok:false,error:{code:'FORBIDDEN'}})
 expect(success(await post(owner,'messageForward',input,key))).toEqual(out)
 expect(await post(owner,'messageForward',{...input,source_message_ids:[one.id,two.id]},key)).toMatchObject({ok:false,error:{code:'IDEMPOTENCY_CONFLICT'}})
 expect(await table()).toEqual(before)
})


async function attachment(bytes:Buffer){
 const {id,url}=await intent(bytes)
 expect(await put(owner,url,bytes)).toMatchObject({status:200,body:{ok:true,data:{id,state:'uploading'}}})
 expect(success(await post(owner,'uploadComplete',{upload_id:id,sha256:digest(bytes)}))).toMatchObject({id,state:'scanning'})
 await processScan(id)
 expect(success(await status(owner,id))).toMatchObject({id,state:'ready'})
 const input={conversation_id:conversation,type:'rich',client_message_id:randomUUID(),attachment_ids:[id],
   content:{schema_version:1,blocks:[{node_id:'stack',type:'stack',spacing:'normal',children:[1,2].map(i=>({node_id:'f-'+i,type:'file',attachment_id:id,alt:'file'}))}]}}
 const source=success(await post(owner,'messageSend',input))
 return {source,attachment:source.attachments[0].id,metadata:meta(await state(id)),upload:id}
}
scenario('MSG-M2-FORWARD-002: a real scanned attachment gets an independent target binding and grant; recall is not retroactive',async()=>{
 const bytes=Buffer.from('Attached, copied and authorized. 目标独享访问')
 const media=await attachment(bytes),key=randomUUID(),input=bundle([media.source.id])
 const out=success(await post(owner,'messageForward',input,key))
 const id=out.attachments[0].id
 expect(id).not.toBe(media.attachment)
 expect(id).not.toBe(media.upload)
 expect(out.attachments).toHaveLength(1)
 expect(out.content.blocks[0].children.map((n:any)=>n.attachment_id)).toEqual([id,id])
 expect(JSON.stringify(out)).not.toContain(media.attachment)
 const proof=await db.admin`SELECT a.public_id AS binding,u.public_id AS upload,m.public_id AS message,i.body_json,i.source_message_public_id,
    a.conversation_id AS conversation,u.conversation_id AS upload_conversation,r.binding_public_id,r.resource_public_id,r.stored_object_id
   FROM feishu_admin.msg_attachment a JOIN feishu_admin.msg_upload u ON u.id=a.upload_id
   JOIN feishu_admin.msg_message m ON m.id=a.message_id
   JOIN feishu_admin.msg_forward_item i ON i.bundle_message_id=m.id
   JOIN feishu_admin.file_reference r ON r.binding_public_id=a.public_id AND r.stored_object_id=a.stored_object_id AND r.removed_at IS NULL
   WHERE a.public_id=${id}`
 expect(proof).toHaveLength(1)
 expect(proof[0]!.upload).not.toBe(media.upload)
 expect(proof[0]!.conversation).toBe(proof[0]!.upload_conversation)
 assertLarkApiData('messageForward','snapshot and target-only grant use a fresh binding while reusing the same approved stored object',
   [proof[0]!.binding,proof[0]!.message,proof[0]!.body_json,proof[0]!.source_message_public_id,proof[0]!.binding_public_id,proof[0]!.resource_public_id],
   [id,out.id,out.content,media.source.id,id,out.id])
 const before=await table()
 expect(await post(owner,'messageEdit',{message_id:out.id,expected_version:1,content:out.content})).toMatchObject({ok:false,error:{code:'FORBIDDEN'}})
 expect(success(await post(owner,'messageForward',input,key))).toEqual(out)
 expect(await table()).toEqual(before)
 expect((await download(outsider,media.attachment)).status).toBe(404)
 expect((await download(reader,id)).status).toBe(404)
 const read=await download(outsider,id)
 if(read.status!==200)throw new Error('forwarded attachment unavailable '+await read.text())
 assertLarkFileBytes('attachmentGet','target-only member receives the source bytes by target grant',Buffer.from(await read.arrayBuffer()),media.metadata,{bytes,versionKey:media.metadata.version_key})
 expect(success(await post(owner,'messageRecall',{message_id:media.source.id,expected_version:1})).status).toBe('recalled')
 expect((await download(reader,media.attachment)).status).toBe(404)
 const range=await download(outsider,id,'bytes=3-8')
 expect(range.status).toBe(206)
 expect(Buffer.from(await range.arrayBuffer())).toEqual(bytes.subarray(3,9))
 expect(success(await post(owner,'messageRecall',{message_id:out.id,expected_version:1})).status).toBe('recalled')
 expect((await download(outsider,id)).status).toBe(404)
 const cleared=await db.admin`SELECT i.body_json,i.plain_text,a.state,r.removed_at FROM feishu_admin.msg_forward_item i
    JOIN feishu_admin.msg_attachment a ON a.message_id=i.bundle_message_id
    JOIN feishu_admin.file_reference r ON r.binding_public_id=a.public_id WHERE a.public_id=${id}`
 expect(cleared).toHaveLength(1)
 expect(cleared[0]).toMatchObject({body_json:null,plain_text:null,state:'unavailable'})
 expect(cleared[0]!.removed_at).not.toBeNull()
})
scenario('MSG-M2-FORWARD-003: one revoked, missing or duplicated source denies the whole batch and outsider cannot import hidden content',async()=>{
 const a=await sendText('visible'),b=await sendText('recalled')
 expect(success(await post(owner,'messageRecall',{message_id:b.id,expected_version:1})).status).toBe('recalled')
 const before=await table()
 for(const ids of [[a.id,b.id],[a.id,randomUUID()]]){
  expect(await post(owner,'messageForward',bundle(ids))).toMatchObject({ok:false,error:{code:'FORWARD_SOURCE_UNAVAILABLE'}})
 }
 expect(await post(owner,'messageForward',bundle([a.id,a.id]))).toMatchObject({ok:false,error:{code:'VALIDATION_FAILED'}})
 expect(await post(owner,'messageForward',bundle(Array.from({length:51},()=>randomUUID())))).toMatchObject({ok:false,error:{code:'VALIDATION_FAILED'}})
 expect(await post(outsider,'messageForward',bundle([a.id]))).toMatchObject({ok:false,error:{code:'NOT_FOUND'}})
 expect(await post(reader,'messageForward',bundle([a.id]))).toMatchObject({ok:false,error:{code:'NOT_FOUND'}})
 assertLarkApiData('messageForward','unavailable source and missing authority for either side leave all state unchanged',await table(),before)
})
scenario('MSG-M2-FORWARD-004: simultaneous permanent client IDs and reversed source order cannot produce duplicate target messages',async()=>{
 const a=await sendText('source one'),b=await sendText('source two',owner,destination)
 const input=bundle([b.id,a.id]), key=randomUUID()
 const [r,s]=await Promise.all([post(owner,'messageForward',input,key),post(owner,'messageForward',input,key)])
 const out=success(r)
 expect(success(s)).toEqual(out)
 expect(success(await post(owner,'messageForward',input))).toEqual(out)
 const rows=await db.admin`SELECT m.public_id,e.event_type,a.action,j.kind FROM feishu_admin.msg_message m
   JOIN feishu_admin.msg_event e ON e.message_id=m.id JOIN feishu_admin.platform_job j ON j.source_event_id=e.public_id
   JOIN feishu_admin.msg_audit a ON JSON_UNQUOTE(JSON_EXTRACT(a.details,'$.message_id'))=m.public_id
   WHERE m.client_message_id=${input.client_message_id}`
 assertLarkApiData('messageForward','one increment, audit and notification job per forwarded target message',rows,
    [{public_id:out.id,event_type:'message.created',action:'messageForward',kind:'messenger.notification'}])
 const before=await table()
 expect(await post(owner,'messageForward',{...input,source_message_ids:[a.id,b.id]})).toMatchObject({ok:false,error:{code:'IDEMPOTENCY_CONFLICT'}})
 expect(await table()).toEqual(before)
})


async function context(actor:Actor,message_id:string){
 return (await auditedFetch(route('messageContext')+'?'+new URLSearchParams({message_id,radius:'1'}),{headers:actor.cookie})).json()
}
scenario('TC-MSG-FORWARD-COPY / TC-MSG-FORWARD-ATOMIC: 50 sources, fenced visibility, immutable copies and all-or-nothing rollback',async()=>{
 const original=await sendText('sample')
 const [template]=await db.admin`SELECT m.conversation_id,m.sender_participant_id,m.member_set_version,c.next_seq,c.next_event_seq
  FROM feishu_admin.msg_message m JOIN feishu_admin.msg_conversation c ON c.id=m.conversation_id WHERE m.public_id=${original.id}`
 const ids=[original.id]
 // Seed 49 additional, distinct saved messages on the actual source thread.
 // No synthetic target projection or delivery result is inserted by the fixture.
 for(let i=0;i<49;i++){
  const id=randomUUID(),client=randomUUID(),text='ordered-'+(i+1)
  const content={schema_version:1,blocks:[{node_id:'p',type:'paragraph',children:[{node_id:'t',type:'text',text}]}]}
  const seq=String(BigInt(String(template!.next_seq))+BigInt(i)),eventSeq=String(BigInt(String(template!.next_event_seq))+BigInt(i))
  const [m]=await db.admin`INSERT INTO feishu_admin.msg_message(public_id,conversation_id,sender_participant_id,client_message_id,request_hash,
    seq,message_type,body_json,plain_text,sent_at,member_set_version,recipient_count,created_event_seq)
    VALUES(${id},${template!.conversation_id},${template!.sender_participant_id},${client},${digest(Buffer.from(client))},
      ${seq},'text',${db.admin.json(content)},${text},now(),${template!.member_set_version},1,${eventSeq}) RETURNING id`
  await db.admin`INSERT INTO feishu_admin.msg_event(public_id,conversation_id,message_id,event_type,resource_version,payload,expires_at,attempts,event_seq)
    VALUES(${randomUUID()},${template!.conversation_id},${m!.id},'message.created',1,
      ${db.admin.json({message_id:id,conversation_id:conversation,message_seq:seq,version:'1',member_set_version:template!.member_set_version,recipient_count:1})},now()+interval '7 days',0,${eventSeq})`
  ids.push(id)
 }
 await db.admin`UPDATE feishu_admin.msg_conversation SET next_seq=next_seq+49,next_event_seq=next_event_seq+49,row_version=row_version+49 WHERE id=${template!.conversation_id}`
 const out=success(await post(owner,'messageForward',bundle(ids)))
 const copies=await db.admin`SELECT i.ordinal,i.source_message_public_id FROM feishu_admin.msg_forward_item i
   JOIN feishu_admin.msg_message m ON m.id=i.bundle_message_id WHERE m.public_id=${out.id} ORDER BY i.ordinal`
 assertLarkApiData('messageForward','exactly one bundle has all fifty ordered snapshot rows',copies,ids.map((id,i)=>({ordinal:String(i),source_message_public_id:id})))
 const projected=success(await context(outsider,out.id)).items.find((m:any)=>m.id===out.id)
 expect(projected.content).toEqual(out.content)
 expect(projected.content.blocks).toHaveLength(50)
 expect(await context(outsider,original.id)).toMatchObject({ok:false,error:{code:'NOT_FOUND'}})
 expect(success(await post(owner,'messageRecall',{message_id:ids[49],expected_version:1})).status).toBe('recalled')
 const before=await table()
 expect(await post(owner,'messageForward',bundle(ids))).toMatchObject({ok:false,error:{code:'FORWARD_SOURCE_UNAVAILABLE'}})
 expect(await table()).toEqual(before)
 expect(success(await context(outsider,out.id)).items.find((m:any)=>m.id===out.id).content).toEqual(out.content)
 await db.admin`UPDATE feishu_admin.msg_conversation SET settings='{"speak":"managers"}' WHERE public_id=${conversation}`
 const blocked=await table()
 expect(await post(reader,'messageForward',bundle([original.id],conversation))).toMatchObject({ok:false,error:{code:'FORBIDDEN'}})
 assertLarkApiData('messageForward','speaker revocation prevents the full write and any target grants',await table(),blocked)
 await db.admin`UPDATE feishu_admin.msg_conversation SET settings='{"speak":"all"}' WHERE public_id=${conversation}`
})
scenario('MSG-M2-FORWARD-006: an injected failure before commit removes message, bindings, copies, receipt, audit and job',async()=>{
 const f=await attachment(Buffer.from('new reference must not survive a rollback'))
 const before=await table(),input=bundle([f.source.id]),key=randomUUID()
 failBundle=true
 const failed=await post(owner,'messageForward',input,key)
 expect(failed.ok).toBe(false)
 expect(failBundle).toBe(false)
 assertLarkApiData('messageForward','precommit rollback undoes all target effects even after creating a Files reference',await table(),before)
 const retry=success(await post(owner,'messageForward',input,key))
 expect(retry.attachments).toHaveLength(1)
 const saved=await table()
 await db.admin`UPDATE feishu_admin.stored_object SET scan_state='rejected',object_state='rejected',row_version=row_version+1 WHERE id=(SELECT stored_object_id FROM feishu_admin.msg_attachment WHERE public_id=${f.attachment})`
 expect(await post(owner,'messageForward',bundle([f.source.id]))).toMatchObject({ok:false,error:{code:'FORWARD_SOURCE_UNAVAILABLE'}})
 expect(await table()).toEqual(saved)
})


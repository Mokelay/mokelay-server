import { randomBytes,randomUUID } from 'node:crypto'
import { createServer,type Server } from 'node:http'
import { afterAll,afterEach,beforeAll,expect,it,vi } from 'vitest'
import { createExecutionContext } from 'mokelay-server-core/utils/execution-context'
import { executeFragmentCommand } from 'mokelay-server-core/utils/orchestration'
import { assetDigest } from 'mokelay-server-core/utils/application-release'
import { readFile } from 'node:fs/promises'
import { DslWorker } from '../../server/utils/lark/worker'
import { MysqlWorkerDatabase } from '../../server/utils/lark/mysql-worker-database'
import { realtimeFixture } from '../helpers/messenger-realtime-fixture'
import { pushRegister,pushRelease } from '../helpers/messenger-push-release'
import { auditedFetch,recordLarkEvidence,assertLarkApiData } from '../helpers/lark-evidence'

const apiToken=randomBytes(32).toString('base64url')
let server:Server,worker:DslWorker,db:MysqlWorkerDatabase
let mode:'accept'|'invalid'|'wrong'|'busy'|'timeout'='accept'
let onSend:(()=>Promise<void>)|undefined
const deliveries:{key:string,delivery_id:string,token:string,kind:string}[]=[]
const events:{event:string,kind?:string,code?:string}[]=[]
beforeAll(async()=>{
  server=createServer(async(req,res)=>{
    if(req.headers.authorization!=='Bearer '+apiToken||req.headers['x-mokelay-channel']!=='apns:sandbox'||req.url!=='/submit'){
      res.writeHead(403).end();return
    }
    let raw=''
    for await(const chunk of req)raw+=chunk
    const body=JSON.parse(raw),key=req.headers['idempotency-key']
    deliveries.push({...body,key})
    if(onSend)await onSend()
    if(mode==='timeout')return
    if(mode==='busy'){res.writeHead(503).end('{}');return}
    res.writeHead(mode==='invalid'?410:202).end(JSON.stringify({delivery_id:mode==='wrong'?randomUUID():body.delivery_id}))
  })
  await new Promise<void>((ok,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',ok)})
  vi.stubEnv('LARK_MESSENGER_PUSH_KEY_B64',randomBytes(32).toString('base64'))
  vi.stubEnv('LARK_PUSH_APNS_SANDBOX_URL','http://127.0.0.1:'+(server.address()as{port:number}).port+'/submit')
  vi.stubEnv('LARK_PUSH_APNS_SANDBOX_API_TOKEN',apiToken)
})
const fixture=realtimeFixture(false,false,async()=>{
  const release=await pushRelease(true)
  if(process.env.LARK_MESSENGER_RELEASE)return release
  const files=new Map<string,string>()
  const root='messenger__push_enqueue'
  for(const uuid of [root,'platformjobs__enqueue_push_dispatch']){
    const path='apis/fragment/'+uuid+'.json',text=await readFile('server/assets/lark/'+path,'utf8')
    release.manifest.assets.push({uuid,path,kind:'fragment',module:uuid.split('__')[0]!,sha256:assetDigest(text)})
    files.set(path,text)
  }
  release.manifest.internal!.push({name:'messenger.push.enqueue',module:'messenger',fragmentUuid:root})
  return {manifest:release.manifest,readAsset:async path=>path==='manifest.json'?JSON.stringify(release.manifest):files.get(path)??release.readAsset(path)}
})
beforeAll(async()=>{
  db=await MysqlWorkerDatabase.open(fixture.database.workerUrl)
  const {app}=fixture
  worker=new DslWorker(db,'push-worker',()=>app.snapshot(),app.runtime,e=>{events.push(e);recordLarkEvidence('worker',e)})
})
afterEach(async()=>{
  mode='accept';onSend=undefined;deliveries.length=0;events.length=0
})
afterAll(async()=>{
  await worker?.stop();await db?.end()
  server?.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()))
})
async function register(actor:Awaited<ReturnType<typeof fixture.actor>>) {
  const token=randomBytes(32).toString('base64url')
  const response=await auditedFetch(fixture.base+'/api/lark/'+pushRegister,{method:'POST',headers:{...actor.bearer,
    'Content-Type':'application/json','Idempotency-Key':randomUUID()},body:JSON.stringify({provider:'apns',environment:'sandbox',device_id:actor.device,push_token:token})})
  expect(await response.json()).toMatchObject({ok:true})
  return token
}
async function run(kind:string,event='completed') {
  for(let i=0;i<32;i++){
    expect(await worker.runOnce()).toBe(true)
    const last=events.at(-1)
    if(last?.kind?.startsWith('messenger.push')){
      expect(last).toMatchObject({event,kind})
      return
    }
    expect(last).toMatchObject({event:'completed'})
  }
  throw new Error('Push queue did not advance')
}
async function dispatch(cross=false) {
  const sql=fixture.database.admin,owner=await fixture.actor(),a=await fixture.actor(cross?undefined:owner.t),token=await register(a)
  const [c]=await sql`INSERT INTO feishu_admin.msg_conversation(public_id,owner_tenant_id,owner_member_id,kind,name,next_seq,next_event_seq,active_member_count,member_limit,settings)
   VALUES(${randomUUID()},${owner.t},${owner.m},'group','push-test',2,2,2,500,'{}') RETURNING id`
  const cid=String(c!.id)
  const [sender]=await sql`INSERT INTO feishu_admin.msg_participant(public_id,conversation_id,identity_tenant_id,member_id,role,history_from_seq,joined_at,membership_version)
    VALUES(${randomUUID()},${cid},${owner.t},${owner.m},'owner',1,now(),1) RETURNING id`
  const [recipient]=await sql`INSERT INTO feishu_admin.msg_participant(public_id,conversation_id,identity_tenant_id,member_id,role,history_from_seq,joined_at,membership_version)
    VALUES(${randomUUID()},${cid},${a.t},${a.m},'member',1,now(),1) RETURNING id`
  const [message]=await sql`INSERT INTO feishu_admin.msg_message(public_id,conversation_id,sender_participant_id,client_message_id,request_hash,seq,message_type,body_json,plain_text,sent_at,member_set_version,recipient_count,created_event_seq)
    VALUES(${randomUUID()},${cid},${sender!.id},${randomUUID()},${'b'.repeat(64)},1,'text','{}','private',now(),1,1,1) RETURNING id`
  const event=randomUUID(),notification=randomUUID()
  await sql`INSERT INTO feishu_admin.msg_event(public_id,conversation_id,message_id,event_seq,event_type,resource_version,payload,expires_at,attempts)
    VALUES(${event},${cid},${message!.id},1,'message.created',1,'{}',now()+interval '1 day',0)`
  await sql`INSERT INTO feishu_admin.msg_notification(public_id,conversation_id,message_id,recipient_participant_id,kind,dedup_key)
    VALUES(${notification},${cid},${message!.id},${recipient!.id},'message',${randomUUID()})`
  const release=await fixture.app.snapshot()
  const ctx=createExecutionContext({entrypoint:'http',releaseId:release.releaseId,principal:{tenantId:owner.t,memberId:owner.m,accountId:owner.a,sessionId:owner.nativeId,credentialKind:'bearer'}})
  const enqueue=()=>executeFragmentCommand({fragmentUuid:'messenger__push_enqueue',params:{conversation_id:cid,event_id:event,notification_id:notification,identity_tenant_id:a.t,member_id:a.m}},
    {...fixture.app.runtime,context:ctx,loadApiJson:release.loadApiJson})
  await enqueue();await enqueue()
  const source=await sql`SELECT tenant_id,kind,payload FROM feishu_admin.platform_job WHERE source_event_id=${notification}`
  expect(source).toEqual([{tenant_id:owner.t,kind:'messenger.push_dispatch',payload:{notification_id:notification,event_id:event,conversation_id:cid}}])
  await run('messenger.push_dispatch')
  const jobs=await sql`SELECT public_id,tenant_id,payload,state,kind FROM feishu_admin.platform_job WHERE source_event_id=${event}`
  expect(jobs).toHaveLength(1)
  expect(jobs[0]).toMatchObject({tenant_id:a.t,kind:'messenger.push',state:'pending',payload:{notification_id:notification,binding_version:'1',member_id:a.m}})
  expect(JSON.stringify(jobs)).not.toContain(token)
  const job=String(jobs[0]!.public_id)
  const snapshot=async()=>{
    const [delivery]=await sql`SELECT public_id,state,attempts,row_version,last_error FROM feishu_admin.msg_delivery_job WHERE event_id=${event}`
    const [status]=await sql`SELECT state,attempts,last_error_code FROM feishu_admin.platform_job WHERE public_id=${job}`
    const receipts=await sql`SELECT resource_version,result_hash FROM feishu_admin.platform_consumer_receipt WHERE source_event_id LIKE ${job+':%'}`
    const [binding]=await sql`SELECT active,row_version,token_ciphertext FROM feishu_admin.msg_device_push WHERE device_id=${a.device}`
    const cursors=await sql`SELECT id FROM feishu_admin.msg_device_cursor WHERE conversation_id=${cid}`
    const reads=await sql`SELECT id FROM feishu_admin.msg_read_range WHERE participant_id=${recipient!.id}`
    const state={delivery,status,receipts,binding,cursors,reads}
    recordLarkEvidence('database',state)
    return state
  }
  const retry=async()=>sql`UPDATE feishu_admin.platform_job SET available_at=now() WHERE public_id=${job}`
  return {a,sql,token,cid,event,notification,snapshot,retry,job}
}
it('TC-MSG-NATIVE-BACKGROUND: source notification routes to its actual recipient tenant and provider acceptance never acknowledges a message',async()=>{
  const f=await dispatch(true)
  await run('messenger.push')
  const {delivery,status,receipts,cursors,reads,binding}=await f.snapshot()
  expect(status).toMatchObject({state:'succeeded',attempts:1})
  expect(delivery).toMatchObject({state:'done',attempts:'1',row_version:'2',last_error:null})
  expect(deliveries).toHaveLength(1)
  const {token,...sent}=deliveries[0]!
  expect(token===f.token).toBe(true)
  expect(sent).toEqual({delivery_id:delivery!.public_id,key:delivery!.public_id,kind:'sync'})
  expect(receipts).toHaveLength(1)
  expect(receipts[0]).toMatchObject({resource_version:'1'})
  expect([cursors,reads]).toEqual([[],[]])
  assertLarkApiData('devicePushRegister','Worker used only the registered native binding',binding!.active,true)
})


for(const condition of ['busy','wrong','timeout'] as const){
  it('TC-MSG-PUSH-RETRY '+condition+' keeps a stable delivery id across leases and records both attempts',async()=>{
    const f=await dispatch()
    mode=condition
    await run('messenger.push','retry_scheduled')
    const pending=await f.snapshot()
    expect(pending.status).toMatchObject({state:'pending',attempts:1,last_error_code:'PUSH_PROVIDER_UNAVAILABLE'})
    expect(pending.delivery).toMatchObject({state:'pending',attempts:'1',last_error:'PUSH_PROVIDER_UNAVAILABLE'})
    expect(pending.receipts).toHaveLength(1)
    mode='accept';await f.retry()
    await run('messenger.push')
    const complete=await f.snapshot()
    expect(complete.status).toMatchObject({state:'succeeded',attempts:2})
    expect(complete.delivery).toMatchObject({state:'done',attempts:'2',last_error:null})
    expect(complete.receipts).toHaveLength(2)
    expect(deliveries.map(item=>item.key)).toEqual([pending.delivery!.public_id,pending.delivery!.public_id])
  },20000)
}
for(const condition of ['session','epoch','device','replacement','seen','membership'] as const){
  it('TC-MSG-NATIVE-REVOKE '+condition+' closes pending work without any external delivery',async()=>{
    const f=await dispatch()
    if(condition==='session') await f.sql`UPDATE feishu_admin.login_session SET revoked_at=now(),revoked_reason='logout' WHERE id=${f.a.nativeId}`
    if(condition==='epoch') await f.sql`UPDATE feishu_admin.tenant_account SET auth_version=auth_version+1 WHERE id=${f.a.a}`
    if(condition==='device') await f.sql`UPDATE feishu_admin.managed_device SET trust_status='blocked' WHERE public_id=${f.a.device}`
    if(condition==='replacement') await register(f.a)
    if(condition==='seen') await f.sql`UPDATE feishu_admin.msg_notification SET seen_at=now() WHERE public_id=${f.notification}`
    if(condition==='membership') await f.sql`UPDATE feishu_admin.msg_participant SET membership_version=membership_version+1 WHERE conversation_id=${f.cid} AND member_id=${f.a.m}`
    await run('messenger.push')
    expect(deliveries).toHaveLength(0)
    const after=await f.snapshot()
    expect(after.delivery).toMatchObject({state:'done',last_error:'PUSH_OBSOLETE'})
    expect(after.status).toMatchObject({state:'succeeded'})
    expect(after.receipts).toHaveLength(1)
  })
}
it('TC-MSG-PUSH-INVALID detaches and erases a permanently invalid device token',async()=>{
  const f=await dispatch()
  mode='invalid'
  await run('messenger.push')
  expect(deliveries).toHaveLength(1)
  const after=await f.snapshot()
  expect(after.delivery).toMatchObject({state:'done',last_error:'PUSH_TOKEN_INVALID'})
  expect(after.binding).toMatchObject({active:false,row_version:'2',token_ciphertext:''})
})
it('TC-MSG-PUSH-LATE a 410 for the previous token cannot disable its replacement',async()=>{
  const f=await dispatch()
  mode='invalid'
  onSend=async()=>{await register(f.a)}
  await run('messenger.push')
  const after=await f.snapshot()
  expect(after.delivery).toMatchObject({state:'done',last_error:'PUSH_OBSOLETE'})
  expect(after.binding).toMatchObject({active:true,row_version:'2'})
  expect(after.binding!.token_ciphertext).not.toEqual('')
})
it('TC-MSG-PUSH-STALE stale completion cannot publish a receipt or consume the next lease',async()=>{
  const f=await dispatch()
  onSend=async()=>{await f.sql`UPDATE feishu_admin.platform_job SET lease_token=${randomUUID()},lease_owner='next' WHERE public_id=${f.job}`}
  await run('messenger.push','lease_lost')
  const lost=await f.snapshot()
  expect(lost.delivery).toMatchObject({state:'pending',attempts:'0'})
  expect(lost.status).toMatchObject({state:'running',attempts:1})
  expect(lost.receipts).toEqual([])
  onSend=undefined
  await f.sql`UPDATE feishu_admin.platform_job SET lease_until=now()-interval '1 second' WHERE public_id=${f.job}`
  await run('messenger.push')
  const after=await f.snapshot()
  expect(after.delivery).toMatchObject({state:'done',attempts:'1'})
  expect(after.status).toMatchObject({state:'succeeded',attempts:2})
  expect(after.receipts).toHaveLength(1)
  expect(deliveries.map(item=>item.key)).toEqual([lost.delivery!.public_id,lost.delivery!.public_id])
})
it('TC-MSG-PUSH-DEAD exhausted lease remains a dead letter without delivered or read markers',async()=>{
  const f=await dispatch()
  mode='busy'
  await f.sql`UPDATE feishu_admin.platform_job SET attempts=9 WHERE public_id=${f.job}`
  await run('messenger.push','dead')
  const after=await f.snapshot()
  expect(after.delivery).toMatchObject({state:'dead',last_error:'PUSH_PROVIDER_UNAVAILABLE'})
  expect(after.status).toMatchObject({state:'dead',attempts:10})
  expect([after.cursors,after.reads]).toEqual([[],[]])
})


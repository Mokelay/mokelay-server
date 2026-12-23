import { createHash,randomBytes,randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createServer,type Server } from 'node:http'
import { beforeAll,afterAll,it,vi,expect } from 'vitest'
import { realtimeFixture,type RealtimeTestActor } from '../helpers/messenger-realtime-fixture'
import { auditedFetch,recordLarkEvidence,assertLarkApiData } from '../helpers/lark-evidence'
import { startLarkWorker,stopLarkProcess } from '../helpers/lark-process'

let provider:Server
const calls:{delivery_id:string,kind:string,key:string,valid:boolean}[]=[]
const key=randomBytes(32).toString('base64url')
const token=randomBytes(32).toString('base64url')
beforeAll(async()=>{
  provider=createServer(async(req,res)=>{
    if(req.url!=='/submit'||req.headers.authorization!=='Bearer '+key||req.headers['x-mokelay-channel']!=='apns:sandbox') {
      res.writeHead(403).end('{}')
      return
    }
    let raw=''
    for await (const fragment of req)raw+=fragment
    const body=JSON.parse(raw)
    const valid=body.token===token&&Object.keys(body).sort().join(',')==='delivery_id,kind,token'
    calls.push({delivery_id:body.delivery_id,kind:body.kind,key:String(req.headers['idempotency-key']),valid})
    res.writeHead(valid?202:400).end(JSON.stringify({delivery_id:body.delivery_id}))
  })
  await new Promise<void>((ok,reject)=>{provider.once('error',reject);provider.listen(0,'127.0.0.1',ok)})
  vi.stubEnv('LARK_MESSENGER_PUSH_KEY_B64',randomBytes(32).toString('base64'))
  vi.stubEnv('LARK_PUSH_APNS_SANDBOX_URL','http://127.0.0.1:'+(provider.address()as{port:number}).port+'/submit')
  vi.stubEnv('LARK_PUSH_APNS_SANDBOX_API_TOKEN',key)
})
const fixture=realtimeFixture(true,true)
afterAll(async()=>{
  provider?.closeAllConnections()
  await new Promise<void>(ok=>provider.close(()=>ok()))
})
async function post(actor:RealtimeTestActor,operation:string,body:object) {
  const entry=fixture.release.manifest.http.find(e=>e.origin.operationId===operation)!
  const response=await auditedFetch(fixture.base+entry.path,{method:'POST',headers:{...actor.bearer,'Content-Type':'application/json','Idempotency-Key':randomUUID()},body:JSON.stringify(body)})
  expect(response.status).toBe(200)
  const value=await response.json()
  expect(value).toMatchObject({ok:true})
  return value.data
}
it('TC-MSG-NATIVE-BACKGROUND: actual Node Web and Worker chain delivers one wakeup then a native client recovers through syncBatch',async()=>{
  const manifest=fixture.release.manifest
  if(process.env.LARK_MESSENGER_RELEASE)expect(manifest.releaseId).toEqual(process.env.LARK_MESSENGER_RELEASE)
  const raw=await readFile('.output/server/chunks/raw/manifest.mjs','utf8')
  const packed=JSON.parse(/^\s*const manifest = (".+");\s*$/m.exec(raw)![1]!)
  expect(packed===await readFile('server/assets/lark/manifest.json','utf8')).toBe(true)
  const sha=(s:Buffer|string)=>createHash('sha256').update(s).digest('hex')
  recordLarkEvidence('documentation',{releaseId:manifest.releaseId,manifest:sha(packed),server:sha(await readFile('.output/server/chunks/nitro/nitro.mjs'))})
  const sql=fixture.database.admin,owner=await fixture.actor(),reader=await fixture.actor(owner.t)
  const [identity]=await sql`SELECT t.public_id AS tenant_id,m.public_id AS member_id FROM feishu_admin.tenant t JOIN feishu_admin.member m ON m.tenant_id=t.id WHERE t.id=${owner.t} AND m.id=${reader.m}`
  const {id}=await post(owner,'groupCreate',{name:'Push recovery',member_ids:[identity]})
  const [row]=await sql`SELECT c.id,p.id AS pid,p.membership_version FROM feishu_admin.msg_conversation c JOIN feishu_admin.msg_participant p ON p.conversation_id=c.id WHERE c.public_id=${id} AND p.member_id=${reader.m}`
  const cid=String(row!.id),pid=String(row!.pid),epoch=String(row!.membership_version)
  assertLarkApiData('groupCreate','The recipient is a member in this group',String(row!.membership_version),'1')
  // Create a real paginated snapshot through the packaged reader. Age only
  // this fixture's clock columns before the scheduled Worker first starts.
  const second=await post(owner,'groupCreate',{name:'Snapshot cleanup',member_ids:[identity]})
  const list=manifest.http.find(e=>e.module==='messenger' && e.origin.operationId==='conversationList')!
  const page=await (await auditedFetch(fixture.base+list.path+'?limit=1',{headers:owner.bearer})).json()
  expect(page).toMatchObject({ok:true,data:{next_cursor:expect.any(String)}})
  expect([second.id,id]).toContain(page.data.items[0].id)
  const [snapshot]=await sql`SELECT id,item_count FROM feishu_admin.msg_list_snapshot WHERE member_id=${owner.m} AND identity_tenant_id=${owner.t}`
  assertLarkApiData('conversationList','Paged snapshot retained both live conversations before cleanup',Number(snapshot!.item_count),2)
  await sql`UPDATE feishu_admin.msg_list_snapshot SET snapshot_at=CURRENT_TIMESTAMP(6)-INTERVAL 16 MINUTE,expires_at=CURRENT_TIMESTAMP(6)-INTERVAL 1 MINUTE WHERE id=${snapshot!.id}`
  const bound=await post(reader,'devicePushRegister',{device_id:reader.device,provider:'apns',environment:'sandbox',push_token:token})
  const [binding]=await sql`SELECT device_id,context_id,row_version,active FROM feishu_admin.msg_device_push WHERE identity_tenant_id=${reader.t} AND member_id=${reader.m}`
  assertLarkApiData('devicePushRegister','Native device is bound to its session before message creation',binding,
    {device_id:bound.id,context_id:reader.native,row_version:String(bound.version),active:true})
  const command={conversation_id:id,type:'text',client_message_id:randomUUID(),content:{schema_version:1,
    blocks:[{node_id:'p',type:'paragraph',children:[{node_id:'t',type:'text',text:'background message'}]}]}}
  const sent=await post(owner,'messageSend',command)
  const [message]=await sql`SELECT m.public_id,m.body_json,e.event_seq,e.public_id AS event_id FROM feishu_admin.msg_message m JOIN feishu_admin.msg_event e ON e.message_id=m.id AND e.event_type='message.created' WHERE m.conversation_id=${cid}`
  assertLarkApiData('messageSend','Committed message, body and event precede push',message,
    {public_id:sent.id,body_json:command.content,event_seq:sent.event_seq,event_id:message!.event_id})
  const env:NodeJS.ProcessEnv={...process.env,LARK_WORKER_DATABASE_URL:fixture.database.workerUrl,
    LARK_AUTH_NATIVE_AUTHORIZE_URL:'https://auth.example.test'+manifest.http.find(e=>e.origin.operationId==='NATIVE_AUTH_AUTHORIZE')!.path}
  delete env.LARK_ASSET_DIR
  const worker=await startLarkWorker(env)
  const queue=async()=>sql`SELECT kind,state,attempts,last_error_code FROM feishu_admin.platform_job WHERE kind IN ('messenger.notification','messenger.push_dispatch','messenger.push') ORDER BY id`
  try{
    await vi.waitFor(async()=>expect((await queue()).map(j=>[j.kind,j.state])).toEqual([
      ['messenger.notification','succeeded'],['messenger.push_dispatch','succeeded'],['messenger.push','succeeded'],
    ]),{timeout:16000,interval:150})
    const deliveries=await sql`SELECT public_id,event_id,state,attempts,last_error FROM feishu_admin.msg_delivery_job WHERE conversation_id=${cid}`
    expect(deliveries).toHaveLength(1)
    expect(deliveries[0]).toMatchObject({event_id:message!.event_id,state:'done',attempts:'1',last_error:null})
    const deliveredId=String(deliveries[0]!.public_id)
    expect(calls).toEqual([{delivery_id:deliveredId,kind:'sync',key:deliveredId,valid:true}])
    const receipts=await sql`SELECT r.consumer,r.resource_version FROM feishu_admin.platform_consumer_receipt r JOIN feishu_admin.platform_job j ON j.kind=r.consumer AND r.source_event_id LIKE CONCAT(j.public_id,':%') WHERE j.kind IN ('messenger.notification','messenger.push_dispatch','messenger.push') ORDER BY j.id`
    expect(receipts.map(r=>r.consumer)).toEqual(['messenger.notification','messenger.push_dispatch','messenger.push'])
    expect(receipts.at(-1)!.resource_version).toEqual('1')
    for (const {kind,state,attempts} of await queue()) {
      recordLarkEvidence('worker',{kind,state,attempts,runtime:'packaged Web + Worker',producer:'messageSend',
        provider:'controlled loopback',calls,deliveries,receipts:receipts.filter(row=>row.consumer===kind)})
    }
    const cleanup='messenger.list_snapshot_gc'
    const completed=async()=>sql`SELECT public_id,state FROM feishu_admin.platform_job WHERE kind=${cleanup} AND state='succeeded'`
    await vi.waitFor(async()=>expect((await completed()).length).toBeGreaterThan(0),{timeout:16000,interval:150})
    const jobs=await completed()
    const [proof]=await sql`SELECT
      (SELECT COUNT(*) FROM feishu_admin.msg_list_snapshot WHERE id=${snapshot!.id}) AS headers,
      (SELECT COUNT(*) FROM feishu_admin.msg_list_snapshot_item WHERE snapshot_id=${snapshot!.id}) AS entries,
      (SELECT COUNT(*) FROM feishu_admin.msg_conversation WHERE owner_tenant_id=${owner.t}) AS conversations`
    assertLarkApiData('conversationList','Worker deleted expired snapshot and child rows, not conversations',
      [Number(proof!.headers),Number(proof!.entries),Number(proof!.conversations)],[0,0,2])
    recordLarkEvidence('database',{producer:'conversationList',jobKind:cleanup,jobs})
    recordLarkEvidence('worker',{runtime:'packaged Web + Worker',kind:cleanup,state:jobs[0]!.state,jobId:jobs[0]!.public_id,producer:'conversationList'})
    const cursors=async()=>sql`SELECT device_id,delivered_event_seq,offered_event_seq FROM feishu_admin.msg_device_cursor WHERE participant_id=${pid}`
    const reads=async()=>sql`SELECT start_seq,end_seq FROM feishu_admin.msg_read_range WHERE participant_id=${pid}`
    expect(await cursors()).toEqual([])
    expect(await reads()).toEqual([])
    const sync=await post(reader,'syncBatch',{targets:[{conversation_id:id,membership_version:epoch,after_event_seq:'0'}]})
    expect(sync.results[0].events).toContainEqual(expect.objectContaining({event_id:message!.event_id,event_seq:message!.event_seq,resource_id:sent.id}))
    assertLarkApiData('syncBatch','Recovery offers committed events while delivery and read still require explicit commands',await cursors(),
      [{device_id:reader.device,delivered_event_seq:'0',offered_event_seq:sync.results[0].scanned_through_seq}])
    expect(await reads()).toEqual([])
    const result=await post(reader,'devicePushDelete',{device_id:reader.device})
    const [deleted]=await sql`SELECT device_id,context_id,row_version,active,token_ciphertext,key_ref FROM feishu_admin.msg_device_push WHERE member_id=${reader.m}`
    assertLarkApiData('devicePushDelete','Native device is deactivated and stored secret erased',deleted,
      {device_id:result.id,context_id:reader.native,row_version:String(result.version),active:false,token_ciphertext:'',key_ref:''})
  } finally {
    recordLarkEvidence('worker',{queue:await queue()})
    await stopLarkProcess(worker.child)
  }
},100000)


import { randomBytes, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { beforeAll, afterAll, it, expect, vi } from 'vitest'
import { assetDigest, type ApplicationRelease } from 'mokelay-server-core/utils/application-release'
import { startServiceListener, closeServiceListener } from '../../server/utils/service-listener'
import { DslWorker } from '../../server/utils/lark/worker'
import { MysqlWorkerDatabase } from '../../server/utils/lark/mysql-worker-database'
import { realtimeFixture, type RealtimeTestActor } from '../helpers/messenger-realtime-fixture'
import { auditedFetch, assertLarkApiData, recordLarkEvidence, recordTestRelease } from '../helpers/lark-evidence'

const apiKey=randomBytes(32).toString('base64url'),deviceToken=randomBytes(32).toString('base64url')
const accepted:string[]=[]
const apns=createServer(async(req,res)=>{
  let data=''
  for await(const chunk of req)data+=chunk
  const body=JSON.parse(data)
  if(req.url!=='/submit'||req.headers.authorization!=='Bearer '+apiKey||req.headers['x-mokelay-channel']!=='apns:sandbox'||
     req.headers['idempotency-key']!==body.delivery_id||body.kind!=='sync'||body.token!==deviceToken){
    res.writeHead(403).end()
    return
  }
  accepted.push(body.delivery_id)
  res.writeHead(202,{'content-type':'application/json'}).end(JSON.stringify({delivery_id:body.delivery_id}))
})
beforeAll(async()=>{
  await new Promise<void>((resolve,reject)=>{apns.once('error',reject);apns.listen(0,'127.0.0.1',resolve)})
  vi.stubEnv('LARK_MESSENGER_PUSH_KEY_B64',randomBytes(32).toString('base64'))
  vi.stubEnv('LARK_PUSH_APNS_SANDBOX_URL','http://127.0.0.1:'+(apns.address() as {port:number}).port+'/submit')
  vi.stubEnv('LARK_PUSH_APNS_SANDBOX_API_TOKEN',apiKey)
})
afterAll(async()=>{
  apns.closeAllConnections()
  await new Promise<void>(resolve=>apns.close(()=>resolve()))
})
const f=realtimeFixture(false,false,async()=>{
  const readAsset=(path:string)=>readFile('server/assets/lark/'+path,'utf8')
  const bytes=await readAsset('manifest.json'), manifest=JSON.parse(bytes) as ApplicationRelease
  if(process.env.LARK_MESSENGER_RELEASE)expect(manifest.releaseId).toBe(process.env.LARK_MESSENGER_RELEASE)
  recordTestRelease(manifest.releaseId,assetDigest(bytes))
  return {readAsset,manifest}
})
const path=(name:string)=>f.release.manifest.http.find(e=>e.module==='messenger'&&e.origin.operationId===name)!.path
const text=(value:string)=>({schema_version:1,blocks:[{node_id:'p',type:'paragraph',children:[{node_id:'t',type:'text',text:value}]}]})
async function post(actor:RealtimeTestActor,operation:string,body:object,native=false){
  const url=f.base+path(operation)
  const response=await auditedFetch(url,{method:'POST',headers:{...(native?actor.bearer:actor.cookie),
    'content-type':'application/json','Idempotency-Key':randomUUID()},body:JSON.stringify(body)})
  const result=await response.json()
  expect(result,operation+' '+JSON.stringify(result.error)).toMatchObject({ok:true})
  return result.data
}
async function setup(){
  const sql=f.database.admin,owner=await f.actor(),reader=await f.actor(owner.t)
  const [identity]=await sql`SELECT m.public_id AS member_id,t.public_id AS tenant_id FROM feishu_admin.member m
      JOIN feishu_admin.tenant t ON m.tenant_id=t.id WHERE m.id=${reader.m}`
  const group=await post(owner,'groupCreate',{name:'Committed source',member_ids:[identity]})
  const [participant]=await sql`SELECT p.conversation_id,p.public_id,p.id FROM feishu_admin.msg_participant p
     JOIN feishu_admin.msg_conversation c ON c.id=p.conversation_id WHERE c.public_id=${group.id} AND p.member_id=${reader.m}`
  const conversation_id=String(group.id),cid=String(participant!.conversation_id)
  const send=()=>post(owner,'messageSend',{conversation_id,type:'text',client_message_id:randomUUID(),content:text('source')})
  return {sql,owner,reader,identity:identity!,conversation_id,cid,participant:participant!,send}
}
type Fixture=Awaited<ReturnType<typeof setup>>

// Exercise just this consumer, using its original pinned definition, lease,
// transaction and receipt. Other consumers may own unrelated pending jobs.
async function finish(producer:string,jobKind:string,source:string){
 const sql=f.database.admin
 const jobs=()=>sql`SELECT j.public_id,j.state,j.attempts,j.source_event_id,r.result_hash
    FROM feishu_admin.platform_job j LEFT JOIN feishu_admin.platform_consumer_receipt r
     ON r.consumer=j.kind AND r.source_event_id LIKE CONCAT(j.public_id,':%')
    WHERE j.kind=${jobKind} AND j.source_event_id=${source}`
 const before=await jobs()
 expect(before).toEqual([{public_id:expect.any(String),state:'pending',attempts:0,source_event_id:source,result_hash:null}])
 const runtime=await MysqlWorkerDatabase.open(f.database.workerUrl)
 const events:{kind?:string,event:string,jobId?:string}[]=[]
 const consumer=new DslWorker(runtime,'producer-proof',async()=>{
   const release=await f.app.snapshot()
   const definitions=release.jobDefinitions().filter(d=>d.kind===jobKind)
   expect(definitions).toHaveLength(1)
   return {...release,jobDefinitions:()=>definitions}
 },f.app.runtime,e=>{events.push(e);recordLarkEvidence('worker',e)})
 try {
   for(let i=0;i<12;i++){
     expect(await consumer.runOnce()).toBe(true)
     expect(events.at(-1)).toMatchObject({event:'completed',kind:jobKind})
     if(events.at(-1)?.jobId===before[0]!.public_id)break
   }
   expect(events.at(-1)?.jobId).toBe(before[0]!.public_id)
   const committed=await jobs()
   assertLarkApiData(producer,'Source-specific '+jobKind+' and one immutable Worker receipt',committed,
      [{...before[0],state:'succeeded',attempts:1,result_hash:expect.stringMatching(/^[0-9a-f]{64}$/)}])
   recordLarkEvidence('database',{producer,jobKind,jobs:committed})
 } finally {await consumer.stop();await runtime.end()}
}
async function notification(data:Fixture,producer:string,messageId:string,readerId=data.reader.m){
  const {sql,cid}=data
  const [event]=await sql`SELECT e.public_id,e.event_seq,m.id FROM feishu_admin.msg_event e
    JOIN feishu_admin.msg_message m ON e.message_id=m.id WHERE e.conversation_id=${cid}
    AND m.public_id=${messageId} AND e.event_type='message.created'`
  await finish(producer,'messenger.notification',String(event!.public_id))
  const notices=await sql`SELECT n.public_id,p.member_id,c.last_event_seq,c.last_event_id,j.state
    FROM feishu_admin.msg_notification n JOIN feishu_admin.msg_participant p ON p.id=n.recipient_participant_id
    JOIN feishu_admin.msg_consumer_checkpoint c ON c.conversation_id=n.conversation_id AND c.consumer_name='messenger.notification'
    JOIN feishu_admin.platform_job j ON j.kind='messenger.push_dispatch' AND j.source_event_id=n.public_id
    WHERE n.conversation_id=${cid} AND n.message_id=${event!.id}`
  assertLarkApiData(producer,'The exact recipient, checkpoint and downstream dispatch match this event',notices,
     [{public_id:expect.any(String),member_id:readerId,last_event_seq:event!.event_seq,last_event_id:event!.public_id,state:'pending'}])
  return String(notices[0]!.public_id)
}

it('MSG-JOB-ANNOUNCEMENT / announcementUpdate commits the exact notification source and projection',async()=>{
 const data=await setup()
 const result=await post(data.owner,'announcementUpdate',{conversation_id:data.conversation_id,expected_version:0,content:text('Notice')})
 const [message]=await data.sql`SELECT m.public_id FROM feishu_admin.msg_message m JOIN feishu_admin.msg_announcement a
   ON a.conversation_id=m.conversation_id WHERE a.public_id=${result.id} AND m.message_type='system'`
 await notification(data,'announcementUpdate',String(message!.public_id))
},45000)

it('MSG-JOB-FORWARD / messageForward and its source commit separate notification receipts',async()=>{
 const data=await setup(),src=await data.send()
 await notification(data,'messageSend',src.id)
 const result=await post(data.owner,'messageForward',{conversation_id:data.conversation_id,
    client_message_id:randomUUID(),source_message_ids:[src.id]})
 expect(result.id).not.toEqual(src.id)
 await notification(data,'messageForward',result.id)
},45000)

it('MSG-JOB-URGENT / urgentCreate dispatch spawns exactly one delivery for the current native binding',async()=>{
 const data=await setup(),src=await data.send()
 const normal=await notification(data,'messageSend',src.id)
 await finish('messageSend','messenger.push_dispatch',normal)
 const binding=await post(data.reader,'devicePushRegister',{provider:'apns',environment:'sandbox',device_id:data.reader.device,
    push_token:deviceToken},true)
 const devices=await data.sql`SELECT public_id,device_id,context_id,row_version,active FROM feishu_admin.msg_device_push
    WHERE identity_tenant_id=${data.reader.t} AND member_id=${data.reader.m} AND device_id=${data.reader.device}`
 assertLarkApiData('devicePushRegister','The returned device belongs to the exact native session and current binding revision',
   {devices,binding},{devices:[{public_id:expect.any(String),device_id:data.reader.device,context_id:data.reader.native,
      row_version:'1',active:true}],binding:{id:data.reader.device,version:1}})
 const [sent]=await post(data.owner,'urgentCreate',{message_id:src.id,recipient_ids:[data.participant.public_id]})
 expect(sent).toMatchObject({message_id:src.id,recipient_id:data.participant.public_id})
 const [urgent]=await data.sql`SELECT n.public_id FROM feishu_admin.msg_notification n JOIN feishu_admin.msg_message m ON m.id=n.message_id
   WHERE n.recipient_participant_id=${data.participant.id} AND m.public_id=${src.id} AND n.kind='urgent'`
 await finish('urgentCreate','messenger.push_dispatch',String(urgent!.public_id))
 const delivery=await data.sql`SELECT j.tenant_id,j.state,j.payload FROM feishu_admin.platform_job j
   WHERE j.kind='messenger.push' AND JSON_UNQUOTE(JSON_EXTRACT(j.payload,'$.notification_id'))=${urgent!.public_id}`
 const [queued]=await data.sql`SELECT d.public_id,e.public_id AS source FROM feishu_admin.msg_delivery_job d
    JOIN feishu_admin.msg_event e ON e.public_id=d.event_id WHERE d.conversation_id=${data.cid} AND e.event_type='urgent.created'`
 assertLarkApiData('urgentCreate','Only the active recipient binding gets a delivery',delivery,
    [{tenant_id:data.reader.t,state:'pending',payload:{member_id:data.reader.m,notification_id:urgent!.public_id,binding_version:String(binding.version),
        conversation_id:data.cid,participant_id:data.participant.id,membership_version:'1',binding_id:devices[0]!.public_id,
        event_id:queued!.source,delivery_id:queued!.public_id}}])
 await finish('urgentCreate','messenger.push',String(queued!.source))
 const status=await data.sql`SELECT public_id,state,attempts FROM feishu_admin.msg_delivery_job WHERE conversation_id=${data.cid}`
 assertLarkApiData('urgentCreate','Test channel received only the referenced delivery and recorded its receipt',
   {status,accepted},{status:[{public_id:queued!.public_id,state:'done',attempts:'1'}],accepted:[queued!.public_id]})
},45000)

it('MSG-JOB-INGEST / authenticated serviceMessageIngest produces the task recipient notification',async()=>{
 const data=await setup(),taskId=randomUUID(),event_id=randomUUID(),provider='mokelay.tasks'
 vi.stubEnv('LARK_MESSENGER_SERVICE_MEMBERS_JSON',JSON.stringify([{serviceId:'messenger-test',provider,tenantId:data.reader.t,memberId:data.reader.m}]))
 const [task]=await data.sql`INSERT INTO feishu_admin.task_item(public_id,tenant_id,creator_tenant_id,creator_member_id,title,description_ast)
    VALUES(${taskId},${data.owner.t},${data.owner.t},${data.owner.m},'Only task members can open this','{}') RETURNING id`
 await data.sql`INSERT INTO feishu_admin.task_card_delivery(public_id,tenant_id,conversation_id,task_id,event_key)
    VALUES(${randomUUID()},${data.owner.t},${data.cid},${task!.id},${event_id})`
 const command={provider,event_id,conversation_id:data.conversation_id,service_member_id:data.identity.member_id,summary:'查看任务',
   content:{schema_version:1,blocks:[{node_id:'resource',provider,type:'resource_card',resource:{kind:'task',resource_id:taskId,version:1}}]}}
 const service=f.database.service,route=path('serviceMessageIngest')
 const listener=await startServiceListener({...service.certs.server,ca:service.certs.ca,host:'127.0.0.1',port:0},[route],f.app.handler)
 try{
  const result=await service.send('https://127.0.0.1:'+(listener.address() as {port:number}).port,route,command,
   {signed:false,peer:service.certs.messenger,headers:{'Idempotency-Key':randomUUID()}})
  expect(result.body).toMatchObject({ok:true})
  await notification(data,'serviceMessageIngest',result.body.data.id,data.owner.m)
 }finally{await closeServiceListener(listener)}
},45000)


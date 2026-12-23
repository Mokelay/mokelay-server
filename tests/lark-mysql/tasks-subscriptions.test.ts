import { randomUUID } from 'node:crypto'
import { assertDeliveryRetry } from '../helpers/lark-delivery-retry'
import { readFileSync } from 'node:fs'
import { expect,it,vi,beforeAll,afterAll } from 'vitest'
import type { ApplicationRelease } from 'mokelay-server-core/utils/application-release'
import { tasksFixture,type TasksActor } from '../helpers/tasks-fixture'
import { assertLarkApiData,auditedFetch } from '../helpers/lark-evidence'
import { startServiceListener,closeServiceListener } from '../../server/utils/service-listener'
import { tasksErrorMap } from '../helpers/tasks-fixture'
const syncId='e138dcf0-07a1-50f9-b7c3-40b620b77e34',syncPath='/api/lark/'+syncId
const current=JSON.parse(readFileSync('server/assets/lark/manifest.json','utf8')) as ApplicationRelease
const entries=current.http.filter(x=>['groupCreate','serviceMessageIngest'].includes(x.origin.operationId))
entries.push({uuid:syncId,module:'tasks',auth:'service',transport:'json',servicePolicy:'tasks.sync.consume',errorMap:tasksErrorMap,method:'POST',path:syncPath,
 origin:{method:'POST',path:'/api/tasks/v1/internal/events',operationId:'syncEventConsume'}})
const f=tasksFixture(['deliveryRetry','syncEventConsume','notificationRead','notificationList','subscriptionList','subscriptionSave','subscriptionDelete'],{entries,jobs:['jobs/tasks.subscription.json']})
import { DslWorker } from '../../server/utils/lark/worker'
import { MysqlWorkerDatabase } from '../../server/utils/lark/mysql-worker-database'
import { recordLarkEvidence } from '../helpers/lark-evidence'
let tls:Awaited<ReturnType<typeof startServiceListener>>,serviceBase:string
let worker:DslWorker,workerDb:MysqlWorkerDatabase
const events:any[]=[]
beforeAll(async()=>{
 const {certs}=f.database.service
 tls=await startServiceListener({...certs.server,ca:certs.ca,host:'127.0.0.1',port:0},entries.filter(e=>e.auth==='service').map(e=>e.path),f.app.handler)
 serviceBase='https://127.0.0.1:'+(tls.address() as {port:number}).port
 vi.stubEnv('LARK_TASKS_CARD_BASE_URL',serviceBase)
 vi.stubEnv('LARK_TASKS_CARD_SERVER_CA',certs.ca)
 vi.stubEnv('LARK_TASKS_CARD_CLIENTS_JSON',JSON.stringify([{serviceId:'messenger-test',...certs.messenger}]))
 workerDb=await MysqlWorkerDatabase.open(f.database.workerUrl)
 worker=new DslWorker(workerDb,'tasks-sub',()=>f.app.snapshot(),f.app.runtime,e=>{events.push(e);recordLarkEvidence('worker',e)})
})
afterAll(async()=>{await worker?.stop();await workerDb?.end();if(tls)await closeServiceListener(tls)})
async function publicIdentity(actor:TasksActor){
 const [row]=await f.database.admin`SELECT t.public_id AS tenant_id,m.public_id AS member_id FROM feishu_admin.member m JOIN feishu_admin.tenant t ON t.id=m.tenant_id WHERE m.id=${actor.m} AND t.id=${actor.t}`
 return row!
}
async function conversation(actor:TasksActor){
 const bot=await f.actor(actor.t)
 vi.stubEnv('LARK_MESSENGER_SERVICE_MEMBERS_JSON',JSON.stringify([{serviceId:'messenger-test',provider:'mokelay.tasks',tenantId:actor.t,memberId:bot.m}]))
 const response=await auditedFetch(f.base+entries.find(x=>x.origin.operationId==='groupCreate')!.path,{method:'POST',headers:{...actor.cookie,'content-type':'application/json','idempotency-key':randomUUID()},body:JSON.stringify({name:'Tasks digest',member_ids:[await publicIdentity(bot)]})})
 const group=await response.json()
 expect(group).toMatchObject({ok:true})
 return {bot,conversation_id:group.data.id as string}
}
async function fixture(){
 const db=f.database,owner=await f.actor(),list_id=randomUUID()
 const [row]=await db.admin`INSERT INTO feishu_admin.task_list(public_id,tenant_id,owner_tenant_id,owner_member_id,name) VALUES(${list_id},${owner.t},${owner.t},${owner.m},'Subscription test') RETURNING id`
 const {bot,conversation_id}=await conversation(owner)
 return {db,owner,bot,list_id,id:String(row!.id),conversation_id,body:{list_id,conversation_id,frequency:'weekly',weekday:3,local_time:'19:15',timezone:'Asia/Shanghai'}}
}
it('TASK-SUB-01 · editor subscriptions use the real group, wall-clock schedule, idempotency, scoped list and cancellation',async()=>{
 const {db,owner,bot,id,list_id,conversation_id,body}=await fixture()
 const options={key:randomUUID(),ifMatch:'"1"'}
 expect(await f.request(owner,'subscriptionSave',{...body,local_time:'24:01'},options)).toMatchObject({ok:false,error:{code:'VALIDATION'}})
 expect(await f.request(owner,'subscriptionSave',{...body,timezone:'Unknown/Region'},options)).toMatchObject({ok:false,error:{code:'VALIDATION'}})
 const created=await f.request(owner,'subscriptionSave',body,options)
 expect(created,JSON.stringify(created.error)).toMatchObject({ok:true,data:{...body,version:1,state:'active'}})
 const subscription_id=created.data.id
 expect(await f.request(owner,'subscriptionSave',body,options)).toEqual(created)
 expect(await f.request(owner,'subscriptionSave',{...body,weekday:4},options)).toMatchObject({ok:false,error:{code:'IDEMPOTENCY_CONFLICT'}})
 const snapshots=()=>db.admin`SELECT s.public_id,s.row_version,s.subscriber_member_id,c.public_id AS conversation,j.state,j.kind,j.available_at,j.payload FROM feishu_admin.task_subscription s JOIN feishu_admin.msg_conversation c ON c.id=s.conversation_id JOIN feishu_admin.platform_job j ON j.source_event_id=s.public_id WHERE s.list_id=${id} ORDER BY j.id`
 const rows=await snapshots(),row=rows[0]!
 const due=new Date(String(row.available_at))
 expect([due.getUTCDay(),due.getUTCHours(),due.getUTCMinutes()]).toEqual([3,11,15])
 assertLarkApiData('subscriptionSave','Stable owned group subscription and real time-zone-aware job',rows,[{public_id:subscription_id,row_version:'1',subscriber_member_id:owner.m,conversation:conversation_id,state:'pending',kind:'tasks.subscription',available_at:row.available_at,payload:{subscription_id,list_id,conversation_id,bot_id:bot.m,actor_id:owner.m,generation:'1',cycle:'1',due_at:(row.payload as any).due_at,delivery_id:(row.payload as any).delivery_id,event_id:'sub:'+subscription_id+':'+(row.payload as any).due_at}}])
 const page=await f.request(owner,'subscriptionList',{list_id})
 expect(page).toEqual({ok:true,data:{items:[created.data],next_cursor:'',total_visible:1}})
 expect(await f.request(bot,'subscriptionList',{list_id})).toMatchObject({ok:false})
 assertLarkApiData('subscriptionList','List and denied request keep membership, subscription and queue unchanged',await snapshots(),rows)
 const second=await f.request(owner,'subscriptionSave',{...body,weekday:5},{ifMatch:'"2"'})
 expect(second,JSON.stringify(second.error)).toMatchObject({ok:true,data:{id:subscription_id,weekday:5,version:2}})
 expect((await snapshots()).map(x=>x.state)).toEqual(['cancelled','pending'])
 const remove={key:randomUUID(),ifMatch:'"2"'}
 expect(await f.request(owner,'subscriptionDelete',{subscription_id},remove)).toEqual({ok:true,data:{id:subscription_id,version:3,replayed:false}})
 expect(await f.request(owner,'subscriptionDelete',{subscription_id},remove)).toEqual({ok:true,data:{id:subscription_id,version:3,replayed:true}})
 assertLarkApiData('subscriptionDelete','Only the subscription and pending schedules are cancelled',await db.admin`SELECT j.state,s.id FROM feishu_admin.platform_job j LEFT JOIN feishu_admin.task_subscription s ON s.public_id=j.source_event_id WHERE j.source_event_id=${subscription_id} AND j.kind='tasks.subscription'`,[{state:'cancelled',id:null},{state:'cancelled',id:null}])
 expect(await db.admin`SELECT id FROM feishu_admin.msg_conversation WHERE public_id=${conversation_id} AND status='active'`).toHaveLength(1)
},30000)


it('TASK-NOT-01 · notification list, signed page, preference, recipient checks, CAS, replay and revoked grant',async()=>{
 const db=f.database,actor=await f.actor(),owner=await f.actor(actor.t),task_id=randomUUID()
 const [row]=await db.admin`INSERT INTO feishu_admin.task_item(public_id,tenant_id,creator_tenant_id,creator_member_id,title,description_ast) VALUES(${task_id},${owner.t},${owner.t},${owner.m},'Private title','[]') RETURNING id`
 const [grant]=await db.admin`INSERT INTO feishu_admin.task_grant(public_id,tenant_id,task_id,subject_kind,subject_tenant_id,subject_member_id,role,grantor_tenant_id,grantor_member_id) VALUES(${randomUUID()},${owner.t},${row!.id},'member',${actor.t},${actor.m},'viewer',${owner.t},${owner.m}) RETURNING id`
 const ids=[randomUUID(),randomUUID(),randomUUID()]
 for(const [index,kind] of ['mention','reminder','change'].entries())await db.admin`INSERT INTO feishu_admin.task_notification(public_id,tenant_id,recipient_tenant_id,recipient_member_id,event_key,kind,task_id,state) VALUES(${ids[index]},${owner.t},${actor.t},${actor.m},${randomUUID()},${kind},${row!.id},'sent')`
 await db.admin`INSERT INTO feishu_admin.task_preference(public_id,tenant_id,viewer_tenant_id,viewer_member_id,changes_enabled) VALUES(${randomUUID()},${owner.t},${actor.t},${actor.m},false)`
 const first=await f.request(actor,'notificationList',{limit:1,search:'private'})
 expect(first,JSON.stringify(first.error)).toMatchObject({ok:true,data:{total_visible:2,items:[{id:ids[1],resource_id:task_id,summary:'Private title',seen:false}]}})
 const cursor=first.data.next_cursor
 expect((await f.request(actor,'notificationList',{limit:1,search:'private',cursor})).data.items).toMatchObject([{id:ids[0],kind:'mention'}])
 expect(await f.request(owner,'notificationList')).toMatchObject({ok:true,data:{total_visible:0,items:[]}})
 assertLarkApiData('notificationList','Recipient, preference and ordering correspond to the two visible database references',
   await db.admin`SELECT public_id FROM feishu_admin.task_notification WHERE recipient_member_id=${actor.m} AND kind IN ('mention','reminder') ORDER BY created_at DESC,id DESC`,[{public_id:ids[1]},{public_id:ids[0]}])
 const input={notification_id:ids[0]},opts={key:randomUUID(),ifMatch:'"1"'}
 expect(await f.request(owner,'notificationRead',input,opts)).toMatchObject({ok:false,error:{code:'TASK_UNAVAILABLE'}})
 expect(await f.request(actor,'notificationRead',input,{ifMatch:'"2"'})).toMatchObject({ok:false,error:{code:'VERSION_CONFLICT'}})
 const read=await f.request(actor,'notificationRead',input,opts)
 expect(read,JSON.stringify(read.error)).toEqual({ok:true,data:{id:ids[0],version:2,replayed:false}})
 expect(await f.request(actor,'notificationRead',input,opts)).toEqual({ok:true,data:{id:ids[0],version:2,replayed:true}})
 expect(await f.request(actor,'notificationRead',input,{ifMatch:'"1"'})).toEqual({ok:true,data:{id:ids[0],version:2,replayed:true}})
 expect(await f.request(actor,'notificationList',{limit:1,search:'private',cursor})).toMatchObject({ok:false,error:{code:'CURSOR_STALE'}})
 await db.admin`UPDATE feishu_admin.task_grant SET revoked_at=now() WHERE id=${grant!.id}`
 expect(await f.request(actor,'notificationList')).toMatchObject({ok:true,data:{items:[],total_visible:0}})
 expect(await f.request(actor,'notificationRead',input,opts)).toMatchObject({ok:false,error:{code:'TASK_UNAVAILABLE'}})
 assertLarkApiData('notificationRead','Only one seen_at changes, stale writes and revoked replays do not change it',await db.admin`SELECT public_id,row_version FROM feishu_admin.task_notification WHERE task_id=${row!.id} AND seen_at IS NOT NULL`,[{public_id:ids[0],row_version:'2'}])
},30000)

it('TASK-EVENT-01 · mTLS-only event ingest, digest conflict, delayed identity proof and durable invalidation',async()=>{
 const db=f.database,actor=await f.actor(),identity=await publicIdentity(actor),task_id=randomUUID(),event_id=randomUUID()
 const [task]=await db.admin`INSERT INTO feishu_admin.task_item(public_id,tenant_id,creator_tenant_id,creator_member_id,title,description_ast) VALUES(${task_id},${actor.t},${actor.t},${actor.m},'Private title','[]') RETURNING id`
 await db.admin`INSERT INTO feishu_admin.task_notification(public_id,tenant_id,recipient_tenant_id,recipient_member_id,event_key,kind,task_id,state) VALUES(${randomUUID()},${actor.t},${actor.t},${actor.m},${randomUUID()},'mention',${task!.id},'pending')`
 const input={event_id,provider:'auth',event_type:'identity.changed',identity,resource_id:identity.member_id,source_version:4}
 vi.stubEnv('LARK_TASKS_EVENT_SERVICES_JSON',JSON.stringify([{serviceId:'tasks-test',provider:'auth',tenantId:actor.t}]))
 const send=async(payload:object,peer=db.service.certs.tasks)=>(await db.service.send(serviceBase,syncPath,payload,{signed:false,peer})).body
 expect(await f.request(actor,'syncEventConsume',input)).toMatchObject({ok:false})
 expect(await send(input,db.service.certs.messenger)).toMatchObject({ok:false})
 expect(await send({...input,provider:'contacts'})).toMatchObject({ok:false,error:{code:'SERVICE_FORBIDDEN'}})
 const accepted=await send(input)
 expect(accepted,JSON.stringify(accepted.error)).toMatchObject({ok:true,data:{version:1,replayed:false}})
 expect(await send(input)).toEqual({ok:true,data:{id:accepted.data.id,version:1,replayed:true}})
 expect(await send({...input,source_version:5})).toMatchObject({ok:false,error:{code:'IDEMPOTENCY_CONFLICT'}})
 expect(await db.admin`SELECT state FROM feishu_admin.task_notification WHERE task_id=${task!.id}`).toEqual([{state:'pending'}])
 await db.admin`UPDATE feishu_admin.member SET account_status='disabled' WHERE id=${actor.m}`
 const late={...input,event_id:randomUUID(),source_version:2}
 const second=await send(late)
 expect(second).toMatchObject({ok:true,data:{replayed:false}})
 const inbox=await db.admin`SELECT i.public_id,i.event_key,i.source_version,o.event_type,o.payload FROM feishu_admin.task_inbox i JOIN feishu_admin.outbox_event o ON o.aggregate_key=i.public_id AND o.tenant_id=i.tenant_id WHERE i.tenant_id=${actor.t} AND i.processed_at IS NOT NULL ORDER BY i.id`
 assertLarkApiData('syncEventConsume','Two independent source events, no duplicate or stale rollback and no message content',inbox,
   [input,late].map((v,i)=>({public_id:[accepted.data.id,second.data.id][i],event_key:v.event_id,source_version:String(v.source_version),event_type:'tasks.invalidate',payload:{reason:v.event_type,resource_id:v.resource_id}})))
 assertLarkApiData('syncEventConsume','Authoritative disabled member overrides out-of-order event',await db.admin`SELECT state FROM feishu_admin.task_notification WHERE task_id=${task!.id}`,[{state:'cancelled'}])
},30000)


async function duePayload(id:string){
 const db=f.database
 const [job]=await db.admin`SELECT id,payload FROM feishu_admin.platform_job WHERE source_event_id=${id} AND state='pending' AND kind='tasks.subscription' ORDER BY id DESC`
 const due_at=new Date(Date.now()-3600000).toISOString(),event_id='sub:'+id+':'+due_at
 const payload={...job!.payload as any,due_at,event_id}
 await db.admin`UPDATE feishu_admin.platform_job SET available_at=now(),payload=${db.admin.json(payload)},dedupe_key=${id+':'+payload.generation+':'+due_at+':'+payload.cycle} WHERE id=${job!.id}`
 return payload
}
async function tickSubscription(outcome='completed'){
 for(let i=0;i<80;i++){
   expect(await worker.runOnce()).toBe(true)
   const event=events.at(-1)
   if(event?.kind==='tasks.subscription'){
     expect(event.event,JSON.stringify(event)).toBe(outcome)
     return
   }
 }
 throw new Error('No subscription job')
}
async function due(id:string){const payload=await duePayload(id);await tickSubscription();return payload}
it('TASK-SUB-02 · periodic list card ingest, following scheduled job, lost speaking rights and owner notice',async()=>{
 const {db,owner,id,body,conversation_id}=await fixture()
 const response=await f.request(owner,'subscriptionSave',body,{ifMatch:'"1"'})
 expect(response,JSON.stringify(response.error)).toMatchObject({ok:true})
 const subscription=response.data.id,payload=await due(subscription)
 const [card]=await db.admin`SELECT d.public_id,d.state,d.event_key,m.body_json,m.plain_text FROM feishu_admin.task_card_delivery d JOIN feishu_admin.msg_message m ON m.id=d.message_id WHERE d.list_id=${id}`
 assertLarkApiData('subscriptionSave','First due period sends only the list reference, no private title',card,
   {public_id:payload.delivery_id,state:'sent',event_key:payload.event_id,plain_text:'查看清单进展',body_json:{schema_version:1,blocks:[{node_id:'resource',type:'resource_card',provider:'mokelay.tasks',resource:{kind:'task_list',resource_id:body.list_id,version:1}}]}})
 const pending=await db.admin`SELECT state FROM feishu_admin.platform_job WHERE source_event_id=${subscription} AND kind='tasks.subscription' ORDER BY id`
 expect(pending).toEqual([{state:'succeeded'},{state:'pending'}])
 await db.admin`UPDATE feishu_admin.msg_conversation SET status='dissolved',dissolved_at=now() WHERE public_id=${conversation_id}`
 const next=await due(subscription)
 const control=await db.admin`SELECT s.state,n.recipient_member_id,n.event_key,d.state AS delivery FROM feishu_admin.task_subscription s JOIN feishu_admin.task_notification n ON s.list_id=n.list_id JOIN feishu_admin.task_card_delivery d ON d.event_key=n.event_key WHERE s.public_id=${subscription} AND n.kind='access'`
 assertLarkApiData('subscriptionSave','Disbanded group pauses recurring delivery, cancels the next card and notifies the owner',control,
   [{state:'paused',recipient_member_id:owner.m,event_key:next.event_id,delivery:'cancelled'}])
},60000)

it('TASK-SUB-03 · explicit list retry keeps the same provider event, no duplicate message or next period',async()=>{
 const {db,owner,bot,list_id,body,conversation_id}=await fixture()
 const save=await f.request(owner,'subscriptionSave',body,{ifMatch:'"1"'})
 expect(save).toMatchObject({ok:true})
 const sid=save.data.id,payload=await duePayload(sid),delivery_id=payload.delivery_id
 await db.admin`UPDATE feishu_admin.msg_conversation SET settings='{"speak":"managers"}' WHERE public_id=${conversation_id}`
 for(let i=1;i<=5;i++){
   await tickSubscription(i===5?'dead':'retry_scheduled')
   const [row]=await db.admin`SELECT state,attempts,event_key FROM feishu_admin.task_card_delivery WHERE public_id=${delivery_id}`
   expect(row).toEqual({state:i===5?'failed':'pending',attempts:i,event_key:payload.event_id})
   if(i<5)await db.admin`UPDATE feishu_admin.platform_job SET available_at=now() WHERE kind='tasks.subscription' AND source_event_id=${sid} AND state='pending'`
 }
 await db.admin`UPDATE feishu_admin.msg_conversation SET settings='{"speak":"all"}' WHERE public_id=${conversation_id}`
 const args={delivery_id},opts={key:randomUUID()}
 expect(await f.request(bot,'deliveryRetry',args)).toMatchObject({ok:false})
 const retry=await f.request(owner,'deliveryRetry',args,opts)
 expect(retry,JSON.stringify(retry.error)).toEqual({ok:true,data:{id:delivery_id,list_id,state:'pending',version:7}})
 expect(await f.request(owner,'deliveryRetry',args,opts)).toEqual(retry)
 await tickSubscription()
 await assertDeliveryRetry(db,'tasks.subscription',sid,events.at(-1))
 const final=await f.request(owner,'deliveryRetry',args,opts)
 expect(final,JSON.stringify(final.error)).toMatchObject({ok:true,data:{id:delivery_id,list_id,state:'sent',version:8}})
 assertLarkApiData('deliveryRetry','One digest despite repeated attempts, same event key and confirmed Messenger ACK',
   await db.admin`SELECT i.event_key,m.public_id FROM feishu_admin.msg_inbox i JOIN feishu_admin.msg_message m ON m.id=i.result_message_id WHERE i.provider='mokelay.tasks' AND i.event_key=${payload.event_id}`,[{event_key:payload.event_id,public_id:final.data.message_id}])
 expect(await db.admin`SELECT state,attempts FROM feishu_admin.platform_job WHERE source_event_id=${sid} AND kind='tasks.subscription' ORDER BY id`).toEqual(
     [{state:'dead',attempts:5},{state:'pending',attempts:0},{state:'succeeded',attempts:1}])
},60000)
it('TASK-EVENT-02 · authoritative contact revocation preserves independent grants and respects policy',async()=>{
 const db=f.database,owner=await f.actor(),guest=await f.actor(),pair=randomUUID(),policy=randomUUID(),list=randomUUID()
 const identity=await publicIdentity(owner)
 vi.stubEnv('LARK_TASKS_EVENT_SERVICES_JSON',JSON.stringify([{serviceId:'tasks-test',provider:'contacts',tenantId:owner.t}]))
 const send=async(event_type:string,resource_id:string)=>(await db.service.send(serviceBase,syncPath,
   {event_type,resource_id,identity,provider:'contacts',event_id:randomUUID(),source_version:2},{signed:false,peer:db.service.certs.tasks})).body
 await db.admin`INSERT INTO feishu_admin.ct_pair(public_id,left_tenant_id,left_member_id,right_tenant_id,right_member_id,state,removed_at)
     VALUES(${pair},${owner.t},${owner.m},${guest.t},${guest.m},'removed',now())`
 await db.admin`INSERT INTO feishu_admin.ct_directory_policy(public_id,tenant_id,external_allowed) VALUES(${policy},${owner.t},false)`
 const [row]=await db.admin`INSERT INTO feishu_admin.task_list(public_id,tenant_id,owner_tenant_id,owner_member_id,name) VALUES(${list},${owner.t},${owner.t},${owner.m},'Secret list') RETURNING id`
 const pk=row!.id
 await db.admin`INSERT INTO feishu_admin.task_grant(public_id,tenant_id,list_id,subject_kind,subject_tenant_id,subject_member_id,role,grantor_tenant_id,grantor_member_id)
      VALUES(${randomUUID()},${owner.t},${pk},'member',${guest.t},${guest.m},'viewer',${owner.t},${owner.m})`
 await db.admin`INSERT INTO feishu_admin.task_notification(public_id,tenant_id,recipient_tenant_id,recipient_member_id,event_key,kind,list_id,state)
      VALUES(${randomUUID()},${owner.t},${guest.t},${guest.m},${randomUUID()},'mention',${pk},'pending')`
 const snapshot=()=>db.admin`SELECT n.state,n.row_version,g.revoked_at FROM feishu_admin.task_notification n JOIN feishu_admin.task_grant g ON g.list_id=n.list_id WHERE n.list_id=${pk}`
 const changed=await send('contacts.relationship.changed',pair)
 expect(changed,JSON.stringify(changed.error)).toMatchObject({ok:true})
 expect(await snapshot()).toEqual([{state:'pending',row_version:'1',revoked_at:null}])
 const blocked=await send('contacts.policy.changed',policy)
 expect(blocked,JSON.stringify(blocked.error)).toMatchObject({ok:true})
 assertLarkApiData('syncEventConsume','Contacts revocation preserves the independent task grant, policy cancels pending delivery',await snapshot(),
   [{state:'cancelled',row_version:'2',revoked_at:null}])
},30000)

it('TASK-EVENT-03 · stale Messenger event rechecks live group, dissolved group pauses recurring send',async()=>{
 const {db,owner,conversation_id,body}=await fixture()
 const save=await f.request(owner,'subscriptionSave',body,{ifMatch:'"1"'})
 expect(save).toMatchObject({ok:true})
 const identity=await publicIdentity(owner)
 vi.stubEnv('LARK_TASKS_EVENT_SERVICES_JSON',JSON.stringify([{serviceId:'tasks-test',provider:'messenger',tenantId:owner.t}]))
 const send=async(source_version:number)=>(await db.service.send(serviceBase,syncPath,
    {event_type:'messenger.participant.changed',resource_id:conversation_id,identity,provider:'messenger',event_id:randomUUID(),source_version},
    {signed:false,peer:db.service.certs.tasks})).body
 const status=()=>db.admin`SELECT state,row_version FROM feishu_admin.task_subscription WHERE public_id=${save.data.id}`
 expect(await send(5)).toMatchObject({ok:true})
 expect(await status()).toEqual([{state:'active',row_version:'1'}])
 await db.admin`UPDATE feishu_admin.msg_conversation SET status='dissolved',dissolved_at=now() WHERE public_id=${conversation_id}`
 const changed=await send(2)
 expect(changed,JSON.stringify(changed.error)).toMatchObject({ok:true})
 assertLarkApiData('syncEventConsume','Group loss updates the subscription generation from SQL facts, even with reordered input',await status(),
   [{state:'paused',row_version:'2'}])
},30000)

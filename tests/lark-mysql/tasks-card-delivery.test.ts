import { randomUUID } from 'node:crypto'
import { assertDeliveryRetry } from '../helpers/lark-delivery-retry'
import { expect,it } from 'vitest'
import { tasksFixture,type TasksActor } from '../helpers/tasks-fixture'
import { assertLarkApiData } from '../helpers/lark-evidence'

import { vi,beforeAll,afterAll } from 'vitest'
import { DslWorker } from '../../server/utils/lark/worker'
import { MysqlWorkerDatabase } from '../../server/utils/lark/mysql-worker-database'
import { recordLarkEvidence } from '../helpers/lark-evidence'
import { startServiceListener,closeServiceListener } from '../../server/utils/service-listener'
import { readFileSync } from 'node:fs'
import type { ApplicationRelease } from 'mokelay-server-core/utils/application-release'
import { auditedFetch } from '../helpers/lark-evidence'

const current=JSON.parse(readFileSync('server/assets/lark/manifest.json','utf8')) as ApplicationRelease
const entries=current.http.filter(e=>['serviceMessageIngest','groupCreate','messageSend','messageContext'].includes(e.origin.operationId!))
const f=tasksFixture(['cardDispatch','deliveryRetry','cardResolve','taskFromMessages','sourceResolve'],{entries,jobs:['jobs/tasks.card_delivery.json']})
let tls:Awaited<ReturnType<typeof startServiceListener>>,worker:DslWorker,workerDb:MysqlWorkerDatabase
const events:any[]=[]
beforeAll(async()=>{
 const {app,database}=f,certs=database.service.certs
 const path=entries.find(x=>x.origin.operationId==='serviceMessageIngest')!.path
 tls=await startServiceListener({...certs.server,ca:certs.ca,host:'127.0.0.1',port:0},[path],app.handler)
 vi.stubEnv('LARK_TASKS_CARD_BASE_URL','https://127.0.0.1:'+(tls.address() as {port:number}).port)
 vi.stubEnv('LARK_TASKS_CARD_SERVER_CA',certs.ca)
 vi.stubEnv('LARK_TASKS_CARD_CLIENTS_JSON',JSON.stringify([{serviceId:'messenger-test',...certs.messenger}]))
 workerDb=await MysqlWorkerDatabase.open(database.workerUrl)
 worker=new DslWorker(workerDb,'tasks-card',()=>app.snapshot(),app.runtime,e=>{events.push(e);recordLarkEvidence('worker',e)})
})
afterAll(async()=>{await worker?.stop();await workerDb?.end();if(tls)await closeServiceListener(tls)})
async function runCard(state='completed'){
 for(let i=0;i<80;i++){
   expect(await worker.runOnce(),JSON.stringify(events.slice(-3))).toBe(true)
   const last=events.at(-1)
   if(last?.kind==='tasks.card_delivery'){
     expect(last.event,JSON.stringify(last)).toBe(state)
     return last
   }
 }
 throw new Error('No runnable card delivery')
}
async function fixture(){
 const db=f.database, actor=await f.actor(),task_id=randomUUID()
 const [row]=await db.admin`INSERT INTO feishu_admin.task_item(public_id,tenant_id,creator_tenant_id,creator_member_id,title,description_ast) VALUES(${task_id},${actor.t},${actor.t},${actor.m},'Discussion','{}') RETURNING id`
 return {db,actor,task_id,id:String(row!.id)}
}
async function publicIdentity(actor:TasksActor) {
 const [row]=await f.database.admin`SELECT t.public_id AS tenant_id,m.public_id AS member_id FROM feishu_admin.member m JOIN feishu_admin.tenant t ON t.id=m.tenant_id WHERE m.id=${actor.m} AND t.id=${actor.t}`
 return row!
}
async function messenger(actor:TasksActor,operation:string,body:Record<string,unknown>){
 const entry=entries.find(x=>x.module==='messenger'&&x.origin.operationId===operation)!
 const response=await auditedFetch(f.base+entry.path,{method:'POST',headers:{...actor.cookie,'content-type':'application/json','idempotency-key':randomUUID()},body:JSON.stringify(body)})
 const result=await response.json()
 expect(result,result.error?.code).toMatchObject({ok:true})
 return result.data
}
async function conversation(actor:TasksActor){
 const bot=await f.actor(actor.t)
 vi.stubEnv('LARK_MESSENGER_SERVICE_MEMBERS_JSON',JSON.stringify([{serviceId:'messenger-test',provider:'mokelay.tasks',tenantId:actor.t,memberId:bot.m}]))
 const group=await messenger(actor,'groupCreate',{name:'Tasks protocol',member_ids:[await publicIdentity(bot)]})
 return {bot,conversation_id:group.id as string}
}
it('TASK-SRC-01 · viewable Messenger messages create one independent task, source history checked separately',async()=>{
 const actor=await f.actor(), outsider=await f.actor(actor.t),db=f.database
 const {conversation_id,bot}=await conversation(actor)
 const message=await messenger(actor,'messageSend',{conversation_id,type:'text',client_message_id:randomUUID(),
     content:{schema_version:1,blocks:[{node_id:'p',type:'paragraph',children:[{node_id:'s',type:'text',text:'Private original message'}]}]}})
 const body={conversation_id,message_ids:[message.id],title:'Reviewed task'},key=randomUUID()
 expect(await f.request(outsider,'taskFromMessages',body)).toMatchObject({ok:false,error:{code:'TASK_UNAVAILABLE'}})
 const first=await f.request(actor,'taskFromMessages',body,{key})
 expect(first,first.error?.code).toMatchObject({ok:true,data:{title:body.title,version:1,description:[]}})
 expect(await f.request(actor,'taskFromMessages',body,{key})).toEqual(first)
 const task_id=first.data.id
 const persisted=await db.admin`SELECT t.public_id,t.title,s.kind,m.public_id AS origin FROM feishu_admin.task_item t JOIN feishu_admin.task_source s ON s.task_id=t.id JOIN feishu_admin.msg_message m ON m.id=s.message_id WHERE t.tenant_id=${actor.t}`
 assertLarkApiData('taskFromMessages','Only caller-confirmed title and FK, no duplicate task or message text on replay',persisted,[{public_id:task_id,title:body.title,kind:'message',origin:message.id}])
 const source=await f.request(actor,'sourceResolve',{task_id})
 const route=entries.find(x=>x.origin.operationId==='messageContext')!.path+'?message_id='+message.id+'&radius=1'
 expect(source,source.error?.code).toEqual({ok:true,data:{items:[{kind:'message',available:true,reason:'',route}],next_cursor:'',total_visible:1}})
 const resolved=await (await auditedFetch(f.base+route,{headers:actor.cookie})).json()
 expect(resolved).toMatchObject({ok:true})
 expect(JSON.stringify(resolved.data)).toContain(message.id)
 const ref={resource_id:task_id,kind:'task'}
 expect(await f.request(bot,'cardResolve',ref)).toEqual({ok:true,data:{available:false,...ref}})
 const view=await f.request(actor,'cardResolve',ref)
 expect(view).toMatchObject({ok:true,data:{available:true,title:body.title,...ref,route:'/api/lark/60f05de2-6396-5ad0-a366-9e7f0daa5f9c?task_id='+task_id}})
 const [row]=await db.admin`SELECT id,public_id,title FROM feishu_admin.task_item WHERE public_id=${task_id}`
 assertLarkApiData('cardResolve','Current resource title for authorized member only, conversation bot receives no data',[view.data.resource_id,view.data.title],[row!.public_id,row!.title])
 await db.admin`INSERT INTO feishu_admin.task_grant(public_id,tenant_id,task_id,subject_kind,subject_tenant_id,subject_member_id,role,grantor_tenant_id,grantor_member_id)
 VALUES(${randomUUID()},${actor.t},${row!.id},'member',${actor.t},${outsider.m},'viewer',${actor.t},${actor.m})`
 const unavailable=await f.request(outsider,'sourceResolve',{task_id})
 expect(unavailable).toEqual({ok:true,data:{items:[{kind:'message',available:false,reason:'SOURCE_UNAVAILABLE'}],next_cursor:'',total_visible:1}})
 assertLarkApiData('sourceResolve','Task viewer has no current conversation membership and receives no route or message identifier',
   await db.admin`SELECT c.public_id FROM feishu_admin.msg_conversation c JOIN feishu_admin.msg_participant p ON p.conversation_id=c.id WHERE c.public_id=${conversation_id} AND p.member_id=${outsider.m} AND p.state='joined'`,[])
},30000)


it('TASK-CARD-01 · authorized dispatch, retry key scope and provider event continuity',async()=>{
 const {db,actor,id,task_id}=await fixture(),{bot,conversation_id}=await conversation(actor)
 const key=randomUUID(),body={task_id,conversation_id}
 const first=await f.request(actor,'cardDispatch',body,{key})
 expect(first,JSON.stringify(first.error)).toMatchObject({ok:true,data:{version:1,state:'pending',task_id}})
 expect(await f.request(actor,'cardDispatch',body,{key})).toEqual(first)
 const delivery_id=first.data.id as string
 const snapshot=()=>db.admin`SELECT d.event_key,d.state,d.public_id,d.row_version,d.attempts,j.kind,j.state AS job_state,j.max_attempts,j.payload FROM feishu_admin.task_card_delivery d JOIN feishu_admin.platform_job j ON d.event_key=j.source_event_id WHERE d.task_id=${id} ORDER BY j.id`
 const rows=await snapshot(),event_id=String(rows[0]!.event_key)
 const payload={delivery_id,event_id,task_id,conversation_id,actor_id:actor.m,bot_id:bot.m,task_version:'1',generation:'1'}
 const expected={public_id:delivery_id,event_key:event_id,row_version:'1',state:'pending',attempts:0,kind:'tasks.card_delivery',max_attempts:5,job_state:'pending',payload}
 assertLarkApiData('cardDispatch','One pending delivery bound to one job and stable provider event after replay',rows,[expected])
 expect(await f.request(bot,'deliveryRetry',{delivery_id})).toMatchObject({ok:false,error:{code:'TASK_UNAVAILABLE'}})
 expect(await f.request(actor,'deliveryRetry',{delivery_id})).toEqual(first)
 expect(await snapshot()).toEqual(rows)
 await runCard()
 const [saved]=await db.admin`SELECT d.state,d.row_version,d.attempts,m.public_id AS message,m.plain_text,m.message_type,p.member_id,j.state AS job_state FROM feishu_admin.task_card_delivery d JOIN feishu_admin.msg_message m ON m.id=d.message_id JOIN feishu_admin.msg_participant p ON p.id=m.sender_participant_id JOIN feishu_admin.platform_job j ON j.source_event_id=d.event_key WHERE d.public_id=${delivery_id}`
 expect(saved).toMatchObject({state:'sent',row_version:'2',attempts:1,plain_text:'查看任务',message_type:'card',member_id:bot.m,job_state:'succeeded'})
 const retry=await f.request(actor,'deliveryRetry',{delivery_id})
 expect(retry).toEqual({ok:true,data:{id:delivery_id,task_id,state:'sent',version:2,message_id:saved!.message}})
 assertLarkApiData('deliveryRetry','mTLS card replay returns the same single inbox, message, provider event and SQL receipt',await db.admin`SELECT i.event_key,m.public_id,j.state,r.resource_version FROM feishu_admin.msg_inbox i JOIN feishu_admin.msg_message m ON m.id=i.result_message_id JOIN feishu_admin.platform_job j ON j.source_event_id=i.event_key JOIN feishu_admin.platform_consumer_receipt r ON r.consumer=j.kind AND r.source_event_id LIKE CONCAT(j.public_id,':%') WHERE i.provider='mokelay.tasks' AND i.event_key=${event_id}`,
  [{event_key:event_id,public_id:retry.data.message_id,state:'succeeded',resource_version:'1'}])
},60000)


it('TASK-CARD-02 · five rejected mTLS attempts, one explicit retry generation and unchanged provider event',async()=>{
 const db=f.database,actor=await f.actor(),{bot,conversation_id}=await conversation(actor)
 const origin=await messenger(actor,'messageSend',{conversation_id,type:'text',client_message_id:randomUUID(),
   content:{schema_version:1,blocks:[{node_id:'p',type:'paragraph',children:[{node_id:'t',type:'text',text:'私密来源'}]}]}})
 const input={conversation_id,message_ids:[origin.id],title:'任务卡片保密',send_card:true}
 const key=randomUUID(),created=await f.request(actor,'taskFromMessages',input,{key})
 expect(created,JSON.stringify(created.error)).toMatchObject({ok:true,data:{title:input.title,card_delivery:{state:'pending',version:1}}})
 const task_id=created.data.id,delivery_id=created.data.card_delivery.id
 const [delivery]=await db.admin`SELECT event_key FROM feishu_admin.task_card_delivery WHERE public_id=${delivery_id}`
 const event_id=delivery!.event_key
 await db.admin`UPDATE feishu_admin.msg_conversation SET settings='{"speak":"managers"}' WHERE public_id=${conversation_id}`
 for(let i=1;i<=5;i++){
   await runCard(i===5?'dead':'retry_scheduled')
   const [state]=await db.admin`SELECT j.attempts,j.state AS queue,d.attempts AS attempts_sent,d.state,d.row_version,d.message_id FROM feishu_admin.platform_job j JOIN feishu_admin.task_card_delivery d ON d.event_key=j.source_event_id WHERE d.public_id=${delivery_id}`
   expect(state).toEqual({attempts:i,queue:i===5?'dead':'pending',attempts_sent:i,state:i===5?'failed':'pending',row_version:String(i+1),message_id:null})
   if(i<5)await db.admin`UPDATE feishu_admin.platform_job SET available_at=now() WHERE source_event_id=${event_id} AND kind='tasks.card_delivery'`
 }
 const recent=await f.request(actor,'taskFromMessages',input,{key})
 expect(recent).toMatchObject({ok:true,data:{id:task_id,card_delivery:{id:delivery_id,version:6,state:'failed'}}})
 expect(await db.admin`SELECT id FROM feishu_admin.msg_inbox WHERE provider='mokelay.tasks' AND event_key=${event_id}`).toEqual([])
 await db.admin`UPDATE feishu_admin.msg_conversation SET settings='{"speak":"all"}' WHERE public_id=${conversation_id}`
 const options={key:randomUUID()},retry=await f.request(actor,'deliveryRetry',{delivery_id},options)
 expect(retry,JSON.stringify(retry.error)).toEqual({ok:true,data:{task_id,id:delivery_id,state:'pending',version:7}})
 expect(await f.request(actor,'deliveryRetry',{delivery_id},options)).toEqual(retry)
 await runCard()
 await assertDeliveryRetry(db,'tasks.card_delivery',String(event_id),events.at(-1))
 const final=await f.request(actor,'deliveryRetry',{delivery_id},options)
 expect(final).toMatchObject({ok:true,data:{id:delivery_id,task_id,version:8,state:'sent'}})
 assertLarkApiData('deliveryRetry','Five failed attempts, a separate generation, the same event and one final accepted mTLS inbox',
   await db.admin`SELECT j.attempts,j.state AS job_state,d.event_key,m.public_id,m.plain_text,p.member_id FROM feishu_admin.task_card_delivery d JOIN feishu_admin.platform_job j ON j.source_event_id=d.event_key JOIN feishu_admin.msg_message m ON m.id=d.message_id JOIN feishu_admin.msg_participant p ON p.id=m.sender_participant_id WHERE d.public_id=${delivery_id} ORDER BY j.id`,
   [{attempts:5,job_state:'dead'},{attempts:1,job_state:'succeeded'}].map(x=>({...x,event_key:event_id,public_id:final.data.message_id,plain_text:'查看任务',member_id:bot.m})))
 assertLarkApiData('taskFromMessages','Failed delivery never duplicates the source task',await db.admin`SELECT public_id,title FROM feishu_admin.task_item WHERE tenant_id=${actor.t}`,[{public_id:task_id,title:input.title}])
},60000)

it('TASK-CARD-03 · a conversation owner loses task sharing authority between command and Worker claim',async()=>{
 const {db,actor,id,task_id}=await fixture(),editor=await f.actor(actor.t),{conversation_id}=await conversation(editor)
 const [grant]=await db.admin`INSERT INTO feishu_admin.task_grant(public_id,tenant_id,task_id,subject_kind,subject_tenant_id,subject_member_id,role,grantor_tenant_id,grantor_member_id)
 VALUES(${randomUUID()},${actor.t},${id},'member',${editor.t},${editor.m},'editor',${actor.t},${actor.m}) RETURNING id`
 const command={task_id,conversation_id},key=randomUUID()
 const queued=await f.request(editor,'cardDispatch',command,{key})
 expect(queued,JSON.stringify(queued.error)).toMatchObject({ok:true,data:{state:'pending'}})
 expect(await f.request(actor,'deliveryRetry',{delivery_id:queued.data.id})).toMatchObject({ok:false,error:{code:'SERVICE_FORBIDDEN'}})
 await db.admin`UPDATE feishu_admin.task_grant SET revoked_at=now() WHERE id=${grant!.id}`
 expect(await f.request(editor,'cardDispatch',command,{key})).toMatchObject({ok:false,error:{code:'TASK_UNAVAILABLE'}})
 await runCard()
 assertLarkApiData('cardDispatch','Revoked editor produces a durable cancellation without a message or inbox',await db.admin`SELECT d.state,d.message_id,i.result_message_id FROM feishu_admin.task_card_delivery d LEFT JOIN feishu_admin.msg_inbox i ON i.event_key=d.event_key AND i.provider='mokelay.tasks' WHERE d.public_id=${queued.data.id}`,[{state:'cancelled',message_id:null,result_message_id:null}])
},60000)


it('TASK-CARD-04 · provider commits before lease loss, the next claim recovers without a second send',async()=>{
 const {db,actor,id,task_id}=await fixture(),{conversation_id}=await conversation(actor)
 const command=await f.request(actor,'cardDispatch',{task_id,conversation_id})
 expect(command,JSON.stringify(command.error)).toMatchObject({ok:true,data:{state:'pending'}})
 const original=f.app.runtime.resolveHttpTarget!
 let sends=0
 f.app.runtime.resolveHttpTarget=async(...args)=>{
   const target=await original(...args)
   if(args[0]!=='lark.tasks.messengerIngest')return target
   return {...target,transport:async(url,init)=>{
    sends++
    const result=await target.transport!(url,init)
    await result.arrayBuffer()
    await db.admin`UPDATE feishu_admin.platform_job SET lease_until=now()-interval '1 second' WHERE public_id=${args[2].job!.publicId} AND state='running'`
    throw new Error('Simulated lost response after a real committed mTLS POST')
   }}
 }
 try {
   await runCard('lease_lost')
   const pending=await db.admin`SELECT d.state,d.message_id,i.result_message_id FROM feishu_admin.task_card_delivery d JOIN feishu_admin.msg_inbox i ON i.event_key=d.event_key AND i.provider='mokelay.tasks' WHERE d.task_id=${id}`
   expect(pending).toEqual([{state:'pending',message_id:null,result_message_id:expect.any(String)}])
   await runCard()
   expect(sends).toBe(1)
   assertLarkApiData('cardDispatch','Expired worker cannot commit. Recovery joins provider inbox and commits without sending again',
      await db.admin`SELECT d.state,d.message_id,j.attempts,j.state AS queue FROM feishu_admin.task_card_delivery d JOIN feishu_admin.platform_job j ON j.source_event_id=d.event_key WHERE d.task_id=${id}`,
      [{state:'sent',message_id:pending[0]!.result_message_id,attempts:2,queue:'succeeded'}])
 } finally { f.app.runtime.resolveHttpTarget=original }
},60000)
it('TASK-CARD-05 · live list card metadata is removed immediately on membership revocation or deletion',async()=>{
 const db=f.database,owner=await f.actor(),viewer=await f.actor(owner.t),resource_id=randomUUID()
 const [list]=await db.admin`INSERT INTO feishu_admin.task_list(public_id,tenant_id,owner_tenant_id,owner_member_id,name) VALUES(${resource_id},${owner.t},${owner.t},${owner.m},'Live list') RETURNING id`
 const input={resource_id,kind:'task_list'},hidden={ok:true,data:{...input,available:false}}
 expect(await f.request(viewer,'cardResolve',input)).toEqual(hidden)
 const [grant]=await db.admin`INSERT INTO feishu_admin.task_grant(public_id,tenant_id,list_id,subject_kind,subject_tenant_id,subject_member_id,role,grantor_tenant_id,grantor_member_id)
 VALUES(${randomUUID()},${owner.t},${list!.id},'member',${viewer.t},${viewer.m},'viewer',${owner.t},${owner.m}) RETURNING id`
 expect(await f.request(viewer,'cardResolve',input)).toEqual({ok:true,data:{...input,available:true,title:'Live list',route:'/api/lark/0baa5e9a-d6d9-5cc3-a4ee-3d770f648d0a?list_id='+resource_id}})
 await db.admin`UPDATE feishu_admin.task_grant SET revoked_at=now() WHERE id=${grant!.id}`
 expect(await f.request(viewer,'cardResolve',input)).toEqual(hidden)
 await db.admin`UPDATE feishu_admin.task_list SET deleted_at=now() WHERE id=${list!.id}`
 expect(await f.request(owner,'cardResolve',input)).toEqual(hidden)
 assertLarkApiData('cardResolve','Deleted list has no visible title even to former owner',await db.admin`SELECT name FROM feishu_admin.task_list WHERE id=${list!.id} AND deleted_at IS NULL`,[])
},30000)


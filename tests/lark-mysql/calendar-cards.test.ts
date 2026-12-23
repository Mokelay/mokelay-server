import { randomUUID } from 'node:crypto'
import { assertDeliveryRetry } from '../helpers/lark-delivery-retry'
import { expect,it } from 'vitest'
import { calendarFixture,type CalendarActor } from '../helpers/calendar-fixture'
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
const entries=current.http.filter(e=>['serviceMessageIngest','groupCreate'].includes(e.origin.operationId!))
const f=calendarFixture(['cardDispatch','deliveryRetry','cardResolve'],{entries,jobs:['jobs/calendar.card_delivery.json']})
let tls:Awaited<ReturnType<typeof startServiceListener>>,worker:DslWorker,workerDb:MysqlWorkerDatabase
const events:any[]=[]
beforeAll(async()=>{
 const {app,database}=f,certs=database.service.certs
 const path=entries.find(x=>x.origin.operationId==='serviceMessageIngest')!.path
 tls=await startServiceListener({...certs.server,ca:certs.ca,host:'127.0.0.1',port:0},[path],app.handler)
 vi.stubEnv('LARK_CALENDAR_CARD_BASE_URL','https://127.0.0.1:'+(tls.address() as {port:number}).port)
 vi.stubEnv('LARK_CALENDAR_CARD_SERVER_CA',certs.ca)
 vi.stubEnv('LARK_CALENDAR_CARD_CLIENTS_JSON',JSON.stringify([{serviceId:'messenger-test',...certs.messenger}]))
 workerDb=await MysqlWorkerDatabase.open(database.workerUrl)
 worker=new DslWorker(workerDb,'calendar-card',()=>app.snapshot(),app.runtime,e=>{events.push(e);recordLarkEvidence('worker',e)})
})
afterAll(async()=>{await worker?.stop();await workerDb?.end();if(tls)await closeServiceListener(tls)})
async function runCard(state='completed'){
 for(let i=0;i<80;i++){
   expect(await worker.runOnce(),JSON.stringify(events.slice(-3))).toBe(true)
   const last=events.at(-1)
   if(last?.kind==='calendar.card_delivery'){
     expect(last.event,JSON.stringify(last)).toBe(state)
     return last
   }
 }
 throw new Error('No runnable card delivery')
}
async function fixture(){
 const db=f.database,actor=await f.actor(),event_id=randomUUID(),calendar_id=randomUUID(),occurrence_id=randomUUID()
 const [cal]=await db.admin`INSERT INTO feishu_admin.cal_calendar(public_id,tenant_id,owner_tenant_id,owner_member_id,kind,name,color,timezone)
    VALUES(${calendar_id},${actor.t},${actor.t},${actor.m},'shared','Team calendar','#0055cc','America/New_York') RETURNING id`
 const [event]=await db.admin`INSERT INTO feishu_admin.cal_event(public_id,tenant_id,organizer_tenant_id,organizer_member_id,calendar_id,title,description_ast,time_kind,timezone,start_at,end_at)
    VALUES(${event_id},${actor.t},${actor.t},${actor.m},${cal!.id},'Private meeting','[]','timed','America/New_York',now()+interval '1 day',now()+interval '2 days') RETURNING id`
 const [occ]=await db.admin`INSERT INTO feishu_admin.cal_occurrence(public_id,tenant_id,event_id,original_key,time_kind,timezone,start_at,end_at,snapshot_title,materialized_at)
    VALUES(${occurrence_id},${actor.t},${event!.id},'2030-03-10T12:00','timed','America/New_York',now()+interval '1 day',now()+interval '2 days','Private meeting',now()) RETURNING id`
 return {actor,db,calendar_id,event_id,occurrence_id,calendarPk:String(cal!.id),eventPk:String(event!.id),occPk:String(occ!.id)}
}
async function publicIdentity(actor:CalendarActor) {
 const [row]=await f.database.admin`SELECT t.public_id AS tenant_id,m.public_id AS member_id FROM feishu_admin.member m JOIN feishu_admin.tenant t ON t.id=m.tenant_id WHERE m.id=${actor.m} AND t.id=${actor.t}`
 return row!
}
async function messenger(actor:CalendarActor,operation:string,body:Record<string,unknown>){
 const entry=entries.find(x=>x.module==='messenger'&&x.origin.operationId===operation)!
 const response=await auditedFetch(f.base+entry.path,{method:'POST',headers:{...actor.cookie,'content-type':'application/json','idempotency-key':randomUUID()},body:JSON.stringify(body)})
 const result=await response.json()
 expect(result,result.error?.code).toMatchObject({ok:true})
 return result.data
}
async function conversation(actor:CalendarActor){
 const bot=await f.actor(actor.t)
 vi.stubEnv('LARK_MESSENGER_SERVICE_MEMBERS_JSON',JSON.stringify([{serviceId:'messenger-test',provider:'mokelay.calendar',tenantId:actor.t,memberId:bot.m}]))
 const group=await messenger(actor,'groupCreate',{name:'Calendar protocol',member_ids:[await publicIdentity(bot)]})
 return {bot,conversation_id:group.id as string}
}
it('AC-CAL-MESSAGE-SHARE · occurrence card via registered assistant, caller-specific resolution and revocation',async()=>{
 const {db,actor,event_id,eventPk}=await fixture(),{conversation_id,bot}=await conversation(actor)
 const target={kind:'event',resource_id:event_id,original_key:'2030-03-10T12:00'}
 const resolved=await f.request(actor,'cardResolve',target)
 expect(resolved,JSON.stringify(resolved.error)).toEqual({ok:true,data:{available:true,kind:'event',resource_id:event_id,title:'Private meeting',state:'active',route:'/calendar/event/'+event_id}})
 const hidden={ok:true,data:{available:false,kind:'event',resource_id:event_id}}
 expect(await f.request(bot,'cardResolve',target)).toEqual(hidden)
 const options={key:randomUUID()},cmd={...target,conversation_id}
 const result=await f.request(actor,'cardDispatch',cmd,options)
 expect(result,JSON.stringify(result.error)).toMatchObject({ok:true,data:{resource_id:event_id,state:'pending',version:1,failure_code:''}})
 expect(await f.request(actor,'cardDispatch',cmd,options)).toEqual(result)
 const delivery_id=result.data.id
 expect(await f.request(actor,'deliveryRetry',{delivery_id})).toEqual(result)
 expect(await f.request(bot,'deliveryRetry',{delivery_id})).toMatchObject({ok:false})
 await runCard()
 const receipt=await f.request(actor,'deliveryRetry',{delivery_id})
 expect(receipt,JSON.stringify(receipt.error)).toMatchObject({ok:true,data:{id:delivery_id,state:'sent',version:2}})
 const evidence=await db.admin`SELECT d.state,d.attempts,m.public_id,m.plain_text,m.body_json,i.provider,p.member_id,j.state AS queue
    FROM feishu_admin.cal_card_delivery d JOIN feishu_admin.msg_message m ON m.id=d.message_id
    JOIN feishu_admin.msg_participant p ON p.id=m.sender_participant_id JOIN feishu_admin.msg_inbox i ON i.event_key=d.event_key AND i.result_message_id=m.id
    JOIN feishu_admin.platform_job j ON j.source_event_id=d.event_key WHERE d.public_id=${delivery_id}`
 const provider='mokelay.calendar'
 assertLarkApiData('cardDispatch','Persisted only a typed Calendar reference without meeting details, committed mTLS proof and Worker receipt',evidence,
   [{state:'sent',attempts:1,public_id:receipt.data.message_id,plain_text:'查看日程',provider,member_id:bot.m,queue:'succeeded',
    body_json:{schema_version:1,blocks:[{node_id:'resource',type:'resource_card',provider,resource:{kind:'event',resource_id:event_id,occurrence_key:target.original_key,version:1}}]}}])
 expect(await f.request(bot,'cardResolve',target)).toEqual(hidden)
 await db.admin`INSERT INTO feishu_admin.cal_attendee(public_id,tenant_id,event_id,attendee_tenant_id,attendee_member_id,response)
      VALUES(${randomUUID()},${actor.t},${eventPk},${bot.t},${bot.m},'accepted')`
 expect(await f.request(bot,'cardResolve',target)).toEqual(resolved)
 await db.admin`UPDATE feishu_admin.cal_attendee SET response='left',left_at=now() WHERE event_id=${eventPk} AND attendee_member_id=${bot.m}`
 expect(await f.request(bot,'cardResolve',target)).toEqual(hidden)
 await db.admin`UPDATE feishu_admin.cal_event SET state='cancelled',cancelled_at=now() WHERE id=${eventPk}`
 const cancelled=await f.request(actor,'cardResolve',target)
 expect(cancelled).toMatchObject({ok:true,data:{available:true,state:'cancelled'}})
 assertLarkApiData('cardResolve','Only an authorized user observes the current cancelled event state',
   await db.admin`SELECT public_id,state FROM feishu_admin.cal_event WHERE id=${eventPk}`,[{public_id:event_id,state:cancelled.data.state}])
},40000)
it('AC-CAL-MESSAGE-RETRY · five rejected assistant deliveries, one explicit retry and one calendar reference',async()=>{
 const {actor,calendar_id,db}=await fixture(),{conversation_id,bot}=await conversation(actor)
 const kind='calendar',target={kind,resource_id:calendar_id}
 expect(await f.request(actor,'cardResolve',target)).toMatchObject({ok:true,data:{...target,available:true,title:'Team calendar'}})
 expect(await f.request(bot,'cardResolve',target)).toEqual({ok:true,data:{...target,available:false}})
 const queued=await f.request(actor,'cardDispatch',{...target,conversation_id})
 expect(queued,JSON.stringify(queued.error)).toMatchObject({ok:true,data:{state:'pending'}})
 const delivery_id=queued.data.id
 const [delivery]=await db.admin`SELECT event_key FROM feishu_admin.cal_card_delivery WHERE public_id=${delivery_id}`
 const event_id=delivery!.event_key
 await db.admin`UPDATE feishu_admin.msg_conversation SET settings='{"speak":"managers"}' WHERE public_id=${conversation_id}`
 for(let attempt=1;attempt<=5;attempt++){
   await runCard(attempt===5?'dead':'retry_scheduled')
   const [current]=await db.admin`SELECT attempts,state,message_id FROM feishu_admin.cal_card_delivery WHERE public_id=${delivery_id}`
   expect(current).toEqual({attempts:attempt,state:attempt===5?'failed':'pending',message_id:null})
   if(attempt<5)await db.admin`UPDATE feishu_admin.platform_job SET available_at=now() WHERE kind='calendar.card_delivery' AND source_event_id=${event_id}`
 }
 await db.admin`UPDATE feishu_admin.msg_conversation SET settings='{"speak":"all"}' WHERE public_id=${conversation_id}`
 const opts={key:randomUUID()}
 const retry=await f.request(actor,'deliveryRetry',{delivery_id},opts)
 expect(retry,JSON.stringify(retry.error)).toMatchObject({ok:true,data:{state:'pending',id:delivery_id,version:7,failure_code:''}})
 expect(await f.request(actor,'deliveryRetry',{delivery_id},opts)).toEqual(retry)
 await runCard()
 await assertDeliveryRetry(db,'calendar.card_delivery',String(event_id),events.at(-1))
 const sent=await f.request(actor,'deliveryRetry',{delivery_id},opts)
 expect(sent).toMatchObject({ok:true,data:{id:delivery_id,version:8,state:'sent',resource_id:calendar_id}})
 assertLarkApiData('deliveryRetry','One Calendar reference accepted with a stable provider event after the first worker generation failed',
    await db.admin`SELECT m.public_id,m.plain_text,i.event_key,j.state,j.attempts FROM feishu_admin.cal_card_delivery d
       JOIN feishu_admin.msg_message m ON m.id=d.message_id JOIN feishu_admin.msg_inbox i ON i.result_message_id=m.id
       JOIN feishu_admin.platform_job j ON j.source_event_id=d.event_key WHERE d.public_id=${delivery_id} ORDER BY j.id`,
    [{state:'dead',attempts:5},{state:'succeeded',attempts:1}].map(r=>({...r,event_key:event_id,public_id:sent.data.message_id,plain_text:'查看日历'})))
},50000)
it('AC-CAL-MESSAGE-REVOKE · share revoked after dispatch, before the Worker claims',async()=>{
 const {actor,calendar_id,calendarPk,db}=await fixture(),manager=await f.actor(actor.t)
 const {conversation_id}=await conversation(manager)
 await db.admin`INSERT INTO feishu_admin.cal_grant(public_id,tenant_id,calendar_id,subject_tenant_id,subject_member_id,role,grantor_tenant_id,grantor_member_id)
     VALUES(${randomUUID()},${actor.t},${calendarPk},${manager.t},${manager.m},'manager',${actor.t},${actor.m})`
 const body={kind:'calendar',resource_id:calendar_id,conversation_id}
 const opts={key:randomUUID()},queued=await f.request(manager,'cardDispatch',body,opts)
 expect(queued,JSON.stringify(queued.error)).toMatchObject({ok:true,data:{state:'pending'}})
 await db.admin`UPDATE feishu_admin.cal_grant SET revoked_at=now() WHERE calendar_id=${calendarPk}`
 await runCard()
 expect(await f.request(manager,'cardDispatch',body,opts)).toMatchObject({ok:false})
 assertLarkApiData('cardDispatch','An obsolete manager grant cannot send a card after revocation',await db.admin`SELECT d.state,d.message_id,i.id
     FROM feishu_admin.cal_card_delivery d LEFT JOIN feishu_admin.msg_inbox i ON i.event_key=d.event_key WHERE d.public_id=${queued.data.id}`,
     [{state:'cancelled',message_id:null,id:null}])
},30000)

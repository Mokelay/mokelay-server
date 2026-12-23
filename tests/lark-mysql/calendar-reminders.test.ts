import { randomUUID } from 'node:crypto'
import { expect,it,vi,beforeAll,afterAll } from 'vitest'
import { calendarFixture,calendarErrorMap,type CalendarActor } from '../helpers/calendar-fixture'
import { assertLarkApiData } from '../helpers/lark-evidence'
import { startServiceListener,closeServiceListener } from '../../server/utils/service-listener'
import type { ApplicationRelease } from 'mokelay-server-core/utils/application-release'
const entries=[
 ['88fe3014-129a-5517-8b28-93a3d7208055','serviceEventIngest','events','calendar.events.ingest'],
 ['5480c687-332a-53bc-89f8-3ffc9ec903a3','reminderDispatch','reminders/dispatch','calendar.reminder.dispatch']
].map(([uuid,operationId,path,servicePolicy])=>({uuid,module:'calendar',method:'POST',path:'/api/lark/'+uuid,
  auth:'service',transport:'json',servicePolicy,errorMap:calendarErrorMap,
  origin:{operationId,path:'/api/calendar/v1/internal/'+path,method:'POST'}})) as ApplicationRelease['http']
const f=calendarFixture(['reminderSave','reminderDispatch','notificationSeen','notificationList','serviceEventIngest'],{entries,jobs:['jobs/calendar.reminder.json']})
let tls:Awaited<ReturnType<typeof startServiceListener>>,base:string
beforeAll(async()=>{
 const {certs}=f.database.service
 tls=await startServiceListener({...certs.server,ca:certs.ca,host:'127.0.0.1',port:0},entries.map(e=>e.path),f.app.handler)
 base='https://127.0.0.1:'+(tls.address() as {port:number}).port
})
afterAll(async()=>{if(tls)await closeServiceListener(tls)})
function register(actor:CalendarActor,provider='auth'){
 const peers=JSON.parse(f.database.service.env.LARK_CALENDAR_EVENT_SERVICES_JSON)
 for(const entry of peers){
    if(entry.serviceId==='calendar-events-test'){entry.provider=provider;entry.tenantId=actor.t}
    if(entry.serviceId==='calendar-reminder-test')entry.tenantId=actor.t
 }
 vi.stubEnv('LARK_CALENDAR_EVENT_SERVICES_JSON',JSON.stringify(peers))
}
async function service(index:number,body:object,wrong=false){
 const svc=f.database.service,peer=wrong?svc.certs.tasks:index===0?svc.certs.calendarEvents:svc.certs.calendarReminder
 return (await svc.send(base,entries[index]!.path,body,{peer,signed:false})).body
}
async function planned(){
 const data=await fixture(),{actor,occurrence_id,occPk,db}=data
 register(actor)
 const v=await f.request(actor,'reminderSave',{occurrence_id,reminders:[{kind:'before',minutes:10}]})
 expect(v,JSON.stringify(v.error)).toMatchObject({ok:true})
 const [row]=await db.admin`SELECT public_id FROM feishu_admin.cal_reminder WHERE occurrence_id=${occPk}`
 const reminder_id=String(row!.public_id)
 const forceDue=async()=>{await db.admin`UPDATE feishu_admin.cal_reminder SET fire_at=now() WHERE public_id=${reminder_id}`}
 return {...data,reminder_id,forceDue,request:{reminder_id,event_key:randomUUID()}}
}
async function fixture(allDay=false){
 const db=f.database,actor=await f.actor(),event_id=randomUUID(),calendar_id=randomUUID(),occurrence_id=randomUUID()
 const [cal]=await db.admin`INSERT INTO feishu_admin.cal_calendar(public_id,tenant_id,owner_tenant_id,owner_member_id,kind,name,color,timezone)
    VALUES(${calendar_id},${actor.t},${actor.t},${actor.m},'shared','Team calendar','#0055cc','America/New_York') RETURNING id`
 const [event]=await db.admin`INSERT INTO feishu_admin.cal_event(public_id,tenant_id,organizer_tenant_id,organizer_member_id,calendar_id,title,description_ast,time_kind,timezone,start_at,end_at)
    VALUES(${event_id},${actor.t},${actor.t},${actor.m},${cal!.id},'Private meeting','[]','timed','America/New_York',now()+interval '1 day',now()+interval '2 days') RETURNING id`
 const [occ]=await db.admin`INSERT INTO feishu_admin.cal_occurrence(public_id,tenant_id,event_id,original_key,time_kind,timezone,start_at,end_at,snapshot_title,materialized_at)
    VALUES(${occurrence_id},${actor.t},${event!.id},'2030-03-10T12:00','timed','America/New_York',now()+interval '1 day',now()+interval '2 days','Private meeting',now()) RETURNING id`
 if(allDay){
   await db.admin`UPDATE feishu_admin.cal_event SET time_kind='all_day',start_at=NULL,end_at=NULL,start_date='2030-03-10',end_date='2030-03-11' WHERE id=${event!.id}`
   await db.admin`UPDATE feishu_admin.cal_occurrence SET time_kind='all_day',start_at=NULL,end_at=NULL,start_date='2030-03-10',end_date='2030-03-11' WHERE id=${occ!.id}`
 }
 return {actor,db,calendar_id,event_id,occurrence_id,calendarPk:String(cal!.id),eventPk:String(event!.id),occPk:String(occ!.id)}
}
it('AC-CAL-REMINDER-PLAN · schedules by recipient, atomic replacement, digest replay and New York civil time across DST',async()=>{
 const {actor,db,occurrence_id,occPk}=await fixture()
 const opts={key:randomUUID()},payload={occurrence_id,reminders:[{kind:'before',minutes:15},{kind:'before',minutes:0}]}
 const first=await f.request(actor,'reminderSave',payload,opts)
 expect(first,JSON.stringify(first.error)).toEqual({ok:true,data:{id:occurrence_id,version:1,replayed:false}})
 expect(await f.request(actor,'reminderSave',payload,opts)).toMatchObject({ok:true,data:{replayed:true}})
 expect(await f.request(actor,'reminderSave',{...payload,reminders:[]},opts)).toMatchObject({ok:false,error:{code:'IDEMPOTENCY_CONFLICT'}})
 const wrong=await f.request(actor,'reminderSave',{occurrence_id,reminders:[{kind:'all_day',hour:'8',day_offset:'0'}]})
 expect(wrong).toMatchObject({ok:false,error:{code:'VALIDATION'}})
 const facts=()=>db.admin`SELECT r.reminder_key,r.state,r.schedule_version,r.recipient_member_id,TIMESTAMPDIFF(MINUTE,r.fire_at,o.start_at) AS mins
     FROM feishu_admin.cal_reminder r JOIN feishu_admin.cal_occurrence o ON r.occurrence_id=o.id WHERE o.id=${occPk} ORDER BY r.id`
 const plans=[15,0].map(v=>({reminder_key:'before:'+v,state:'pending',schedule_version:'1',recipient_member_id:actor.m,mins:String(v)}))
 assertLarkApiData('reminderSave','Time offsets and schedule version under replay and rejected replacement',await facts(),plans)
 expect(await f.request(actor,'reminderSave',{occurrence_id,reminders:[{kind:'before',minutes:0}]})).toMatchObject({ok:true})
 expect(await facts()).toEqual([{...plans[0],state:'cancelled'},plans[1]])
 const civil=await fixture(true)
 const scheduled=await f.request(civil.actor,'reminderSave',{occurrence_id:civil.occurrence_id,reminders:[{kind:'all_day',hour:'9',day_offset:'-1'},{kind:'all_day',hour:'9',day_offset:'0'}]})
 expect(scheduled,JSON.stringify(scheduled.error)).toMatchObject({ok:true})
 const days=await db.admin`SELECT fire_at FROM feishu_admin.cal_reminder WHERE occurrence_id=${civil.occPk} ORDER BY fire_at`
 assertLarkApiData('reminderSave','09:00 in New York before and after the DST transition',days.map(d=>new Date(String(d.fire_at)).toISOString()),
   ['2030-03-09T14:00:00.000Z','2030-03-10T13:00:00.000Z'])
},30000)
it('AC-CAL-REMINDER-RETRY · mTLS dispatch, proof rejection, receipt replay, and private seen marker',async()=>{
 const {actor,db,event_id,request,reminder_id,forceDue}=await planned()
 expect(await service(1,request,true)).toMatchObject({ok:false})
 expect(await f.request(actor,'reminderDispatch',request)).toMatchObject({ok:false})
 expect(await service(1,request)).toMatchObject({ok:false,error:{code:'VALIDATION'}})
 await forceDue()
 const delivered=await service(1,request)
 expect(delivered,JSON.stringify(delivered.error)).toEqual({ok:true,data:{id:reminder_id,version:2,replayed:false}})
 expect(await service(1,request)).toMatchObject({ok:true,data:{id:reminder_id,version:2,replayed:true}})
 const rows=await db.admin`SELECT n.public_id,n.event_key,n.recipient_member_id,n.kind,n.state,r.state AS reminder_state,i.provider,o.event_type
    FROM feishu_admin.cal_reminder r JOIN feishu_admin.cal_notification n ON n.occurrence_id=r.occurrence_id
    JOIN feishu_admin.cal_inbox i ON i.event_key=n.event_key JOIN feishu_admin.outbox_event o ON o.aggregate_key=n.public_id WHERE r.public_id=${reminder_id}`
 const notification_id=String(rows[0]!.public_id)
 assertLarkApiData('reminderDispatch','One mTLS receipt, sent state, notification and minimal outbox event',rows,
    [{public_id:notification_id,event_key:request.event_key,recipient_member_id:actor.m,kind:'reminder',state:'sent',reminder_state:'sent',provider:'mokelay.calendar.reminder',event_type:'calendar.invalidate'}])
 const page=await f.request(actor,'notificationList')
 expect(page,JSON.stringify(page.error)).toMatchObject({ok:true,data:{total_visible:1,items:[{id:notification_id,kind:'reminder',seen:false,resource_id:event_id,summary:'Private meeting'}]}})
 const outsider=await f.actor(actor.t)
 expect(await f.request(outsider,'notificationList')).toMatchObject({ok:true,data:{items:[]}})
 assertLarkApiData('notificationList','Only the authoritative current recipient sees the reminder',
   await db.admin`SELECT public_id FROM feishu_admin.cal_notification WHERE recipient_member_id=${actor.m} AND seen_at IS NULL`,[{public_id:notification_id}])
 const seen={notification_id},opts={key:randomUUID()}
 expect(await f.request(outsider,'notificationSeen',seen)).toMatchObject({ok:false})
 const marked=await f.request(actor,'notificationSeen',seen,opts)
 expect(marked,JSON.stringify(marked.error)).toEqual({ok:true,data:{id:notification_id,version:2,replayed:false}})
 expect(await f.request(actor,'notificationSeen',seen,opts)).toEqual({ok:true,data:{id:notification_id,version:2,replayed:true}})
 expect(await f.request(actor,'notificationSeen',seen)).toEqual({ok:true,data:{id:notification_id,version:2,replayed:true}})
 assertLarkApiData('notificationSeen','Seen timestamp changes once, no Messenger participant state',
   await db.admin`SELECT row_version FROM feishu_admin.cal_notification WHERE public_id=${notification_id} AND seen_at IS NOT NULL`,[{row_version:'2'}])
 expect(await db.admin`SELECT id FROM feishu_admin.msg_participant WHERE member_id=${actor.m}`).toEqual([])
 await db.admin`UPDATE feishu_admin.cal_event SET schedule_version=2 WHERE public_id=${event_id}`
 expect(await f.request(actor,'notificationList')).toMatchObject({ok:true,data:{items:[],total_visible:0}})
 expect(await f.request(actor,'notificationSeen',seen,opts)).toMatchObject({ok:false,error:{code:'EVENT_UNAVAILABLE'}})
},35000)
it('AC-CAL-REMINDER-VERSION · old schedule, disabled preference and missed window never emit a notification',async()=>{
 for(const invalid of ['version','late','preference'] as const) {
   const {db,actor,request,forceDue,reminder_id,occPk}=await planned()
   await forceDue()
   if(invalid==='version')await db.admin`UPDATE feishu_admin.cal_occurrence SET schedule_version=2 WHERE id=${occPk}`
   if(invalid==='late')await db.admin`UPDATE feishu_admin.cal_reminder SET fire_at=now()-interval '11 minutes' WHERE public_id=${reminder_id}`
   if(invalid==='preference')await db.admin`INSERT INTO feishu_admin.cal_preference(public_id,tenant_id,viewer_tenant_id,viewer_member_id,timezone,reminders_enabled,secondary_zones,working_hours,reminders)
       VALUES(${randomUUID()},${actor.t},${actor.t},${actor.m},'Asia/Shanghai',false,'[]','{}','[]')`
   const result=await service(1,request)
   expect(result,JSON.stringify(result.error)).toMatchObject({ok:true,data:{version:2}})
   assertLarkApiData('reminderDispatch','No sent notification after '+invalid,await db.admin`SELECT r.state,n.id FROM feishu_admin.cal_reminder r LEFT JOIN feishu_admin.cal_notification n ON n.occurrence_id=r.occurrence_id WHERE r.public_id=${reminder_id}`,
     [{state:invalid==='late'?'expired':'cancelled',id:null}])
 }
},35000)

it('AC-CAL-SERVICE-INGEST · exact provider binding, dedupe, changed payload and late identity deactivation',async()=>{
 const {db,actor,reminder_id,eventPk}=await planned()
 const [identity]=await db.admin`SELECT t.public_id AS tenant_id,m.public_id AS member_id FROM feishu_admin.member m JOIN feishu_admin.tenant t ON t.id=m.tenant_id WHERE t.id=${actor.t} AND m.id=${actor.m}`
 await db.admin`INSERT INTO feishu_admin.cal_notification(public_id,tenant_id,recipient_tenant_id,recipient_member_id,kind,event_key,event_id,state)
     VALUES(${randomUUID()},${actor.t},${actor.t},${actor.m},'change',${randomUUID()},${eventPk},'pending')`
 const input={kind:'identity.changed',event_key:randomUUID(),identity,provider:'mokelay.auth',source_version:8}
 expect(await service(0,input,true)).toMatchObject({ok:false})
 expect(await f.request(actor,'serviceEventIngest',input)).toMatchObject({ok:false})
 expect(await service(0,{...input,provider:'mokelay.messenger'})).toMatchObject({ok:false,error:{code:'SERVICE_FORBIDDEN'}})
 const first=await service(0,input)
 expect(first,JSON.stringify(first.error)).toMatchObject({ok:true,data:{version:1,replayed:false}})
 expect(await service(0,input)).toMatchObject({ok:true,data:{id:first.data.id,replayed:true}})
 expect(await service(0,{...input,source_version:2})).toMatchObject({ok:false,error:{code:'IDEMPOTENCY_CONFLICT'}})
 const states=()=>db.admin`SELECT r.state AS reminder,n.state AS notice FROM feishu_admin.cal_reminder r JOIN feishu_admin.cal_notification n ON n.recipient_member_id=r.recipient_member_id WHERE r.public_id=${reminder_id}`
 expect(await states()).toEqual([{reminder:'pending',notice:'pending'}])
 await db.admin`UPDATE feishu_admin.member SET account_status='disabled' WHERE id=${actor.m}`
 const late={...input,event_key:randomUUID(),source_version:1}
 expect(await service(0,late)).toMatchObject({ok:true,data:{replayed:false}})
 assertLarkApiData('serviceEventIngest','Authoritative state wins over source ordering',await states(),[{reminder:'cancelled',notice:'cancelled'}])
 assertLarkApiData('serviceEventIngest','Only two unique source events reach the durable projection; payloads exclude calendar and meeting titles',
   await db.admin`SELECT i.public_id,i.event_key,o.payload FROM feishu_admin.cal_inbox i JOIN feishu_admin.outbox_event o ON o.aggregate_key=i.public_id WHERE i.tenant_id=${actor.t} ORDER BY i.id`.then(rows=>rows.map(r=>({event_key:r.event_key,payload:{...(r.payload as object),id:(r.payload as any).id===r.public_id}}))),
   [input,late].map(v=>({event_key:v.event_key,payload:{id:true,reason:v.kind,version:v.source_version}})))
},30000)
it('AC-CAL-REMINDER-DECLINED · occurrence reply overrides series rule, revocation suppresses pending recipients',async()=>{
 const {actor,db,occPk,eventPk}=await fixture()
 register(actor)
 for(const kind of ['current','rule','reply','left','external'] as const){
    const guest=kind==='external'?await f.actor():await f.actor(actor.t)
    await db.admin`INSERT INTO feishu_admin.cal_attendee(public_id,tenant_id,event_id,attendee_tenant_id,attendee_member_id,response,left_at)
       VALUES(${randomUUID()},${actor.t},${eventPk},${guest.t},${guest.m},${kind==='left'?'left':'accepted'},${kind==='left'?new Date():null})`
    await db.admin`INSERT INTO feishu_admin.cal_response_rule(public_id,tenant_id,event_id,attendee_tenant_id,attendee_member_id,start_key,response,schedule_version)
       VALUES(${randomUUID()},${actor.t},${eventPk},${guest.t},${guest.m},'2030-03-01T12:00','declined',1)`
    if(kind==='current'||kind==='reply'||kind==='external')await db.admin`INSERT INTO feishu_admin.cal_rsvp(public_id,tenant_id,occurrence_id,attendee_tenant_id,attendee_member_id,response,responding_schedule_version,responded_at)
       VALUES(${randomUUID()},${actor.t},${occPk},${guest.t},${guest.m},${kind==='reply'?'declined':'accepted'},1,now())`
    if(kind==='external')await db.admin`INSERT INTO feishu_admin.ct_directory_policy(public_id,tenant_id,external_allowed) VALUES(${randomUUID()},${guest.t},false)`
    const reminder_id=randomUUID(),event_key=randomUUID()
    await db.admin`INSERT INTO feishu_admin.cal_reminder(public_id,tenant_id,occurrence_id,recipient_tenant_id,recipient_member_id,reminder_key,fire_at,schedule_version)
       VALUES(${reminder_id},${actor.t},${occPk},${guest.t},${guest.m},'before:5',now(),1)`
    const result=await service(1,{reminder_id,event_key})
    expect(result,kind+' '+JSON.stringify(result.error)).toMatchObject({ok:true,data:{id:reminder_id,version:2}})
    assertLarkApiData('reminderDispatch','Current membership, cross-tenant policy and RSVP precedence for '+kind,
        await db.admin`SELECT r.state,n.event_key FROM feishu_admin.cal_reminder r LEFT JOIN feishu_admin.cal_notification n ON n.recipient_member_id=r.recipient_member_id AND n.occurrence_id=r.occurrence_id WHERE r.public_id=${reminder_id}`,
        [{state:kind==='current'?'sent':'cancelled',event_key:kind==='current'?event_key:null}])
 }
},30000)
import { DslWorker } from '../../server/utils/lark/worker'
import { MysqlWorkerDatabase } from '../../server/utils/lark/mysql-worker-database'
import { recordLarkEvidence } from '../helpers/lark-evidence'
it('AC-CAL-REMINDER-WORKER · queued schedule uses the same scheduler mTLS command, inbox and confirmed receipt',async()=>{
 const {db,actor,reminder_id,forceDue}=await planned()
 await forceDue()
 const origin='calendar.reminder:'+reminder_id+':1'
 const [job]=await db.admin`SELECT id,payload FROM feishu_admin.platform_job WHERE source_event_id=${origin} AND kind='calendar.reminder'`
 expect(job?.payload).toEqual({reminder_id,generation:'1',event_key:origin})
 await db.admin`UPDATE feishu_admin.platform_job SET available_at=now() WHERE id=${job!.id}`
 vi.stubEnv('LARK_CALENDAR_SERVICE_BASE_URL',base)
 vi.stubEnv('LARK_CALENDAR_SERVICE_SERVER_CA',db.service.certs.ca)
 vi.stubEnv('LARK_CALENDAR_SERVICE_CLIENTS_JSON',JSON.stringify([{serviceId:'calendar-reminder-test',...db.service.certs.calendarReminder}]))
 const workerDb=await MysqlWorkerDatabase.open(db.workerUrl)
 const events:any[]=[]
 const worker=new DslWorker(workerDb,'calendar-reminder',()=>f.app.snapshot(),f.app.runtime,e=>{events.push(e);recordLarkEvidence('worker',e)})
 try{
   for(let i=0;i<30;i++){
     if(!await worker.runOnce())break
     if(events.at(-1)?.kind==='calendar.reminder')break
   }
   expect(events.at(-1),JSON.stringify(events.at(-1))).toMatchObject({kind:'calendar.reminder',event:'completed'})
   expect(await service(1,{reminder_id,event_key:origin})).toMatchObject({ok:true,data:{replayed:true}})
   assertLarkApiData('reminderDispatch','The queue and direct scheduler share a single inbox record, notification and receipt',
      await db.admin`SELECT i.provider,n.recipient_member_id,n.state,j.state AS queue,r.resource_version
       FROM feishu_admin.cal_inbox i JOIN feishu_admin.cal_notification n ON n.event_key=i.event_key
       JOIN feishu_admin.platform_job j ON j.source_event_id=i.event_key JOIN feishu_admin.platform_consumer_receipt r
       ON r.consumer=j.kind AND r.source_event_id LIKE CONCAT(j.public_id,':%') WHERE i.event_key=${origin}`,
      [{provider:'mokelay.calendar.reminder',recipient_member_id:actor.m,state:'sent',queue:'succeeded',resource_version:'1'}])
 }finally{await worker.stop();await workerDb.end()}
},40000)

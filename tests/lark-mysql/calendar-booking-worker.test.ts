
import {randomUUID} from 'node:crypto'
import {expect,it,vi,beforeAll,afterAll} from 'vitest'
import {calendarFixture,calendarErrorMap} from '../helpers/calendar-fixture'
import {assertLarkApiData,recordLarkEvidence} from '../helpers/lark-evidence'
import {startServiceListener,closeServiceListener} from '../../server/utils/service-listener'
import {DslWorker} from '../../server/utils/lark/worker'
import {MysqlWorkerDatabase} from '../../server/utils/lark/mysql-worker-database'
import type {ApplicationRelease} from 'mokelay-server-core/utils/application-release'

const uuid='4bc0e94a-f209-5c67-aa37-f44fa6ba4782'
const entries:ApplicationRelease['http']=[{uuid,module:'calendar',method:'POST',path:'/api/lark/'+uuid,
  auth:'service',transport:'json',servicePolicy:'calendar.booking.roll_forward',errorMap:calendarErrorMap,
  origin:{operationId:'bookingRollForward',method:'POST',path:'/api/calendar/v1/internal/booking-roll-forward'}}]
const f=calendarFixture(['eventCreate','bookingRollForward','bookingWindowGet'],{entries,jobs:['jobs/calendar.booking.json']})
let tls:Awaited<ReturnType<typeof startServiceListener>>,base:string
beforeAll(async()=>{
 const {certs}=f.database.service
 tls=await startServiceListener({...certs.server,ca:certs.ca,host:'127.0.0.1',port:0},entries.map(e=>e.path),f.app.handler)
 base='https://127.0.0.1:'+(tls.address() as {port:number}).port
})
afterAll(async()=>{if(tls)await closeServiceListener(tls)})
async function scheduler(body:object,wrong=false) {
 const svc=f.database.service
 return (await svc.send(base,entries[0]!.path,body,{peer:wrong?svc.certs.calendarReminder:svc.certs.calendarBookingRoll,signed:false})).body
}
const day=(n=0)=>new Date(Date.now()+n*86400000).toISOString().slice(0,10)
const success=(v:any)=>{expect(v,JSON.stringify(v)).toMatchObject({ok:true});return v.data}
async function setup(){
 const actor=await f.actor(),db=f.database,calendar_id=randomUUID(),room_id=randomUUID()
 const peers=JSON.parse(db.service.env.LARK_CALENDAR_EVENT_SERVICES_JSON)
 for(const peer of peers)if(peer.serviceId==='calendar-booking-test')peer.tenantId=actor.t
 vi.stubEnv('LARK_CALENDAR_EVENT_SERVICES_JSON',JSON.stringify(peers))
 const hours=JSON.stringify(Array.from({length:7},(_,n)=>({weekday:n+1,start:'00:00',end:'23:59'})))
 await db.admin`INSERT INTO feishu_admin.cal_calendar(tenant_id,public_id,owner_tenant_id,owner_member_id,kind,name,timezone)
    VALUES(${actor.t},${calendar_id},${actor.t},${actor.m},'primary','Organizer','UTC')`
 await db.admin`INSERT INTO feishu_admin.cal_room(tenant_id,public_id,code,name,building,floor,capacity,equipment,timezone,opening_hours,allowed_members)
    VALUES(${actor.t},${room_id},${room_id},'room','A','1',6,'[]','UTC',${hours},'[]')`
 const time={kind:'timed',timezone:'UTC',start_at:day(1)+'T10:00:00Z',end_at:day(1)+'T11:00:00Z'}
 const result=success(await f.request(actor,'eventCreate',{title:'Rolling',calendar_id,room_id,time,recurrence:{frequency:'daily',interval:1,count:3}}))
 const [job]=await db.admin`SELECT id,public_id,source_event_id,available_at,payload FROM feishu_admin.platform_job
     WHERE kind='calendar.booking' AND tenant_id=${actor.t}`
 expect(job!.payload).toEqual({room_id,generation:'1',event_key:'calendar.booking:'+room_id+':'+day(1)})
 const event_id=result.event.id
 const [last]=await db.admin`SELECT o.id FROM feishu_admin.cal_occurrence o JOIN feishu_admin.cal_event e ON o.event_id=e.id WHERE e.public_id=${event_id}
   ORDER BY original_key DESC LIMIT 1`
 // Simulate recovery after a missed civil day before the corresponding booking existed.
 await db.admin`DELETE FROM feishu_admin.cal_booking WHERE occurrence_id=${last!.id}`
 return {actor,db,event_id,room_id,job:job!,request:{room_id,local_date:day(),event_key:String(job!.source_event_id)}}
}
it('AC-CAL-ROLLING / mTLS authorization and same-day recovery are bound to room, tenant and local date',async()=>{
 const {actor,db,request,room_id,event_id}=await setup()
 expect(await f.request(actor,'bookingRollForward',request)).toMatchObject({ok:false})
 expect(await scheduler(request,true)).toMatchObject({ok:false})
 expect(await scheduler({...request,local_date:day(1)})).toMatchObject({ok:false,error:{code:'VALIDATION'}})
 const v=success(await scheduler(request))
 expect(success(await scheduler(request))).toEqual({...v,replayed:true})
 expect(success(await scheduler({...request,event_key:randomUUID()}))).toEqual({...v,replayed:true})
 const rows=await db.admin`SELECT j.public_id,j.state,j.cursor,DATE_FORMAT(q.last_scanned_date,'%Y-%m-%d') AS last_scanned_date,b.state AS booking FROM feishu_admin.cal_job_run j
    JOIN feishu_admin.cal_room r ON r.public_id=j.scope_key JOIN feishu_admin.cal_room_request q ON q.room_id=r.id
    JOIN feishu_admin.cal_booking b ON b.room_id=r.id WHERE r.public_id=${room_id}`
 assertLarkApiData('bookingRollForward','One local run and three confirmed bookings despite repeated calls',rows,
   Array.from({length:3},()=>({public_id:v.id,state:'completed',cursor:day(90),last_scanned_date:day(),booking:'confirmed'})))
 expect(success(await f.request(actor,'bookingWindowGet',{event_id})).items).toHaveLength(3)
},30000)
it('AC-CAL-ROLLING-WORKER / lease fenced Worker drives the same scheduler with a durable receipt',async()=>{
 const {actor,db,job:initial,request,room_id}=await setup()
 // Simulate a recovered room whose rolling schedule was lost. This forces
 // bookingRollForward itself (rather than eventCreate) to produce the job.
 await db.admin`DELETE FROM feishu_admin.platform_job WHERE id=${initial.id} AND tenant_id=${actor.t} AND kind='calendar.booking' AND state='pending'`
 const reschedule={...request,event_key:randomUUID()}
 const created=success(await scheduler(reschedule))
 expect(success(await scheduler(reschedule))).toEqual({...created,replayed:true})
 const queued=await db.admin`SELECT id,public_id,state,source_event_id,payload FROM feishu_admin.platform_job
      WHERE kind='calendar.booking' AND tenant_id=${actor.t}`
 expect(queued).toHaveLength(1)
 const job=queued[0]!
 expect(job.public_id).not.toBe(initial.public_id)
 assertLarkApiData('bookingRollForward','Direct scheduler produces exactly one successor with the original room and civil day',
    [job.state,job.source_event_id,job.payload],['pending',initial.source_event_id,initial.payload])
 await db.admin`UPDATE feishu_admin.platform_job SET available_at=now() WHERE id=${job.id}`
 vi.stubEnv('LARK_CALENDAR_SERVICE_BASE_URL',base)
 vi.stubEnv('LARK_CALENDAR_SERVICE_SERVER_CA',db.service.certs.ca)
 vi.stubEnv('LARK_CALENDAR_SERVICE_CLIENTS_JSON',JSON.stringify([{serviceId:'calendar-booking-test',...db.service.certs.calendarBookingRoll}]))
 const database=await MysqlWorkerDatabase.open(db.workerUrl)
 const events:any[]=[]
 const worker=new DslWorker(database,'calendar-booking',()=>f.app.snapshot(),f.app.runtime,e=>{events.push(e);recordLarkEvidence('worker',e)})
 try{
   for(let i=0;i<30;i++){
     if(!await worker.runOnce())break
     if(events.at(-1)?.kind==='calendar.booking')break
   }
   expect(events.at(-1),JSON.stringify(events.at(-1))).toMatchObject({kind:'calendar.booking',event:'completed',jobId:job.public_id})
   expect(await scheduler(request)).toMatchObject({ok:true,data:{replayed:true}})
   const jobs=await db.admin`SELECT j.public_id,j.state,r.resource_version,r.consumer FROM feishu_admin.platform_job j JOIN feishu_admin.platform_consumer_receipt r
           ON r.consumer=j.kind AND r.source_event_id LIKE CONCAT(j.public_id,':%') WHERE j.id=${job.id} AND j.tenant_id=${actor.t}`
   assertLarkApiData('bookingRollForward','Receipt certifies recovery committed before worker acknowledgment',jobs,
      [{public_id:job.public_id,state:'succeeded',resource_version:'1',consumer:'calendar.booking'}])
   recordLarkEvidence('database',{producer:'bookingRollForward',jobKind:'calendar.booking',jobs})
 }finally{await worker.stop();await database.end()}
},30000)

import {randomUUID} from 'node:crypto'
import {beforeAll,afterAll,expect,it,vi} from 'vitest'
import type {ApplicationRelease} from 'mokelay-server-core/utils/application-release'
import {calendarFixture,calendarErrorMap} from '../helpers/calendar-fixture'
import {grantMessengerAdmin} from '../helpers/messenger-admin'
import {assertLarkApiData,recordLarkEvidence} from '../helpers/lark-evidence'
import {startServiceListener,closeServiceListener} from '../../server/utils/service-listener'
import {calendarDeviceBinding,calendarDeviceUuid} from '../../server/utils/lark/calendar-room-devices'
import {DslWorker} from '../../server/utils/lark/worker'
import {MysqlWorkerDatabase} from '../../server/utils/lark/mysql-worker-database'

const entry:ApplicationRelease['http'][number]={module:'calendar',method:'POST',path:'/api/lark/'+calendarDeviceUuid,
    uuid:calendarDeviceUuid,transport:'json',auth:'service',servicePolicy:calendarDeviceBinding,errorMap:calendarErrorMap,
    origin:{operationId:'roomDeviceHeartbeat',path:'/api/calendar/v1/internal/room-devices/{device_id}/heartbeat',method:'POST'}}
const f=calendarFixture(['roomDeviceHeartbeat','roomCreate','roomDeviceCreate','roomDeviceUpdate','roomDeviceDelete'],
   {entries:[entry],jobs:['jobs/calendar.device_offline.json']})
let tls:Awaited<ReturnType<typeof startServiceListener>>,base:string
beforeAll(async()=>{
 const {certs}=f.database.service
 tls=await startServiceListener({...certs.server,ca:certs.ca,host:'127.0.0.1',port:0},[entry.path],f.app.handler)
 base='https://127.0.0.1:'+(tls.address() as {port:number}).port
})
afterAll(async()=>{if(tls)await closeServiceListener(tls)})
const ok=(v:any)=>{expect(v,JSON.stringify(v)).toMatchObject({ok:true});return v.data}
const denied=(v:any,code:string)=>expect(v,JSON.stringify(v)).toMatchObject({ok:false,error:{code}})
async function fixture(){
 const a=await grantMessengerAdmin(f,await f.actor(),'calendar.resources.manage')
 const room=ok(await f.request(a,'roomCreate',{code:randomUUID(),name:'Meeting',building:'A',floor:'F2',capacity:10,timezone:'UTC'}))
 const device_key=randomUUID(),room_id=room.id
 const device=ok(await f.request(a,'roomDeviceCreate',{room_id,device_key,name:'Panel',kind:'display'}))
 const peer={serviceId:'calendar-device-test',deviceId:device.id,deviceKey:device_key,tenantId:a.t}
 const bind=(alt:Record<string,string>={})=>vi.stubEnv('LARK_CALENDAR_DEVICE_SERVICES_JSON',JSON.stringify([{...peer,...alt}]))
 bind()
 const target={device_id:device.id},data={...target,event_key:randomUUID(),software_version:'2.3.4'}
 const heartbeat=async(body:Record<string,unknown>=data,wrong=false)=>{
   const svc=f.database.service
   return (await svc.send(base,entry.path,body,{peer:wrong?svc.certs.calendarReminder:svc.certs.calendarDevice,signed:false})).body
 }
 return {a,room_id,device,target,data,bind,heartbeat,sql:f.database.admin}
}
it('AC-CAL-ROOM-HEARTBEAT: pinned certificate, device UUID/key checks, inbox replay, conflict, disabled and deleted device',async()=>{
 const {a,room_id,device,target,data,bind,heartbeat,sql}=await fixture()
 denied(await heartbeat({...data,device_id:randomUUID()}),'SERVICE_FORBIDDEN')
 expect((await heartbeat(data,true)).ok).toBe(false)
 bind({deviceKey:randomUUID()})
 denied(await heartbeat(),'SERVICE_FORBIDDEN')
 bind()
 const active=ok(await heartbeat())
 expect(active).toMatchObject({...device,software_version:'2.3.4',status:'online',version:2})
 expect(active.last_seen_at).toBeTruthy()
 expect(ok(await heartbeat())).toEqual(active)
 denied(await heartbeat({...data,software_version:'2.4.0'}),'IDEMPOTENCY_CONFLICT')
 const registered=await sql`SELECT d.public_id,d.status,d.last_seen_at,d.row_version,i.source_version,j.payload,j.state
   FROM feishu_admin.cal_room_device d JOIN feishu_admin.cal_inbox i ON i.tenant_id=d.tenant_id
   JOIN feishu_admin.platform_job j ON j.tenant_id=d.tenant_id AND j.kind='calendar.device_offline'
   WHERE d.public_id=${device.id} AND i.event_key=${data.event_key}`
 assertLarkApiData('roomDeviceHeartbeat','One device change, one inbox mark, one expiry job, authoritative server time',
   registered.map((r:any)=>[r.public_id,r.status,Number(r.row_version),Number(r.source_version),r.payload.device_id,r.state,
    new Date(r.last_seen_at).getTime(),new Date(r.payload.seen_at).getTime()]),
   [[device.id,'online',2,2,device.id,'pending',Date.parse(active.last_seen_at),Date.parse(active.last_seen_at)]])
 ok(await f.request(a,'roomDeviceUpdate',{...target,room_id,enabled:false},{ifMatch:'"2"'}))
 denied(await heartbeat({...data,event_key:randomUUID()}),'SERVICE_FORBIDDEN')
 ok(await f.request(a,'roomDeviceDelete',{...target,room_id},{ifMatch:'"3"'}))
 denied(await heartbeat(),'SERVICE_FORBIDDEN')
 const left=await sql`SELECT event_key FROM feishu_admin.cal_inbox WHERE tenant_id=${a.t}`
 assertLarkApiData('roomDeviceHeartbeat','Service rechecks current registration even on replay',left,[{event_key:data.event_key}])
})
it('AC-CAL-ROOM-DEVICE-WORKER: stale heartbeat job cannot offline fresh device, expiry produces one fenced update and durable receipts',async()=>{
 const {a,device,data,heartbeat,sql}=await fixture()
 vi.stubEnv('LARK_CALENDAR_DEVICE_OFFLINE_SECONDS','1')
 ok(await heartbeat())
 vi.stubEnv('LARK_CALENDAR_DEVICE_OFFLINE_SECONDS','60')
 ok(await heartbeat({...data,event_key:randomUUID()}))
 const events:any[]=[],workerDb=await MysqlWorkerDatabase.open(f.database.workerUrl)
 const worker=new DslWorker(workerDb,'calendar-device',()=>f.app.snapshot(),f.app.runtime,e=>{events.push(e);recordLarkEvidence('worker',e)})
 const run=async()=>{
   await new Promise(done=>setTimeout(done,1050))
   const before=events.length
   for(let i=0;i<25;i++){
      if(!await worker.runOnce())break
      if(events.length>before&&events.at(-1)?.kind==='calendar.device_offline')break
   }
   expect(events.length).toBeGreaterThan(before)
   expect(events.at(-1),JSON.stringify(events.at(-1))).toMatchObject({kind:'calendar.device_offline',event:'completed'})
 }
 try{
   await run()
   const state=async()=>sql`SELECT status,row_version FROM feishu_admin.cal_room_device WHERE public_id=${device.id}`
   expect(await state()).toEqual([{status:'online',row_version:'3'}])
   vi.stubEnv('LARK_CALENDAR_DEVICE_OFFLINE_SECONDS','1')
   ok(await heartbeat({...data,event_key:randomUUID()}))
   await run()
   assertLarkApiData('roomDeviceHeartbeat','Older observation ignored, current due observation changed device to offline',await state(),[{status:'offline',row_version:'5'}])
   const receipts=await sql`SELECT j.state FROM feishu_admin.platform_job j JOIN feishu_admin.platform_consumer_receipt r
      ON r.consumer=j.kind AND r.source_event_id LIKE CONCAT(j.public_id,':%')
      WHERE j.tenant_id=${a.t} AND j.kind='calendar.device_offline'`
   assertLarkApiData('roomDeviceHeartbeat','Both stale and current jobs committed one durable receipt',receipts,[{state:'succeeded'},{state:'succeeded'}])
 }finally{await worker.stop();await workerDb.end()}
},30000)

import { createHash,randomBytes, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { expect,it,vi } from 'vitest'
import type { ApplicationRelease } from 'mokelay-server-core/utils/application-release'
import { login } from '../helpers/messenger-m2-login'
import { assertLarkApiData,auditedFetch,recordLarkEvidence,recordTestRelease } from '../helpers/lark-evidence'
import { createLarkMysqlTestDatabase } from '../helpers/lark-mysql'
import { startLarkWeb,startLarkWorker,stopLarkProcess } from '../helpers/lark-process'

async function port() {
 const server=createServer()
 await new Promise<void>((ok,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',ok)})
 const value=(server.address() as {port:number}).port
 await new Promise<void>(ok=>server.close(()=>ok()))
 return value
}
it('CAL-PACK-01 · packaged password login, room booking, device, reminder and assistant card through independent certificates',async()=>{
 const db=await createLarkMysqlTestDatabase()
 let web:Awaited<ReturnType<typeof startLarkWeb>>|undefined,worker:Awaited<ReturnType<typeof startLarkWorker>>|undefined
 try {
  const bytes=await readFile('server/assets/lark/manifest.json','utf8'),manifest=JSON.parse(bytes) as ApplicationRelease
  recordTestRelease(manifest.releaseId,createHash('sha256').update(bytes).digest('hex'))
  if(process.env.LARK_CALENDAR_RELEASE)expect(manifest.releaseId).toEqual(process.env.LARK_CALENDAR_RELEASE)
  const path=(id:string)=>manifest.http.find(x=>x.origin.operationId===id&&(
    ['cardDispatch','eventCreate','calendarCreate','reminderSave','roomDeviceHeartbeat'].includes(id)?x.module==='calendar':
      id==='groupCreate'?x.module==='messenger':x.module==='auth'))!.path
  const tenantPublic=randomUUID(),botPublic=randomUUID(),servicePort=await port(),certs=db.service.certs
  const [org]=await db.admin`INSERT INTO feishu_admin.tenant(code,name,public_id) VALUES(${randomUUID()},'Calendar pipeline',${tenantPublic}) RETURNING id`
  const tenant=String(org!.id)
  const [bot]=await db.admin`INSERT INTO feishu_admin.member(tenant_id,public_id,display_name,account_status) VALUES(${tenant},${botPublic},'Calendar assistant','active') RETURNING id`
  await db.admin`INSERT INTO feishu_admin.tenant_account(tenant_id,member_id,status) VALUES(${tenant},${bot!.id},'active')`
  const room_id=randomUUID(),device_id=randomUUID(),deviceKey=randomUUID()
  const hours=JSON.stringify(Array.from({length:7},(_,i)=>({weekday:i+1,start:'00:00',end:'23:59'})))
  const [room]=await db.admin`INSERT INTO feishu_admin.cal_room(tenant_id,public_id,code,name,building,floor,capacity,equipment,timezone,opening_hours,allowed_members)
     VALUES(${tenant},${room_id},${room_id},'room','A','1',6,'[]','UTC',${hours},'[]') RETURNING id`
  await db.admin`INSERT INTO feishu_admin.cal_room_device(public_id,tenant_id,room_id,device_key,name,kind)
      VALUES(${device_id},${tenant},${String(room!.id)},${deviceKey},'Panel','display')`
  const service='https://127.0.0.1:'+servicePort
  const env:NodeJS.ProcessEnv={...process.env,LARK_AUTH_NATIVE_AUTHORIZE_URL:'https://auth.example.test'+path('NATIVE_AUTH_AUTHORIZE'),
    LARK_AUTH_NATIVE_CLIENTS:JSON.stringify([{client_id:'host.ios',platform:'ios',redirect_uris:['https://native.test/callback']}]),
    LARK_MESSENGER_SERVICE_MEMBERS_JSON:JSON.stringify([{serviceId:'messenger-test',provider:'mokelay.calendar',tenantId:tenant,memberId:String(bot!.id)}]),
    LARK_CALENDAR_EVENT_SERVICES_JSON:JSON.stringify(JSON.parse(db.service.env.LARK_CALENDAR_EVENT_SERVICES_JSON).map((e:any)=>({...e,tenantId:tenant}))),
    LARK_CALENDAR_DEVICE_SERVICES_JSON:JSON.stringify([{serviceId:'calendar-device-test',deviceId:device_id,deviceKey,tenantId:tenant}]),
    LARK_CALENDAR_DEVICE_OFFLINE_SECONDS:'1',
    LARK_TASKS_EVENT_SERVICES_JSON:JSON.stringify([{serviceId:'tasks-test',provider:'auth',tenantId:tenant}])}
  for(const k of ['ORGANIZATION_CURSOR','ORGANIZATION_FIELD','MESSENGER_CURSOR','MESSENGER_TICKET','TASKS_CURSOR','CALENDAR_CURSOR','DOCS_CURSOR','DOCS_LINK'])env['LARK_'+k+'_KEY_B64']=randomBytes(32).toString('base64')
  delete env.LARK_ASSET_DIR
  web=await startLarkWeb(env,{servicePort})
  const base=web.base,route=(id:string)=>base+path(id)
  const owner=await login(db.admin,base,route,tenant)
  async function post(id:string,body:Record<string,unknown>,version?:number) {
   const response=await auditedFetch(route(id),{method:'POST',headers:{...owner.cookie,'content-type':'application/json','idempotency-key':randomUUID(),
      ...(version?{'if-match':'"'+version+'"'}:{})},body:JSON.stringify(body)})
   const value=await response.json()
   expect(value,id+' '+JSON.stringify(value.error)).toMatchObject({ok:true})
   return value.data
  }

  const group=await post('groupCreate',{name:'Calendar delivery',member_ids:[{tenant_id:tenantPublic,member_id:botPublic}]})
  const cal=await post('calendarCreate',{name:'Private',timezone:'UTC'})
  const tomorrow=new Date(Date.now()+86400000).toISOString().slice(0,10)
  const time={kind:'timed',timezone:'UTC',start_at:tomorrow+'T10:00:00Z',end_at:tomorrow+'T11:00:00Z'}
  const {event}=await post('eventCreate',{calendar_id:cal.id,title:'Confidential',room_id,time,recurrence:{frequency:'daily',interval:1,count:3}})
  const scheduled=()=>db.admin`SELECT o.public_id AS occurrence_id,r.reminder_key,r.public_id AS reminder_id,j.public_id AS job_id
      FROM feishu_admin.cal_occurrence o JOIN feishu_admin.cal_event e ON o.event_id=e.id
      JOIN feishu_admin.cal_reminder r ON r.occurrence_id=o.id AND r.state='pending'
      JOIN feishu_admin.platform_job j ON j.kind='calendar.reminder' AND j.tenant_id=e.tenant_id AND j.state='pending'
       AND j.source_event_id=CONCAT('calendar.reminder:',r.public_id,':1')
      WHERE e.public_id=${event.id} ORDER BY o.original_key`
  const defaults=await scheduled()
  assertLarkApiData('eventCreate','One default five-minute reminder and queue entry per occurrence',
    defaults.map(row=>row.reminder_key),Array(3).fill('before:5'))
  const occurrence_id=defaults[0]!.occurrence_id
  await post('reminderSave',{occurrence_id,reminders:[{kind:'before',minutes:15}]})
  const plans=await scheduled()
  expect(plans).toHaveLength(3)
  expect(plans[0]!.job_id).not.toBe(defaults[0]!.job_id)
  assertLarkApiData('reminderSave','Only the first occurrence received a replacement job',
    [plans[0]!.reminder_key,...plans.slice(1)],['before:15',...defaults.slice(1)])
  const queued=await post('cardDispatch',{kind:'calendar',resource_id:cal.id,conversation_id:group.id})
  expect(queued.state).toBe('pending')
  const heartbeat=await db.service.send(service,path('roomDeviceHeartbeat'),{device_id,event_key:randomUUID(),software_version:'2.4.0'},{peer:certs.calendarDevice,signed:false})
  expect(heartbeat.body).toMatchObject({ok:true})
  // Fast-forward only the chosen scheduled runs. Leave subsequent generations pending.
  await db.admin`UPDATE feishu_admin.cal_reminder SET fire_at=now() WHERE public_id IN (${plans[0]!.reminder_id},${defaults[1]!.reminder_id}) AND state='pending'`
  await db.admin`UPDATE feishu_admin.platform_job j SET available_at=now() WHERE j.tenant_id=${tenant} AND j.state='pending' AND (j.kind='calendar.booking'
    OR (j.kind='calendar.reminder' AND j.public_id IN (${plans[0]!.job_id},${defaults[1]!.job_id})))`
  worker=await startLarkWorker({...env,LARK_WORKER_DATABASE_URL:db.workerUrl,LARK_CALENDAR_CARD_BASE_URL:service,
    LARK_CALENDAR_CARD_SERVER_CA:certs.ca,LARK_CALENDAR_CARD_CLIENTS_JSON:JSON.stringify([{serviceId:'messenger-test',...certs.messenger}]),
    LARK_CALENDAR_SERVICE_BASE_URL:service,LARK_CALENDAR_SERVICE_SERVER_CA:certs.ca,LARK_CALENDAR_SERVICE_CLIENTS_JSON:JSON.stringify([
     {serviceId:'calendar-booking-test',...certs.calendarBookingRoll},{serviceId:'calendar-reminder-test',...certs.calendarReminder}])})
  const read=()=>db.admin`SELECT j.kind,j.public_id,j.state,j.attempts,r.resource_version,r.consumer,r.source_event_id AS receipt_event_id FROM feishu_admin.platform_job j JOIN feishu_admin.platform_consumer_receipt r
      ON r.consumer=j.kind AND r.source_event_id LIKE CONCAT(j.public_id,':%') WHERE j.tenant_id=${tenant} AND j.kind LIKE 'calendar.%' ORDER BY j.kind`
  await vi.waitFor(async()=>expect(await read()).toHaveLength(5),{timeout:60000,interval:500}).catch(async e=>{
    const rows=await db.admin`SELECT kind,state,last_error_code,attempts FROM feishu_admin.platform_job WHERE tenant_id=${tenant} AND kind LIKE 'calendar.%'`
    throw new Error(e.message+' '+JSON.stringify(rows))
  })
  const receipts=await read()
  expect(new Set(receipts.map(row=>row.public_id)).size).toBe(5)
  assertLarkApiData('cardDispatch','Exactly one durable receipt for each of five real Calendar Worker commands',
    receipts.map(({kind,state,attempts,resource_version,consumer})=>({kind,state,attempts,resource_version,consumer})),
    ['calendar.booking','calendar.card_delivery','calendar.device_offline','calendar.reminder','calendar.reminder'].map(kind=>({kind,state:'succeeded',attempts:1,resource_version:kind==='calendar.device_offline'?null:'1',consumer:kind})))
  assertLarkApiData('roomDeviceHeartbeat','Matching heartbeat expired on the same device',await db.admin`SELECT status,row_version FROM feishu_admin.cal_room_device WHERE public_id=${device_id}`,[{status:'offline',row_version:'3'}])
  const delivered=await db.admin`SELECT recipient_member_id,state,event_key FROM feishu_admin.cal_notification WHERE tenant_id=${tenant} AND kind='reminder' ORDER BY event_key`
  assertLarkApiData('reminderSave','Exactly the two due reminders reached their recipient, no stale generation',
    delivered,[plans[0]!.reminder_id,defaults[1]!.reminder_id].sort().map(id=>({recipient_member_id:owner.m,state:'sent',event_key:'calendar.reminder:'+id+':1'})))
  assertLarkApiData('eventCreate','One live booking per individual occurrence',await db.admin`SELECT b.state FROM feishu_admin.cal_booking b JOIN feishu_admin.cal_occurrence o ON o.id=b.occurrence_id JOIN feishu_admin.cal_event e ON e.id=o.event_id WHERE e.public_id=${event.id}`,Array(3).fill({state:'confirmed'}))
  assertLarkApiData('cardDispatch','One persisted bot card, no calendar name leaked',await db.admin`SELECT d.state,m.plain_text FROM feishu_admin.cal_card_delivery d JOIN feishu_admin.msg_message m ON m.id=d.message_id WHERE d.public_id=${queued.id}`,[{state:'sent',plain_text:'查看日历'}])
  for(const receipt of receipts){
   const kind=String(receipt.kind)
   const producer=kind==='calendar.booking'?'eventCreate':kind==='calendar.device_offline'?'roomDeviceHeartbeat':
      kind==='calendar.card_delivery'?'cardDispatch':receipt.public_id===plans[0]!.job_id?'reminderSave':'eventCreate'
   if(kind==='calendar.reminder')expect([plans[0]!.job_id,defaults[1]!.job_id]).toContain(receipt.public_id)
   expect(String(receipt.receipt_event_id).startsWith(String(receipt.public_id)+':')).toBe(true)
   recordLarkEvidence('database',{producer,jobKind:kind,jobs:[receipt]})
   recordLarkEvidence('worker',{runtime:'packaged Web + Worker',kind,jobId:receipt.public_id,producer,state:receipt.state,event:'completed',
      releaseId:manifest.releaseId,webStartupMs:web.startupMs,workerStartupMs:worker.startupMs,receipt})
  }
  recordLarkEvidence('worker',{releaseId:manifest.releaseId,webStartupMs:web.startupMs,workerStartupMs:worker.startupMs,receipts})
 } finally {
  if(worker)await stopLarkProcess(worker.child)
  if(web)await stopLarkProcess(web.child)
  await db.close()
 }
},420000)

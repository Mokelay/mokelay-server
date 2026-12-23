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
it('TASK-PACK-01 · packaged password login, task card and real civil-time subscription through mTLS, queue and SQL receipts',async()=>{
 const db=await createLarkMysqlTestDatabase()
 let web:Awaited<ReturnType<typeof startLarkWeb>>|undefined,worker:Awaited<ReturnType<typeof startLarkWorker>>|undefined
 try {
  const bytes=await readFile('server/assets/lark/manifest.json','utf8'),manifest=JSON.parse(bytes) as ApplicationRelease
  recordTestRelease(manifest.releaseId,createHash('sha256').update(bytes).digest('hex'))
  if(process.env.LARK_TASKS_RELEASE)expect(manifest.releaseId).toEqual(process.env.LARK_TASKS_RELEASE)
  const path=(id:string)=>manifest.http.find(x=>x.origin.operationId===id&&(
    ['cardDispatch','taskCreate','listCreate','subscriptionSave','deliveryRetry','subscriptionDelete'].includes(id)?x.module==='tasks':
      id==='groupCreate'?x.module==='messenger':x.module==='auth'))!.path
  const tenantPublic=randomUUID(),botPublic=randomUUID(),servicePort=await port(),certs=db.service.certs
  const [org]=await db.admin`INSERT INTO feishu_admin.tenant(code,name,public_id) VALUES(${randomUUID()},'Tasks pipeline',${tenantPublic}) RETURNING id`
  const tenant=String(org!.id)
  const [bot]=await db.admin`INSERT INTO feishu_admin.member(tenant_id,public_id,display_name,account_status) VALUES(${tenant},${botPublic},'Task assistant','active') RETURNING id`
  await db.admin`INSERT INTO feishu_admin.tenant_account(tenant_id,member_id,status) VALUES(${tenant},${bot!.id},'active')`
  const env:NodeJS.ProcessEnv={...process.env,LARK_AUTH_NATIVE_AUTHORIZE_URL:'https://auth.example.test'+path('NATIVE_AUTH_AUTHORIZE'),
    LARK_AUTH_NATIVE_CLIENTS:JSON.stringify([{client_id:'host.ios',platform:'ios',redirect_uris:['https://native.test/callback']}]),
    LARK_MESSENGER_SERVICE_MEMBERS_JSON:JSON.stringify([{serviceId:'messenger-test',provider:'mokelay.tasks',tenantId:tenant,memberId:String(bot!.id)}]),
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
  const group=await post('groupCreate',{name:'Tasks delivery',member_ids:[{tenant_id:tenantPublic,member_id:botPublic}]})
  const task=await post('taskCreate',{title:'Never embed this task title'}),list=await post('listCreate',{name:'Do not copy this list title'})
  assertLarkApiData('groupCreate','Both authenticated creator and registered assistant are in the group',
    await db.admin`SELECT p.member_id FROM feishu_admin.msg_participant p JOIN feishu_admin.msg_conversation g ON g.id=p.conversation_id WHERE g.public_id=${group.id} AND p.state='joined' ORDER BY p.member_id`,[{member_id:String(bot!.id)},{member_id:owner.m}])
  assertLarkApiData('taskCreate','Owner and title are stored only in Tasks',await db.admin`SELECT creator_member_id,title FROM feishu_admin.task_item WHERE public_id=${task.id}`,[{creator_member_id:owner.m,title:'Never embed this task title'}])
  assertLarkApiData('listCreate','List name and owner in MySQL',await db.admin`SELECT owner_member_id,name FROM feishu_admin.task_list WHERE public_id=${list.id}`,[{owner_member_id:owner.m,name:'Do not copy this list title'}])
  const dispatch=await post('cardDispatch',{task_id:task.id,conversation_id:group.id})
  expect(dispatch).toMatchObject({state:'pending',task_id:task.id})
  const local_time=new Date(Date.now()+71_000).toISOString().slice(11,16)
  const rule=await post('subscriptionSave',{list_id:list.id,conversation_id:group.id,frequency:'daily',weekday:1,timezone:'Etc/UTC',local_time},list.version)
  const [scheduled]=await db.admin`SELECT available_at FROM feishu_admin.platform_job WHERE source_event_id=${rule.id} AND kind='tasks.subscription' AND state='pending'`
  const scheduledMs=new Date(String(scheduled!.available_at)).getTime()
  expect(new Date(scheduledMs).toISOString().slice(11,16)).toEqual(local_time)
  expect(scheduledMs).toBeLessThan(Date.now()+75_000)
  worker=await startLarkWorker({...env,LARK_WORKER_DATABASE_URL:db.workerUrl,LARK_TASKS_CARD_BASE_URL:'https://127.0.0.1:'+servicePort,
      LARK_TASKS_CARD_SERVER_CA:certs.ca,LARK_TASKS_CARD_CLIENTS_JSON:JSON.stringify([{serviceId:'messenger-test',...certs.messenger}])})
  const state=()=>db.admin`SELECT d.state,d.attempts,m.public_id,m.plain_text,m.body_json,p.member_id,i.event_key AS event,d.event_key AS card_event
      FROM feishu_admin.task_card_delivery d JOIN feishu_admin.msg_message m ON m.id=d.message_id
      JOIN feishu_admin.msg_participant p ON p.id=m.sender_participant_id JOIN feishu_admin.msg_inbox i ON i.result_message_id=m.id AND i.provider='mokelay.tasks'
      WHERE d.tenant_id=${tenant} ORDER BY d.id`
  await vi.waitFor(async()=>expect(await state()).toHaveLength(2),{timeout:100_000,interval:400})
  const messages=await state()
  for(const [idx,kind,id,summary,operation] of [[0,'task',task.id,'查看任务','cardDispatch'],[1,'task_list',list.id,'查看清单进展','subscriptionSave']] as const){
    const row=messages[idx]!
    assertLarkApiData(operation,'Packaged Worker accepted one current bot card, linked its provider event and excluded titles',row,{
      state:'sent',attempts:1,public_id:row.public_id,plain_text:summary,member_id:bot!.id,event:row.card_event,card_event:row.card_event,
      body_json:{schema_version:1,blocks:[{node_id:'resource',type:'resource_card',provider:'mokelay.tasks',resource:{kind,resource_id:id,version:1}}]}})
  }
  const replay=await post('deliveryRetry',{delivery_id:dispatch.id})
  expect(replay).toMatchObject({id:dispatch.id,state:'sent',message_id:messages[0]!.public_id})
  const receipts=await db.admin`SELECT j.kind,j.public_id,j.source_event_id,j.state,j.attempts,r.resource_version,r.consumer,r.source_event_id AS receipt_event_id FROM feishu_admin.platform_job j JOIN feishu_admin.platform_consumer_receipt r
      ON r.consumer=j.kind AND r.source_event_id LIKE CONCAT(j.public_id,':%') WHERE j.tenant_id=${tenant} AND j.kind IN ('tasks.card_delivery','tasks.subscription') ORDER BY j.kind`
  assertLarkApiData('deliveryRetry','Real worker acknowledgements are persisted exactly once for each queue entry',
    receipts.map(({kind,state,attempts,resource_version,consumer,source_event_id})=>({kind,state,attempts,resource_version,consumer,source_event_id})),
    ['tasks.card_delivery','tasks.subscription'].map(kind=>({kind,state:'succeeded',attempts:1,resource_version:'1',consumer:kind,
      source_event_id:kind==='tasks.card_delivery'?messages[0]!.card_event:rule.id})))
  for(const receipt of receipts){
    const kind=String(receipt.kind)
    const producer=kind==='tasks.card_delivery'?'cardDispatch':'subscriptionSave'
    expect(String(receipt.receipt_event_id).startsWith(String(receipt.public_id)+':')).toBe(true)
    recordLarkEvidence('database',{producer,jobKind:kind,jobs:[receipt]})
    recordLarkEvidence('worker',{runtime:'packaged Web + Worker',kind,jobId:receipt.public_id,producer,state:receipt.state,event:'completed',
      releaseId:manifest.releaseId,webStartupMs:web.startupMs,workerStartupMs:worker.startupMs,receipt})
  }
  const removed=await post('subscriptionDelete',{subscription_id:rule.id},rule.version)
  expect(removed).toMatchObject({id:rule.id,replayed:false})
  assertLarkApiData('subscriptionDelete','Next scheduled run is cancelled, both delivered cards remain',
    await db.admin`SELECT state FROM feishu_admin.platform_job WHERE tenant_id=${tenant} AND source_event_id=${rule.id} ORDER BY id`,[{state:'succeeded'},{state:'cancelled'}])
  recordLarkEvidence('worker',{releaseId:manifest.releaseId,webStartupMs:web.startupMs,workerStartupMs:worker.startupMs,receipts})
 } finally {
  if(worker)await stopLarkProcess(worker.child)
  if(web)await stopLarkProcess(web.child)
  await db.close()
 }
},420000)


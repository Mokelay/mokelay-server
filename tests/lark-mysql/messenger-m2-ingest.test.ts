import { randomUUID, randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import type { ApplicationRelease } from 'mokelay-server-core/utils/application-release'
import { createLarkApplication } from '../../server/utils/lark/application'
import { startServiceListener, closeServiceListener } from '../../server/utils/service-listener'
import { createLarkMysqlTestDatabase } from '../helpers/lark-mysql'
import { larkCandidateRelease } from '../helpers/lark-candidate-release'
import { assertLarkApiData } from '../helpers/lark-evidence'
import { ingestEntry } from '../helpers/messenger-m2-ingest'
const {path,uuid} = ingestEntry
let db: Awaited<ReturnType<typeof createLarkMysqlTestDatabase>>, tls: Awaited<ReturnType<typeof startServiceListener>>, base:string
beforeAll(async()=>{
  db=await createLarkMysqlTestDatabase()
  const current=JSON.parse(await readFile('server/assets/lark/manifest.json','utf8')) as ApplicationRelease
  const expected=process.env.LARK_MESSENGER_RELEASE
  let app: ReturnType<typeof createLarkApplication>
  if (expected) {
    expect(current.releaseId).toBe(expected)
    expect(current.http.find(e=>e.uuid===uuid)).toEqual(ingestEntry)
    for (const key of ['LARK_ORGANIZATION_CURSOR_KEY_B64','LARK_ORGANIZATION_FIELD_KEY_B64','LARK_MESSENGER_CURSOR_KEY_B64']) vi.stubEnv(key,randomBytes(32).toString('base64'))
    vi.stubEnv('LARK_AUTH_NATIVE_AUTHORIZE_URL','https://auth.example.test'+current.http.find(e=>e.origin.operationId==='NATIVE_AUTH_AUTHORIZE')!.path)
    vi.stubEnv('LARK_AUTH_NATIVE_CLIENTS',JSON.stringify([{client_id:'host.ios',platform:'ios',redirect_uris:['https://native.test/callback']}]))
    app=createLarkApplication({readAsset:path=>readFile('server/assets/lark/'+path,'utf8')})
  } else {
    const contracts=current.assets.filter(a=>a.kind==='contract').map(a=>a.path)
    const release=await larkCandidateRelease([ingestEntry],{[uuid]:'apis/messenger_service_message_ingest.json'},
      'messenger-m2-ingest-development',[],[...contracts,'contracts/messenger/m2-service-message-ingest.request.json','contracts/messenger/m2-service-message-ingest.response.json'])
    app=createLarkApplication({readAsset:release.readAsset})
  }
  await app.snapshot()
  tls=await startServiceListener({...db.service.certs.server,ca:db.service.certs.ca,host:'127.0.0.1',port:0},[path],app.handler)
  base='https://127.0.0.1:'+(tls.address() as {port:number}).port
},120000)
afterAll(async()=>{ if(tls) await closeServiceListener(tls); vi.unstubAllEnvs(); await db?.close() })
async function fixture(provider='mokelay.tasks') {
  const tId=randomUUID(),recipient=randomUUID(),service_member_id=randomUUID(),conversation_id=randomUUID(),event_id=randomUUID()
  const [t]=await db.admin`INSERT INTO feishu_admin.tenant(code,name,public_id) VALUES(${randomUUID()},'Card tenant',${tId}) RETURNING id`
  const tenant=String(t!.id)
  const [r]=await db.admin`INSERT INTO feishu_admin.member(tenant_id,public_id,display_name,account_status) VALUES(${tenant},${recipient},'Recipient','active') RETURNING id`
  const [m]=await db.admin`INSERT INTO feishu_admin.member(tenant_id,public_id,display_name,account_status) VALUES(${tenant},${service_member_id},'Service bot','active') RETURNING id`
  const owner=String(r!.id), bot=String(m!.id)
  vi.stubEnv('LARK_MESSENGER_SERVICE_MEMBERS_JSON',JSON.stringify([{serviceId:'messenger-test',provider,tenantId:tenant,memberId:bot}]))
  const [c]=await db.admin`INSERT INTO feishu_admin.msg_conversation(public_id,owner_tenant_id,owner_member_id,kind,name,next_seq,member_limit,settings,active_member_count)
    VALUES(${conversation_id},${tenant},${owner},'group','Card delivery',1,100,'{"speak":"all"}',2) RETURNING id`
  const cid=String(c!.id)
  for(const member of [owner,bot]){
    const [participant]=await db.admin`INSERT INTO feishu_admin.msg_participant(public_id,conversation_id,identity_tenant_id,member_id,role,history_from_seq,joined_at,membership_version) VALUES(${randomUUID()},${cid},${tenant},${member},${member===bot?'member':'owner'},1,now(),1) RETURNING id`
    await db.admin`INSERT INTO feishu_admin.msg_membership_epoch(public_id,conversation_id,participant_id,membership_version,valid_from_version,history_from_seq,unread_from_seq,joined_at) VALUES(${randomUUID()},${cid},${participant!.id},1,1,1,1,now())`
  }
  const resource_id=randomUUID()
  const card=(kind:string,summary:string,extra={})=>({provider,event_id,conversation_id,service_member_id,summary,content:{schema_version:1,blocks:[{node_id:'resource',provider,type:'resource_card',resource:{kind,resource_id,version:1,...extra}}]}})
  const task=async()=>{
    const [item]=await db.admin`INSERT INTO feishu_admin.task_item(public_id,tenant_id,creator_tenant_id,creator_member_id,title,description_ast) VALUES(${resource_id},${tenant},${tenant},${owner},'Private task','{}') RETURNING id`
    await db.admin`INSERT INTO feishu_admin.task_card_delivery(public_id,tenant_id,conversation_id,task_id,event_key) VALUES(${randomUUID()},${tenant},${cid},${item!.id},${event_id})`
    return card('task','查看任务')
  }
  const state=async()=>({
    conversation:(await db.admin`SELECT next_seq,next_event_seq,row_version FROM feishu_admin.msg_conversation WHERE id=${cid}`)[0],
    messages:await db.admin`SELECT m.public_id,m.id,m.seq,m.body_json,m.plain_text,m.status,m.request_hash,p.member_id,m.recipient_count,m.message_type,m.created_event_seq FROM feishu_admin.msg_message m JOIN feishu_admin.msg_participant p ON p.id=m.sender_participant_id WHERE m.conversation_id=${cid}`,
    inbox:await db.admin`SELECT payload_hash,result_message_id,row_version FROM feishu_admin.msg_inbox WHERE provider=${provider} AND event_key=${event_id}`,
    receipts:await db.admin`SELECT state,result_json,request_hash FROM feishu_admin.msg_idempotency WHERE identity_tenant_id=${tenant} AND member_id=${bot} AND operation_id='serviceMessageIngest' ORDER BY id`,
    events:await db.admin`SELECT e.public_id,e.message_id,e.event_type,e.event_seq,e.payload,j.kind,j.tenant_id,j.state FROM feishu_admin.msg_event e LEFT JOIN feishu_admin.platform_job j ON j.source_event_id=e.public_id WHERE e.conversation_id=${cid}`,
    audit:await db.admin`SELECT actor_member_id,tenant_id,action,outcome FROM feishu_admin.msg_audit WHERE conversation_id=${cid}`,
  })
  return {tenant,owner,bot,cid,recipient,tId,resource_id,task,card,event_id,state}
}
const send=(command:object,key:string=randomUUID(),headers:Record<string,string>={})=>db.service.send(base,path,command,
  {signed:false,peer:db.service.certs.messenger,headers:{'Idempotency-Key':key,...headers}})
function success(response:Awaited<ReturnType<typeof send>>){
  expect(response.body,JSON.stringify(response.body)).toMatchObject({ok:true})
  return response.body.data
}
it('MSG-M2-INGEST-001: mTLS task card enters one durable inbox, event, audit and notification job',async()=>{
  const f=await fixture(), command=await f.task(), key=randomUUID()
  const out=success(await send(command,key))
  expect(out).toMatchObject({conversation_id:command.conversation_id,type:'card',seq:'1',event_seq:'1',recipient_count:1,status:'active',content:command.content,
    fallback_text:'查看任务',sender:{tenant_id:f.tId,member_id:command.service_member_id,display_name:'Service bot'},capabilities:{can_edit:false,can_recall:false}})
  const snapshot=await f.state(), m=snapshot.messages[0]!
  expect(snapshot.messages).toHaveLength(1)
  expect(snapshot.inbox).toHaveLength(1)
  expect(snapshot.events).toHaveLength(1)
  expect(snapshot.audit).toHaveLength(1)
  expect(snapshot.receipts).toHaveLength(1)
  expect(m.request_hash).toMatch(/^[a-f0-9]{64}$/)
  assertLarkApiData('serviceMessageIngest','single sender, content, recipient set, event, durable inbox, receipt, audit and job in the same transaction',
    snapshot,{conversation:{next_seq:'2',next_event_seq:'2',row_version:'2'},messages:[{id:m.id,request_hash:m.request_hash,status:'active',member_id:f.bot,public_id:out.id,seq:'1',body_json:command.content,plain_text:'查看任务',message_type:'card',created_event_seq:'1',recipient_count:'1'}],
      inbox:[{row_version:'2',payload_hash:m.request_hash,result_message_id:m.id}],receipts:[{state:'completed',request_hash:m.request_hash,result_json:{message_id:out.id}}],
      events:[{public_id:snapshot.events[0]!.public_id,message_id:m.id,event_type:'message.created',event_seq:'1',payload:{message_id:out.id,conversation_id:command.conversation_id,member_set_version:'1',version:'1',message_seq:'1',recipient_count:1},kind:'messenger.notification',tenant_id:f.tenant,state:'pending'}],
      audit:[{actor_member_id:f.bot,tenant_id:f.tenant,action:'serviceMessageIngest',outcome:'success'}]})
  expect(JSON.stringify([out,snapshot])).not.toContain('Private task')
  expect(success(await send(command,key))).toEqual(out)
  expect(await f.state()).toEqual(snapshot)
})


function denied(response: Awaited<ReturnType<typeof send>>,code:string) {
  expect(response.body,JSON.stringify(response.body)).toMatchObject({ok:false,error:{code}})
}
it('MSG-M2-INGEST-002: concurrent requests and changed keys cannot duplicate the stable provider event',async()=>{
  const f=await fixture(),command=await f.task(), key=randomUUID()
  const [a,b]=await Promise.all([send(command,key),send(command,key)])
  expect(success(a)).toEqual(success(b))
  const duplicate=success(await send(command))
  expect(duplicate).toEqual(a.body.data)
  const before=await f.state()
  expect(before.receipts).toHaveLength(2)
  expect(before.messages).toHaveLength(1)
  expect(before.inbox).toHaveLength(1)
  const different={...command,content:{...command.content,blocks:[{...command.content.blocks[0],node_id:'changed'}]}}
  denied(await send(different,key),'IDEMPOTENCY_CONFLICT')
  denied(await send(different),'IDEMPOTENCY_CONFLICT')
  assertLarkApiData('serviceMessageIngest','header and provider-event conflict roll back all writes including the new temporary receipt',await f.state(),before)
})
it('MSG-M2-INGEST-003: receiving a task card requires the registered certificate, service member, provider, source and fixed summary',async()=>{
  const f=await fixture(), command=await f.task(), before=await f.state()
  const wrong=await db.service.send(base,path,command,{peer:db.service.certs.files,signed:false,headers:{'Idempotency-Key':randomUUID()}})
  expect(wrong.body).toMatchObject({ok:false})
  await expect(db.service.send(base,path,command,{peer:null,signed:false})).rejects.toThrow()
  denied(await send({...command,provider:'mokelay.calendar'}),'SERVICE_FORBIDDEN')
  denied(await send({...command,service_member_id:f.recipient}),'SERVICE_FORBIDDEN')
  denied(await send({...command,event_id:randomUUID()}),'SERVICE_FORBIDDEN')
  denied(await send({...command,summary:'Private task'}),'CONTENT_INVALID')
  denied(await send({...command,content:{...command.content,blocks:[{...command.content.blocks[0],provider:'mokelay.docs'}]}}),'CONTENT_INVALID')
  denied(await send({...command,content:{...command.content,blocks:[{...command.content.blocks[0],resource:{...command.content.blocks[0]!.resource,resource_id:randomUUID()}}]}}),'SERVICE_FORBIDDEN')
  denied(await send({...command,content:{...command.content,blocks:[{...command.content.blocks[0],callback:'https://example.invalid/callback'}]}}),'VALIDATION_FAILED')
  denied(await send({...command,tenant_id:f.tenant}),'VALIDATION_FAILED')
  const cookie=await send(command,randomUUID(),{cookie:'pretend-session=invalid'})
  expect(cookie.body).toMatchObject({ok:false})
  assertLarkApiData('serviceMessageIngest','incorrect transport and untrusted source cannot mint any message, receipt, event, job or audit',await f.state(),before)
})
it('MSG-M2-INGEST-004: current member status, speaking permission and source cancellation checked again on replay',async()=>{
  const f=await fixture(),command=await f.task(),key=randomUUID()
  success(await send(command,key))
  const before=await f.state()
  await db.admin`UPDATE feishu_admin.msg_conversation SET settings='{"speak":"managers"}' WHERE id=${f.cid}`
  denied(await send(command,key),'SPEAK_FORBIDDEN')
  await db.admin`UPDATE feishu_admin.msg_conversation SET settings='{"speak":"all"}' WHERE id=${f.cid}`
  await db.admin`UPDATE feishu_admin.member SET account_status='disabled' WHERE id=${f.bot}`
  denied(await send(command,key),'SERVICE_FORBIDDEN')
  await db.admin`UPDATE feishu_admin.member SET account_status='active' WHERE id=${f.bot}`
  await db.admin`UPDATE feishu_admin.task_card_delivery SET state='cancelled' WHERE conversation_id=${f.cid}`
  denied(await send(command,key),'SERVICE_FORBIDDEN')
  assertLarkApiData('serviceMessageIngest','replayed receipt cannot bypass current service permission or cancelled task delivery',await f.state(),before)
})
it('MSG-M2-INGEST-005: calendar cards contain only the registered public reference and no private title',async()=>{
  const f=await fixture('mokelay.calendar')
  const [c]=await db.admin`INSERT INTO feishu_admin.cal_calendar(public_id,tenant_id,owner_tenant_id,owner_member_id,kind,name,timezone) VALUES(${f.resource_id},${f.tenant},${f.tenant},${f.owner},'shared','Private calendar','UTC') RETURNING id`
  await db.admin`INSERT INTO feishu_admin.cal_card_delivery(public_id,tenant_id,conversation_id,calendar_id,event_key) VALUES(${randomUUID()},${f.tenant},${f.cid},${c!.id},${f.event_id})`
  const command=f.card('calendar','查看日历')
  const out=success(await send(command)), before=await f.state()
  expect(JSON.stringify([out,before])).not.toContain('Private calendar')
  expect(out).toMatchObject({content:command.content,fallback_text:'查看日历'})
  const m=before.messages[0]!
  expect(m).toMatchObject({public_id:out.id,plain_text:'查看日历',body_json:command.content})
  await db.admin`UPDATE feishu_admin.cal_calendar SET archived_at=now() WHERE id=${c!.id}`
  denied(await send(command),'SERVICE_FORBIDDEN')
  assertLarkApiData('serviceMessageIngest','archived calendar cannot be replayed through a new key',await f.state(),before)
})
it('MSG-M2-INGEST-006: doc notification is bound to the origin event and recipient; access checked on replay',async()=>{
  const f=await fixture('mokelay.docs')
  const [space]=await db.admin`INSERT INTO feishu_admin.doc_space(tenant_id,kind,name,owner_member_id) VALUES(${f.tenant},'shared','Docs test',${f.bot}) RETURNING id`
  const [managed]=await db.admin`INSERT INTO feishu_admin.managed_resource(tenant_id,kind,external_key,title,owner_member_id) VALUES(${f.tenant},'doc',${'docs:'+f.resource_id},'Private resource',${f.bot}) RETURNING id`
  const [r]=await db.admin`INSERT INTO feishu_admin.doc_resource(public_id,tenant_id,managed_resource_id,space_id,kind,title,owner_member_id) VALUES(${f.resource_id},${f.tenant},${managed!.id},${space!.id},'document','Private document',${f.bot}) RETURNING id`
  const [e]=await db.admin`INSERT INTO feishu_admin.doc_event(tenant_id,seq,resource_id,event_type,resource_version,payload) VALUES(${f.tenant},1,${r!.id},'document.created',1,'{}') RETURNING id`
  await db.admin`INSERT INTO feishu_admin.doc_notification(public_id,tenant_id,resource_id,event_id,recipient_member_id,channel,state) VALUES(${f.event_id},${f.tenant},${r!.id},${e!.id},${f.owner},'messenger','pending')`
  const command=f.card('document','查看云文档')
  denied(await send(command),'SERVICE_FORBIDDEN')
  await db.admin`INSERT INTO feishu_admin.doc_acl(tenant_id,resource_id,principal_kind,principal_tenant_id,principal_public_id,role) VALUES(${f.tenant},${r!.id},'member',${f.tenant},${f.recipient},'viewer')`
  const out=success(await send(command)), before=await f.state()
  expect(JSON.stringify([out,before])).not.toContain('Private document')
  expect(out).toMatchObject({content:command.content,fallback_text:'查看云文档'})
  expect(before.messages[0]).toMatchObject({public_id:out.id,plain_text:'查看云文档',body_json:command.content})
  await db.admin`UPDATE feishu_admin.doc_acl SET expires_at=now()-interval '1 day' WHERE resource_id=${r!.id}`
  denied(await send(command),'SERVICE_FORBIDDEN')
  assertLarkApiData('serviceMessageIngest','expired recipient ACL prevents replay with no further changes to delivery or receipts',await f.state(),before)
})


it('MSG-M2-INGEST-007: calendar occurrence and event must match one delivery record including original_key',async()=>{
  const f=await fixture('mokelay.calendar')
  const [c]=await db.admin`INSERT INTO feishu_admin.cal_calendar(public_id,tenant_id,owner_tenant_id,owner_member_id,kind,name,timezone) VALUES(${randomUUID()},${f.tenant},${f.tenant},${f.owner},'shared','Calendar','UTC') RETURNING id`
  const [e]=await db.admin`INSERT INTO feishu_admin.cal_event(public_id,tenant_id,calendar_id,organizer_tenant_id,organizer_member_id,title,description_ast,time_kind,timezone,start_at,end_at) VALUES(${f.resource_id},${f.tenant},${c!.id},${f.tenant},${f.owner},'Private event','{}','timed','UTC',now(),now()+interval '1 hour') RETURNING id`
  const occurrence_key='20261218T080000Z'
  await db.admin`INSERT INTO feishu_admin.cal_card_delivery(public_id,tenant_id,conversation_id,event_id,original_key,event_key) VALUES(${randomUUID()},${f.tenant},${f.cid},${e!.id},${occurrence_key},${f.event_id})`
  const command=f.card('event','查看日程',{occurrence_key}),before=await f.state()
  denied(await send(f.card('event','查看日程')),'SERVICE_FORBIDDEN')
  denied(await send(f.card('event','查看日程',{occurrence_key:'other'})),'SERVICE_FORBIDDEN')
  expect(await f.state()).toEqual(before)
  const out=success(await send(command)), after=await f.state()
  expect(after.messages).toHaveLength(1)
  expect(JSON.stringify([out,after])).not.toContain('Private event')
  assertLarkApiData('serviceMessageIngest','calendar event retains only a validated reference and occurrence key',after.messages[0]!.body_json,command.content)
})
it('MSG-M2-INGEST-008: a sent task-list delivery only replays when bound to the same inbox result',async()=>{
  const f=await fixture()
  const [l]=await db.admin`INSERT INTO feishu_admin.task_list(public_id,tenant_id,owner_tenant_id,owner_member_id,name) VALUES(${f.resource_id},${f.tenant},${f.tenant},${f.owner},'Private list') RETURNING id`
  await db.admin`INSERT INTO feishu_admin.task_card_delivery(public_id,tenant_id,conversation_id,list_id,event_key,state) VALUES(${randomUUID()},${f.tenant},${f.cid},${l!.id},${f.event_id},'sent')`
  const command=f.card('task_list','查看清单进展'),key=randomUUID(),before=await f.state()
  denied(await send(command,key),'IDEMPOTENCY_CONFLICT')
  expect(await f.state()).toEqual(before)
  await db.admin`UPDATE feishu_admin.task_card_delivery SET state='pending' WHERE event_key=${f.event_id}`
  const out=success(await send(command,key)),after=await f.state()
  expect(after.messages).toHaveLength(1)
  expect(after.messages[0]).toMatchObject({body_json:command.content,plain_text:command.summary})
  await db.admin`UPDATE feishu_admin.task_card_delivery SET state='sent',message_id=${after.messages[0]!.id} WHERE event_key=${f.event_id}`
  expect(success(await send(command,key))).toEqual(out)
  assertLarkApiData('serviceMessageIngest','sent source replay leaves the same list message, job, receipt and event',await f.state(),after)
})
it('MSG-M2-INGEST-009: same certificate mapped to a different tenant or a departed participant receives no delivery',async()=>{
  const f=await fixture(),command=await f.task(),before=await f.state(),other=await fixture()
  denied(await send({...command,service_member_id:other.card('task','查看任务').service_member_id}),'SERVICE_FORBIDDEN')
  vi.stubEnv('LARK_MESSENGER_SERVICE_MEMBERS_JSON',JSON.stringify([{serviceId:'messenger-test',provider:'mokelay.tasks',tenantId:f.tenant,memberId:f.bot}]))
  await db.admin`UPDATE feishu_admin.msg_participant SET state='left',left_at=now() WHERE member_id=${f.bot} AND conversation_id=${f.cid}`
  denied(await send(command),'SERVICE_FORBIDDEN')
  assertLarkApiData('serviceMessageIngest','different tenant and departed service participant cannot create an inbox or message',await f.state(),before)
})


import { DslWorker } from '../../server/utils/lark/worker'
import { MysqlWorkerDatabase } from '../../server/utils/lark/mysql-worker-database'
import { grantMessengerAdmin } from '../helpers/messenger-admin'
import { randomUUID } from 'node:crypto'
import { afterAll,beforeAll,expect,it } from 'vitest'
import type { ApplicationRelease } from 'mokelay-server-core/utils/application-release'
import { startServiceListener,closeServiceListener } from '../../server/utils/service-listener'
import { larkCandidateRelease } from '../helpers/lark-candidate-release'
import { pushRelease } from '../helpers/messenger-push-release'
import { messengerM1ErrorMap } from '../helpers/messenger-m1-release'
import { realtimeFixture, type RealtimeTestActor as Actor } from '../helpers/messenger-realtime-fixture'
import { auditedFetch,assertLarkApiData,recordLarkEvidence } from '../helpers/lark-evidence'

const ids={Preview:'a50af899-8a3d-5c2a-bbef-f66ed531509a',Apply:'9bf29b9b-0199-528c-bb27-ef9e5023abd4',Run:'14eb34d8-cc65-5da3-878b-a74524cfb338'}
const path=(name:keyof typeof ids)=>'/api/lark/'+ids[name]
const names=['Preview','Apply','Run'] as const
async function candidate(){
  if(process.env.LARK_MESSENGER_RELEASE)return pushRelease()
  const entries:ApplicationRelease['http']=names.map(name=>({uuid:ids[name],module:'messenger',method:'POST',path:path(name),
    transport:'json',errorMap:messengerM1ErrorMap,...(String(name)==='Run'?{auth:'service' as const,servicePolicy:'messenger.retention.run'}:
      {auth:'session' as const,credentialKinds:['cookie' as const]}),origin:{method:'POST',operationId:'retention'+name,
        path:'/api/messenger/v1/'+(String(name)==='Run'?'internal/retention/jobs':'admin/retention/'+name.toLowerCase())}}))
  return larkCandidateRelease(entries,Object.fromEntries(names.map(name=>[ids[name],'apis/messenger_retention_'+name.toLowerCase()+'.json'])),
    'messenger-retention-candidate',['jobs/files.gc.json'],names.flatMap(name=>['request','response'].map(k=>'contracts/messenger/retention_'+name.toLowerCase()+'.'+k+'.json')))
}
const f=realtimeFixture(false,false,candidate)
const grant=(a:Actor)=>grantMessengerAdmin(f,a,'messenger.retention.manage')
async function post(a:Actor,name:keyof typeof ids,body:object,key:string=randomUUID()) {
  const response=await auditedFetch(f.base+path(name),{method:'POST',headers:{...a.cookie,'content-type':'application/json','Idempotency-Key':key},body:JSON.stringify(body)})
  return response.json()
}
async function seed(a:Actor) {
  const sql=f.database.admin
  const[c]=await sql`INSERT INTO feishu_admin.msg_conversation(public_id,owner_tenant_id,owner_member_id,kind,name,next_seq,next_event_seq,member_limit,settings) VALUES(${randomUUID()},${a.t},${a.m},'group','Retention',10,10,100,'{}') RETURNING id`
  const[p]=await sql`INSERT INTO feishu_admin.msg_participant(public_id,conversation_id,identity_tenant_id,member_id,role,history_from_seq,joined_at,membership_version) VALUES(${randomUUID()},${c!.id},${a.t},${a.m},'owner',1,clock_timestamp(),1) RETURNING id`
  const id=randomUUID()
  const[msg]=await sql`INSERT INTO feishu_admin.msg_message(public_id,conversation_id,sender_participant_id,client_message_id,request_hash,seq,message_type,body_json,plain_text,sent_at,member_set_version,recipient_count,created_event_seq) VALUES(${id},${c!.id},${p!.id},${randomUUID()},${'a'.repeat(64)},1,'text','{"version":1,"text":"private"}','private',now()-interval '30 days',1,1,1) RETURNING id`
  return {c:String(c!.id),sender:String(p!.id),message:String(msg!.id),id}
}
const apply=(p:any)=>({preview_id:p.id,impact_hash:p.impact_hash,expected_version:p.policy_version})
it('TC-MSG-RETENTION-001: authorized preview snapshots only owned messages and replays exactly, apply publishes and consumes once',async()=>{
  const admin=await grant(await f.actor()),sql=f.database.admin
  const message=await seed(admin),other=await seed(await f.actor())
  const key=randomUUID(),body={expected_version:1,proposed_days:7}
  const preview=await post(admin,'Preview',body,key)
  expect(preview).toMatchObject({ok:true,data:{policy_version:1,proposed_days:7,affected_messages:1,affected_attachments:0,impact_hash:expect.stringMatching(/^[a-f0-9]{64}$/)}})
  const [row]=await sql.unsafe('SELECT tenant_id,actor_member_id,policy_version,proposed_days,affected_messages,affected_attachments,impact_hash,consumed_at,TIMESTAMPDIFF(SECOND,created_at,expires_at) ttl FROM feishu_admin.msg_retention_preview WHERE public_id=?',[preview.data.id])
  assertLarkApiData('retentionPreview','Owner scope, hash and 600s lifetime before confirmation',row,
    {tenant_id:admin.t,actor_member_id:admin.m,policy_version:'1',proposed_days:'7',affected_messages:'1',affected_attachments:'0',impact_hash:preview.data.impact_hash,consumed_at:null,ttl:'600'})
  expect(JSON.stringify(preview)).not.toContain('private')
  expect((await post(admin,'Preview',body,key)).data).toEqual(preview.data)
  expect(await post(admin,'Preview',{...body,proposed_days:1},key)).toMatchObject({ok:false,error:{code:'IDEMPOTENCY_CONFLICT'}})
  const commitKey=randomUUID(),published=await post(admin,'Apply',apply(preview.data),commitKey)
  expect(published).toMatchObject({ok:true,data:{version:2,retention_days:7,edit_window_seconds:86400,group_limit:500}})
  expect((await post(admin,'Apply',apply(preview.data),commitKey)).data).toEqual(published.data)
  expect(await post(admin,'Apply',apply(preview.data))).toMatchObject({ok:false,error:{code:'STALE_PREVIEW'}})
  const [proof]=await sql`SELECT p.row_version,p.retention_days,a.action,a.actor_member_id FROM feishu_admin.msg_policy p JOIN feishu_admin.msg_audit a ON p.tenant_id=a.tenant_id JOIN feishu_admin.msg_retention_preview r ON a.request_id=r.public_id WHERE p.tenant_id=${admin.t} AND r.consumed_at IS NOT NULL`
  assertLarkApiData('retentionApply','One consume, policy CAS and audit in the same transaction',proof,
    {row_version:'2',retention_days:'7',action:'retention.apply',actor_member_id:admin.m})
  const untouched=await sql`SELECT status,plain_text FROM feishu_admin.msg_message WHERE id IN (${message.message},${other.message})`
  expect(untouched).toEqual(Array(2).fill({status:'active',plain_text:'private'}))
})


let tls:Awaited<ReturnType<typeof startServiceListener>>|undefined
let serviceBase:string
beforeAll(async()=>{
  const certs=f.database.service.certs
  tls=await startServiceListener({...certs.server,ca:certs.ca,host:'127.0.0.1',port:0},[path('Run')],f.app.handler)
  serviceBase='https://127.0.0.1:'+(tls.address()as{port:number}).port
})
afterAll(async()=>{if(tls)await closeServiceListener(tls)})
async function run(body:object,key:string=randomUUID(),permission=true) {
  const service=f.database.service
  const r=await service.send(serviceBase,path('Run'),body,{signed:false,peer:permission?service.certs.retention:service.certs.files,
    headers:{'idempotency-key':key}})
  return r.body
}
async function publicId(a:Actor) {
  const [t]=await f.database.admin`SELECT public_id FROM feishu_admin.tenant WHERE id=${a.t}`
  return String(t!.public_id)
}
it('TC-MSG-RETENTION-002: mTLS queue runs bounded pages, clears revisions, pins and bodies, fences by owner, emits one tombstone per message',async()=>{
  const admin=await grant(await f.actor()),sql=f.database.admin
  const first=await seed(admin),second=await seed(admin),other=await seed(await f.actor())
  await sql`INSERT INTO feishu_admin.msg_revision(public_id,conversation_id,message_id,editor_participant_id,message_version,body_json,plain_text) VALUES(${randomUUID()},${first.c},${first.message},${first.sender},1,'{}','private')`
  await sql`INSERT INTO feishu_admin.msg_pin(public_id,conversation_id,message_id,actor_participant_id,is_top) VALUES(${randomUUID()},${first.c},${first.message},${first.sender},true)`
  const preview=await post(admin,'Preview',{expected_version:1,proposed_days:3})
  expect(preview).toMatchObject({ok:true,data:{affected_messages:2}})
  expect(await post(admin,'Apply',apply(preview.data))).toMatchObject({ok:true,data:{version:2}})
  const tenant_id=await publicId(admin),key=randomUUID(),body={tenant_id,batch_size:1}
  const result=await run(body,key)
  expect(result).toMatchObject({ok:true,data:{version:2,replayed:false}})
  const [proof]=await sql`SELECT m.status,m.body_json,m.plain_text,m.row_version,r.body_json AS revision,r.plain_text AS original_text,p.id AS pin_id,
    e.event_type,e.resource_version,e.event_seq,e.payload
    FROM feishu_admin.msg_message m JOIN feishu_admin.msg_revision r ON r.message_id=m.id
    LEFT JOIN feishu_admin.msg_pin p ON p.message_id=m.id
    JOIN feishu_admin.msg_event e ON e.conversation_id=m.conversation_id WHERE m.id=${first.message}`
  assertLarkApiData('retentionRun','Tombstone, historical revision, pin and sequenced event committed together',proof,
    {status:'expired',body_json:null,plain_text:null,row_version:'2',revision:null,original_text:null,pin_id:null,
      event_type:'message.expired',resource_version:'2',event_seq:'10',payload:{message_id:first.id}})
  const [audit]=await sql`SELECT a.details FROM feishu_admin.msg_audit a JOIN feishu_admin.msg_inbox i ON i.public_id=a.request_id WHERE i.public_id=${result.data.id}`
  expect(audit!.details).toMatchObject({service:'retention-test',version:2,expired:1,after_id:'0',next_after_id:first.message,has_more:true})
  expect(await run(body,key)).toMatchObject({ok:true,data:{...result.data,replayed:true}})
  expect(await run({...body,batch_size:2},key)).toMatchObject({ok:false,error:{code:'IDEMPOTENCY_CONFLICT'}})
  expect(await sql`SELECT status FROM feishu_admin.msg_message WHERE id IN (${second.message},${other.message})`).toEqual([{status:'active'},{status:'active'}])
  expect(await run({tenant_id,after_id:first.message})).toMatchObject({ok:true,data:{version:2,replayed:false}})
  expect(await sql`SELECT status FROM feishu_admin.msg_message WHERE id=${second.message}`).toEqual([{status:'expired'}])
  expect(await sql`SELECT status FROM feishu_admin.msg_message WHERE id=${other.message}`).toEqual([{status:'active'}])
  expect(await sql`SELECT id FROM feishu_admin.msg_event WHERE conversation_id=${first.c}`).toHaveLength(1)
  recordLarkEvidence('database',{audit,proof})
})
it('TC-MSG-RETENTION-003: expired or changed preview, foreign admin and wrong hash cannot publish or consume an existing preview',async()=>{
  const admin=await grant(await f.actor()),sql=f.database.admin,foreign=await grant(await f.actor(admin.t)),other=await grant(await f.actor())
  const body={expected_version:1,proposed_days:1},preview=await post(admin,'Preview',body)
  expect(preview).toMatchObject({ok:true,data:{affected_messages:0}})
  const stale={ok:false,error:{code:'STALE_PREVIEW'}}
  expect(await post(admin,'Apply',{...apply(preview.data),impact_hash:'f'.repeat(64)})).toMatchObject(stale)
  expect(await post(foreign,'Apply',apply(preview.data))).toMatchObject(stale)
  expect(await post(other,'Apply',apply(preview.data))).toMatchObject(stale)
  await seed(admin)
  expect(await post(admin,'Apply',apply(preview.data))).toMatchObject(stale)
  const expired=await post(admin,'Preview',body)
  await sql`UPDATE feishu_admin.msg_retention_preview SET expires_at=now() WHERE public_id=${expired.data.id}`
  expect(await post(admin,'Apply',apply(expired.data))).toMatchObject(stale)
  expect(await sql`SELECT id FROM feishu_admin.msg_retention_preview WHERE tenant_id=${admin.t} AND consumed_at IS NOT NULL`).toHaveLength(0)
  expect(await sql`SELECT id FROM feishu_admin.msg_policy WHERE tenant_id=${admin.t}`).toHaveLength(0)
  expect(await sql`SELECT id FROM feishu_admin.msg_audit WHERE tenant_id=${admin.t}`).toHaveLength(0)
})
it('TC-MSG-RETENTION-004: omitted or null days select indefinite retention, explicit message expirations remain eligible',async()=>{
  const a=await grant(await f.actor()),sql=f.database.admin,old=await seed(a),explicit=await seed(a)
  await sql`UPDATE feishu_admin.msg_message SET expires_at=now()-interval '1 day' WHERE id=${explicit.message}`
  const preview=await post(a,'Preview',{expected_version:1})
  expect(preview).toMatchObject({ok:true,data:{proposed_days:null,affected_messages:0,affected_attachments:0}})
  expect(await post(a,'Apply',apply(preview.data))).toMatchObject({ok:true,data:{retention_days:null,version:2}})
  expect(await post(a,'Preview',{expected_version:2,proposed_days:null})).toMatchObject({ok:true,data:{proposed_days:null}})
  expect(await run({tenant_id:await publicId(a)})).toMatchObject({ok:true,data:{version:2}})
  expect(await sql`SELECT status FROM feishu_admin.msg_message WHERE id IN (${old.message},${explicit.message}) ORDER BY id`).toEqual([{status:'active'},{status:'expired'}])
})


async function attachment(a:Actor,m:Awaited<ReturnType<typeof seed>>,hold:boolean) {
  const sql=f.database.admin,upload=randomUUID(),object=randomUUID(),sha='b'.repeat(64),key='lark/'+a.t+'/objects/'+object
  const[r]=await sql`INSERT INTO feishu_admin.managed_resource(tenant_id,kind,external_key,title,owner_member_id,status) VALUES(${a.t},'file',${object},'Held attachment',${a.m},'active') RETURNING id`
  const[o]=await sql`INSERT INTO feishu_admin.stored_object(tenant_id,resource_id,public_id,provider,bucket,object_key,version_key,content_type,size_bytes,sha256,original_name,scan_state,object_state,scan_version,bytes_committed_at) VALUES(${a.t},${r!.id},${object},'s3','private-files',${key},'version-1','text/plain',12,${sha},'held.txt','clean','ready',1,now()) RETURNING id`
  await sql`INSERT INTO feishu_admin.file_upload(public_id,tenant_id,stored_object_id,uploader_tenant_id,uploader_member_id,purpose,expected_sha256,expected_bytes,state,idempotency_key,request_hash,expires_at) VALUES(${upload},${a.t},${o!.id},${a.t},${a.m},'messenger',${sha},12,'ready',${randomUUID()},${sha},now()-interval '1 day')`
  const[u]=await sql`INSERT INTO feishu_admin.msg_upload(public_id,owner_tenant_id,conversation_id,uploader_participant_id,file_name,mime_type,size_bytes,sha256,storage_key,expires_at,state,media_kind) VALUES(${upload},${a.t},${m.c},${m.sender},'held.txt','text/plain',12,${sha},${key},now()-interval '1 day','attached','file') RETURNING id`
  const[b]=await sql`INSERT INTO feishu_admin.msg_attachment(public_id,owner_tenant_id,conversation_id,message_id,upload_id,stored_object_id,ordinal,state) VALUES(${randomUUID()},${a.t},${m.c},${m.message},${u!.id},${o!.id},0,'available') RETURNING public_id`
  await sql`INSERT INTO feishu_admin.file_reference(tenant_id,stored_object_id,resource_kind,resource_public_id,binding_public_id) VALUES(${a.t},${o!.id},'message',${m.id},${b!.public_id})`
  if(hold)await sql`INSERT INTO feishu_admin.retention_hold(tenant_id,resource_id,created_by_id,reason,expires_at) VALUES(${a.t},${r!.id},${a.m},'Controlled hold',now()+interval '7 days')`
  return {upload,object,binding:String(b!.public_id),objectId:String(o!.id)}
}
it('TC-MSG-RETENTION-005: reference is released, held bytes are deferred by the real Files GC Worker, independent references stay live',async()=>{
  const a=await grant(await f.actor()),sql=f.database.admin
  const m=await seed(a),held=await attachment(a,m,true),copy=await seed(a),shared=await attachment(a,copy,false)
  await sql`INSERT INTO feishu_admin.file_reference(tenant_id,stored_object_id,resource_kind,resource_public_id,binding_public_id) VALUES(${a.t},${shared.objectId},'message',${randomUUID()},${randomUUID()})`
  await sql`INSERT INTO feishu_admin.msg_forward_item(public_id,conversation_id,bundle_message_id,ordinal,source_message_public_id,source_author_label,body_json,plain_text) VALUES(${randomUUID()},${m.c},${m.message},0,${copy.id},'Sender','{}','private')`
  const p=await post(a,'Preview',{expected_version:1,proposed_days:7})
  expect(p).toMatchObject({ok:true,data:{affected_messages:2,affected_attachments:2}})
  expect(await post(a,'Apply',apply(p.data))).toMatchObject({ok:true,data:{version:2}})
  const result=await run({tenant_id:await publicId(a)})
  expect(result).toMatchObject({ok:true,data:{version:2,replayed:false}})
  expect(await sql`SELECT body_json,plain_text FROM feishu_admin.msg_forward_item WHERE bundle_message_id=${m.message}`).toEqual([{body_json:null,plain_text:null}])
  const references=await sql`SELECT a.state,r.removed_at IS NOT NULL AS removed FROM feishu_admin.msg_attachment a JOIN feishu_admin.file_reference r ON r.binding_public_id=a.public_id WHERE a.owner_tenant_id=${a.t}`
  expect(references).toEqual(Array(2).fill({state:'unavailable',removed:true}))
  expect(await sql`SELECT id FROM feishu_admin.file_reference WHERE stored_object_id=${shared.objectId} AND removed_at IS NULL`).toHaveLength(1)
  const jobs=await sql`SELECT kind,state,payload,dedupe_key FROM feishu_admin.platform_job WHERE tenant_id=${a.t}`
  expect(jobs).toEqual([{kind:'files.gc',state:'pending',payload:{object_id:held.object,scan_version:'1',candidate_key:null},dedupe_key:'retention:'+held.binding}])
  const db=await MysqlWorkerDatabase.open(f.database.workerUrl),events:any[]=[]
  const worker=new DslWorker(db,'retention-gc-test',()=>f.app.snapshot(),f.app.runtime,event=>{events.push(event);recordLarkEvidence('worker',event)})
  try {
    for(let i=0;i<12&&!events.some(e=>e.kind==='files.gc');i++)if(!await worker.runOnce())break
    expect(events).toContainEqual(expect.objectContaining({kind:'files.gc',event:'retry_scheduled'}))
    const [proof]=await sql`SELECT j.attempts,j.state,j.last_error_code,o.object_state,o.size_bytes,m.state AS upload_state FROM feishu_admin.platform_job j
        JOIN feishu_admin.stored_object o ON o.tenant_id=j.tenant_id JOIN feishu_admin.msg_upload m ON m.public_id=${held.upload}
        WHERE j.tenant_id=${a.t} AND j.kind='files.gc' AND o.public_id=${held.object}`
    expect(proof).toMatchObject({attempts:1,state:'pending',last_error_code:'FILE_GC_RETAINED',object_state:'ready',size_bytes:'12',upload_state:'attached'})
    recordLarkEvidence('database',{proof,references,jobs})
  } finally { await worker.stop();await db.end() }
})
it('TC-MSG-RETENTION-006: ordinary web, wrong certificate and unknown tenant cannot enqueue cleanup, weak authentication fails the admin check',async()=>{
  const a=await f.actor(),sql=f.database.admin,tenant_id=await publicId(a)
  expect(await post(a,'Preview',{expected_version:1,proposed_days:1})).toMatchObject({ok:false,error:{code:'ADMIN_ACCESS_DENIED'}})
  expect(await post(a,'Run',{tenant_id})).toMatchObject({ok:false,error:{code:'INVALID_SERVICE_SIGNATURE'}})
  expect(await run({tenant_id},randomUUID(),false)).toMatchObject({ok:false,error:{code:'INVALID_SERVICE_SIGNATURE'}})
  expect(await run({tenant_id:randomUUID()})).toMatchObject({ok:false,error:{code:'SERVICE_FORBIDDEN'}})
  await grant(a)
  expect(await post(a,'Preview',{expected_version:1,proposed_days:0})).toMatchObject({ok:false,error:{code:'VALIDATION_FAILED'}})
  expect(await post(a,'Preview',{expected_version:9,proposed_days:1})).toMatchObject({ok:false,error:{code:'VERSION_CONFLICT'}})
  expect(await run({tenant_id,batch_size:1001})).toMatchObject({ok:false,error:{code:'VALIDATION_FAILED'}})
  expect(await sql`SELECT id FROM feishu_admin.msg_retention_preview WHERE tenant_id=${a.t}`).toHaveLength(0)
  expect(await sql`SELECT id FROM feishu_admin.msg_audit WHERE tenant_id=${a.t}`).toHaveLength(0)
})


it('TC-MSG-RETENTION-007: audit failure rolls back both policy and cleanup, retry commits exactly once even with two concurrent callers',async()=>{
  const a=await grant(await f.actor()),sql=f.database.admin,message=await seed(a),file=await attachment(a,message,true)
  const preview=await post(a,'Preview',{expected_version:1,proposed_days:2}),applyKey=randomUUID(),runKey=randomUUID()
  const body={tenant_id:await publicId(a)}
  async function failAudit(request:()=>Promise<any>) {
    await sql.unsafe("CREATE TRIGGER retention_test_fence BEFORE INSERT ON msg_audit FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='TEST_ROLLBACK'")
    try { expect(await request()).toMatchObject({ok:false}) }
    finally { await sql.unsafe('DROP TRIGGER retention_test_fence') }
  }
  const submit=()=>post(a,'Apply',apply(preview.data),applyKey)
  await failAudit(submit)
  expect(await sql`SELECT consumed_at FROM feishu_admin.msg_retention_preview WHERE public_id=${preview.data.id}`).toEqual([{consumed_at:null}])
  expect(await sql`SELECT id FROM feishu_admin.msg_policy WHERE tenant_id=${a.t}`).toHaveLength(0)
  const published=await Promise.all([submit(),submit()])
  expect(published.map(x=>x.data?.version)).toEqual([2,2])
  const expire=()=>run(body,runKey)
  await failAudit(expire)
  const [unchanged]=await sql`SELECT m.status,m.row_version,a.state,r.removed_at FROM feishu_admin.msg_message m
       JOIN feishu_admin.msg_attachment a ON a.message_id=m.id JOIN feishu_admin.file_reference r ON r.binding_public_id=a.public_id
       WHERE m.id=${message.message} AND a.public_id=${file.binding}`
  assertLarkApiData('retentionRun','Rollback includes the owned message, attachment and Files reference',unchanged,
      {status:'active',row_version:'1',state:'available',removed_at:null})
  expect(await sql`SELECT id FROM feishu_admin.platform_job WHERE tenant_id=${a.t}`).toHaveLength(0)
  expect(await sql`SELECT id FROM feishu_admin.msg_event WHERE conversation_id=${message.c}`).toHaveLength(0)
  const results=await Promise.all([expire(),expire()])
  expect(results.map(x=>x.data?.replayed).sort()).toEqual([false,true])
  expect(results[0].data.id).toEqual(results[1].data.id)
  expect(await sql`SELECT row_version,status FROM feishu_admin.msg_message WHERE id=${message.message}`).toEqual([{row_version:'2',status:'expired'}])
  expect(await sql`SELECT id FROM feishu_admin.platform_job WHERE tenant_id=${a.t}`).toHaveLength(1)
  expect(await sql`SELECT id FROM feishu_admin.msg_event WHERE conversation_id=${message.c}`).toHaveLength(1)
  expect(await sql`SELECT action FROM feishu_admin.msg_audit WHERE tenant_id=${a.t} ORDER BY id`).toEqual([{action:'retention.apply'},{action:'retention.run'}])
})
it('TC-MSG-RETENTION-008: changing a message version invalidates the digest even at equal counts, losing permission denies cached and fresh requests',async()=>{
  const a=await grant(await f.actor()),sql=f.database.admin,m=await seed(a),key=randomUUID(),body={expected_version:1,proposed_days:7}
  const p=await post(a,'Preview',body,key)
  expect(p).toMatchObject({ok:true,data:{affected_messages:1}})
  await sql`UPDATE feishu_admin.msg_message SET row_version=row_version+1 WHERE id=${m.message}`
  expect(await post(a,'Apply',apply(p.data))).toMatchObject({ok:false,error:{code:'STALE_PREVIEW'}})
  await sql`DELETE FROM feishu_admin.admin_role_grant WHERE tenant_id=${a.t}`
  const denied=await post(a,'Preview',body,key)
  expect(denied).toMatchObject({ok:false})
  expect(await post(a,'Preview',body)).toMatchObject({ok:false,error:{code:denied.error.code}})
  expect(await sql`SELECT consumed_at FROM feishu_admin.msg_retention_preview WHERE tenant_id=${a.t}`).toEqual([{consumed_at:null}])
  expect(await sql`SELECT id FROM feishu_admin.msg_policy WHERE tenant_id=${a.t}`).toHaveLength(0)
})


import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import { mkdir,writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { createLarkApplication } from '../../server/utils/lark/application'
import { startServiceListener, closeServiceListener } from '../../server/utils/service-listener'
import { createLarkMysqlTestDatabase } from '../helpers/lark-mysql'
import { assertLarkApiData } from '../helpers/lark-evidence'
import { messengerOrganizationRelease, orgEntry } from '../helpers/messenger-organization-release'

const path=orgEntry.path, signingKey=randomBytes(32), op='organizationSync'
let db:Awaited<ReturnType<typeof createLarkMysqlTestDatabase>>, tls:Awaited<ReturnType<typeof startServiceListener>>, base:string
beforeAll(async()=>{
  db=await createLarkMysqlTestDatabase()
  const release=await messengerOrganizationRelease()
  if(process.env.LARK_EVIDENCE_DIR){
    const candidate=join(process.env.LARK_EVIDENCE_DIR,'candidate')
    await mkdir(candidate,{recursive:true})
    await writeFile(join(candidate,'manifest.json'),await release.readAsset('manifest.json'))
  }
  expect(release.manifest.http.find(entry=>entry.uuid===orgEntry.uuid)).toMatchObject({servicePolicy:orgEntry.servicePolicy,origin:orgEntry.origin})
  const app=createLarkApplication({readAsset:release.readAsset})
  await app.snapshot()
  tls=await startServiceListener({...db.service.certs.server,ca:db.service.certs.ca,host:'127.0.0.1',port:0},[path],app.handler)
  base='https://127.0.0.1:'+(tls.address() as {port:number}).port
},120000)
afterAll(async()=>{if(tls)await closeServiceListener(tls);vi.unstubAllEnvs();await db?.close()})

async function send(body:object,key:string=randomUUID(),opt:{signedBody?:object;timestamp?:number;wrongPeer?:boolean;headers?:Record<string,string>}={}){
  const timestamp=String(opt.timestamp??Math.floor(Date.now()/1000))
  const signature=createHmac('sha256',signingKey).update(['mokelay.organization-event.v1','POST',path,timestamp,key,''].join('\n'))
    .update(JSON.stringify(opt.signedBody??body)).digest('hex')
  const response=await db.service.send(base,path,body,{signed:false,peer:opt.wrongPeer?db.service.certs.messenger:db.service.certs.organization,
    headers:{'Idempotency-Key':key,'x-organization-timestamp':timestamp,'x-organization-signature':signature,...opt.headers}})
  expect(response.status).toBe(200)
  return response.body
}
const ok=(result:any)=>{
  expect(result,JSON.stringify(result)).toMatchObject({ok:true})
  return result.data
}
const reject=(result:any,code='SERVICE_FORBIDDEN')=>{
  expect(result,JSON.stringify(result)).toMatchObject({ok:false,error:{code}})
  expect(result).not.toHaveProperty('data')
}
async function tenant(){
  const [row]=await db.admin`INSERT INTO feishu_admin.tenant(code,name) VALUES(${randomUUID()},'Organization source') RETURNING id,public_id`
  return {id:String(row!.id),publicId:String(row!.public_id)}
}
async function person(tenantId:string,publicId:string){
  const [row]=await db.admin`INSERT INTO feishu_admin.member(tenant_id,public_id,display_name,account_status) VALUES(${tenantId},${publicId},'Employee','active') RETURNING id`
  await db.admin`INSERT INTO feishu_admin.tenant_account(tenant_id,member_id,status) VALUES(${tenantId},${row!.id},'active')`
  return String(row!.id)
}
async function fixture(){
  const t=await tenant(),tid=t.id,owner=await person(tid,'owner'),member=await person(tid,'member-a1')
  vi.stubEnv('LARK_MESSENGER_ORGANIZATION_SIGNERS_JSON',JSON.stringify([{serviceId:'organization-test',tenantId:tid,keyBase64:signingKey.toString('base64')}]))
  const dep=async()=>{
    const [row]=await db.admin`INSERT INTO feishu_admin.department(tenant_id,code,name) VALUES(${tid},${randomUUID()},'Group') RETURNING id,public_id`
    return {id:String(row!.id),publicId:String(row!.public_id)}
  }
  const d1=await dep(),d2=await dep()
  await db.admin`INSERT INTO feishu_admin.member_department(tenant_id,member_id,department_id) VALUES(${tid},${member},${d1.id})`
  const group=async(kind:string,did:string|null=null)=>{
    const [c]=await db.admin`INSERT INTO feishu_admin.msg_conversation(public_id,kind,owner_tenant_id,owner_member_id,governance_kind,department_id,name,next_seq,member_limit,settings,active_member_count) VALUES(${randomUUID()},'group',${tid},${owner},${kind},${did},'Test',10,500,'{"history_visible":false}',1) RETURNING id,public_id`
    const [p]=await db.admin`INSERT INTO feishu_admin.msg_participant(public_id,conversation_id,identity_tenant_id,member_id,role,joined_at,membership_version,history_from_seq) VALUES(${randomUUID()},${c!.id},${tid},${owner},'owner',now(),1,1) RETURNING id`
    await db.admin`INSERT INTO feishu_admin.msg_membership_epoch(public_id,conversation_id,participant_id,membership_version,valid_from_version,history_from_seq,unread_from_seq,joined_at) VALUES(${randomUUID()},${c!.id},${p!.id},1,1,1,1,now())`
    return String(c!.id)
  }
  const staff=await group('all_staff'),one=await group('department',d1.id),two=await group('department',d2.id),normal=await group('normal')
  const event=(event_type='member_joined',source_version=1)=>({tenant_id:t.publicId,member_id:'member-a1',department_ids:[d1.publicId],event_id:randomUUID(),event_type,source_version})
  const state=async()=>({
    participants:await db.admin`SELECT conversation_id,member_id,role,state,membership_version,history_from_seq FROM feishu_admin.msg_participant WHERE identity_tenant_id=${tid} AND member_id=${member} ORDER BY conversation_id`,
    groups:await db.admin`SELECT id,active_member_count,member_set_version,next_event_seq,owner_member_id FROM feishu_admin.msg_conversation WHERE owner_tenant_id=${tid} ORDER BY id`,
    epochs:await db.admin`SELECT e.conversation_id,e.membership_version,e.valid_from_version,e.valid_to_version,e.history_from_seq,e.unread_from_seq FROM feishu_admin.msg_membership_epoch e JOIN feishu_admin.msg_participant p ON e.participant_id=p.id WHERE p.member_id=${member} ORDER BY e.id`,
    personal:await db.admin`SELECT r.conversation_id,r.membership_version,r.unread_from_seq FROM feishu_admin.msg_personal_state r JOIN feishu_admin.msg_participant p ON r.participant_id=p.id WHERE p.member_id=${member} ORDER BY r.id`,
    projection:await db.admin`SELECT conversation_public_id,state,membership_version,last_member_event_seq FROM feishu_admin.msg_account_conversation WHERE identity_tenant_id=${tid} AND member_id=${member} ORDER BY id`,
    feed:await db.admin`SELECT discovery_seq,kind,membership_version,source_event_id FROM feishu_admin.msg_account_event WHERE identity_tenant_id=${tid} AND member_id=${member} ORDER BY discovery_seq`,
    events:await db.admin`SELECT e.public_id,e.event_seq,e.event_type,e.payload,e.conversation_id FROM feishu_admin.msg_event e JOIN feishu_admin.msg_conversation c ON e.conversation_id=c.id WHERE c.owner_tenant_id=${tid} ORDER BY e.id`,
    audit:await db.admin`SELECT details,actor_member_id,conversation_id,request_id FROM feishu_admin.msg_audit WHERE tenant_id=${tid} AND action='organizationSync' ORDER BY id`,
    receipts:await db.admin`SELECT idempotency_key,result_json,state FROM feishu_admin.msg_idempotency WHERE identity_tenant_id=${tid} ORDER BY id`,
    inbox:await db.admin`SELECT public_id,event_key,payload_hash FROM feishu_admin.msg_inbox WHERE provider='messenger.organization.sync' ORDER BY id`,
  })
  return {t,tid,owner,member,staff,one,two,normal,d1,d2,state,event}
}
it('TC-MSG-LIFECYCLE-ORG: signed mTLS delivery, exact department membership, duplicate source and request replay, changed payload conflicts',async()=>{
  const f=await fixture(),body=f.event(),key=randomUUID(),before=await f.state()
  const result=ok(await send(body,key)),after=await f.state()
  expect(after.inbox).toHaveLength(before.inbox.length+1)
  expect(result).toEqual({id:after.inbox.at(-1)?.public_id,version:1,replayed:false})
  expect(after.receipts).toEqual([{idempotency_key:key,state:'completed',result_json:{id:result.id,version:1}}])
  expect(after.audit).toHaveLength(1)
  expect(after.audit[0]).toMatchObject({actor_member_id:null,details:{service:'organization-test',groups_checked:3,resource_id:result.id}})
  const ids=[f.staff,f.one]
  assertLarkApiData(op,'only all-staff and the currently assigned department receive an initial membership',
    after.participants,ids.map(conversation_id=>({conversation_id,member_id:f.member,role:'member',state:'joined',membership_version:'1',history_from_seq:'10'})))
  expect(after.groups.map(r=>[r.id,r.active_member_count,r.member_set_version,r.next_event_seq])).toEqual(
    [f.staff,f.one,f.two,f.normal].map(id=>[id,...(ids.includes(id)?['2','2','2']:['1','1','1'])]))
  expect(after.epochs).toEqual(ids.map(conversation_id=>({conversation_id,membership_version:'1',valid_from_version:'2',valid_to_version:null,history_from_seq:'10',unread_from_seq:'10'})))
  expect(after.personal).toEqual(ids.map(conversation_id=>({conversation_id,membership_version:'1',unread_from_seq:'10'})))
  expect(after.projection.map(r=>[r.state,r.membership_version,r.last_member_event_seq])).toEqual(ids.map(()=>['joined','1','1']))
  assertLarkApiData(op,'one account discovery event references each committed membership event',
    after.feed,after.events.map((r,i)=>({discovery_seq:String(i+1),kind:'joined',membership_version:'1',source_event_id:r.public_id})))
  expect(ok(await send(body,key))).toEqual({...result,replayed:true})
  reject(await send({...body,event_type:'member_left'},key),'IDEMPOTENCY_CONFLICT')
  reject(await send({...body,event_id:randomUUID()},key),'IDEMPOTENCY_CONFLICT')
  expect(await f.state()).toEqual(after)
  expect(ok(await send(body))).toEqual({...result,replayed:true})
  const repeated=await f.state()
  expect({...repeated,receipts:after.receipts}).toEqual(after)
},60000)

it('TC-MSG-LIFECYCLE-ORG: stale, changed and out-of-order notifications only follow the current source, close epochs and renew personal state',async()=>{
  const f=await fixture(),initial=f.event()
  ok(await send(initial))
  await db.admin`UPDATE feishu_admin.member_department SET department_id=${f.d2.id} WHERE tenant_id=${f.tid} AND member_id=${f.member}`
  const stale=f.event('department_changed',10)
  ok(await send(stale))
  const changed=await f.state()
  assertLarkApiData(op,'current department links win over a stale signed department list',
    changed.participants.map(r=>[r.conversation_id,r.state,r.membership_version]),
    [[f.staff,'joined','1'],[f.one,'removed','2'],[f.two,'joined','1']])
  expect(changed.epochs[1]).toMatchObject({conversation_id:f.one,valid_from_version:'2',valid_to_version:'3'})
  expect(changed.projection.map(r=>[r.state,r.membership_version])).toEqual([['joined','1'],['removed','2'],['joined','1']])
  const older=f.event('member_left',2)
  ok(await send(older))
  expect((await f.state()).events).toEqual(changed.events)
  await db.admin`UPDATE feishu_admin.tenant_account SET status='closed',closed_at=now() WHERE member_id=${f.member} AND tenant_id=${f.tid}`
  const left=f.event('member_left',11), key=randomUUID()
  const first=ok(await send(left,key)),before=await f.state()
  expect(before.participants.every(p=>p.state==='removed')).toBe(true)
  expect(before.epochs.every(e=>e.valid_to_version==='3')).toBe(true)
  expect(before.feed).toHaveLength(6)
  expect(ok(await send(left,key))).toEqual({...first,replayed:true})
  expect(await f.state()).toEqual(before)
  await db.admin`UPDATE feishu_admin.tenant_account SET status='active',closed_at=null WHERE member_id=${f.member} AND tenant_id=${f.tid}`
  await db.admin`UPDATE feishu_admin.member SET employment_status='departed' WHERE id=${f.member}`
  ok(await send(f.event('member_joined',3)))
  expect((await f.state()).events).toEqual(before.events)
  await db.admin`UPDATE feishu_admin.member SET employment_status='active' WHERE id=${f.member}`
  await db.admin`UPDATE feishu_admin.msg_conversation SET next_seq=42 WHERE id=${f.staff}`
  ok(await send(f.event('member_joined',12)))
  const back=await f.state()
  expect(back.epochs).toHaveLength(5)
  const renewed=back.epochs.at(-2)
  expect(renewed).toMatchObject({conversation_id:f.staff,membership_version:'3',valid_from_version:'4',valid_to_version:null,unread_from_seq:'42'})
  assertLarkApiData(op,'new epoch starts at the current message boundary and personal counters match the membership',
    back.personal[0],{conversation_id:f.staff,membership_version:'3',unread_from_seq:'42'})
  expect(back.feed).toHaveLength(8)
  expect(ok(await send(left,key))).toEqual({...first,replayed:true})
  expect(await f.state()).toEqual(back)
},60000)

it('TC-MSG-LIFECYCLE-ORG: signature, certificate, freshness, tenant, account and schema are independently enforced with no write on denial',async()=>{
  const f=await fixture(),body=f.event(),key=randomUUID(),before=await f.state(),other=await tenant()
  await person(other.id,'member-a1')
  reject(await send(body,key,{wrongPeer:true}))
  reject(await send(body,key,{headers:{'x-organization-signature':'0'.repeat(64)}}))
  reject(await send(body,key,{timestamp:Math.floor(Date.now()/1000)-360}))
  reject(await send(body,key,{signedBody:{...body,member_id:'other'}}))
  reject(await send(body,key,{headers:{'Idempotency-Key':randomUUID()}}))
  reject(await send(body,key,{headers:{authorization:'Bearer invalid'}}))
  reject(await send({...body,tenant_id:other.publicId}))
  reject(await send({...body,member_id:'does-not-exist'}))
  reject(await send({...body,event_type:'unregistered'}),'VALIDATION_FAILED')
  reject(await send({...body,source_version:0}),'VALIDATION_FAILED')
  reject(await send({...body,department_ids:[f.d1.publicId,f.d1.publicId]}),'VALIDATION_FAILED')
  assertLarkApiData(op,'all rejected attempts leave the inbox, groups, participants, events and projections byte-for-byte unchanged',
    await f.state(),before)
},60000)
it('TC-MSG-LIFECYCLE-ORG: one over-capacity department rolls back earlier all-staff writes; simultaneous retries emit exactly one event each',async()=>{
  const f=await fixture(),body=f.event(),key=randomUUID()
  await db.admin`UPDATE feishu_admin.msg_conversation SET active_member_count=2,member_limit=2 WHERE id=${f.one}`
  const before=await f.state()
  reject(await send(body,key),'GROUP_FULL')
  expect(await f.state()).toEqual(before)
  await db.admin`UPDATE feishu_admin.msg_conversation SET active_member_count=1 WHERE id=${f.one}`
  const pair=(await Promise.all([send(body,key),send(body,key)])).map(ok)
  expect(pair.map(r=>r.replayed).sort()).toEqual([false,true])
  expect(pair[0].id).toBe(pair[1].id)
  const after=await f.state()
  assertLarkApiData(op,'concurrent duplicate claim has one receipt, one audit and two membership projections',
    [after.inbox.length-before.inbox.length,after.receipts.length,after.audit.length,after.feed.length,after.events.length],[1,1,1,2,2])
},60000)

it('TC-MSG-LIFECYCLE-ORG: removal of the staff owner selects an eligible successor, with no partial transfer when a successor is missing',async()=>{
  const f=await fixture()
  await db.admin`UPDATE feishu_admin.member SET employment_status='departed' WHERE id=${f.owner}`
  const departure={...f.event('member_left',2),member_id:'owner',department_ids:[]}
  const before=await f.state()
  reject(await send(departure),'OFFBOARDING_NO_GROUP_SUCCESSOR')
  expect(await f.state()).toEqual(before)
  await db.admin`INSERT INTO feishu_admin.member_department(tenant_id,member_id,department_id) VALUES(${f.tid},${f.member},${f.d2.id})`
  ok(await send(f.event()))
  ok(await send(departure))
  const after=await f.state()
  assertLarkApiData(op,'all organizational groups transfer to an active joined participant, ordinary groups retain their previous owner',
    after.groups.map(r=>[r.id,r.owner_member_id,r.active_member_count]),[[f.staff,f.member,'1'],[f.one,f.member,'1'],[f.two,f.member,'1'],[f.normal,f.owner,'1']])
  expect(after.participants.map(p=>p.role)).toEqual(['owner','owner','owner'])
  expect(after.events.filter(e=>e.event_type==='conversation.changed')).toHaveLength(3)
},60000)

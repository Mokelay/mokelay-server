import { messengerFetch } from '../helpers/messenger-documented'
import { hkdfSync, createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createServer, type Server } from 'node:http'
import { createApp, createRouter, toNodeListener } from 'h3'
import { beforeAll, afterAll, it, expect } from 'vitest'
import { executeDatasourceTransaction } from 'mokelay-server-core/utils/db'
import { createLarkApplication } from '../../server/utils/lark/application'
import { createLarkMysqlTestDatabase } from '../helpers/lark-mysql'
import { endpoint, messengerGroupRelease, type GroupOperation } from '../helpers/messenger-group-release'
import { recordLarkEvidence, assertLarkApiData } from '../helpers/lark-evidence'

const lookup = randomBytes(32), csrf = randomBytes(32)
const saved:Record<string,string|undefined> = {}
let db:Awaited<ReturnType<typeof createLarkMysqlTestDatabase>>, server:Server, base:string
let failBeforeCommit = false
beforeAll(async () => {
  db = await createLarkMysqlTestDatabase()
  const vars = {
    LARK_AUTH_LOOKUP_KEY_B64:lookup.toString('base64'), LARK_AUTH_CSRF_KEY_B64:csrf.toString('base64'),
    LARK_AUTH_NATIVE_AUTHORIZE_URL:'https://auth.test/authorize',
    LARK_AUTH_NATIVE_CLIENTS:JSON.stringify([{client_id:'host.ios',platform:'ios',redirect_uris:['https://native.test/callback']}]),
    LARK_ORGANIZATION_CURSOR_KEY_B64:randomBytes(32).toString('base64'),
    LARK_ORGANIZATION_FIELD_KEY_B64:randomBytes(32).toString('base64'),
    LARK_MESSENGER_INVITE_KEY_B64:randomBytes(32).toString('base64'),
    LARK_MESSENGER_CURSOR_KEY_B64:randomBytes(32).toString('base64'),
  }
  for (const [k,v] of Object.entries(vars)) { saved[k]=process.env[k];process.env[k]=v }
  saved.LARK_PUBLIC_ORIGINS=process.env.LARK_PUBLIC_ORIGINS
  const release = await messengerGroupRelease()
  if (process.env.LARK_EVIDENCE_DIR) {
    const directory=join(process.env.LARK_EVIDENCE_DIR,'candidate')
    await mkdir(directory,{recursive:true})
    await writeFile(join(directory,'manifest.json'),await release.readAsset('manifest.json'))
  }
  const app = createLarkApplication({readAsset:release.readAsset, runtime:{
    executeTransaction: (datasource, callback, options) => executeDatasourceTransaction(datasource, async execute => {
      const result = await callback(execute)
      if (failBeforeCommit && result && typeof result === 'object' && 'id' in result) {
        failBeforeCommit = false
        throw Error('Group fault before commit')
      }
      return result
    },options),
  }})
  await app.snapshot()
  const h3 = createApp(), router = createRouter()
  router.use('/api/lark/:apiJsonUuid',app.handler)
  h3.use(router)
  server = createServer(toNodeListener(h3))
  await new Promise<void>((done,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',done)})
  base = 'http://127.0.0.1:'+(server.address() as {port:number}).port
  process.env.LARK_PUBLIC_ORIGINS=base
},120000)
afterAll(async () => {
  if (server) { server.closeAllConnections();await new Promise<void>(done => server.close(()=>done())) }
  await db?.close()
  for (const [k,v] of Object.entries(saved)) if (v===undefined) delete process.env[k];else process.env[k]=v
})

async function member(tenant:string,name='Messenger member'){

 const[m]=await db.admin`INSERT INTO feishu_admin.member(tenant_id,public_id,display_name,account_status) VALUES(${tenant},${randomUUID()},${name},'active') RETURNING id,public_id`
 const[a]=await db.admin`INSERT INTO feishu_admin.tenant_account(tenant_id,member_id,status) VALUES(${tenant},${m!.id},'active') RETURNING id`
 await db.admin`INSERT INTO feishu_admin.tenant_account_credential(tenant_id,tenant_account_id,kind,credential_key,status,verifier,enabled_at) VALUES(${tenant},${a!.id},'password',${randomUUID()},'enabled','synthetic-proven-password',now())`
 const[t]=await db.admin`SELECT public_id FROM feishu_admin.tenant WHERE id=${tenant}`
 return{tenant,tenantPublic:String(t!.public_id),member:String(m!.id),memberPublic:String(m!.public_id),account:String(a!.id),name}
}
async function person(tenant?:string,name='Actor'){
 if(!tenant){const[t]=await db.admin`INSERT INTO feishu_admin.tenant(code,name) VALUES(${randomUUID()},'Messenger Group') RETURNING id`;tenant=String(t!.id)}
 const p=await member(tenant,name),browserSecret=randomBytes(32).toString('base64url'),secret=randomBytes(32).toString('base64url'),access='nat_'+randomBytes(32).toString('base64url')
 const[b]=await db.admin`INSERT INTO feishu_admin.browser_session(binding_hash,display_name,expires_at) VALUES(${createHash('sha256').update(browserSecret).digest('hex')},'Group browser',now()+interval '1 day') RETURNING id`
 const[s]=await db.admin`INSERT INTO feishu_admin.login_session(tenant_id,member_id,tenant_account_id,browser_session_id,token_hash,auth_method,expires_at,token_family_id,auth_version,auth_level,auth_time,absolute_expires_at,idle_expires_at) VALUES(${tenant},${p.member},${p.account},${b!.id},${createHash('sha256').update(secret).digest('hex')},'password',now()+interval '1 hour',${randomUUID()},1,'single',now(),now()+interval '1 day',now()+interval '1 hour') RETURNING id,public_id`
 const[d]=await db.admin`INSERT INTO feishu_admin.managed_device(tenant_id,member_id,device_key,platform) VALUES(${tenant},${p.member},${randomUUID()},'ios') RETURNING id`
 const[n]=await db.admin`INSERT INTO feishu_admin.login_session(tenant_id,member_id,tenant_account_id,device_id,client_kind,native_client_id,token_hash,auth_method,expires_at,token_family_id,auth_version,auth_level,auth_time,absolute_expires_at,idle_expires_at) VALUES(${tenant},${p.member},${p.account},${d!.id},'ios','host.ios',${randomUUID()},'password',now()+interval '1 hour',${randomUUID()},1,'single',now(),now()+interval '1 day',now()+interval '1 hour') RETURNING id,public_id`
 await db.admin`INSERT INTO feishu_admin.native_access_token(tenant_id,session_id,token_hash,auth_version,audience,expires_at) VALUES(${tenant},${n!.id},${createHmac('sha256',lookup).update('lark.auth.native.access.v1:'+access).digest('base64url')},1,'mokelay.workspace',now()+interval '5 minutes')`
 return{...p,session:String(s!.id),sessionPublic:String(s!.public_id),native:String(n!.id),nativePublic:String(n!.public_id),cookie:{cookie:'__Host-auth_browser='+browserSecret+'; __Host-auth_'+s!.public_id+'='+secret,'x-account-context':String(s!.public_id),'x-csrf-token':createHmac('sha256',csrf).update('lark.auth.csrf.v1:'+browserSecret).digest('base64url'),origin:base},bearer:{authorization:'Bearer '+access}}
}
type Person=Awaited<ReturnType<typeof person>>
type Body = Record<string,unknown>
async function request(actor:Person, operation:GroupOperation, value:Body={}, key:string=randomUUID(), native=false) {
  const method = operation==='memberList'||operation==='groupSettingsGet' ? 'GET':'POST'
  const headers = { ...(native ? actor.bearer:actor.cookie), 'content-type':'application/json',
    ...(method==='GET'?{}:{'Idempotency-Key':key}) }
  const path=endpoint(operation)
  const query=method==='GET'?new URLSearchParams(Object.entries(value).map(([k,v])=>[k,String(v)])):new URLSearchParams()
  const res=await messengerFetch(base+path+(query.size?'?'+query:''),{method,headers,...(method==='POST'?{body:JSON.stringify(value)}:{})})
  const body=await res.json()
  recordLarkEvidence('http',{operationId:operation,request:{method,path,headers,query:Object.fromEntries(query),body:method==='POST'?value:undefined},
    response:{status:res.status,headers:Object.fromEntries(res.headers),body:operation==='inviteCreate' && body.data?.join_url ? {...body,data:{...body.data,join_url:'[REDACTED]'}} : body}})
  expect(res.status).toBe(200)
  return body
}
function ok(result:any) {
  expect(result,JSON.stringify(result)).toMatchObject({ok:true})
  return result.data
}
function denied(result:any, code:string) {
  expect(result,JSON.stringify(result)).toMatchObject({ok:false,error:{code}})
  expect(result).not.toHaveProperty('data')
}
async function snapshot() {
  const result: Record<string,string> = {}
  for (const key of ['conversation','participant','membership_epoch','account_sync_state','account_event','account_conversation','invite','join_request','personal_state','event','audit','label','label_conversation','idempotency']) {
    const rows=await db.admin.unsafe('SELECT * FROM feishu_admin.msg_'+key+' ORDER BY id',[])
    result[key]=createHash('sha256').update(JSON.stringify(rows)).digest('hex')
  }
  recordLarkEvidence('database',{assertion:'hash of every row, ordered by internal id',tables:result})
  return result
}

async function group(a:Person, ...members:Person[]) {
  const c=ok(await request(a,'groupCreate',{name:'Group governance',member_ids:members.map(m=>({tenant_id:m.tenantPublic,member_id:m.memberPublic}))}))
  const [row]=await db.admin`SELECT id,row_version FROM feishu_admin.msg_conversation WHERE public_id=${c.id}`
  const participants=await db.admin`SELECT id,public_id,member_id,role,state,history_from_seq,membership_version,row_version FROM feishu_admin.msg_participant WHERE conversation_id=${row!.id} ORDER BY id`
  const participant=(actor:Person)=>participants.find(r=>r.member_id===actor.member)!
  return {id:String(row!.id),publicId:String(c.id),version:Number(row!.row_version),participant,participants}
}
async function fixture(){
  const a=await person(), b=await person(a.tenant,'Admin'), c=await person(a.tenant,'Member')
  const g=await group(a,b,c), A=g.participant(a), B=g.participant(b), C=g.participant(c)
  return {a,b,c,g,A,B,C,base:{conversation_id:g.publicId}}
}
type Group=Awaited<ReturnType<typeof group>>
const eventLog=(g:Group)=>db.admin`SELECT event_type,event_seq,payload,resource_version FROM feishu_admin.msg_event WHERE conversation_id=${g.id} ORDER BY event_seq DESC`
const role=(g:Group,p:any,role='admin')=>({conversation_id:g.publicId,participant_id:p.public_id,role,expected_version:Number(p.row_version)})
const people=(g:Group)=>db.admin`SELECT public_id,member_id,role,state,history_from_seq,membership_version,row_version FROM feishu_admin.msg_participant WHERE conversation_id=${g.id} ORDER BY id`
function projected(row:any,actor:Person) {
  return {id:row.public_id,identity:{tenant_id:actor.tenantPublic,member_id:actor.memberPublic,display_name:actor.name},
    role:row.role,state:row.state,history_from_seq:row.history_from_seq,membership_version:Number(row.membership_version),version:Number(row.row_version)}
}

it('TC-MSG-GROUP-ROLES member list is authorized, paginated and role CAS does not change epochs',async()=>{
  const {a,b,c,g,A,B,C,base}=await fixture(), before=await snapshot()
  const first=ok(await request(b,'memberList',{...base,limit:2}))
  expect(first.items).toHaveLength(2)
  expect(typeof first.next_cursor).toBe('string')
  const second=ok(await request(b,'memberList',{...base,limit:2,cursor:first.next_cursor}))
  expect(second.next_cursor).toBeNull()
  const expected=[projected(A,a),projected(B,b),projected(C,c)]
  assertLarkApiData('memberList','authorized public identities and independent row and membership versions',
      [...first.items,...second.items],g.participants.slice().reverse().map(p=>expected.find(v=>v.id===p.public_id)))
  denied(await request(c,'memberList',{...base,limit:2,cursor:first.next_cursor}),'CURSOR_INVALID')
  denied(await request(b,'memberList',{...base,limit:2,cursor:first.next_cursor},randomUUID(),true),'CURSOR_INVALID')
  denied(await request(b,'memberList',{...base,limit:101}),'VALIDATION_FAILED')
  denied(await request(b,'memberRoleUpdate',role(g,C)),'ROLE_FORBIDDEN')
  denied(await request(a,'memberRoleUpdate',role(g,A)),'ROLE_FORBIDDEN')
  denied(await request(a,'memberRoleUpdate',role(g,B,'owner')),'VALIDATION_FAILED')
  expect(await snapshot()).toEqual(before)
  const key=randomUUID(), cmd=role(g,B), result=ok(await request(a,'memberRoleUpdate',cmd,key,true))
  const changed=(await people(g)).find(r=>r.member_id===b.member)
  expect(changed).toMatchObject({role:'admin',row_version:'2',membership_version:B.membership_version})
  assertLarkApiData('memberRoleUpdate','actor sees role and CAS values from the locked target',result,projected(changed,b))
  const [event]=await eventLog(g)
  expect(event).toMatchObject({event_type:'member.changed',resource_version:'2',payload:{participant_id:B.public_id,role:'admin',state:'joined',reason:'role_updated'}})
  const after=await snapshot()
  expect(ok(await request(a,'memberRoleUpdate',cmd,key))).toEqual(result)
  denied(await request(a,'memberRoleUpdate',{...cmd,role:'member'},key),'IDEMPOTENCY_CONFLICT')
  denied(await request(a,'memberRoleUpdate',{...cmd,role:'member'}),'VERSION_CONFLICT')
  expect(await snapshot()).toEqual(after)
  expect(ok(await request(a,'memberRoleUpdate',{...cmd,expected_version:2,role:'member'}))).toMatchObject({version:3,role:'member',membership_version:1})
},60000)

it('TC-MSG-GROUP-OWNER transfer preserves a unique owner and the prior owner immediately loses management privileges',async()=>{
  const {a,b,c,g,A,B,C,base}=await fixture()
  const body={...base,target_participant_id:B.public_id,expected_version:g.version}, key=randomUUID()
  denied(await request(c,'ownerTransfer',body),'ROLE_FORBIDDEN')
  denied(await request(a,'ownerTransfer',{...body,target_participant_id:A.public_id}),'ROLE_FORBIDDEN')
  denied(await request(a,'ownerTransfer',{...body,expected_version:99}),'VERSION_CONFLICT')
  const result=ok(await request(a,'ownerTransfer',body,key))
  const [metadata]=await db.admin`SELECT owner_tenant_id,owner_member_id,row_version FROM feishu_admin.msg_conversation WHERE id=${g.id}`
  assertLarkApiData('ownerTransfer','the group and two role records agree with the new authority',
    {metadata,roles:(await people(g)).map(p=>({id:p.public_id,role:p.role}))},
    {metadata:{owner_tenant_id:a.tenant,owner_member_id:b.member,row_version:String(g.version+1)},
     roles:g.participants.map(p=>({id:p.public_id,role:p.member_id===b.member?'owner':'member'}))})
  expect(result).toMatchObject({id:g.publicId,status:'active',version:g.version+1,capabilities:{can_manage:false}})
  expect(ok(await request(a,'ownerTransfer',body,key))).toEqual(result)
  denied(await request(a,'memberRoleUpdate',role(g,C)),'ROLE_FORBIDDEN')
  expect(ok(await request(b,'memberRoleUpdate',role(g,C)))).toMatchObject({role:'admin'})
},60000)


async function verifyExit(op:'groupLeave'|'memberRemove',g:Group,p:any,state:'left'|'removed') {
  const [event]=await eventLog(g)
  const [status]=await db.admin`SELECT state,role,membership_version,left_at IS NOT NULL AS gone,row_version FROM feishu_admin.msg_participant WHERE id=${p.id}`
  const [meta]=await db.admin`SELECT active_member_count,member_set_version FROM feishu_admin.msg_conversation WHERE id=${g.id}`
  const [epoch]=await db.admin`SELECT valid_to_version,left_at IS NOT NULL AS closed FROM feishu_admin.msg_membership_epoch WHERE conversation_id=${g.id} AND participant_id=${p.id}`
  const [projection]=await db.admin`SELECT state,membership_version,last_member_event_seq FROM feishu_admin.msg_account_conversation WHERE conversation_public_id=${g.publicId} AND member_id=${p.member_id}`
  const [discovery]=await db.admin`SELECT kind,membership_version FROM feishu_admin.msg_account_event WHERE conversation_public_id=${g.publicId} AND member_id=${p.member_id} ORDER BY discovery_seq DESC LIMIT 1`
  expect(event).toMatchObject({event_type:'member.changed',payload:{participant_id:p.public_id,membership_version:'2',state}})
  expect(Number(meta!.active_member_count)).toBe(g.participants.length-1)
  assertLarkApiData(op,'same transaction closes the epoch and updates actor discovery, projection and group log',
     {status:{...status,gone:Number(status!.gone)},epoch:{...epoch,closed:Number(epoch!.closed)},projection,discovery},
     {status:{state,role:'member',membership_version:'2',gone:1,row_version:'2'},
      epoch:{valid_to_version:meta!.member_set_version,closed:1},projection:{state,membership_version:'2',last_member_event_seq:event!.event_seq},
      discovery:{kind:state,membership_version:'2'}})
}

it('TC-MSG-GROUP-REMOVE delegated admin can remove a member but cannot touch the owner',async()=>{
  const {a,b,c,g,A,B,C,base}=await fixture()
  const body={...base,participant_id:C.public_id,expected_version:1}, key=randomUUID()
  denied(await request(b,'memberRemove',body),'ROLE_FORBIDDEN')
  ok(await request(a,'memberRoleUpdate',role(g,B)))
  denied(await request(b,'memberRemove',{...body,participant_id:A.public_id}),'ROLE_FORBIDDEN')
  denied(await request(b,'memberRemove',{...body,expected_version:42}),'VERSION_CONFLICT')
  const cursor=ok(await request(a,'memberList',{...base,limit:2})).next_cursor
  const result=ok(await request(b,'memberRemove',body,key))
  expect(result).toEqual({id:C.public_id,version:2,replayed:false})
  await verifyExit('memberRemove',g,C,'removed')
  const after=await snapshot()
  expect(ok(await request(b,'memberRemove',body,key))).toEqual({...result,replayed:true})
  denied(await request(c,'memberList',base),'NOT_FOUND')
  denied(await request(a,'memberList',{...base,limit:2,cursor}),'CURSOR_INVALID')
  expect(await snapshot()).toEqual(after)
},60000)

it('TC-MSG-GROUP-LEAVE a former participant can recover only its own previous mutation receipt',async()=>{
  const {a,b,g,B,base}=await fixture(),key=randomUUID()
  denied(await request(a,'groupLeave',base),'ROLE_FORBIDDEN')
  const result=ok(await request(b,'groupLeave',base,key,true))
  expect(result).toEqual({id:g.publicId,version:g.version+1,replayed:false})
  await verifyExit('groupLeave',g,B,'left')
  const after=await snapshot()
  expect(ok(await request(b,'groupLeave',base,key))).toEqual({...result,replayed:true})
  denied(await request(b,'groupLeave',base),'NOT_FOUND')
  denied(await request(b,'memberList',base),'NOT_FOUND')
  expect(await snapshot()).toEqual(after)
},60000)

it('TC-MSG-GROUP-DISSOLVE revokes usable invites, closes pending joins, keeps history and denies later writes',async()=>{
  const {a,b,c,g,A,B,base}=await fixture(), other=await member(a.tenant), key=randomUUID()
  const [invite]=await db.admin`INSERT INTO feishu_admin.msg_invite(public_id,conversation_id,inviter_participant_id,token_hash,expires_at,max_uses,used_count) VALUES(${randomUUID()},${g.id},${A.id},${randomBytes(32).toString('hex')},now()+interval '1 day',1,0) RETURNING id`
  await db.admin`INSERT INTO feishu_admin.msg_join_request(public_id,conversation_id,invite_id,identity_tenant_id,member_id) VALUES(${randomUUID()},${g.id},${invite!.id},${a.tenant},${other.member})`
  const cmd={...base,expected_version:g.version}
  denied(await request(c,'groupDissolve',cmd),'ROLE_FORBIDDEN')
  denied(await request(a,'groupDissolve',{...cmd,expected_version:999}),'VERSION_CONFLICT')
  const before=await people(g), result=ok(await request(a,'groupDissolve',cmd,key))
  expect(result).toMatchObject({id:g.publicId,status:'dissolved',version:g.version+1,capabilities:{can_manage:false,can_send:false}})
  const [metadata]=await db.admin`SELECT status,dissolved_at IS NOT NULL AS finished,row_version FROM feishu_admin.msg_conversation WHERE id=${g.id}`
  const [inviteAfter]=await db.admin`SELECT state,row_version FROM feishu_admin.msg_invite WHERE id=${invite!.id}`
  const [requestAfter]=await db.admin`SELECT state,row_version FROM feishu_admin.msg_join_request WHERE invite_id=${invite!.id}`
  assertLarkApiData('groupDissolve','conversation, invitations and open requests changed atomically without deleting members',
    {metadata:{...metadata,finished:Number(metadata!.finished)},inviteAfter,requestAfter,members:await people(g)},
    {metadata:{status:'dissolved',finished:1,row_version:String(g.version+1)},inviteAfter:{state:'revoked',row_version:'2'},requestAfter:{state:'expired',row_version:'2'},members:before})
  const after=await snapshot()
  expect(ok(await request(a,'groupDissolve',cmd,key))).toEqual(result)
  expect(ok(await request(b,'memberList',base)).items).toHaveLength(3)
  denied(await request(a,'memberRoleUpdate',role(g,B)),'FORBIDDEN')
  denied(await request(b,'groupLeave',base),'FORBIDDEN')
  expect(await snapshot()).toEqual(after)
},60000)


it('TC-MSG-GROUP-EXTERNAL scoped projection follows the member tenant but cannot transfer ownership across tenants',async()=>{
  const a=await person(), b=await person(undefined,'External')
  await db.admin`INSERT INTO feishu_admin.ct_pair(public_id,left_tenant_id,left_member_id,right_tenant_id,right_member_id,state,connected_at) VALUES(${randomUUID()},${a.tenant},${a.member},${b.tenant},${b.member},'connected',now())`
  const g=await group(a,b), B=g.participant(b), body={conversation_id:g.publicId}
  const listed=ok(await request(b,'memberList',body))
  expect(listed.items).toContainEqual(projected(g.participant(a),a))
  denied(await request(a,'ownerTransfer',{...body,expected_version:g.version,target_participant_id:B.public_id}),'FORBIDDEN')
  ok(await request(b,'groupLeave',body))
  await verifyExit('groupLeave',g,B,'left')
  denied(await request(b,'memberList',body),'NOT_FOUND')
  const h=await group(a,b), H=h.participant(b)
  ok(await request(a,'memberRemove',{conversation_id:h.publicId,participant_id:H.public_id,expected_version:1}))
  await verifyExit('memberRemove',h,H,'removed')
  const [projection]=await db.admin`SELECT identity_tenant_id,state FROM feishu_admin.msg_account_conversation WHERE member_id=${b.member} AND conversation_public_id=${h.publicId}`
  assertLarkApiData('memberRemove','cross-tenant removal is projected under the removed actor tenant',projection,{identity_tenant_id:b.tenant,state:'removed'})
},60000)

it('TC-MSG-GROUP-SYSTEM no hand dissolution of managed groups and current department policy governs leave',async()=>{
  const {a,b,g,base}=await fixture()
  await db.admin`UPDATE feishu_admin.msg_conversation SET governance_kind='all_staff' WHERE id=${g.id}`
  denied(await request(b,'groupLeave',base),'FORBIDDEN')
  denied(await request(a,'groupDissolve',{...base,expected_version:g.version}),'FORBIDDEN')
  const [department]=await db.admin`INSERT INTO feishu_admin.department(tenant_id,code,name) VALUES(${a.tenant},${randomUUID()},'Test department') RETURNING id`
  await db.admin`UPDATE feishu_admin.msg_conversation SET governance_kind='department',department_id=${department!.id} WHERE id=${g.id}`
  await db.admin`INSERT INTO feishu_admin.msg_policy(public_id,tenant_id,edit_window_seconds,recall_window_seconds,group_limit,department_leave_allowed) VALUES(${randomUUID()},${a.tenant},86400,86400,5000,false) ON CONFLICT(tenant_id) DO UPDATE SET department_leave_allowed=false`
  const before=await snapshot()
  denied(await request(b,'groupLeave',base),'FORBIDDEN')
  denied(await request(a,'groupDissolve',{...base,expected_version:g.version}),'FORBIDDEN')
  expect(await snapshot()).toEqual(before)
  await db.admin`UPDATE feishu_admin.msg_policy SET department_leave_allowed=true WHERE tenant_id=${a.tenant}`
  ok(await request(b,'groupLeave',base))
  await verifyExit('groupLeave',g,g.participant(b),'left')
},60000)

it('TC-MSG-GROUP-ATOMIC role, projection, event and receipt roll back after injected failure; only one competing owner wins',async()=>{
  const {a,b,c,g,B,C,base}=await fixture()
  for(const [op,body] of [
    ['memberRemove',{...base,participant_id:B.public_id,expected_version:1}],
    ['ownerTransfer',{...base,target_participant_id:B.public_id,expected_version:g.version}],
    ['groupDissolve',{...base,expected_version:g.version}],
  ] as const) {
    const before=await snapshot()
    failBeforeCommit=true
    expect((await request(a,op,body)).ok).toBe(false)
    expect(failBeforeCommit).toBe(false)
    assertLarkApiData(op,'all affected MySQL tables unchanged after pre-commit failure',await snapshot(),before)
  }
  const requests=[B,C].map(p=>request(a,'ownerTransfer',{...base,target_participant_id:p.public_id,expected_version:g.version}))
  const settled=await Promise.all(requests)
  expect(settled.filter(v=>v.ok)).toHaveLength(1)
  denied(settled.find(v=>!v.ok),'ROLE_FORBIDDEN')
  const winner=settled[0].ok?b:c
  const [current]=await db.admin`SELECT owner_member_id FROM feishu_admin.msg_conversation WHERE id=${g.id}`
  const owners=(await people(g)).filter(x=>x.role==='owner')
  assertLarkApiData('ownerTransfer','one and only one winning participant matches the owner pointer',
     {current,roles:owners.map(o=>o.member_id),events:(await eventLog(g)).filter(x=>x.event_type==='group.owner_transferred').length},
     {current:{owner_member_id:winner.member},roles:[winner.member],events:1})
},60000)


it('TC-MSG-SETTINGS exact settings, CAS, permission refresh and all pre-existing history windows',async()=>{
  const {a,b,c,g,B,base}=await fixture()
  const [stored]=await db.admin`SELECT settings,row_version FROM feishu_admin.msg_conversation WHERE id=${g.id}`
  const settings=ok(await request(c,'groupSettingsGet',base))
  assertLarkApiData('groupSettingsGet','current conversation CAS supersedes the stored initial default',settings,{...stored!.settings,version:Number(stored!.row_version)})
  const old=await people(g), cmd={...base,expected_version:g.version,settings:{...settings,mode:'topic',history_visible:false,edit_info:'managers',speak:'owner',join_approval:true}},key=randomUUID()
  denied(await request(b,'groupSettingsUpdate',cmd),'FORBIDDEN')
  denied(await request(a,'groupSettingsUpdate',{...cmd,settings:{...cmd.settings,other:true}}),'VALIDATION_FAILED')
  denied(await request(a,'groupSettingsUpdate',{...cmd,settings:{...cmd.settings,version:99}}),'VERSION_CONFLICT')
  const result=ok(await request(a,'groupSettingsUpdate',cmd,key))
  expect(result).toEqual({...cmd.settings,version:g.version+1})
  const [updated]=await db.admin`SELECT settings,mode,row_version FROM feishu_admin.msg_conversation WHERE id=${g.id}`
  assertLarkApiData('groupSettingsUpdate','settings and displayed mode changed together, history windows preserved',
    {updated,members:await people(g)},{updated:{settings:{...result,description:''},mode:'topic',row_version:String(g.version+1)},members:old})
  expect((await eventLog(g))[0]).toMatchObject({event_type:'group.settings_updated',resource_version:String(g.version+1)})
  const after=await snapshot()
  expect(ok(await request(a,'groupSettingsUpdate',cmd,key,true))).toEqual(result)
  denied(await request(a,'groupSettingsUpdate',cmd),'VERSION_CONFLICT')
  denied(await request(b,'groupUpdate',{...base,expected_version:g.version+1,name:'not allowed'}),'FORBIDDEN')
  expect(await snapshot()).toEqual(after)
  ok(await request(a,'memberRoleUpdate',role(g,B)))
  const current=ok(await request(b,'groupSettingsGet',base))
  expect(current.version).toBe(g.version+2)
  expect(ok(await request(b,'groupSettingsUpdate',{...base,expected_version:current.version,settings:{...current,mode:'dialogue'}}))).toMatchObject({mode:'dialogue',version:g.version+3})
},60000)

it('TC-MSG-SETTINGS-UPDATE one system message, one event and one fanout on concurrent idempotent group changes',async()=>{
  const {a,b,g,base}=await fixture(), key=randomUUID()
  const body={...base,name:'  讨论组 🚀  ',description:'说明',expected_version:g.version}
  const before=await snapshot()
  for (const invalid of [{name:'   '},{name:'x'.repeat(101)},{description:'X'.repeat(1001)}]) denied(await request(a,'groupUpdate',{...body,...invalid}),'VALIDATION_FAILED')
  denied(await request(a,'groupUpdate',{...body,expected_version:99}),'VERSION_CONFLICT')
  expect(await snapshot()).toEqual(before)
  const replies=await Promise.all([request(b,'groupUpdate',body,key),request(b,'groupUpdate',body,key,true)])
  expect(ok(replies[0])).toEqual(ok(replies[1]))
  expect(replies[0].data).toMatchObject({name:'讨论组 🚀',version:g.version+1,last_seq:'1'})
  const [groupRow]=await db.admin`SELECT name,settings,next_seq,row_version FROM feishu_admin.msg_conversation WHERE id=${g.id}`
  expect(groupRow).toMatchObject({name:'讨论组 🚀',settings:{description:'说明'},next_seq:'2',row_version:String(g.version+1)})
  const rows=await db.admin`SELECT m.message_type,m.sender_participant_id,m.plain_text,e.event_type,e.event_seq,m.created_event_seq,j.kind,j.state FROM feishu_admin.msg_message m JOIN feishu_admin.msg_event e ON e.message_id=m.id JOIN feishu_admin.platform_job j ON j.source_event_id=e.public_id WHERE m.conversation_id=${g.id}`
  assertLarkApiData('groupUpdate','one system notification posted by the authenticated actor, job originates in that event',rows,
    [{message_type:'system',sender_participant_id:g.participant(b).id,plain_text:'群资料已更新，群名称为「讨论组 🚀」。',event_type:'message.created',
      event_seq:rows[0]!.event_seq,created_event_seq:rows[0]!.event_seq,kind:'messenger.notification',state:'pending'}])
  const settings=ok(await request(a,'groupSettingsGet',base))
  expect(settings).not.toHaveProperty('description')
  ok(await request(a,'groupSettingsUpdate',{...base,settings,expected_version:settings.version}))
  ok(await request(a,'groupUpdate',{...base,expected_version:settings.version+1,name:'new name'}))
  const [preserved]=await db.admin`SELECT settings FROM feishu_admin.msg_conversation WHERE id=${g.id}`
  expect(preserved!.settings.description).toBe(body.description)
},60000)

it('TC-MSG-SETTINGS-POLICY directory visibility requires owner tenant policy and all-staff groups remain unchanged',async()=>{
  const {a,g,base}=await fixture()
  const settings=ok(await request(a,'groupSettingsGet',base))
  const cmd={...base,settings:{...settings,searchable:true},expected_version:settings.version}
  denied(await request(a,'groupSettingsUpdate',cmd),'FORBIDDEN')
  await db.admin`INSERT INTO feishu_admin.msg_policy(public_id,tenant_id,edit_window_seconds,recall_window_seconds,group_limit,public_group_allowed) VALUES(${randomUUID()},${a.tenant},86400,86400,5000,true) ON CONFLICT(tenant_id) DO UPDATE SET public_group_allowed=true`
  await db.admin`UPDATE feishu_admin.msg_conversation SET governance_kind='all_staff' WHERE id=${g.id}`
  denied(await request(a,'groupSettingsUpdate',cmd),'FORBIDDEN')
  await db.admin`UPDATE feishu_admin.msg_conversation SET governance_kind='normal' WHERE id=${g.id}`
  expect(ok(await request(a,'groupSettingsUpdate',cmd))).toMatchObject({searchable:true})
},60000)


function tokenOf(invite:any) {
  if(typeof invite?.join_url!=='string'||!invite.join_url.startsWith('/messenger/join#invite_token=v1.')) throw new Error('Missing sealed invite URL')
  return String(invite.join_url.split('=')[1])
}
const target=(actor:Person)=>({target_tenant_id:actor.tenantPublic,target_member_id:actor.memberPublic})
const applyBody=(invite:any)=>({invite_token:tokenOf(invite)})
const decision=(request:any,decision='approve')=>({join_id:request.id,expected_version:request.version,decision})
async function enableApproval(owner:Person,base:Body,history=true) {
  const settings=ok(await request(owner,'groupSettingsGet',base))
  return ok(await request(owner,'groupSettingsUpdate',{...base,expected_version:settings.version,settings:{...settings,join_approval:true,history_visible:history}}))
}
async function assertJoined(actor:Person,g:Group,response:any,op:'joinApply'|'joinDecide') {
  const [entry]=await db.admin`SELECT r.state,r.row_version,i.used_count,p.public_id,p.membership_version,p.history_from_seq,e.history_from_seq AS epoch_start,e.valid_from_version,c.member_set_version,s.unread_from_seq,c.next_seq,q.state AS projection FROM feishu_admin.msg_join_request r
    JOIN feishu_admin.msg_invite i ON i.id=r.invite_id
    JOIN feishu_admin.msg_conversation c ON c.id=r.conversation_id
    JOIN feishu_admin.msg_participant p ON p.conversation_id=c.id AND p.member_id=r.member_id AND p.identity_tenant_id=r.identity_tenant_id
    JOIN feishu_admin.msg_membership_epoch e ON e.participant_id=p.id AND e.membership_version=p.membership_version
    JOIN feishu_admin.msg_personal_state s ON s.participant_id=p.id AND s.membership_version=p.membership_version
    JOIN feishu_admin.msg_account_conversation q ON q.conversation_public_id=c.public_id AND q.identity_tenant_id=p.identity_tenant_id AND q.member_id=p.member_id
    WHERE r.public_id=${response.id} AND r.identity_tenant_id=${actor.tenant} AND r.member_id=${actor.member} AND c.id=${g.id} AND p.state='joined' AND e.left_at IS NULL`
  expect(entry).toBeDefined()
  assertLarkApiData(op,'the application, single use, active epoch, personal state and discovery agree with the committed membership',
    entry,{state:'joined',row_version:String(response.version),used_count:'1',public_id:entry!.public_id,membership_version:entry!.membership_version,
      history_from_seq:entry!.history_from_seq,epoch_start:entry!.history_from_seq,valid_from_version:entry!.member_set_version,member_set_version:entry!.member_set_version,
      unread_from_seq:entry!.next_seq,next_seq:entry!.next_seq,projection:'joined'})
  const list=ok(await request(actor,'memberList',{conversation_id:g.publicId}))
  expect(list.items).toContainEqual(expect.objectContaining({id:entry!.public_id,identity:{tenant_id:actor.tenantPublic,member_id:actor.memberPublic,display_name:actor.name}}))
  return entry!
}

it('TC-MSG-INVITE-TARGET one-time URL, MAC-only storage, exact 7-day expiry and matching identity only',async()=>{
  const {a,g,base}=await fixture(), guest=await person(a.tenant,'Guest'), other=await person(a.tenant,'Other')
  const body={...base,...target(guest)},key=randomUUID(),inv=ok(await request(a,'inviteCreate',body,key,true))
  const token=tokenOf(inv)
  const [row]=await db.admin`SELECT token_hash,created_at,expires_at,state,used_count,max_uses,target_member_id,target_tenant_id FROM feishu_admin.msg_invite WHERE public_id=${inv.id} AND conversation_id=${g.id}`
  const lookupKey=hkdfSync('sha256',Buffer.from(process.env.LARK_MESSENGER_INVITE_KEY_B64!,'base64'),'mokelay.messenger.invite.v1','lark.messenger.invite.lookup',32)
  const matches=row!.token_hash===createHmac('sha256',Buffer.from(lookupKey)).update(token).digest('hex')
  assertLarkApiData('inviteCreate','MAC bytes, exact expiry, one remaining use and immutable target',
    {matches,ttl:new Date(row!.expires_at).getTime()-new Date(row!.created_at).getTime(),target:[row!.target_tenant_id,row!.target_member_id],uses:[row!.used_count,row!.max_uses],state:row!.state},
    {matches:true,ttl:604800000,target:[guest.tenant,guest.member],uses:['0','1'],state:'active'})
  const [receipt]=await db.admin`SELECT result_json FROM feishu_admin.msg_idempotency WHERE operation_id='inviteCreate' AND idempotency_key=${key}`
  expect(Object.keys(receipt!.result_json).sort()).toEqual(['id','operation','resource_id','version'])
  expect(ok(await request(a,'inviteCreate',body,key))).toEqual({id:inv.id,expires_at:inv.expires_at,state:'active'})
  const before=await snapshot()
  denied(await request(other,'joinApply',{invite_token:token}),'INVITE_UNAVAILABLE')
  denied(await request(guest,'joinApply',{invite_token:token+'A'}),'INVITE_UNAVAILABLE')
  denied(await request(a,'inviteCreate',{...base,target_member_id:guest.memberPublic}),'VALIDATION_FAILED')
  expect(await snapshot()).toEqual(before)
  const applyKey=randomUUID(),result=ok(await request(guest,'joinApply',{invite_token:token},applyKey))
  expect(result).toMatchObject({state:'joined'})
  await assertJoined(guest,g,result,'joinApply')
  const after=await snapshot()
  expect(ok(await request(guest,'joinApply',{invite_token:token},applyKey,true))).toEqual(result)
  expect(await snapshot()).toEqual(after)
},90000)

it('TC-MSG-INVITE-APPROVE pending does not occupy capacity; one reviewer, one consumed use, current history window only',async()=>{
  const {a,b,g,base}=await fixture(), guest=await person(a.tenant,'Applicant')
  const settings=await enableApproval(a,base,false)
  ok(await request(a,'groupUpdate',{...base,name:'before approval',expected_version:settings.version}))
  const inv=ok(await request(a,'inviteCreate',base))
  const pending=ok(await request(guest,'joinApply',applyBody(inv)))
  expect(pending).toMatchObject({state:'pending',version:1})
  const [facts]=await db.admin`SELECT i.used_count,r.state,c.active_member_count FROM feishu_admin.msg_join_request r JOIN feishu_admin.msg_invite i ON i.id=r.invite_id JOIN feishu_admin.msg_conversation c ON c.id=r.conversation_id WHERE r.public_id=${pending.id}`
  assertLarkApiData('joinApply','pending request reserves no seat and does not consume the invite',facts,{state:'pending',used_count:'0',active_member_count:'3'})
  denied(await request(b,'joinDecide',decision(pending)),'ROLE_FORBIDDEN')
  denied(await request(a,'joinDecide',{...decision(pending),expected_version:10}),'VERSION_CONFLICT')
  const key=randomUUID(),approved=ok(await request(a,'joinDecide',decision(pending),key))
  expect(approved).toEqual({id:pending.id,state:'joined',version:3})
  const entry=await assertJoined(guest,g,approved,'joinDecide')
  expect(entry.history_from_seq).toBe('2')
  expect(ok(await request(a,'joinDecide',decision(pending),key))).toEqual(approved)
  expect(ok(await request(a,'joinDecide',decision(pending)))).toEqual(approved)
  denied(await request(a,'joinDecide',decision(pending,'reject')),'VERSION_CONFLICT')
  const [count]=await db.admin`SELECT COUNT(*) AS n FROM feishu_admin.msg_participant WHERE member_id=${guest.member} AND conversation_id=${g.id}`
  expect(Number(count!.n)).toBe(1)
},90000)

it('TC-MSG-INVITE-REVOKE non-creators are denied, pending applications expire without affecting active participants',async()=>{
  const {a,b,c,g,base}=await fixture(),guest=await person(a.tenant,'Guest')
  await enableApproval(a,base)
  const invite=ok(await request(b,'inviteCreate',base))
  const pending=ok(await request(guest,'joinApply',applyBody(invite)))
  const revoke={invite_id:invite.id},key=randomUUID(),before=await people(g)
  denied(await request(c,'inviteRevoke',revoke),'FORBIDDEN')
  const changed=ok(await request(b,'inviteRevoke',revoke,key))
  expect(changed).toEqual({id:invite.id,version:2,replayed:false})
  expect(ok(await request(b,'inviteRevoke',revoke,key))).toEqual({...changed,replayed:true})
  const [status]=await db.admin`SELECT i.state,i.row_version,i.used_count,r.state AS application FROM feishu_admin.msg_invite i JOIN feishu_admin.msg_join_request r ON r.invite_id=i.id WHERE i.public_id=${invite.id}`
  assertLarkApiData('inviteRevoke','pending applicant expired and every active participant remains', {status,members:await people(g)},{status:{state:'revoked',row_version:'2',used_count:'0',application:'expired'},members:before})
  denied(await request(a,'joinDecide',decision(pending)),'INVITE_UNAVAILABLE')
  denied(await request(guest,'joinApply',applyBody(invite)),'INVITE_UNAVAILABLE')
},90000)


it('TC-MSG-INVITE-EXTERNAL encrypted routing authorizes just the target and projects to its own tenant',async()=>{
  const a=await person(), b=await person(a.tenant,'Group peer'), guest=await person(undefined,'External applicant')
  await db.admin`INSERT INTO feishu_admin.ct_pair(public_id,left_tenant_id,left_member_id,right_tenant_id,right_member_id,state,connected_at) VALUES(${randomUUID()},${a.tenant},${a.member},${guest.tenant},${guest.member},'connected',now())`
  const g=await group(a,b), base={conversation_id:g.publicId}
  denied(await request(guest,'memberList',base),'NOT_FOUND')
  const invite=ok(await request(a,'inviteCreate',{...base,...target(guest)}))
  const joined=ok(await request(guest,'joinApply',applyBody(invite)))
  expect(joined.state).toBe('joined')
  const initial=await assertJoined(guest,g,joined,'joinApply')
  expect(initial.membership_version).toBe('1')
  ok(await request(guest,'groupLeave',base))
  denied(await request(guest,'joinApply',applyBody(invite)),'INVITE_UNAVAILABLE')
  const approval=await enableApproval(a,base,false)
  expect(approval.history_visible).toBe(false)
  const second=ok(await request(a,'inviteCreate',{...base,...target(guest)}))
  const pending=ok(await request(guest,'joinApply',applyBody(second)))
  expect(pending.state).toBe('pending')
  const approved=ok(await request(a,'joinDecide',decision(pending)))
  const rejoined=await assertJoined(guest,g,approved,'joinDecide')
  expect(rejoined.membership_version).toBe('3')
  expect(rejoined.public_id).toBe(initial.public_id)
  const epochs=await db.admin`SELECT e.membership_version, e.valid_to_version IS NULL AS active FROM feishu_admin.msg_membership_epoch e JOIN feishu_admin.msg_participant p ON e.participant_id=p.id WHERE p.public_id=${rejoined.public_id} ORDER BY e.membership_version`
  assertLarkApiData('joinDecide','rejoining an external group preserves the old closed epoch and opens exactly one new epoch',
    epochs.map(e=>[e.membership_version,Number(e.active)]),[['1',0],['3',1]])
},90000)

it('TC-MSG-INVITE-RACE a single-use general link cannot overfill the group or survive expiry',async()=>{
  const {a,g,base}=await fixture(), guest=await person(a.tenant,'G1'),other=await person(a.tenant,'G2')
  const invite=ok(await request(a,'inviteCreate',base))
  await db.admin`UPDATE feishu_admin.msg_conversation SET member_limit=active_member_count WHERE id=${g.id}`
  const full=await snapshot()
  denied(await request(guest,'joinApply',applyBody(invite)),'GROUP_FULL')
  expect(await snapshot()).toEqual(full)
  await db.admin`UPDATE feishu_admin.msg_conversation SET member_limit=active_member_count+1 WHERE id=${g.id}`
  const results=await Promise.all([request(guest,'joinApply',applyBody(invite)), request(other,'joinApply',applyBody(invite))])
  expect(results.filter(result=>result.ok)).toHaveLength(1)
  denied(results.find(result=>!result.ok),'INVITE_UNAVAILABLE')
  const [status]=await db.admin`SELECT c.active_member_count,i.used_count FROM feishu_admin.msg_conversation c JOIN feishu_admin.msg_invite i ON c.id=i.conversation_id WHERE i.public_id=${invite.id}`
  assertLarkApiData('joinApply','two contenders for the final seat and only one use consumed',status,{active_member_count:'4',used_count:'1'})
  const winner=results[0].ok?guest:other, loser=results[0].ok?other:guest
  ok(await request(a,'inviteRevoke',{invite_id:invite.id}))
  expect(ok(await request(winner,'memberList',base)).items).toHaveLength(4)
  const expired=ok(await request(a,'inviteCreate',base))
  await db.admin`UPDATE feishu_admin.msg_invite SET expires_at=now()-interval '1 second' WHERE public_id=${expired.id}`
  const before=await snapshot()
  denied(await request(loser,'joinApply',applyBody(expired)),'INVITE_UNAVAILABLE')
  expect(await snapshot()).toEqual(before)
},90000)

it('TC-MSG-INVITE-ROLLBACK rejection, account deactivation and owner transaction failure leave no partial admission',async()=>{
  const {a,g,base}=await fixture(), guest=await person(a.tenant,'Inactive candidate')
  await enableApproval(a,base)
  const inv=ok(await request(a,'inviteCreate',base)),pending=ok(await request(guest,'joinApply',applyBody(inv)))
  await db.admin`UPDATE feishu_admin.member SET account_status='disabled' WHERE id=${guest.member}`
  const before=await snapshot()
  denied(await request(a,'joinDecide',decision(pending)),'NOT_FOUND')
  expect(await snapshot()).toEqual(before)
  await db.admin`UPDATE feishu_admin.member SET account_status='active' WHERE id=${guest.member}`
  failBeforeCommit=true
  expect((await request(a,'joinDecide',decision(pending))).ok).toBe(false)
  expect(failBeforeCommit).toBe(false)
  assertLarkApiData('joinDecide','failure after registration rolls back the seat, invitation use, discovery, membership and audit',await snapshot(),before)
  const rejected=ok(await request(a,'joinDecide',decision(pending,'reject')))
  expect(rejected).toEqual({id:pending.id,state:'rejected',version:2})
  const [result]=await db.admin`SELECT r.state,i.used_count,c.active_member_count FROM feishu_admin.msg_join_request r JOIN feishu_admin.msg_invite i ON r.invite_id=i.id JOIN feishu_admin.msg_conversation c ON c.id=r.conversation_id WHERE c.id=${g.id} AND r.public_id=${pending.id}`
  assertLarkApiData('joinDecide','rejection consumes neither membership nor an invitation use',result,{state:'rejected',used_count:'0',active_member_count:'3'})
},90000)


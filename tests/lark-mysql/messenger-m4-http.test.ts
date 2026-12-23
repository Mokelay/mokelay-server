import { messengerFetch } from '../helpers/messenger-documented'
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createServer, type Server } from 'node:http'
import { createApp, createRouter, toNodeListener } from 'h3'
import { beforeAll, afterAll, it, expect } from 'vitest'
import { executeDatasourceTransaction } from 'mokelay-server-core/utils/db'
import { createLarkApplication } from '../../server/utils/lark/application'
import { createLarkMysqlTestDatabase } from '../helpers/lark-mysql'
import { endpoint, messengerM4Release, type M4Operation } from '../helpers/messenger-m4-release'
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
    LARK_MESSENGER_CURSOR_KEY_B64:randomBytes(32).toString('base64'),
  }
  for (const [k,v] of Object.entries(vars)) { saved[k]=process.env[k];process.env[k]=v }
  saved.LARK_PUBLIC_ORIGINS=process.env.LARK_PUBLIC_ORIGINS
  const release = await messengerM4Release()
  if (process.env.LARK_EVIDENCE_DIR) {
    const directory=join(process.env.LARK_EVIDENCE_DIR,'candidate')
    await mkdir(directory,{recursive:true})
    await writeFile(join(directory,'manifest.json'),await release.readAsset('manifest.json'))
  }
  const app = createLarkApplication({readAsset:release.readAsset, runtime:{
    executeTransaction: (datasource, callback, options) => executeDatasourceTransaction(datasource, async execute => {
      const result = await callback(execute)
      if (failBeforeCommit && result && typeof result === 'object' && 'replayed' in result) {
        failBeforeCommit = false
        throw Error('M4 fault before commit')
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
 if(!tenant){const[t]=await db.admin`INSERT INTO feishu_admin.tenant(code,name) VALUES(${randomUUID()},'Messenger M4') RETURNING id`;tenant=String(t!.id)}
 const p=await member(tenant,name),browserSecret=randomBytes(32).toString('base64url'),secret=randomBytes(32).toString('base64url'),access='nat_'+randomBytes(32).toString('base64url')
 const[b]=await db.admin`INSERT INTO feishu_admin.browser_session(binding_hash,display_name,expires_at) VALUES(${createHash('sha256').update(browserSecret).digest('hex')},'M4 browser',now()+interval '1 day') RETURNING id`
 const[s]=await db.admin`INSERT INTO feishu_admin.login_session(tenant_id,member_id,tenant_account_id,browser_session_id,token_hash,auth_method,expires_at,token_family_id,auth_version,auth_level,auth_time,absolute_expires_at,idle_expires_at) VALUES(${tenant},${p.member},${p.account},${b!.id},${createHash('sha256').update(secret).digest('hex')},'password',now()+interval '1 hour',${randomUUID()},1,'single',now(),now()+interval '1 day',now()+interval '1 hour') RETURNING id,public_id`
 const[d]=await db.admin`INSERT INTO feishu_admin.managed_device(tenant_id,member_id,device_key,platform) VALUES(${tenant},${p.member},${randomUUID()},'ios') RETURNING id`
 const[n]=await db.admin`INSERT INTO feishu_admin.login_session(tenant_id,member_id,tenant_account_id,device_id,client_kind,native_client_id,token_hash,auth_method,expires_at,token_family_id,auth_version,auth_level,auth_time,absolute_expires_at,idle_expires_at) VALUES(${tenant},${p.member},${p.account},${d!.id},'ios','host.ios',${randomUUID()},'password',now()+interval '1 hour',${randomUUID()},1,'single',now(),now()+interval '1 day',now()+interval '1 hour') RETURNING id,public_id`
 await db.admin`INSERT INTO feishu_admin.native_access_token(tenant_id,session_id,token_hash,auth_version,audience,expires_at) VALUES(${tenant},${n!.id},${createHmac('sha256',lookup).update('lark.auth.native.access.v1:'+access).digest('base64url')},1,'mokelay.workspace',now()+interval '5 minutes')`
 return{...p,session:String(s!.id),sessionPublic:String(s!.public_id),native:String(n!.id),nativePublic:String(n!.public_id),cookie:{cookie:'__Host-auth_browser='+browserSecret+'; __Host-auth_'+s!.public_id+'='+secret,'x-account-context':String(s!.public_id),'x-csrf-token':createHmac('sha256',csrf).update('lark.auth.csrf.v1:'+browserSecret).digest('base64url'),origin:base},bearer:{authorization:'Bearer '+access}}
}
type Person=Awaited<ReturnType<typeof person>>
type Body = Record<string,unknown>
async function request(actor:Person, operation:M4Operation, value:Body={}, key:string=randomUUID(), native=false) {
  const method = operation==='labelList'||operation==='pinList' ? 'GET':'POST'
  const headers = { ...(native ? actor.bearer:actor.cookie), 'content-type':'application/json',
    ...(method==='GET'?{}:{'Idempotency-Key':key}) }
  const path=endpoint(operation)
  const query=method==='GET'?new URLSearchParams(Object.entries(value).map(([k,v])=>[k,String(v)])):new URLSearchParams()
  const res=await messengerFetch(base+path+(query.size?'?'+query:''),{method,headers,...(method==='POST'?{body:JSON.stringify(value)}:{})})
  const body=await res.json()
  recordLarkEvidence('http',{operationId:operation,request:{method,path,headers,query:Object.fromEntries(query),body:method==='POST'?value:undefined},
    response:{status:res.status,headers:Object.fromEntries(res.headers),body}})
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
async function group(a:Person, b:Person) {
  const g=ok(await request(a,'groupCreate',{name:'Personal organization',member_ids:[{tenant_id:b.tenantPublic,member_id:b.memberPublic}]}))
  const [c]=await db.admin`SELECT id,public_id,member_set_version,next_event_seq FROM feishu_admin.msg_conversation WHERE public_id=${g.id}`
  const [pa]=await db.admin`SELECT id FROM feishu_admin.msg_participant WHERE conversation_id=${c!.id} AND member_id=${a.member}`
  const [pb]=await db.admin`SELECT id FROM feishu_admin.msg_participant WHERE conversation_id=${c!.id} AND member_id=${b.member}`
  return {id:String(c!.id),publicId:String(c!.public_id),sender:String(pa!.id),reader:String(pb!.id),version:String(c!.member_set_version),seq:String(c!.next_event_seq)}
}
async function message(g:Awaited<ReturnType<typeof group>>) {
  const id=randomUUID()
  const [msg]=await db.admin`INSERT INTO feishu_admin.msg_message(public_id,conversation_id,sender_participant_id,client_message_id,request_hash,seq,message_type,body_json,plain_text,sent_at,member_set_version,recipient_count,created_event_seq) VALUES(${id},${g.id},${g.sender},${randomUUID()},${'a'.repeat(64)},1,'text','{"schema_version":1,"blocks":[]}','private body',now(),${g.version},1,${g.seq}) RETURNING id`
  await db.admin`UPDATE feishu_admin.msg_conversation SET next_seq=2,next_event_seq=next_event_seq+1 WHERE id=${g.id}`
  return {id,internal:String(msg!.id)}
}
const state = async (g:Awaited<ReturnType<typeof group>>) => db.admin`SELECT participant_id,row_version,pinned,muted,marked,manual_unread,completed,last_read_seq,unread_count FROM feishu_admin.msg_personal_state WHERE conversation_id=${g.id} ORDER BY participant_id`
async function snapshot() {
  const result: Record<string,string> = {}
  for (const key of ['conversation','message','mark','hidden','reaction','thread_follow','pin','personal_state','event','audit','label','label_conversation','idempotency']) {
    const rows=await db.admin.unsafe('SELECT * FROM feishu_admin.msg_'+key+' ORDER BY id',[])
    result[key]=createHash('sha256').update(JSON.stringify(rows)).digest('hex')
  }
  recordLarkEvidence('database',{assertion:'hash of every row, ordered by internal id',tables:result})
  return result
}
const flags = {pinned:true,muted:true,marked:true,manual_unread:true,completed:true}
it('TC-MSG-ORGANIZE-PERSONAL preferences preserve false and omitted fields, exact read state, actor isolation and replay',async()=>{
  const a=await person(), b=await person(a.tenant,'B'), groupRow=await group(a,b)
  const before=await state(groupRow), key=randomUUID()
  const body={conversation_id:groupRow.publicId,expected_version:1,...flags}
  const data=ok(await request(b,'personalStateUpdate',body,key,true))
  expect(data).toEqual({id:groupRow.publicId,version:2,replayed:false})
  const after=await state(groupRow)
  assertLarkApiData('personalStateUpdate','only the current participant changed and read counters were preserved',
    after,before.map(row=>row.participant_id===groupRow.reader?{...row,...flags,row_version:'2'}:row))
  const events=await db.admin`SELECT event_type,event_seq,resource_version,payload FROM feishu_admin.msg_event WHERE conversation_id=${groupRow.id} AND event_type='personal.updated'`
  assertLarkApiData('personalStateUpdate','only a member-bound reference was emitted for the same membership epoch',events,
    [{event_type:'personal.updated',event_seq:groupRow.seq,resource_version:'2',
      payload:{schema_version:1,audience:'member',identity_tenant_id:b.tenant,member_id:b.member,membership_version:'1',resource_id:groupRow.publicId}}])
  const committed=await snapshot()
  expect(ok(await request(b,'personalStateUpdate',body,key))).toEqual({...data,replayed:true})
  denied(await request(b,'personalStateUpdate',{...body,muted:false},key),'IDEMPOTENCY_CONFLICT')
  denied(await request(b,'personalStateUpdate',body),'VERSION_CONFLICT')
  expect(await snapshot()).toEqual(committed)
  const change=ok(await request(b,'personalStateUpdate',{conversation_id:groupRow.publicId,expected_version:2,pinned:false}))
  expect(change.version).toBe(3)
  assertLarkApiData('personalStateUpdate','explicit false does not overwrite omitted fields',await state(groupRow),
    after.map(row=>row.participant_id===groupRow.reader?{...row,pinned:false,row_version:'3'}:row))
},30000)

it('TC-MSG-ORGANIZE-PERSONAL markPut and markDelete preserve peer marks and the entire original message',async()=>{
  const a=await person(), b=await person(a.tenant,'B'), g=await group(a,b), msg=await message(g)
  const [source]=await db.admin`SELECT * FROM feishu_admin.msg_message WHERE id=${msg.internal}`
  const body={message_id:msg.id}, key=randomUUID()
  const data=ok(await request(b,'markPut',body,key))
  const marks=()=>db.admin`SELECT participant_id,conversation_id,message_id,row_version FROM feishu_admin.msg_mark WHERE message_id=${msg.internal} ORDER BY id`
  const first=await marks()
  assertLarkApiData('markPut','one private relation to the exact visible message; version is the committed event sequence',first,
    [{participant_id:g.reader,conversation_id:g.id,message_id:msg.internal,row_version:String(Number(g.seq)+1)}])
  expect(data).toEqual({id:msg.id,version:Number(first[0]!.row_version),replayed:false})
  const committed=await snapshot()
  expect(ok(await request(b,'markPut',body,key,true))).toEqual({...data,replayed:true})
  expect(await snapshot()).toEqual(committed)
  const ids = () => db.admin`SELECT payload FROM feishu_admin.msg_event WHERE conversation_id=${g.id} AND event_type='mark.updated' ORDER BY event_seq`
  expect(ok(await request(b,'markPut',body))).toEqual(data)
  expect(await ids()).toHaveLength(1)
  ok(await request(a,'markPut',body))
  const key2=randomUUID()
  const removed=ok(await request(b,'markDelete',body,key2,true))
  expect(removed).toEqual({id:msg.id,version:data.version+2,replayed:false})
  const after=await snapshot()
  expect(ok(await request(b,'markDelete',body,key2))).toEqual({...removed,replayed:true})
  expect(await snapshot()).toEqual(after)
  assertLarkApiData('markDelete','only the current actor mark was removed; neither message nor peer mark was deleted',
    {marks:await marks(),message:await db.admin`SELECT * FROM feishu_admin.msg_message WHERE id=${msg.internal}`},
    {marks:[{participant_id:g.sender,conversation_id:g.id,message_id:msg.internal,row_version:String(data.version+1)}],message:[source]})
  const rows=await ids()
  expect(rows).toHaveLength(3)
  expect(rows.map(x=>(x.payload as any).member_id)).toEqual([b.member,a.member,b.member])
  expect(JSON.stringify(rows)).not.toContain('private body')
  denied(await request(b,'markDelete',body),'NOT_FOUND')
  expect(await snapshot()).toEqual(after)
},30000)

it('TC-MSG-LABEL-ASSIGN private labels normalize, filter current membership, unassign, and delete without clearing conversations',async()=>{
  const a=await person(), b=await person(a.tenant,'B'), g=await group(a,b), g2=await group(a,b), msg=await message(g)
  const name='项目 😁', key=randomUUID()
  const created=ok(await request(b,'labelCreate',{name:'   '+name+'  '},key))
  const labels=()=>db.admin`SELECT public_id,name,identity_tenant_id,member_id,row_version FROM feishu_admin.msg_label WHERE identity_tenant_id=${b.tenant} AND member_id=${b.member} ORDER BY id`
  assertLarkApiData('labelCreate','normalized Unicode label bound to exact verified actor',await labels(),
    [{public_id:created.id,name,identity_tenant_id:b.tenant,member_id:b.member,row_version:'1'}])
  expect(created).toEqual({id:expect.any(String),name,conversation_ids:[]})
  const bind={label_id:created.id,conversation_id:g.publicId,assigned:true}
  const added=ok(await request(b,'labelAssign',bind,randomUUID(),true))
  expect(added).toEqual({id:created.id,version:2,replayed:false})
  expect(ok(await request(b,'labelAssign',bind))).toEqual(added)
  const bind2={...bind,conversation_id:g2.publicId}
  ok(await request(b,'labelAssign',bind2))
  const links=()=>db.admin`SELECT c.public_id FROM feishu_admin.msg_label_conversation m JOIN feishu_admin.msg_label l ON l.id=m.label_id JOIN feishu_admin.msg_conversation c ON c.id=m.conversation_id WHERE l.public_id=${created.id} ORDER BY c.id`
  assertLarkApiData('labelAssign','exact number and targets of owner label links after duplicate insert',await links(),[{public_id:g.publicId},{public_id:g2.publicId}])
  const beforeList=await snapshot()
  const list=ok(await request(b,'labelList',{},randomUUID(),true))
  assertLarkApiData('labelList','readable conversation list matches current owner links and label rows',list,
    [{id:(await labels())[0]!.public_id,name:(await labels())[0]!.name,conversation_ids:(await links()).map(x=>x.public_id)}])
  expect(ok(await request(a,'labelList'))).toEqual([])
  expect(ok(await request(b,'labelCreate',{name},key))).toEqual(list[0])
  denied(await request(a,'labelAssign',bind),'NOT_FOUND')
  denied(await request(a,'labelDelete',{label_id:created.id}),'NOT_FOUND')
  expect(await snapshot()).toEqual(beforeList)
  ok(await request(b,'labelAssign',{...bind,assigned:false}))
  assertLarkApiData('labelAssign','one selected association removed',await links(),[{public_id:g2.publicId}])
  await db.admin`UPDATE feishu_admin.msg_participant SET state='removed',left_at=now(),membership_version=membership_version+1 WHERE id=${g2.reader}`
  const revoked=await snapshot()
  assertLarkApiData('labelList','revoked membership no longer projects the still-present relation',ok(await request(b,'labelList')),[created])
  denied(await request(b,'labelAssign',bind2),'NOT_FOUND')
  expect(await snapshot()).toEqual(revoked)
  const del=randomUUID(), deleted=ok(await request(b,'labelDelete',{label_id:created.id},del,true))
  expect(deleted).toEqual({id:created.id,version:5,replayed:false})
  const gone=await snapshot()
  expect(ok(await request(b,'labelDelete',{label_id:created.id},del))).toEqual({...deleted,replayed:true})
  denied(await request(b,'labelCreate',{name},key),'NOT_FOUND')
  expect(await snapshot()).toEqual(gone)
  assertLarkApiData('labelDelete','parent and links gone; original message and conversation hashes unchanged',
    {labels:await labels(),links:await links(),message:gone.message,conversation:gone.conversation},
    {labels:[],links:[],message:revoked.message,conversation:revoked.conversation})
  expect(msg.id).toBeTruthy()
},30000)


it('TC-MSG-LABEL-DUPLICATE trim, 30 code points, concurrent 20-label cap and per-member isolation',async()=>{
  const a=await person(), b=await person(a.tenant,'Peer')
  const boundary='🧭'.repeat(30)
  const start=await snapshot()
  for(const value of ['   ',boundary+'x']) denied(await request(a,'labelCreate',{name:value}),'VALIDATION_FAILED')
  expect(await snapshot()).toEqual(start)
  const key=randomUUID()
  const items=await Promise.all([request(a,'labelCreate',{name:boundary},key),request(a,'labelCreate',{name:' '+boundary+' '},key,true)])
  const created=ok(items[0]);expect(ok(items[1])).toEqual(created)
  expect(created.name).toBe(boundary)
  const independent=ok(await request(b,'labelCreate',{name:boundary},key))
  expect(independent.id).not.toBe(created.id)
  const before=await snapshot()
  denied(await request(a,'labelCreate',{name:boundary}),'LABEL_EXISTS')
  denied(await request(a,'labelCreate',{name:'another'},key),'IDEMPOTENCY_CONFLICT')
  expect(await snapshot()).toEqual(before)
  for(let n=1;n<19;n++)await db.admin`INSERT INTO feishu_admin.msg_label(public_id,identity_tenant_id,member_id,name,sort_order) VALUES(${randomUUID()},${a.tenant},${a.member},${'seed-'+n},${n})`
  const race=await Promise.all([request(a,'labelCreate',{name:'red'}),request(a,'labelCreate',{name:'blue'},randomUUID(),true)])
  expect(race.filter(r=>r.ok)).toHaveLength(1)
  denied(race.find(r=>!r.ok),'LABEL_LIMIT')
  const winner=race.find(r=>r.ok).data
  const rows=await db.admin`SELECT public_id,name FROM feishu_admin.msg_label WHERE identity_tenant_id=${a.tenant} AND member_id=${a.member} ORDER BY sort_order,id`
  assertLarkApiData('labelCreate','single winning label at the cap and no duplicate receipts on concurrent requests',
    {count:rows.length,first:rows[0],last:rows[19],receipts:await db.admin`SELECT COUNT(*)::int AS n FROM feishu_admin.msg_idempotency WHERE identity_tenant_id=${a.tenant} AND member_id=${a.member} AND operation_id='labelCreate'`},
    {count:20,first:{public_id:created.id,name:boundary},last:{public_id:winner.id,name:winner.name},receipts:[{n:2}]})
  assertLarkApiData('labelList','ordered labels at exact cap without peer data',ok(await request(a,'labelList')),
    rows.map(row=>({id:row.public_id,name:row.name,conversation_ids:[]})))
},30000)

it('MSG-M4-CAS serializes writers across devices, rolls back receipt, private event and audit on late failure',async()=>{
  const a=await person(), b=await person(a.tenant,'Peer'), g=await group(a,b)
  const body={conversation_id:g.publicId,expected_version:1,muted:true}, key=randomUUID()
  const initial=await snapshot()
  failBeforeCommit=true
  const fault=await request(b,'personalStateUpdate',body,key)
  expect(fault.ok).toBe(false)
  expect(failBeforeCommit).toBe(false)
  expect(await snapshot()).toEqual(initial)
  const race=await Promise.all([request(b,'personalStateUpdate',body,key),request(b,'personalStateUpdate',body,key,true)])
  expect(race.map(r=>ok(r).replayed).sort()).toEqual([false,true])
  const next=await Promise.all([request(b,'personalStateUpdate',{...body,expected_version:2,muted:false}),
    request(b,'personalStateUpdate',{...body,expected_version:2,marked:true},randomUUID(),true)])
  expect(next.filter(r=>r.ok)).toHaveLength(1)
  denied(next.find(r=>!r.ok),'VERSION_CONFLICT')
  const receipts=await db.admin`SELECT state,result_json,row_version,request_hash FROM feishu_admin.msg_idempotency WHERE member_id=${b.member} AND operation_id='personalStateUpdate' ORDER BY id`
  const changes=await db.admin`SELECT event_seq,resource_version FROM feishu_admin.msg_event WHERE conversation_id=${g.id} AND event_type='personal.updated' ORDER BY event_seq`
  assertLarkApiData('personalStateUpdate','two commits after late rollback, replay and concurrent CAS have exactly two receipts and private events',
    {receipts:receipts.map(r=>r.result_json),changes},
    {receipts:[2,3].map(version=>({kind:'mutation',value:{id:g.publicId,version}})),
      changes:[0,1].map(offset=>({event_seq:String(Number(g.seq)+offset),resource_version:String(offset+2)}))})
  expect(receipts.every(r=>r.state==='completed'&&r.row_version==='2'&&/^[0-9a-f]{64}$/.test(r.request_hash))).toBe(true)
  const fresh=await snapshot()
  for (const patch of [{muted:null},{member_id:a.memberPublic},{pinned:1},{}]) {
    denied(await request(b,'personalStateUpdate',{conversation_id:g.publicId,expected_version:3,...patch}),'VALIDATION_FAILED')
  }
  expect(await snapshot()).toEqual(fresh)
},30000)

it('MSG-M4-EXTERNAL private events use the conversation owner, audits/receipts preserve the real actor, replay stops at removal',async()=>{
  const a=await person(), b=await person(undefined,'External')
  await db.admin`INSERT INTO feishu_admin.ct_pair(public_id,left_tenant_id,left_member_id,right_tenant_id,right_member_id,state,connected_at) VALUES(${randomUUID()},${a.tenant},${a.member},${b.tenant},${b.member},'connected',now())`
  const g=await group(a,b), body={conversation_id:g.publicId,expected_version:1,marked:true}, key=randomUUID()
  ok(await request(b,'personalStateUpdate',body,key))
  assertLarkApiData('personalStateUpdate','external participant emits its own event and audit without assuming owner identity',
    {events:await db.admin`SELECT payload FROM feishu_admin.msg_event WHERE conversation_id=${g.id} AND event_type='personal.updated'`,
      audit:await db.admin`SELECT tenant_id,actor_member_id,details FROM feishu_admin.msg_audit WHERE conversation_id=${g.id} AND action='personalStateUpdate'`},
    {events:[{payload:{schema_version:1,audience:'member',identity_tenant_id:b.tenant,member_id:b.member,membership_version:'1',resource_id:g.publicId}}],
      audit:[{tenant_id:b.tenant,actor_member_id:b.member,details:{resource_id:g.publicId,version:'2'}}]})
  await db.admin`UPDATE feishu_admin.msg_participant SET state='removed',left_at=now(),membership_version=membership_version+1 WHERE id=${g.reader}`
  const before=await snapshot()
  denied(await request(b,'personalStateUpdate',body,key),'NOT_FOUND')
  expect(await snapshot()).toEqual(before)
},30000)

it('MSG-M4-VISIBILITY both mark commands reject hidden, expired, unreachable and revoked targets before replay',async()=>{
  const a=await person(), b=await person(a.tenant,'Peer'), other=await person(), g=await group(a,b), msg=await message(g)
  const body={message_id:msg.id}, key=randomUUID()
  ok(await request(b,'markPut',body,key))
  const rejected=async(actor:Person) => {
    const before=await snapshot()
    denied(await request(actor,'markPut',body,key),'NOT_FOUND')
    denied(await request(actor,'markDelete',body),'NOT_FOUND')
    expect(await snapshot()).toEqual(before)
  }
  await rejected(other)
  await db.admin`INSERT INTO feishu_admin.msg_hidden(public_id,conversation_id,message_id,participant_id) VALUES(${randomUUID()},${g.id},${msg.internal},${g.reader})`
  await rejected(b)
  await db.admin`DELETE FROM feishu_admin.msg_hidden WHERE message_id=${msg.internal} AND participant_id=${g.reader}`
  await db.admin`UPDATE feishu_admin.msg_message SET expires_at=now() - interval '1 second' WHERE id=${msg.internal}`
  await rejected(b)
  await db.admin`UPDATE feishu_admin.msg_message SET expires_at=NULL,sent_at=now() - interval '2 days' WHERE id=${msg.internal}`
  await db.admin`INSERT INTO feishu_admin.msg_policy(public_id,tenant_id,edit_window_seconds,recall_window_seconds,group_limit,retention_days) VALUES(${randomUUID()},${a.tenant},86400,86400,500,1)`
  await rejected(b)
  await db.admin`UPDATE feishu_admin.msg_message SET sent_at=now() WHERE id=${msg.internal}`
  await db.admin`UPDATE feishu_admin.login_session SET revoked_at=now() WHERE id=${b.session}`
  const revoked=await snapshot()
  denied(await request(b,'markPut',body,key),'SESSION_REVOKED')
  expect(await snapshot()).toEqual(revoked)
},30000)


it('MSG-M4-RECEIPT locks processing rows, resets after expiry, rejects stale or mismatched result references',async()=>{
  const a=await person(), key=randomUUID()
  const first=ok(await request(a,'labelCreate',{name:'old'},key))
  const receipt=async()=>{
    const [r]=await db.admin`SELECT id,row_version,request_hash,state,result_json,expires_at FROM feishu_admin.msg_idempotency WHERE member_id=${a.member} AND operation_id='labelCreate' AND idempotency_key=${key}`
    return r!
  }
  const original=await receipt()
  await db.admin`UPDATE feishu_admin.msg_idempotency SET state='processing',result_json=NULL WHERE id=${original.id}`
  const pending=await snapshot()
  denied(await request(a,'labelCreate',{name:'old'},key),'IN_PROGRESS')
  expect(await snapshot()).toEqual(pending)
  await db.admin`UPDATE feishu_admin.msg_idempotency SET expires_at=now()-interval '1 second' WHERE id=${original.id}`
  const next=ok(await request(a,'labelCreate',{name:'new'},key))
  const reset=await receipt()
  expect(first.id).not.toBe(next.id)
  expect(reset.request_hash).not.toBe(original.request_hash)
  assertLarkApiData('labelCreate','expired receipt was atomically reset and stores the newly committed reference',
    {id:reset.id,row_version:reset.row_version,state:reset.state,result:reset.result_json},
    {id:original.id,row_version:'4',state:'completed',result:{kind:'reference',resource:'label',id:next.id}})
  await db.admin`UPDATE feishu_admin.msg_idempotency SET result_json=${JSON.stringify({kind:'reference',resource:'read_state',id:next.id,membership_version:'1'})} WHERE id=${original.id}`
  const mismatch=await snapshot()
  denied(await request(a,'labelCreate',{name:'new'},key),'IDEMPOTENCY_CONFLICT')
  expect(await snapshot()).toEqual(mismatch)
  await db.admin`UPDATE feishu_admin.login_session SET revoked_at=now() WHERE id=${a.session}`
  denied(await request(a,'labelList'),'SESSION_REVOKED')
  expect(await snapshot()).toEqual(mismatch)
},30000)


const conversationVersion = async (id:string) => {
  const [row] = await db.admin`SELECT row_version FROM feishu_admin.msg_conversation WHERE id=${id}`
  return Number(row!.row_version)
}
async function anotherMessage(g:Awaited<ReturnType<typeof group>>, root?:string) {
  const id=randomUUID()
  const [c]=await db.admin`SELECT next_seq,next_event_seq FROM feishu_admin.msg_conversation WHERE id=${g.id}`
  const [row]=await db.admin`INSERT INTO feishu_admin.msg_message(public_id,conversation_id,sender_participant_id,client_message_id,request_hash,seq,message_type,body_json,plain_text,sent_at,member_set_version,recipient_count,created_event_seq,root_message_id) VALUES(${id},${g.id},${g.sender},${randomUUID()},${'b'.repeat(64)},${c!.next_seq},'text','{"schema_version":1,"blocks":[]}','another private body',now(),${g.version},1,${c!.next_event_seq},${root??null}) RETURNING id`
  await db.admin`UPDATE feishu_admin.msg_conversation SET next_seq=next_seq+1,next_event_seq=next_event_seq+1 WHERE id=${g.id}`
  return {id,internal:String(row!.id)}
}
it('TC-MSG-DELETE-LOCAL / REPEAT hiding recomputes only the viewer unread count and prohibits restoration or peer impersonation', async()=>{
  const a=await person(), b=await person(a.tenant,'Viewer'), g=await group(a,b), msg=await message(g)
  const other=await anotherMessage(g)
  await db.admin`UPDATE feishu_admin.msg_personal_state SET unread_count=2 WHERE participant_id=${g.reader}`
  const initial=await snapshot(), personal=await state(g), key=randomUUID(), body={message_id:msg.id,hidden:true}
  const result=ok(await request(b,'messageHide',body,key))
  expect(result).toEqual({id:msg.id,version:2,replayed:false})
  const committed=await snapshot()
  expect(committed.message).toBe(initial.message)
  expect(ok(await request(b,'messageHide',body,key,true))).toEqual({...result,replayed:true})
  denied(await request(b,'messageHide',{...body,hidden:false}),'VALIDATION_FAILED')
  denied(await request(b,'messageHide',{...body,participant_id:g.sender}),'VALIDATION_FAILED')
  denied(await request(b,'markPut',{message_id:msg.id}),'NOT_FOUND')
  expect(await snapshot()).toEqual(committed)
  expect(ok(await request(b,'messageHide',body))).toEqual(result)
  const hidden=await db.admin`SELECT h.message_id,h.participant_id FROM feishu_admin.msg_hidden h WHERE h.conversation_id=${g.id}`
  assertLarkApiData('messageHide','single personal hidden reference, no read advancement, one remaining unread peer message',
    {hidden,personal:await state(g)},
    {hidden:[{message_id:msg.internal,participant_id:g.reader}],
     personal:personal.map(row=>row.participant_id===g.reader?{...row,unread_count:'1',row_version:'2'}:row)})
  assertLarkApiData('messageHide','exactly one private hidden event is addressed to the original membership',
    await db.admin`SELECT payload FROM feishu_admin.msg_event WHERE conversation_id=${g.id} AND event_type='message.hidden'`,
    [{payload:{schema_version:1,audience:'member',identity_tenant_id:b.tenant,member_id:b.member,membership_version:'1',resource_id:msg.id}}])
  ok(await request(a,'markPut',{message_id:msg.id}))
  ok(await request(b,'markPut',{message_id:other.id}))
},30000)

it('TC-MSG-REACTION-TOGGLE / UNAVAILABLE toggles by participant and emoji, permits exactly one Unicode reaction and preserves unread state',async()=>{
  const a=await person(), b=await person(a.tenant,'Viewer'), g=await group(a,b), msg=await message(g)
  const body={message_id:msg.id,emoji:'👍🏽'}, key=randomUUID()
  const before=await state(g)
  const first=ok(await request(a,'reactionPut',body,key))
  expect(first.id).toBe(msg.id)
  const committed=await snapshot()
  expect(ok(await request(a,'reactionPut',body,key,true))).toEqual({...first,replayed:true})
  denied(await request(a,'reactionPut',{...body,emoji:'🙌'},key),'IDEMPOTENCY_CONFLICT')
  for (const emoji of ['','text','❄️👍','👍\n','a'.repeat(65)]) denied(await request(a,'reactionPut',{...body,emoji}),'VALIDATION_FAILED')
  expect(await snapshot()).toEqual(committed)
  ok(await request(a,'reactionPut',body))
  ok(await request(b,'reactionPut',body))
  const rows=()=>db.admin`SELECT message_id,participant_id,emoji FROM feishu_admin.msg_reaction WHERE message_id=${msg.internal} ORDER BY id`
  const eventLog=()=>db.admin`SELECT payload FROM feishu_admin.msg_event WHERE conversation_id=${g.id} AND event_type='reaction.updated' ORDER BY event_seq`
  assertLarkApiData('reactionPut','duplicate adds converge, each distinct participant contributes once',await rows(),
    [g.sender,g.reader].map(participant_id=>({message_id:msg.internal,participant_id,emoji:body.emoji})))
  expect(await eventLog()).toHaveLength(2)
  const delKey=randomUUID(), deletion=ok(await request(a,'reactionDelete',body,delKey))
  expect(ok(await request(a,'reactionDelete',body,delKey,true))).toEqual({...deletion,replayed:true})
  ok(await request(a,'reactionDelete',body))
  assertLarkApiData('reactionDelete','peer remains, no extra public event or unread advancement on missing delete',
    {rows:await rows(),events:await eventLog(),unread:await state(g)},
    {rows:[{message_id:msg.internal,participant_id:g.reader,emoji:body.emoji}],
     events:Array.from({length:3},()=>({payload:{schema_version:1,message_id:msg.id}})),unread:before})
  for(const emoji of ['❤️','👩🏾‍💻','🇨🇳','1️⃣'])ok(await request(a,'reactionPut',{...body,emoji}))
  recordLarkEvidence('database',{node:process.version,v8:process.versions.v8,unicode:process.versions.unicode,
    validation:'Single pictograph with optional modifier/variation and up to seven joined items, flag or keycap, max 64 code points'})
  await db.admin`UPDATE feishu_admin.msg_message SET status='recalled',body_json=NULL,plain_text=NULL,recalled_at=now(),row_version=row_version+1 WHERE id=${msg.internal}`
  const recalled=await snapshot()
  denied(await request(a,'reactionPut',body,key),'MESSAGE_UNAVAILABLE')
  denied(await request(b,'reactionPut',{...body,emoji:'😢'}),'MESSAGE_UNAVAILABLE')
  expect(await snapshot()).toEqual(recalled)
},30000)

it('TC-MSG-TOPIC-THREAD only an eligible group root can be followed, independently across actors',async()=>{
  const a=await person(), b=await person(a.tenant,'Viewer'), g=await group(a,b), msg=await message(g), reply=await anotherMessage(g,msg.internal)
  const body={message_id:msg.id,following:true}
  const deniedBefore=await snapshot()
  denied(await request(b,'threadFollow',{...body,message_id:reply.id}),'NOT_FOUND')
  expect(await snapshot()).toEqual(deniedBefore)
  const key=randomUUID(), result=ok(await request(b,'threadFollow',body,key,true))
  expect(ok(await request(b,'threadFollow',body,key))).toEqual({...result,replayed:true})
  ok(await request(a,'threadFollow',body))
  ok(await request(b,'threadFollow',body))
  const current=()=>db.admin`SELECT root_message_id,participant_id FROM feishu_admin.msg_thread_follow WHERE conversation_id=${g.id} ORDER BY id`
  assertLarkApiData('threadFollow','unique actor and root edge, never a reply or duplicated subscription',await current(),
    [g.reader,g.sender].map(participant_id=>({root_message_id:msg.internal,participant_id})))
  ok(await request(b,'threadFollow',{...body,following:false}))
  ok(await request(b,'threadFollow',{...body,following:false}))
  assertLarkApiData('threadFollow','unfollow keeps other participant and sends only one event per state transition',
    {rows:await current(),events:await db.admin`SELECT payload FROM feishu_admin.msg_event WHERE conversation_id=${g.id} AND event_type='thread.updated' ORDER BY event_seq`},
    {rows:[{root_message_id:msg.internal,participant_id:g.sender}],
     events:[b,a,b].map(p=>({payload:{schema_version:1,audience:'member',identity_tenant_id:p.tenant,member_id:p.member,membership_version:'1',resource_id:msg.id}}))})
},30000)

it('TC-MSG-PIN-SHARED concurrent pin CAS, one top, visible list and idempotent deletion without modifying message rows',async()=>{
  const a=await person(), b=await person(a.tenant,'Viewer'), g=await group(a,b), first=await message(g), second=await anotherMessage(g)
  const before=await snapshot(), version=await conversationVersion(g.id)
  const put=(id:string,v:number)=>({message_id:id,is_top:true,expected_version:v})
  const race=await Promise.all([request(a,'pinPut',put(first.id,version)),request(b,'pinPut',put(second.id,version),randomUUID(),true)])
  expect(race.filter(r=>r.ok),JSON.stringify(race)).toHaveLength(1)
  denied(race.find(r=>!r.ok),'VERSION_CONFLICT')
  const one=race.find(r=>r.ok).data, other=one.message_id===first.id?second:first, key=randomUUID()
  const body=put(other.id,version+1)
  const two=ok(await request(a,'pinPut',body,key))
  const committed=await snapshot()
  expect(ok(await request(a,'pinPut',body,key))).toEqual(two)
  expect(await snapshot()).toEqual(committed)
  const pins=()=>db.admin`SELECT p.public_id AS id,m.public_id AS message_id,p.is_top FROM feishu_admin.msg_pin p JOIN feishu_admin.msg_message m ON m.id=p.message_id WHERE p.conversation_id=${g.id} ORDER BY p.is_top DESC,p.id DESC`
  assertLarkApiData('pinPut','only the newest promotion is the top pin and the old association stays',await pins(),[two,{...one,is_top:false}])
  const list=ok(await request(b,'pinList',{conversation_id:g.publicId},randomUUID(),true))
  assertLarkApiData('pinList','current group member pin references exactly match ordering and targets in MySQL',list,await pins())
  expect(await snapshot()).toEqual(committed)
  const remove={message_id:other.id}, delKey=randomUUID(), deleted=ok(await request(b,'pinDelete',remove,delKey))
  expect(ok(await request(b,'pinDelete',remove,delKey))).toEqual({...deleted,replayed:true})
  ok(await request(b,'pinDelete',remove))
  const after=await snapshot()
  assertLarkApiData('pinDelete','exact association removed with one event, message rows unchanged',
    {pins:await pins(),messages:after.message,events:await db.admin`SELECT payload FROM feishu_admin.msg_event WHERE conversation_id=${g.id} AND event_type='pin.updated' ORDER BY event_seq`},
    {pins:[{...one,is_top:false}],messages:before.message,events:[one,two,two].map(x=>({payload:{schema_version:1,message_id:x.message_id}}))})
  denied(await request(a,'pinPut',body,key),'NOT_FOUND')
  expect(await snapshot()).toEqual(after)
},30000)

it('TC-MSG-PIN-STALE personal hide, policy, ownership and recalled content cannot leak through pins',async()=>{
  const a=await person(), b=await person(a.tenant,'Viewer'), outsider=await person(a.tenant,'Other'), g=await group(a,b), msg=await message(g)
  await db.admin`UPDATE feishu_admin.msg_conversation SET settings=JSON_SET(settings,'$.pin','managers') WHERE id=${g.id}`
  const body={message_id:msg.id,is_top:false,expected_version:await conversationVersion(g.id)}
  const before=await snapshot()
  denied(await request(b,'pinPut',body),'FORBIDDEN')
  denied(await request(b,'pinDelete',{message_id:msg.id}),'FORBIDDEN')
  denied(await request(outsider,'pinList',{conversation_id:g.publicId}),'NOT_FOUND')
  expect(await snapshot()).toEqual(before)
  const pin=ok(await request(a,'pinPut',body))
  ok(await request(b,'messageHide',{message_id:msg.id,hidden:true}))
  const list=(p:Person)=>request(p,'pinList',{conversation_id:g.publicId}).then(ok)
  assertLarkApiData('pinList','a viewer who hid the message cannot use a shared pin to bypass visibility',
    {a:await list(a),b:await list(b),hidden:await db.admin`SELECT participant_id FROM feishu_admin.msg_hidden WHERE message_id=${msg.internal}`},
    {a:[pin],b:[],hidden:[{participant_id:g.reader}]})
  await db.admin`UPDATE feishu_admin.msg_message SET status='recalled',body_json=NULL,plain_text=NULL,recalled_at=now(),row_version=row_version+1 WHERE id=${msg.internal}`
  const stale=await snapshot()
  expect(await list(a)).toEqual([])
  denied(await request(a,'pinPut',body),'MESSAGE_UNAVAILABLE')
  expect(await snapshot()).toEqual(stale)
},30000)


it('TC-MSG-LIFECYCLE-DISSOLVE joined members can inspect historical pins but cannot write or emit new group events',async()=>{
  const a=await person(), b=await person(a.tenant,'Viewer'), g=await group(a,b), msg=await message(g)
  const pin=ok(await request(a,'pinPut',{message_id:msg.id,is_top:true,expected_version:await conversationVersion(g.id)}))
  await db.admin`UPDATE feishu_admin.msg_conversation SET status='dissolved',dissolved_at=now(),row_version=row_version+1 WHERE id=${g.id}`
  const before=await snapshot()
  expect(ok(await request(b,'pinList',{conversation_id:g.publicId}))).toEqual([pin])
  for(const [op,body] of [
    ['messageHide',{message_id:msg.id,hidden:true}],
    ['markPut',{message_id:msg.id}],
    ['threadFollow',{message_id:msg.id,following:true}],
    ['reactionPut',{message_id:msg.id,emoji:'👋'}],
    ['pinDelete',{message_id:msg.id}],
    ['personalStateUpdate',{conversation_id:g.publicId,expected_version:1,marked:true}],
  ] as const) denied(await request(b,op,body),'FORBIDDEN')
  expect(await snapshot()).toEqual(before)
},30000)


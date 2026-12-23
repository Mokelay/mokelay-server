import { messengerFetch } from '../helpers/messenger-documented'
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createServer, type Server } from 'node:http'
import { createApp, createRouter, toNodeListener } from 'h3'
import { beforeAll, afterAll, it, expect } from 'vitest'
import { executeDatasourceTransaction } from 'mokelay-server-core/utils/db'
import { DslWorker } from '../../server/utils/lark/worker'
import { MysqlWorkerDatabase } from '../../server/utils/lark/mysql-worker-database'
import { createLarkApplication } from '../../server/utils/lark/application'
import { createLarkMysqlTestDatabase } from '../helpers/lark-mysql'
import { endpoint, messengerAlertRelease, type AlertOperation } from '../helpers/messenger-alert-release'
import { recordLarkEvidence, assertLarkApiData } from '../helpers/lark-evidence'

const lookup = randomBytes(32), csrf = randomBytes(32)
const saved:Record<string,string|undefined> = {}
let db:Awaited<ReturnType<typeof createLarkMysqlTestDatabase>>, server:Server, base:string
let failBeforeCommit = false
let connection:MysqlWorkerDatabase, worker:DslWorker, peerWorker:DslWorker
const events:any[]=[]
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
  const release = await messengerAlertRelease()
  if (process.env.LARK_EVIDENCE_DIR) {
    const directory=join(process.env.LARK_EVIDENCE_DIR,'candidate')
    await mkdir(directory,{recursive:true})
    await writeFile(join(directory,'manifest.json'),await release.readAsset('manifest.json'))
  }
  const app = createLarkApplication({readAsset:release.readAsset, runtime:{
    executeTransaction: (datasource, callback, options) => executeDatasourceTransaction(datasource, async execute => {
      const result = await callback(execute)
      if (failBeforeCommit && result && typeof result === 'object' && ('items' in result || 'recipient_id' in result)) {
        failBeforeCommit = false
        throw Error('Alert fault before commit')
      }
      return result
    },options),
  }})
  await app.snapshot()
  connection=await MysqlWorkerDatabase.open(db.workerUrl)
  // Run only the notification consumer. All job definitions and assets come
  // from the same validated release. Dispatch remains pending for DB assertions.
  const notificationConsumer=async()=>{
    const snapshot=await app.snapshot()
    const definitions=snapshot.jobDefinitions().filter(d=>d.kind===jobKind)
    if(definitions.length!==1) throw Error('Notification job missing or duplicated in release')
    return {...snapshot,jobDefinitions:()=>definitions}
  }
  const start=(name:string)=>new DslWorker(connection,name,notificationConsumer,app.runtime,e=>{
    events.push({...e,owner:name});recordLarkEvidence('worker',{...e,owner:name})
  })
  worker=start('alert-one')
  peerWorker=start('alert-two')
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
  await connection?.end()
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
 if(!tenant){const[t]=await db.admin`INSERT INTO feishu_admin.tenant(code,name) VALUES(${randomUUID()},'Messenger Alert') RETURNING id`;tenant=String(t!.id)}
 const p=await member(tenant,name),browserSecret=randomBytes(32).toString('base64url'),secret=randomBytes(32).toString('base64url'),access='nat_'+randomBytes(32).toString('base64url')
 const[b]=await db.admin`INSERT INTO feishu_admin.browser_session(binding_hash,display_name,expires_at) VALUES(${createHash('sha256').update(browserSecret).digest('hex')},'Alert browser',now()+interval '1 day') RETURNING id`
 const[s]=await db.admin`INSERT INTO feishu_admin.login_session(tenant_id,member_id,tenant_account_id,browser_session_id,token_hash,auth_method,expires_at,token_family_id,auth_version,auth_level,auth_time,absolute_expires_at,idle_expires_at) VALUES(${tenant},${p.member},${p.account},${b!.id},${createHash('sha256').update(secret).digest('hex')},'password',now()+interval '1 hour',${randomUUID()},1,'single',now(),now()+interval '1 day',now()+interval '1 hour') RETURNING id,public_id`
 const[d]=await db.admin`INSERT INTO feishu_admin.managed_device(tenant_id,member_id,device_key,platform) VALUES(${tenant},${p.member},${randomUUID()},'ios') RETURNING id`
 const[n]=await db.admin`INSERT INTO feishu_admin.login_session(tenant_id,member_id,tenant_account_id,device_id,client_kind,native_client_id,token_hash,auth_method,expires_at,token_family_id,auth_version,auth_level,auth_time,absolute_expires_at,idle_expires_at) VALUES(${tenant},${p.member},${p.account},${d!.id},'ios','host.ios',${randomUUID()},'password',now()+interval '1 hour',${randomUUID()},1,'single',now(),now()+interval '1 day',now()+interval '1 hour') RETURNING id,public_id`
 await db.admin`INSERT INTO feishu_admin.native_access_token(tenant_id,session_id,token_hash,auth_version,audience,expires_at) VALUES(${tenant},${n!.id},${createHmac('sha256',lookup).update('lark.auth.native.access.v1:'+access).digest('base64url')},1,'mokelay.workspace',now()+interval '5 minutes')`
 return{...p,session:String(s!.id),sessionPublic:String(s!.public_id),native:String(n!.id),nativePublic:String(n!.public_id),cookie:{cookie:'__Host-auth_browser='+browserSecret+'; __Host-auth_'+s!.public_id+'='+secret,'x-account-context':String(s!.public_id),'x-csrf-token':createHmac('sha256',csrf).update('lark.auth.csrf.v1:'+browserSecret).digest('base64url'),origin:base},bearer:{authorization:'Bearer '+access}}
}
type Person=Awaited<ReturnType<typeof person>>
type Body = Record<string,unknown>
async function request(actor:Person, operation:AlertOperation, value:Body={}, key:string=randomUUID(), native=false) {
  const method = operation==='mentionList'||operation==='notificationList' ? 'GET':'POST'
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
  const [pa]=await db.admin`SELECT id,public_id FROM feishu_admin.msg_participant WHERE conversation_id=${c!.id} AND member_id=${a.member}`
  const [pb]=await db.admin`SELECT id,public_id FROM feishu_admin.msg_participant WHERE conversation_id=${c!.id} AND member_id=${b.member}`
  return {id:String(c!.id),publicId:String(c!.public_id),sender:String(pa!.id),reader:String(pb!.id),senderPublic:String(pa!.public_id),readerPublic:String(pb!.public_id),version:String(c!.member_set_version),seq:String(c!.next_event_seq)}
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
  for (const key of ['conversation','message','urgent','mention','notification','mark','hidden','reaction','thread_follow','pin','personal_state','event','audit','label','label_conversation','idempotency']) {
    const rows=await db.admin.unsafe('SELECT * FROM feishu_admin.msg_'+key+' ORDER BY id',[])
    result[key]=createHash('sha256').update(JSON.stringify(rows)).digest('hex')
  }
  const jobs=await db.admin`SELECT * FROM feishu_admin.platform_job ORDER BY id`
  result.jobs=createHash('sha256').update(JSON.stringify(jobs)).digest('hex')
  recordLarkEvidence('database',{assertion:'hash of every row, ordered by internal id',tables:result})
  return result
}

async function fixture() {
  const a=await person(), b=await person(a.tenant,'Reader')
  const g=await group(a,b), msg=await message(g)
  const body={message_id:msg.id, recipient_ids:[g.readerPublic]}
  return {a,b,g,msg,body}
}
function iso(value:unknown) { return new Date(value instanceof Date ? value.valueOf() : String(value)).toISOString() }

it('TC-MSG-URGENT sends an atomic private notice and only allows first explicit recipient acknowledgement',async()=>{
  const {a,b,g,msg,body}=await fixture(), key=randomUUID(), before=await state(g)
  const [sent]=ok(await request(a,'urgentCreate',body,key,true))
  const [row]=await db.admin`SELECT public_id,sender_participant_id,recipient_participant_id,last_sent_at,acknowledged_at,row_version FROM feishu_admin.msg_urgent WHERE conversation_id=${g.id} AND message_id=${msg.internal}`
  assertLarkApiData('urgentCreate','sender and recipient use conversation participants, with matching send time',
    {...row,last_sent_at:iso(row!.last_sent_at)},
    {public_id:sent.id,sender_participant_id:g.sender,recipient_participant_id:g.reader,last_sent_at:iso(sent.last_sent_at),acknowledged_at:null,row_version:'1'})
  expect(sent).toEqual({id:row!.public_id,message_id:msg.id,recipient_id:g.readerPublic,last_sent_at:expect.any(String)})
  const notice=await db.admin`SELECT kind,dedup_key,recipient_participant_id,seen_at FROM feishu_admin.msg_notification WHERE conversation_id=${g.id} AND message_id=${msg.internal}`
  const [log]=await db.admin`SELECT public_id,payload FROM feishu_admin.msg_event WHERE conversation_id=${g.id} AND event_type='urgent.created'`
  assertLarkApiData('urgentCreate','dedupe key binds event, participant and kind',notice,[{kind:'urgent',dedup_key:log!.public_id+':'+g.readerPublic+':urgent',recipient_participant_id:g.reader,seen_at:null}])
  expect(log!.payload).toEqual({schema_version:1,audience:'member',member_id:b.member,identity_tenant_id:b.tenant,membership_version:'1',resource_id:sent.id})
  const after=await snapshot()
  expect(ok(await request(a,'urgentCreate',body,key))).toEqual([sent])
  denied(await request(a,'urgentCreate',body),'URGENT_COOLDOWN')
  denied(await request(a,'urgentAck',{urgent_id:sent.id}),'NOT_FOUND')
  expect(await snapshot()).toEqual(after)
  const ackKey=randomUUID(), ackBody={urgent_id:sent.id}
  const ack=ok(await request(b,'urgentAck',ackBody,ackKey))
  const [confirmed]=await db.admin`SELECT public_id,acknowledged_at,row_version FROM feishu_admin.msg_urgent WHERE conversation_id=${g.id} AND message_id=${msg.internal}`
  expect(ack).toEqual({...sent,acknowledged_at:expect.any(String)})
  assertLarkApiData('urgentAck','the first recipient acknowledgement persists once', {...confirmed,acknowledged_at:iso(confirmed!.acknowledged_at)},
    {public_id:sent.id,row_version:'2',acknowledged_at:iso(ack.acknowledged_at)})
  assertLarkApiData('urgentAck','no read position changed',await state(g),before)
  const ackLogs=await db.admin`SELECT payload FROM feishu_admin.msg_event WHERE conversation_id=${g.id} AND event_type='urgent.acknowledged'`
  assertLarkApiData('urgentAck','ack is private to the sender',ackLogs,[{payload:{schema_version:1,audience:'member',member_id:a.member,identity_tenant_id:a.tenant,membership_version:'1',resource_id:sent.id}}])
  const saved=await snapshot()
  expect(ok(await request(b,'urgentAck',ackBody,ackKey,true))).toEqual(ack)
  expect(ok(await request(a,'urgentCreate',body,key))).toEqual([sent])
  expect(await snapshot()).toEqual(saved)
  const duplicate=ok(await request(b,'urgentAck',ackBody))
  expect(duplicate).toEqual(ack)
  const [count]=await db.admin`SELECT COUNT(*) AS n FROM feishu_admin.msg_event WHERE conversation_id=${g.id} AND event_type='urgent.acknowledged'`
  expect(Number(count!.n)).toBe(1)
  await db.admin`UPDATE feishu_admin.msg_urgent SET last_sent_at=now()-interval '61 seconds' WHERE public_id=${sent.id}`
  const [resent]=ok(await request(a,'urgentCreate',body))
  expect(resent).toEqual({...sent,last_sent_at:expect.any(String)})
  expect(resent.last_sent_at).not.toEqual(sent.last_sent_at)
  expect(ok(await request(b,'urgentAck',ackBody,ackKey))).toEqual(ack)
  const newCycle=await db.admin`SELECT acknowledged_at,row_version FROM feishu_admin.msg_urgent WHERE public_id=${sent.id}`
  assertLarkApiData('urgentAck','old acknowledgement key cannot acknowledge a new cycle',newCycle,[{acknowledged_at:null,row_version:'3'}])
},90000)

it('TC-MSG-NOTICE projects only authorized recipient references, never bodies or read receipts',async()=>{
  const {a,b,g,msg}=await fixture()
  const mention=randomUUID(), notice=randomUUID()
  await db.admin`INSERT INTO feishu_admin.msg_mention(public_id,conversation_id,message_id,participant_id,via_all) VALUES(${mention},${g.id},${msg.internal},${g.reader},false)`
  const before=await snapshot()
  const expected={id:mention,conversation_id:g.publicId,message_id:msg.id,kind:'mention',seen:false}
  expect(ok(await request(b,'mentionList'))).toEqual({items:[expected],next_cursor:null})
  expect(ok(await request(a,'mentionList'))).toEqual({items:[],next_cursor:null})
  expect(ok(await request(b,'notificationList'))).toEqual({items:[],next_cursor:null})
  expect(await snapshot()).toEqual(before)
  await db.admin`INSERT INTO feishu_admin.msg_notification(public_id,conversation_id,message_id,recipient_participant_id,kind,dedup_key,seen_at) VALUES(${notice},${g.id},${msg.internal},${g.reader},'mention',${randomUUID()},now())`
  const after=await snapshot(), projected={...expected,id:notice,seen:true}
  for(const op of ['notificationList','mentionList'] as const) {
    const actual=ok(await request(b,op,{},randomUUID(),true))
    assertLarkApiData(op,'notification matches the authorized message, participant and seen flag', actual,{items:[projected],next_cursor:null})
    expect(ok(await request(a,op))).toEqual({items:[],next_cursor:null})
  }
  expect(ok(await request(b,'notificationList',{kind:'urgent'}))).toEqual({items:[],next_cursor:null})
  expect(await snapshot()).toEqual(after)
  await db.admin`UPDATE feishu_admin.msg_message SET status='recalled',body_json=NULL,plain_text=NULL,recalled_at=now(),row_version=row_version+1 WHERE id=${msg.internal}`
  for (const op of ['notificationList','mentionList'] as const) {
    expect(ok(await request(b,op))).toEqual({items:[],next_cursor:null})
  }
},90000)


it('TC-MSG-NOTICE-CURSOR uses a session and filter bound continuation with no cross-recipient rows',async()=>{
  const {a,b,g,msg}=await fixture()
  const ids=[randomUUID(),randomUUID(),randomUUID()]
  for(const id of ids) await db.admin`INSERT INTO feishu_admin.msg_notification(public_id,conversation_id,message_id,recipient_participant_id,kind,dedup_key) VALUES(${id},${g.id},${msg.internal},${g.reader},'urgent',${randomUUID()})`
  const before=await snapshot()
  const op='notificationList', query={kind:'urgent',limit:2}
  const list=ok(await request(b,op,query)), cursor=list.next_cursor
  expect(typeof cursor).toBe('string')
  const page2=ok(await request(b,op,{...query,cursor}))
  expect(page2.next_cursor).toBeNull()
  const rows=await db.admin`SELECT public_id FROM feishu_admin.msg_notification WHERE recipient_participant_id=${g.reader} AND kind='urgent' ORDER BY id DESC`
  assertLarkApiData(op,'continuation order and no missing or duplicate deliveries',[...list.items,...page2.items].map(n=>n.id),rows.map(n=>n.public_id))
  denied(await request(b,op,{...query,cursor:cursor+'1'}),'CURSOR_INVALID')
  denied(await request(b,op,{...query,cursor},randomUUID(),true),'CURSOR_INVALID')
  denied(await request(a,op,{...query,cursor}),'CURSOR_INVALID')
  denied(await request(b,op,{...query,cursor,kind:'message'}),'CURSOR_INVALID')
  denied(await request(b,op,{...query,cursor,limit:3}),'CURSOR_INVALID')
  denied(await request(b,'mentionList',{cursor,limit:2}),'CURSOR_INVALID')
  denied(await request(b,op,{limit:101}),'VALIDATION_FAILED')
  denied(await request(b,'mentionList',{limit:0}),'VALIDATION_FAILED')
  expect(await snapshot()).toEqual(before)
},90000)


it('TC-MSG-URGENT-GUARDS rejects invalid actors, frozen participants and revoked access, including on receipt replay',async()=>{
  const {a,b,g,msg,body}=await fixture(), outsider=await person(), key=randomUUID()
  const before=await snapshot()
  denied(await request(outsider,'urgentCreate',body),'NOT_FOUND')
  denied(await request(a,'urgentCreate',{...body,recipient_ids:[g.senderPublic]}),'FORBIDDEN')
  denied(await request(a,'urgentCreate',{...body,recipient_ids:[g.readerPublic,randomUUID()]}),'FORBIDDEN')
  for(const recipient_ids of [[],[g.readerPublic,g.readerPublic],Array.from({length:21},()=>randomUUID())]) {
    denied(await request(a,'urgentCreate',{...body,recipient_ids}),'VALIDATION_FAILED')
  }
  expect(await snapshot()).toEqual(before)
  await db.admin`UPDATE feishu_admin.msg_conversation SET settings=JSON_SET(settings,'$.urgent','managers') WHERE id=${g.id}`
  denied(await request(b,'urgentCreate',{...body,recipient_ids:[g.senderPublic]}),'FORBIDDEN')
  await db.admin`UPDATE feishu_admin.member SET account_status='disabled' WHERE id=${b.member}`
  denied(await request(a,'urgentCreate',body),'NOT_FOUND')
  await db.admin`UPDATE feishu_admin.member SET account_status='active' WHERE id=${b.member}`
  const [sent]=ok(await request(a,'urgentCreate',body,key))
  const [notification]=await db.admin`SELECT public_id FROM feishu_admin.msg_notification WHERE message_id=${msg.internal} AND recipient_participant_id=${g.reader}`
  const jobs=await db.admin`SELECT state,tenant_id,source_event_id FROM feishu_admin.platform_job WHERE kind='messenger.push_dispatch' AND dedupe_key=${notification!.public_id}`
  assertLarkApiData('urgentCreate','one durable dispatch per notification',jobs,[{state:'pending',tenant_id:a.tenant,source_event_id:notification!.public_id}])
  await db.admin`UPDATE feishu_admin.msg_participant SET state='removed',left_at=now(),membership_version=membership_version+1 WHERE id=${g.reader}`
  await db.admin`UPDATE feishu_admin.msg_membership_epoch SET valid_to_version=valid_from_version+1,left_at=now() WHERE participant_id=${g.reader}`
  await db.admin`UPDATE feishu_admin.msg_conversation SET active_member_count=active_member_count-1,member_set_version=member_set_version+1 WHERE id=${g.id}`
  const revoked=await snapshot()
  denied(await request(a,'urgentCreate',body,key),'FORBIDDEN')
  denied(await request(b,'urgentAck',{urgent_id:sent.id}),'NOT_FOUND')
  expect(ok(await request(b,'notificationList'))).toEqual({items:[],next_cursor:null})
  expect(await snapshot()).toEqual(revoked)
},90000)

it('TC-MSG-URGENT-RACE concurrent keys, key conflict and rollback include event, audit, push dispatch and recipient projections',async()=>{
  const a=await person(), b=await person(a.tenant,'B'), c=await person(a.tenant,'C')
  const data=ok(await request(a,'groupCreate',{name:'Urgent race',member_ids:[b,c].map(p=>({tenant_id:p.tenantPublic,member_id:p.memberPublic}))}))
  const [g]=await db.admin`SELECT id,member_set_version,next_event_seq FROM feishu_admin.msg_conversation WHERE public_id=${data.id}`
  const [owner,B,C]=await db.admin`SELECT id,public_id FROM feishu_admin.msg_participant WHERE conversation_id=${g!.id} ORDER BY member_id`
  const msg=await message({id:String(g!.id),publicId:data.id,sender:String(owner!.id),reader:String(B!.id),senderPublic:String(owner!.public_id),readerPublic:String(B!.public_id),version:String(g!.member_set_version),seq:String(g!.next_event_seq)})
  const body={message_id:msg.id,recipient_ids:[String(B!.public_id)]}, key=randomUUID()
  const before=await snapshot()
  failBeforeCommit=true
  const failed=await request(a,'urgentCreate',body,key)
  expect(failed.ok).toBe(false)
  expect(failBeforeCommit).toBe(false)
  expect(await snapshot()).toEqual(before)
  const first=await Promise.all([request(a,'urgentCreate',body,key),request(a,'urgentCreate',body,key,true)])
  expect(ok(first[1])).toEqual(ok(first[0]))
  const after=await snapshot()
  denied(await request(a,'urgentCreate',{...body,recipient_ids:[C!.public_id]},key),'IDEMPOTENCY_CONFLICT')
  denied(await request(a,'urgentCreate',{...body,recipient_ids:[C!.public_id,B!.public_id]}),'URGENT_COOLDOWN')
  expect(await snapshot()).toEqual(after)
  const other={...body,recipient_ids:[C!.public_id]}
  const competing=await Promise.all([request(a,'urgentCreate',other),request(a,'urgentCreate',other,randomUUID(),true)])
  expect(competing.filter(r=>r.ok)).toHaveLength(1)
  denied(competing.find(r=>!r.ok),'URGENT_COOLDOWN')
  const notifications=await db.admin`SELECT recipient_participant_id FROM feishu_admin.msg_notification WHERE message_id=${msg.internal} ORDER BY id`
  assertLarkApiData('urgentCreate','one notice per recipient after duplicate and partial rollback',notifications,[{recipient_participant_id:B!.id},{recipient_participant_id:C!.id}])
},90000)


const jobKind='messenger.notification'
async function processOne(w=worker) {
  const initial=events.length
  expect(await w.runOnce()).toBe(true)
  expect(events.slice(initial),JSON.stringify(events.slice(initial))).toEqual([expect.objectContaining({event:'completed',kind:jobKind})])
}
function sendText(id:string,value='hello') {
  return {conversation_id:id,type:'text',client_message_id:randomUUID(),content:{schema_version:1,blocks:[{node_id:'p1',type:'paragraph',children:[{node_id:'s1',type:'text',text:value}]}]}}
}

it('TC-MSG-FANOUT-SINGLE committed message -> leased Worker -> member-only notification -> dispatch and checkpoint',async()=>{
  const a=await person(), b=await person(a.tenant,'Reader'), g=await group(a,b)
  const cmd={conversation_id:g.publicId,type:'rich',client_message_id:randomUUID(),mention_ids:[g.readerPublic],
    content:{schema_version:1,blocks:[{node_id:'p',type:'paragraph',children:[{node_id:'m',type:'mention',tenant_id:b.tenantPublic,member_id:b.memberPublic}]}]}}
  const sent=ok(await request(a,'messageSend',cmd))
  const [e]=await db.admin`SELECT public_id,event_seq FROM feishu_admin.msg_event WHERE conversation_id=${g.id} AND event_type='message.created'`
  const jobs=await db.admin`SELECT tenant_id,state,attempts,payload FROM feishu_admin.platform_job WHERE kind=${jobKind} AND source_event_id=${e!.public_id}`
  assertLarkApiData('messageSend','only the event reference, no bodies or recipient fanout',jobs,[{tenant_id:a.tenant,state:'pending',attempts:0,payload:{conversation_id:g.id,event_id:e!.public_id,event_seq:e!.event_seq,after:'0'}}])
  expect(ok(await request(b,'notificationList')).items).toEqual([])
  expect(ok(await request(b,'mentionList')).items).toEqual([expect.objectContaining({message_id:sent.id,seen:false,kind:'mention'})])
  await processOne()
  const notices=await db.admin`SELECT public_id,kind,recipient_participant_id,dedup_key FROM feishu_admin.msg_notification WHERE conversation_id=${g.id}`
  expect(notices).toEqual([{public_id:expect.any(String),kind:'mention',recipient_participant_id:g.reader,dedup_key:e!.public_id+':'+g.readerPublic+':mention'}])
  const visible={items:[{id:notices[0]!.public_id,kind:'mention',message_id:sent.id,conversation_id:g.publicId,seen:false}],next_cursor:null}
  for(const operation of ['notificationList','mentionList'] as const) {
    assertLarkApiData(operation,'exact reference and original participant after Worker projection',ok(await request(b,operation)),visible)
    expect(ok(await request(a,operation)).items).toEqual([])
  }
  const checkpoint=await db.admin`SELECT consumer_name,last_event_seq,last_event_id FROM feishu_admin.msg_consumer_checkpoint WHERE conversation_id=${g.id}`
  expect(checkpoint).toEqual([{consumer_name:jobKind,last_event_seq:e!.event_seq,last_event_id:e!.public_id}])
  const dispatch=await db.admin`SELECT payload,state FROM feishu_admin.platform_job WHERE kind='messenger.push_dispatch' AND source_event_id=${notices[0]!.public_id}`
  expect(dispatch).toEqual([{payload:{notification_id:notices[0]!.public_id,event_id:e!.public_id,conversation_id:g.id},state:'pending'}])
  const [root]=await db.admin`SELECT public_id,state,attempts FROM feishu_admin.platform_job WHERE kind=${jobKind} AND source_event_id=${e!.public_id}`
  expect(root).toMatchObject({state:'succeeded',attempts:1})
  const receipt=await db.admin`SELECT consumer,result_hash FROM feishu_admin.platform_consumer_receipt WHERE consumer=${jobKind}`
  expect(receipt).toHaveLength(1)
  recordLarkEvidence('database',{job:jobKind,notices,checkpoint,dispatch,receipt,root})
  await db.admin`UPDATE feishu_admin.platform_job SET state='pending',available_at=now() WHERE public_id=${root!.public_id}`
  await processOne(peerWorker)
  expect(await db.admin`SELECT public_id,kind,recipient_participant_id,dedup_key FROM feishu_admin.msg_notification WHERE conversation_id=${g.id}`).toEqual(notices)
  expect(await db.admin`SELECT payload,state FROM feishu_admin.platform_job WHERE kind='messenger.push_dispatch' AND source_event_id=${notices[0]!.public_id}`).toEqual(dispatch)
},90000)


it('TC-MSG-FANOUT-REPLAY pending earlier event blocks a later job and stale membership cannot receive old messages',async()=>{
  const a=await person(),b=await person(a.tenant),g=await group(a,b)
  const first=ok(await request(a,'messageSend',sendText(g.publicId)))
  const second=ok(await request(a,'messageSend',sendText(g.publicId,'second')))
  const [early,late]=await db.admin`SELECT j.public_id,j.payload FROM feishu_admin.platform_job j JOIN feishu_admin.msg_event e ON e.public_id=j.source_event_id WHERE j.kind=${jobKind} AND e.conversation_id=${g.id} ORDER BY e.event_seq`
  await db.admin`UPDATE feishu_admin.platform_job SET available_at=now()+interval '1 hour' WHERE public_id=${early!.public_id}`
  expect(await peerWorker.runOnce()).toBe(true)
  expect(events.at(-1)).toMatchObject({event:'retry_scheduled',kind:jobKind,jobId:late!.public_id})
  const delayed=await db.admin`SELECT state,attempts,last_error_code FROM feishu_admin.platform_job WHERE public_id=${late!.public_id}`
  expect(delayed).toEqual([{state:'pending',attempts:1,last_error_code:'NOTIFICATION_GAP'}])
  expect(await db.admin`SELECT id FROM feishu_admin.msg_notification WHERE conversation_id=${g.id}`).toEqual([])
  await db.admin`UPDATE feishu_admin.platform_job SET available_at=now(),state='running',lease_owner='crashed',lease_token=${randomUUID()},lease_until=now()-interval '1 second',attempts=1 WHERE public_id=${early!.public_id}`
  await db.admin`UPDATE feishu_admin.msg_personal_state SET muted=true WHERE participant_id=${g.reader}`
  await processOne()
  const [projected]=ok(await request(b,'notificationList')).items
  expect(projected).toEqual({kind:'message',message_id:first.id,conversation_id:g.publicId,seen:false,id:expect.any(String)})
  expect(await db.admin`SELECT id FROM feishu_admin.platform_job WHERE kind='messenger.push_dispatch' AND source_event_id=${projected.id}`).toEqual([])
  await db.admin`UPDATE feishu_admin.msg_participant SET state='removed',left_at=now(),membership_version=membership_version+1 WHERE id=${g.reader}`
  await db.admin`UPDATE feishu_admin.msg_membership_epoch SET valid_to_version=valid_from_version+1,left_at=now() WHERE participant_id=${g.reader}`
  await db.admin`UPDATE feishu_admin.platform_job SET available_at=now() WHERE public_id=${late!.public_id}`
  await processOne(peerWorker)
  const jobs=await db.admin`SELECT state,attempts FROM feishu_admin.platform_job WHERE public_id IN (${early!.public_id},${late!.public_id}) ORDER BY id`
  expect(jobs).toEqual([{state:'succeeded',attempts:2},{state:'succeeded',attempts:2}])
  const checkpoint=await db.admin`SELECT last_event_seq FROM feishu_admin.msg_consumer_checkpoint WHERE conversation_id=${g.id}`
  expect(checkpoint).toEqual([{last_event_seq:second.event_seq}])
  const notices=await db.admin`SELECT public_id FROM feishu_admin.msg_notification WHERE conversation_id=${g.id}`
  expect(notices).toEqual([{public_id:projected.id}])
  recordLarkEvidence('database',{job:jobKind,delayed,jobs,notices,checkpoint})
},90000)

it('TC-MSG-FANOUT-BATCH 102 participants, a durable continuation and no duplicate notice after an interrupted root replay',async()=>{
  const a=await person()
  const invited=Array.from({length:101},(_,i)=>({id:randomUUID(),name:'Alert recipient '+i}))
  await db.admin.begin(async tx=>{
    await tx.unsafe('INSERT INTO feishu_admin.member(tenant_id,public_id,display_name,account_status) VALUES '+invited.map(()=>"(?,?,?,'active')").join(','),invited.flatMap(x=>[a.tenant,x.id,x.name]))
    await tx`INSERT INTO feishu_admin.tenant_account(tenant_id,member_id,status) SELECT tenant_id,id,'active' FROM feishu_admin.member WHERE tenant_id=${a.tenant} AND id<>${a.member}`
    const rows=await tx`SELECT id FROM feishu_admin.tenant_account WHERE tenant_id=${a.tenant} AND member_id<>${a.member} ORDER BY id`
    await tx.unsafe('INSERT INTO feishu_admin.tenant_account_credential(tenant_id,tenant_account_id,kind,credential_key,status,verifier,enabled_at) VALUES '+rows.map(()=>"(?,?,'password',?,'enabled','synthetic-proven-password',now())").join(','),rows.flatMap(x=>[a.tenant,x.id,randomUUID()]))
  })
  const group=ok(await request(a,'groupCreate',{name:'Alert paged fanout',member_ids:invited.map(m=>({tenant_id:a.tenantPublic,member_id:m.id}))}))
  const sent=ok(await request(a,'messageSend',sendText(group.id)))
  const [e]=await db.admin`SELECT e.public_id,e.event_seq,e.conversation_id FROM feishu_admin.msg_event e JOIN feishu_admin.msg_message m ON m.id=e.message_id WHERE m.public_id=${sent.id}`
  const projected=()=>db.admin`SELECT recipient_participant_id FROM feishu_admin.msg_notification WHERE conversation_id=${e!.conversation_id} ORDER BY recipient_participant_id`
  const jobs=()=>db.admin`SELECT public_id,payload,state FROM feishu_admin.platform_job WHERE kind=${jobKind} AND source_event_id=${e!.public_id} ORDER BY id`
  const participants=await db.admin`SELECT id,member_id FROM feishu_admin.msg_participant WHERE conversation_id=${e!.conversation_id} ORDER BY id`
  expect(participants).toHaveLength(102)
  const expected=(n:number)=>participants.slice(0,n).filter(p=>p.member_id!==a.member).map(p=>({recipient_participant_id:p.id}))
  await processOne()
  expect(await projected()).toEqual(expected(100))
  const [root,continuation]=await jobs()
  expect(root).toMatchObject({state:'succeeded',payload:{after:'0'}})
  expect(continuation).toMatchObject({state:'pending',payload:{after:participants[99]!.id}})
  expect(await db.admin`SELECT last_event_seq FROM feishu_admin.msg_consumer_checkpoint WHERE conversation_id=${e!.conversation_id}`).toEqual([{last_event_seq:'0'}])
  await db.admin`UPDATE feishu_admin.platform_job SET state='pending',available_at=now()-interval '1 minute',finished_at=NULL WHERE public_id=${root!.public_id}`
  await processOne(peerWorker)
  expect(await projected()).toEqual(expected(100))
  expect(await jobs()).toHaveLength(2)
  await processOne()
  assertLarkApiData('messageSend','every non-sender participant receives exactly one committed projection',await projected(),expected(102))
  const dispatched=await db.admin`SELECT n.recipient_participant_id FROM feishu_admin.msg_notification n JOIN feishu_admin.platform_job j ON j.source_event_id=n.public_id WHERE n.conversation_id=${e!.conversation_id} AND j.kind='messenger.push_dispatch' ORDER BY n.recipient_participant_id`
  expect(dispatched).toEqual(expected(102))
  const checkpoint=await db.admin`SELECT last_event_seq,last_event_id FROM feishu_admin.msg_consumer_checkpoint WHERE conversation_id=${e!.conversation_id}`
  expect(checkpoint).toEqual([{last_event_seq:e!.event_seq,last_event_id:e!.public_id}])
  recordLarkEvidence('database',{job:jobKind,checkpoint,pages:await jobs(),dispatchCount:dispatched.length})
},180000)


it('TC-MSG-NOTICE-EPOCH a new membership with historical message visibility cannot inherit old alerts',async()=>{
  const {a,b,g,msg,body}=await fixture()
  const [sent]=ok(await request(a,'urgentCreate',body))
  await db.admin`INSERT INTO feishu_admin.msg_mention(public_id,conversation_id,message_id,participant_id) VALUES(${randomUUID()},${g.id},${msg.internal},${g.reader})`
  await db.admin`UPDATE feishu_admin.msg_membership_epoch SET valid_to_version=valid_from_version+1,left_at=now() WHERE participant_id=${g.reader}`
  await db.admin`UPDATE feishu_admin.msg_participant SET membership_version='2',joined_at=now() WHERE id=${g.reader}`
  await db.admin`UPDATE feishu_admin.msg_conversation SET member_set_version=member_set_version+2 WHERE id=${g.id}`
  await db.admin`INSERT INTO feishu_admin.msg_membership_epoch(public_id,conversation_id,participant_id,membership_version,valid_from_version,history_from_seq,unread_from_seq,joined_at) VALUES(${randomUUID()},${g.id},${g.reader},2,${String(BigInt(g.version)+2n)},1,2,now())`
  await db.admin`UPDATE feishu_admin.msg_personal_state SET membership_version=2,unread_from_seq=2 WHERE participant_id=${g.reader}`
  const before=await snapshot()
  denied(await request(b,'urgentAck',{urgent_id:sent.id}),'NOT_FOUND')
  expect(ok(await request(b,'notificationList'))).toEqual({items:[],next_cursor:null})
  expect(ok(await request(b,'mentionList'))).toEqual({items:[],next_cursor:null})
  expect(await snapshot()).toEqual(before)
},90000)


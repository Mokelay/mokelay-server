import { messengerFetch, documentedRequest } from '../helpers/messenger-documented'
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createServer, type Server } from 'node:http'
import { createApp, createRouter, toNodeListener } from 'h3'
import { beforeAll, afterAll, it, expect } from 'vitest'
import { executeDatasourceTransaction } from 'mokelay-server-core/utils/db'
import { createLarkApplication } from '../../server/utils/lark/application'
import { createLarkMysqlTestDatabase } from '../helpers/lark-mysql'
import { endpoint, messengerBulletinRelease, type BulletinOperation } from '../helpers/messenger-bulletin-release'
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
  const release = await messengerBulletinRelease()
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
async function request(actor:Person, operation:BulletinOperation, value:Body={}, key:string=randomUUID(), native=false, documentedCsv=false) {
  const method = operation==='announcementGet'||operation==='memberExport' ? 'GET':'POST'
  const headers = { ...(native ? actor.bearer:actor.cookie), 'content-type':'application/json',
    ...(method==='GET'?{}:{'Idempotency-Key':key}) }
  const path=endpoint(operation)
  const query=method==='GET'?new URLSearchParams(Object.entries(value).map(([k,v])=>[k,String(v)])):new URLSearchParams()
  const url=base+path+(query.size?'?'+query:'')
  const init={method,headers,...(method==='POST'?{body:JSON.stringify(value)}:{})}
  const res=(documentedCsv ? await documentedRequest(new URL(url),init,undefined,'csv') : undefined) ?? await messengerFetch(url,init)
  const csv=res.headers.get('content-type')?.includes('text/csv')
  const body=csv ? await res.text() : await res.json()
  recordLarkEvidence('http',{operationId:operation,request:{method,path,headers,query:Object.fromEntries(query),body:method==='POST'?value:undefined},
    response:{status:res.status,headers:Object.fromEntries(res.headers),body:csv?{csvBytes:Buffer.byteLength(body),sha256:createHash('sha256').update(body).digest('hex')}:body}})
  if(operation==='memberExport') return {body,status:res.status,headers:Object.fromEntries(res.headers)}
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
  for (const key of ['conversation','participant','membership_epoch','account_sync_state','account_event','account_conversation','message','announcement','personal_state','event','audit','label','label_conversation','idempotency']) {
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

const content=(text:string)=>({schema_version:1,blocks:[{node_id:'root',type:'paragraph',children:[{node_id:'line',type:'text',text}]}]})
const announcement=(g:Group,text:string,expected_version=0)=>({conversation_id:g.publicId,content:content(text),expected_version})
const entries=(g:Group)=>db.admin`SELECT id,public_id,body_json,plain_text,publisher_participant_id,DATE_FORMAT(published_at,'%Y-%m-%dT%H:%i:%s.%fZ') AS published_at,row_version FROM feishu_admin.msg_announcement WHERE conversation_id=${g.id}`
const notices=(g:Group)=>db.admin`SELECT public_id,id,message_type,sender_participant_id,seq,created_event_seq,plain_text,DATE_FORMAT(sent_at,'%Y-%m-%dT%H:%i:%s.%fZ') AS sent_at,recipient_count FROM feishu_admin.msg_message WHERE conversation_id=${g.id} AND message_type='system' ORDER BY seq`
async function restrict(g:Group,b:Person) {
  const [row]=await db.admin`SELECT settings FROM feishu_admin.msg_conversation WHERE id=${g.id}`
  await db.admin`UPDATE feishu_admin.msg_conversation SET settings=${JSON.stringify({...row!.settings,announcement:'managers'})} WHERE id=${g.id}`
  await db.admin`UPDATE feishu_admin.msg_participant SET role='admin' WHERE member_id=${b.member} AND conversation_id=${g.id}`
}
it('TC-MSG-ANNOUNCE-PUBLISH: 5000 Unicode codepoints, one system message, outbox, durable job, masked replay receipt and current edit ability',async()=>{
  const {a,b,c,g,A,base}=await fixture()
  await restrict(g,b)
  const key=randomUUID(), text='📜'.repeat(5000), cmd=announcement(g,text)
  const before=await snapshot()
  denied(await request(c,'announcementGet',base),'NOT_FOUND')
  denied(await request(c,'announcementUpdate',cmd),'FORBIDDEN')
  denied(await request(a,'announcementUpdate',announcement(g,'first',1)),'VERSION_CONFLICT')
  expect(await snapshot()).toEqual(before)
  const published=ok(await request(a,'announcementUpdate',cmd,key))
  const rows=await entries(g)
  expect(rows).toHaveLength(1)
  const record=rows[0]!
  expect(record).toMatchObject({publisher_participant_id:A.id,row_version:'1',plain_text:text,body_json:cmd.content})
  const expected={id:record.public_id,version:1,content:cmd.content,published_at:record.published_at,can_edit:true,
    publisher:{tenant_id:a.tenantPublic,member_id:a.memberPublic,display_name:a.name}}
  assertLarkApiData('announcementUpdate','author and body match the committed announcement',published,expected)
  const [system]=await notices(g)
  expect(system).toMatchObject({sender_participant_id:A.id,recipient_count:'2',sent_at:record.published_at,plain_text:'群公告已更新。'})
  const [event]=await eventLog(g)
  expect(event).toMatchObject({event_type:'message.created',event_seq:system!.created_event_seq,
      payload:{message_id:system!.public_id,message_seq:system!.seq,conversation_id:g.publicId}})
  const [job]=await db.admin`SELECT kind,state FROM feishu_admin.platform_job WHERE kind='messenger.notification' AND tenant_id=${a.tenant}`
  expect(job).toMatchObject({kind:'messenger.notification',state:'pending'})
  const [receipt]=await db.admin`SELECT result_json FROM feishu_admin.msg_idempotency WHERE operation_id='announcementUpdate' AND idempotency_key=${key}`
  expect(receipt!.result_json).toEqual({id:g.publicId,operation:'announcementUpdate',version:1})
  const after=await snapshot()
  assertLarkApiData('announcementGet','the authorized reader gets the exact committed public projection without edit privilege',
    ok(await request(c,'announcementGet',base,key,true)),{...expected,can_edit:false})
  expect(ok(await request(b,'announcementGet',base))).toEqual(expected)
  expect(ok(await request(a,'announcementUpdate',cmd,key,true))).toEqual(expected)
  denied(await request(a,'announcementUpdate',announcement(g,'different'),key),'IDEMPOTENCY_CONFLICT')
  expect(await snapshot()).toEqual(after)
},90000)

it('TC-MSG-ANNOUNCE-CONFLICT: invalid AST, empty body, duplicate IDs, forbidden link, 5001 codepoints and a late database failure leave all rows intact',async()=>{
  const {a,b,c,g}=await fixture()
  await restrict(g,b)
  const before=await snapshot(), cmd=announcement(g,'good')
  for (const body of [
    announcement(g,'   '),announcement(g,'😀'.repeat(5001)),
    {...cmd,content:{...cmd.content,blocks:[cmd.content.blocks[0],cmd.content.blocks[0]]}},
    {...cmd,content:{...cmd.content,blocks:[{node_id:'p',type:'paragraph',children:[{node_id:'u',type:'link',url:'javascript:alert(0)',label:'Unsafe'}]}]}},
  ]) {
    const result=await request(a,'announcementUpdate',body)
    expect(result.ok).toBe(false)
    expect(['CONTENT_INVALID','VALIDATION_FAILED']).toContain(result.error.code)
  }
  denied(await request(a,'announcementUpdate',{...cmd,expected_version:-1}),'VALIDATION_FAILED')
  denied(await request(c,'announcementUpdate',cmd),'FORBIDDEN')
  failBeforeCommit=true
  expect((await request(b,'announcementUpdate',cmd)).ok).toBe(false)
  expect(failBeforeCommit).toBe(false)
  expect(await snapshot()).toEqual(before)
  expect(await db.admin`SELECT id FROM feishu_admin.platform_job WHERE kind='messenger.notification' AND tenant_id=${a.tenant}`).toHaveLength(0)
},60000)

it('TC-MSG-ANNOUNCE-CONFLICT: two editors compete for version 1, only one advances the message and event streams',async()=>{
  const {a,b,c,g,base}=await fixture()
  await restrict(g,b)
  const first=ok(await request(a,'announcementUpdate',announcement(g,'version one')))
  const pair=await Promise.all([request(a,'announcementUpdate',announcement(g,'owner',1)),request(b,'announcementUpdate',announcement(g,'manager',1))])
  expect(pair.filter(r=>r.ok)).toHaveLength(1)
  denied(pair.find(r=>!r.ok),'VERSION_CONFLICT')
  const winner=ok(pair.find(r=>r.ok)), [row]=await entries(g)
  expect(row).toMatchObject({public_id:first.id,row_version:'2',body_json:winner.content,publisher_participant_id:g.participant(pair[0].ok?a:b).id})
  assertLarkApiData('announcementUpdate','both winner and reader reflect the same version, one system event per commit',
    {winner,events:(await eventLog(g)).filter(e=>e.event_type==='message.created').length,system:(await notices(g)).length},
    {winner:{...ok(await request(c,'announcementGet',base)),can_edit:true},events:2,system:2})
},60000)

async function exportPolicy(actor:Person) {
  await db.admin`INSERT INTO feishu_admin.msg_policy(public_id,tenant_id,edit_window_seconds,recall_window_seconds,group_limit,member_export_allowed) VALUES(${randomUUID()},${actor.tenant},86400,86400,5000,true) ON CONFLICT(tenant_id) DO UPDATE SET member_export_allowed=true`
}
const audits=(g:Group)=>db.admin`SELECT tenant_id,actor_member_id,details,outcome,request_id FROM feishu_admin.msg_audit WHERE action='memberExport' AND conversation_id=${g.id} ORDER BY id`
it('TC-MSG-ADMIN-EXPORT: private UUID CSV requires the current owner and enabled policy on every download, including session revocation',async()=>{
  const {a,b,g,base}=await fixture(), foreign=await person()
  const before=await snapshot()
  for(const [actor,status,code] of [[a,403,'EXPORT_DISABLED'],[b,403,'FORBIDDEN'],[foreign,404,'NOT_FOUND']] as const) {
    const result=await request(actor,'memberExport',base)
    denied(result.body,code)
    expect(result.status).toBe(status)
  }
  expect(await snapshot()).toEqual(before)
  await exportPolicy(a)
  const first=await request(a,'memberExport',base)
  expect(first).toMatchObject({status:200,headers:{'content-type':'text/csv; charset=utf-8','content-disposition':'attachment; filename="members.csv"','cache-control':'private, no-store','x-content-type-options':'nosniff'}})
  const second=await request(a,'memberExport',base,randomUUID(),true)
  expect(second.body).toEqual(first.body)
  const log=await audits(g)
  expect(log).toHaveLength(2)
  expect(new Set(log.map(e=>e.request_id)).size).toBe(2)
  for(const entry of log)expect(entry).toMatchObject({tenant_id:a.tenant,actor_member_id:a.member,outcome:'success',
    details:{resource_id:g.publicId,version:String(g.version),count:3}})
  await db.admin`UPDATE feishu_admin.msg_policy SET member_export_allowed=false WHERE tenant_id=${a.tenant}`
  const closed=await request(a,'memberExport',base)
  denied(closed.body,'EXPORT_DISABLED')
  expect(closed.status).toBe(403)
  await exportPolicy(a)
  await db.admin`UPDATE feishu_admin.login_session SET revoked_at=now() WHERE id=${a.session}`
  const revoked=await request(a,'memberExport',base)
  expect(revoked.status).toBe(401)
  denied(revoked.body,'SESSION_REVOKED')
  assertLarkApiData('memberExport','one metadata-only audit per successful download, none after revocation',await audits(g),log)
},60000)

it('TC-MSG-ADMIN-EXPORT: four columns alone, quoted names with embedded delimiters, formula-safe local and external values',async()=>{
  const a=await person(), peer=await person(undefined,'=External')
  const names=['=SUM(1,2)','+123','-1','@formula','\tvalue','\nvalue','\rvalue','"quoted",normal','\u200b +1']
  const members:Person[]=[]
  for(const value of names)members.push(await person(a.tenant,value))
  await db.admin`INSERT INTO feishu_admin.ct_pair(public_id,left_tenant_id,left_member_id,right_tenant_id,right_member_id,state,connected_at) VALUES(${randomUUID()},${a.tenant},${a.member},${peer.tenant},${peer.member},'connected',now())`
  await db.admin`UPDATE feishu_admin.tenant SET name='@External Org' WHERE id=${peer.tenant}`
  const g=await group(a,...members,peer)
  await exportPolicy(a)
  const response=await request(a,'memberExport',{conversation_id:g.publicId},randomUUID(),false,true)
  expect(response.status,JSON.stringify(response.body)).toBe(200)
  const rows=await db.admin`SELECT p.member_id,p.role,DATE_FORMAT(p.joined_at,'%Y-%m-%dT%H:%i:%s.%fZ') AS joined_at,m.display_name,t.name FROM feishu_admin.msg_participant p JOIN feishu_admin.member m ON p.member_id=m.id JOIN feishu_admin.tenant t ON p.identity_tenant_id=t.id WHERE p.conversation_id=${g.id} AND p.state='joined' ORDER BY p.id`
  const expected=['显示名,来源组织,群角色,加入时间',...rows.map(r=>{
    const display=r.member_id===a.member?'Actor':r.display_name==='"quoted",normal'?'""quoted"",normal':"'"+r.display_name
    const source=r.member_id===peer.member?"'@External Org":'Messenger Group'
    return '"'+display+'","'+source+'","'+r.role+'","'+r.joined_at+'"'
  }),''].join('\r\n')
  expect(response.body).toEqual(expected)
  assertLarkApiData('memberExport','SHA256 over four-column, formula-safe CSV matches every currently visible MySQL row and join timestamp',
    createHash('sha256').update(response.body).digest('hex'),createHash('sha256').update(expected).digest('hex'))
  expect(JSON.stringify(await audits(g))).not.toContain('External')
},60000)


it('TC-MSG-ADMIN-EXPORT / TC-MSG-GROUP-CAPACITY: 5000 currently joined rows match the complete CSV by count, order and digest',async()=>{
  const a=await person()
  await exportPolicy(a)
  const ids:string[]=[]
  for(let i=0;i<4999;i+=1000) {
    const seeds=Array.from({length:Math.min(1000,4999-i)},(_,n)=>({id:randomUUID(),label:'Member '+(i+n)}))
    const marks=seeds.map(()=>'?').join(',')
    await db.admin.begin(async tx=>{
      await tx.unsafe('INSERT INTO feishu_admin.member(tenant_id,public_id,display_name,account_status) VALUES '+seeds.map(()=>"(?,?,?,'active')").join(','),seeds.flatMap(v=>[a.tenant,v.id,v.label]))
      await tx.unsafe("INSERT INTO feishu_admin.tenant_account(tenant_id,member_id,status) SELECT tenant_id,id,'active' FROM feishu_admin.member WHERE tenant_id=? AND public_id IN ("+marks+')',[a.tenant,...seeds.map(v=>v.id)])
      const accounts=await tx.unsafe('SELECT a.id FROM feishu_admin.member m JOIN feishu_admin.tenant_account a ON a.tenant_id=m.tenant_id AND a.member_id=m.id WHERE m.tenant_id=? AND m.public_id IN ('+marks+')',[a.tenant,...seeds.map(v=>v.id)])
      expect(accounts).toHaveLength(seeds.length)
      await tx.unsafe('INSERT INTO feishu_admin.tenant_account_credential(tenant_id,tenant_account_id,kind,credential_key,status,verifier,enabled_at) VALUES '+accounts.map(()=>"(?,?,'password',?,'enabled','test-only-password',now())").join(','),accounts.flatMap(v=>[a.tenant,v.id,randomUUID()]))
    })
    ids.push(...seeds.map(v=>v.id))
  }
  const g=ok(await request(a,'groupCreate',{name:'CSV capacity',member_ids:ids.slice(0,2).map(member_id=>({member_id,tenant_id:a.tenantPublic}))}))
  // This capacity test measures only export. Seed remaining active seats directly.
  await db.admin`INSERT INTO feishu_admin.msg_participant(public_id,conversation_id,identity_tenant_id,member_id,history_from_seq,joined_at,membership_version)
    SELECT uuid(),c.id,m.tenant_id,m.id,1,now(),1 FROM feishu_admin.member m
    JOIN feishu_admin.msg_conversation c ON c.public_id=${g.id} LEFT JOIN feishu_admin.msg_participant p ON p.conversation_id=c.id AND p.member_id=m.id
    WHERE m.tenant_id=${a.tenant} AND p.id IS NULL ORDER BY m.id`
  await db.admin`UPDATE feishu_admin.msg_conversation SET active_member_count=5000 WHERE public_id=${g.id}`
  async function verify(tenantCount:number){
  const before=performance.now()
  const csv=await request(a,'memberExport',{conversation_id:g.id})
  const elapsed=performance.now()-before
  if(csv.status!==200)throw Error(JSON.stringify(csv.body))
  const rows=await db.admin`SELECT p.role,DATE_FORMAT(p.joined_at,'%Y-%m-%dT%H:%i:%s.%fZ') AS joined_at,m.display_name,t.name FROM feishu_admin.msg_participant p JOIN feishu_admin.member m ON p.member_id=m.id JOIN feishu_admin.tenant t ON p.identity_tenant_id=t.id JOIN feishu_admin.msg_conversation c ON c.id=p.conversation_id WHERE c.public_id=${g.id} AND p.state='joined' ORDER BY p.id`
  expect(rows).toHaveLength(5000)
  const expected=['显示名,来源组织,群角色,加入时间',...rows.map(row=>'"'+row.display_name+'","'+row.name+'","'+row.role+'","'+row.joined_at+'"'),''].join('\r\n')
  const digest=(text:string)=>({rows:text.split('\r\n').length-2,sha256:createHash('sha256').update(text).digest('hex')})
  assertLarkApiData('memberExport','all 5000 joined rows in deterministic order including exact display names and join times',digest(csv.body),digest(expected))
  recordLarkEvidence('database',{operationId:'memberExport',memberCount:rows.length,tenantCount,milliseconds:elapsed,bytes:Buffer.byteLength(csv.body)})
  }
  await verify(1)
  // Keep the 5000-member group. Replace alternating non-owner identities
  // with existing members of a second organization to interleave sort keys.
  const foreign=await person(undefined,'Second org')
  await db.admin`UPDATE feishu_admin.tenant SET name='Organization B' WHERE id=${foreign.tenant}`
  await db.admin`INSERT INTO feishu_admin.member(tenant_id,public_id,display_name,account_status)
    SELECT ${foreign.tenant},concat('peer-',m.public_id),concat('Peer ',m.display_name),'active'
    FROM feishu_admin.msg_participant p JOIN feishu_admin.member m ON m.id=p.member_id
    JOIN feishu_admin.msg_conversation c ON c.id=p.conversation_id
    WHERE c.public_id=${g.id} AND p.role='member' AND MOD(p.id,2)=1`
  await db.admin`INSERT INTO feishu_admin.tenant_account(tenant_id,member_id,status)
    SELECT tenant_id,id,'active' FROM feishu_admin.member WHERE tenant_id=${foreign.tenant} AND public_id LIKE 'peer-%'`
  await db.admin`UPDATE feishu_admin.msg_participant p JOIN feishu_admin.member m ON m.id=p.member_id
    JOIN feishu_admin.member peer ON peer.public_id=concat('peer-',m.public_id) AND peer.tenant_id=${foreign.tenant}
    JOIN feishu_admin.msg_conversation c ON c.id=p.conversation_id
    SET p.member_id=peer.id,p.identity_tenant_id=peer.tenant_id WHERE c.public_id=${g.id}`
  await db.admin`UPDATE feishu_admin.msg_conversation SET governance_kind='external',member_set_version=member_set_version+1 WHERE public_id=${g.id}`
  const peers=await db.admin`SELECT id FROM feishu_admin.msg_participant WHERE identity_tenant_id=${foreign.tenant}`
  expect(peers.length).toBeGreaterThan(2498)
  await verify(2)
},210000)

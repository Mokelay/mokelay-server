import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { resolve } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest'
import type { SQL } from 'drizzle-orm'
import { MySqlDialect } from 'drizzle-orm/mysql-core'
import { executeDatasourceTransaction } from 'mokelay-server-core/utils/db'
import { authService } from '../helpers/lark-auth'
import { larkCandidateRelease } from '../helpers/lark-candidate-release'
import { createLarkApplication } from '../../server/utils/lark/application'
import { createServer } from 'node:http'
import { createApp, createRouter, toNodeListener } from 'h3'
import { auditedFetch as fetch, assertLarkApiData, recordLarkEvidence } from '../helpers/lark-evidence'
import { startLarkWeb, stopLarkProcess } from '../helpers/lark-process'
let service:Awaited<ReturnType<typeof authService>>,routes:Record<string,string>,afterCandidate:(()=>Promise<void>)|undefined
let auxiliary:Awaited<ReturnType<typeof withoutMessenger>>
const saved:Record<string,string|undefined>={}
const adapters=[{kind:'call',key:'default',path:'/calls?mode=contact'},{kind:'okr',key:'default',path:'/okr'},{kind:'message',key:'default',path:'/messenger/direct'},{kind:'group',key:'default',path:'/messenger/group'},{kind:'helpdesk',key:'hd-ready',path:'/support/it'},{kind:'helpdesk',key:'hd-long',path:'/'+ 'x'.repeat(500)}]
beforeAll(async()=>{
 for(const[k,v]of Object.entries({LARK_AUTH_SESSION_KEY_B64:randomBytes(32).toString('base64'),LARK_ORGANIZATION_CURSOR_KEY_B64:randomBytes(32).toString('base64'),LARK_CONTACTS_ADAPTERS_JSON:JSON.stringify(adapters)})){saved[k]=process.env[k];process.env[k]=v}
 service=await authService({executeTransaction:async(ds,run,options)=>await executeDatasourceTransaction(ds,execute=>run(async <T extends Record<string,unknown>>(query:SQL)=>{const result=await execute<T>(query),sql=new MySqlDialect().sqlToQuery(query).sql;if(afterCandidate&&sql.startsWith('SELECT')&&sql.includes('AS `conversation_public_id`')){const hook=afterCandidate;afterCandidate=undefined;await hook()}return result}),options)})
 const {http}=(await service.application.snapshot()).manifest
 const contacts=http.filter(e=>e.module==='contacts')
 routes=Object.fromEntries(contacts.map(e=>[e.origin.operationId,e.path]))
 for(const entry of contacts)expect(routes[entry.origin.operationId]).toBe('/api/lark/'+entry.uuid)
 for(const id of ['directCreate','messageSend','conversationGet','messageList'])
   expect(http.some(e=>e.module==='messenger'&&e.origin.operationId===id&&e.path==='/api/lark/'+e.uuid)).toBe(true)
 auxiliary=await withoutMessenger()
},120000)
beforeEach(async()=>{afterCandidate=undefined;process.env.LARK_CONTACTS_ADAPTERS_JSON=JSON.stringify(adapters);await service.db.admin`TRUNCATE feishu_admin.tenant,feishu_admin.browser_session,feishu_admin.login_identifier,feishu_admin.auth_event,feishu_admin.auth_idempotency,feishu_admin.platform_job,feishu_admin.platform_consumer_receipt,feishu_admin.auth_rate_limit_bucket CASCADE`})
afterEach(async()=>{afterCandidate=undefined;recordLarkEvidence('database',{members:await service.db.admin`SELECT public_id,tenant_id,account_status,employment_status,row_version FROM feishu_admin.member ORDER BY id`,participants:await service.db.admin`SELECT conversation_id,identity_tenant_id,member_id,state,membership_version FROM feishu_admin.msg_participant ORDER BY id`,sideEffects:await sideEffects()})})
afterAll(async()=>{if(auxiliary)await auxiliary.close();if(service)await service.close();for(const[k,v]of Object.entries(saved))if(v===undefined)delete process.env[k];else process.env[k]=v})
async function actor(){const browser=await service.browser(),a=await service.account(browser,{provenPassword:true});return{browser,a,headers:{cookie:a.cookie,'x-account-context':a.session.public_id}}}
type Actor=Awaited<ReturnType<typeof actor>>
const identity=(a:Actor)=>({tenant_id:a.a.tenant.public_id as string,member_id:a.a.member.public_id as string})
async function local(a:Actor){const[row]=await service.db.admin`INSERT INTO feishu_admin.member(tenant_id,public_id,display_name,account_status) VALUES (${a.a.tenant.id},${randomUUID()},'Action target','active') RETURNING id,public_id`;return{row:row!,identity:{tenant_id:a.a.tenant.public_id as string,member_id:row!.public_id as string}}}
async function pair(a:Actor,b:Actor){const[left,right]=BigInt(a.a.member.id)<BigInt(b.a.member.id)?[a,b]:[b,a];const[row]=await service.db.admin`INSERT INTO feishu_admin.ct_pair(public_id,left_tenant_id,left_member_id,right_tenant_id,right_member_id,state,connected_at) VALUES (${randomUUID()},${left.a.tenant.id},${left.a.member.id},${right.a.tenant.id},${right.a.member.id},'connected',now()) RETURNING id`;return row!}
async function participate(row:any,a:Actor,state='joined'){await service.db.admin`INSERT INTO feishu_admin.msg_participant(public_id,conversation_id,identity_tenant_id,member_id,role,state,history_from_seq,joined_at,membership_version) VALUES (${randomUUID()},${row.id},${a.a.tenant.id},${a.a.member.id},'member',${state},1,now(),1)`}
async function group(owner:Actor,kind='group'){const[row]=await service.db.admin`INSERT INTO feishu_admin.msg_conversation(public_id,owner_tenant_id,owner_member_id,kind,governance_kind,name,next_seq,member_limit,settings) VALUES (${randomUUID()},${owner.a.tenant.id},${owner.a.member.id},${kind},'normal','Action group',1,5000,'{}') RETURNING id,public_id`;await participate(row,owner);if(kind==='group')await service.db.admin`INSERT INTO feishu_admin.msg_group_origin(public_id,conversation_id,creator_tenant_id,creator_member_id) VALUES (${randomUUID()},${row!.id},${owner.a.tenant.id},${owner.a.member.id})`;return row!}
async function desk(a:Actor,key:string,base='all',status='enabled'){const[s]=await service.db.admin`INSERT INTO feishu_admin.scope_set(tenant_id,name,domain,base_mode) VALUES (${a.a.tenant.id},'Desk scope','people',${base}) RETURNING id`;const[row]=await service.db.admin`INSERT INTO feishu_admin.helpdesk(tenant_id,external_key,name,owner_id,availability_scope_id,status,settings) VALUES (${a.a.tenant.id},${key},'Action desk',${a.a.member.id},${s!.id},${status},'{}') RETURNING id,external_key`;return{id:row!.id,external_key:row!.external_key,scope_id:s!.id}}
async function command(a:Actor,body:unknown,headers:Record<string,string>={}){const r=await fetch(service.base+routes.actionResolve,{method:'POST',headers:{...a.headers,'content-type':'application/json',origin:service.base,'x-csrf-token':a.browser.csrf,...headers},body:JSON.stringify(body)});return await r.json()}
async function get(a:Actor,operation:string,query:Record<string,string>={}){return await(await fetch(service.base+routes[operation]+'?'+new URLSearchParams(query),{headers:a.headers})).json()}
function ok(r:any){expect(r,JSON.stringify(r)).toMatchObject({ok:true});return r.data}
async function sideEffects(){const db=service.db.admin;return{conversations:await db`SELECT public_id,row_version,next_seq FROM feishu_admin.msg_conversation ORDER BY id`,messages:await db`SELECT id FROM feishu_admin.msg_message ORDER BY id`,jobs:await db`SELECT id FROM feishu_admin.platform_job ORDER BY id`,outbox:await db`SELECT id FROM feishu_admin.outbox_event ORDER BY id`,audit:await db`SELECT id FROM feishu_admin.audit_event ORDER BY id`,personal:await db`SELECT id FROM feishu_admin.ct_personal ORDER BY id`,receipts:await db`SELECT id FROM feishu_admin.ct_idempotency ORDER BY id`}}
// Serve the real Contacts closure on the same private MySQL fixture with no
// public Messenger commands. Keep auxiliary calls out of the release HTTP and
// API assertion streams, which must describe only the actual published routes.
async function withoutMessenger(){
 const current=(await service.application.snapshot()).manifest
 const entries=current.http.filter(e=>e.module==='contacts'&&['actionResolve','contextGet'].includes(e.origin.operationId))
 const candidate=await larkCandidateRelease(entries,{},'contacts-without-messenger')
 const application=createLarkApplication({readAsset:candidate.readAsset})
 const snapshot=await application.snapshot()
 expect(snapshot.manifest.http.map(e=>e.origin.operationId).sort()).toEqual(['actionResolve','contextGet'])
 const app=createApp(),router=createRouter()
 router.use('/api/lark/:apiJsonUuid',application.handler)
 app.use(router)
 const server=createServer(toNodeListener(app))
 await new Promise<void>((done,fail)=>{server.once('error',fail);server.listen(0,'127.0.0.1',done)})
 const base='http://127.0.0.1:'+(server.address() as {port:number}).port
 return {
  close:async()=>{server.closeAllConnections();await new Promise<void>(done=>server.close(()=>done()))},
  async call(a:Actor,body?:object){
   const operation=body?'actionResolve':'contextGet'
   const response=await globalThis.fetch(base+routes[operation],body?{method:'POST',headers:{...a.headers,origin:service.base,
     'content-type':'application/json','x-csrf-token':a.browser.csrf},body:JSON.stringify(body)}:{headers:a.headers})
   expect(response.status).toBe(200)
   const result=ok(await response.json())
   recordLarkEvidence('database',{auxiliaryRelease:snapshot.releaseId,auxiliaryDigest:snapshot.digest,
     scenario:'without Messenger HTTP dependencies',operation,result})
   return result
  }
 }
}
const unavailable=(action:string,target:object,dependency=false)=>({action,...target,available:false,reason:dependency?'依赖接口尚未启用':'当前动作尚未接入'})
it('LARK-CT-ACTION-001: visible local and self targets return only the registered route and exact persisted identity',async()=>{
 const a=await actor(),target=await local(a),before=await sideEffects()
 for(const who of [target.identity,identity(a)])for(const[action,path]of [['call','/calls?mode=contact'],['okr','/okr']]){
  const result=ok(await command(a,{action,identity:who,...(action==='call'?{media:'voice'}:{})})),[row]=await service.db.admin`SELECT t.public_id AS tenant_id,m.public_id AS member_id FROM feishu_admin.member m JOIN feishu_admin.tenant t ON t.id=m.tenant_id WHERE m.public_id=${who.member_id}`
  assertLarkApiData('actionResolve','available action preserves the current database identity and registered relative route',result,{action,identity:row,available:true,reason:'',route:path})
 }
 expect(ok(await command(a,{action:'call',identity:target.identity,media:'video'})).route).toBe('/calls?mode=contact');expect(await sideEffects()).toEqual(before)
})
it('LARK-CT-ACTION-002: unknown, foreign, hidden, frozen, departed and deleted local members cannot resolve actions',async()=>{
 const a=await actor(),b=await actor(),t=await local(a),db=service.db.admin
 for(const who of [identity(b),{...t.identity,member_id:randomUUID()}])expect(await command(a,{action:'okr',identity:who})).toMatchObject({ok:false,error:{code:'CONTACT_UNAVAILABLE'}})
 await db`INSERT INTO feishu_admin.ct_directory_policy(tenant_id,public_id,base_visibility,external_allowed,row_version) VALUES (${a.a.tenant.id},${randomUUID()},'self',true,1)`;expect(await command(a,{action:'call',identity:t.identity,media:'video'})).toMatchObject({ok:false,error:{code:'CONTACT_UNAVAILABLE'}});await db`UPDATE feishu_admin.ct_directory_policy SET base_visibility='all' WHERE tenant_id=${a.a.tenant.id}`
 for(const state of ['frozen','departed','deleted']){if(state==='frozen')await db`UPDATE feishu_admin.member SET account_status='frozen' WHERE id=${t.row.id}`;if(state==='departed')await db`UPDATE feishu_admin.member SET employment_status='departed' WHERE id=${t.row.id}`;if(state==='deleted')await db`UPDATE feishu_admin.member SET deleted_at=now() WHERE id=${t.row.id}`;expect(await command(a,{action:'okr',identity:t.identity})).toMatchObject({ok:false,error:{code:'CONTACT_UNAVAILABLE'}});await db`UPDATE feishu_admin.member SET account_status='active',employment_status='active',deleted_at=NULL WHERE id=${t.row.id}`}
 expect(await db`SELECT id FROM feishu_admin.ct_personal`).toEqual([])
})
it('LARK-CT-ACTION-003: connected peers require both current tenant policies and active endpoint identities',async()=>{
 const a=await actor(),b=await actor(),p=await pair(a,b),db=service.db.admin,body={action:'okr',identity:identity(b)};expect(ok(await command(a,body)).available).toBe(true)
 await db`INSERT INTO feishu_admin.ct_directory_policy(tenant_id,public_id,base_visibility,external_allowed,row_version) VALUES (${b.a.tenant.id},${randomUUID()},'all',false,1)`;expect(await command(a,body)).toMatchObject({ok:false,error:{code:'EXTERNAL_DISABLED'}})
 await db`UPDATE feishu_admin.ct_directory_policy SET external_allowed=true WHERE tenant_id=${b.a.tenant.id}`;await db`UPDATE feishu_admin.tenant_account SET status='locked' WHERE id=${b.a.account.id}`;expect(await command(a,body)).toMatchObject({ok:false,error:{code:'CONTACT_UNAVAILABLE'}})
 await db`UPDATE feishu_admin.tenant_account SET status='active' WHERE id=${b.a.account.id}`;await db`UPDATE feishu_admin.ct_pair SET state='removed',removed_at=now() WHERE id=${p.id}`;expect(await command(a,body)).toMatchObject({ok:false,error:{code:'CONTACT_UNAVAILABLE'}});expect((await db`SELECT state,row_version FROM feishu_admin.ct_pair WHERE id=${p.id}`)[0]).toEqual({state:'removed',row_version:'1'})
})
it('LARK-CT-ACTION-004: message dependencies remain unavailable without creating or reusing a conversation',async()=>{
 const a=await actor(),t=await local(a),before=await sideEffects(),body={action:'message',identity:t.identity}
 expect(await auxiliary.call(a,body)).toEqual(unavailable('message',{identity:t.identity},true))
 expect(await auxiliary.call(a)).toMatchObject({identity:identity(a),capabilities:{can_message:false}})
 expect(await sideEffects()).toEqual(before)
 const [row]=await service.db.admin`SELECT t.public_id AS tenant_id,m.public_id AS member_id FROM feishu_admin.member m JOIN feishu_admin.tenant t ON t.id=m.tenant_id WHERE m.id=${t.row.id}`
 assertLarkApiData('actionResolve','published direct commands expose the registered route for the current MySQL target',ok(await command(a,body)),
  {action:'message',identity:row,available:true,reason:'',route:'/messenger/direct'})
 expect(ok(await get(a,'contextGet'))).toMatchObject({identity:identity(a),capabilities:{can_message:true}})
 expect(await sideEffects()).toEqual(before)
})
it('LARK-CT-ACTION-005: only current joined participants can resolve active owned or external groups',async()=>{
 const a=await actor(),b=await actor(),own=await group(a),external=await group(b),foreign=await group(b),direct=await group(a,'direct'),db=service.db.admin;await participate(external,a);await db`UPDATE feishu_admin.msg_conversation SET governance_kind='external' WHERE id=${external.id}`
 const before=await sideEffects()
 for(const row of [own,external]){
  const body={action:'group',resource_id:row.public_id}
  expect(await auxiliary.call(a,body)).toEqual(unavailable('group',{resource_id:row.public_id},true))
  const [joined]=await db`SELECT c.public_id FROM feishu_admin.msg_conversation c JOIN feishu_admin.msg_participant p ON p.conversation_id=c.id WHERE c.id=${row.id} AND p.member_id=${a.a.member.id} AND p.state='joined'`
  assertLarkApiData('actionResolve','published group commands expose the registered route only for a current participant',ok(await command(a,body)),
   {action:'group',resource_id:joined!.public_id,available:true,reason:'',route:'/messenger/group'})
 }
 expect(await sideEffects()).toEqual(before)
 for(const id of [foreign.public_id,direct.public_id,randomUUID()])expect(await command(a,{action:'group',resource_id:id})).toMatchObject({ok:false,error:{code:'CONTACT_UNAVAILABLE'}})
 await db`UPDATE feishu_admin.msg_participant SET state='left',left_at=now(),membership_version=2 WHERE conversation_id=${external.id} AND member_id=${a.a.member.id}`;expect(await command(a,{action:'group',resource_id:external.public_id})).toMatchObject({ok:false,error:{code:'CONTACT_UNAVAILABLE'}})
 await db`UPDATE feishu_admin.msg_conversation SET status='dissolved',dissolved_at=now() WHERE id=${own.id}`;expect(await command(a,{action:'group',resource_id:own.public_id})).toMatchObject({ok:false,error:{code:'CONTACT_UNAVAILABLE'}})
 expect(await db`SELECT id FROM feishu_admin.msg_message`).toEqual([])
})
it('LARK-CT-ACTION-006: membership revoked between candidate discovery and ordered tenant locks is rechecked',async()=>{
 const a=await actor(),b=await actor(),row=await group(b);await participate(row,a)
 afterCandidate=async()=>{await service.db.admin`UPDATE feishu_admin.msg_participant SET state='left',left_at=now(),membership_version=2 WHERE conversation_id=${row.id} AND member_id=${a.a.member.id}`}
 expect(await command(a,{action:'group',resource_id:row.public_id})).toMatchObject({ok:false,error:{code:'CONTACT_UNAVAILABLE'}});expect(afterCandidate).toBeUndefined()
})
it('LARK-CT-ACTION-007: service desk availability and registered path match the current tenant-owned row',async()=>{
 const a=await actor(),row=await desk(a,'hd-ready'),pending=await desk(a,'hd-missing'),before=await sideEffects()
 assertLarkApiData('actionResolve','available helpdesk action uses the visible persisted business key',ok(await command(a,{action:'helpdesk',resource_id:row.external_key})),{action:'helpdesk',resource_id:row.external_key,available:true,reason:'',route:'/support/it'})
 expect(ok(await command(a,{action:'helpdesk',resource_id:pending.external_key}))).toEqual(unavailable('helpdesk',{resource_id:pending.external_key}));expect(await sideEffects()).toEqual(before)
})
it('LARK-CT-ACTION-008: service desk scope changes, disabled state and foreign ownership invalidate previously resolved actions',async()=>{
 const a=await actor(),b=await actor(),row=await desk(a,'hd-ready'),db=service.db.admin;await desk(b,'hd-foreign');expect(ok(await command(a,{action:'helpdesk',resource_id:'hd-ready'})).available).toBe(true)
 await db`INSERT INTO feishu_admin.scope_member(tenant_id,scope_id,target_id,effect) VALUES (${a.a.tenant.id},${row.scope_id},${a.a.member.id},'exclude')`;expect(await command(a,{action:'helpdesk',resource_id:'hd-ready'})).toMatchObject({ok:false,error:{code:'CONTACT_UNAVAILABLE'}})
 await db`DELETE FROM feishu_admin.scope_member WHERE scope_id=${row.scope_id}`;await db`UPDATE feishu_admin.helpdesk SET status='disabled' WHERE id=${row.id}`
 for(const id of ['hd-ready','hd-foreign','hd-unknown'])expect(await command(a,{action:'helpdesk',resource_id:id})).toMatchObject({ok:false,error:{code:'CONTACT_UNAVAILABLE'}})
})
it('LARK-CT-ACTION-009: each action rejects ambiguous inputs, invalid media, caller routes and forged trusted context',async()=>{
 const a=await actor(),t=await local(a),before=await sideEffects()
 const invalid=[{}, {action:'unknown'}, {action:'call',identity:t.identity}, {action:'call',identity:t.identity,media:'screen'}, {action:'message'}, {action:'okr',identity:t.identity,media:'voice'}, {action:'message',identity:t.identity,resource_id:randomUUID()}, {action:'helpdesk'}, {action:'helpdesk',resource_id:'hd-ready',identity:t.identity}, {action:'group',resource_id:'not-uuid'}, {action:'group',resource_id:randomUUID(),media:'video'}, {action:'okr',identity:{...t.identity,member_id:''}}, {action:'okr',identity:{...t.identity,member_id:'x'.repeat(101)}}, {action:'okr',identity:t.identity,route:'https://untrusted.test'}, {action:'okr',identity:t.identity,tenant_id:a.a.tenant.id}]
 for(const input of invalid)expect(await command(a,input),JSON.stringify(input)).toMatchObject({ok:false,error:{code:'VALIDATION'}})
 expect(await sideEffects()).toEqual(before)
})
it('LARK-CT-ACTION-010: revoked sessions, disabled actors and missing CSRF cannot reuse a previous resolution',async()=>{
 const a=await actor(),b=await actor(),t=await local(a),u=await local(b),before=await sideEffects();expect(ok(await command(a,{action:'okr',identity:t.identity})).available).toBe(true)
 expect((await command(a,{action:'okr',identity:t.identity},{'x-csrf-token':''})).ok).toBe(false);await service.db.admin`UPDATE feishu_admin.login_session SET revoked_at=now() WHERE id=${a.a.session.id}`;await service.db.admin`UPDATE feishu_admin.member SET account_status='disabled' WHERE id=${b.a.member.id}`
 for(const[who,target]of [[a,t],[b,u]]as const)expect(await command(who,{action:'okr',identity:target.identity})).toMatchObject({ok:false,error:{code:'SESSION_REVOKED'}});expect(await sideEffects()).toEqual(before)
})
it('LARK-CT-ACTION-011: routes longer than the public contract are unavailable in both action and helpdesk hints',async()=>{
 const a=await actor();await desk(a,'hd-long');const hint=ok(await get(a,'helpdeskGet',{helpdesk_id:'hd-long'}));expect(hint).toMatchObject({available:true,integration_ready:false,reason:'服务台尚未接入'});expect(ok(await command(a,{action:'helpdesk',resource_id:'hd-long'}))).toEqual(unavailable('helpdesk',{resource_id:'hd-long'}))
})
it('LARK-CT-ACTION-012: generated curl reaches the packaged Web and resolves the exact current MySQL identity',async()=>{
 const a=await actor(),t=await local(a),env={...process.env};delete env.LARK_ASSET_DIR;const web=await startLarkWeb(env),directory=resolve('../../../mokelay-lark-workspace/design/contacts/tech-doc/api'),before=await sideEffects(),body={action:'call',identity:t.identity,media:'video'}
 try{const{stdout}=await promisify(execFile)('sh',[resolve(directory,'dsl-calls.sh'),'actionResolve'],{env:{...env,LARK_BASE_URL:web.base,LARK_ORIGIN:web.base,LARK_AUTH_MODE:'cookie',LARK_BROWSER_COOKIE:a.browser.cookie,LARK_ACCOUNT_COOKIE:a.a.cookie.split('; ').slice(1).join('; '),LARK_X_ACCOUNT_CONTEXT:a.a.session.public_id,LARK_CSRF_TOKEN:a.browser.csrf,LARK_REQUEST_JSON:JSON.stringify(body)},timeout:20000});const response=JSON.parse(stdout),[row]=await service.db.admin`SELECT t.public_id AS tenant_id,m.public_id AS member_id FROM feishu_admin.member m JOIN feishu_admin.tenant t ON t.id=m.tenant_id WHERE m.id=${t.row.id}`
 assertLarkApiData('actionResolve','packaged documented call resolves the current stored target without domain writes',ok(response),{action:'call',identity:row,available:true,reason:'',route:'/calls?mode=contact'});expect(await sideEffects()).toEqual(before)
 const sha=(b:Buffer)=>createHash('sha256').update(b).digest('hex');recordLarkEvidence('documentation',{runtime:'packaged Node Web',operationId:'actionResolve',openapiSha256:sha(await readFile(resolve(directory,'openapi.json'))),callsSha256:sha(await readFile(resolve(directory,'dsl-calls.sh')))});recordLarkEvidence('http',{source:'generated-curl',request:{method:'POST',path:routes.actionResolve,body},response:{status:200,body:response}})
 }finally{await stopLarkProcess(web.child)}
},60000)
it('LARK-CT-ACTION-013: missing and oversized adapters stay unavailable while the exact 500-character route remains usable',async()=>{
 const a=await actor(),t=await local(a),before=await sideEffects()
 for(const length of [0,501,500]){
  const path='/'+ 'x'.repeat(Math.max(0,length-1)),env:NodeJS.ProcessEnv={...process.env,LARK_CONTACTS_ADAPTERS_JSON:JSON.stringify(length?[{kind:'call',key:'default',path}]:[])};delete env.LARK_ASSET_DIR;const web=await startLarkWeb(env)
  try{const response=await fetch(web.base+routes.actionResolve,{method:'POST',headers:{...a.headers,'content-type':'application/json',origin:web.base,'x-csrf-token':a.browser.csrf},body:JSON.stringify({action:'call',media:'voice',identity:t.identity})}),result=ok(await response.json());expect(result).toEqual(length===500?{action:'call',identity:t.identity,available:true,reason:'',route:path}:unavailable('call',{identity:t.identity}));const context=ok(await(await fetch(web.base+routes.contextGet,{headers:a.headers})).json());expect(context.capabilities.can_call).toBe(length===500);expect(context.capabilities.can_okr).toBe(false)
  }finally{await stopLarkProcess(web.child)}
 }
 expect(await sideEffects()).toEqual(before)
},120000)
it('LARK-CT-ACTION-014: both participants current preferences, Messenger policy and external deny scopes constrain action resolution',async()=>{
 const a=await actor(),b=await actor(),db=service.db.admin;await pair(a,b);const body={action:'call',identity:identity(b),media:'voice'},before=await sideEffects()
 for(const who of [a,b]){
  await db`INSERT INTO feishu_admin.ct_preferences(tenant_id,member_id,public_id,allow_requests) VALUES (${who.a.tenant.id},${who.a.member.id},${randomUUID()},false)`;expect(await command(a,body)).toMatchObject({ok:false,error:{code:'EXTERNAL_DISABLED'}});await db`UPDATE feishu_admin.ct_preferences SET allow_requests=true WHERE tenant_id=${who.a.tenant.id}`;expect(ok(await command(a,body)).available).toBe(true)
  await db`INSERT INTO feishu_admin.msg_policy(public_id,tenant_id,external_allowed,edit_window_seconds,recall_window_seconds,group_limit) VALUES (${randomUUID()},${who.a.tenant.id},false,0,0,500)`;expect(await command(a,body)).toMatchObject({ok:false,error:{code:'EXTERNAL_DISABLED'}});await db`UPDATE feishu_admin.msg_policy SET external_allowed=true WHERE tenant_id=${who.a.tenant.id}`;expect(ok(await command(a,body)).available).toBe(true)
  const[s]=await db`INSERT INTO feishu_admin.scope_set(tenant_id,name,domain,base_mode) VALUES (${who.a.tenant.id},'Subject policy','people','selected') RETURNING id`;await db`INSERT INTO feishu_admin.ct_visibility_rule(public_id,tenant_id,viewer_scope_id,kind,effect) VALUES (${randomUUID()},${who.a.tenant.id},${s!.id},'external','deny')`;expect(ok(await command(a,body)).available).toBe(true)
  const[selector]=await db`INSERT INTO feishu_admin.scope_member(tenant_id,scope_id,target_id,effect) VALUES (${who.a.tenant.id},${s!.id},${who.a.member.id},'include') RETURNING id`;expect(await command(a,body)).toMatchObject({ok:false,error:{code:'EXTERNAL_DISABLED'}});await db`UPDATE feishu_admin.scope_member SET effect='exclude' WHERE id=${selector!.id}`;expect(ok(await command(a,body)).available).toBe(true)
 }
 expect(await sideEffects()).toEqual(before);const own=ok(await get(a,'contextGet'));expect(own.identity).toEqual(identity(a));expect(await db`SELECT tenant_id,member_id,allow_requests FROM feishu_admin.ct_preferences ORDER BY id`).toEqual([a,b].map(who=>({tenant_id:who.a.tenant.id,member_id:who.a.member.id,allow_requests:true})))
})

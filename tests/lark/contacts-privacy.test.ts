import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { resolve } from 'node:path'
import { readFile } from 'node:fs/promises'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest'
import { authService } from '../helpers/lark-auth'
import { auditedFetch as fetch, assertLarkApiData, recordLarkEvidence } from '../helpers/lark-evidence'
import { mysqlRole } from '../helpers/lark-mysql-role'
import { startLarkWeb, stopLarkProcess } from '../helpers/lark-process'
let service: Awaited<ReturnType<typeof authService>>, routes: Record<string,string>
const saved: Record<string,string|undefined>={}
beforeAll(async()=>{
 for(const name of ['LARK_AUTH_SESSION_KEY_B64','LARK_CONTACTS_RECEIPT_KEY_B64']){saved[name]=process.env[name];process.env[name]=randomBytes(32).toString('base64')}
 service=await authService()
 const manifest=JSON.parse(await readFile('server/assets/lark/manifest.json','utf8'))
 routes=Object.fromEntries(manifest.http.filter((entry:any)=>entry.module==='contacts').map((entry:any)=>[entry.origin.operationId,entry.path]))
},120000)
beforeEach(async()=>{await service.db.admin`TRUNCATE feishu_admin.tenant,feishu_admin.browser_session,feishu_admin.login_identifier,feishu_admin.auth_event,feishu_admin.auth_idempotency,feishu_admin.platform_job,feishu_admin.platform_consumer_receipt,feishu_admin.auth_rate_limit_bucket CASCADE`})
afterEach(async()=>{recordLarkEvidence('database',{
 preferences:await service.db.admin`SELECT public_id,tenant_id,member_id,discover_phone,discover_email,allow_requests,starred_notifications,row_version FROM feishu_admin.ct_preferences ORDER BY id`,
 requests:await service.db.admin`SELECT public_id,pair_id,state,decided_at,row_version FROM feishu_admin.ct_request ORDER BY id`,
 receipts:await service.db.admin`SELECT public_id,tenant_id,member_id,operation_id,response_kind,response_key_ref,result_ref FROM feishu_admin.ct_idempotency ORDER BY id`,
 audit:await service.db.admin`SELECT action,object_key,changes FROM feishu_admin.audit_event WHERE action LIKE 'contacts.%' ORDER BY id`,
 events:await service.db.admin`SELECT event_type,payload FROM feishu_admin.outbox_event WHERE event_type LIKE 'contacts.%' ORDER BY id`,
})})
afterAll(async()=>{if(service)await service.close();for(const[name,value]of Object.entries(saved))if(value===undefined)delete process.env[name];else process.env[name]=value})
async function actor(){const browser=await service.browser(),account=await service.account(browser,{provenPassword:true});return{browser,account,headers:{cookie:account.cookie,'x-account-context':account.session.public_id}}}
type Actor=Awaited<ReturnType<typeof actor>>
async function request(actor:Actor,operation:string,body?:unknown,key=randomUUID()){
 const response=await fetch(service.base+routes[operation],{method:body===undefined?'GET':'POST',headers:{...actor.headers,...(body===undefined?{}:{'content-type':'application/json',origin:service.base,'x-csrf-token':actor.browser.csrf,'idempotency-key':key})},...(body===undefined?{}:{body:JSON.stringify(body)})})
 return{status:response.status,body:await response.json()}
}
function success(result:any){expect(result.body,JSON.stringify(result.body)).toMatchObject({ok:true});return result.body.data}
async function stored(actor:Actor){return await service.db.admin`SELECT discover_phone,discover_email,allow_requests,starred_notifications,row_version FROM feishu_admin.ct_preferences WHERE tenant_id=${actor.account.tenant.id} AND member_id=${actor.account.member.id}`}

const input=(expected_version=0,flags:Record<string,boolean>={})=>({discover_phone:false,discover_email:false,allow_requests:true,expected_version,...flags})
async function channel(a:Actor,kind='email',options:{index?:boolean,hash?:string,verified?:Date}={}){
 const db=service.db.admin,hash=options.hash??randomBytes(32).toString('base64url'),at=options.verified??new Date(Date.now()-60000)
 const[f]=await db`INSERT INTO feishu_admin.auth_flow(public_id,browser_session_id,intent,return_path,expires_at) VALUES (${randomUUID()},${a.browser.id},'login','/',now()+interval '1 hour') RETURNING id`
 const[i]=await db`INSERT INTO feishu_admin.login_identifier(kind,issuer,normalized_hmac,ciphertext,key_ref) VALUES (${kind},${kind==='email'?'email:exact-local':'phone:e164'},${hash},${Buffer.from('controlled-test-cipher')},'lark.auth.identifier') RETURNING id`
 const[b]=await db`INSERT INTO feishu_admin.tenant_account_identifier(tenant_id,tenant_account_id,identifier_id,verified_at,bound_at,verification_flow_id) VALUES (${a.account.tenant.id},${a.account.account.id},${i!.id},${at},${at},${f!.id}) RETURNING id`
 if(options.index!==false)await db`INSERT INTO feishu_admin.ct_verified_channel(tenant_id,member_id,public_id,kind,lookup_hmac,verified_at) VALUES (${a.account.tenant.id},${a.account.member.id},${randomUUID()},${kind},${Buffer.from(hash,'base64url').toString('hex')},${at})`
 return{identifier:i!,binding:b!,at,hash}
}
async function pending(sender:Actor,target:Actor,version='1',state='pending'){
 const db=service.db.admin,left=BigInt(sender.account.member.id)<BigInt(target.account.member.id)?sender:target,right=left===sender?target:sender
 const[p]=await db`INSERT INTO feishu_admin.ct_pair(public_id,left_tenant_id,left_member_id,right_tenant_id,right_member_id,state) VALUES (${randomUUID()},${left.account.tenant.id},${left.account.member.id},${right.account.tenant.id},${right.account.member.id},'pending') RETURNING id`
 const[r]=await db`INSERT INTO feishu_admin.ct_request(public_id,pair_id,sender_tenant_id,sender_member_id,state,row_version,decided_at) VALUES (${randomUUID()},${p!.id},${sender.account.tenant.id},${sender.account.member.id},${state},${version},${state==='pending'?null:new Date()}) RETURNING id,public_id`
 return r!
}
it('LARK-CT-PRIVACY-001: CAS updates privacy only and persists exact encrypted replay with Audit and Outbox',async()=>{
 const a=await actor(),key=randomUUID(),body=input(0,{allow_requests:false}),first=success(await request(a,'preferencesUpdate',body,key))
 expect(first).toEqual({discover_phone:false,discover_email:false,allow_requests:false,starred_notifications:true,version:1})
 assertLarkApiData('preferencesUpdate','privacy response equals persisted flags and version while notification remains default',await stored(a),[{discover_phone:false,discover_email:false,allow_requests:false,starred_notifications:true,row_version:'1'}])
 expect(success(await request(a,'preferencesUpdate',body,key))).toEqual(first)
 expect((await request(a,'preferencesUpdate',input(),key)).body).toMatchObject({ok:false,error:{code:'IDEMPOTENCY_CONFLICT'}})
 expect(await service.db.admin`SELECT id FROM feishu_admin.audit_event WHERE action='contacts.preferences.updated'`).toHaveLength(1)
 expect(await service.db.admin`SELECT id FROM feishu_admin.outbox_event WHERE event_type='contacts.preferences.changed'`).toHaveLength(1)
 expect(await service.db.admin`SELECT response_kind,response_key_ref FROM feishu_admin.ct_idempotency WHERE idempotency_key=${key}`).toEqual([{response_kind:'snapshot',response_key_ref:'lark.contacts.receipt.v1'}])
})
it('LARK-CT-PRIVACY-002: discover opt-in requires both a current Auth binding and the matching trusted channel index',async()=>{
 const a=await actor(),db=service.db.admin
 expect((await request(a,'preferencesUpdate',input(0,{discover_email:true}))).body).toMatchObject({ok:false,error:{code:'CHANNEL_NOT_VERIFIED'}})
 const proof=await channel(a,'email',{index:false})
 expect((await request(a,'preferencesUpdate',input(0,{discover_email:true}))).body).toMatchObject({ok:false,error:{code:'CHANNEL_NOT_VERIFIED'}})
 await db`INSERT INTO feishu_admin.ct_verified_channel(tenant_id,member_id,public_id,kind,lookup_hmac,verified_at) VALUES (${a.account.tenant.id},${a.account.member.id},${randomUUID()},'email',${Buffer.from(proof.hash,'base64url').toString('hex')},${proof.at})`
 expect(success(await request(a,'preferencesUpdate',input(0,{discover_email:true})))).toMatchObject({discover_email:true,version:1})
 expect((await stored(a))[0]!.discover_email).toBe(true)
 expect(await db`SELECT id FROM feishu_admin.tenant_account_identifier WHERE id=${proof.binding.id} AND revoked_at IS NULL`).toHaveLength(1)
})
it('LARK-CT-PRIVACY-003: stale, revoked and blocked channel facts cannot grant discovery or leave receipts',async()=>{
 const a=await actor(),db=service.db.admin,proof=await channel(a)
 for(const mutation of ['mismatch','revoked','blocked','old-proof','future-binding','index-revoked']){
  await db`UPDATE feishu_admin.tenant_account_identifier SET revoked_at=NULL,verified_at=${proof.at},bound_at=${proof.at} WHERE id=${proof.binding.id}`
  await db`UPDATE feishu_admin.login_identifier SET status='active' WHERE id=${proof.identifier.id}`
  await db`UPDATE feishu_admin.ct_verified_channel SET revoked_at=NULL,lookup_hmac=${Buffer.from(proof.hash,'base64url').toString('hex')},verified_at=${proof.at} WHERE tenant_id=${a.account.tenant.id}`
  if(mutation==='mismatch')await db`UPDATE feishu_admin.ct_verified_channel SET lookup_hmac=${'0'.repeat(64)} WHERE tenant_id=${a.account.tenant.id}`
  if(mutation==='revoked')await db`UPDATE feishu_admin.tenant_account_identifier SET revoked_at=now() WHERE id=${proof.binding.id}`
  if(mutation==='index-revoked')await db`UPDATE feishu_admin.ct_verified_channel SET revoked_at=now() WHERE tenant_id=${a.account.tenant.id}`
  if(mutation==='blocked')await db`UPDATE feishu_admin.login_identifier SET status='blocked' WHERE id=${proof.identifier.id}`
  if(mutation==='old-proof')await db`UPDATE feishu_admin.ct_verified_channel SET verified_at=now()-interval '1 hour' WHERE tenant_id=${a.account.tenant.id}`
  if(mutation==='future-binding')await db`UPDATE feishu_admin.tenant_account_identifier SET bound_at=now()+interval '1 hour' WHERE id=${proof.binding.id}`
  expect((await request(a,'preferencesUpdate',input(0,{discover_email:true}))).body,mutation).toMatchObject({ok:false,error:{code:'CHANNEL_NOT_VERIFIED'}})
 }
 expect(await stored(a)).toEqual([]);expect(await db`SELECT id FROM feishu_admin.ct_idempotency`).toHaveLength(0)
})
it('LARK-CT-PRIVACY-004: email proof cannot enable phone and an unrelated account binding cannot be borrowed',async()=>{
 const a=await actor(),other=await actor(),db=service.db.admin;await channel(a);const proof=await channel(other,'phone')
 await db`INSERT INTO feishu_admin.ct_verified_channel(tenant_id,member_id,public_id,kind,lookup_hmac,verified_at) VALUES (${a.account.tenant.id},${a.account.member.id},${randomUUID()},'phone',${Buffer.from(proof.hash,'base64url').toString('hex')},${proof.at})`
 expect((await request(a,'preferencesUpdate',input(0,{discover_phone:true}))).body).toMatchObject({ok:false,error:{code:'CHANNEL_NOT_VERIFIED'}})
 expect(await stored(a)).toEqual([])
})
it('LARK-CT-PRIVACY-005: both independently verified kinds can opt in and disabling never needs a current channel',async()=>{
 const a=await actor(),db=service.db.admin;await channel(a);await channel(a,'phone')
 expect(success(await request(a,'preferencesUpdate',input(0,{discover_email:true,discover_phone:true})))).toMatchObject({discover_email:true,discover_phone:true,version:1})
 await db`UPDATE feishu_admin.tenant_account_identifier SET revoked_at=now() WHERE tenant_id=${a.account.tenant.id}`
 expect(success(await request(a,'preferencesUpdate',input(1)))).toMatchObject({discover_email:false,discover_phone:false,version:2})
})
it('LARK-CT-PRIVACY-006: disabling requests permanently invalidates only the owner incoming pending rows with each own next version',async()=>{
 const a=await actor(),s1=await actor(),s2=await actor(),out=await actor(),other=await actor(),closed=await actor(),db=service.db.admin
 const first=await pending(s1,a,'12'),second=await pending(s2,a,'42');await pending(a,out,'5');await pending(s1,other,'9');await pending(closed,a,'8','rejected')
 expect(success(await request(a,'preferencesUpdate',input(0,{allow_requests:false})))).toMatchObject({allow_requests:false,version:1})
 const rows=await db`SELECT id,state,row_version,decided_at FROM feishu_admin.ct_request ORDER BY id`
 expect(rows.map(r=>[r.state,r.row_version])).toEqual([['invalidated','13'],['invalidated','43'],['pending','5'],['pending','9'],['rejected','8']]);expect(rows.slice(0,2).every(r=>r.decided_at!==null)).toBe(true)
 assertLarkApiData('preferencesUpdate','all and only incoming pending requests durably closed with individual CAS increments',rows.slice(0,2).map(r=>({id:r.id,state:r.state,row_version:r.row_version})),[{id:first.id,state:'invalidated',row_version:'13'},{id:second.id,state:'invalidated',row_version:'43'}])
 success(await request(a,'preferencesUpdate',input(1)));expect((await db`SELECT state FROM feishu_admin.ct_request WHERE id IN (${first.id},${second.id})`).every(r=>r.state==='invalidated')).toBe(true)
})
it('LARK-CT-PRIVACY-007: failure after invalidation rolls back preferences, requests, receipt, audit and event together',async()=>{
 const a=await actor(),sender=await actor(),r=await pending(sender,a,'7'),db=service.db.admin,key=randomUUID(),body=input(0,{allow_requests:false})
 await db.unsafe("CREATE FUNCTION feishu_admin.fail_contacts_privacy_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.action='contacts.preferences.updated' THEN RAISE EXCEPTION 'controlled privacy audit failure'; END IF; RETURN NEW; END $$")
 await db.unsafe('CREATE TRIGGER fail_contacts_privacy_audit BEFORE INSERT ON feishu_admin.audit_event FOR EACH ROW EXECUTE FUNCTION feishu_admin.fail_contacts_privacy_audit()')
 try{expect((await request(a,'preferencesUpdate',body,key)).body.ok).toBe(false);expect(await stored(a)).toEqual([]);expect(await db`SELECT state,row_version,decided_at FROM feishu_admin.ct_request WHERE id=${r.id}`).toEqual([{state:'pending',row_version:'7',decided_at:null}]);expect(await db`SELECT id FROM feishu_admin.ct_idempotency`).toHaveLength(0)}finally{await db.unsafe('DROP TRIGGER fail_contacts_privacy_audit ON feishu_admin.audit_event');await db.unsafe('DROP FUNCTION feishu_admin.fail_contacts_privacy_audit()')}
 success(await request(a,'preferencesUpdate',body,key));expect((await db`SELECT state FROM feishu_admin.ct_request WHERE id=${r.id}`)[0]!.state).toBe('invalidated')
})
it('LARK-CT-PRIVACY-008: concurrent first mutations have one CAS winner and no loser receipt',async()=>{
 const a=await actor(),results=await Promise.all([request(a,'preferencesUpdate',input(0,{allow_requests:false})),request(a,'preferencesUpdate',input())]);expect(results.filter(r=>r.body.ok)).toHaveLength(1);expect(results.find(r=>!r.body.ok)!.body.error.code).toBe('VERSION_CONFLICT');expect(await service.db.admin`SELECT id FROM feishu_admin.ct_idempotency`).toHaveLength(1)
})
it('LARK-CT-PRIVACY-009: revoked sessions, forged principals and invalid input cannot update or replay private state',async()=>{
 const a=await actor(),key=randomUUID(),body=input();success(await request(a,'preferencesUpdate',body,key))
 for(const bad of [{...input(1),member_id:randomUUID()},{...input(1),discover_phone:'false'},input(-1),{}])expect((await request(a,'preferencesUpdate',bad)).body.ok).toBe(false)
 await service.db.admin`UPDATE feishu_admin.login_session SET revoked_at=now(),revoked_reason='privacy-test' WHERE id=${a.account.session.id}`
 expect((await request(a,'preferencesUpdate',body,key)).body).toMatchObject({ok:false,error:{code:'SESSION_REVOKED'}});expect((await stored(a))[0]!.row_version).toBe('1')
})
it('LARK-CT-PRIVACY-010: version overflow anywhere in the matching set aborts every row and the preference change',async()=>{
 const a=await actor(),s1=await actor(),s2=await actor(),db=service.db.admin;await pending(s1,a,'5');await pending(s2,a,'9223372036854775807')
 expect((await request(a,'preferencesUpdate',input(0,{allow_requests:false}))).body.ok).toBe(false);expect(await stored(a)).toEqual([])
 expect(await db`SELECT state,row_version FROM feishu_admin.ct_request ORDER BY id`).toEqual([{state:'pending',row_version:'5'},{state:'pending',row_version:'9223372036854775807'}]);expect(await db`SELECT id FROM feishu_admin.ct_idempotency`).toHaveLength(0)
})

it('LARK-CT-PRIVACY-011: more than one hundred incoming requests are invalidated without truncation or touching a sibling owner',async()=>{
 const a=await actor(),sender=await actor(),db=service.db.admin
 for(let i=0;i<125;i++){
  const[m]=await db`INSERT INTO feishu_admin.member(tenant_id,public_id,display_name,account_status) VALUES (${sender.account.tenant.id},${randomUUID()},'Bulk request sender','active') RETURNING id,public_id`
  await pending({...sender,account:{...sender.account,member:m!}},a,String(i+1))
 }
 const[sibling]=await db`INSERT INTO feishu_admin.member(tenant_id,public_id,display_name,account_status) VALUES (${a.account.tenant.id},${randomUUID()},'Sibling owner','active') RETURNING id,public_id`
 const untouched=await pending(sender,{...a,account:{...a.account,member:sibling!}},'11')
 success(await request(a,'preferencesUpdate',input(0,{allow_requests:false})))
 const rows=await db`SELECT state,row_version,decided_at FROM feishu_admin.ct_request WHERE id<>${untouched.id} ORDER BY id`
 expect(rows).toHaveLength(125);expect(rows.every((r,i)=>r.state==='invalidated'&&r.row_version===String(i+2)&&r.decided_at!==null)).toBe(true)
 expect(await db`SELECT state,row_version,decided_at FROM feishu_admin.ct_request WHERE id=${untouched.id}`).toEqual([{state:'pending',row_version:'11',decided_at:null}])
})

it('LARK-CT-PRIVACY-012: generated privacy curl uses the packaged route and matches committed request invalidation',async()=>{
 const a=await actor(),sender=await actor(),incoming=await pending(sender,a,'4'),directory=resolve(process.env.LARK_SPEC_ROOT??'../../../mokelay-lark-workspace','design/contacts/tech-doc/api'),body=input(0,{allow_requests:false}),env={...process.env};delete env.LARK_ASSET_DIR
 recordLarkEvidence('documentation',{operationId:'preferencesUpdate',openapiSha256:createHash('sha256').update(await readFile(resolve(directory,'openapi.json'))).digest('hex'),callsSha256:createHash('sha256').update(await readFile(resolve(directory,'dsl-calls.sh'))).digest('hex')})
 const web=await startLarkWeb(env)
 try {
  const{stdout}=await promisify(execFile)('sh',[resolve(directory,'dsl-calls.sh'),'preferencesUpdate'],{env:{...process.env,LARK_BASE_URL:web.base,LARK_AUTH_MODE:'cookie',LARK_BROWSER_COOKIE:a.browser.cookie,LARK_ACCOUNT_COOKIE:a.account.cookie.split('; ').slice(1).join('; '),LARK_X_ACCOUNT_CONTEXT:a.account.session.public_id,LARK_CSRF_TOKEN:a.browser.csrf,LARK_ORIGIN:web.base,LARK_IDEMPOTENCY_KEY:randomUUID(),LARK_REQUEST_JSON:JSON.stringify(body)},timeout:20000})
  const response=JSON.parse(stdout);expect(response.ok).toBe(true)
  recordLarkEvidence('http',{source:'generated-curl',request:{method:'POST',path:routes.preferencesUpdate,body},response:{status:200,body:response}})
  const row=(await stored(a))[0]!
  assertLarkApiData('preferencesUpdate','generated curl response equals all persisted privacy fields',response.data,{discover_phone:row.discover_phone,discover_email:row.discover_email,allow_requests:row.allow_requests,starred_notifications:row.starred_notifications,version:Number(row.row_version)})
  assertLarkApiData('preferencesUpdate','generated curl commits permanent invalidation in the same transaction',await service.db.admin`SELECT state,row_version FROM feishu_admin.ct_request WHERE id=${incoming.id}`,[{state:'invalidated',row_version:'5'}])
 } finally {await stopLarkProcess(web.child)}
},60000)
it('LARK-CT-PRIVACY-013: missing CSRF and unapproved Origin fail before privacy or receipt writes',async()=>{
 const a=await actor(),invalidHeaders:Record<string,string>[]=[{origin:service.base},{origin:'https://unregistered.example.test','x-csrf-token':a.browser.csrf}]
 for(const headers of invalidHeaders){const response=await fetch(service.base+routes.preferencesUpdate,{method:'POST',headers:{...a.headers,...headers,'content-type':'application/json','idempotency-key':randomUUID()},body:JSON.stringify(input())});expect(await response.json()).toMatchObject({ok:false,error:{code:'CSRF_INVALID'}})}
 expect(await stored(a)).toEqual([]);expect(await service.db.admin`SELECT id FROM feishu_admin.ct_idempotency`).toHaveLength(0)
})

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
it('LARK-CT-SETTINGS-001: reads return authored defaults without inserting or modifying private preferences',async()=>{
 const a=await actor(),preferences=success(await request(a,'preferencesGet')),notifications=success(await request(a,'notificationPreferencesGet'))
 expect(preferences).toEqual({discover_phone:false,discover_email:false,allow_requests:true,starred_notifications:true,version:0})
 expect(notifications).toEqual({starred_notifications:true,version:0})
 assertLarkApiData('preferencesGet','missing row preserves virtual default version zero',await stored(a),[])
 assertLarkApiData('notificationPreferencesGet','read does not create a preference row',await stored(a),[])
 expect(await service.db.admin`SELECT id FROM feishu_admin.ct_idempotency`).toHaveLength(0)
})
it('LARK-CT-SETTINGS-002: notification CAS preserves every privacy flag and commits encrypted exact replay with Audit and Outbox',async()=>{
 const a=await actor(),key=randomUUID(),body={starred_notifications:false,expected_version:0},first=success(await request(a,'notificationPreferencesUpdate',body,key))
 expect(first).toEqual({starred_notifications:false,version:1})
 const expected=[{discover_phone:false,discover_email:false,allow_requests:true,starred_notifications:false,row_version:'1'}]
 assertLarkApiData('notificationPreferencesUpdate','only notification flag changed and version advanced',await stored(a),expected)
 expect(success(await request(a,'notificationPreferencesUpdate',body,key))).toEqual(first)
 expect((await request(a,'notificationPreferencesUpdate',{...body,starred_notifications:true},key)).body).toMatchObject({ok:false,error:{code:'IDEMPOTENCY_CONFLICT'}})
 expect(await stored(a)).toEqual(expected)
 const receipts=await service.db.admin`SELECT response_kind,response_key_ref,response_ciphertext,result_ref FROM feishu_admin.ct_idempotency WHERE idempotency_key=${key}`
 expect(receipts).toHaveLength(1);expect(receipts[0]).toMatchObject({response_kind:'snapshot',response_key_ref:'lark.contacts.receipt.v1',result_ref:null})
 expect(Buffer.from(receipts[0]!.response_ciphertext).toString()).not.toContain('starred_notifications')
 expect(await service.db.admin`SELECT id FROM feishu_admin.audit_event WHERE action='contacts.preferences.updated'`).toHaveLength(1)
 expect(await service.db.admin`SELECT id FROM feishu_admin.outbox_event WHERE event_type='contacts.preferences.changed'`).toHaveLength(1)
})
it('LARK-CT-SETTINGS-003: concurrent first creation has one CAS winner and leaves no losing receipt',async()=>{
 const a=await actor(),results=await Promise.all([request(a,'notificationPreferencesUpdate',{starred_notifications:false,expected_version:0}),request(a,'notificationPreferencesUpdate',{starred_notifications:true,expected_version:0})])
 expect(results.filter(row=>row.body.ok)).toHaveLength(1)
 expect(results.find(row=>!row.body.ok)!.body.error.code).toBe('VERSION_CONFLICT')
 const rows=await stored(a);expect(rows).toHaveLength(1);expect(rows[0]!.row_version).toBe('1')
 expect(await service.db.admin`SELECT id FROM feishu_admin.ct_idempotency`).toHaveLength(1)
 expect(await service.db.admin`SELECT id FROM feishu_admin.audit_event WHERE action='contacts.preferences.updated'`).toHaveLength(1)
},30000)
it('LARK-CT-SETTINGS-004: later mutation cannot change an earlier encrypted replay and an expired key accepts a fresh request',async()=>{
 const a=await actor(),key=randomUUID(),body={starred_notifications:false,expected_version:0},first=success(await request(a,'notificationPreferencesUpdate',body,key))
 expect(success(await request(a,'notificationPreferencesUpdate',{starred_notifications:true,expected_version:1}))).toEqual({starred_notifications:true,version:2})
 expect(success(await request(a,'notificationPreferencesUpdate',body,key))).toEqual(first)
 expect((await stored(a))[0]!.row_version).toBe('2')
 await service.db.admin`UPDATE feishu_admin.ct_idempotency SET expires_at=now()-interval '1 minute' WHERE idempotency_key=${key}`
 expect(success(await request(a,'notificationPreferencesUpdate',{starred_notifications:false,expected_version:2},key))).toEqual({starred_notifications:false,version:3})
 expect((await stored(a))[0]!.row_version).toBe('3')
})
it('LARK-CT-SETTINGS-005: audit failure rolls back preference, encrypted receipt and event before exact-key retry',async()=>{
 const a=await actor(),key=randomUUID(),body={starred_notifications:false,expected_version:0},db=service.db.admin
 await db.unsafe("CREATE FUNCTION feishu_admin.fail_contacts_preferences_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.action='contacts.preferences.updated' THEN RAISE EXCEPTION 'controlled Contacts audit failure'; END IF; RETURN NEW; END $$")
 await db.unsafe('CREATE TRIGGER fail_contacts_preferences_audit BEFORE INSERT ON feishu_admin.audit_event FOR EACH ROW EXECUTE FUNCTION feishu_admin.fail_contacts_preferences_audit()')
 try{expect((await request(a,'notificationPreferencesUpdate',body,key)).body.ok).toBe(false);expect(await stored(a)).toEqual([]);expect(await db`SELECT id FROM feishu_admin.ct_idempotency`).toHaveLength(0);expect(await db`SELECT id FROM feishu_admin.outbox_event WHERE event_type='contacts.preferences.changed'`).toHaveLength(0)}
 finally{await db.unsafe('DROP TRIGGER fail_contacts_preferences_audit ON feishu_admin.audit_event');await db.unsafe('DROP FUNCTION feishu_admin.fail_contacts_preferences_audit()')}
 expect(success(await request(a,'notificationPreferencesUpdate',body,key))).toEqual({starred_notifications:false,version:1})
},30000)
it('LARK-CT-SETTINGS-006: invalid, missing and forged identity input never produces a preference or receipt',async()=>{
 const a=await actor()
 for(const body of [{starred_notifications:null,expected_version:0},{starred_notifications:'false',expected_version:0},{starred_notifications:false,expected_version:-1},{starred_notifications:false,expected_version:0,member_id:randomUUID()},{}])expect((await request(a,'notificationPreferencesUpdate',body)).body.ok).toBe(false)
 expect(await stored(a)).toEqual([]);expect(await service.db.admin`SELECT id FROM feishu_admin.ct_idempotency`).toHaveLength(0)
})
it('LARK-CT-SETTINGS-007: revoked session cannot read a saved private preference or replay a committed response',async()=>{
 const a=await actor(),key=randomUUID(),body={starred_notifications:false,expected_version:0};success(await request(a,'notificationPreferencesUpdate',body,key))
 await service.db.admin`UPDATE feishu_admin.login_session SET revoked_at=now(),revoked_reason='contacts-test' WHERE id=${a.account.session.id}`
 for(const operation of ['preferencesGet','notificationPreferencesGet'])expect((await request(a,operation)).body).toMatchObject({ok:false,error:{code:'SESSION_REVOKED'}})
 expect((await request(a,'notificationPreferencesUpdate',body,key)).body).toMatchObject({ok:false,error:{code:'SESSION_REVOKED'}})
 expect((await stored(a))[0]!.row_version).toBe('1')
})
it('LARK-CT-SETTINGS-008: restricted MySQL role cannot read another member note, preference or receipt and cannot forge a discovery index',async()=>{
 const a=await actor(),db=service.db.admin,[other]=await db`INSERT INTO feishu_admin.member(tenant_id,public_id,display_name,account_status) VALUES (${a.account.tenant.id},${randomUUID()},'Private peer','active') RETURNING id`
 await db`INSERT INTO feishu_admin.ct_preferences(tenant_id,member_id,public_id,allow_requests) VALUES (${a.account.tenant.id},${other!.id},${randomUUID()},false)`
 await db`INSERT INTO feishu_admin.ct_personal(tenant_id,member_id,target_tenant_id,target_member_id,public_id,nickname,description) VALUES (${a.account.tenant.id},${other!.id},${a.account.tenant.id},${a.account.member.id},${randomUUID()},'Private name','Private description')`
 const probe=await mysqlRole()
 try{await probe.assertRestricted('web');await probe.query('SET @mokelay_app_tenant_id=?,@mokelay_app_member_id=?',[a.account.tenant.id,a.account.member.id]);expect(await probe.query('SELECT public_id FROM ct_preferences')).toEqual([]);expect(await probe.query('SELECT nickname,description FROM ct_personal')).toEqual([])
  await expect(probe.query('INSERT INTO ct_verified_channel(tenant_id,member_id,public_id,kind,lookup_hmac,verified_at) VALUES(?,?,?,?,?,NOW(6))',[a.account.tenant.id,a.account.member.id,randomUUID(),'email','0'.repeat(64)])).rejects.toBeDefined()
  await probe.query('SET @mokelay_app_member_id=?',[other!.id]);expect(await probe.query('SELECT nickname,description FROM ct_personal')).toEqual([{nickname:'Private name',description:'Private description'}])
 }finally{await probe.close()}
 expect(await db`SELECT id FROM feishu_admin.ct_verified_channel`).toHaveLength(0)
})
it('LARK-CT-SETTINGS-009: nondefault reads match persisted fields and tenant-scoped selectors cannot borrow another identity',async()=>{
 const a=await actor(),other=await actor(),db=service.db.admin
 await db`INSERT INTO feishu_admin.ct_preferences(tenant_id,member_id,public_id,discover_phone,discover_email,allow_requests,starred_notifications,row_version) VALUES (${a.account.tenant.id},${a.account.member.id},${randomUUID()},true,false,false,false,7)`
 const preferences=success(await request(a,'preferencesGet')),notifications=success(await request(a,'notificationPreferencesGet')),rows=await stored(a)
 expect(rows).toEqual([{discover_phone:true,discover_email:false,allow_requests:false,starred_notifications:false,row_version:'7'}])
 assertLarkApiData('preferencesGet','nondefault response equals the caller persisted flags and version',preferences,{discover_phone:rows[0]!.discover_phone,discover_email:rows[0]!.discover_email,allow_requests:rows[0]!.allow_requests,starred_notifications:rows[0]!.starred_notifications,version:Number(rows[0]!.row_version)})
 assertLarkApiData('notificationPreferencesGet','notification projection equals the same persisted row',notifications,{starred_notifications:rows[0]!.starred_notifications,version:Number(rows[0]!.row_version)})
 expect(success(await request(other,'preferencesGet')).version).toBe(0)
 const forged={...other,headers:{...other.headers,'x-account-context':a.account.session.public_id}}
 expect((await request(forged,'preferencesGet')).body.ok).toBe(false)
 expect(await stored(other)).toEqual([]);expect((await stored(a))[0]!.row_version).toBe('7')
})
it('LARK-CT-SETTINGS-010: ciphertext cannot be transplanted between receipts with the same owner and request digest',async()=>{
 const a=await actor(),body={starred_notifications:false,expected_version:0},key=randomUUID(),db=service.db.admin
 success(await request(a,'notificationPreferencesUpdate',body,key))
 const[first]=await db`SELECT * FROM feishu_admin.ct_idempotency WHERE idempotency_key=${key}`,otherKey=randomUUID()
 await db`INSERT INTO feishu_admin.ct_idempotency(tenant_id,member_id,public_id,operation_id,target_key,idempotency_key,request_hash,response_kind,response_key_ref,response_ciphertext,expires_at) VALUES (${a.account.tenant.id},${a.account.member.id},${randomUUID()},${first!.operation_id},${first!.target_key},${otherKey},${first!.request_hash},'snapshot',${first!.response_key_ref},${first!.response_ciphertext},${first!.expires_at})`
 expect((await request(a,'notificationPreferencesUpdate',body,otherKey)).body).toMatchObject({ok:false,error:{code:'RECEIPT_KEY_UNAVAILABLE'}})
 expect(success(await request(a,'notificationPreferencesUpdate',body,key))).toEqual({starred_notifications:false,version:1})
 expect((await stored(a))[0]!.row_version).toBe('1')
 expect(await db`SELECT id FROM feishu_admin.audit_event WHERE action='contacts.preferences.updated'`).toHaveLength(1)
})
it('LARK-CT-SETTINGS-011: unavailable receipt keys preserve the committed result and a missing encryption key rolls back new writes',async()=>{
 const a=await actor(),body={starred_notifications:false,expected_version:0},key=randomUUID(),original=process.env.LARK_CONTACTS_RECEIPT_KEY_B64
 success(await request(a,'notificationPreferencesUpdate',body,key))
 try {
  process.env.LARK_CONTACTS_RECEIPT_KEY_B64=randomBytes(32).toString('base64')
  expect((await request(a,'notificationPreferencesUpdate',body,key)).body).toMatchObject({ok:false,error:{code:'RECEIPT_KEY_UNAVAILABLE'}})
  delete process.env.LARK_CONTACTS_RECEIPT_KEY_B64
  expect((await request(a,'notificationPreferencesUpdate',{starred_notifications:true,expected_version:1})).body.ok).toBe(false)
 } finally {process.env.LARK_CONTACTS_RECEIPT_KEY_B64=original}
 expect(success(await request(a,'notificationPreferencesUpdate',body,key))).toEqual({starred_notifications:false,version:1})
 expect((await stored(a))[0]!.row_version).toBe('1')
 expect(await service.db.admin`SELECT id FROM feishu_admin.ct_idempotency`).toHaveLength(1)
})
it('LARK-CT-SETTINGS-012: private receipts require the owner and the Worker cannot borrow a member identity to read private material',async()=>{
 const a=await actor(),db=service.db.admin,key=randomUUID()
 success(await request(a,'notificationPreferencesUpdate',{starred_notifications:false,expected_version:0},key))
 const[other]=await db`INSERT INTO feishu_admin.member(tenant_id,public_id,display_name,account_status) VALUES (${a.account.tenant.id},${randomUUID()},'Private peer','active') RETURNING id`
 const web=await mysqlRole(),worker=await mysqlRole(service.db.workerUrl)
 try {
  await web.query('SET @mokelay_app_tenant_id=?,@mokelay_app_member_id=?',[a.account.tenant.id,other!.id])
  expect(await web.query('SELECT public_id,response_ciphertext FROM ct_idempotency')).toEqual([])
  const update=await web.query('UPDATE ct_preferences SET starred_notifications=TRUE WHERE member_id=?',[a.account.member.id])
  expect((update as any).affectedRows).toBe(0)
  await worker.assertRestricted('worker')
  await worker.query('SET @mokelay_app_tenant_id=?,@mokelay_app_member_id=?',[a.account.tenant.id,a.account.member.id])
  for(const table of ['ct_personal','ct_preferences','ct_share_token','ct_rate_limit','ct_idempotency'])await expect(worker.query('SELECT public_id FROM '+table)).rejects.toMatchObject({code:'ER_TABLEACCESS_DENIED_ERROR'})
 } finally {await web.close();await worker.close()}
 expect((await stored(a))[0]!.starred_notifications).toBe(false)
})
it('LARK-CT-SETTINGS-013: Cookie writes reject missing CSRF or unregistered Origin before any database effect',async()=>{
 const a=await actor(),body={starred_notifications:false,expected_version:0}
 const invalidHeaders:Record<string,string>[]=[{origin:service.base},{origin:'https://unregistered.example.test','x-csrf-token':a.browser.csrf}]
 for(const headers of invalidHeaders) {
  const response=await fetch(service.base+routes.notificationPreferencesUpdate,{method:'POST',headers:{...a.headers,...headers,'content-type':'application/json','idempotency-key':randomUUID()},body:JSON.stringify(body)})
  expect(await response.json()).toMatchObject({ok:false,error:{code:'CSRF_INVALID'}})
 }
 expect(await stored(a)).toEqual([]);expect(await service.db.admin`SELECT id FROM feishu_admin.ct_idempotency`).toHaveLength(0)
})
it('LARK-CT-SETTINGS-014: generated calls use the actual UUID routes and return the persisted preference values',async()=>{
 const a=await actor(),directory=resolve(process.env.LARK_SPEC_ROOT??'../../../mokelay-lark-workspace','design/contacts/tech-doc/api'),operations=['notificationPreferencesUpdate','preferencesGet','notificationPreferencesGet']
 const sha=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex')
 const env={...process.env};delete env.LARK_ASSET_DIR;const web=await startLarkWeb(env)
 try {
 recordLarkEvidence('documentation',{runtime:'packaged Node Web',operationIds:operations,openapiSha256:sha(await readFile(resolve(directory,'openapi.json'))),callsSha256:sha(await readFile(resolve(directory,'dsl-calls.sh')))})
 for(const operation of operations) {
  const body={starred_notifications:false,expected_version:0},method=operation==='notificationPreferencesUpdate'?'POST':'GET'
  const {stdout}=await promisify(execFile)('sh',[resolve(directory,'dsl-calls.sh'),operation],{env:{...process.env,LARK_BASE_URL:web.base,LARK_AUTH_MODE:'cookie',LARK_BROWSER_COOKIE:a.browser.cookie,LARK_ACCOUNT_COOKIE:a.account.cookie.split('; ').slice(1).join('; '),LARK_X_ACCOUNT_CONTEXT:a.account.session.public_id,LARK_CSRF_TOKEN:a.browser.csrf,LARK_ORIGIN:web.base,LARK_IDEMPOTENCY_KEY:randomUUID(),LARK_REQUEST_JSON:JSON.stringify(body)},timeout:20000})
  const response=JSON.parse(stdout);expect(response.ok).toBe(true)
  recordLarkEvidence('http',{source:'generated-curl',request:{method,path:routes[operation],...(method==='POST'?{body}:{})},response:{status:200,body:response}})
  const row=(await stored(a))[0]!,expected=operation==='preferencesGet'?{discover_phone:row.discover_phone,discover_email:row.discover_email,allow_requests:row.allow_requests,starred_notifications:row.starred_notifications,version:Number(row.row_version)}:{starred_notifications:row.starred_notifications,version:Number(row.row_version)}
  assertLarkApiData(operation,'generated curl result equals committed private preferences',response.data,expected)
 }
 } finally {await stopLarkProcess(web.child)}
},60000)

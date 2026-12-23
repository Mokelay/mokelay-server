import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { resolve } from 'node:path'
import { startLarkWeb, stopLarkProcess } from '../helpers/lark-process'
import { readFile } from 'node:fs/promises'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest'
import { authService } from '../helpers/lark-auth'
import { auditedFetch as fetch, assertLarkApiData, recordLarkEvidence } from '../helpers/lark-evidence'

let service:Awaited<ReturnType<typeof authService>>,routes:Record<string,string>
const saved:Record<string,string|undefined>={}
beforeAll(async()=>{
 for(const key of ['LARK_AUTH_SESSION_KEY_B64','LARK_CONTACTS_RECEIPT_KEY_B64','LARK_CONTACTS_SHARE_KEY_B64','LARK_CONTACTS_SHARE_URL'])saved[key]=process.env[key]
 for(const key of ['LARK_AUTH_SESSION_KEY_B64','LARK_CONTACTS_RECEIPT_KEY_B64','LARK_CONTACTS_SHARE_KEY_B64'])process.env[key]=randomBytes(32).toString('base64')
 process.env.LARK_CONTACTS_SHARE_URL='https://contacts.example.test/share'
 service=await authService();const m=JSON.parse(await readFile('server/assets/lark/manifest.json','utf8'));routes=Object.fromEntries(m.http.filter((e:any)=>e.module==='contacts').map((e:any)=>[e.origin.operationId,e.path]))
},120000)
beforeEach(async()=>{await service.db.admin`TRUNCATE feishu_admin.tenant,feishu_admin.browser_session,feishu_admin.login_identifier,feishu_admin.auth_event,feishu_admin.auth_idempotency,feishu_admin.platform_job,feishu_admin.platform_consumer_receipt,feishu_admin.auth_rate_limit_bucket CASCADE`})
afterEach(async()=>{if(service)recordLarkEvidence('database',{
 shares:await service.db.admin`SELECT public_id,tenant_id,member_id,created_at,expires_at,revoked_at,row_version FROM feishu_admin.ct_share_token ORDER BY id`,
 receipts:await service.db.admin`SELECT public_id,operation_id,response_kind,result_ref FROM feishu_admin.ct_idempotency ORDER BY id`,
 audit:await service.db.admin`SELECT action,object_key,changes FROM feishu_admin.audit_event WHERE action LIKE 'contacts.%' ORDER BY id`,
 events:await service.db.admin`SELECT event_type,payload FROM feishu_admin.outbox_event WHERE event_type LIKE 'contacts.%' ORDER BY id`,
})})
afterAll(async()=>{if(service)await service.close();for(const[key,value]of Object.entries(saved))if(value===undefined)delete process.env[key];else process.env[key]=value})
async function actor(){const browser=await service.browser(),account=await service.account(browser,{provenPassword:true});return{browser,account,headers:{cookie:account.cookie,'x-account-context':account.session.public_id}}}
type Actor=Awaited<ReturnType<typeof actor>>
async function request(a:Actor,op:string,body:unknown={},key=randomUUID()){
 const response=await fetch(service.base+routes[op],{method:'POST',headers:{...a.headers,'content-type':'application/json',origin:service.base,'x-csrf-token':a.browser.csrf,'idempotency-key':key},body:JSON.stringify(body)})
 return await response.json()
}
function success(result:any){expect(result,JSON.stringify(result)).toMatchObject({ok:true});return result.data}
async function creation(a:Actor,data:any){
 const [row]=await service.db.admin`SELECT public_id,tenant_id,member_id,token_hash,created_at,expires_at,revoked_at,row_version FROM feishu_admin.ct_share_token WHERE public_id=${data.id}`
 const secret=new URL(data.share_url).hash.slice(1),digest=createHmac('sha256',Buffer.from(process.env.LARK_CONTACTS_SHARE_KEY_B64!,'base64')).update(secret).digest('hex')
 expect(secret).toMatch(/^[A-Za-z0-9_-]{43}$/);expect(Buffer.from(secret,'base64url')).toHaveLength(32);expect(row!.token_hash).toBe(digest)
 expect(Number(new Date(row!.expires_at as string))-Number(new Date(row!.created_at as string))).toBe(30*86400000)
 assertLarkApiData('shareCreate','public share identity, expiration and owner match the persisted HMAC-only record',{id:data.id,version:data.version,expires_at:data.expires_at,tenant_id:a.account.tenant.id,member_id:a.account.member.id},{id:row!.public_id,version:Number(row!.row_version),expires_at:new Date(row!.expires_at as string).toISOString(),tenant_id:row!.tenant_id,member_id:row!.member_id})
 const [receipt]=await service.db.admin`SELECT result_ref,response_kind,response_ciphertext,response_key_ref FROM feishu_admin.ct_idempotency WHERE result_ref=${data.id} AND operation_id='shareCreate'`
 expect(receipt).toEqual({result_ref:data.id,response_kind:'secret',response_ciphertext:null,response_key_ref:null})
 const evidence=await service.db.admin`SELECT changes FROM feishu_admin.audit_event WHERE action='contacts.share.created'`;expect(JSON.stringify(evidence)).not.toContain(secret)
 expect(JSON.stringify(await service.db.admin`SELECT payload FROM feishu_admin.outbox_event WHERE event_type='contacts.share.created'`)).not.toContain(secret)
}
async function revocation(data:any){
 const [row]=await service.db.admin`SELECT public_id,row_version,revoked_at FROM feishu_admin.ct_share_token WHERE public_id=${data.id}`;expect(row!.revoked_at).not.toBeNull()
 assertLarkApiData('shareRevoke','revocation response identifies the stored owned share and committed version',{id:data.id,version:data.version},{id:row!.public_id,version:Number(row!.row_version)})
}
it('LARK-CT-SHARE-001: creation returns one 256-bit secret and persists only its HMAC with exact thirty-day expiration and atomic receipt',async()=>{
 const a=await actor();await creation(a,success(await request(a,'shareCreate')))
 expect(await service.db.admin`SELECT id FROM feishu_admin.audit_event WHERE action='contacts.share.created'`).toHaveLength(1)
 expect(await service.db.admin`SELECT id FROM feishu_admin.outbox_event WHERE event_type='contacts.share.created'`).toHaveLength(1)
})
it('LARK-CT-SHARE-002: a lost create response returns only the owned resource ID even after policy withdrawal and an expired key may create a fresh share',async()=>{
 const a=await actor(),key=randomUUID(),first=success(await request(a,'shareCreate',{},key));await creation(a,first)
 await service.db.admin`INSERT INTO feishu_admin.ct_preferences(public_id,tenant_id,member_id,allow_requests) VALUES (${randomUUID()},${a.account.tenant.id},${a.account.member.id},false)`
 expect(await request(a,'shareCreate',{},key)).toMatchObject({ok:false,error:{code:'SECRET_NOT_REPLAYABLE',details:{resource_id:first.id}}})
 expect(await service.db.admin`SELECT id FROM feishu_admin.ct_share_token`).toHaveLength(1)
 await service.db.admin`UPDATE feishu_admin.ct_preferences SET allow_requests=true`
 await service.db.admin`UPDATE feishu_admin.ct_idempotency SET expires_at=now()-interval '1 second'`
 const second=success(await request(a,'shareCreate',{},key));expect(second.id).not.toBe(first.id);expect(second.share_url).not.toBe(first.share_url);await creation(a,second)
})
it('LARK-CT-SHARE-003: revocation uses CAS, exact replay and current-version no-op without duplicating audit or events',async()=>{
 const a=await actor(),share=success(await request(a,'shareCreate')),key=randomUUID(),body={share_id:share.id,expected_version:1}
 const first=success(await request(a,'shareRevoke',body,key));expect(first).toEqual({id:share.id,version:2,replayed:false});await revocation(first)
 expect(success(await request(a,'shareRevoke',body,key))).toEqual({...first,replayed:true})
 expect(await request(a,'shareRevoke',{...body,expected_version:2},key)).toMatchObject({ok:false,error:{code:'IDEMPOTENCY_CONFLICT'}})
 expect(await request(a,'shareRevoke',body)).toMatchObject({ok:false,error:{code:'VERSION_CONFLICT'}})
 await revocation(success(await request(a,'shareRevoke',{...body,expected_version:2})))
 expect(await service.db.admin`SELECT id FROM feishu_admin.audit_event WHERE action='contacts.share.revoked'`).toHaveLength(1)
 expect(await service.db.admin`SELECT id FROM feishu_admin.outbox_event WHERE event_type='contacts.share.revoked'`).toHaveLength(1)
})
it('LARK-CT-SHARE-004: ownership and immediate session revocation protect both mutations and idempotent secret receipts',async()=>{
 const a=await actor(),b=await actor(),key=randomUUID(),share=success(await request(a,'shareCreate',{},key))
 for(const id of [share.id,randomUUID()])expect(await request(b,'shareRevoke',{share_id:id,expected_version:1})).toMatchObject({ok:false,error:{code:'CONTACT_UNAVAILABLE'}})
 await service.db.admin`UPDATE feishu_admin.login_session SET revoked_at=now(),revoked_reason='test' WHERE id=${a.account.session.id}`
 for(const [op,body]of [['shareCreate',{}],['shareRevoke',{share_id:share.id,expected_version:1}]]as const)expect(await request(a,op,body,key)).toMatchObject({ok:false,error:{code:'SESSION_REVOKED'}})
 expect((await service.db.admin`SELECT revoked_at FROM feishu_admin.ct_share_token`)[0]!.revoked_at).toBeNull();expect(await service.db.admin`SELECT id FROM feishu_admin.ct_idempotency`).toHaveLength(1)
})
it('LARK-CT-SHARE-005: current Contacts policy, Messenger policy, private preferences and scoped external denial each prevent creation atomically',async()=>{
 const a=await actor(),db=service.db.admin
 for(const mode of ['tenant','messenger','preference','rule']){
  if(mode==='tenant')await db`INSERT INTO feishu_admin.ct_directory_policy(public_id,tenant_id,external_allowed) VALUES (${randomUUID()},${a.account.tenant.id},false)`
  if(mode==='messenger')await db`INSERT INTO feishu_admin.msg_policy(public_id,tenant_id,external_allowed,edit_window_seconds,recall_window_seconds,group_limit) VALUES (${randomUUID()},${a.account.tenant.id},false,0,0,500)`
  if(mode==='preference')await db`INSERT INTO feishu_admin.ct_preferences(public_id,tenant_id,member_id,allow_requests) VALUES (${randomUUID()},${a.account.tenant.id},${a.account.member.id},false)`
  if(mode==='rule'){const[scope]=await db`INSERT INTO feishu_admin.scope_set(tenant_id,name,base_mode) VALUES (${a.account.tenant.id},'Share denied scope','all') RETURNING id`;await db`INSERT INTO feishu_admin.ct_visibility_rule(public_id,tenant_id,viewer_scope_id,kind,effect) VALUES (${randomUUID()},${a.account.tenant.id},${scope!.id},'external','deny')`}
  expect(await request(a,'shareCreate')).toMatchObject({ok:false,error:{code:'EXTERNAL_DISABLED'}})
  expect(await db`SELECT id FROM feishu_admin.ct_share_token`).toHaveLength(0);expect(await db`SELECT id FROM feishu_admin.ct_idempotency`).toHaveLength(0)
  if(mode==='tenant')await db`DELETE FROM feishu_admin.ct_directory_policy`
  if(mode==='messenger')await db`DELETE FROM feishu_admin.msg_policy`
  if(mode==='preference')await db`DELETE FROM feishu_admin.ct_preferences`
 }
 expect(await db`SELECT id FROM feishu_admin.audit_event WHERE action LIKE 'contacts.share.%'`).toHaveLength(0)
})
it('LARK-CT-SHARE-006: concurrent creation with one key and concurrent revocation each commit only one mutation',async()=>{
 const a=await actor(),key=randomUUID(),created=await Promise.all([request(a,'shareCreate',{},key),request(a,'shareCreate',{},key)])
 expect(created.filter(r=>r.ok)).toHaveLength(1);const share=created.find(r=>r.ok).data;expect(created.find(r=>!r.ok)).toMatchObject({error:{code:'SECRET_NOT_REPLAYABLE',details:{resource_id:share.id}}});await creation(a,share)
 const revoked=await Promise.all([request(a,'shareRevoke',{share_id:share.id,expected_version:1}),request(a,'shareRevoke',{share_id:share.id,expected_version:1})])
 expect(revoked.filter(r=>r.ok)).toHaveLength(1);expect(revoked.find(r=>!r.ok)).toMatchObject({error:{code:'VERSION_CONFLICT'}});await revocation(revoked.find(r=>r.ok).data)
})
it('LARK-CT-SHARE-007: an Audit failure rolls back both creation and revocation including receipts before same-key retries',async()=>{
 const a=await actor(),db=service.db.admin
 for(const op of ['shareCreate','shareRevoke']){
  const share=op==='shareRevoke'?success(await request(a,'shareCreate')):null,key=randomUUID(),body=share?{share_id:share.id,expected_version:1}:{}
  await db.unsafe("CREATE FUNCTION feishu_admin.fail_contacts_share_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.action LIKE 'contacts.share.%' THEN RAISE EXCEPTION 'controlled Contacts share audit failure'; END IF; RETURN NEW; END $$")
  await db.unsafe('CREATE TRIGGER fail_contacts_share_audit BEFORE INSERT ON feishu_admin.audit_event FOR EACH ROW EXECUTE FUNCTION feishu_admin.fail_contacts_share_audit()')
  try{expect((await request(a,op,body,key)).ok).toBe(false);expect(await db`SELECT id FROM feishu_admin.ct_idempotency WHERE idempotency_key=${key}`).toHaveLength(0);if(share)expect((await db`SELECT revoked_at FROM feishu_admin.ct_share_token WHERE public_id=${share.id}`)[0]!.revoked_at).toBeNull();else expect(await db`SELECT id FROM feishu_admin.ct_share_token`).toHaveLength(0)}
  finally{await db.unsafe('DROP TRIGGER fail_contacts_share_audit ON feishu_admin.audit_event');await db.unsafe('DROP FUNCTION feishu_admin.fail_contacts_share_audit()')}
  const result=success(await request(a,op,body,key));if(share)await revocation(result);else await creation(a,result)
 }
})
it('LARK-CT-SHARE-008: missing key, malformed input and forged caller fields cannot create shares or retain a claim',async()=>{
 const a=await actor(),original=process.env.LARK_CONTACTS_SHARE_KEY_B64;delete process.env.LARK_CONTACTS_SHARE_KEY_B64
 try{expect((await request(a,'shareCreate')).ok).toBe(false)}finally{process.env.LARK_CONTACTS_SHARE_KEY_B64=original}
 for(const body of [{member_id:randomUUID()},{share_url:'https://untrusted.test/'},{token:'forged'}])expect(await request(a,'shareCreate',body)).toMatchObject({ok:false,error:{code:'VALIDATION'}})
 expect(await service.db.admin`SELECT id FROM feishu_admin.ct_share_token`).toHaveLength(0);expect(await service.db.admin`SELECT id FROM feishu_admin.ct_idempotency`).toHaveLength(0)
})
it('LARK-CT-SHARE-009: actual generated curl commands create and revoke through packaged Node Web and match the MySQL resource',async()=>{
 const a=await actor(),directory=resolve(process.env.LARK_SPEC_ROOT??'../../../mokelay-lark-workspace','design/contacts/tech-doc/api'),env={...process.env};delete env.LARK_ASSET_DIR
 const web=await startLarkWeb(env),sha=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex')
 try{
  recordLarkEvidence('documentation',{runtime:'packaged Node Web',operationIds:['shareCreate','shareRevoke'],openapiSha256:sha(await readFile(resolve(directory,'openapi.json'))),callsSha256:sha(await readFile(resolve(directory,'dsl-calls.sh')))})
  let share:any
  for(const op of ['shareCreate','shareRevoke']){
   const body=op==='shareCreate'?{}:{share_id:share.id,expected_version:share.version}
   const {stdout}=await promisify(execFile)('sh',[resolve(directory,'dsl-calls.sh'),op],{env:{...process.env,LARK_BASE_URL:web.base,LARK_AUTH_MODE:'cookie',LARK_BROWSER_COOKIE:a.browser.cookie,LARK_ACCOUNT_COOKIE:a.account.cookie.split('; ').slice(1).join('; '),LARK_X_ACCOUNT_CONTEXT:a.account.session.public_id,LARK_CSRF_TOKEN:a.browser.csrf,LARK_ORIGIN:web.base,LARK_IDEMPOTENCY_KEY:randomUUID(),LARK_REQUEST_JSON:JSON.stringify(body)},timeout:20000})
   const response=JSON.parse(stdout);expect(response.ok).toBe(true);recordLarkEvidence('http',{source:'generated-curl',request:{method:'POST',path:routes[op],body},response:{status:200,body:response}})
   if(op==='shareCreate'){share=response.data;await creation(a,share)}else await revocation(response.data)
  }
 }finally{await stopLarkProcess(web.child)}
},60000)

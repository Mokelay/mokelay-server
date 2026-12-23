import { roleProbe, expectRoleDenied } from '../helpers/lark-role-probe'
import { openWorkerDatabase, type WorkerDatabase } from '../../server/utils/lark/worker'
import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import postgres from 'postgres'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { authService } from '../helpers/lark-auth'
import { auditedFetch as fetch, recordLarkEvidence } from '../helpers/lark-evidence'
import { authWorker } from '../helpers/lark-auth-worker'
let service: Awaited<ReturnType<typeof authService>>
const otpKey=randomBytes(32), saved=process.env.LARK_AUTH_OTP_KEY_B64
beforeAll(async()=>{process.env.LARK_AUTH_OTP_KEY_B64=otpKey.toString('base64');service=await authService()},120_000)
beforeEach(async()=>{await service.db.admin`TRUNCATE feishu_admin.tenant,feishu_admin.browser_session,feishu_admin.login_identifier,feishu_admin.auth_event,feishu_admin.auth_idempotency,feishu_admin.platform_job,feishu_admin.platform_consumer_receipt,feishu_admin.auth_rate_limit_bucket CASCADE`})
afterEach(async()=>recordLarkEvidence('database',{challenges:await service.db.admin`SELECT public_id,status,attempts,consumed_at FROM feishu_admin.auth_challenge ORDER BY id`,flows:await service.db.admin`SELECT public_id,intent,state,next_action,first_factor_method,proof_version FROM feishu_admin.auth_flow ORDER BY id`,candidates:await service.db.admin`SELECT flow_id,target_tenant_id,target_account_id,auth_version,proof_method FROM feishu_admin.auth_flow_account ORDER BY id`,audit:await service.db.admin`SELECT event_type,outcome FROM feishu_admin.auth_event ORDER BY id`}))
afterAll(async()=>{if(service)await service.close();if(saved===undefined)delete process.env.LARK_AUTH_OTP_KEY_B64;else process.env.LARK_AUTH_OTP_KEY_B64=saved})
async function fixture(intent='login',purpose=intent,code='123456'){
 const b=await service.browser(),db=service.db.admin
 const [flow]=await db`INSERT INTO feishu_admin.auth_flow(browser_session_id,intent,return_path,expires_at) VALUES (${b.id},${intent},'/',now()+interval '10 minutes') RETURNING id,public_id`
 const [identifier]=await db`INSERT INTO feishu_admin.login_identifier(kind,issuer,normalized_hmac,ciphertext,key_ref) VALUES ('email','email:exact-local',${randomUUID()},${Buffer.from('test-encrypted-fixture')},'lark.auth.identifier') RETURNING id`
 const uuid=randomUUID(),digest=createHmac('sha256',otpKey).update(`auth.otp.v1:${uuid}:${purpose}:${code}`).digest('base64url')
 const [challenge]=await db`INSERT INTO feishu_admin.auth_challenge(public_id,flow_id,identifier_id,purpose,code_digest,key_ref,status,sent_at,resend_after,expires_at) VALUES (${uuid},${flow!.id},${identifier!.id},${purpose},${digest},'lark.auth.otp','sent',now(),now()+interval '60 seconds',now()+interval '5 minutes') RETURNING id,public_id`
 return {b,flow:flow!,identifier:identifier!,challenge:challenge!,code}
}
async function verify(f:Awaited<ReturnType<typeof fixture>>,code=f.code,key=randomUUID(),extra={}){
 const response=await fetch(service.base+'/api/lark/e0b256de-e8ad-5681-809e-8d3cc3ae5a2b',{method:'POST',headers:{'content-type':'application/json',cookie:f.b.cookie,origin:service.base,'x-csrf-token':f.b.csrf,'idempotency-key':key},body:JSON.stringify({flow_id:f.flow.public_id,challenge_id:f.challenge.public_id,code,...extra})});return{response,body:await response.json()}
}
async function bind(f:Awaited<ReturnType<typeof fixture>>,revoked=false){
 const a=await service.account(f.b);await service.db.admin`INSERT INTO feishu_admin.tenant_account_identifier(tenant_id,tenant_account_id,identifier_id,verified_at,bound_at,verification_flow_id,revoked_at) VALUES (${a.tenant.id},${a.account.id},${f.identifier.id},now(),now(),${f.flow.id},${revoked?new Date():null})`;return a
}
describe('Auth OTP consumption, durable failures and purpose-limited proof',()=>{
 it('TC-AUTH-02-005/verify-backend: wrong codes commit attempts, replay errors once and exhaust exactly at five',async()=>{
  const f=await fixture(),key=randomUUID();expect((await verify(f,'000000',key)).body).toMatchObject({ok:false,error:{code:'INVALID_VERIFICATION'}})
  expect((await verify(f,'000000',key)).body).toMatchObject({ok:false,error:{code:'INVALID_VERIFICATION'}})
  expect((await verify(f,'000001',key)).body).toMatchObject({ok:false,error:{code:'IDEMPOTENCY_CONFLICT'}})
  expect((await service.db.admin`SELECT attempts FROM feishu_admin.auth_challenge`)[0]?.attempts).toBe(1)
  for(let i=0;i<4;i++)expect((await verify(f,'000000')).body).toMatchObject({ok:false,error:{code:'INVALID_VERIFICATION'}})
  expect((await service.db.admin`SELECT status,attempts,consumed_at FROM feishu_admin.auth_challenge`)[0]).toEqual({status:'exhausted',attempts:5,consumed_at:null})
  expect((await verify(f)).body).toMatchObject({ok:false,error:{code:'INVALID_VERIFICATION'}})
  expect(await service.db.admin`SELECT id FROM feishu_admin.auth_event WHERE event_type='otp.verification.failed'`).toHaveLength(5)
  expect(await service.db.admin`SELECT id FROM feishu_admin.auth_flow_account`).toHaveLength(0)
 })
 it('TC-AUTH-03-001/verify-backend: snapshots only the verified identifier bindings across tenants and never creates a session',async()=>{
  const f=await fixture(),a=await bind(f),b=await bind(f);await bind(f,true);const other=await fixture();await bind(other)
  await service.db.admin`UPDATE feishu_admin.tenant_account SET auth_version=9 WHERE id=${b.account.id}`
  const before=await service.db.admin`SELECT id FROM feishu_admin.login_session`;const r=await verify(f)
  expect(r.body,JSON.stringify(r.body)).toMatchObject({ok:true,data:{state:'channel_verified',next_action:'SELECT_ACCOUNT',target_account_id:null,action_context:{required_factors:[],challenge_id:null}}})
  expect(r.response.headers.get('set-cookie')).toBeNull();expect(await service.db.admin`SELECT id FROM feishu_admin.login_session`).toEqual(before)
  expect(await service.db.admin`SELECT target_account_id,auth_version,proof_method FROM feishu_admin.auth_flow_account ORDER BY target_account_id`).toEqual([{target_account_id:a.account.id,auth_version:'1',proof_method:'otp'},{target_account_id:b.account.id,auth_version:'9',proof_method:'otp'}])
  expect(JSON.stringify(r.body)).not.toContain('Auth test tenant');expect(JSON.stringify(r.body)).not.toContain(f.code)
 })
 it('TC-AUTH-02-011/verify-backend: concurrent success and lost-response replay consume once without issuing another proof',async()=>{
  const f=await fixture(),key=randomUUID();await bind(f)
  const replies=await Promise.all(Array.from({length:4},()=>verify(f,f.code,key)));for(const r of replies)expect(r.body).toEqual(replies[0]!.body);expect(replies[0]!.body).toMatchObject({ok:true})
  expect((await verify(f)).body).toMatchObject({ok:false,error:{code:'CHALLENGE_CONSUMED'}})
  expect(await service.db.admin`SELECT id FROM feishu_admin.auth_flow_account`).toHaveLength(1);expect(await service.db.admin`SELECT id FROM feishu_admin.auth_event WHERE event_type='otp.verified'`).toHaveLength(1)
  expect((await service.db.admin`SELECT proof_version FROM feishu_admin.auth_flow WHERE id=${f.flow.id}`)[0]?.proof_version).toBe('2')
 })
 it('TC-AUTH-02-009/verify-backend: expiry, stale codes, wrong purpose and foreign ownership cannot produce proof',async()=>{
  for(const state of ['pending','failed','superseded','expired']){const f=await fixture();await service.db.admin`UPDATE feishu_admin.auth_challenge SET status=${state} WHERE id=${f.challenge.id}`;expect((await verify(f)).body).toMatchObject({ok:false,error:{code:'INVALID_VERIFICATION'}})}
  const f=await fixture(),other=await fixture();expect((await verify({...f,b:other.b})).body).toMatchObject({ok:false,error:{code:'FLOW_NOT_VISIBLE'}})
  expect((await verify(f,f.code,undefined,{challenge_id:other.challenge.public_id})).body).toMatchObject({ok:false,error:{code:'CHALLENGE_NOT_VISIBLE'}})
  await service.db.admin`UPDATE feishu_admin.auth_challenge SET purpose='reset' WHERE id=${f.challenge.id}`;expect((await verify(f)).body).toMatchObject({ok:false,error:{code:'PURPOSE_MISMATCH'}})
  await service.db.admin`UPDATE feishu_admin.auth_challenge SET purpose='login',expires_at=now()-interval '1 second' WHERE id=${f.challenge.id}`;expect((await verify(f)).body).toMatchObject({ok:false,error:{code:'CHALLENGE_EXPIRED'}})
  await service.db.admin`UPDATE feishu_admin.auth_flow SET expires_at=now()-interval '1 second' WHERE id=${other.flow.id}`;expect((await verify(other)).body).toMatchObject({ok:false,error:{code:'FLOW_EXPIRED'}})
  expect(await service.db.admin`SELECT id FROM feishu_admin.auth_flow_account`).toHaveLength(0)
 })
 it('API-CORE-008/verify-backend: new channels and recovery contact never replace the original actor or first factor',async()=>{
  for(const intent of ['change_binding','mfa_enroll']){
   const f=await fixture(intent),a=await service.account(f.b);await bind(f)
   await service.db.admin`UPDATE feishu_admin.auth_flow SET target_tenant_id=${a.tenant.id},target_account_id=${a.account.id},source_context_id=${a.session.public_id},first_factor_method='password',first_factor_at=now(),state='account_selected',next_action='ENTER_OTP' WHERE id=${f.flow.id}`
   await service.db.admin`INSERT INTO feishu_admin.auth_flow_account(flow_id,target_tenant_id,target_account_id,proof_method,auth_version,verified_at,expires_at) VALUES (${f.flow.id},${a.tenant.id},${a.account.id},'password',1,now(),now()+interval '5 minutes')`
   const r=await verify(f);expect(r.body,JSON.stringify(r.body)).toMatchObject({ok:true,data:{target_account_id:a.account.public_id,state:'account_selected'}})
   expect(await service.db.admin`SELECT target_account_id,proof_method FROM feishu_admin.auth_flow_account WHERE flow_id=${f.flow.id}`).toEqual([{target_account_id:a.account.id,proof_method:'password'}])
   expect((await service.db.admin`SELECT first_factor_method,proof_version,proved_identifier_id FROM feishu_admin.auth_flow WHERE id=${f.flow.id}`)[0]).toEqual({first_factor_method:'password',proof_version:'1',proved_identifier_id:null})
  }
  const f=await fixture('recovery','recovery_contact');await bind(f);expect((await verify(f)).body).toMatchObject({ok:true,data:{next_action:'WAIT_APPROVAL',target_account_id:null}})
  expect(await service.db.admin`SELECT id FROM feishu_admin.auth_flow_account WHERE flow_id=${f.flow.id}`).toHaveLength(0)
  expect((await service.db.admin`SELECT first_factor_method,proved_identifier_id FROM feishu_admin.auth_flow WHERE id=${f.flow.id}`)[0]).toEqual({first_factor_method:null,proved_identifier_id:null})
 })
 it('LARK-AUTH-OTP-VERIFY-006: a second factor is rejected here and unknown channels enter a restricted creation/join step',async()=>{
  const f=await fixture();await service.db.admin`UPDATE feishu_admin.auth_flow SET state='factor_required',next_action='VERIFY_MFA',first_factor_method='password',first_factor_at=now() WHERE id=${f.flow.id}`
  expect((await verify(f)).body).toMatchObject({ok:false,error:{code:'INVALID_FLOW_STATE'}});expect((await service.db.admin`SELECT status,attempts FROM feishu_admin.auth_challenge WHERE id=${f.challenge.id}`)[0]).toEqual({status:'sent',attempts:0})
  for(const intent of ['login','register','join','reset']){const f=await fixture(intent);expect((await verify(f)).body).toMatchObject({ok:true,data:{next_action:'CREATE_OR_JOIN',target_account_id:null}})}
 })
 it('LARK-AUTH-OTP-VERIFY-007: audit failure rolls back challenge consumption and proof snapshots together',async()=>{
  const f=await fixture();await bind(f)
  await service.db.admin.unsafe(`CREATE FUNCTION public.reject_verify_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.event_type='otp.verified' THEN RAISE EXCEPTION 'injected audit failure'; END IF; RETURN NEW; END $$`)
  await service.db.admin.unsafe('CREATE TRIGGER reject_verify_audit BEFORE INSERT ON feishu_admin.auth_event FOR EACH ROW EXECUTE FUNCTION public.reject_verify_audit()')
  try{expect((await verify(f)).body).toMatchObject({ok:false});expect((await service.db.admin`SELECT status,consumed_at FROM feishu_admin.auth_challenge`)[0]).toEqual({status:'sent',consumed_at:null});expect(await service.db.admin`SELECT id FROM feishu_admin.auth_flow_account`).toHaveLength(0);expect(await service.db.admin`SELECT id FROM feishu_admin.auth_idempotency`).toHaveLength(0)}finally{await service.db.admin.unsafe('DROP TRIGGER reject_verify_audit ON feishu_admin.auth_event');await service.db.admin.unsafe('DROP FUNCTION public.reject_verify_audit()')}
 })
 it('LARK-AUTH-OTP-VERIFY-008: routing returns only bounded facts and grants neither ordinary table visibility nor Worker access',async()=>{
  const f=await fixture();await bind(f);const web=await roleProbe(),worker=await roleProbe(service.db.workerUrl)
  try{expect(await web.read('SELECT id FROM feishu_admin.tenant_account')).toHaveLength(0);const facts=await web.call('resolve_identifier_bindings',[f.identifier.id]);expect(Object.keys(facts[0]!).sort()).toEqual(['account_id','auth_version','tenant_id']);await expectRoleDenied(worker.call('resolve_identifier_bindings',[f.identifier.id]))}finally{await web.close();await worker.close()}
  expect((await verify(f,f.code,undefined,{target_account_id:randomUUID(),first_factor_method:'password'})).body).toMatchObject({ok:false,error:{code:'INVALID_ARGUMENT'}})
 })
 it('LARK-AUTH-OTP-VERIFY-009: actual HTTP request, persistent delivery Worker and code consumption share one challenge',async()=>{
  const vars=['LARK_AUTH_IDENTIFIER_KEY_B64','LARK_AUTH_LOOKUP_KEY_B64','LARK_AUTH_DELIVERY_KEY_B64','LARK_AUTH_DELIVERY_URL'],old=Object.fromEntries(vars.map(k=>[k,process.env[k]]));for(const k of vars.slice(0,3))process.env[k]=randomBytes(32).toString('base64')
  let code='';const provider=createServer(async(req,res)=>{const chunks=[];for await(const chunk of req)chunks.push(chunk);code=JSON.parse(Buffer.concat(chunks).toString()).message.variables.code;res.writeHead(202,{'content-type':'application/json'});res.end(JSON.stringify({accepted:true,message_id:'proof-end-to-end'}))});await new Promise<void>(done=>provider.listen(0,'127.0.0.1',done));process.env.LARK_AUTH_DELIVERY_URL=`http://127.0.0.1:${(provider.address() as {port:number}).port}/send`;const sql=await openWorkerDatabase(service.db.workerUrl, 2)
  try{
   const b=await service.browser();const headers={'content-type':'application/json',cookie:b.cookie,origin:service.base,'x-csrf-token':b.csrf,'idempotency-key':randomUUID()};const flow=await(await fetch(service.base+'/api/lark/77cd1801-6a37-5b5f-b061-3694d022632f',{method:'POST',headers,body:JSON.stringify({intent:'login',return_path:'/'})})).json();expect(flow).toMatchObject({ok:true})
   const sent=await(await fetch(service.base+'/api/lark/0efd61e6-cc56-5985-a2fe-e227995d2404',{method:'POST',headers:{...headers,'idempotency-key':randomUUID()},body:JSON.stringify({flow_id:flow.data.flow_id,identifier:{kind:'email',value:'Proof@example.test'},purpose:'login'})})).json();expect(sent).toMatchObject({ok:true,data:{status:'pending'}})
   const w=authWorker('auth.delivery', sql,'proof-worker',service.application.snapshot,service.application.runtime,e=>recordLarkEvidence('worker',e));expect(await w.runOnce()).toBe(true);expect(code).toMatch(/^[0-9]{6}$/)
   const result=await(await fetch(service.base+'/api/lark/e0b256de-e8ad-5681-809e-8d3cc3ae5a2b',{method:'POST',headers:{...headers,'idempotency-key':randomUUID()},body:JSON.stringify({flow_id:flow.data.flow_id,challenge_id:sent.data.challenge_id,code})})).json();expect(result,JSON.stringify(result)).toMatchObject({ok:true,data:{state:'channel_verified',next_action:'CREATE_OR_JOIN'}})
   expect((await service.db.admin`SELECT status FROM feishu_admin.auth_challenge`)[0]?.status).toBe('consumed')
  }finally{await sql.end();provider.closeAllConnections();await new Promise<void>(done=>provider.close(()=>done()));for(const[k,v]of Object.entries(old))if(v===undefined)delete process.env[k];else process.env[k]=v}
 })
})

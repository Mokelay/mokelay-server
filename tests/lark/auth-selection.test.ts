import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest'
import { authService } from '../helpers/lark-auth'
import { auditedFetch as fetch, assertLarkApiData, recordTestRelease } from '../helpers/lark-evidence'
let service:Awaited<ReturnType<typeof authService>>
const key=randomBytes(32),saved=process.env.LARK_AUTH_LOOKUP_KEY_B64
const route='/api/lark/0a2335cc-a256-5a4a-a492-511d6cd5ebe9'
beforeAll(async()=>{process.env.LARK_AUTH_LOOKUP_KEY_B64=key.toString('base64');service=await authService();const release=await service.application.snapshot()
 if(service.db.dialect==='mysql'){
   const {readFile}=await import('node:fs/promises')
   const {createHash}=await import('node:crypto')
   const raw=await readFile('server/assets/lark/manifest.json')
   expect(release.manifest.releaseId).toBe(JSON.parse(raw.toString()).releaseId)
   recordTestRelease(release.manifest.releaseId,createHash('sha256').update(raw).digest('hex'))
 }
},120_000)
beforeEach(async()=>{await service.db.admin`TRUNCATE feishu_admin.tenant,feishu_admin.browser_session,feishu_admin.login_identifier,feishu_admin.auth_event,feishu_admin.auth_idempotency CASCADE`})
afterAll(async()=>{if(service)await service.close();if(saved===undefined)delete process.env.LARK_AUTH_LOOKUP_KEY_B64;else process.env.LARK_AUTH_LOOKUP_KEY_B64=saved})
async function fixture(method='otp',intent='login'){
 const b=await service.browser(),db=service.db.admin
 const [identifier]=await db`INSERT INTO feishu_admin.login_identifier(kind,issuer,normalized_hmac,ciphertext,key_ref) VALUES ('email','email:exact-local',${randomUUID()},${Buffer.from('fixture')},'lark.auth.identifier') RETURNING id`
 const [flow]=await db`INSERT INTO feishu_admin.auth_flow(browser_session_id,intent,return_path,expires_at,first_factor_method,first_factor_at,proved_identifier_id,state,next_action) VALUES (${b.id},${intent},'/',now()+interval '10 minutes',${method},now(),${identifier!.id},'channel_verified','SELECT_ACCOUNT') RETURNING id,public_id`
 return {b,flow:flow!,identifier:identifier!,method}
}
async function bind(f:Awaited<ReturnType<typeof fixture>>,passwordSet=true){
 const a=await service.account(f.b),db=service.db.admin
 await db`INSERT INTO feishu_admin.tenant_account_identifier(tenant_id,tenant_account_id,identifier_id,verified_at,bound_at,verification_flow_id) VALUES (${a.tenant.id},${a.account.id},${f.identifier.id},now(),now(),${f.flow.id})`
 await db`INSERT INTO feishu_admin.auth_flow_account(flow_id,target_tenant_id,target_account_id,proof_method,auth_version,verified_at,expires_at) VALUES (${f.flow.id},${a.tenant.id},${a.account.id},${f.method},1,now(),now()+interval '5 minutes')`
 if(passwordSet)await credential(a,'password')
 return a
}
async function credential(a:Awaited<ReturnType<typeof service.account>>,kind:string){await service.db.admin`INSERT INTO feishu_admin.tenant_account_credential(tenant_id,tenant_account_id,kind,credential_key,status,verifier,secret_ref,enabled_at) VALUES (${a.tenant.id},${a.account.id},${kind},${randomUUID()},'enabled',${kind==='password'?'fixture-verified-before-proof':null},${kind==='totp'?'test-secret-ref':null},now())`}
async function select(f:Awaited<ReturnType<typeof fixture>>,accountId:string,idem=randomUUID(),headers:Record<string,string>={}){const response=await fetch(service.base+route,{method:'POST',headers:{'content-type':'application/json',cookie:f.b.cookie,origin:service.base,'x-csrf-token':f.b.csrf,'idempotency-key':idem,...headers},body:JSON.stringify({flow_id:f.flow.public_id,account_id:accountId})});return{response,body:await response.json()}}
async function admin(a:Awaited<ReturnType<typeof bind>>){const db=service.db.admin;const[role]=await db`INSERT INTO feishu_admin.admin_role(tenant_id,code,name) VALUES (${a.tenant.id},${randomUUID()},'Admin') RETURNING id`;const[assignment]=await db`INSERT INTO feishu_admin.admin_assignment(tenant_id,member_id,role_id) VALUES (${a.tenant.id},${a.member.id},${role!.id}) RETURNING id`;return{role:role!,assignment:assignment!}}
async function policy(a:Awaited<ReturnType<typeof bind>>,overrides:Record<string,unknown>){
 const db=service.db.admin,[scope]=await db`INSERT INTO feishu_admin.scope_set(tenant_id,name,base_mode) VALUES (${a.tenant.id},'Selection policy','all') RETURNING id`
 const[p]=await db`INSERT INTO feishu_admin.security_policy(tenant_id,code,name,kind,status) VALUES (${a.tenant.id},${randomUUID()},'Selection','login','draft') RETURNING id`
 const rules={allowed_methods:['password','phone_otp','email_otp','sso','qr'],member_mfa:'optional',web_absolute_seconds:43200,web_idle_seconds:1800,remember_absolute_seconds:2592000,remember_idle_seconds:604800,admin_absolute_seconds:28800,admin_idle_seconds:1800,max_browser_sessions:5,sso_only:false,identity_provider_id:null,...overrides}
 const[v]=await db`INSERT INTO feishu_admin.security_policy_version(tenant_id,policy_id,version,rules) VALUES (${a.tenant.id},${p!.id},1,${db.json(rules)}) RETURNING id`
 await db`INSERT INTO feishu_admin.policy_binding(tenant_id,policy_version_id,subject_scope_id,auth_subject_kind,effective_from) VALUES (${a.tenant.id},${v!.id},${scope!.id},'tenant',now()-interval '1 second')`
 await db`UPDATE feishu_admin.security_policy_version SET published_at=now(),published_by_id=${a.member.id},rules_hash='fixture' WHERE id=${v!.id}`;await db`UPDATE feishu_admin.security_policy SET status='enabled',active_version_id=${v!.id} WHERE id=${p!.id}`
}
it('LARK-AUTH-SELECT-001: selection sets a proved target and next action without issuing an account cookie',async()=>{
 const f=await fixture(),a=await bind(f),r=await select(f,a.account.public_id)
 expect(r.body,JSON.stringify(r.body)).toMatchObject({ok:true,data:{target_account_id:a.account.public_id,state:'ready',next_action:'COMPLETE',action_context:{required_factors:[]}}});expect(r.response.headers.get('set-cookie')).toBeNull()
 const [stored]=await service.db.admin`SELECT target_tenant_id,target_account_id,proof_version FROM feishu_admin.auth_flow WHERE id=${f.flow.id}`
 const expected={target_tenant_id:a.tenant.id,target_account_id:a.account.id,proof_version:'2'}
 expect(stored).toEqual(expected)
 if(service.db.dialect==='mysql')assertLarkApiData('AUTH_ACCOUNT_SELECT','Selection binds this proved tenant and account and advances proof_version',stored,expected)
 const missing=await fixture(),newAccount=await bind(missing,false);expect((await select(missing,newAccount.account.public_id)).body).toMatchObject({ok:true,data:{next_action:'SET_PASSWORD',action_context:{required_factors:['password']}}})
})
it('LARK-AUTH-SELECT-002: unproved, revoked and restricted accounts cannot be selected',async()=>{
 const f=await fixture(),a=await bind(f),other=await service.account(f.b)
 expect((await select(f,other.account.public_id)).body).toMatchObject({ok:false,error:{code:'ACCOUNT_OUTSIDE_PROOF'}})
 await service.db.admin`UPDATE feishu_admin.tenant_account SET auth_version=2 WHERE id=${a.account.id}`;expect((await select(f,a.account.public_id)).body).toMatchObject({ok:false,error:{code:'ACCOUNT_OUTSIDE_PROOF'}})
 await service.db.admin`UPDATE feishu_admin.tenant_account SET auth_version=1 WHERE id=${a.account.id}`;await service.db.admin`UPDATE feishu_admin.member SET account_status='frozen' WHERE id=${a.member.id}`;expect((await select(f,a.account.public_id)).body).toMatchObject({ok:false,error:{code:'ACCOUNT_RESTRICTED'}})
 expect((await service.db.admin`SELECT target_account_id FROM feishu_admin.auth_flow WHERE id=${f.flow.id}`)[0]?.target_account_id).toBeNull()
})
it('LARK-AUTH-SELECT-003: current administrator assignment and password plus local TOTP are independently required',async()=>{
 const f=await fixture('otp','admin'),a=await bind(f)
 expect((await select(f,a.account.public_id)).body).toMatchObject({ok:false,error:{code:'ADMIN_ACCESS_DENIED'}})
 const assignment=await admin(a);expect((await select(f,a.account.public_id)).body).toMatchObject({ok:true,data:{next_action:'VERIFY_MFA',action_context:{required_factors:['password']}}})
 await service.db.admin`UPDATE feishu_admin.auth_flow SET first_factor_method='password' WHERE id=${f.flow.id}`;await service.db.admin`UPDATE feishu_admin.auth_flow_account SET proof_method='password' WHERE flow_id=${f.flow.id}`
 expect((await select(f,a.account.public_id)).body).toMatchObject({ok:true,data:{next_action:'ENROLL_MFA'}})
 await credential(a,'totp');await service.db.admin`UPDATE feishu_admin.auth_flow SET mfa_at=now() WHERE id=${f.flow.id}`
 expect((await select(f,a.account.public_id)).body).toMatchObject({ok:true,data:{next_action:'VERIFY_MFA',action_context:{required_factors:['totp']}}})
 await service.db.admin`UPDATE feishu_admin.admin_assignment SET revoked_at=now() WHERE id=${assignment.assignment.id}`;expect((await select(f,a.account.public_id)).body).toMatchObject({ok:false,error:{code:'ADMIN_ACCESS_DENIED'}})
})
it('LARK-AUTH-SELECT-004: policy tightening, opted-in MFA and source risk affect the next selection immediately',async()=>{
 const f=await fixture('password'),a=await bind(f)
 expect((await select(f,a.account.public_id)).body).toMatchObject({ok:true,data:{next_action:'COMPLETE'}})
 await policy(a,{member_mfa:'password_channel'});expect((await select(f,a.account.public_id)).body).toMatchObject({ok:true,data:{next_action:'VERIFY_MFA',action_context:{required_factors:['channel']}}})
 await service.db.admin`UPDATE feishu_admin.tenant_account SET mfa_enabled=true WHERE id=${a.account.id}`;expect((await select(f,a.account.public_id)).body).toMatchObject({ok:true,data:{next_action:'ENROLL_MFA'}})
 const g=await fixture('otp'),b=await bind(g);await service.db.admin`INSERT INTO feishu_admin.auth_event(event_key,request_id,event_type,intent,outcome,flow_public_id,occurred_at,retain_until) VALUES (${randomUUID()},${randomUUID()},'flow.risk.source','login','pending',${g.flow.public_id},now(),now()+interval '180 days')`
 expect((await select(g,b.account.public_id)).body).toMatchObject({ok:true,data:{next_action:'VERIFY_MFA',action_context:{required_factors:['password']}}})
})
it('LARK-AUTH-SELECT-005: concurrent selection replay is stable and cannot rewind another explicit selection',async()=>{
 const f=await fixture(),a=await bind(f),b=await bind(f),idem=randomUUID(),replies=await Promise.all(Array.from({length:3},()=>select(f,a.account.public_id,idem)))
 for(const r of replies)expect(r.body,JSON.stringify(r.body)).toMatchObject({ok:true,data:{target_account_id:a.account.public_id}})
 expect(await service.db.admin`SELECT id FROM feishu_admin.auth_event WHERE event_type='account.selected'`).toHaveLength(1)
 expect((await select(f,b.account.public_id,idem)).body).toMatchObject({ok:false,error:{code:'IDEMPOTENCY_CONFLICT'}})
 expect((await select(f,b.account.public_id)).body).toMatchObject({ok:true,data:{target_account_id:b.account.public_id}})
 expect((await select(f,a.account.public_id,idem)).body).toMatchObject({ok:false,error:{code:'IDEMPOTENCY_CONFLICT'}})
})
it('LARK-AUTH-SELECT-006: factor receipts bind the current account and proof generation; recovery-code acknowledgement is separate',async()=>{
 const f=await fixture('password','admin'),a=await bind(f),db=service.db.admin;await admin(a);await credential(a,'totp')
 expect((await select(f,a.account.public_id)).body).toMatchObject({ok:true,data:{next_action:'VERIFY_MFA'}})
 const batch=randomUUID();await db`UPDATE feishu_admin.tenant_account SET recovery_batch_id=${batch} WHERE id=${a.account.id}`
 const subject=createHmac('sha256',key).update(`auth.factor.v1:${f.flow.public_id}:${a.account.id}:1:2`).digest('base64url')
 await db`INSERT INTO feishu_admin.auth_event(event_key,request_id,event_type,intent,outcome,flow_public_id,subject_hmac,occurred_at,retain_until) VALUES (${randomUUID()},${randomUUID()},'mfa.verified.totp','admin','success',${f.flow.public_id},${subject},now(),now()+interval '180 days')`
 expect((await select(f,a.account.public_id)).body).toMatchObject({ok:true,data:{next_action:'ACK_RECOVERY_CODES',action_context:{recovery_batch_id:batch}}})
 await db`UPDATE feishu_admin.tenant_account SET recovery_codes_acknowledged_at=now() WHERE id=${a.account.id}`;expect((await select(f,a.account.public_id)).body).toMatchObject({ok:true,data:{next_action:'COMPLETE'}})
 await db`UPDATE feishu_admin.auth_flow SET proof_version=proof_version+1 WHERE id=${f.flow.id}`;expect((await select(f,a.account.public_id)).body).toMatchObject({ok:true,data:{next_action:'VERIFY_MFA'}})
})
it('LARK-AUTH-SELECT-007: sensitive flows revalidate the source session and cannot select another actor',async()=>{
 const f=await fixture('password','step_up'),a=await bind(f),other=await service.account(f.b),db=service.db.admin
 await db`UPDATE feishu_admin.auth_flow SET source_context_id=${a.session.public_id},target_tenant_id=${a.tenant.id},target_account_id=${a.account.id} WHERE id=${f.flow.id}`
 expect((await select(f,a.account.public_id)).body).toMatchObject({ok:false,error:{code:'UNAUTHENTICATED'}})
 const headers={cookie:a.cookie,'x-account-context':a.session.public_id}
 expect((await select(f,other.account.public_id,undefined,headers)).body).toMatchObject({ok:false,error:{code:'ACCOUNT_OUTSIDE_PROOF'}})
 expect((await select(f,a.account.public_id,undefined,headers)).body).toMatchObject({ok:true,data:{target_account_id:a.account.public_id}})
 await db`UPDATE feishu_admin.login_session SET revoked_at=now(),revoked_reason='test' WHERE id=${a.session.id}`
 expect((await select(f,a.account.public_id,undefined,headers)).body).toMatchObject({ok:false,error:{code:'UNAUTHENTICATED'}})
})
it('LARK-AUTH-SELECT-008: withdrawn login methods cannot be bypassed by an existing first-factor proof',async()=>{
 const f=await fixture('password'),a=await bind(f);await policy(a,{allowed_methods:['phone_otp']})
 expect((await select(f,a.account.public_id)).body).toMatchObject({ok:false,error:{code:'METHOD_NOT_ALLOWED'}})
 const g=await fixture('otp'),b=await bind(g);await policy(b,{allowed_methods:['password']})
 expect((await select(g,b.account.public_id)).body).toMatchObject({ok:true,data:{next_action:'VERIFY_MFA',action_context:{required_factors:['password']}}})
})

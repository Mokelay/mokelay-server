import { createCipheriv, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest'
import { hashPassword } from 'mokelay-server-core/utils/password'
import { authService } from '../helpers/lark-auth'
import { auditedFetch as fetch, recordLarkEvidence } from '../helpers/lark-evidence'
let service:Awaited<ReturnType<typeof authService>>, verifier:string
const lookup=randomBytes(32),hintKey=randomBytes(32),env=['LARK_AUTH_LOOKUP_KEY_B64','LARK_AUTH_HINT_KEY_B64'] as const,saved=Object.fromEntries(env.map(k=>[k,process.env[k]]))
const route='/api/lark/f8a2a825-97e4-56e3-a5d7-418f7cfaf5d5',secret='  密码😀 exact bytes  '
beforeAll(async()=>{process.env.LARK_AUTH_LOOKUP_KEY_B64=lookup.toString('base64');process.env.LARK_AUTH_HINT_KEY_B64=hintKey.toString('base64');service=await authService();await service.application.snapshot();verifier=await hashPassword(secret,{algorithm:'argon2id',memoryKiB:19456,iterations:2})},120_000)
beforeEach(async()=>{await service.db.admin`TRUNCATE feishu_admin.tenant,feishu_admin.browser_session,feishu_admin.login_identifier,feishu_admin.auth_event,feishu_admin.auth_idempotency,feishu_admin.auth_rate_limit_bucket CASCADE`})
afterEach(async()=>recordLarkEvidence('database',{flows:await service.db.admin`SELECT public_id,state,next_action,first_factor_method,proof_version FROM feishu_admin.auth_flow ORDER BY id`,candidates:await service.db.admin`SELECT flow_id,target_account_id,auth_version,proof_method FROM feishu_admin.auth_flow_account ORDER BY id`,guards:await service.db.admin`SELECT attempt_count,blocked_until FROM feishu_admin.auth_rate_limit_bucket WHERE dimension='account_source' ORDER BY id`,events:await service.db.admin`SELECT event_type,outcome FROM feishu_admin.auth_event ORDER BY id`}))
afterAll(async()=>{if(service)await service.close();for(const key of env){if(saved[key]===undefined)delete process.env[key];else process.env[key]=saved[key]}})
async function fixture(value='User@example.test',intent='login'){
 const b=await service.browser(),db=service.db.admin
 const [flow]=await db`INSERT INTO feishu_admin.auth_flow(browser_session_id,intent,return_path,expires_at) VALUES (${b.id},${intent},'/',now()+interval '10 minutes') RETURNING id,public_id`
 const digest=createHmac('sha256',lookup).update('auth.identifier.v1:email:email:exact-local:'+value).digest('base64url')
 const [identifier]=await db`INSERT INTO feishu_admin.login_identifier(kind,issuer,normalized_hmac,ciphertext,key_ref) VALUES ('email','email:exact-local',${digest},${Buffer.from('fixture')},'lark.auth.identifier') ON CONFLICT(kind,issuer,normalized_hmac) DO UPDATE SET status='active' RETURNING id`
 return{b,flow:flow!,identifier:identifier!,value}
}
async function bind(f:Awaited<ReturnType<typeof fixture>>,hash:string|null=verifier){
 const a=await service.account(f.b),db=service.db.admin
 await db`INSERT INTO feishu_admin.tenant_account_identifier(tenant_id,tenant_account_id,identifier_id,verified_at,bound_at,verification_flow_id) VALUES (${a.tenant.id},${a.account.id},${f.identifier.id},now(),now(),${f.flow.id})`
 if(hash!==null)await db`INSERT INTO feishu_admin.tenant_account_credential(tenant_id,tenant_account_id,kind,credential_key,status,verifier,enabled_at) VALUES (${a.tenant.id},${a.account.id},'password',${randomUUID()},'enabled',${hash},now())`
 return a
}
async function verify(f:Awaited<ReturnType<typeof fixture>>,password=secret,key=randomUUID(),extra:Record<string,unknown>={},headers:Record<string,string>={}){
 const response=await fetch(service.base+route,{method:'POST',headers:{'content-type':'application/json',cookie:f.b.cookie,origin:service.base,'x-csrf-token':f.b.csrf,'idempotency-key':key,...headers},body:JSON.stringify({flow_id:f.flow.public_id,identifier:{kind:'email',value:f.value},password,...extra})});return{response,body:await response.json()}
}
it('LARK-AUTH-PASSWORD-001: exact Unicode password proves only matching independent accounts, without sessions or credential leaks',async()=>{
 const f=await fixture(),a=await bind(f);await bind(f,await hashPassword('another password'));await bind(f,null)
 const before=await service.db.admin`SELECT id FROM feishu_admin.login_session`,r=await verify(f)
 expect(r.body,JSON.stringify(r.body)).toMatchObject({ok:true,data:{next_action:'COMPLETE',target_account_id:a.account.public_id}});expect(r.response.headers.get('set-cookie')).toBeNull()
 expect(await service.db.admin`SELECT id FROM feishu_admin.login_session`).toEqual(before)
 expect(await service.db.admin`SELECT target_account_id,proof_method FROM feishu_admin.auth_flow_account`).toEqual([{target_account_id:a.account.id,proof_method:'password'}])
 expect(JSON.stringify(r.body)).not.toContain(secret);expect(JSON.stringify(r.body)).not.toContain(verifier)
 const list=await(await fetch(service.base+'/api/lark/d48bdd3e-6dc0-5ac0-aec3-b81e38333f84?flow_id='+f.flow.public_id,{headers:{cookie:f.b.cookie}})).json();expect(list.data.accounts.map((r:any)=>r.account_id)).toEqual([a.account.public_id])
})
it('LARK-AUTH-PASSWORD-002: unknown accounts, missing credentials and altered password bytes share the same public rejection',async()=>{
 const f=await fixture();await bind(f)
 for(const value of [secret.trim(),secret.normalize('NFKC')+'x'])expect((await verify(f,value)).body).toMatchObject({ok:false,error:{code:'INVALID_CREDENTIALS',message:'账号或密码不正确。'}})
 const unknown=await fixture('unknown@example.test');expect((await verify(unknown)).body).toMatchObject({ok:false,error:{code:'INVALID_CREDENTIALS',message:'账号或密码不正确。'}})
 const missing=await fixture('missing@example.test');await bind(missing,null);expect((await verify(missing)).body).toMatchObject({ok:false,error:{code:'INVALID_CREDENTIALS'}})
 expect(await service.db.admin`SELECT id FROM feishu_admin.auth_flow_account`).toHaveLength(0)
})
it('LARK-AUTH-PASSWORD-003: same-key failures replay once, changed requests conflict and rolling cooldown survives another browser',async()=>{
 const f=await fixture(),a=await bind(f),key=randomUUID()
 for(let i=0;i<2;i++)expect((await verify(f,'wrong',key)).body).toMatchObject({ok:false,error:{code:'INVALID_CREDENTIALS'}})
 expect((await verify(f,'different',key)).body).toMatchObject({ok:false,error:{code:'IDEMPOTENCY_CONFLICT'}})
 const another=await fixture();for(let i=0;i<4;i++)expect((await verify(another,'wrong')).body).toMatchObject({ok:false,error:{code:'INVALID_CREDENTIALS'}})
 expect((await verify(f)).body).toMatchObject({ok:false,error:{code:'SOURCE_COOLDOWN'}})
 expect(await service.db.admin`SELECT id FROM feishu_admin.auth_event WHERE event_type='password.verification.failed'`).toHaveLength(5)
 expect((await service.db.admin`SELECT attempt_count,blocked_until>now() AS blocked FROM feishu_admin.auth_rate_limit_bucket`)[0]).toEqual({attempt_count:5,blocked:true})
 expect(await service.db.admin`SELECT id FROM feishu_admin.auth_flow_account WHERE target_account_id=${a.account.id}`).toHaveLength(0)
},30000)
it('LARK-AUTH-PASSWORD-004: simultaneous same-key success creates one proof and preserves multiple matching accounts',async()=>{
 const f=await fixture(),a=await bind(f),b=await bind(f),key=randomUUID()
 const replies=await Promise.all(Array.from({length:3},()=>verify(f,secret,key)))
 for(const r of replies)expect(r.body,JSON.stringify(r.body)).toMatchObject({ok:true,data:{next_action:'SELECT_ACCOUNT'}})
 expect(await service.db.admin`SELECT target_account_id FROM feishu_admin.auth_flow_account ORDER BY target_account_id`).toEqual([{target_account_id:a.account.id},{target_account_id:b.account.id}])
 expect(await service.db.admin`SELECT id FROM feishu_admin.auth_event WHERE event_type='password.verified'`).toHaveLength(1)
})
it('LARK-AUTH-PASSWORD-005: expired, foreign, cancelled and malformed requests cannot inspect credentials',async()=>{
 const f=await fixture();await bind(f);const other=await fixture('other@example.test')
 expect((await verify({...f,b:other.b})).body).toMatchObject({ok:false,error:{code:'FLOW_NOT_VISIBLE'}})
 expect((await verify(f,secret,undefined,{account_hint:'tampered'})).body).toMatchObject({ok:false,error:{code:'INVALID_ACCOUNT_HINT'}})
 expect((await verify(f,secret,undefined,{tenant_id:'1'})).body).toMatchObject({ok:false,error:{code:'INVALID_ARGUMENT'}})
 await service.db.admin`UPDATE feishu_admin.auth_flow SET state='cancelled' WHERE id=${f.flow.id}`;expect((await verify(f)).body).toMatchObject({ok:false})
 await service.db.admin`UPDATE feishu_admin.auth_flow SET state='started',expires_at=now()-interval '1 second' WHERE id=${f.flow.id}`;expect((await verify(f)).body).toMatchObject({ok:false})
 expect(await service.db.admin`SELECT id FROM feishu_admin.auth_flow_account`).toHaveLength(0)
})
it('LARK-AUTH-PASSWORD-006: audit failure rolls back proof, flow transition and idempotency result atomically',async()=>{
 const f=await fixture();await bind(f)
 await service.db.admin.unsafe(`CREATE FUNCTION public.reject_password_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.event_type='password.verified' THEN RAISE EXCEPTION 'injected audit failure'; END IF; RETURN NEW; END $$`)
 await service.db.admin.unsafe('CREATE TRIGGER reject_password_audit BEFORE INSERT ON feishu_admin.auth_event FOR EACH ROW EXECUTE FUNCTION public.reject_password_audit()')
 try{expect((await verify(f)).body).toMatchObject({ok:false});expect(await service.db.admin`SELECT id FROM feishu_admin.auth_flow_account`).toHaveLength(0);expect(await service.db.admin`SELECT id FROM feishu_admin.auth_idempotency`).toHaveLength(0);expect((await service.db.admin`SELECT state FROM feishu_admin.auth_flow WHERE id=${f.flow.id}`)[0]?.state).toBe('started')}finally{await service.db.admin.unsafe('DROP TRIGGER reject_password_audit ON feishu_admin.auth_event');await service.db.admin.unsafe('DROP FUNCTION public.reject_password_audit()')}
})
it('LARK-AUTH-PASSWORD-007: a browser-bound account hint narrows proof without substituting credentials',async()=>{
 const f=await fixture(),a=await bind(f),b=await bind(f)
 function hint(accountId:string,expiresAt=new Date(Date.now()+60000).toISOString(),browser=f.b){const nonce=randomBytes(12),cipher=createCipheriv('aes-256-gcm',hintKey,nonce);cipher.setAAD(Buffer.from('auth.account-hint.v1:'+browser.publicId));const bytes=Buffer.concat([cipher.update(JSON.stringify({browser_id:browser.publicId,account_id:accountId,expires_at:expiresAt}),'utf8'),cipher.final()]);return 'v1.'+Buffer.concat([nonce,cipher.getAuthTag(),bytes]).toString('base64url')}
 const token=hint(a.account.public_id);expect((await verify(f,secret,undefined,{account_hint:token})).body).toMatchObject({ok:true})
 expect(await service.db.admin`SELECT target_account_id FROM feishu_admin.auth_flow_account`).toEqual([{target_account_id:a.account.id}])
 const other=await fixture();expect((await verify(other,secret,undefined,{account_hint:token})).body).toMatchObject({ok:false,error:{code:'INVALID_ACCOUNT_HINT'}})
 expect((await verify(f,secret,undefined,{account_hint:hint(b.account.public_id,new Date(Date.now()-1000).toISOString())})).body).toMatchObject({ok:false,error:{code:'INVALID_ACCOUNT_HINT'}})
 expect((await verify(f,'wrong',undefined,{account_hint:token})).body).toMatchObject({ok:false,error:{code:'INVALID_CREDENTIALS'}})
})
it('LARK-AUTH-PASSWORD-008: one account shares cooldown across identifiers, concurrent browsers and spoofed forwarding headers',async()=>{
 const f=await fixture(),a=await bind(f),alias=await fixture('alias@example.test'),db=service.db.admin
 await db`INSERT INTO feishu_admin.tenant_account_identifier(tenant_id,tenant_account_id,identifier_id,verified_at,bound_at,verification_flow_id) VALUES (${a.tenant.id},${a.account.id},${alias.identifier.id},now(),now(),${alias.flow.id})`
 const replies=await Promise.all(Array.from({length:6},(_,i)=>verify(i%2?alias:f,'wrong',undefined,{}, {'x-forwarded-for':'203.0.113.'+i})))
 expect(replies.filter(r=>r.body.error.code==='INVALID_CREDENTIALS')).toHaveLength(5);expect(replies.filter(r=>r.body.error.code==='SOURCE_COOLDOWN')).toHaveLength(1)
 expect(await db`SELECT id FROM feishu_admin.auth_event WHERE event_type='password.verification.failed'`).toHaveLength(5)
 expect((await verify(alias)).body).toMatchObject({ok:false,error:{code:'SOURCE_COOLDOWN'}})
})
it('LARK-AUTH-PASSWORD-009: failures use a true rolling window and an expired cooldown permits correct verification',async()=>{
 const f=await fixture(),a=await bind(f),db=service.db.admin,subject=createHmac('sha256',lookup).update('auth.password.account-source.v1:'+a.account.id+':127.0.0.1').digest('base64url')
 // Real HTTP and Argon2 may take more than a second under parallel load.
 // Keep four records safely within the rolling window and one outside; exact
 // millisecond boundary behavior is checked separately with the same real DSL.
 for(const seconds of [840,800,700,100,901])await db`INSERT INTO feishu_admin.auth_event(event_key,request_id,event_type,intent,outcome,flow_public_id,subject_hmac,occurred_at,retain_until) VALUES (${randomUUID()},${randomUUID()},'password.verification.failed','login','failure',${f.flow.public_id},${subject},now()-${seconds}*interval '1 second',now()+interval '180 days')`
 expect((await verify(f,'wrong')).body).toMatchObject({ok:false,error:{code:'INVALID_CREDENTIALS'}})
 expect((await db`SELECT attempt_count FROM feishu_admin.auth_rate_limit_bucket WHERE key_hash=${subject}`)[0]?.attempt_count).toBe(5)
 expect((await verify(f)).body).toMatchObject({ok:false,error:{code:'SOURCE_COOLDOWN'}})
 await db`UPDATE feishu_admin.auth_rate_limit_bucket SET blocked_until=now()-interval '1 second' WHERE key_hash=${subject}`
 expect((await verify(f)).body).toMatchObject({ok:true})
})
it('LARK-AUTH-PASSWORD-010: disabled password methods and SSO-only policies reject even a correct local verifier',async()=>{
 const f=await fixture(),a=await bind(f),db=service.db.admin
 const [scope]=await db`INSERT INTO feishu_admin.scope_set(tenant_id,name,base_mode) VALUES (${a.tenant.id},'Password policy','all') RETURNING id`
 const [provider]=await db`INSERT INTO feishu_admin.identity_provider(tenant_id,name,protocol,issuer,metadata,scope_id,enabled,tested_version) VALUES (${a.tenant.id},'SSO','oidc','https://idp.example.test',${db.json({})},${scope!.id},true,1) RETURNING public_id`
 const rules={allowed_methods:['sso','password'],member_mfa:'optional',web_absolute_seconds:43200,web_idle_seconds:1800,remember_absolute_seconds:2592000,remember_idle_seconds:604800,admin_absolute_seconds:28800,admin_idle_seconds:1800,max_browser_sessions:5,sso_only:true,identity_provider_id:provider!.public_id}
 const [policy]=await db`INSERT INTO feishu_admin.security_policy(tenant_id,code,name,kind,status) VALUES (${a.tenant.id},${randomUUID()},'SSO-only','login','draft') RETURNING id`
 const [version]=await db`INSERT INTO feishu_admin.security_policy_version(tenant_id,policy_id,version,rules) VALUES (${a.tenant.id},${policy!.id},1,${db.json(rules)}) RETURNING id`
 await db`INSERT INTO feishu_admin.policy_binding(tenant_id,policy_version_id,subject_scope_id,auth_subject_kind,effective_from) VALUES (${a.tenant.id},${version!.id},${scope!.id},'tenant',now()-interval '1 second')`
 await db`UPDATE feishu_admin.security_policy_version SET published_at=now(),published_by_id=${a.member.id},rules_hash='test' WHERE id=${version!.id}`;await db`UPDATE feishu_admin.security_policy SET status='enabled',active_version_id=${version!.id} WHERE id=${policy!.id}`
 expect((await verify(f)).body).toMatchObject({ok:false,error:{code:'INVALID_CREDENTIALS'}})
 expect(await db`SELECT id FROM feishu_admin.auth_flow_account`).toHaveLength(0)
})
it('LARK-AUTH-PASSWORD-011: a single matching account immediately enters current MFA policy or is rejected when restricted',async()=>{
 const f=await fixture(),a=await bind(f),db=service.db.admin
 await db`UPDATE feishu_admin.tenant_account SET mfa_enabled=true WHERE id=${a.account.id}`
 expect((await verify(f)).body).toMatchObject({ok:true,data:{target_account_id:a.account.public_id,next_action:'ENROLL_MFA',action_context:{required_factors:['channel','totp']}}})
 await db`UPDATE feishu_admin.member SET account_status='frozen' WHERE id=${a.member.id}`
 expect((await verify(f)).body).toMatchObject({ok:false,error:{code:'ACCOUNT_RESTRICTED'}})
})

it('LARK-AUTH-PASSWORD-012: the audit DSL enforces the exact rolling boundary and excludes future events',async()=>{
 const f=await fixture(),db=service.db.admin,subject='exact-window-'+randomUUID(),at=Date.now()
 for(const offset of [899999,900000,900001,-1])await db`INSERT INTO feishu_admin.auth_event(event_key,request_id,event_type,intent,outcome,flow_public_id,subject_hmac,occurred_at,retain_until) VALUES (${randomUUID()},${randomUUID()},'password.verification.failed','login','failure',${f.flow.public_id},${subject},${new Date(at-offset)},${new Date(at+15552000000)})`
 const {executeFragmentCommand}=await import('mokelay-server-core/utils/orchestration')
 const {createExecutionContext}=await import('mokelay-server-core/utils/execution-context')
 const release=await service.application.snapshot()
 const result=await executeFragmentCommand({fragmentUuid:'audit__password_failure',params:{subject,flow_id:f.flow.public_id,intent:'login',at:new Date(at).toISOString()}},
  {...service.application.runtime,loadApiJson:release.loadApiJson,context:createExecutionContext({entrypoint:'internal',releaseId:release.releaseId,databaseScope:{authFlow:'pre_auth'}})})
 expect(result.data).toEqual({failures:2})
 expect(await db`SELECT id FROM feishu_admin.auth_event WHERE subject_hmac=${subject}`).toHaveLength(5)
 recordLarkEvidence('database',{boundary:'(at - 900 seconds, at], exact millisecond exclusion and future-event exclusion',observed:result.data,storedEvents:5})
})

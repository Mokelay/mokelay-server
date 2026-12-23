import { createCipheriv, createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest'
import { hashPassword, verifyPassword } from 'mokelay-server-core/utils/password'
import { authService } from '../helpers/lark-auth'
import { auditedFetch as fetch, recordLarkEvidence } from '../helpers/lark-evidence'
let disableRoute:string,codesRoute:string,ackRoute:string,changeRoute:string,resetRoute:string,screenMode='safe',screenHook:(()=>Promise<void>)|undefined
const screenCalls:any[]=[],vault=new Map<string,{tenant:string,secret:Buffer}>()
const provider=createServer(async(req,res)=>{let raw='';for await(const chunk of req)raw+=chunk;const body=JSON.parse(raw);if(req.url==='/resolve'){const entry=vault.get(body.reference);if(!entry||entry.tenant!==body.tenant_id){res.writeHead(403);res.end('{}');return}res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({reference:body.reference,tenant_id:entry.tenant,secret_base64:entry.secret.toString('base64')}));return}screenCalls.push(body);if(screenHook)await screenHook();if(screenMode==='unavailable'){res.writeHead(503);res.end('{}');return}res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({algorithm:'sha256',prefix:body.prefix,complete:screenMode!=='incomplete',catalog_version:'controlled-grant-catalog',suffixes:[]}))})
let service:Awaited<ReturnType<typeof authService>>,route:string,verifier:string
const lookup=randomBytes(32),identifierKey=randomBytes(32),saved:Record<string,string|undefined>={},password='Grant test password with enough entropy!'
beforeAll(async()=>{await new Promise<void>(done=>provider.listen(0,'127.0.0.1',done));for(const[k,v]of Object.entries({LARK_AUTH_RECOVERY_KEY_B64:randomBytes(32).toString('base64'),LARK_AUTH_VAULT_RESOLVE_URL:`http://127.0.0.1:${(provider.address() as {port:number}).port}/resolve`,LARK_AUTH_VAULT_API_TOKEN:'grant-test-vault',LARK_AUTH_PASSWORD_SCREEN_URL:`http://127.0.0.1:${(provider.address() as {port:number}).port}/screen`,LARK_AUTH_DELIVERY_KEY_B64:randomBytes(32).toString('base64'),LARK_AUTH_LOOKUP_KEY_B64:lookup.toString('base64'),LARK_AUTH_IDENTIFIER_KEY_B64:identifierKey.toString('base64')})){saved[k]=process.env[k];process.env[k]=v}service=await authService();const m=JSON.parse(await readFile('server/assets/lark/manifest.json','utf8'));route=m.http.find((e:any)=>e.origin.operationId==='AUTH_GRANT_CREATE').path;resetRoute=m.http.find((e:any)=>e.origin.operationId==='PASSWORD_RESET').path;changeRoute=m.http.find((e:any)=>e.origin.operationId==='ACCOUNT_PASSWORD_CHANGE').path;disableRoute=m.http.find((e:any)=>e.origin.operationId==='MFA_DISABLE').path;codesRoute=m.http.find((e:any)=>e.origin.operationId==='MFA_CODES_REGENERATE').path;ackRoute=m.http.find((e:any)=>e.origin.operationId==='ACCOUNT_CODES_ACK').path;await service.application.snapshot();verifier=await hashPassword(password,{algorithm:'argon2id',memoryKiB:19456,iterations:2})},120_000)
beforeEach(async()=>{screenMode='safe';screenHook=undefined;screenCalls.length=0;vault.clear();await service.db.admin`TRUNCATE feishu_admin.tenant,feishu_admin.browser_session,feishu_admin.login_identifier,feishu_admin.auth_event,feishu_admin.auth_idempotency,feishu_admin.platform_job,feishu_admin.platform_consumer_receipt CASCADE`})
afterEach(async()=>recordLarkEvidence('database',{grants:await service.db.admin`SELECT public_id,purpose,auth_version,source_context_id,consumed_at,revoked_at,expires_at FROM feishu_admin.auth_grant ORDER BY id`,audits:await service.db.admin`SELECT event_type,outcome FROM feishu_admin.auth_event WHERE event_type='grant.issued' ORDER BY id`}))
afterAll(async()=>{if(service)await service.close();provider.closeAllConnections();await new Promise<void>(done=>provider.close(()=>done()));for(const[k,v]of Object.entries(saved))if(v===undefined)delete process.env[k];else process.env[k]=v})
type Browser=Awaited<ReturnType<typeof service.browser>>
async function post(b:Browser,path:string,body:unknown,key=randomUUID(),headers:Record<string,string>={}){return await(await fetch(service.base+path,{method:'POST',headers:{'content-type':'application/json',origin:service.base,cookie:b.cookie,'x-csrf-token':b.csrf,'idempotency-key':key,...headers},body:JSON.stringify(body)})).json()}
async function fixture(reset=false,intent='step_up'){
 const b=await service.browser(),a=await service.account(b),db=service.db.admin,email=randomUUID()+'@example.test',digest=createHmac('sha256',lookup).update('auth.identifier.v1:email:email:exact-local:'+email).digest('base64url'),nonce=randomBytes(12),cipher=createCipheriv('aes-256-gcm',identifierKey,nonce)
 cipher.setAAD(Buffer.from('auth.identifier.v1:'+digest));const encrypted=Buffer.concat([cipher.update(email),cipher.final()]),data=Buffer.from('v1.'+Buffer.concat([nonce,cipher.getAuthTag(),encrypted]).toString('base64url'))
 await db`INSERT INTO feishu_admin.tenant_account_credential(tenant_id,tenant_account_id,kind,credential_key,status,verifier,enabled_at) VALUES (${a.tenant.id},${a.account.id},'password',${randomUUID()},'enabled',${verifier},now())`
 const[i]=await db`INSERT INTO feishu_admin.login_identifier(kind,issuer,normalized_hmac,ciphertext,key_ref) VALUES ('email','email:exact-local',${digest},${data},'lark.auth.identifier') RETURNING id`,[seed]=await db`INSERT INTO feishu_admin.auth_flow(browser_session_id,intent,return_path,expires_at) VALUES (${b.id},'login','/',now()+interval '5 minutes') RETURNING id`
 await db`INSERT INTO feishu_admin.tenant_account_identifier(tenant_id,tenant_account_id,identifier_id,verified_at,bound_at,verification_flow_id) VALUES (${a.tenant.id},${a.account.id},${i!.id},now(),now(),${seed!.id})`
 const headers:Record<string,string>=reset?{}:{cookie:a.cookie,'x-account-context':a.session.public_id},flow=await post(b,'/api/lark/77cd1801-6a37-5b5f-b061-3694d022632f',{intent:reset?'reset':intent,return_path:'/'},undefined,headers);expect(flow,JSON.stringify(flow)).toMatchObject({ok:true});const flowId=flow.data.flow_id
 if(reset){
  await db`UPDATE feishu_admin.auth_flow SET first_factor_method='otp',first_factor_at=now(),proved_identifier_id=${i!.id},state='account_selected',next_action='COMPLETE',target_account_id=${a.account.id},target_tenant_id=${a.tenant.id} WHERE public_id=${flowId}`
  await db`INSERT INTO feishu_admin.auth_flow_account(flow_id,target_tenant_id,target_account_id,proof_method,auth_version,verified_at,expires_at) SELECT id,${a.tenant.id},${a.account.id},'otp',1,now(),now()+interval '5 minutes' FROM feishu_admin.auth_flow WHERE public_id=${flowId}`
 }else expect(await post(b,'/api/lark/f8a2a825-97e4-56e3-a5d7-418f7cfaf5d5',{flow_id:flowId,identifier:{kind:'email',value:email},password},undefined,headers)).toMatchObject({ok:true,data:{next_action:'COMPLETE'}})
 const input=reset?{operation_id:'PASSWORD_RESET',path_parameters:{},parameters:{flow_id:flowId,account_id:a.account.public_id,new_password:'A different reset password with entropy!'}}:{operation_id:'ACCOUNT_PASSWORD_CHANGE',path_parameters:{},parameters:{current_password:password,new_password:'A different new password with entropy!',expected_credential_version:1}}
 const request={flow_id:flowId,purpose:reset?'password_reset':'password_change',operation_input:input}
 return{b,a,flowId,headers,request,email}
}
async function strongSource(f:Awaited<ReturnType<typeof fixture>>,admin=false){
 const db=service.db.admin,secret=randomBytes(20),ref='vault://lark/auth/totp/'+randomUUID();vault.set(ref,{tenant:f.a.tenant.id,secret})
 await db`INSERT INTO feishu_admin.tenant_account_credential(tenant_id,tenant_account_id,kind,credential_key,status,secret_ref,enabled_at) VALUES (${f.a.tenant.id},${f.a.account.id},'totp',${randomUUID()},'enabled',${ref},now())`
 await db`UPDATE feishu_admin.tenant_account SET mfa_enabled=true WHERE id=${f.a.account.id}`
 if(admin){const[r]=await db`INSERT INTO feishu_admin.admin_role(tenant_id,code,name) VALUES (${f.a.tenant.id},${randomUUID()},'Grant admin') RETURNING id`;await db`INSERT INTO feishu_admin.admin_assignment(tenant_id,member_id,role_id) VALUES (${f.a.tenant.id},${f.a.member.id},${r!.id})`}
 await db`UPDATE feishu_admin.login_session SET auth_level=${admin?'admin_mfa':'mfa'},auth_method='password+totp',mfa_at=now() WHERE id=${f.a.session.id}`
 return async()=>{const bytes=Buffer.alloc(8);bytes.writeBigUInt64BE(BigInt(Math.floor(Date.now()/30000)));const h=createHmac('sha1',secret).update(bytes).digest(),offset=h[19]!&15,code=((h.readUInt32BE(offset)&0x7fffffff)%1000000).toString().padStart(6,'0');const result=await post(f.b,'/api/lark/37fbcb7c-d585-5d9a-9f56-2504f92495af',{flow_id:f.flowId,method:'totp',value:code},undefined,f.headers);expect(result,JSON.stringify(result)).toMatchObject({ok:true,data:{next_action:'COMPLETE'}})}
}
async function managed(op='MFA_CODES_REGENERATE'){
 const f=await fixture(),prove=await strongSource(f);await prove()
 const request={flow_id:f.flowId,purpose:'mfa_manage',operation_input:{operation_id:op,path_parameters:{},parameters:{}}},grant=await post(f.b,route,request,undefined,f.headers);expect(grant,JSON.stringify(grant)).toMatchObject({ok:true})
 return{...f,request,body:{proof:{grant_id:grant.data.grant_id,grant_secret:grant.data.grant_secret}}}
}
it('LARK-AUTH-MANAGE-001: MFA management requires fresh local factor proof even when personal MFA is marked optional',async()=>{
 const f=await fixture(),request={flow_id:f.flowId,purpose:'mfa_manage',operation_input:{operation_id:'MFA_DISABLE',path_parameters:{},parameters:{}}}
 expect(await post(f.b,route,request,undefined,f.headers)).toMatchObject({ok:false,error:{code:'MFA_REQUIRED'}})
 const prove=await strongSource(f);expect(await post(f.b,route,request,undefined,f.headers)).toMatchObject({ok:false,error:{code:'MFA_REQUIRED'}});await prove();expect(await post(f.b,route,request,undefined,f.headers)).toMatchObject({ok:true})
},30000)
it('LARK-AUTH-MANAGE-002: disabling optional MFA atomically revokes factors, recovery codes and sessions and enqueues cleanup plus notification',async()=>{
 const f=await managed('MFA_DISABLE'),other=await managed(),db=service.db.admin,key=randomUUID()
 const[credential]=await db`SELECT public_id FROM feishu_admin.tenant_account_credential WHERE tenant_account_id=${f.a.account.id} AND kind='totp'`
 await db`INSERT INTO feishu_admin.mfa_recovery_code(tenant_id,tenant_account_id,batch_id,code_hash) VALUES (${f.a.tenant.id},${f.a.account.id},${randomUUID()},'old-test-digest')`
 const response=await fetch(service.base+disableRoute,{method:'POST',headers:{...f.headers,origin:service.base,'x-csrf-token':f.b.csrf,'content-type':'application/json','idempotency-key':key},body:JSON.stringify(f.body)});expect(await response.json()).toMatchObject({ok:true,data:{result:'completed',resource_id:f.a.account.public_id,next_action:'ENTER_OTP'}});expect(response.headers.get('set-cookie')).toContain('__Host-auth_'+f.a.session.public_id+'=;');expect(response.headers.get('set-cookie')).toContain('Max-Age=0')
 expect((await db`SELECT mfa_enabled,auth_version,recovery_batch_id FROM feishu_admin.tenant_account WHERE id=${f.a.account.id}`)[0]).toEqual({mfa_enabled:false,auth_version:'2',recovery_batch_id:null})
 expect((await db`SELECT status,revoked_at FROM feishu_admin.tenant_account_credential WHERE public_id=${credential!.public_id}`)[0]).toMatchObject({status:'revoked',revoked_at:expect.any(Date)})
 expect(await db`SELECT id FROM feishu_admin.mfa_recovery_code WHERE tenant_account_id=${f.a.account.id} AND revoked_at IS NULL`).toHaveLength(0)
 expect((await db`SELECT revoked_reason FROM feishu_admin.login_session WHERE id=${f.a.session.id}`)[0]?.revoked_reason).toBe('mfa_disabled')
 expect((await db`SELECT revoked_at FROM feishu_admin.login_session WHERE id=${other.a.session.id}`)[0]?.revoked_at).toBeNull()
 expect(await db`SELECT id FROM feishu_admin.platform_job WHERE tenant_id=${f.a.tenant.id} AND kind='auth.vault_cleanup' AND payload->>'credential_id'=${credential!.public_id}`).toHaveLength(1)
 expect(await db`SELECT id FROM feishu_admin.auth_delivery WHERE target_tenant_id=${f.a.tenant.id} AND kind='mfa_changed'`).toHaveLength(1)
 expect(await post(f.b,disableRoute,f.body,key,f.headers)).toMatchObject({ok:true});expect(await post(f.b,disableRoute,f.body,undefined,f.headers)).toMatchObject({ok:false,error:{code:'GRANT_CONSUMED'}})
},30000)
it('LARK-AUTH-MANAGE-003: a controlled recovery administrator cannot disable its factor and rejection consumes no grant',async()=>{
 const f=await managed('MFA_DISABLE'),db=service.db.admin
 await db`INSERT INTO feishu_admin.auth_recovery_admin(tenant_id,tenant_account_id,last_verified_at,registered_by_id) VALUES (${f.a.tenant.id},${f.a.account.id},now(),${f.a.member.id})`
 expect(await post(f.b,disableRoute,f.body,undefined,f.headers)).toMatchObject({ok:false,error:{code:'MFA_REQUIRED_BY_POLICY'}})
 const manifest=JSON.parse(await readFile('server/assets/lark/manifest.json','utf8')),overview=manifest.http.find((e:any)=>e.origin.operationId==='ACCOUNT_SECURITY_GET').path
 expect(await(await fetch(service.base+overview,{headers:f.headers})).json()).toMatchObject({ok:true,data:{mfa_required:true}})
 expect((await db`SELECT consumed_at FROM feishu_admin.auth_grant WHERE public_id=${f.body.proof.grant_id}`)[0]?.consumed_at).toBeNull();expect((await db`SELECT mfa_enabled FROM feishu_admin.tenant_account WHERE id=${f.a.account.id}`)[0]?.mfa_enabled).toBe(true)
},30000)
it('LARK-AUTH-MANAGE-004: rotating codes returns ten unique values once, stores only HMACs and keeps authenticated sessions usable for acknowledgement',async()=>{
 const f=await managed(),db=service.db.admin,key=randomUUID(),old=randomUUID();await db`INSERT INTO feishu_admin.mfa_recovery_code(tenant_id,tenant_account_id,batch_id,code_hash) VALUES (${f.a.tenant.id},${f.a.account.id},${old},'old-test-digest')`
 const r=await post(f.b,codesRoute,f.body,key,f.headers);expect(r,JSON.stringify(r)).toMatchObject({ok:true,data:{batch_id:expect.any(String),requires_acknowledgement:true}});expect(r.data.codes).toHaveLength(10);expect(new Set(r.data.codes).size).toBe(10)
 const rows=await db`SELECT code_hash FROM feishu_admin.mfa_recovery_code WHERE tenant_account_id=${f.a.account.id} AND batch_id=${r.data.batch_id}`
 expect(rows.map(v=>v.code_hash).sort()).toEqual(r.data.codes.map((code:string)=>createHmac('sha256',Buffer.from(process.env.LARK_AUTH_RECOVERY_KEY_B64!,'base64')).update(`auth.recovery.v1:${f.a.account.public_id}:${r.data.batch_id}:${code}`).digest('base64url')).sort())
 expect((await db`SELECT revoked_at FROM feishu_admin.mfa_recovery_code WHERE batch_id=${old}`)[0]?.revoked_at).toBeInstanceOf(Date)
 expect((await db`SELECT auth_version,recovery_batch_id,recovery_codes_acknowledged_at FROM feishu_admin.tenant_account WHERE id=${f.a.account.id}`)[0]).toEqual({auth_version:'1',recovery_batch_id:r.data.batch_id,recovery_codes_acknowledged_at:null})
 const replay=await post(f.b,codesRoute,f.body,key,f.headers);expect(replay).toMatchObject({ok:false,error:{code:'ONE_TIME_RESULT_UNAVAILABLE',details:{batch_id:r.data.batch_id,next_action:'ACK_RECOVERY_CODES'}}});expect(JSON.stringify(await db`SELECT * FROM feishu_admin.auth_idempotency`)).not.toContain(r.data.codes[0])
 expect(await post(f.b,ackRoute,{batch_id:r.data.batch_id,saved:true},undefined,f.headers)).toMatchObject({ok:true,data:{result:'completed',resource_id:r.data.batch_id}})
 const[ack]=await db`SELECT recovery_codes_acknowledged_at FROM feishu_admin.tenant_account WHERE id=${f.a.account.id}`;expect(ack!.recovery_codes_acknowledged_at).toBeInstanceOf(Date)
 expect(await post(f.b,ackRoute,{batch_id:r.data.batch_id,saved:true},undefined,f.headers)).toMatchObject({ok:true});expect((await db`SELECT recovery_codes_acknowledged_at FROM feishu_admin.tenant_account WHERE id=${f.a.account.id}`)[0]).toEqual(ack)
 expect(await db`SELECT id FROM feishu_admin.auth_event WHERE event_type='mfa.recovery.acknowledged'`).toHaveLength(1)
},30000)
it('LARK-AUTH-MANAGE-005: concurrent rotation consumes one grant and produces one batch, notification and audit',async()=>{
 const f=await managed(),key=randomUUID(),rs=await Promise.all(Array.from({length:4},()=>post(f.b,codesRoute,f.body,key,f.headers)));expect(rs.filter(r=>r.ok)).toHaveLength(1);for(const r of rs.filter(r=>!r.ok))expect(r.error.code).toBe('ONE_TIME_RESULT_UNAVAILABLE')
 expect(await service.db.admin`SELECT id FROM feishu_admin.mfa_recovery_code WHERE tenant_account_id=${f.a.account.id}`).toHaveLength(10);expect(await service.db.admin`SELECT id FROM feishu_admin.auth_event WHERE event_type='mfa.recovery.rotated'`).toHaveLength(1);expect(await service.db.admin`SELECT id FROM feishu_admin.auth_delivery WHERE target_tenant_id=${f.a.tenant.id} AND kind='mfa_changed'`).toHaveLength(1)
},30000)
it('LARK-AUTH-MANAGE-006: grant action, secret, browser and source session are bound and cannot be substituted',async()=>{
 const f=await managed(),other=await fixture()
 expect(await post(f.b,disableRoute,f.body,undefined,f.headers)).toMatchObject({ok:false,error:{code:'PURPOSE_MISMATCH'}})
 expect((await post(f.b,codesRoute,{proof:{...f.body.proof,grant_secret:randomBytes(32).toString('base64url')}},undefined,f.headers)).ok).toBe(false)
 expect((await post(other.b,codesRoute,f.body,undefined,other.headers)).ok).toBe(false);expect((await post(f.b,codesRoute,f.body)).ok).toBe(false)
 await service.db.admin`UPDATE feishu_admin.login_session SET revoked_at=now(),revoked_reason='test' WHERE id=${f.a.session.id}`;expect((await post(f.b,codesRoute,f.body,undefined,f.headers)).ok).toBe(false)
 expect(await service.db.admin`SELECT id FROM feishu_admin.mfa_recovery_code`).toHaveLength(0)
},30000)
it('LARK-AUTH-MANAGE-007: expired and stale-epoch grants cannot rotate or disable MFA',async()=>{
 for(const mode of ['expiry','epoch']){const f=await managed();if(mode==='expiry')await service.db.admin`UPDATE feishu_admin.auth_grant SET expires_at=now()-interval '1 second' WHERE public_id=${f.body.proof.grant_id}`;else await service.db.admin`UPDATE feishu_admin.tenant_account SET auth_version=2 WHERE id=${f.a.account.id}`;expect(await post(f.b,codesRoute,f.body,undefined,f.headers)).toMatchObject({ok:false,error:{code:mode==='expiry'?'GRANT_EXPIRED':'PROOF_STALE'}})}
 expect(await service.db.admin`SELECT id FROM feishu_admin.mfa_recovery_code`).toHaveLength(0)
},30000)
it('LARK-AUTH-MANAGE-008: audit failure rolls back factor revocation, batch rotation, grant consumption, jobs and cookies',async()=>{
 const db=service.db.admin
 for(const operation of ['MFA_DISABLE','MFA_CODES_REGENERATE']){
  const f=await managed(operation),key=randomUUID();await db.unsafe(`CREATE FUNCTION feishu_admin.test_mfa_management_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.event_type IN ('mfa.disabled','mfa.recovery.rotated') THEN RAISE EXCEPTION 'controlled MFA audit failure'; END IF; RETURN NEW; END $$`);await db.unsafe(`CREATE TRIGGER test_mfa_management_failure BEFORE INSERT ON feishu_admin.auth_event FOR EACH ROW EXECUTE FUNCTION feishu_admin.test_mfa_management_failure()`)
  try{const response=await fetch(service.base+(operation==='MFA_DISABLE'?disableRoute:codesRoute),{method:'POST',headers:{...f.headers,origin:service.base,'x-csrf-token':f.b.csrf,'content-type':'application/json','idempotency-key':key},body:JSON.stringify(f.body)});expect((await response.json()).ok).toBe(false);expect(response.headers.get('set-cookie')).toBeNull();expect((await db`SELECT mfa_enabled,auth_version FROM feishu_admin.tenant_account WHERE id=${f.a.account.id}`)[0]).toEqual({mfa_enabled:true,auth_version:'1'});expect((await db`SELECT consumed_at FROM feishu_admin.auth_grant WHERE public_id=${f.body.proof.grant_id}`)[0]?.consumed_at).toBeNull();expect(await db`SELECT id FROM feishu_admin.mfa_recovery_code WHERE tenant_account_id=${f.a.account.id}`).toHaveLength(0);expect(await db`SELECT id FROM feishu_admin.platform_job WHERE tenant_id=${f.a.tenant.id}`).toHaveLength(0);expect(await db`SELECT id FROM feishu_admin.auth_idempotency WHERE idempotency_key=${key}`).toHaveLength(0)}finally{await db.unsafe('DROP TRIGGER test_mfa_management_failure ON feishu_admin.auth_event');await db.unsafe('DROP FUNCTION feishu_admin.test_mfa_management_failure()')}
  expect((await post(f.b,operation==='MFA_DISABLE'?disableRoute:codesRoute,f.body,key,f.headers)).ok).toBe(true)
 }
},30000)
it('LARK-AUTH-MANAGE-009: acknowledgement rejects false confirmation, foreign or stale batches and revoked credentials',async()=>{
 const f=await managed(),other=await managed(),r=await post(f.b,codesRoute,f.body,undefined,f.headers),batch=r.data.batch_id
 expect(await post(f.b,ackRoute,{batch_id:batch,saved:false},undefined,f.headers)).toMatchObject({ok:false,error:{code:'INVALID_ARGUMENT'}})
 expect(await post(other.b,ackRoute,{batch_id:batch,saved:true},undefined,other.headers)).toMatchObject({ok:false,error:{code:'RECOVERY_BATCH_STALE'}})
 expect(await post(f.b,ackRoute,{batch_id:randomUUID(),saved:true},undefined,f.headers)).toMatchObject({ok:false,error:{code:'RECOVERY_BATCH_STALE'}})
 await service.db.admin`UPDATE feishu_admin.login_session SET revoked_at=now(),revoked_reason='test' WHERE id=${f.a.session.id}`;expect((await post(f.b,ackRoute,{batch_id:batch,saved:true},undefined,f.headers)).ok).toBe(false)
 expect((await service.db.admin`SELECT recovery_codes_acknowledged_at FROM feishu_admin.tenant_account WHERE id=${f.a.account.id}`)[0]?.recovery_codes_acknowledged_at).toBeNull()
},30000)

async function policy(a:Awaited<ReturnType<typeof service.account>>,overrides:Record<string,unknown>){
 const db=service.db.admin,[scope]=await db`INSERT INTO feishu_admin.scope_set(tenant_id,name,base_mode) VALUES (${a.tenant.id},'Selection policy','all') RETURNING id`
 const[p]=await db`INSERT INTO feishu_admin.security_policy(tenant_id,code,name,kind,status) VALUES (${a.tenant.id},${randomUUID()},'Selection','login','draft') RETURNING id`
 const rules={allowed_methods:['password','phone_otp','email_otp','sso','qr'],member_mfa:'optional',web_absolute_seconds:43200,web_idle_seconds:1800,remember_absolute_seconds:2592000,remember_idle_seconds:604800,admin_absolute_seconds:28800,admin_idle_seconds:1800,max_browser_sessions:5,sso_only:false,identity_provider_id:null,...overrides}
 const[v]=await db`INSERT INTO feishu_admin.security_policy_version(tenant_id,policy_id,version,rules) VALUES (${a.tenant.id},${p!.id},1,${db.json(rules)}) RETURNING id`
 await db`INSERT INTO feishu_admin.policy_binding(tenant_id,policy_version_id,subject_scope_id,auth_subject_kind,effective_from) VALUES (${a.tenant.id},${v!.id},${scope!.id},'tenant',now()-interval '1 second')`
 await db`UPDATE feishu_admin.security_policy_version SET published_at=now(),published_by_id=${a.member.id},rules_hash='fixture' WHERE id=${v!.id}`;await db`UPDATE feishu_admin.security_policy SET status='enabled',active_version_id=${v!.id} WHERE id=${p!.id}`
}
it('LARK-AUTH-MANAGE-010: a policy published after grant issuance is rechecked and prevents disabling mandatory MFA',async()=>{
 const f=await managed('MFA_DISABLE');await policy(f.a,{member_mfa:'password_totp'})
 expect(await post(f.b,disableRoute,f.body,undefined,f.headers)).toMatchObject({ok:false,error:{code:'MFA_REQUIRED_BY_POLICY'}})
 expect((await service.db.admin`SELECT consumed_at FROM feishu_admin.auth_grant WHERE public_id=${f.body.proof.grant_id}`)[0]?.consumed_at).toBeNull()
 expect((await service.db.admin`SELECT status FROM feishu_admin.tenant_account_credential WHERE tenant_account_id=${f.a.account.id} AND kind='totp'`)[0]?.status).toBe('enabled')
},30000)
it('LARK-AUTH-MANAGE-011: lost rotated codes require new MFA, invalidate the previous batch and still gate new login completion on acknowledgement',async()=>{
 const f=await managed(),first=await post(f.b,codesRoute,f.body,undefined,f.headers);expect(first.ok).toBe(true)
 const fresh=await post(f.b,'/api/lark/77cd1801-6a37-5b5f-b061-3694d022632f',{intent:'step_up',return_path:'/'},undefined,f.headers);expect(fresh,JSON.stringify(fresh)).toMatchObject({ok:true})
 expect(await post(f.b,'/api/lark/f8a2a825-97e4-56e3-a5d7-418f7cfaf5d5',{flow_id:fresh.data.flow_id,identifier:{kind:'email',value:f.email},password},undefined,f.headers)).toMatchObject({ok:true})
 const request={flow_id:fresh.data.flow_id,purpose:'mfa_manage',operation_input:{operation_id:'MFA_CODES_REGENERATE',path_parameters:{},parameters:{}}}
 expect(await post(f.b,route,request,undefined,f.headers)).toMatchObject({ok:false,error:{code:'MFA_REQUIRED'}})
 const secret=[...vault.values()].find(v=>v.tenant===f.a.tenant.id)!.secret,bytes=Buffer.alloc(8);bytes.writeBigUInt64BE(BigInt(Math.floor(Date.now()/30000)+1));const h=createHmac('sha1',secret).update(bytes).digest(),offset=h[19]!&15,code=((h.readUInt32BE(offset)&0x7fffffff)%1000000).toString().padStart(6,'0')
 expect(await post(f.b,'/api/lark/37fbcb7c-d585-5d9a-9f56-2504f92495af',{flow_id:fresh.data.flow_id,method:'totp',value:code},undefined,f.headers)).toMatchObject({ok:true,data:{next_action:'ACK_RECOVERY_CODES'}})
 const m=JSON.parse(await readFile('server/assets/lark/manifest.json','utf8')),complete=m.http.find((e:any)=>e.origin.operationId==='AUTH_COMPLETE').path
 expect((await post(f.b,complete,{flow_id:fresh.data.flow_id},undefined,f.headers)).ok).toBe(false)
 const g=await post(f.b,route,request,undefined,f.headers);expect(g,JSON.stringify(g)).toMatchObject({ok:true});const second=await post(f.b,codesRoute,{proof:{grant_id:g.data.grant_id,grant_secret:g.data.grant_secret}},undefined,f.headers);expect(second,JSON.stringify(second)).toMatchObject({ok:true});expect(second.data.batch_id).not.toBe(first.data.batch_id)
 expect(await post(f.b,ackRoute,{batch_id:first.data.batch_id,saved:true},undefined,f.headers)).toMatchObject({ok:false,error:{code:'RECOVERY_BATCH_STALE'}});expect(await post(f.b,ackRoute,{batch_id:second.data.batch_id,saved:true},undefined,f.headers)).toMatchObject({ok:true})
 expect(await service.db.admin`SELECT id FROM feishu_admin.mfa_recovery_code WHERE batch_id=${first.data.batch_id} AND revoked_at IS NULL`).toHaveLength(0)
},30000)

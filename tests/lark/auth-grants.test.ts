import { createCipheriv, createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest'
import { hashPassword, verifyPassword } from 'mokelay-server-core/utils/password'
import { authService } from '../helpers/lark-auth'
import { auditedFetch as fetch, recordLarkEvidence } from '../helpers/lark-evidence'
let changeRoute:string,resetRoute:string,screenMode='safe',screenHook:(()=>Promise<void>)|undefined
const screenCalls:any[]=[],vault=new Map<string,{tenant:string,secret:Buffer}>()
const provider=createServer(async(req,res)=>{let raw='';for await(const chunk of req)raw+=chunk;const body=JSON.parse(raw);if(req.url==='/resolve'){const entry=vault.get(body.reference);if(!entry||entry.tenant!==body.tenant_id){res.writeHead(403);res.end('{}');return}res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({reference:body.reference,tenant_id:entry.tenant,secret_base64:entry.secret.toString('base64')}));return}screenCalls.push(body);if(screenHook)await screenHook();if(screenMode==='unavailable'){res.writeHead(503);res.end('{}');return}res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({algorithm:'sha256',prefix:body.prefix,complete:screenMode!=='incomplete',catalog_version:'controlled-grant-catalog',suffixes:[]}))})
let service:Awaited<ReturnType<typeof authService>>,route:string,verifier:string
const lookup=randomBytes(32),identifierKey=randomBytes(32),saved:Record<string,string|undefined>={},password='Grant test password with enough entropy!'
beforeAll(async()=>{await new Promise<void>(done=>provider.listen(0,'127.0.0.1',done));for(const[k,v]of Object.entries({LARK_AUTH_VAULT_RESOLVE_URL:`http://127.0.0.1:${(provider.address() as {port:number}).port}/resolve`,LARK_AUTH_VAULT_API_TOKEN:'grant-test-vault',LARK_AUTH_PASSWORD_SCREEN_URL:`http://127.0.0.1:${(provider.address() as {port:number}).port}/screen`,LARK_AUTH_DELIVERY_KEY_B64:randomBytes(32).toString('base64'),LARK_AUTH_LOOKUP_KEY_B64:lookup.toString('base64'),LARK_AUTH_IDENTIFIER_KEY_B64:identifierKey.toString('base64')})){saved[k]=process.env[k];process.env[k]=v}service=await authService();const m=JSON.parse(await readFile('server/assets/lark/manifest.json','utf8'));route=m.http.find((e:any)=>e.origin.operationId==='AUTH_GRANT_CREATE').path;resetRoute=m.http.find((e:any)=>e.origin.operationId==='PASSWORD_RESET').path;changeRoute=m.http.find((e:any)=>e.origin.operationId==='ACCOUNT_PASSWORD_CHANGE').path;await service.application.snapshot();verifier=await hashPassword(password,{algorithm:'argon2id',memoryKiB:19456,iterations:2})},120_000)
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
 return{b,a,flowId,headers,request}
}
it('LARK-AUTH-GRANT-001: real password reauthentication binds one secret to canonical operation parameters and session',async()=>{
 const f=await fixture(),key=randomUUID(),r=await post(f.b,route,f.request,key,f.headers);expect(r,JSON.stringify(r)).toMatchObject({ok:true,data:{purpose:'password_change',grant_secret:expect.stringMatching(/^[A-Za-z0-9_-]{43}$/)}})
 const[g]=await service.db.admin`SELECT token_hash,payload_hash,source_context_id,auth_version,expires_at FROM feishu_admin.auth_grant WHERE public_id=${r.data.grant_id}`;expect(g!.token_hash).toBe(createHash('sha256').update(r.data.grant_secret).digest('hex'));expect(g!.source_context_id).toBe(f.a.session.public_id);expect(g!.auth_version).toBe('1');expect(g!.expires_at.getTime()).toBeLessThanOrEqual(Date.now()+300000);expect(g!.payload_hash).not.toContain(password)
 const reordered={operation_input:{parameters:{expected_credential_version:1,new_password:f.request.operation_input.parameters.new_password,current_password:password},path_parameters:{},operation_id:'ACCOUNT_PASSWORD_CHANGE'},purpose:'password_change',flow_id:f.flowId}
 expect(await post(f.b,route,reordered,key,f.headers)).toMatchObject({ok:false,error:{code:'ONE_TIME_RESULT_UNAVAILABLE'}})
 expect(await post(f.b,route,{...f.request,operation_input:{...f.request.operation_input,parameters:{...f.request.operation_input.parameters,new_password:'Changed request password!'}}},key,f.headers)).toMatchObject({ok:false,error:{code:'IDEMPOTENCY_CONFLICT'}})
 expect(await service.db.admin`SELECT id FROM feishu_admin.auth_grant`).toHaveLength(1)
},30000)
it('LARK-AUTH-GRANT-002: purpose, operation shape and source context cannot be replaced',async()=>{
 const f=await fixture()
 expect(await post(f.b,route,{...f.request,purpose:'binding_change'},undefined,f.headers)).toMatchObject({ok:false,error:{code:'PURPOSE_MISMATCH'}})
 expect(await post(f.b,route,{...f.request,operation_input:{...f.request.operation_input,parameters:{...f.request.operation_input.parameters,unknown:true}}},undefined,f.headers)).toMatchObject({ok:false,error:{code:'INVALID_ARGUMENT'}})
 expect((await post(f.b,route,f.request)).ok).toBe(false)
 const other=await service.browser();expect((await post(other,route,f.request)).ok).toBe(false);expect(await service.db.admin`SELECT id FROM feishu_admin.auth_grant`).toHaveLength(0)
},30000)
it('LARK-AUTH-GRANT-003: stale proof, changed epoch and revoked source session cannot issue or replay grants',async()=>{
 for(const mode of ['stale','epoch','revoked']){
  const f=await fixture(),key=randomUUID();expect((await post(f.b,route,f.request,key,f.headers)).ok).toBe(true)
  if(mode==='stale')await service.db.admin`UPDATE feishu_admin.auth_flow SET first_factor_at=now()-interval '6 minutes' WHERE public_id=${f.flowId}`
  if(mode==='epoch')await service.db.admin`UPDATE feishu_admin.tenant_account SET auth_version=2 WHERE id=${f.a.account.id}`
  if(mode==='revoked')await service.db.admin`UPDATE feishu_admin.login_session SET revoked_at=now(),revoked_reason='test_revoked' WHERE id=${f.a.session.id}`
  expect((await post(f.b,route,f.request,key,f.headers)).ok).toBe(false);expect((await post(f.b,route,f.request,undefined,f.headers)).ok).toBe(false)
 }
 expect(await service.db.admin`SELECT id FROM feishu_admin.auth_grant`).toHaveLength(3)
},30000)
it('LARK-AUTH-GRANT-004: concurrent same-key issue returns exactly one secret and audit failure rolls back grant and receipt',async()=>{
 const f=await fixture(),key=randomUUID(),results=await Promise.all(Array.from({length:3},()=>post(f.b,route,f.request,key,f.headers)));expect(results.filter(r=>r.ok)).toHaveLength(1);for(const r of results.filter(r=>!r.ok))expect(r.error.code).toBe('ONE_TIME_RESULT_UNAVAILABLE')
 const db=service.db.admin;await db.unsafe(`CREATE FUNCTION feishu_admin.test_grant_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.event_type='grant.issued' THEN RAISE EXCEPTION 'controlled grant audit failure'; END IF; RETURN NEW; END $$`);await db.unsafe(`CREATE TRIGGER test_grant_failure BEFORE INSERT ON feishu_admin.auth_event FOR EACH ROW EXECUTE FUNCTION feishu_admin.test_grant_failure()`)
 const next=randomUUID();try{expect((await post(f.b,route,f.request,next,f.headers)).ok).toBe(false);expect(await db`SELECT id FROM feishu_admin.auth_grant`).toHaveLength(1);expect(await db`SELECT id FROM feishu_admin.auth_idempotency WHERE idempotency_key=${next}`).toHaveLength(0)}finally{await db.unsafe('DROP TRIGGER test_grant_failure ON feishu_admin.auth_event');await db.unsafe('DROP FUNCTION feishu_admin.test_grant_failure()')}
 expect((await post(f.b,route,f.request,next,f.headers)).ok).toBe(true)
},30000)
it('LARK-AUTH-GRANT-005: reset proof is scoped to its selected account and exact flow, never a logged-in operation',async()=>{
 const f=await fixture(true)
 const result=await post(f.b,route,f.request);expect(result,JSON.stringify(result)).toMatchObject({ok:true,data:{purpose:'password_reset'}})
 expect(await post(f.b,route,{...f.request,operation_input:{...f.request.operation_input,parameters:{...f.request.operation_input.parameters,account_id:randomUUID()}}})).toMatchObject({ok:false,error:{code:'PURPOSE_MISMATCH'}})
 expect(await post(f.b,route,{...f.request,operation_input:{...f.request.operation_input,parameters:{...f.request.operation_input.parameters,flow_id:randomUUID()}}})).toMatchObject({ok:false,error:{code:'PURPOSE_MISMATCH'}})
 const changed={flow_id:f.flowId,purpose:'password_change',operation_input:{operation_id:'ACCOUNT_PASSWORD_CHANGE',path_parameters:{},parameters:{current_password:password,new_password:'New password with sufficient entropy!',expected_credential_version:1}}};expect(await post(f.b,route,changed)).toMatchObject({ok:false,error:{code:'PURPOSE_MISMATCH'}})
},30000)

async function resetFixture(){const f=await fixture(true),g=await post(f.b,route,f.request);expect(g,JSON.stringify(g)).toMatchObject({ok:true});return{...f,reset:{...f.request.operation_input.parameters,proof:{grant_id:g.data.grant_id,grant_secret:g.data.grant_secret}}}}
it('LARK-AUTH-RESET-001: consumes bound grant, changes only the selected password and atomically revokes sessions with notification and audit',async()=>{
 const f=await resetFixture(),other=await fixture(),db=service.db.admin,key=randomUUID(),reply=await post(f.b,resetRoute,f.reset,key);expect(reply,JSON.stringify(reply)).toMatchObject({ok:true,data:{result:'completed',resource_id:f.a.account.public_id,next_action:'ENTER_OTP'}})
 const credentials=await db`SELECT status,version,verifier FROM feishu_admin.tenant_account_credential WHERE tenant_account_id=${f.a.account.id} ORDER BY id`;expect(credentials.map(c=>[c.status,c.version])).toEqual([['revoked','1'],['enabled','2']]);expect(await verifyPassword(credentials[1]!.verifier,f.reset.new_password)).toBe(true);expect(await verifyPassword(credentials[1]!.verifier,password)).toBe(false)
 expect((await db`SELECT auth_version,mfa_enabled,status FROM feishu_admin.tenant_account WHERE id=${f.a.account.id}`)[0]).toEqual({auth_version:'2',mfa_enabled:false,status:'active'})
 expect((await db`SELECT revoked_reason FROM feishu_admin.login_session WHERE id=${f.a.session.id}`)[0]?.revoked_reason).toBe('password_reset');expect((await db`SELECT revoked_at FROM feishu_admin.login_session WHERE id=${other.a.session.id}`)[0]?.revoked_at).toBeNull()
 expect(await db`SELECT id FROM feishu_admin.auth_delivery WHERE target_tenant_id=${f.a.tenant.id} AND kind='password_changed'`).toHaveLength(1);expect(await db`SELECT id FROM feishu_admin.auth_event WHERE event_type='password.reset'`).toHaveLength(1)
 const calls=screenCalls.length;screenMode='unavailable';expect(await post(f.b,resetRoute,f.reset,key)).toEqual(reply);expect(screenCalls).toHaveLength(calls)
 expect(await post(f.b,resetRoute,f.reset)).toMatchObject({ok:false,error:{code:'GRANT_CONSUMED'}})
 recordLarkEvidence('database',{credentials:credentials.map(c=>({status:c.status,version:c.version})),notificationJobs:await db`SELECT kind,state FROM feishu_admin.platform_job WHERE tenant_id=${f.a.tenant.id}`})
},30000)
it('LARK-AUTH-RESET-002: concurrent duplicate reset has one credential transition and one command receipt',async()=>{
 const f=await resetFixture(),key=randomUUID(),results=await Promise.all(Array.from({length:3},()=>post(f.b,resetRoute,f.reset,key)));for(const r of results)expect(r,JSON.stringify(r)).toMatchObject({ok:true,data:{result:'completed'}})
 expect(await service.db.admin`SELECT id FROM feishu_admin.tenant_account_credential WHERE tenant_account_id=${f.a.account.id}`).toHaveLength(2);expect(await service.db.admin`SELECT id FROM feishu_admin.auth_event WHERE event_type='password.reset'`).toHaveLength(1);expect(await service.db.admin`SELECT id FROM feishu_admin.auth_idempotency WHERE idempotency_key=${key}`).toHaveLength(1)
},30000)
it('LARK-AUTH-RESET-003: foreign browser, wrong secret, changed parameters and expired grants cannot consume authorization',async()=>{
 const f=await resetFixture(),other=await service.browser()
 for(const [b,body]of [[other,f.reset],[f.b,{...f.reset,proof:{...f.reset.proof,grant_secret:'x'.repeat(43)}}],[f.b,{...f.reset,new_password:'Changed password not previously authorized!'}],[f.b,{...f.reset,account_id:randomUUID()}]] as const)expect((await post(b,resetRoute,body)).ok).toBe(false)
 await service.db.admin`UPDATE feishu_admin.auth_grant SET expires_at=now()-interval '1 second' WHERE public_id=${f.reset.proof.grant_id}`
 expect(await post(f.b,resetRoute,f.reset)).toMatchObject({ok:false,error:{code:'GRANT_EXPIRED'}})
 expect((await service.db.admin`SELECT consumed_at FROM feishu_admin.auth_grant WHERE public_id=${f.reset.proof.grant_id}`)[0]?.consumed_at).toBeNull();expect(screenCalls).toHaveLength(0)
},30000)
it('LARK-AUTH-RESET-004: provider failure and policy or security-version changes during hashing preserve the old password',async()=>{
 for(const mode of ['unavailable','incomplete','mfa','epoch']){
  const f=await resetFixture()
  if(mode==='unavailable'||mode==='incomplete')screenMode=mode
  else{screenMode='safe';screenHook=async()=>{screenHook=undefined;if(mode==='mfa')await service.db.admin`UPDATE feishu_admin.tenant_account SET mfa_enabled=true WHERE id=${f.a.account.id}`;else await service.db.admin`UPDATE feishu_admin.tenant_account SET auth_version=2 WHERE id=${f.a.account.id}`}}
  const r=await post(f.b,resetRoute,f.reset);expect(r.ok).toBe(false)
  expect((await service.db.admin`SELECT consumed_at FROM feishu_admin.auth_grant WHERE public_id=${f.reset.proof.grant_id}`)[0]?.consumed_at).toBeNull();expect(await service.db.admin`SELECT id FROM feishu_admin.tenant_account_credential WHERE tenant_account_id=${f.a.account.id} AND status='revoked'`).toHaveLength(0)
 }
},30000)
it('LARK-AUTH-RESET-005: audit failure rolls back password, epoch, grant, family revocation, delivery and command receipt',async()=>{
 const f=await resetFixture(),db=service.db.admin,key=randomUUID()
 await db.unsafe(`CREATE FUNCTION feishu_admin.test_reset_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.event_type='password.reset' THEN RAISE EXCEPTION 'controlled password reset failure'; END IF; RETURN NEW; END $$`);await db.unsafe(`CREATE TRIGGER test_reset_failure BEFORE INSERT ON feishu_admin.auth_event FOR EACH ROW EXECUTE FUNCTION feishu_admin.test_reset_failure()`)
 try{
  expect((await post(f.b,resetRoute,f.reset,key)).ok).toBe(false);expect(await db`SELECT id FROM feishu_admin.tenant_account_credential WHERE tenant_account_id=${f.a.account.id}`).toHaveLength(1)
  expect((await db`SELECT auth_version FROM feishu_admin.tenant_account WHERE id=${f.a.account.id}`)[0]?.auth_version).toBe('1');expect((await db`SELECT consumed_at FROM feishu_admin.auth_grant WHERE public_id=${f.reset.proof.grant_id}`)[0]?.consumed_at).toBeNull();expect((await db`SELECT revoked_at FROM feishu_admin.login_session WHERE id=${f.a.session.id}`)[0]?.revoked_at).toBeNull();expect(await db`SELECT id FROM feishu_admin.auth_delivery`).toHaveLength(0);expect(await db`SELECT id FROM feishu_admin.auth_idempotency WHERE idempotency_key=${key}`).toHaveLength(0)
 }finally{await db.unsafe('DROP TRIGGER test_reset_failure ON feishu_admin.auth_event');await db.unsafe('DROP FUNCTION feishu_admin.test_reset_failure()')}
 expect((await post(f.b,resetRoute,f.reset,key)).ok).toBe(true)
},30000)

it('LARK-AUTH-GRANT-006: omitted optional defaults and explicit false authorize the same binding payload, while true conflicts and null is rejected',async()=>{
 const f=await fixture(false,'change_binding'),key=randomUUID(),input={operation_id:'BINDING_CHANGE',path_parameters:{},parameters:{flow_id:f.flowId,new_identifier:{kind:'email',value:'new@example.test'},new_challenge_id:randomUUID()}},body={flow_id:f.flowId,purpose:'binding_change',operation_input:input}
 expect(await post(f.b,route,body,key,f.headers)).toMatchObject({ok:true})
 expect(await post(f.b,route,{...body,operation_input:{...input,parameters:{...input.parameters,sync_member_contact:false}}},key,f.headers)).toMatchObject({ok:false,error:{code:'ONE_TIME_RESULT_UNAVAILABLE'}})
 expect(await post(f.b,route,{...body,operation_input:{...input,parameters:{...input.parameters,sync_member_contact:true}}},key,f.headers)).toMatchObject({ok:false,error:{code:'IDEMPOTENCY_CONFLICT'}})
 expect(await post(f.b,route,{...body,operation_input:{...input,parameters:{...input.parameters,sync_member_contact:null}}},key,f.headers)).toMatchObject({ok:false,error:{code:'INVALID_ARGUMENT'}})
},30000)

async function changeFixture(current=password,version=1){const f=await fixture();f.request.operation_input.parameters.current_password=current;f.request.operation_input.parameters.expected_credential_version=version;const g=await post(f.b,route,f.request,undefined,f.headers);expect(g,JSON.stringify(g)).toMatchObject({ok:true});return{...f,change:{...f.request.operation_input.parameters,proof:{grant_id:g.data.grant_id,grant_secret:g.data.grant_secret}}}}
it('LARK-AUTH-CHANGE-001: source-bound change validates the old password, revokes families and clears only its cookie after commit',async()=>{
 const f=await changeFixture(),other=await fixture(),key=randomUUID(),db=service.db.admin
 const r=await fetch(service.base+changeRoute,{method:'POST',headers:{'content-type':'application/json',origin:service.base,'x-csrf-token':f.b.csrf,'idempotency-key':key,...f.headers},body:JSON.stringify(f.change)}),body=await r.json();expect(body,JSON.stringify(body)).toMatchObject({ok:true,data:{result:'completed',resource_id:f.a.account.public_id,next_action:'ENTER_OTP'}})
 expect(r.headers.getSetCookie()).toHaveLength(1);expect(r.headers.get('set-cookie')).toContain('__Host-auth_'+f.a.session.public_id+'=');expect(r.headers.get('set-cookie')).toContain('Max-Age=0')
 const[c]=await db`SELECT verifier,version FROM feishu_admin.tenant_account_credential WHERE tenant_account_id=${f.a.account.id} AND status='enabled'`;expect(c!.version).toBe('2');expect(await verifyPassword(c!.verifier,f.change.new_password)).toBe(true)
 expect((await db`SELECT revoked_reason FROM feishu_admin.login_session WHERE id=${f.a.session.id}`)[0]?.revoked_reason).toBe('password_change');expect((await db`SELECT revoked_at FROM feishu_admin.login_session WHERE id=${other.a.session.id}`)[0]?.revoked_at).toBeNull()
 const calls=screenCalls.length;screenMode='unavailable';expect(await post(f.b,changeRoute,f.change,key,f.headers)).toEqual(body);expect(screenCalls).toHaveLength(calls)
 expect(await db`SELECT id FROM feishu_admin.auth_event WHERE event_type='password.change'`).toHaveLength(1)
},30000)
it('LARK-AUTH-CHANGE-002: missing, duplicate, foreign and differently selected cookies cannot use a grant; credential CAS remains mandatory',async()=>{
 const f=await changeFixture(),b=await service.browser()
 for(const headers of [{}, {...f.headers,cookie:b.cookie+`; __Host-auth_${f.a.session.public_id}=${f.a.secret}`},{...f.headers,cookie:f.a.cookie+`; __Host-auth_${f.a.session.public_id}=${f.a.secret}`},{...f.headers,'x-account-context':randomUUID()}])expect((await post(f.b,changeRoute,f.change,undefined,headers)).ok).toBe(false)
 const stale=await changeFixture(password,2);expect(await post(stale.b,changeRoute,stale.change,undefined,stale.headers)).toMatchObject({ok:false,error:{code:'VERSION_CONFLICT'}});expect(screenCalls).toHaveLength(0)
},30000)
it('LARK-AUTH-CHANGE-003: wrong old-password attempts commit once per grant and share the account/source cooldown',async()=>{
 const f=await changeFixture('Incorrect old password!'),db=service.db.admin
 for(let n=0;n<3;n++)expect(await post(f.b,changeRoute,f.change,undefined,f.headers)).toMatchObject({ok:false,error:{code:'INVALID_CREDENTIALS'}})
 expect(await db`SELECT id FROM feishu_admin.auth_event WHERE event_type='password.verification.failed'`).toHaveLength(1)
 for(let n=0;n<4;n++){
  const g=await post(f.b,route,f.request,undefined,f.headers);expect(g,JSON.stringify(g)).toMatchObject({ok:true})
  const body={...f.change,proof:{grant_id:g.data.grant_id,grant_secret:g.data.grant_secret}};expect(await post(f.b,changeRoute,body,undefined,f.headers)).toMatchObject({ok:false,error:{code:'INVALID_CREDENTIALS'}})
 }
 expect(await post(f.b,changeRoute,f.change,undefined,f.headers)).toMatchObject({ok:false,error:{code:'SOURCE_COOLDOWN'}});expect(await db`SELECT id FROM feishu_admin.auth_event WHERE event_type='password.verification.failed'`).toHaveLength(5)
 expect(await db`SELECT id FROM feishu_admin.auth_grant WHERE consumed_at IS NOT NULL`).toHaveLength(0);expect(await db`SELECT id FROM feishu_admin.tenant_account_credential WHERE status='revoked'`).toHaveLength(0);expect(screenCalls).toHaveLength(0)
},30000)
it('LARK-AUTH-CHANGE-004: failed audit rolls back credentials, sessions and notifications and does not clear the cookie',async()=>{
 const f=await changeFixture(),db=service.db.admin,key=randomUUID()
 await db.unsafe(`CREATE FUNCTION feishu_admin.test_change_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.event_type='password.change' THEN RAISE EXCEPTION 'controlled password change failure'; END IF; RETURN NEW; END $$`);await db.unsafe(`CREATE TRIGGER test_change_failure BEFORE INSERT ON feishu_admin.auth_event FOR EACH ROW EXECUTE FUNCTION feishu_admin.test_change_failure()`)
 try{
  const r=await fetch(service.base+changeRoute,{method:'POST',headers:{'content-type':'application/json',origin:service.base,'x-csrf-token':f.b.csrf,'idempotency-key':key,...f.headers},body:JSON.stringify(f.change)});expect((await r.json()).ok).toBe(false);expect(r.headers.get('set-cookie')).toBeNull()
  expect(await db`SELECT id FROM feishu_admin.tenant_account_credential WHERE tenant_account_id=${f.a.account.id}`).toHaveLength(1);expect((await db`SELECT auth_version FROM feishu_admin.tenant_account WHERE id=${f.a.account.id}`)[0]?.auth_version).toBe('1');expect((await db`SELECT revoked_at FROM feishu_admin.login_session WHERE id=${f.a.session.id}`)[0]?.revoked_at).toBeNull();expect(await db`SELECT id FROM feishu_admin.auth_delivery`).toHaveLength(0)
 }finally{await db.unsafe('DROP TRIGGER test_change_failure ON feishu_admin.auth_event');await db.unsafe('DROP FUNCTION feishu_admin.test_change_failure()')}
 expect((await post(f.b,changeRoute,f.change,key,f.headers)).ok).toBe(true)
},30000)
it('LARK-AUTH-CHANGE-005: concurrent duplicate command changes once and a revoked source cannot commit after provider I/O',async()=>{
 const f=await changeFixture(),key=randomUUID(),results=await Promise.all(Array.from({length:3},()=>post(f.b,changeRoute,f.change,key,f.headers)));for(const r of results)expect(r,JSON.stringify(r)).toMatchObject({ok:true})
 expect(await service.db.admin`SELECT id FROM feishu_admin.tenant_account_credential WHERE tenant_account_id=${f.a.account.id}`).toHaveLength(2)
 const next=await changeFixture();screenHook=async()=>{screenHook=undefined;await service.db.admin`UPDATE feishu_admin.login_session SET revoked_at=now(),revoked_reason='external_revoke' WHERE id=${next.a.session.id}`}
 expect((await post(next.b,changeRoute,next.change,undefined,next.headers)).ok).toBe(false);expect(await service.db.admin`SELECT id FROM feishu_admin.tenant_account_credential WHERE tenant_account_id=${next.a.account.id}`).toHaveLength(1);expect((await service.db.admin`SELECT consumed_at FROM feishu_admin.auth_grant WHERE public_id=${next.change.proof.grant_id}`)[0]?.consumed_at).toBeNull()
},30000)

async function strongSource(f:Awaited<ReturnType<typeof fixture>>,admin=false){
 const db=service.db.admin,secret=randomBytes(20),ref='vault://lark/auth/totp/'+randomUUID();vault.set(ref,{tenant:f.a.tenant.id,secret})
 await db`INSERT INTO feishu_admin.tenant_account_credential(tenant_id,tenant_account_id,kind,credential_key,status,secret_ref,enabled_at) VALUES (${f.a.tenant.id},${f.a.account.id},'totp',${randomUUID()},'enabled',${ref},now())`
 await db`UPDATE feishu_admin.tenant_account SET mfa_enabled=true WHERE id=${f.a.account.id}`
 if(admin){const[r]=await db`INSERT INTO feishu_admin.admin_role(tenant_id,code,name) VALUES (${f.a.tenant.id},${randomUUID()},'Grant admin') RETURNING id`;await db`INSERT INTO feishu_admin.admin_assignment(tenant_id,member_id,role_id) VALUES (${f.a.tenant.id},${f.a.member.id},${r!.id})`}
 await db`UPDATE feishu_admin.login_session SET auth_level=${admin?'admin_mfa':'mfa'},auth_method='password+totp',mfa_at=now() WHERE id=${f.a.session.id}`
 return async()=>{const bytes=Buffer.alloc(8);bytes.writeBigUInt64BE(BigInt(Math.floor(Date.now()/30000)));const h=createHmac('sha1',secret).update(bytes).digest(),offset=h[19]!&15,code=((h.readUInt32BE(offset)&0x7fffffff)%1000000).toString().padStart(6,'0');const result=await post(f.b,'/api/lark/37fbcb7c-d585-5d9a-9f56-2504f92495af',{flow_id:f.flowId,method:'totp',value:code},undefined,f.headers);expect(result,JSON.stringify(result)).toMatchObject({ok:true,data:{next_action:'COMPLETE'}})}
}
it('LARK-AUTH-GRANT-007: a strong source session cannot substitute for fresh flow MFA and later policy tightening blocks consumption',async()=>{
 const f=await fixture(),prove=await strongSource(f)
 expect(await post(f.b,route,f.request,undefined,f.headers)).toMatchObject({ok:false,error:{code:'MFA_REQUIRED'}})
 await prove();expect(await post(f.b,route,f.request,undefined,f.headers)).toMatchObject({ok:true,data:{purpose:'password_change'}})
 await service.db.admin`UPDATE feishu_admin.tenant_account_credential SET status='revoked',revoked_at=now() WHERE tenant_account_id=${f.a.account.id} AND kind='totp'`
 expect((await post(f.b,route,f.request,undefined,f.headers)).ok).toBe(false)
},30000)
it('LARK-AUTH-GRANT-008: administrative grants require current admin session, assignment and fresh MFA independently of operation payload',async()=>{
 const f=await fixture(),request={flow_id:f.flowId,purpose:'account_restrict',operation_input:{operation_id:'ADMIN_ACCOUNT_RESTRICT',path_parameters:{account_id:randomUUID()},parameters:{action:'lock',reason:'reviewed test request',expected_version:1}}}
 expect(await post(f.b,route,request,undefined,f.headers)).toMatchObject({ok:false,error:{code:'ADMIN_ACCESS_DENIED'}})
 const prove=await strongSource(f,true);expect(await post(f.b,route,request,undefined,f.headers)).toMatchObject({ok:false,error:{code:'MFA_REQUIRED'}});await prove()
 expect(await post(f.b,route,request,undefined,f.headers)).toMatchObject({ok:true,data:{purpose:'account_restrict'}})
 await service.db.admin`UPDATE feishu_admin.admin_assignment SET revoked_at=now() WHERE member_id=${f.a.member.id}`;expect((await post(f.b,route,request,undefined,f.headers)).ok).toBe(false)
},30000)

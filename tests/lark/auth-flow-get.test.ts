import { createCipheriv, createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest'
import { hashPassword, verifyPassword } from 'mokelay-server-core/utils/password'
import { authService } from '../helpers/lark-auth'
import { auditedFetch as fetch, recordLarkEvidence } from '../helpers/lark-evidence'
let readRoute:string,changeRoute:string,resetRoute:string,screenMode='safe',screenHook:(()=>Promise<void>)|undefined
const screenCalls:any[]=[],vault=new Map<string,{tenant:string,secret:Buffer}>()
const provider=createServer(async(req,res)=>{let raw='';for await(const chunk of req)raw+=chunk;const body=JSON.parse(raw);if(req.url==='/resolve'){const entry=vault.get(body.reference);if(!entry||entry.tenant!==body.tenant_id){res.writeHead(403);res.end('{}');return}res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({reference:body.reference,tenant_id:entry.tenant,secret_base64:entry.secret.toString('base64')}));return}screenCalls.push(body);if(screenHook)await screenHook();if(screenMode==='unavailable'){res.writeHead(503);res.end('{}');return}res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({algorithm:'sha256',prefix:body.prefix,complete:screenMode!=='incomplete',catalog_version:'controlled-grant-catalog',suffixes:[]}))})
let service:Awaited<ReturnType<typeof authService>>,route:string,verifier:string
const lookup=randomBytes(32),identifierKey=randomBytes(32),saved:Record<string,string|undefined>={},password='Grant test password with enough entropy!'
beforeAll(async()=>{await new Promise<void>(done=>provider.listen(0,'127.0.0.1',done));for(const[k,v]of Object.entries({LARK_AUTH_VAULT_RESOLVE_URL:`http://127.0.0.1:${(provider.address() as {port:number}).port}/resolve`,LARK_AUTH_VAULT_API_TOKEN:'grant-test-vault',LARK_AUTH_PASSWORD_SCREEN_URL:`http://127.0.0.1:${(provider.address() as {port:number}).port}/screen`,LARK_AUTH_DELIVERY_KEY_B64:randomBytes(32).toString('base64'),LARK_AUTH_LOOKUP_KEY_B64:lookup.toString('base64'),LARK_AUTH_IDENTIFIER_KEY_B64:identifierKey.toString('base64')})){saved[k]=process.env[k];process.env[k]=v}service=await authService();const m=JSON.parse(await readFile('server/assets/lark/manifest.json','utf8'));route=m.http.find((e:any)=>e.origin.operationId==='AUTH_GRANT_CREATE').path;resetRoute=m.http.find((e:any)=>e.origin.operationId==='PASSWORD_RESET').path;changeRoute=m.http.find((e:any)=>e.origin.operationId==='ACCOUNT_PASSWORD_CHANGE').path;readRoute=m.http.find((e:any)=>e.origin.operationId==='AUTH_FLOW_GET').path;await service.application.snapshot();verifier=await hashPassword(password,{algorithm:'argon2id',memoryKiB:19456,iterations:2})},120_000)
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
async function getFlow(b:Browser,flowId:string,query=''){const response=await fetch(service.base+readRoute+'?flow_id='+flowId+query,{headers:{cookie:b.cookie}});return{response,body:await response.json()}}
it('LARK-AUTH-RESUME-001: reads unproved browser-owned flows without mutation, cookies or account disclosure',async()=>{
 for(const intent of ['login','register','reset']){
  const b=await service.browser(),created=await post(b,'/api/lark/77cd1801-6a37-5b5f-b061-3694d022632f',{intent,return_path:'/auth'});expect(created.ok).toBe(true)
  const before=await service.db.admin`SELECT state,next_action,row_version,expires_at FROM feishu_admin.auth_flow WHERE public_id=${created.data.flow_id}`,r=await getFlow(b,created.data.flow_id)
  expect(r.body).toMatchObject({ok:true,data:{flow_id:created.data.flow_id,intent,target_account_id:null,action_context:{recovery_batch_id:null}}});expect(r.response.headers.get('set-cookie')).toBeNull();expect(await service.db.admin`SELECT state,next_action,row_version,expires_at FROM feishu_admin.auth_flow WHERE public_id=${created.data.flow_id}`).toEqual(before)
 }
 expect(await service.db.admin`SELECT id FROM feishu_admin.login_session`).toHaveLength(0)
},30000)
it('LARK-AUTH-RESUME-002: a current selected proof returns freshly assessed action without renewing or promoting the source session',async()=>{
 const f=await fixture(),before=await service.db.admin`SELECT auth_time,last_active_at,expires_at,row_version FROM feishu_admin.login_session WHERE id=${f.a.session.id}`,flows=await service.db.admin`SELECT state,next_action,row_version FROM feishu_admin.auth_flow WHERE public_id=${f.flowId}`
 const r=await getFlow(f.b,f.flowId);expect(r.body,JSON.stringify(r.body)).toMatchObject({ok:true,data:{next_action:'COMPLETE',target_account_id:f.a.account.public_id}});expect(r.response.headers.get('set-cookie')).toBeNull()
 expect(await service.db.admin`SELECT auth_time,last_active_at,expires_at,row_version FROM feishu_admin.login_session WHERE id=${f.a.session.id}`).toEqual(before);expect(await service.db.admin`SELECT state,next_action,row_version FROM feishu_admin.auth_flow WHERE public_id=${f.flowId}`).toEqual(flows)
 expect(Object.keys(r.body.data).sort()).toEqual(['action_context','expires_at','flow_id','intent','next_action','state','target_account_id']);expect(JSON.stringify(r.body)).not.toContain(f.a.secret)
},30000)
it('LARK-AUTH-RESUME-003: foreign and nonexistent flows are indistinguishable; expired and malformed queries fail explicitly',async()=>{
 const f=await fixture(),other=await service.browser();expect((await getFlow(other,f.flowId)).body).toMatchObject({ok:false,error:{code:'FLOW_NOT_VISIBLE'}});expect((await getFlow(other,randomUUID())).body).toMatchObject({ok:false,error:{code:'FLOW_NOT_VISIBLE'}})
 expect((await getFlow(f.b,f.flowId,'&flow_id='+f.flowId)).body.ok).toBe(false);expect((await getFlow(f.b,f.flowId,'&account_id='+f.a.account.public_id)).body.ok).toBe(false)
 await service.db.admin`UPDATE feishu_admin.auth_flow SET expires_at=now()-interval '1 second' WHERE public_id=${f.flowId}`;expect((await getFlow(f.b,f.flowId)).body).toMatchObject({ok:false,error:{code:'FLOW_EXPIRED'}})
},30000)
it('LARK-AUTH-RESUME-004: source revocation, account epoch changes and disabled membership cannot return a usable selected action',async()=>{
 for(const mode of ['session','epoch','member']){const f=await fixture();if(mode==='session')await service.db.admin`UPDATE feishu_admin.login_session SET revoked_at=now(),revoked_reason='test' WHERE id=${f.a.session.id}`;if(mode==='epoch')await service.db.admin`UPDATE feishu_admin.tenant_account SET auth_version=2 WHERE id=${f.a.account.id}`;if(mode==='member')await service.db.admin`UPDATE feishu_admin.member SET account_status='frozen' WHERE id=${f.a.member.id}`;expect((await getFlow(f.b,f.flowId)).body.ok).toBe(false)}
},30000)
it('LARK-AUTH-RESUME-005: completed or cancelled flows remain terminal and expose no proof or grant material',async()=>{
 for(const state of ['completed','cancelled']){const f=await fixture();await service.db.admin`UPDATE feishu_admin.auth_flow SET state=${state},next_action='ENTER_OTP' WHERE public_id=${f.flowId}`;const r=await getFlow(f.b,f.flowId);expect(r.body).toMatchObject({ok:true,data:{state,next_action:'ENTER_OTP'}});expect(r.response.headers.get('set-cookie')).toBeNull();expect(await service.db.admin`SELECT id FROM feishu_admin.auth_grant`).toHaveLength(0)}
},30000)
it('LARK-AUTH-RESUME-006: a source-bound flow can be resumed before password proof while stale source authority is rejected',async()=>{
 const f=await fixture(),created=await post(f.b,'/api/lark/77cd1801-6a37-5b5f-b061-3694d022632f',{intent:'step_up',return_path:'/auth'},undefined,f.headers);expect(created.ok).toBe(true)
 expect((await getFlow(f.b,created.data.flow_id)).body).toMatchObject({ok:true,data:{target_account_id:f.a.account.public_id}})
 await service.db.admin`UPDATE feishu_admin.login_session SET revoked_at=now(),revoked_reason='test' WHERE id=${f.a.session.id}`;expect((await getFlow(f.b,created.data.flow_id)).body.ok).toBe(false)
},30000)

async function strongSource(f:Awaited<ReturnType<typeof fixture>>,admin=false){
 const db=service.db.admin,secret=randomBytes(20),ref='vault://lark/auth/totp/'+randomUUID();vault.set(ref,{tenant:f.a.tenant.id,secret})
 await db`INSERT INTO feishu_admin.tenant_account_credential(tenant_id,tenant_account_id,kind,credential_key,status,secret_ref,enabled_at) VALUES (${f.a.tenant.id},${f.a.account.id},'totp',${randomUUID()},'enabled',${ref},now())`
 await db`UPDATE feishu_admin.tenant_account SET mfa_enabled=true WHERE id=${f.a.account.id}`
 if(admin){const[r]=await db`INSERT INTO feishu_admin.admin_role(tenant_id,code,name) VALUES (${f.a.tenant.id},${randomUUID()},'Grant admin') RETURNING id`;await db`INSERT INTO feishu_admin.admin_assignment(tenant_id,member_id,role_id) VALUES (${f.a.tenant.id},${f.a.member.id},${r!.id})`}
 await db`UPDATE feishu_admin.login_session SET auth_level=${admin?'admin_mfa':'mfa'},auth_method='password+totp',mfa_at=now() WHERE id=${f.a.session.id}`
 return async()=>{const bytes=Buffer.alloc(8);bytes.writeBigUInt64BE(BigInt(Math.floor(Date.now()/30000)));const h=createHmac('sha1',secret).update(bytes).digest(),offset=h[19]!&15,code=((h.readUInt32BE(offset)&0x7fffffff)%1000000).toString().padStart(6,'0');const result=await post(f.b,'/api/lark/37fbcb7c-d585-5d9a-9f56-2504f92495af',{flow_id:f.flowId,method:'totp',value:code},undefined,f.headers);expect(result,JSON.stringify(result)).toMatchObject({ok:true,data:{next_action:'COMPLETE'}})}
}

it('LARK-AUTH-RESUME-007: resumed state follows current MFA requirements and verified factor facts instead of a persisted COMPLETE action',async()=>{
 const f=await fixture(true);expect((await getFlow(f.b,f.flowId)).body).toMatchObject({ok:true,data:{next_action:'COMPLETE'}})
 const prove=await strongSource(f);const waiting=await getFlow(f.b,f.flowId);expect(waiting.body,JSON.stringify(waiting.body)).toMatchObject({ok:true,data:{next_action:'VERIFY_MFA',action_context:{required_factors:['totp']}}})
 expect((await service.db.admin`SELECT next_action FROM feishu_admin.auth_flow WHERE public_id=${f.flowId}`)[0]?.next_action).toBe('COMPLETE')
 await prove();expect((await getFlow(f.b,f.flowId)).body).toMatchObject({ok:true,data:{next_action:'COMPLETE'}})
},30000)

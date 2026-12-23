import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest'
import { verifyPassword } from 'mokelay-server-core/utils/password'
import { authService } from '../helpers/lark-auth'
import { auditedFetch as fetch, recordLarkEvidence } from '../helpers/lark-evidence'

let service:Awaited<ReturnType<typeof authService>>
const route='/api/lark/7d9511a8-54ee-55c0-a2fd-4fab8fee3c3a',password='  First 密码 👋 complete value  '
const requests:unknown[]=[],saved:Record<string,string|undefined>={}
let mode='safe',beforeResponse:(()=>Promise<void>)|undefined
const provider=createServer(async(req,res)=>{
 let raw='';for await(const chunk of req)raw+=chunk
 const body=JSON.parse(raw);requests.push(body)
 if(req.headers.authorization!=='Bearer controlled-password-catalog'){res.writeHead(403);res.end('{}');return}
 if(beforeResponse)await beforeResponse()
 if(mode==='unavailable'){res.writeHead(503);res.end('{}');return}
 const suffix=createHash('sha256').update(password).digest('hex').slice(5)
 res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify(mode==='malformed'?{approved:true}:{algorithm:'sha256',prefix:mode==='wrong_prefix'?'fffff':body.prefix,complete:mode!=='truncated',catalog_version:'controlled-catalog-v1',suffixes:mode==='breached'?[suffix]:[]}))
})
beforeAll(async()=>{
 await new Promise<void>(done=>provider.listen(0,'127.0.0.1',done))
 const env={LARK_AUTH_LOOKUP_KEY_B64:randomBytes(32).toString('base64'),LARK_AUTH_PASSWORD_SCREEN_URL:`http://127.0.0.1:${(provider.address() as {port:number}).port}/query`,LARK_AUTH_PASSWORD_SCREEN_API_TOKEN:'controlled-password-catalog'}
 for(const[k,v]of Object.entries(env)){saved[k]=process.env[k];process.env[k]=v}
 service=await authService();await service.application.snapshot()
},120_000)
beforeEach(async()=>{requests.length=0;mode='safe';beforeResponse=undefined;await service.db.admin`TRUNCATE feishu_admin.tenant,feishu_admin.browser_session,feishu_admin.login_identifier,feishu_admin.auth_event,feishu_admin.auth_idempotency CASCADE`})
afterEach(async()=>{if(service)recordLarkEvidence('database',{accounts:await service.db.admin`SELECT public_id,auth_version,password_required FROM feishu_admin.tenant_account ORDER BY id`,credentials:await service.db.admin`SELECT public_id,kind,status,version FROM feishu_admin.tenant_account_credential ORDER BY id`,flows:await service.db.admin`SELECT public_id,state,next_action,first_factor_method,proof_version FROM feishu_admin.auth_flow ORDER BY id`,audit:await service.db.admin`SELECT event_type,outcome FROM feishu_admin.auth_event ORDER BY id`})})
afterAll(async()=>{if(service)await service.close();provider.closeAllConnections();await new Promise<void>(done=>provider.close(()=>done()));for(const[k,v]of Object.entries(saved))if(v===undefined)delete process.env[k];else process.env[k]=v})
async function fixture(mfa=false){
 const b=await service.browser(),a=await service.account(b),db=service.db.admin
 const[i]=await db`INSERT INTO feishu_admin.login_identifier(kind,issuer,normalized_hmac,ciphertext,key_ref) VALUES ('email','email:exact-local',${randomUUID()},${Buffer.from('fixture')},'lark.auth.identifier') RETURNING id`
 const[f]=await db`INSERT INTO feishu_admin.auth_flow(browser_session_id,intent,return_path,expires_at,first_factor_method,first_factor_at,proved_identifier_id,state,next_action) VALUES (${b.id},'login','/',now()+interval '10 minutes','otp',now(),${i!.id},'channel_verified','SELECT_ACCOUNT') RETURNING id,public_id,first_factor_at`
 await db`INSERT INTO feishu_admin.tenant_account_identifier(tenant_id,tenant_account_id,identifier_id,verified_at,bound_at,verification_flow_id) VALUES (${a.tenant.id},${a.account.id},${i!.id},now(),now(),${f!.id})`
 await db`INSERT INTO feishu_admin.auth_flow_account(flow_id,target_tenant_id,target_account_id,proof_method,auth_version,verified_at,expires_at) VALUES (${f!.id},${a.tenant.id},${a.account.id},'otp',1,now(),now()+interval '5 minutes')`
 const[c]=await db`INSERT INTO feishu_admin.auth_challenge(flow_id,identifier_id,purpose,code_digest,key_ref,status,sent_at,resend_after,expires_at,consumed_at) VALUES (${f!.id},${i!.id},'login','fixture-consumed-code','lark.auth.otp','consumed',now(),now()+interval '60 seconds',now()+interval '5 minutes',${f!.first_factor_at}) RETURNING id`
 // Preserve the exact PostgreSQL timestamp instead of rounding through JS Date.
 await db`UPDATE feishu_admin.auth_challenge SET consumed_at=(SELECT first_factor_at FROM feishu_admin.auth_flow WHERE id=${f!.id}) WHERE id=${c!.id}`
 if(mfa)await db`UPDATE feishu_admin.tenant_account SET mfa_enabled=true WHERE id=${a.account.id}`
 const result={b,a,flow:f!,identifier:i!,challenge:c!}
 expect((await post(result,'/api/lark/0a2335cc-a256-5a4a-a492-511d6cd5ebe9',{flow_id:f!.public_id,account_id:a.account.public_id})).body).toMatchObject({ok:true,data:{next_action:'SET_PASSWORD'}})
 return result
}
type Fixture=Awaited<ReturnType<typeof fixture>>
async function post(f:{b:Awaited<ReturnType<typeof service.browser>>},path:string,body:unknown,key:string=randomUUID()){
 const response=await fetch(service.base+path,{method:'POST',headers:{'content-type':'application/json',cookie:f.b.cookie,origin:service.base,'x-csrf-token':f.b.csrf,'idempotency-key':key},body:JSON.stringify(body)});return{response,body:await response.json()}
}
const set=(f:Fixture,value=password,key?:string)=>post(f,route,{flow_id:f.flow.public_id,new_password:value},key)
it('LARK-AUTH-INITIAL-001: channel-proved initialization preserves Unicode and spaces, hashes with Argon2id and advances only the selected account',async()=>{
 const f=await fixture(),other=await service.account(f.b),reply=await set(f)
 expect(reply.body,JSON.stringify(reply.body)).toMatchObject({ok:true,data:{next_action:'COMPLETE',target_account_id:f.a.account.public_id}});expect(reply.response.headers.get('set-cookie')).toBeNull()
 const[credential]=await service.db.admin`SELECT verifier,kind,status FROM feishu_admin.tenant_account_credential WHERE tenant_account_id=${f.a.account.id}`
 expect(credential?.verifier).toMatch(/^\$argon2id\$v=19\$m=65536,t=3,p=1\$/);expect(await verifyPassword(credential!.verifier,password)).toBe(true);expect(await verifyPassword(credential!.verifier,password.trim())).toBe(false)
 expect((await service.db.admin`SELECT auth_version,password_required FROM feishu_admin.tenant_account WHERE id=${f.a.account.id}`)[0]).toEqual({auth_version:'2',password_required:false})
 expect((await service.db.admin`SELECT auth_version FROM feishu_admin.tenant_account WHERE id=${other.account.id}`)[0]?.auth_version).toBe('1')
 expect(await service.db.admin`SELECT id FROM feishu_admin.tenant_account_credential WHERE tenant_account_id=${other.account.id}`).toHaveLength(0)
 expect(requests).toEqual([{algorithm:'sha256',prefix:createHash('sha256').update(password).digest('hex').slice(0,5)}]);expect(JSON.stringify(reply.body)).not.toContain(password)
})
it('LARK-AUTH-INITIAL-002: concurrent same-key initialization replays, changed bytes conflict and another key cannot overwrite',async()=>{
 const f=await fixture(),key=randomUUID(),replies=await Promise.all([set(f,password,key),set(f,password,key),set(f,password,key)])
 for(const reply of replies)expect(reply.body,JSON.stringify(reply.body)).toMatchObject({ok:true,data:{next_action:'COMPLETE'}})
 const calls=requests.length;mode='unavailable';expect((await set(f,password,key)).body.ok).toBe(true);expect(requests).toHaveLength(calls)
 expect((await set(f,password+'changed',key)).body).toMatchObject({ok:false,error:{code:'IDEMPOTENCY_CONFLICT'}})
 expect((await set(f,password+'changed')).body).toMatchObject({ok:false,error:{code:'PASSWORD_ALREADY_SET'}})
 expect(await service.db.admin`SELECT id FROM feishu_admin.tenant_account_credential WHERE tenant_account_id=${f.a.account.id}`).toHaveLength(1)
 expect(await service.db.admin`SELECT id FROM feishu_admin.auth_event WHERE event_type='password.initial_set'`).toHaveLength(1)
})
it('LARK-AUTH-INITIAL-003: length, compromised-password and provider failures leave no password or idempotency success',async()=>{
 const f=await fixture()
 for(const value of ['a'.repeat(14),'a'.repeat(129)])expect((await set(f,value)).body).toMatchObject({ok:false,error:{code:'PASSWORD_POLICY_REJECTED'}})
 expect(requests).toHaveLength(0)
 mode='breached';expect((await set(f)).body).toMatchObject({ok:false,error:{code:'PASSWORD_POLICY_REJECTED'}})
 for(const value of ['unavailable','malformed','truncated','wrong_prefix']){mode=value;expect((await set(f)).body,mode).toMatchObject({ok:false,error:{code:'PASSWORD_SCREEN_UNAVAILABLE'}})}
 expect(await service.db.admin`SELECT id FROM feishu_admin.tenant_account_credential`).toHaveLength(0)
 expect((await service.db.admin`SELECT auth_version FROM feishu_admin.tenant_account WHERE id=${f.a.account.id}`)[0]?.auth_version).toBe('1')
})
it('LARK-AUTH-INITIAL-004: provider I/O holds no account transaction and revocation before commit prevents the write',async()=>{
 const f=await fixture();beforeResponse=async()=>{await service.db.admin`UPDATE feishu_admin.tenant_account SET auth_version=2 WHERE id=${f.a.account.id}`}
 expect((await set(f)).body).toMatchObject({ok:false,error:{code:'ACCOUNT_OUTSIDE_PROOF'}})
 expect(await service.db.admin`SELECT id FROM feishu_admin.tenant_account_credential`).toHaveLength(0)
 expect(await service.db.admin`SELECT id FROM feishu_admin.auth_event WHERE event_type='password.initial_set'`).toHaveLength(0)
})
it('LARK-AUTH-INITIAL-005: initialization carries the fresh bound channel into required TOTP enrollment and never grants a session',async()=>{
 const f=await fixture(true),before=await service.db.admin`SELECT id FROM feishu_admin.login_session`,reply=await set(f)
 expect(reply.body,JSON.stringify(reply.body)).toMatchObject({ok:true,data:{next_action:'ENROLL_MFA',action_context:{required_factors:['totp']}}})
 expect(await service.db.admin`SELECT id FROM feishu_admin.login_session`).toHaveLength(before.length)
 expect((await service.db.admin`SELECT first_factor_method,proof_version FROM feishu_admin.auth_flow WHERE id=${f.flow.id}`)[0]).toEqual({first_factor_method:'password',proof_version:'3'})
 expect((await service.db.admin`SELECT auth_version,proof_method FROM feishu_admin.auth_flow_account WHERE flow_id=${f.flow.id}`)[0]).toEqual({auth_version:'2',proof_method:'password'})
})
it('LARK-AUTH-INITIAL-006: missing, old or non-channel proof is rejected before contacting the catalog',async()=>{
 const f=await fixture();await service.db.admin`DELETE FROM feishu_admin.auth_challenge WHERE id=${f.challenge.id}`
 expect((await set(f)).body).toMatchObject({ok:false,error:{code:'PROOF_REQUIRED'}})
 const g=await fixture();await service.db.admin`UPDATE feishu_admin.auth_flow SET first_factor_at=now()-interval '6 minutes' WHERE id=${g.flow.id}`
 expect((await set(g)).body).toMatchObject({ok:false,error:{code:'PROOF_STALE'}})
 const h=await fixture();await service.db.admin`UPDATE feishu_admin.auth_flow SET first_factor_method='password' WHERE id=${h.flow.id}`;await service.db.admin`UPDATE feishu_admin.auth_flow_account SET proof_method='password' WHERE flow_id=${h.flow.id}`
 expect((await set(h)).body).toMatchObject({ok:false,error:{code:'PROOF_REQUIRED'}});expect(requests).toHaveLength(0)
})
it('LARK-AUTH-INITIAL-007: an audit failure rolls back credential, versions, factor receipt and idempotency together',async()=>{
 const f=await fixture(),db=service.db.admin,key=randomUUID()
 await db.unsafe(`CREATE FUNCTION feishu_admin.test_initial_audit_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.event_type='password.initial_set' THEN RAISE EXCEPTION 'controlled audit failure'; END IF; RETURN NEW; END $$`)
 await db.unsafe(`CREATE TRIGGER test_initial_audit_failure BEFORE INSERT ON feishu_admin.auth_event FOR EACH ROW EXECUTE FUNCTION feishu_admin.test_initial_audit_failure()`)
 try{expect((await set(f,password,key)).body.ok).toBe(false);expect(await db`SELECT id FROM feishu_admin.tenant_account_credential`).toHaveLength(0);expect((await db`SELECT auth_version FROM feishu_admin.tenant_account WHERE id=${f.a.account.id}`)[0]?.auth_version).toBe('1');expect(await db`SELECT id FROM feishu_admin.auth_event WHERE event_type='mfa.verified.channel'`).toHaveLength(0);expect(await db`SELECT id FROM feishu_admin.auth_idempotency WHERE idempotency_key=${key}`).toHaveLength(0)}finally{await db.unsafe('DROP TRIGGER test_initial_audit_failure ON feishu_admin.auth_event');await db.unsafe('DROP FUNCTION feishu_admin.test_initial_audit_failure()')}
 expect((await set(f,password,key)).body).toMatchObject({ok:true,data:{next_action:'COMPLETE'}})
})
it('LARK-AUTH-INITIAL-008: Unicode boundaries count code points and unsafe surrogate values cannot alias valid passwords',async()=>{
 const f=await fixture();expect((await set(f,'👋'.repeat(14))).body).toMatchObject({ok:false,error:{code:'PASSWORD_POLICY_REJECTED'}})
 expect((await set(f,'a'.repeat(15)+'\ud800')).body).toMatchObject({ok:false,error:{code:'PASSWORD_POLICY_REJECTED'}})
 const value='👋'.repeat(15);expect((await set(f,value)).body).toMatchObject({ok:true})
 const[c]=await service.db.admin`SELECT verifier FROM feishu_admin.tenant_account_credential WHERE tenant_account_id=${f.a.account.id}`;expect(await verifyPassword(c!.verifier,value)).toBe(true)
})
it('LARK-AUTH-INITIAL-009: a proof-generation change during external screening requires a new proof before any password write',async()=>{
 const f=await fixture();beforeResponse=async()=>{await service.db.admin`UPDATE feishu_admin.auth_flow SET proof_version=proof_version+1 WHERE id=${f.flow.id}`}
 expect((await set(f)).body).toMatchObject({ok:false,error:{code:'PROOF_STALE'}})
 expect(await service.db.admin`SELECT id FROM feishu_admin.tenant_account_credential`).toHaveLength(0)
})
it('LARK-AUTH-INITIAL-010: another browser and a restricted account cannot initialize or query the password catalog',async()=>{
 const f=await fixture(),other=await service.browser()
 expect((await post({b:other},route,{flow_id:f.flow.public_id,new_password:password})).body).toMatchObject({ok:false,error:{code:'FLOW_NOT_VISIBLE'}})
 await service.db.admin`UPDATE feishu_admin.member SET account_status='frozen' WHERE id=${f.a.member.id}`
 expect((await set(f)).body).toMatchObject({ok:false,error:{code:'ACCOUNT_RESTRICTED'}});expect(requests).toHaveLength(0)
})

import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest'
import { authService } from '../helpers/lark-auth'
import { auditedFetch as fetch, recordLarkEvidence } from '../helpers/lark-evidence'

let service: Awaited<ReturnType<typeof authService>>
const route='/api/lark/37fbcb7c-d585-5d9a-9f56-2504f92495af',selectRoute='/api/lark/0a2335cc-a256-5a4a-a492-511d6cd5ebe9'
const lookupKey=randomBytes(32),recoveryKey=randomBytes(32),otpKey=randomBytes(32)
const vault=new Map<string,{tenantId:string,secret:Buffer}>(),reads:string[]=[]
let wrongTenant=false
const provider=createServer(async(req,res)=>{
 let body='';for await(const chunk of req)body+=chunk
 const input=JSON.parse(body),entry=vault.get(input.reference);reads.push(input.reference)
 if(req.headers.authorization!=='Bearer controlled-vault-test'||!entry||entry.tenantId!==input.tenant_id){res.writeHead(403);res.end('{}');return}
 res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({reference:input.reference,tenant_id:wrongTenant?'999999':entry.tenantId,secret_base64:entry.secret.toString('base64')}))
})
const saved:Record<string,string|undefined>={}
beforeAll(async()=>{
 await new Promise<void>(done=>provider.listen(0,'127.0.0.1',done))
 const env={LARK_AUTH_LOOKUP_KEY_B64:lookupKey.toString('base64'),LARK_AUTH_RECOVERY_KEY_B64:recoveryKey.toString('base64'),LARK_AUTH_OTP_KEY_B64:otpKey.toString('base64'),LARK_AUTH_VAULT_RESOLVE_URL:`http://127.0.0.1:${(provider.address() as {port:number}).port}/resolve`,LARK_AUTH_VAULT_API_TOKEN:'controlled-vault-test'}
 for(const[k,v]of Object.entries(env)){saved[k]=process.env[k];process.env[k]=v}
 service=await authService();await service.application.snapshot()
},120_000)
beforeEach(async()=>{vault.clear();reads.length=0;wrongTenant=false;await service.db.admin`TRUNCATE feishu_admin.tenant,feishu_admin.browser_session,feishu_admin.login_identifier,feishu_admin.auth_event,feishu_admin.auth_idempotency,feishu_admin.auth_rate_limit_bucket CASCADE`})
afterEach(async()=>{if(service)recordLarkEvidence('database',{credentials:await service.db.admin`SELECT public_id,kind,status,last_used_step FROM feishu_admin.tenant_account_credential ORDER BY id`,recovery:await service.db.admin`SELECT batch_id,consumed_at,revoked_at FROM feishu_admin.mfa_recovery_code ORDER BY id`,flows:await service.db.admin`SELECT public_id,state,next_action,first_factor_method,mfa_at,proof_version FROM feishu_admin.auth_flow ORDER BY id`,audit:await service.db.admin`SELECT event_type,outcome,flow_public_id FROM feishu_admin.auth_event ORDER BY id`})})
afterAll(async()=>{if(service)await service.close();await new Promise<void>(done=>provider.close(()=>done()));for(const[k,v]of Object.entries(saved))if(v===undefined)delete process.env[k];else process.env[k]=v})

type Account=Awaited<ReturnType<typeof service.account>>
async function fixture(options:{account?:Account,method?:string,intent?:string,totp?:boolean,channel?:boolean}={}){
 const b=await service.browser(),a=options.account??await service.account(b),db=service.db.admin,method=options.method??'password',intent=options.intent??'login'
 const[identifier]=await db`INSERT INTO feishu_admin.login_identifier(kind,issuer,normalized_hmac,ciphertext,key_ref) VALUES ('email','email:exact-local',${randomUUID()},${Buffer.from('controlled-identifier')},'lark.auth.identifier') RETURNING id`
 const[flow]=await db`INSERT INTO feishu_admin.auth_flow(browser_session_id,intent,return_path,expires_at,first_factor_method,first_factor_at,proved_identifier_id,state,next_action) VALUES (${b.id},${intent},'/',now()+interval '10 minutes',${method},now(),${identifier!.id},'channel_verified','SELECT_ACCOUNT') RETURNING id,public_id`
 await db`INSERT INTO feishu_admin.tenant_account_identifier(tenant_id,tenant_account_id,identifier_id,verified_at,bound_at,verification_flow_id) VALUES (${a.tenant.id},${a.account.id},${identifier!.id},now(),now(),${flow!.id})`
 await db`INSERT INTO feishu_admin.auth_flow_account(flow_id,target_tenant_id,target_account_id,proof_method,auth_version,verified_at,expires_at) VALUES (${flow!.id},${a.tenant.id},${a.account.id},${method},1,now(),now()+interval '5 minutes')`
 let secret:Buffer|undefined,reference:string|undefined
 if(!options.account){
  await db`INSERT INTO feishu_admin.tenant_account_credential(tenant_id,tenant_account_id,kind,credential_key,status,verifier,enabled_at) VALUES (${a.tenant.id},${a.account.id},'password',${randomUUID()},'enabled','fixture-first-proof',now())`
  if(options.totp!==false){secret=randomBytes(20);reference='vault://lark/auth/totp/'+randomUUID();vault.set(reference,{tenantId:a.tenant.id,secret});await db`INSERT INTO feishu_admin.tenant_account_credential(tenant_id,tenant_account_id,kind,credential_key,status,secret_ref,enabled_at) VALUES (${a.tenant.id},${a.account.id},'totp',${randomUUID()},'enabled',${reference},now())`}
  if(!options.channel)await db`UPDATE feishu_admin.tenant_account SET mfa_enabled=true WHERE id=${a.account.id}`
 }
 if(options.channel)await db`INSERT INTO feishu_admin.auth_event(event_key,request_id,event_type,intent,outcome,flow_public_id,occurred_at,retain_until) VALUES (${randomUUID()},${randomUUID()},'flow.risk.source','login','pending',${flow!.public_id},now(),now()+interval '180 days')`
 const f={b,a,flow:flow!,identifier:identifier!,secret,reference,method,intent}
 const selected=await request(f,selectRoute,{flow_id:f.flow.public_id,account_id:a.account.public_id});expect(selected.body,JSON.stringify(selected.body)).toMatchObject({ok:true})
 return f
}
type Fixture=Awaited<ReturnType<typeof fixture>>
async function request(f:{b:Awaited<ReturnType<typeof service.browser>>},path:string,body:unknown,key:string=randomUUID(),headers:Record<string,string>={}){
 const response=await fetch(service.base+path,{method:'POST',headers:{'content-type':'application/json',cookie:f.b.cookie,origin:service.base,'x-csrf-token':f.b.csrf,'idempotency-key':key,...headers},body:JSON.stringify(body)});return{response,body:await response.json()}
}
const verify=(f:Fixture,method:string,value:string,key?:string,challenge_id?:string,headers?:Record<string,string>)=>request(f,route,{flow_id:f.flow.public_id,method,value,...(challenge_id?{challenge_id}:{})},key,headers)
function totp(secret:Buffer,step=Math.floor(Date.now()/30000)){
 const counter=Buffer.alloc(8);counter.writeBigUInt64BE(BigInt(step));const hash=createHmac('sha1',secret).update(counter).digest(),offset=hash[19]!&15
 return ((hash.readUInt32BE(offset)&0x7fffffff)%1000000).toString().padStart(6,'0')
}
async function recovery(f:Fixture,code='RECOVERY-TEST-CODE-0001',batch=randomUUID()){
 const hash=createHmac('sha256',recoveryKey).update(`auth.recovery.v1:${f.a.account.public_id}:${batch}:${code}`).digest('base64url')
 await service.db.admin`UPDATE feishu_admin.tenant_account SET recovery_batch_id=${batch},recovery_codes_acknowledged_at=now() WHERE id=${f.a.account.id}`
 const[row]=await service.db.admin`INSERT INTO feishu_admin.mfa_recovery_code(tenant_id,tenant_account_id,batch_id,code_hash) VALUES (${f.a.tenant.id},${f.a.account.id},${batch},${hash}) RETURNING id`
 return{code,batch,id:row!.id}
}
async function challenge(f:Fixture,{purpose=f.intent==='reset'?'reset':'login',identifier=f.identifier.id,flow=f.flow.id,code='538291',status='sent'}={}){
 const publicId=randomUUID(),digest=createHmac('sha256',otpKey).update(`auth.otp.v1:${publicId}:${purpose}:${code}`).digest('base64url')
 const[row]=await service.db.admin`INSERT INTO feishu_admin.auth_challenge(public_id,flow_id,identifier_id,purpose,key_ref,code_digest,status,expires_at,resend_after) VALUES (${publicId},${flow},${identifier},${purpose},'lark.auth.otp',${digest},${status},now()+interval '5 minutes',now()+interval '1 minute') RETURNING id`
 return{id:row!.id,publicId,code}
}
it('LARK-AUTH-MFA-001: TOTP commits once, replays one request and rejects consumption from another browser',async()=>{
 const f=await fixture(),step=Math.floor(Date.now()/30000)+1,code=totp(f.secret!,step),key=randomUUID()
 const results=await Promise.all(Array.from({length:3},()=>verify(f,'totp',code,key)))
 for(const r of results){expect(r.body,JSON.stringify(r.body)).toMatchObject({ok:true,data:{next_action:'COMPLETE'}});expect(r.response.headers.get('set-cookie')).toBeNull()}
 expect(reads).toHaveLength(1)
 expect((await service.db.admin`SELECT last_used_step FROM feishu_admin.tenant_account_credential WHERE tenant_account_id=${f.a.account.id} AND kind='totp'`)[0]?.last_used_step).toBe(String(step))
 expect(await service.db.admin`SELECT id FROM feishu_admin.auth_event WHERE event_type='mfa.verified.totp'`).toHaveLength(1)
 const g=await fixture({account:f.a});expect((await verify(g,'totp',code)).body).toMatchObject({ok:false,error:{code:'FACTOR_REPLAYED'}})
 expect((await service.db.admin`SELECT mfa_at FROM feishu_admin.auth_flow WHERE id=${g.flow.id}`)[0]?.mfa_at).toBeNull()
})
it('LARK-AUTH-MFA-002: invalid attempts commit once per key and share a rolling cooldown across browsers',async()=>{
 const f=await fixture(),key=randomUUID(),bad='not-a-code'
 for(let i=0;i<2;i++)expect((await verify(f,'totp',bad,key)).body).toMatchObject({ok:false,error:{code:'INVALID_VERIFICATION'}})
 expect(await service.db.admin`SELECT id FROM feishu_admin.auth_event WHERE event_type='mfa.verification.failed'`).toHaveLength(1)
 const g=await fixture({account:f.a});for(let i=0;i<4;i++)expect((await verify(g,'totp',bad)).body).toMatchObject({ok:false,error:{code:'INVALID_VERIFICATION'}})
 expect((await verify(f,'totp',totp(f.secret!),undefined,undefined,{'x-forwarded-for':'192.0.2.17'})).body).toMatchObject({ok:false,error:{code:'SOURCE_COOLDOWN'}})
 expect(reads).toHaveLength(0)
 expect((await service.db.admin`SELECT attempt_count,blocked_until FROM feishu_admin.auth_rate_limit_bucket WHERE dimension='account_source'`)[0]).toMatchObject({attempt_count:5,blocked_until:expect.any(Date)})
})
it('LARK-AUTH-MFA-003: a recovery code is consumed atomically across concurrent flows with no duplicate factor receipt',async()=>{
 const f=await fixture(),g=await fixture({account:f.a}),r=await recovery(f)
 const results=await Promise.all([verify(f,'recovery_code',r.code),verify(g,'recovery_code',r.code)])
 expect(results.filter(r=>r.body.ok)).toHaveLength(1);expect(results.find(r=>!r.body.ok)?.body).toMatchObject({ok:false,error:{code:'FACTOR_REPLAYED'}})
 expect((await service.db.admin`SELECT consumed_at FROM feishu_admin.mfa_recovery_code WHERE id=${r.id}`)[0]?.consumed_at).not.toBeNull()
 expect(await service.db.admin`SELECT id FROM feishu_admin.auth_event WHERE event_type='mfa.verified.recovery_code'`).toHaveLength(1)
})
it('LARK-AUTH-MFA-004: old batches, revoked codes and another account cannot provide a recovery factor',async()=>{
 const f=await fixture(),r=await recovery(f);await service.db.admin`UPDATE feishu_admin.tenant_account SET recovery_batch_id=${randomUUID()} WHERE id=${f.a.account.id}`
 expect((await verify(f,'recovery_code',r.code)).body).toMatchObject({ok:false,error:{code:'INVALID_VERIFICATION'}})
 await service.db.admin`UPDATE feishu_admin.tenant_account SET recovery_batch_id=${r.batch} WHERE id=${f.a.account.id}`;await service.db.admin`UPDATE feishu_admin.mfa_recovery_code SET revoked_at=now() WHERE id=${r.id}`
 expect((await verify(f,'recovery_code',r.code)).body).toMatchObject({ok:false,error:{code:'INVALID_VERIFICATION'}})
 const other=await fixture();await recovery(other,'ANOTHER-RECOVERY-CODE',r.batch)
 expect((await verify(other,'recovery_code',r.code)).body).toMatchObject({ok:false,error:{code:'INVALID_VERIFICATION'}})
 expect((await service.db.admin`SELECT consumed_at FROM feishu_admin.mfa_recovery_code WHERE id=${r.id}`)[0]?.consumed_at).toBeNull()
})
it('LARK-AUTH-MFA-005: a bound channel challenge is consumed without replacing the password first factor',async()=>{
 const f=await fixture({channel:true,totp:false}),c=await challenge(f),key=randomUUID()
 expect((await verify(f,'channel_otp','wrong',key,c.publicId)).body).toMatchObject({ok:false,error:{code:'INVALID_VERIFICATION'}})
 expect((await verify(f,'channel_otp','wrong',key,c.publicId)).body).toMatchObject({ok:false,error:{code:'INVALID_VERIFICATION'}})
 expect((await service.db.admin`SELECT attempts,status FROM feishu_admin.auth_challenge WHERE id=${c.id}`)[0]).toEqual({attempts:1,status:'sent'})
 const good=await verify(f,'channel_otp',c.code,undefined,c.publicId);expect(good.body,JSON.stringify(good.body)).toMatchObject({ok:true,data:{next_action:'COMPLETE'}})
 expect((await service.db.admin`SELECT first_factor_method,mfa_at FROM feishu_admin.auth_flow WHERE id=${f.flow.id}`)[0]).toMatchObject({first_factor_method:'password',mfa_at:expect.any(Date)})
 expect((await service.db.admin`SELECT status,consumed_at FROM feishu_admin.auth_challenge WHERE id=${c.id}`)[0]).toMatchObject({status:'consumed',consumed_at:expect.any(Date)})
})
it('LARK-AUTH-MFA-006: channel proof must belong to the same flow, current binding and approved purpose',async()=>{
 const f=await fixture({channel:true}),other=await fixture({channel:true}),foreign=await challenge(other)
 expect((await verify(f,'channel_otp',foreign.code,undefined,foreign.publicId)).body).toMatchObject({ok:false,error:{code:'CHALLENGE_NOT_VISIBLE'}})
 const unbound=await challenge(f,{identifier:other.identifier.id})
 expect((await verify(f,'channel_otp',unbound.code,undefined,unbound.publicId)).body).toMatchObject({ok:false,error:{code:'ACCOUNT_OUTSIDE_PROOF'}})
 const replacement=await challenge(f,{purpose:'change_binding'})
 expect((await verify(f,'channel_otp',replacement.code,undefined,replacement.publicId)).body).toMatchObject({ok:false,error:{code:'PURPOSE_MISMATCH'}})
 const valid=await challenge(f);await service.db.admin`UPDATE feishu_admin.tenant_account_identifier SET revoked_at=now() WHERE tenant_account_id=${f.a.account.id}`
 expect((await verify(f,'channel_otp',valid.code,undefined,valid.publicId)).body).toMatchObject({ok:false,error:{code:'ACCOUNT_OUTSIDE_PROOF'}})
})
it('LARK-AUTH-MFA-007: two channels cannot substitute for password plus MFA, and enrollment needs the bound channel',async()=>{
 const f=await fixture({method:'otp',channel:true,totp:false}),c=await challenge(f)
 expect((await verify(f,'channel_otp',c.code,undefined,c.publicId)).body).toMatchObject({ok:false,error:{code:'MFA_REQUIRED'}})
 const g=await fixture({totp:false}),d=await challenge(g)
 expect((await verify(g,'totp','123456')).body).toMatchObject({ok:false,error:{code:'MFA_REQUIRED'}})
 expect((await verify(g,'channel_otp',d.code,undefined,d.publicId)).body).toMatchObject({ok:true,data:{next_action:'ENROLL_MFA',action_context:{required_factors:['totp']}}})
})
it('LARK-AUTH-MFA-008: stale proof, another browser and restricted membership never invoke the vault',async()=>{
 const f=await fixture(),other=await service.browser()
 expect((await request({b:other},route,{flow_id:f.flow.public_id,method:'totp',value:'123456'})).body).toMatchObject({ok:false,error:{code:'FLOW_NOT_VISIBLE'}})
 await service.db.admin`UPDATE feishu_admin.tenant_account SET auth_version=2 WHERE id=${f.a.account.id}`
 expect((await verify(f,'totp','123456')).body).toMatchObject({ok:false,error:{code:'ACCOUNT_OUTSIDE_PROOF'}})
 await service.db.admin`UPDATE feishu_admin.tenant_account SET auth_version=1 WHERE id=${f.a.account.id}`;await service.db.admin`UPDATE feishu_admin.member SET account_status='frozen' WHERE id=${f.a.member.id}`
 expect((await verify(f,'totp','123456')).body).toMatchObject({ok:false,error:{code:'ACCOUNT_RESTRICTED'}});expect(reads).toHaveLength(0)
})
it('LARK-AUTH-MFA-009: audit failure rolls back the consumed step, flow state and idempotency receipt',async()=>{
 const f=await fixture(),code=totp(f.secret!),key=randomUUID(),db=service.db.admin
 await db.unsafe(`CREATE FUNCTION feishu_admin.test_mfa_audit_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.event_type='mfa.verified.totp' THEN RAISE EXCEPTION 'controlled audit failure'; END IF; RETURN NEW; END $$`)
 await db.unsafe(`CREATE TRIGGER test_mfa_audit_failure BEFORE INSERT ON feishu_admin.auth_event FOR EACH ROW EXECUTE FUNCTION feishu_admin.test_mfa_audit_failure()`)
 try{expect((await verify(f,'totp',code,key)).body.ok).toBe(false)
  expect((await db`SELECT last_used_step FROM feishu_admin.tenant_account_credential WHERE tenant_account_id=${f.a.account.id} AND kind='totp'`)[0]?.last_used_step).toBeNull()
  expect(await db`SELECT id FROM feishu_admin.auth_idempotency WHERE idempotency_key=${key}`).toHaveLength(0)
 }finally{await db.unsafe('DROP TRIGGER test_mfa_audit_failure ON feishu_admin.auth_event');await db.unsafe('DROP FUNCTION feishu_admin.test_mfa_audit_failure()')}
 expect((await verify(f,'totp',code,key)).body).toMatchObject({ok:true,data:{next_action:'COMPLETE'}})
})
it('LARK-AUTH-MFA-010: a mismatched vault tenant fails closed with no consumption or failure counter',async()=>{
 const f=await fixture();wrongTenant=true
 expect((await verify(f,'totp',totp(f.secret!))).body).toMatchObject({ok:false,error:{code:'RUNTIME_CONTEXT_INVALID'}})
 expect((await service.db.admin`SELECT last_used_step FROM feishu_admin.tenant_account_credential WHERE tenant_account_id=${f.a.account.id} AND kind='totp'`)[0]?.last_used_step).toBeNull()
 expect(await service.db.admin`SELECT id FROM feishu_admin.auth_event WHERE event_type='mfa.verification.failed'`).toHaveLength(0)
 expect(await service.db.admin`SELECT id FROM feishu_admin.auth_rate_limit_bucket`).toHaveLength(0)
})
it('LARK-AUTH-MFA-011: request and proof-generation changes conflict with the original idempotency key',async()=>{
 const f=await fixture(),key=randomUUID(),code=totp(f.secret!)
 expect((await verify(f,'totp',code,key)).body.ok).toBe(true)
 expect((await verify(f,'totp','different',key)).body).toMatchObject({ok:false,error:{code:'IDEMPOTENCY_CONFLICT'}})
 await service.db.admin`UPDATE feishu_admin.auth_flow SET proof_version=proof_version+1,mfa_at=NULL WHERE id=${f.flow.id}`
 expect((await verify(f,'totp',code,key)).body).toMatchObject({ok:false,error:{code:'IDEMPOTENCY_CONFLICT'}})
 expect(reads).toHaveLength(1)
})
it('LARK-AUTH-MFA-012: expired and exhausted channel challenges cannot create a factor receipt',async()=>{
 const f=await fixture({channel:true}),c=await challenge(f)
 await service.db.admin`UPDATE feishu_admin.auth_challenge SET expires_at=now()-interval '1 second' WHERE id=${c.id}`
 expect((await verify(f,'channel_otp',c.code,undefined,c.publicId)).body).toMatchObject({ok:false,error:{code:'CHALLENGE_EXPIRED'}})
 const d=await challenge(f)
 for(let i=0;i<5;i++)expect((await verify(f,'channel_otp','wrong',undefined,d.publicId)).body).toMatchObject({ok:false,error:{code:'INVALID_VERIFICATION'}})
 expect((await service.db.admin`SELECT attempts,status,consumed_at FROM feishu_admin.auth_challenge WHERE id=${d.id}`)[0]).toEqual({attempts:5,status:'exhausted',consumed_at:null})
 expect(await service.db.admin`SELECT id FROM feishu_admin.auth_event WHERE event_type='mfa.verified.channel'`).toHaveLength(0)
})
it('LARK-AUTH-MFA-013: a mismatched first-factor snapshot cannot be promoted and stricter challenge limits persist',async()=>{
 const f=await fixture();await service.db.admin`UPDATE feishu_admin.auth_flow_account SET proof_method='otp' WHERE flow_id=${f.flow.id}`
 expect((await verify(f,'totp',totp(f.secret!))).body).toMatchObject({ok:false,error:{code:'ACCOUNT_OUTSIDE_PROOF'}});expect(reads).toHaveLength(0)
 const g=await fixture({channel:true}),c=await challenge(g);await service.db.admin`UPDATE feishu_admin.auth_challenge SET max_attempts=2 WHERE id=${c.id}`
 for(let i=0;i<2;i++)expect((await verify(g,'channel_otp','wrong',undefined,c.publicId)).body).toMatchObject({ok:false,error:{code:'INVALID_VERIFICATION'}})
 expect((await service.db.admin`SELECT attempts,status FROM feishu_admin.auth_challenge WHERE id=${c.id}`)[0]).toEqual({attempts:2,status:'exhausted'})
 expect((await verify(g,'channel_otp',c.code,undefined,c.publicId)).body).toMatchObject({ok:false,error:{code:'INVALID_VERIFICATION'}})
})

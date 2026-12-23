import { expectRoleDenied, workerQuery } from '../helpers/lark-role-probe'
import { openWorkerDatabase, workerJobStore, type WorkerDatabase } from '../../server/utils/lark/worker'
import { createCipheriv, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import postgres from 'postgres'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest'
import { authService } from '../helpers/lark-auth'
import { auditedFetch as fetch, recordLarkEvidence } from '../helpers/lark-evidence'
import { authWorker } from '../helpers/lark-auth-worker'
import { PersistentJobStore } from '../../server/utils/lark/job-store'

let service:Awaited<ReturnType<typeof authService>>,sql: WorkerDatabase
const routes={start:'2325a201-b014-52e2-8f63-375a425ecca6',confirm:'06c2a9da-61bc-565e-b729-12759c0b55bc',cancel:'2709b5b3-e1e6-5eb6-9afa-fccff8bf7a42',ack:'3196b223-4155-5c98-8f98-fbdd33afb972',regenerate:'0a603c76-5af7-5185-be31-36062f6c1cd3',select:'0a2335cc-a256-5a4a-a492-511d6cd5ebe9'}
const vault=new Map<string,{tenant:string,secret:Buffer}>(),tombstones=new Set<string>(),calls:{path:string,key:string,body:any}[]=[],saved:Record<string,string|undefined>={},recoveryKey=randomBytes(32)
let mode='ok',hook:((path:string,body:any)=>Promise<void>)|undefined
function base32(bytes:Buffer){let bits=0,value=0,out='';for(const byte of bytes){value=(value<<8)|byte;bits+=8;while(bits>=5){bits-=5;out+='ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'[(value>>>bits)&31]}}return out}
function totp(secret:Buffer,step=Math.floor(Date.now()/30000)){const c=Buffer.alloc(8);c.writeBigUInt64BE(BigInt(step));const h=createHmac('sha1',secret).update(c).digest(),o=h[19]!&15;return((h.readUInt32BE(o)&0x7fffffff)%1000000).toString().padStart(6,'0')}
const provider=createServer(async(req,res)=>{
 try{
  let raw='';for await(const part of req)raw+=part;const body=JSON.parse(raw),path=req.url!;calls.push({path,key:String(req.headers['idempotency-key']),body})
  if(req.headers.authorization!=='Bearer controlled-vault'){res.writeHead(403);res.end('{}');return}
  if(hook)await hook(path,body)
  if(mode==='unavailable'){res.writeHead(503);res.end('{}');return}
  let status=200,response:unknown
  if(path==='/create'){
   if(tombstones.has(body.reference)||vault.has(body.reference)||new Date(body.expires_at).getTime()<=Date.now()){res.writeHead(409);res.end('{}');return}
   const secret=randomBytes(20);vault.set(body.reference,{tenant:body.tenant_id,secret});status=201
   response={reference:body.reference,tenant_id:body.tenant_id,created:true,otpauth_uri:`otpauth://totp/Mokelay:${body.account_label}?secret=${base32(secret)}&issuer=Mokelay&algorithm=SHA1&digits=6&period=30`}
  }else if(path==='/resolve'){
   const entry=vault.get(body.reference);if(!entry||entry.tenant!==body.tenant_id){res.writeHead(404);res.end('{}');return}
   response={reference:body.reference,tenant_id:body.tenant_id,secret_base64:entry.secret.toString('base64')}
  }else{
   const entry=vault.get(body.reference);if(entry&&entry.tenant!==body.tenant_id){res.writeHead(403);res.end('{}');return}
   tombstones.add(body.reference);vault.delete(body.reference);response={reference:body.reference,tenant_id:body.tenant_id,deleted:true}
  }
  res.writeHead(status,{'content-type':'application/json'});res.end(JSON.stringify(mode==='malformed'?{accepted:true}:response))
 }catch{res.writeHead(500);res.end('{}')}
})
beforeAll(async()=>{
 await new Promise<void>(done=>provider.listen(0,'127.0.0.1',done));const base=`http://127.0.0.1:${(provider.address() as {port:number}).port}`
 const env={LARK_AUTH_SESSION_KEY_B64:randomBytes(32).toString('base64'),LARK_AUTH_IDENTIFIER_KEY_B64:randomBytes(32).toString('base64'),LARK_AUTH_DELIVERY_KEY_B64:randomBytes(32).toString('base64'),LARK_AUTH_LOOKUP_KEY_B64:randomBytes(32).toString('base64'),LARK_AUTH_RECOVERY_KEY_B64:recoveryKey.toString('base64'),LARK_AUTH_VAULT_CREATE_URL:base+'/create',LARK_AUTH_VAULT_RESOLVE_URL:base+'/resolve',LARK_AUTH_VAULT_DELETE_URL:base+'/delete',LARK_AUTH_VAULT_API_TOKEN:'controlled-vault'}
 for(const[k,v]of Object.entries(env)){saved[k]=process.env[k];process.env[k]=v}
 service=await authService();sql=await openWorkerDatabase(service.db.workerUrl, 4);await service.application.snapshot()
},120_000)
beforeEach(async()=>{vault.clear();tombstones.clear();calls.length=0;mode='ok';hook=undefined;await service.db.admin`TRUNCATE feishu_admin.tenant,feishu_admin.browser_session,feishu_admin.login_identifier,feishu_admin.auth_event,feishu_admin.auth_idempotency,feishu_admin.platform_job,feishu_admin.platform_consumer_receipt CASCADE`})
afterEach(async()=>{if(service)recordLarkEvidence('database',{accounts:await service.db.admin`SELECT public_id,auth_version,mfa_enabled,recovery_batch_id,recovery_codes_acknowledged_at FROM feishu_admin.tenant_account ORDER BY id`,credentials:await service.db.admin`SELECT public_id,kind,status,last_used_step,expires_at FROM feishu_admin.tenant_account_credential ORDER BY id`,batches:await service.db.admin`SELECT batch_id,count(*)::int AS n,count(consumed_at)::int AS consumed,count(revoked_at)::int AS revoked FROM feishu_admin.mfa_recovery_code GROUP BY batch_id`,jobs:await service.db.admin`SELECT public_id,kind,state,attempts,last_error_code FROM feishu_admin.platform_job ORDER BY id`,audit:await service.db.admin`SELECT event_type,outcome FROM feishu_admin.auth_event ORDER BY id`})})
afterAll(async()=>{if(sql)await sql.end();if(service)await service.close();provider.closeAllConnections();await new Promise<void>(done=>provider.close(()=>done()));for(const[k,v]of Object.entries(saved))if(v===undefined)delete process.env[k];else process.env[k]=v})
async function post(f:{b:Awaited<ReturnType<typeof service.browser>>},operation:keyof typeof routes,body:unknown,key:string=randomUUID(),headers:Record<string,string>={}){
 const response=await fetch(service.base+'/api/lark/'+routes[operation],{method:'POST',headers:{'content-type':'application/json',cookie:f.b.cookie,origin:service.base,'x-csrf-token':f.b.csrf,'idempotency-key':key,...headers},body:JSON.stringify(body)});return{response,body:await response.json()}
}
async function fixture(source=false){
 const b=await service.browser(),a=await service.account(b),db=service.db.admin
 const[i]=await db`INSERT INTO feishu_admin.login_identifier(kind,issuer,normalized_hmac,ciphertext,key_ref) VALUES ('email','email:exact-local',${randomUUID()},${Buffer.from('fixture')},'lark.auth.identifier') RETURNING id`
 const[f]=await db`INSERT INTO feishu_admin.auth_flow(browser_session_id,intent,return_path,expires_at,first_factor_method,first_factor_at,proved_identifier_id,state,next_action,source_context_id,target_account_id,target_tenant_id) VALUES (${b.id},${source?'mfa_enroll':'login'},'/',now()+interval '10 minutes','password',now(),${i!.id},'account_selected','ENROLL_MFA',${source?a.session.public_id:null},${a.account.id},${a.tenant.id}) RETURNING id,public_id`
 await db`INSERT INTO feishu_admin.tenant_account_identifier(tenant_id,tenant_account_id,identifier_id,verified_at,bound_at,verification_flow_id) VALUES (${a.tenant.id},${a.account.id},${i!.id},now(),now(),${f!.id})`
 await db`INSERT INTO feishu_admin.auth_flow_account(flow_id,target_tenant_id,target_account_id,proof_method,auth_version,verified_at,expires_at) VALUES (${f!.id},${a.tenant.id},${a.account.id},'password',1,now(),now()+interval '5 minutes')`
 await db`INSERT INTO feishu_admin.tenant_account_credential(tenant_id,tenant_account_id,kind,credential_key,status,verifier,enabled_at) VALUES (${a.tenant.id},${a.account.id},'password',${randomUUID()},'enabled','fixture-first-proof',now())`
 await db`INSERT INTO feishu_admin.auth_challenge(flow_id,identifier_id,purpose,code_digest,key_ref,status,sent_at,resend_after,expires_at,consumed_at) VALUES (${f!.id},${i!.id},${source?'mfa_enroll':'login'},'fixture','lark.auth.otp','consumed',now(),now()+interval '60 seconds',now()+interval '5 minutes',now())`
 await db`UPDATE feishu_admin.tenant_account SET mfa_enabled=${!source} WHERE id=${a.account.id}`
 return{b,a,flow:f!,identifier:i!,headers:(source?{cookie:a.cookie,'x-account-context':a.session.public_id as string}:{}) as Record<string,string>}
}
type Fixture=Awaited<ReturnType<typeof fixture>>
async function start(f:Fixture,key?:string){const r=await post(f,'start',{flow_id:f.flow.public_id},key,f.headers);expect(r.body,JSON.stringify(r.body)).toMatchObject({ok:true,data:{otpauth_uri:expect.any(String)}});const ref='vault://lark/auth/totp/'+r.body.data.enrollment_id;return{...r.body.data,ref,secret:vault.get(ref)!.secret}}
async function confirm(f:Fixture,e:Awaited<ReturnType<typeof start>>,step=Math.floor(Date.now()/30000),key?:string){return await post(f,'confirm',{flow_id:f.flow.public_id,enrollment_id:e.enrollment_id,totp_code:totp(e.secret,step)},key,f.headers)}
function worker(recordRaw=true){const events:any[]=[];const instance=authWorker('auth.vault_cleanup', sql,'vault-cleanup-test',service.application.snapshot,service.application.runtime,e=>{events.push(e);if(recordRaw)recordLarkEvidence('worker',e)});return{instance,events}}
async function pendingCleanup(f:Fixture,enrollmentId:string){
 const rows=await service.db.admin`SELECT public_id,state,available_at,payload FROM feishu_admin.platform_job
   WHERE kind='auth.vault_cleanup' AND tenant_id=${f.a.tenant.id} AND payload->>'credential_id'=${enrollmentId}`
 expect(rows).toEqual([expect.objectContaining({public_id:expect.any(String),state:'pending',payload:{credential_id:enrollmentId}})])
 return rows[0]!
}
async function reservedCleanup(f:Fixture,enrollmentId:string){
 const job=await pendingCleanup(f,enrollmentId)
 const [factor]=await service.db.admin`SELECT status,expires_at FROM feishu_admin.tenant_account_credential
   WHERE public_id=${enrollmentId} AND tenant_account_id=${f.a.account.id} AND enrollment_flow_id=${f.flow.id} AND expires_at>now()`
 expect(factor).toEqual({status:'pending',expires_at:job.available_at})
 return job.public_id as string
}
async function verifyCleanup(event:unknown,producer:'MFA_ENROLL_START'|'MFA_ENROLL_CONFIRM',jobId:string,enrollmentId:string,outcome:'expired'|'enabled_skipped'|'replaced'){
 const db=service.db.admin,jobKind='auth.vault_cleanup'
 expect(event).toMatchObject({event:'completed',kind:jobKind,jobId})
 const jobs=await db`SELECT public_id,kind,state,finished_at,lease_owner,lease_token,lease_until FROM feishu_admin.platform_job
   WHERE public_id=${jobId} AND kind=${jobKind} AND payload->>'credential_id'=${enrollmentId}`
 expect(jobs).toEqual([{public_id:jobId,kind:jobKind,state:'succeeded',finished_at:expect.any(Date),lease_owner:null,lease_token:null,lease_until:null}])
 const receipts=await db`SELECT consumer,source_event_id,result_hash FROM feishu_admin.platform_consumer_receipt
   WHERE consumer=${jobKind} AND source_event_id LIKE ${jobId+':%'}`
 expect(receipts).toEqual([{consumer:jobKind,source_event_id:expect.stringMatching(new RegExp('^'+jobId+':[a-f0-9-]{36}$')),result_hash:expect.stringMatching(/^[a-f0-9]{64}$/)}])
 const [factor]=await db`SELECT status,revoked_at FROM feishu_admin.tenant_account_credential WHERE public_id=${enrollmentId} AND kind='totp'`
 expect(factor).toEqual(outcome==='enabled_skipped'?{status:'enabled',revoked_at:null}:{status:'revoked',revoked_at:expect.any(Date)})
 recordLarkEvidence('database',{producer,jobKind,jobs,receipts,enrollment_id:enrollmentId,outcome,factor})
 recordLarkEvidence('worker',{...(event as object),producer,state:jobs[0]!.state,runtime:'HTTP + in-process Worker',outcome})
}
it('LARK-AUTH-ENROLL-001: reserve before vault I/O, disclose seed once, atomically enable and acknowledge ten hashed codes',async()=>{
 const f=await fixture(),key=randomUUID();hook=async(path,body)=>{if(path==='/create'){expect(await service.db.admin`SELECT id FROM feishu_admin.platform_job WHERE kind='auth.vault_cleanup'`).toHaveLength(1);await service.db.admin.begin(async tx=>{await tx`SET LOCAL lock_timeout='100ms'`;await tx`SELECT id FROM feishu_admin.tenant_account WHERE id=${f.a.account.id} FOR UPDATE NOWAIT`})}}
 const e=await start(f,key);expect((await post(f,'start',{flow_id:f.flow.public_id},key)).body).toMatchObject({ok:true,data:{enrollment_id:e.enrollment_id,otpauth_uri:null}});expect(calls.filter(c=>c.path==='/create')).toHaveLength(1)
 const reply=await confirm(f,e);expect(reply.body,JSON.stringify(reply.body)).toMatchObject({ok:true,data:{codes:expect.any(Array),requires_acknowledgement:true}});const data=reply.body.data;expect(data.codes).toHaveLength(10);expect(new Set(data.codes).size).toBe(10);expect(reply.response.headers.get('set-cookie')).toBeNull()
 const rows=await service.db.admin`SELECT code_hash,revoked_at,consumed_at FROM feishu_admin.mfa_recovery_code WHERE tenant_account_id=${f.a.account.id}`;expect(rows).toHaveLength(10)
 for(const code of data.codes){expect(rows.map(r=>r.code_hash)).toContain(createHmac('sha256',recoveryKey).update(`auth.recovery.v1:${f.a.account.public_id}:${data.batch_id}:${code}`).digest('base64url'));expect(JSON.stringify(rows)).not.toContain(code)}
 expect((await service.db.admin`SELECT auth_version FROM feishu_admin.tenant_account WHERE id=${f.a.account.id}`)[0]?.auth_version).toBe('2')
 expect((await post(f,'ack',{flow_id:f.flow.public_id,batch_id:data.batch_id,saved:true})).body).toMatchObject({ok:true,data:{next_action:'COMPLETE'}})
 expect((await post(f,'cancel',{flow_id:f.flow.public_id,enrollment_id:e.enrollment_id})).body).toMatchObject({ok:false,error:{code:'INVALID_ENROLLMENT_STATE'}})
})
it('LARK-AUTH-ENROLL-002: concurrent confirms yield one code response; replay exposes only the batch reference',async()=>{
 const f=await fixture(),e=await start(f),key=randomUUID(),step=Math.floor(Date.now()/30000)
 const results=await Promise.all([confirm(f,e,step,key),confirm(f,e,step,key),confirm(f,e,step,key)])
 expect(results.filter(r=>r.body.ok)).toHaveLength(1)
 for(const r of results.filter(r=>!r.body.ok))expect(r.body).toMatchObject({ok:false,error:{code:'ONE_TIME_RESULT_UNAVAILABLE',details:{batch_id:results.find(r=>r.body.ok)!.body.data.batch_id}}})
 expect(await service.db.admin`SELECT id FROM feishu_admin.mfa_recovery_code`).toHaveLength(10)
 expect((await post(f,'confirm',{flow_id:f.flow.public_id,enrollment_id:e.enrollment_id,totp_code:'changed'},key)).body).toMatchObject({ok:false,error:{code:'IDEMPOTENCY_CONFLICT'}})
})
it('LARK-AUTH-ENROLL-003: lost codes regenerate only with a new TOTP step; old batch and acknowledged flows are rejected',async()=>{
 // Use the current step, then the allowed next step. Starting at the previous
 // step races the wall-clock boundary and can expire before the first request.
 const f=await fixture(),e=await start(f),step=Math.floor(Date.now()/30000),first=await confirm(f,e,step);expect(first.body,JSON.stringify(first.body)).toMatchObject({ok:true})
 const req=(code:string,key?:string)=>post(f,'regenerate',{flow_id:f.flow.public_id,totp_code:code},key)
 expect((await req(totp(e.secret,step))).body).toMatchObject({ok:false,error:{code:'FACTOR_REPLAYED'}})
 const key=randomUUID(),code=totp(e.secret,step+1),second=await req(code,key);expect(second.body,JSON.stringify(second.body)).toMatchObject({ok:true,data:{codes:expect.any(Array)}})
 expect((await req(code,key)).body).toMatchObject({ok:false,error:{code:'ONE_TIME_RESULT_UNAVAILABLE'}})
 expect((await service.db.admin`SELECT count(*)::int AS n FROM feishu_admin.mfa_recovery_code WHERE batch_id=${first.body.data.batch_id} AND revoked_at IS NOT NULL`)[0]?.n).toBe(10)
 expect((await post(f,'ack',{flow_id:f.flow.public_id,batch_id:first.body.data.batch_id,saved:true})).body).toMatchObject({ok:false,error:{code:'RECOVERY_BATCH_STALE'}})
 const ack={flow_id:f.flow.public_id,batch_id:second.body.data.batch_id,saved:true};expect((await post(f,'ack',ack)).body.ok).toBe(true);expect((await post(f,'ack',ack)).body.ok).toBe(true)
 expect((await req(totp(e.secret,step+2))).body).toMatchObject({ok:false,error:{code:'INVALID_FLOW_STATE'}})
})
it('LARK-AUTH-ENROLL-004: source session expires after security epoch, exact continuation can acknowledge but cannot change selection',async()=>{
 const f=await fixture(true),e=await start(f),r=await confirm(f,e);expect(r.body,JSON.stringify(r.body)).toMatchObject({ok:true})
 const body={flow_id:f.flow.public_id,batch_id:r.body.data.batch_id,saved:true}
 expect((await post(f,'ack',body,undefined,f.headers)).body).toMatchObject({ok:false,error:{code:'UNAUTHENTICATED'}})
 expect((await post(f,'ack',body)).body).toMatchObject({ok:true,data:{next_action:'COMPLETE'}})
 expect((await post(f,'select',{flow_id:f.flow.public_id,account_id:f.a.account.public_id})).body).toMatchObject({ok:false,error:{code:'UNAUTHENTICATED'}})
 expect((await service.db.admin`SELECT auth_version FROM feishu_admin.login_session WHERE id=${f.a.session.id}`)[0]?.auth_version).toBe('1')
})
it('LARK-AUTH-ENROLL-005: cancellation queues cleanup, retries provider failure and uses restricted Worker credentials',async()=>{
 const f=await fixture(),e=await start(f),key=randomUUID();for(let i=0;i<2;i++)expect((await post(f,'cancel',{flow_id:f.flow.public_id,enrollment_id:e.enrollment_id},key)).body).toMatchObject({ok:true,data:{result:'completed'}})
 expect(await service.db.admin`SELECT id FROM feishu_admin.platform_job WHERE kind='auth.vault_cleanup'`).toHaveLength(2)
 const w=worker();mode='unavailable';expect(await w.instance.runOnce()).toBe(true);expect(w.events.at(-1)).toMatchObject({event:'retry_scheduled'});expect(vault.has(e.ref)).toBe(true)
 await service.db.admin`UPDATE feishu_admin.platform_job SET available_at=now() WHERE kind='auth.vault_cleanup' AND attempts=1`;mode='ok';await w.instance.runOnce();expect(w.events.at(-1)).toMatchObject({event:'completed'});expect(vault.has(e.ref)).toBe(false);expect(tombstones.has(e.ref)).toBe(true)
 await expectRoleDenied(workerQuery(sql, 'SELECT verifier FROM feishu_admin.tenant_account_credential'))
})
it('LARK-AUTH-ENROLL-006: expiry cleanup destroys only pending secrets and skips an enabled enrollment',async()=>{
 const f=await fixture(),e=await start(f),jobId=await reservedCleanup(f,e.enrollment_id),db=service.db.admin
 await db`UPDATE feishu_admin.tenant_account_credential SET expires_at=now()-interval '1 second' WHERE public_id=${e.enrollment_id}`
 await db`UPDATE feishu_admin.platform_job SET available_at=now() WHERE public_id=${jobId}`
 const w=worker(false);expect(await w.instance.runOnce()).toBe(true);expect(w.events.at(-1),JSON.stringify(w.events)).toMatchObject({event:'completed'});expect(vault.has(e.ref)).toBe(false)
 expect(tombstones.has(e.ref)).toBe(true)
 await verifyCleanup(w.events.at(-1),'MFA_ENROLL_START',jobId,e.enrollment_id,'expired')
 const g=await fixture(),n=await start(g),enabledJob=await reservedCleanup(g,n.enrollment_id)
 expect((await confirm(g,n)).body.ok).toBe(true)
 // A first enrollment keeps its original deadline job. Activation must not enqueue another deletion.
 expect((await pendingCleanup(g,n.enrollment_id)).public_id).toBe(enabledJob)
 await db`UPDATE feishu_admin.platform_job SET available_at=now() WHERE public_id=${enabledJob}`
 expect(await w.instance.runOnce()).toBe(true);expect(w.events.at(-1)).toMatchObject({event:'completed'});expect(vault.has(n.ref)).toBe(true)
 expect(calls.filter(c=>c.path==='/delete'&&c.body.reference===n.ref)).toHaveLength(0)
 await verifyCleanup(w.events.at(-1),'MFA_ENROLL_START',enabledJob,n.enrollment_id,'enabled_skipped')
})
it('LARK-AUTH-ENROLL-007: bound channel, current proof, browser ownership and tenant membership are checked before vault create',async()=>{
 const f=await fixture();await service.db.admin`UPDATE feishu_admin.auth_challenge SET consumed_at=now()-interval '6 minutes' WHERE flow_id=${f.flow.id}`
 expect((await post(f,'start',{flow_id:f.flow.public_id})).body).toMatchObject({ok:false,error:{code:'MFA_REQUIRED'}})
 await service.db.admin`UPDATE feishu_admin.auth_challenge SET consumed_at=now() WHERE flow_id=${f.flow.id}`
 const foreign=await service.browser();expect((await post({b:foreign},'start',{flow_id:f.flow.public_id})).body).toMatchObject({ok:false,error:{code:'FLOW_NOT_VISIBLE'}})
 await service.db.admin`UPDATE feishu_admin.member SET account_status='frozen' WHERE id=${f.a.member.id}`;expect((await post(f,'start',{flow_id:f.flow.public_id})).body).toMatchObject({ok:false,error:{code:'ACCOUNT_RESTRICTED'}});expect(calls).toHaveLength(0)
})
it('LARK-AUTH-ENROLL-008: invalid confirmation failures persist once per key and share the account-source cooldown',async()=>{
 const f=await fixture(),e=await start(f),key=randomUUID(),body={flow_id:f.flow.public_id,enrollment_id:e.enrollment_id,totp_code:'invalid'}
 for(let i=0;i<2;i++)expect((await post(f,'confirm',body,key)).body).toMatchObject({ok:false,error:{code:'INVALID_VERIFICATION'}})
 expect(await service.db.admin`SELECT id FROM feishu_admin.auth_event WHERE event_type='mfa.verification.failed'`).toHaveLength(1)
 for(let i=0;i<4;i++)expect((await post(f,'confirm',body)).body).toMatchObject({ok:false,error:{code:'INVALID_VERIFICATION'}})
 expect((await confirm(f,e)).body).toMatchObject({ok:false,error:{code:'SOURCE_COOLDOWN'}})
 expect((await service.db.admin`SELECT status FROM feishu_admin.tenant_account_credential WHERE public_id=${e.enrollment_id}`)[0]?.status).toBe('pending');expect(await service.db.admin`SELECT id FROM feishu_admin.mfa_recovery_code`).toHaveLength(0)
})
it('LARK-AUTH-ENROLL-009: expiry during vault verification and proof generation changes cannot activate a seed',async()=>{
 const f=await fixture(),e=await start(f)
 // Cross the expiry boundary while the provider waits and the row stays locked.
 hook=async(path)=>{if(path==='/resolve')await new Promise(done=>setTimeout(done,130))}
 await service.db.admin`UPDATE feishu_admin.tenant_account_credential SET expires_at=clock_timestamp()+interval '120 milliseconds' WHERE public_id=${e.enrollment_id}`
 expect((await confirm(f,e)).body).toMatchObject({ok:false,error:{code:'ENROLLMENT_EXPIRED'}});hook=undefined
 const g=await fixture(),n=await start(g);await service.db.admin`UPDATE feishu_admin.tenant_account SET auth_version=auth_version+1 WHERE id=${g.a.account.id}`
 expect((await confirm(g,n)).body).toMatchObject({ok:false,error:{code:'ACCOUNT_OUTSIDE_PROOF'}})
 expect(await service.db.admin`SELECT id FROM feishu_admin.mfa_recovery_code`).toHaveLength(0)
})
it('LARK-AUTH-ENROLL-010: audit failure rolls back activation, account epoch and recovery hashes',async()=>{
 const f=await fixture(),e=await start(f),key=randomUUID(),db=service.db.admin
 await db.unsafe(`CREATE FUNCTION feishu_admin.test_enrollment_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.event_type='mfa.recovery.created' THEN RAISE EXCEPTION 'controlled audit failure'; END IF; RETURN NEW; END $$`)
 await db.unsafe(`CREATE TRIGGER test_enrollment_failure BEFORE INSERT ON feishu_admin.auth_event FOR EACH ROW EXECUTE FUNCTION feishu_admin.test_enrollment_failure()`)
 try{expect((await confirm(f,e,Math.floor(Date.now()/30000),key)).body.ok).toBe(false)
  expect((await db`SELECT status,last_used_step FROM feishu_admin.tenant_account_credential WHERE public_id=${e.enrollment_id}`)[0]).toEqual({status:'pending',last_used_step:null})
  expect((await db`SELECT auth_version FROM feishu_admin.tenant_account WHERE id=${f.a.account.id}`)[0]?.auth_version).toBe('1');expect(await db`SELECT id FROM feishu_admin.mfa_recovery_code`).toHaveLength(0);expect(await db`SELECT id FROM feishu_admin.auth_idempotency WHERE idempotency_key=${key}`).toHaveLength(0)
 }finally{await db.unsafe('DROP TRIGGER test_enrollment_failure ON feishu_admin.auth_event');await db.unsafe('DROP FUNCTION feishu_admin.test_enrollment_failure()')}
 expect((await confirm(f,e,Math.floor(Date.now()/30000),key)).body.ok).toBe(true)
})
it('LARK-AUTH-ENROLL-011: rebind requires the old factor and preserves it until the new factor commits',async()=>{
 const f=await fixture(),ref='vault://lark/auth/totp/'+randomUUID(),secret=randomBytes(20);vault.set(ref,{tenant:f.a.tenant.id,secret})
 await service.db.admin`INSERT INTO feishu_admin.tenant_account_credential(tenant_id,tenant_account_id,kind,credential_key,status,secret_ref,enabled_at) VALUES (${f.a.tenant.id},${f.a.account.id},'totp',${randomUUID()},'enabled',${ref},now())`
 expect((await post(f,'start',{flow_id:f.flow.public_id})).body).toMatchObject({ok:false,error:{code:'MFA_REQUIRED'}})
 const proof=await fetch(service.base+'/api/lark/37fbcb7c-d585-5d9a-9f56-2504f92495af',{method:'POST',headers:{'content-type':'application/json',cookie:f.b.cookie,origin:service.base,'x-csrf-token':f.b.csrf,'idempotency-key':randomUUID()},body:JSON.stringify({flow_id:f.flow.public_id,method:'totp',value:totp(secret)})});expect(await proof.json()).toMatchObject({ok:true})
 const e=await start(f);expect((await service.db.admin`SELECT status FROM feishu_admin.tenant_account_credential WHERE secret_ref=${ref}`)[0]?.status).toBe('enabled')
 const db=service.db.admin,originalDeadlineJob=await reservedCleanup(f,e.enrollment_id)
 const [previous]=await db`SELECT public_id FROM feishu_admin.tenant_account_credential WHERE secret_ref=${ref} AND tenant_account_id=${f.a.account.id}`
 const oldId=previous!.public_id
 expect(await db`SELECT id FROM feishu_admin.platform_job WHERE kind='auth.vault_cleanup' AND payload->>'credential_id'=${oldId}`).toHaveLength(0)
 expect((await confirm(f,e)).body.ok).toBe(true);expect((await service.db.admin`SELECT status FROM feishu_admin.tenant_account_credential WHERE secret_ref=${ref}`)[0]?.status).toBe('revoked')
 const oldJob=await pendingCleanup(f,oldId)
 expect(oldJob.public_id).not.toBe(originalDeadlineJob)
 const w=worker(false);expect(await w.instance.runOnce()).toBe(true);expect(w.events.at(-1)).toMatchObject({event:'completed'});expect(vault.has(ref)).toBe(false);expect(vault.has(e.ref)).toBe(true)
 expect((await pendingCleanup(f,e.enrollment_id)).public_id).toBe(originalDeadlineJob)
 expect(await db`SELECT status FROM feishu_admin.tenant_account_credential WHERE public_id=${e.enrollment_id}`).toEqual([{status:'enabled'}])
 await verifyCleanup(w.events.at(-1),'MFA_ENROLL_CONFIRM',oldJob.public_id,oldId,'replaced')
})
it('LARK-AUTH-ENROLL-012: cancellation racing an in-flight create leaves a tombstone and no disclosed or orphaned seed',async()=>{
 const f=await fixture(),w=worker();hook=async(path,body)=>{if(path==='/create'){
  const enrollment_id=body.reference.split('/').at(-1)
  expect((await post(f,'cancel',{flow_id:f.flow.public_id,enrollment_id})).body).toMatchObject({ok:true})
  await w.instance.runOnce();expect(w.events.at(-1)).toMatchObject({event:'completed'})
 }}
 expect((await post(f,'start',{flow_id:f.flow.public_id})).body).toMatchObject({ok:false,error:{code:'VAULT_UNAVAILABLE'}})
 expect(vault.size).toBe(0);expect(tombstones.size).toBe(1);expect((await service.db.admin`SELECT status FROM feishu_admin.tenant_account_credential WHERE kind='totp'`)[0]?.status).toBe('revoked')
})
it('LARK-AUTH-ENROLL-013: cleanup lease loss rejects the old database commit, a new claim repeats tombstoned deletion safely',async()=>{
 const f=await fixture(),e=await start(f);await post(f,'cancel',{flow_id:f.flow.public_id,enrollment_id:e.enrollment_id});const w=worker()
 let claimed:Awaited<ReturnType<PersistentJobStore['claim']>>
 hook=async(path)=>{if(path==='/delete'){
  await service.db.admin`UPDATE feishu_admin.platform_job SET lease_until=clock_timestamp()-interval '1 second' WHERE kind='auth.vault_cleanup' AND state='running'`
  claimed=await workerJobStore(sql,'new-vault-worker').claim('auth.vault_cleanup');expect(claimed).toBeTruthy()
 }}
 await w.instance.runOnce();expect(w.events.at(-1)).toMatchObject({event:'lease_lost'});expect(vault.has(e.ref)).toBe(false)
 expect(await service.db.admin`SELECT id FROM feishu_admin.auth_event WHERE event_type='mfa.vault.deleted'`).toHaveLength(0)
 hook=undefined;await service.db.admin`UPDATE feishu_admin.platform_job SET lease_until=clock_timestamp()-interval '1 second' WHERE kind='auth.vault_cleanup' AND state='running'`
 await w.instance.runOnce();expect(w.events.at(-1)).toMatchObject({event:'completed'});expect(await service.db.admin`SELECT id FROM feishu_admin.auth_event WHERE event_type='mfa.vault.deleted'`).toHaveLength(1)
 const deletes=calls.filter(c=>c.path==='/delete');expect(deletes).toHaveLength(2);expect(deletes[0]!.key).toBe(deletes[1]!.key)
})
it('LARK-AUTH-ENROLL-014: a copied batch, replaced proof generation and saved=false never authorize confirmation',async()=>{
 const f=await fixture(),e=await start(f),r=await confirm(f,e);expect(r.body.ok).toBe(true);const batch=r.body.data.batch_id,g=await fixture()
 expect((await post(g,'ack',{flow_id:g.flow.public_id,batch_id:batch,saved:true})).body).toMatchObject({ok:false,error:{code:'RECOVERY_BATCH_STALE'}})
 expect((await post(f,'ack',{flow_id:f.flow.public_id,batch_id:batch,saved:false})).body).toMatchObject({ok:false,error:{code:'INVALID_ARGUMENT'}})
 await service.db.admin`UPDATE feishu_admin.auth_flow SET proof_version=proof_version+1 WHERE id=${f.flow.id}`
 expect((await post(f,'ack',{flow_id:f.flow.public_id,batch_id:batch,saved:true})).body).toMatchObject({ok:false,error:{code:'PROOF_STALE'}})
 expect((await service.db.admin`SELECT recovery_codes_acknowledged_at FROM feishu_admin.tenant_account WHERE id=${f.a.account.id}`)[0]?.recovery_codes_acknowledged_at).toBeNull()
})

it('LARK-AUTH-ENROLL-015: acknowledged enrollment signs a strong new session while the original security epoch stays revoked',async()=>{
 const f=await fixture(true),e=await start(f),confirmed=await confirm(f,e);expect(confirmed.body).toMatchObject({ok:true})
 expect((await post(f,'ack',{flow_id:f.flow.public_id,batch_id:confirmed.body.data.batch_id,saved:true})).body).toMatchObject({ok:true,data:{next_action:'COMPLETE'}})
 const digest=(await service.db.admin`SELECT normalized_hmac FROM feishu_admin.login_identifier WHERE id=${f.identifier.id}`)[0]!.normalized_hmac,nonce=randomBytes(12),cipher=createCipheriv('aes-256-gcm',Buffer.from(process.env.LARK_AUTH_IDENTIFIER_KEY_B64!,'base64'),nonce)
 cipher.setAAD(Buffer.from('auth.identifier.v1:'+digest));const bytes=Buffer.concat([cipher.update('enrollment@example.test'),cipher.final()]);const ciphertext=Buffer.from('v1.'+Buffer.concat([nonce,cipher.getAuthTag(),bytes]).toString('base64url'))
 await service.db.admin`UPDATE feishu_admin.login_identifier SET ciphertext=${ciphertext} WHERE id=${f.identifier.id}`
 const manifest=JSON.parse(await (await import('node:fs/promises')).readFile('server/assets/lark/manifest.json','utf8')),route=manifest.http.find((x:any)=>x.origin.operationId==='AUTH_COMPLETE').path
 const response=await fetch(service.base+route,{method:'POST',headers:{'content-type':'application/json',cookie:f.b.cookie,origin:service.base,'x-csrf-token':f.b.csrf,'idempotency-key':randomUUID()},body:JSON.stringify({flow_id:f.flow.public_id})}),body=await response.json()
 expect(body,JSON.stringify(body)).toMatchObject({ok:true,data:{auth_level:'mfa',account_id:f.a.account.public_id,mfa_at:expect.any(String)}})
 expect(body.data.context_id).not.toBe(f.a.session.public_id);expect(response.headers.get('set-cookie')).toContain('__Host-auth_'+body.data.context_id+'=')
 expect((await service.db.admin`SELECT auth_version,revoked_reason FROM feishu_admin.login_session WHERE id=${f.a.session.id}`)[0]).toEqual({auth_version:'1',revoked_reason:'expired_or_obsolete'})
 expect((await service.db.admin`SELECT auth_version,auth_method FROM feishu_admin.login_session WHERE public_id=${body.data.context_id}`)[0]).toEqual({auth_version:'2',auth_method:'password+totp'})
})
it('LARK-AUTH-ENROLL-016: browser resume after enrollment uses only the exact new epoch and batch continuation without reviving the old session',async()=>{
 const f=await fixture(true),e=await start(f),confirmed=await confirm(f,e);expect(confirmed.body).toMatchObject({ok:true})
 const manifest=JSON.parse(await (await import('node:fs/promises')).readFile('server/assets/lark/manifest.json','utf8')),route=manifest.http.find((x:any)=>x.origin.operationId==='AUTH_FLOW_GET').path
 const resume=async()=>{const response=await fetch(service.base+route+'?flow_id='+f.flow.public_id,{headers:{cookie:f.b.cookie}});expect(response.headers.get('set-cookie')).toBeNull();return response.json()}
 expect(await resume()).toMatchObject({ok:true,data:{next_action:'ACK_RECOVERY_CODES',action_context:{recovery_batch_id:confirmed.body.data.batch_id}}})
 expect((await service.db.admin`SELECT auth_version FROM feishu_admin.login_session WHERE id=${f.a.session.id}`)[0]?.auth_version).toBe('1')
 expect((await post(f,'ack',{flow_id:f.flow.public_id,batch_id:confirmed.body.data.batch_id,saved:true})).body).toMatchObject({ok:true})
 expect(await resume()).toMatchObject({ok:true,data:{next_action:'COMPLETE'}})
 await service.db.admin`UPDATE feishu_admin.tenant_account SET recovery_batch_id=${randomUUID()} WHERE id=${f.a.account.id}`;expect((await resume()).ok).toBe(false)
},30000)

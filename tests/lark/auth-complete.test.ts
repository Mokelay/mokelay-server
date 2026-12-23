import { openWorkerDatabase, type WorkerDatabase } from '../../server/utils/lark/worker'
import { createCipheriv, createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import postgres from 'postgres'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest'
import { hashPassword } from 'mokelay-server-core/utils/password'
import { authService } from '../helpers/lark-auth'
import { auditedFetch as fetch, recordLarkEvidence } from '../helpers/lark-evidence'
import { authWorker } from '../helpers/lark-auth-worker'
let service:Awaited<ReturnType<typeof authService>>,route:string,verifier:string,sql: WorkerDatabase
const lookup=randomBytes(32),identifierKey=randomBytes(32),deliveryKey=randomBytes(32),saved:Record<string,string|undefined>={},calls:any[]=[],password='Session fixture strong password!'
const provider=createServer(async(req,res)=>{let raw='';for await(const part of req)raw+=part;calls.push({key:req.headers['idempotency-key'],body:JSON.parse(raw)});res.writeHead(202,{'content-type':'application/json'});res.end(JSON.stringify({accepted:true,message_id:'test-security-'+JSON.parse(raw).event_key}))})
beforeAll(async()=>{
 await new Promise<void>(done=>provider.listen(0,'127.0.0.1',done));const env={LARK_AUTH_LOOKUP_KEY_B64:lookup.toString('base64'),LARK_AUTH_IDENTIFIER_KEY_B64:identifierKey.toString('base64'),LARK_AUTH_DELIVERY_KEY_B64:deliveryKey.toString('base64'),LARK_AUTH_HINT_KEY_B64:randomBytes(32).toString('base64'),LARK_AUTH_SESSION_KEY_B64:randomBytes(32).toString('base64'),LARK_AUTH_DELIVERY_URL:`http://127.0.0.1:${(provider.address() as {port:number}).port}/send`}
 for(const[k,v]of Object.entries(env)){saved[k]=process.env[k];process.env[k]=v}
 service=await authService();sql=await openWorkerDatabase(service.db.workerUrl, 2);const manifest=JSON.parse(await readFile('server/assets/lark/manifest.json','utf8'));route=manifest.http.find((e:any)=>e.origin.operationId==='AUTH_COMPLETE').path;await service.application.snapshot();verifier=await hashPassword(password,{algorithm:'argon2id',memoryKiB:19456,iterations:2})
},120_000)
beforeEach(async()=>{calls.length=0;await service.db.admin`TRUNCATE feishu_admin.tenant,feishu_admin.browser_session,feishu_admin.login_identifier,feishu_admin.auth_event,feishu_admin.auth_idempotency,feishu_admin.auth_rate_limit_bucket,feishu_admin.platform_job,feishu_admin.platform_consumer_receipt CASCADE`})
afterEach(async()=>recordLarkEvidence('database',{sessions:await service.db.admin`SELECT public_id,generation,auth_level,auth_method,auth_version,revoked_reason,revoked_at FROM feishu_admin.login_session ORDER BY id`,flows:await service.db.admin`SELECT public_id,state,completed_at FROM feishu_admin.auth_flow ORDER BY id`,loginEvents:await service.db.admin`SELECT tenant_account_id,flow_public_id,outcome FROM feishu_admin.login_event ORDER BY id`,deliveries:await service.db.admin`SELECT public_id,kind,status,payload_ciphertext IS NULL AS cleared FROM feishu_admin.auth_delivery ORDER BY id`,jobs:await service.db.admin`SELECT kind,state FROM feishu_admin.platform_job ORDER BY id`}))
afterAll(async()=>{if(sql)await sql.end();if(service)await service.close();provider.closeAllConnections();await new Promise<void>(done=>provider.close(()=>done()));for(const[k,v]of Object.entries(saved))if(v===undefined)delete process.env[k];else process.env[k]=v})
type Browser=Awaited<ReturnType<typeof service.browser>>
async function post(b:Browser,path:string,body:unknown,key=randomUUID(),cookie=b.cookie){const r=await fetch(service.base+path,{method:'POST',headers:{'content-type':'application/json',origin:service.base,cookie,'x-csrf-token':b.csrf,'idempotency-key':key},body:JSON.stringify(body)});return{r,body:await r.json(),cookie:r.headers.get('set-cookie')?.split(';')[0]}}
async function loginFlow(b:Browser,email:string,path='/docs',remember_me=false){
 const r=await post(b,'/api/lark/77cd1801-6a37-5b5f-b061-3694d022632f',{intent:'login',return_path:path,remember_me});expect(r.body,JSON.stringify(r.body)).toMatchObject({ok:true});const flow=r.body.data.flow_id
 return{flow,prove:()=>post(b,'/api/lark/f8a2a825-97e4-56e3-a5d7-418f7cfaf5d5',{flow_id:flow,identifier:{kind:'email',value:email},password})}
}
async function fixture(existing=false){
 const b=await service.browser(),a=await service.account(b),email=`${randomUUID()}@example.test`,db=service.db.admin
 if(!existing)await db`UPDATE feishu_admin.login_session SET revoked_at=now(),revoked_reason='fixture_previous_login' WHERE id=${a.session.id}`
 await db`INSERT INTO feishu_admin.tenant_account_credential(tenant_id,tenant_account_id,kind,credential_key,status,verifier,enabled_at) VALUES (${a.tenant.id},${a.account.id},'password',${randomUUID()},'enabled',${verifier},now())`
 const f=await loginFlow(b,email),[flow]=await db`SELECT id FROM feishu_admin.auth_flow WHERE public_id=${f.flow}`
 const digest=createHmac('sha256',lookup).update('auth.identifier.v1:email:email:exact-local:'+email).digest('base64url'),nonce=randomBytes(12),cipher=createCipheriv('aes-256-gcm',identifierKey,nonce);cipher.setAAD(Buffer.from('auth.identifier.v1:'+digest));const encrypted=Buffer.concat([cipher.update(email),cipher.final()]),data=Buffer.from('v1.'+Buffer.concat([nonce,cipher.getAuthTag(),encrypted]).toString('base64url'))
 const[i]=await db`INSERT INTO feishu_admin.login_identifier(kind,issuer,normalized_hmac,ciphertext,key_ref) VALUES ('email','email:exact-local',${digest},${data},'lark.auth.identifier') RETURNING id`
 await db`INSERT INTO feishu_admin.tenant_account_identifier(tenant_id,tenant_account_id,identifier_id,verified_at,bound_at,verification_flow_id) VALUES (${a.tenant.id},${a.account.id},${i!.id},now(),now(),${flow!.id})`
 expect((await f.prove()).body).toMatchObject({ok:true,data:{next_action:'COMPLETE'}})
 return{b,a,email,...f}
}
it('LARK-AUTH-COMPLETE-001: real password proof commits session, first token, audit and encrypted notification before cookie delivery',async()=>{
 const f=await fixture(),key=randomUUID(),r=await post(f.b,route,{flow_id:f.flow},key);expect(r.body,JSON.stringify(r.body)).toMatchObject({ok:true,data:{account_id:f.a.account.public_id,tenant_id:f.a.tenant.public_id,auth_level:'single',remember_me:false,next_path:'/docs'}})
 expect(r.cookie).toMatch(/^__Host-auth_[0-9a-f-]{36}=[A-Za-z0-9_-]{43}$/);expect(r.r.headers.get('set-cookie')).toContain('Secure');expect(r.r.headers.get('set-cookie')).toContain('HttpOnly');expect(r.r.headers.get('set-cookie')).not.toContain('Max-Age')
 const value=r.cookie!.split('=')[1]!;expect(JSON.stringify(r.body)).not.toContain(value)
 const[s]=await service.db.admin`SELECT id,token_hash,generation FROM feishu_admin.login_session WHERE public_id=${r.body.data.context_id}`;expect(s!.token_hash).toBe(createHash('sha256').update(value).digest('hex'));expect(s!.generation).toBe('1')
 expect(await service.db.admin`SELECT generation,consumed_at FROM feishu_admin.session_refresh_token WHERE session_id=${s!.id}`).toEqual([{generation:'1',consumed_at:null}])
 expect((await service.db.admin`SELECT state FROM feishu_admin.auth_flow WHERE public_id=${f.flow}`)[0]?.state).toBe('completed');expect(await service.db.admin`SELECT id FROM feishu_admin.login_event WHERE flow_public_id=${f.flow}`).toHaveLength(1);expect(calls).toHaveLength(0)
 expect((await post(f.b,route,{flow_id:f.flow},key)).body).toMatchObject({ok:false,error:{code:'ONE_TIME_RESULT_UNAVAILABLE'}})
 const replay=await post(f.b,route,{flow_id:f.flow},key,f.b.cookie+'; '+r.cookie);expect(replay.body).toEqual(r.body);expect(replay.cookie).toBe(r.cookie)
 const db=service.db.admin,producer='AUTH_COMPLETE',jobKind='auth.delivery'
 const queued=await db`SELECT j.public_id,j.state,j.payload,d.public_id AS delivery_id,d.event_key
   FROM feishu_admin.auth_delivery d JOIN feishu_admin.platform_job j ON j.public_id=d.event_key
   WHERE j.kind=${jobKind} AND d.kind='new_device' AND d.target_account_id=${f.a.account.id} AND d.target_tenant_id=${f.a.tenant.id}`
 expect(queued).toHaveLength(1)
 const jobId=queued[0]!.public_id
 expect(queued[0]).toMatchObject({state:'pending',event_key:jobId,payload:{delivery_id:queued[0]!.delivery_id,dispatch_version:'1'}})
 const events:any[]=[],w=authWorker('auth.delivery', sql,'session-notice-test',service.application.snapshot,service.application.runtime,e=>events.push(e))
 expect(await w.runOnce()).toBe(true);expect(events.at(-1),JSON.stringify(events)).toMatchObject({event:'completed'})
 expect(calls).toHaveLength(1);expect(calls[0].body.message).toMatchObject({destination:f.email,channel:'email',template:'new_device',variables:{context_id:r.body.data.context_id,account_id:f.a.account.public_id}})
 expect((await service.db.admin`SELECT payload_ciphertext,status FROM feishu_admin.auth_delivery WHERE kind='new_device'`)[0]).toEqual({payload_ciphertext:expect.any(Buffer),status:'accepted'})
 expect(calls[0].body.event_key).toBe(jobId)
 expect(events).toEqual([expect.objectContaining({kind:jobKind,event:'completed',jobId})])
 const jobs=await db`SELECT j.public_id,j.kind,j.state,j.attempts,j.finished_at,j.lease_until,j.lease_owner,j.lease_token,
   d.public_id AS delivery_id,d.status AS delivery_status FROM feishu_admin.platform_job j
   JOIN feishu_admin.auth_delivery d ON d.event_key=j.public_id WHERE j.public_id=${jobId} AND j.kind=${jobKind}`
 expect(jobs).toEqual([expect.objectContaining({public_id:jobId,kind:jobKind,state:'succeeded',finished_at:expect.any(Date),
   lease_owner:null,lease_token:null,lease_until:null,delivery_id:queued[0]!.delivery_id,delivery_status:'accepted'})])
 const receipts=await db`SELECT consumer,source_event_id,result_hash FROM feishu_admin.platform_consumer_receipt
   WHERE consumer=${jobKind} AND source_event_id LIKE ${jobId+':%'}`
 expect(receipts).toEqual([{consumer:jobKind,source_event_id:expect.stringMatching(new RegExp('^'+jobId+':[a-f0-9-]{36}$')),result_hash:expect.stringMatching(/^[a-f0-9]{64}$/)}])
 recordLarkEvidence('database',{producer,jobKind,jobs,receipts,context_id:r.body.data.context_id})
 recordLarkEvidence('worker',{...events[0],producer,state:jobs[0]!.state,runtime:'HTTP + in-process Worker'})
})
it('LARK-AUTH-COMPLETE-002: a fresh proof rekeys the same browser context and revokes all old refresh generations',async()=>{
 const f=await fixture(true),db=service.db.admin
 await db`INSERT INTO feishu_admin.session_refresh_token(tenant_id,session_id,generation,token_hash,issued_at,expires_at) SELECT tenant_id,id,generation,token_hash,now(),expires_at FROM feishu_admin.login_session WHERE id=${f.a.session.id}`
 const r=await post(f.b,route,{flow_id:f.flow});expect(r.body,JSON.stringify(r.body)).toMatchObject({ok:true,data:{context_id:f.a.session.public_id}});expect(r.cookie).not.toBe('__Host-auth_'+f.a.session.public_id+'='+f.a.secret)
 expect((await db`SELECT generation FROM feishu_admin.login_session WHERE id=${f.a.session.id}`)[0]?.generation).toBe('2')
 expect((await db`SELECT revoked_at FROM feishu_admin.session_refresh_token WHERE session_id=${f.a.session.id} AND generation=1`)[0]?.revoked_at).not.toBeNull();expect(await db`SELECT id FROM feishu_admin.auth_delivery WHERE kind='new_device'`).toHaveLength(0)
})
it('LARK-AUTH-COMPLETE-003: revoked membership, changed policy and stale proof cannot be bypassed by ready state',async()=>{
 for(const mode of ['member','mfa','stale']){
  const f=await fixture();if(mode==='member')await service.db.admin`UPDATE feishu_admin.member SET account_status='frozen' WHERE id=${f.a.member.id}`
  if(mode==='mfa')await service.db.admin`UPDATE feishu_admin.tenant_account SET mfa_enabled=true WHERE id=${f.a.account.id}`
  if(mode==='stale')await service.db.admin`UPDATE feishu_admin.auth_flow SET first_factor_at=now()-interval '6 minutes' WHERE public_id=${f.flow}`
  const r=await post(f.b,route,{flow_id:f.flow});expect(r.body.ok).toBe(false);expect(r.cookie).toBeUndefined();expect(await service.db.admin`SELECT id FROM feishu_admin.login_session WHERE tenant_account_id=${f.a.account.id} AND revoked_at IS NULL`).toHaveLength(0)
 }
})
it('LARK-AUTH-COMPLETE-004: failed login audit rolls back session, first token, flow completion, notification and receipt',async()=>{
 const f=await fixture(),db=service.db.admin,key=randomUUID()
 await db.unsafe(`CREATE FUNCTION feishu_admin.test_session_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'controlled login audit failure'; END $$`);await db.unsafe(`CREATE TRIGGER test_session_failure BEFORE INSERT ON feishu_admin.login_event FOR EACH ROW EXECUTE FUNCTION feishu_admin.test_session_failure()`)
 try{const r=await post(f.b,route,{flow_id:f.flow},key);expect(r.body.ok).toBe(false);expect(r.cookie).toBeUndefined();expect(await db`SELECT id FROM feishu_admin.login_session WHERE tenant_account_id=${f.a.account.id} AND revoked_at IS NULL`).toHaveLength(0);expect(await db`SELECT id FROM feishu_admin.session_refresh_token`).toHaveLength(0);expect(await db`SELECT id FROM feishu_admin.auth_delivery`).toHaveLength(0);expect((await db`SELECT state FROM feishu_admin.auth_flow WHERE public_id=${f.flow}`)[0]?.state).toBe('ready');expect(await db`SELECT id FROM feishu_admin.auth_idempotency WHERE idempotency_key=${key}`).toHaveLength(0)}finally{await db.unsafe('DROP TRIGGER test_session_failure ON feishu_admin.login_event');await db.unsafe('DROP FUNCTION feishu_admin.test_session_failure()')}
 expect((await post(f.b,route,{flow_id:f.flow},key)).body).toMatchObject({ok:true})
})
it('LARK-AUTH-COMPLETE-005: concurrent new browsers respect the device cap and atomically evict the oldest families',async()=>{
 const f=await fixture(),db=service.db.admin,old:string[]=[]
 for(let i=0;i<5;i++){
  const b=await service.browser(),secret=randomBytes(32).toString('base64url')
  const[s]=await db`INSERT INTO feishu_admin.login_session(tenant_id,member_id,tenant_account_id,browser_session_id,token_hash,auth_method,expires_at,token_family_id,auth_version,auth_level,auth_time,absolute_expires_at,idle_expires_at) VALUES (${f.a.tenant.id},${f.a.member.id},${f.a.account.id},${b.id},${createHash('sha256').update(secret).digest('hex')},'password',now()+interval '1 hour',${randomUUID()},1,'single',now()-${100-i}*interval '1 second',now()+interval '1 hour',now()+interval '1 hour') RETURNING id`
  old.push(s!.id);await db`INSERT INTO feishu_admin.session_refresh_token(tenant_id,session_id,generation,token_hash,issued_at,expires_at) SELECT tenant_id,id,generation,token_hash,now(),expires_at FROM feishu_admin.login_session WHERE id=${s!.id}`
 }
 const b=await service.browser(),other=await loginFlow(b,f.email);expect((await other.prove()).body).toMatchObject({ok:true})
 const replies=await Promise.all([post(f.b,route,{flow_id:f.flow}),post(b,route,{flow_id:other.flow})]);for(const r of replies)expect(r.body,JSON.stringify(r.body)).toMatchObject({ok:true})
 expect(await db`SELECT id FROM feishu_admin.login_session WHERE tenant_account_id=${f.a.account.id} AND revoked_at IS NULL`).toHaveLength(5)
 expect(await db`SELECT id FROM feishu_admin.login_session WHERE tenant_account_id=${f.a.account.id} AND revoked_reason='device_limit' ORDER BY auth_time`).toEqual(old.slice(0,2).map(id=>({id})))
 expect(await db`SELECT id FROM feishu_admin.session_refresh_token WHERE session_id IN (${old[0]!},${old[1]!}) AND revoked_at IS NULL`).toHaveLength(0)
})
it('LARK-AUTH-COMPLETE-006: ordinary users cannot gain an admin return path and remember-me uses its explicit deadlines',async()=>{
 const f=await fixture(),b=await service.browser(),flow=await loginFlow(b,f.email,'/admin/users',true);expect((await flow.prove()).body).toMatchObject({ok:true})
 const r=await post(b,route,{flow_id:flow.flow});expect(r.body,JSON.stringify(r.body)).toMatchObject({ok:true,data:{next_path:'/',remember_me:true}})
 expect(new Date(r.body.data.absolute_expires_at).getTime()-new Date(r.body.data.auth_time).getTime()).toBe(30*86400000)
 const[s]=await service.db.admin`SELECT absolute_expires_at,idle_expires_at,last_active_at FROM feishu_admin.login_session WHERE public_id=${r.body.data.context_id}`;expect(s!.idle_expires_at.getTime()-s!.last_active_at.getTime()).toBe(7*86400000)
})

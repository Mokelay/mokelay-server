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
let service:Awaited<ReturnType<typeof authService>>,sql: WorkerDatabase,verifier:string
const routes:Record<string,string>={},saved:Record<string,string|undefined>={},lookup=randomBytes(32),identifierKey=randomBytes(32),password='QR authorizer strong password!',deliveries:any[]=[]
const provider=createServer(async(req,res)=>{let raw='';for await(const part of req)raw+=part;deliveries.push(JSON.parse(raw));res.writeHead(202,{'content-type':'application/json'});res.end(JSON.stringify({accepted:true,message_id:'qr-notice-'+JSON.parse(raw).event_key}))})
beforeAll(async()=>{
 await new Promise<void>(done=>provider.listen(0,'127.0.0.1',done))
 const env={LARK_AUTH_QR_AUTHORIZE_URL:'https://frontend.example.test/auth/qr/authorize',LARK_AUTH_LOOKUP_KEY_B64:lookup.toString('base64'),LARK_AUTH_IDENTIFIER_KEY_B64:identifierKey.toString('base64'),LARK_AUTH_DELIVERY_KEY_B64:randomBytes(32).toString('base64'),LARK_AUTH_HINT_KEY_B64:randomBytes(32).toString('base64'),LARK_AUTH_SESSION_KEY_B64:randomBytes(32).toString('base64'),LARK_AUTH_DELIVERY_URL:`http://127.0.0.1:${(provider.address() as {port:number}).port}/send`}
 for(const[k,v]of Object.entries(env)){saved[k]=process.env[k];process.env[k]=v}
 service=await authService();sql=await openWorkerDatabase(service.db.workerUrl, 2);for(const e of JSON.parse(await readFile('server/assets/lark/manifest.json','utf8')).http)routes[e.origin.operationId]=e.path
 verifier=await hashPassword(password,{algorithm:'argon2id',memoryKiB:19456,iterations:2})
},120_000)
beforeEach(async()=>{deliveries.length=0;await service.db.admin`TRUNCATE feishu_admin.tenant,feishu_admin.browser_session,feishu_admin.login_identifier,feishu_admin.auth_event,feishu_admin.auth_idempotency,feishu_admin.auth_rate_limit_bucket,feishu_admin.platform_job,feishu_admin.platform_consumer_receipt CASCADE`})
afterEach(async()=>recordLarkEvidence('database',{challenges:await service.db.admin`SELECT public_id,status,approved_auth_version,consumed_at,row_version FROM feishu_admin.qr_login_challenge ORDER BY id`,flows:await service.db.admin`SELECT public_id,state,first_factor_method,mfa_at,proof_version FROM feishu_admin.auth_flow ORDER BY id`,sessions:await service.db.admin`SELECT public_id,auth_method,auth_level,revoked_reason FROM feishu_admin.login_session ORDER BY id`,audit:await service.db.admin`SELECT event_type FROM feishu_admin.auth_event ORDER BY id`}))
afterAll(async()=>{if(sql)await sql.end();if(service)await service.close();provider.closeAllConnections();await new Promise<void>(done=>provider.close(()=>done()));for(const[k,v]of Object.entries(saved))if(v===undefined)delete process.env[k];else process.env[k]=v})
type Browser=Awaited<ReturnType<typeof service.browser>>
async function post(b:Browser,op:string,body:unknown,key=randomUUID(),cookie=b.cookie){const r=await fetch(service.base+routes[op],{method:'POST',headers:{'content-type':'application/json',origin:service.base,cookie,...(cookie.match(/__Host-auth_([0-9a-f-]{36})=/)?{'x-account-context':cookie.match(/__Host-auth_([0-9a-f-]{36})=/)![1]!}:{}),'x-csrf-token':b.csrf,'idempotency-key':key},body:JSON.stringify(body)});return{r,body:await r.json(),cookie:r.headers.get('set-cookie')?.split(';')[0]}}
function success(r:any){expect(r.body,JSON.stringify(r.body)).toMatchObject({ok:true});return r.body.data}
async function flow(b:Browser,intent='login'){return success(await post(b,'AUTH_FLOW_CREATE',{intent,return_path:'/docs',remember_me:false})).flow_id as string}
async function create(b:Browser,flowId?:string,key=randomUUID()){const id=flowId||await flow(b),r=await post(b,'QR_CREATE',{flow_id:id},key),data=success(r);expect(r.cookie).toBeUndefined();return{flow:id,id:data.challenge.challenge_id as string,secret:new URL(data.scan_payload).hash.slice(1),data,key}}
async function status(b:Browser,id:string){return await(await fetch(service.base+routes.QR_STATUS+'?challenge_id='+id,{headers:{cookie:b.cookie}})).json()}
async function authorizer(){
 const b=await service.browser(),a=await service.account(b),email=randomUUID()+'@example.test',db=service.db.admin,flowId=await flow(b)
 await db`UPDATE feishu_admin.login_session SET revoked_at=now(),revoked_reason='fixture_previous_login' WHERE id=${a.session.id}`
 await db`INSERT INTO feishu_admin.tenant_account_credential(tenant_id,tenant_account_id,kind,credential_key,status,verifier,enabled_at) VALUES (${a.tenant.id},${a.account.id},'password',${randomUUID()},'enabled',${verifier},now())`
 const[f]=await db`SELECT id FROM feishu_admin.auth_flow WHERE public_id=${flowId}`,digest=createHmac('sha256',lookup).update('auth.identifier.v1:email:email:exact-local:'+email).digest('base64url'),nonce=randomBytes(12),cipher=createCipheriv('aes-256-gcm',identifierKey,nonce);cipher.setAAD(Buffer.from('auth.identifier.v1:'+digest));const encrypted=Buffer.concat([cipher.update(email),cipher.final()]),data=Buffer.from('v1.'+Buffer.concat([nonce,cipher.getAuthTag(),encrypted]).toString('base64url'))
 const[i]=await db`INSERT INTO feishu_admin.login_identifier(kind,issuer,normalized_hmac,ciphertext,key_ref) VALUES ('email','email:exact-local',${digest},${data},'lark.auth.identifier') RETURNING id`
 await db`INSERT INTO feishu_admin.tenant_account_identifier(tenant_id,tenant_account_id,identifier_id,verified_at,bound_at,verification_flow_id) VALUES (${a.tenant.id},${a.account.id},${i!.id},now(),now(),${f!.id})`
 success(await post(b,'AUTH_PASSWORD_VERIFY',{flow_id:flowId,identifier:{kind:'email',value:email},password}))
 const complete=await post(b,'AUTH_COMPLETE',{flow_id:flowId});success(complete);expect(complete.cookie).toBeTruthy()
 const[s]=await db`SELECT id,public_id FROM feishu_admin.login_session WHERE public_id=${complete.body.data.context_id}`
 return{b,a,email,cookie:b.cookie+'; '+complete.cookie,session:s!}
}
async function approve(a:Awaited<ReturnType<typeof authorizer>>,q:Awaited<ReturnType<typeof create>>){
 const scan=await post(a.b,'QR_SCAN',{scan_secret:q.secret},undefined,a.cookie);expect(success(scan).account.account_id).toBe(a.a.account.public_id);expect(scan.cookie).toBeUndefined()
 const r=await post(a.b,'QR_APPROVE',{challenge_id:q.id,scan_secret:q.secret,account_id:a.a.account.public_id,confirmed:true},undefined,a.cookie);expect(success(r).status).toBe('approved');expect(r.cookie).toBeUndefined();return r
}
it('LARK-AUTH-QR-LOGIN-001: real password authorizer, QR proof and original browser completion persist one session and deliver the security Job',async()=>{
 const a=await authorizer(),b=await service.browser(),q=await create(b);expect(q.data.scan_payload).toMatch(/^https:\/\/frontend\.example\.test\/auth\/qr\/authorize#[A-Za-z0-9_-]{43}$/)
 expect((await service.db.admin`SELECT scan_secret_hash FROM feishu_admin.qr_login_challenge WHERE public_id=${q.id}`)[0]!.scan_secret_hash).toBe(createHash('sha256').update(q.secret).digest('hex'))
 await approve(a,q);expect(await status(b,q.id)).toMatchObject({ok:true,data:{status:'approved'}})
 const r=await post(b,'QR_CONSUME',{challenge_id:q.id});expect(success(r)).toMatchObject({flow_id:q.flow,next_action:'COMPLETE'});expect(r.cookie).toBeUndefined()
 const accounts=await(await fetch(service.base+routes.AUTH_ACCOUNTS+'?flow_id='+q.flow,{headers:{cookie:b.cookie}})).json();expect(accounts,JSON.stringify(accounts)).toMatchObject({ok:true});expect(JSON.stringify(accounts.data)).toContain(a.a.account.public_id)
 const complete=await post(b,'AUTH_COMPLETE',{flow_id:q.flow});expect(success(complete)).toMatchObject({account_id:a.a.account.public_id,auth_level:'single'});expect(complete.cookie).toMatch(/^__Host-auth_/)
 const sessionList=await(await fetch(service.base+routes.DEVICES_LIST,{headers:{cookie:b.cookie+'; '+complete.cookie,'x-account-context':complete.body.data.context_id}})).json();expect(sessionList,JSON.stringify(sessionList)).toMatchObject({ok:true})
 expect((await service.db.admin`SELECT auth_method FROM feishu_admin.login_session WHERE public_id=${complete.body.data.context_id}`)[0]!.auth_method).toBe('qr')
 const worker=authWorker('auth.delivery', sql,'qr-security',service.application.snapshot,service.application.runtime,e=>recordLarkEvidence('worker',e));for(let i=0;i<3&&await worker.runOnce();i++){}
 expect(deliveries.some(x=>x.message.template==='new_device'&&x.message.variables.context_id===complete.body.data.context_id)).toBe(true)
 expect(await service.db.admin`SELECT id FROM feishu_admin.platform_job WHERE state!='succeeded'`).toHaveLength(0)
})
it('LARK-AUTH-QR-LOGIN-002: single-display secret, normalized receipt and refresh invalidate every older unconsumed challenge',async()=>{
 const b=await service.browser(),q=await create(b);expect((await post(b,'QR_CREATE',{flow_id:q.flow},q.key)).body).toMatchObject({ok:false,error:{code:'QR_SECRET_UNAVAILABLE',details:{challenge_id:q.id}}})
 const otherFlow=await flow(b);expect(success(await post(b,'QR_CREATE',{flow_id:otherFlow},q.key)).challenge.challenge_id).not.toBe(q.id)
 const newer=await create(b,q.flow);expect(await status(b,q.id)).toMatchObject({ok:true,data:{status:'cancelled'}});expect(await status(b,newer.id)).toMatchObject({ok:true,data:{status:'issued'}})
})
it('LARK-AUTH-QR-LOGIN-003: scanner is one current account and session; secret and challenge id cannot authorize another account',async()=>{
 const a=await authorizer(),other=await authorizer(),b=await service.browser(),q=await create(b)
 expect((await post(b,'QR_SCAN',{scan_secret:q.secret})).body).toMatchObject({ok:false,error:{code:'UNAUTHENTICATED'}})
 success(await post(a.b,'QR_SCAN',{scan_secret:q.secret},undefined,a.cookie))
 for(const op of ['QR_SCAN','QR_APPROVE','QR_REJECT']){const body=op==='QR_SCAN'?{scan_secret:q.secret}:op==='QR_REJECT'?{challenge_id:q.id,scan_secret:q.secret}:{challenge_id:q.id,scan_secret:q.secret,account_id:other.a.account.public_id,confirmed:true};expect((await post(other.b,op,body,undefined,other.cookie)).body).toMatchObject({ok:false,error:{code:'QR_NOT_VISIBLE'}})}
 expect((await post(a.b,'QR_APPROVE',{challenge_id:q.id,scan_secret:q.secret,account_id:other.a.account.public_id,confirmed:true},undefined,a.cookie)).body).toMatchObject({ok:false,error:{code:'QR_NOT_VISIBLE'}})
 expect((await post(a.b,'QR_APPROVE',{challenge_id:randomUUID(),scan_secret:q.secret,account_id:a.a.account.public_id,confirmed:true},undefined,a.cookie)).body).toMatchObject({ok:false,error:{code:'QR_NOT_VISIBLE'}})
 expect(await status(b,q.id)).toMatchObject({ok:true,data:{status:'scanned'}})
})
it('LARK-AUTH-QR-LOGIN-004: concurrent consume receipts create one proof and reject another browser or client-selected identity',async()=>{
 const a=await authorizer(),b=await service.browser(),other=await service.browser(),q=await create(b);await approve(a,q)
 expect((await post(other,'QR_CONSUME',{challenge_id:q.id})).body).toMatchObject({ok:false,error:{code:'QR_NOT_VISIBLE'}})
 expect((await post(b,'QR_CONSUME',{challenge_id:q.id,account_id:a.a.account.public_id})).body.ok).toBe(false)
 const key=randomUUID(),results=await Promise.all(Array.from({length:4},()=>post(b,'QR_CONSUME',{challenge_id:q.id},key)));for(const r of results){expect(success(r)).toMatchObject({next_action:'COMPLETE'});expect(r.cookie).toBeUndefined()}
 expect((await post(b,'QR_CONSUME',{challenge_id:q.id})).body).toEqual(results[0]!.body)
 expect(await service.db.admin`SELECT id FROM feishu_admin.auth_event WHERE event_type='qr.consumed'`).toHaveLength(1)
 expect((await service.db.admin`SELECT proof_version FROM feishu_admin.auth_flow WHERE public_id=${q.flow}`)[0]!.proof_version).toBe('3')
})
it('LARK-AUTH-QR-LOGIN-005: rejection and browser cancellation prevent later consumption and never revoke the authorizer',async()=>{
 const a=await authorizer(),b=await service.browser(),q=await create(b);await approve(a,q)
 const key=randomUUID(),body={challenge_id:q.id,scan_secret:q.secret};for(let i=0;i<2;i++)expect(success(await post(a.b,'QR_REJECT',body,key,a.cookie)).status).toBe('cancelled')
 expect((await post(b,'QR_CONSUME',{challenge_id:q.id})).body).toMatchObject({ok:false,error:{code:'QR_NOT_APPROVED'}})
 const q2=await create(b,q.flow);await approve(a,q2);success(await post(b,'QR_CANCEL',{challenge_id:q2.id}));expect((await post(b,'QR_CONSUME',{challenge_id:q2.id})).body.ok).toBe(false)
 expect((await service.db.admin`SELECT revoked_at FROM feishu_admin.login_session WHERE id=${a.session.id}`)[0]!.revoked_at).toBeNull()
})
it('LARK-AUTH-QR-LOGIN-006: revoked, expired and epoch-stale source sessions and restricted members invalidate approved proof immediately',async()=>{
 for(const mode of ['revoked','expired','browser','epoch','member']){
 const a=await authorizer(),b=await service.browser(),q=await create(b);await approve(a,q)
 if(mode==='revoked')await service.db.admin`UPDATE feishu_admin.login_session SET revoked_at=now(),revoked_reason='test' WHERE id=${a.session.id}`
 if(mode==='expired')await service.db.admin`UPDATE feishu_admin.login_session SET idle_expires_at=now()-interval '1 second' WHERE id=${a.session.id}`
 if(mode==='browser')await service.db.admin`UPDATE feishu_admin.browser_session SET revoked_at=now() WHERE id=${a.b.id}`
 if(mode==='epoch')await service.db.admin`UPDATE feishu_admin.tenant_account SET auth_version=auth_version+1 WHERE id=${a.a.account.id}`
 if(mode==='member')await service.db.admin`UPDATE feishu_admin.member SET account_status='frozen' WHERE id=${a.a.member.id}`
 const r=await post(b,'QR_CONSUME',{challenge_id:q.id});expect(r.body.ok,mode+JSON.stringify(r.body)).toBe(false);expect(r.cookie).toBeUndefined();expect((await service.db.admin`SELECT status FROM feishu_admin.qr_login_challenge WHERE public_id=${q.id}`)[0]!.status).toBe('approved')
 }
},30000)
it('LARK-AUTH-QR-LOGIN-007: challenge and Flow deadlines use server time and another proof cannot be overwritten',async()=>{
 const a=await authorizer(),b=await service.browser(),q=await create(b);await approve(a,q)
 await service.db.admin`UPDATE feishu_admin.qr_login_challenge SET expires_at=now()-interval '1 second' WHERE public_id=${q.id}`
 expect((await post(b,'QR_CONSUME',{challenge_id:q.id})).body).toMatchObject({ok:false,error:{code:'QR_EXPIRED'}})
 await service.db.admin`UPDATE feishu_admin.qr_login_challenge SET expires_at=now()+interval '1 minute' WHERE public_id=${q.id}`
 await service.db.admin`UPDATE feishu_admin.auth_flow SET state='channel_verified',first_factor_method='otp',first_factor_at=now() WHERE public_id=${q.flow}`
 expect((await post(b,'QR_CONSUME',{challenge_id:q.id})).body).toMatchObject({ok:false,error:{code:'INVALID_FLOW_STATE'}})
 expect((await service.db.admin`SELECT first_factor_method FROM feishu_admin.auth_flow WHERE public_id=${q.flow}`)[0]!.first_factor_method).toBe('otp')
})
it('LARK-AUTH-QR-LOGIN-008: failure of consumed audit rolls back the challenge, candidate, selected Flow and idempotency receipt',async()=>{
 const a=await authorizer(),b=await service.browser(),q=await create(b);await approve(a,q);const key=randomUUID(),db=service.db.admin
 await db.unsafe("CREATE FUNCTION feishu_admin.reject_qr_consumed() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.event_type='qr.consumed' THEN RAISE EXCEPTION 'controlled audit failure'; END IF; RETURN NEW; END $$; CREATE TRIGGER test_qr_consumed BEFORE INSERT ON feishu_admin.auth_event FOR EACH ROW EXECUTE FUNCTION feishu_admin.reject_qr_consumed()")
 try{expect((await post(b,'QR_CONSUME',{challenge_id:q.id},key)).body.ok).toBe(false);expect((await db`SELECT status FROM feishu_admin.qr_login_challenge WHERE public_id=${q.id}`)[0]!.status).toBe('approved');expect((await db`SELECT state,first_factor_at FROM feishu_admin.auth_flow WHERE public_id=${q.flow}`)[0]).toEqual({state:'started',first_factor_at:null});expect(await db`SELECT id FROM feishu_admin.auth_flow_account WHERE flow_id=(SELECT id FROM feishu_admin.auth_flow WHERE public_id=${q.flow})`).toHaveLength(0);expect(await db`SELECT id FROM feishu_admin.auth_idempotency WHERE idempotency_key=${key}`).toHaveLength(0)}finally{await db.unsafe('DROP TRIGGER test_qr_consumed ON feishu_admin.auth_event; DROP FUNCTION feishu_admin.reject_qr_consumed()')}
 expect(success(await post(b,'QR_CONSUME',{challenge_id:q.id},key))).toMatchObject({next_action:'COMPLETE'})
})
it('LARK-AUTH-QR-LOGIN-009: a current policy requiring MFA does not inherit the authorizing session assurance',async()=>{
 const a=await authorizer(),b=await service.browser(),q=await create(b);await approve(a,q)
 await service.db.admin`UPDATE feishu_admin.tenant_account SET mfa_enabled=true WHERE id=${a.a.account.id}`
 const r=await post(b,'QR_CONSUME',{challenge_id:q.id});expect(r.body.ok).toBe(false);expect(r.cookie).toBeUndefined()
 expect(await service.db.admin`SELECT id FROM feishu_admin.login_session WHERE browser_session_id=${b.id}`).toHaveLength(0)
})
it('LARK-AUTH-QR-LOGIN-010: QR candidate rows alone never constitute a consumed authorization proof',async()=>{
 const a=await authorizer(),b=await service.browser(),q=await create(b);await approve(a,q);success(await post(b,'QR_CONSUME',{challenge_id:q.id}))
 await service.db.admin`UPDATE feishu_admin.qr_login_challenge SET status='cancelled' WHERE public_id=${q.id}`
 const r=await post(b,'AUTH_COMPLETE',{flow_id:q.flow});expect(r.body).toMatchObject({ok:false,error:{code:'PROOF_REQUIRED'}});expect(r.cookie).toBeUndefined()
})
it('LARK-AUTH-QR-LOGIN-011: the same trusted browser may authorize H5 and sorted browser locking permits reciprocal consumption',async()=>{
 const a=await authorizer(),other=await authorizer(),qa=await create(a.b),qb=await create(other.b);await approve(a,qb);await approve(other,qa)
 const results=await Promise.all([post(a.b,'QR_CONSUME',{challenge_id:qa.id}),post(other.b,'QR_CONSUME',{challenge_id:qb.id})]);for(const r of results)expect(success(r)).toMatchObject({next_action:'COMPLETE'})
 const self=await create(a.b);await approve(a,self);expect(success(await post(a.b,'QR_CONSUME',{challenge_id:self.id}))).toMatchObject({next_action:'COMPLETE'})
},30000)
it('LARK-AUTH-QR-LOGIN-012: consume and reject serialize; a committed consumption is never cancelled or duplicated',async()=>{
 const a=await authorizer(),b=await service.browser(),q=await create(b);await approve(a,q)
 const [consume,reject]=await Promise.all([post(b,'QR_CONSUME',{challenge_id:q.id}),post(a.b,'QR_REJECT',{challenge_id:q.id,scan_secret:q.secret},undefined,a.cookie)])
 const[row]=await service.db.admin`SELECT status FROM feishu_admin.qr_login_challenge WHERE public_id=${q.id}`
 if(row!.status==='consumed'){expect(consume.body).toMatchObject({ok:true});expect(reject.body.ok).toBe(false)}else{expect(row!.status).toBe('cancelled');expect(reject.body).toMatchObject({ok:true});expect(consume.body.ok).toBe(false)}
})
it('LARK-AUTH-QR-LOGIN-013: admin QR requires fresh browser password and an independent MFA step before session issuance',async()=>{
 const a=await authorizer(),db=service.db.admin
 const[scope]=await db`INSERT INTO feishu_admin.scope_set(tenant_id,name,base_mode) VALUES (${a.a.tenant.id},'QR admin','all') RETURNING id`,[role]=await db`INSERT INTO feishu_admin.admin_role(tenant_id,code,name) VALUES (${a.a.tenant.id},${randomUUID()},'QR admin') RETURNING id`
 await db`INSERT INTO feishu_admin.admin_assignment(tenant_id,member_id,role_id) VALUES (${a.a.tenant.id},${a.a.member.id},${role!.id})`
 await db`INSERT INTO feishu_admin.admin_role_grant(tenant_id,role_id,permission_id,scope_id) SELECT ${a.a.tenant.id},${role!.id},id,${scope!.id} FROM feishu_admin.permission WHERE code='auth.policy.read'`
 const b=await service.browser(),q=await create(b,await flow(b,'admin'));await approve(a,q)
 expect(success(await post(b,'QR_CONSUME',{challenge_id:q.id}))).toMatchObject({next_action:'VERIFY_MFA',action_context:{required_factors:['password']}})
 expect((await post(b,'AUTH_COMPLETE',{flow_id:q.flow})).body.ok).toBe(false)
 const next=success(await post(b,'AUTH_PASSWORD_VERIFY',{flow_id:q.flow,identifier:{kind:'email',value:a.email},password}));expect(['VERIFY_MFA','ENROLL_MFA']).toContain(next.next_action);const current=await(await fetch(service.base+routes.AUTH_FLOW_GET+'?flow_id='+q.flow,{headers:{cookie:b.cookie}})).json();expect(current,JSON.stringify(current)).toMatchObject({ok:true});expect(current.data.action_context.required_factors).toContain('totp')
 expect(await db`SELECT id FROM feishu_admin.login_session WHERE browser_session_id=${b.id}`).toHaveLength(0)
})
it('LARK-AUTH-QR-LOGIN-014: wrong intent, unknown secrets, denied confirmation and approval before scanning never create proof',async()=>{
 const a=await authorizer(),b=await service.browser(),join=await flow(b,'join')
 expect((await post(b,'QR_CREATE',{flow_id:join})).body).toMatchObject({ok:false,error:{code:'PURPOSE_MISMATCH'}})
 const q=await create(b)
 expect((await post(a.b,'QR_SCAN',{scan_secret:randomBytes(32).toString('base64url')},undefined,a.cookie)).body).toMatchObject({ok:false,error:{code:'QR_NOT_VISIBLE'}})
 expect((await post(a.b,'QR_APPROVE',{challenge_id:q.id,scan_secret:q.secret,account_id:a.a.account.public_id,confirmed:true},undefined,a.cookie)).body).toMatchObject({ok:false,error:{code:'QR_NOT_APPROVED'}})
 success(await post(a.b,'QR_SCAN',{scan_secret:q.secret},undefined,a.cookie))
 expect((await post(a.b,'QR_APPROVE',{challenge_id:q.id,scan_secret:q.secret,account_id:a.a.account.public_id,confirmed:false},undefined,a.cookie)).body.ok).toBe(false)
 expect(await status(b,q.id)).toMatchObject({ok:true,data:{status:'scanned'}})
})

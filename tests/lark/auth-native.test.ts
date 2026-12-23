import { roleProbe, expectRoleDenied } from '../helpers/lark-role-probe'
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
 const nativePath=JSON.parse(await readFile('server/assets/lark/manifest.json','utf8')).http.find((e:any)=>e.origin.operationId==='NATIVE_AUTH_AUTHORIZE').path
 const env={LARK_AUTH_NATIVE_AUTHORIZE_URL:'https://auth.example.test'+nativePath,LARK_AUTH_NATIVE_CLIENTS:JSON.stringify([{client_id:'mokelay.ios',platform:'ios',redirect_uris:['https://app.example.test/oauth/callback?fixed=1']},{client_id:'mokelay.android',platform:'android',redirect_uris:['https://android.example.test/oauth/callback']}]),LARK_AUTH_QR_AUTHORIZE_URL:'https://frontend.example.test/auth/qr/authorize',LARK_AUTH_LOOKUP_KEY_B64:lookup.toString('base64'),LARK_AUTH_IDENTIFIER_KEY_B64:identifierKey.toString('base64'),LARK_AUTH_DELIVERY_KEY_B64:randomBytes(32).toString('base64'),LARK_AUTH_HINT_KEY_B64:randomBytes(32).toString('base64'),LARK_AUTH_SESSION_KEY_B64:randomBytes(32).toString('base64'),LARK_AUTH_DELIVERY_URL:`http://127.0.0.1:${(provider.address() as {port:number}).port}/send`}
 for(const[k,v]of Object.entries(env)){saved[k]=process.env[k];process.env[k]=v}
 service=await authService();sql=await openWorkerDatabase(service.db.workerUrl, 2);for(const e of JSON.parse(await readFile('server/assets/lark/manifest.json','utf8')).http)routes[e.origin.operationId]=e.path
 verifier=await hashPassword(password,{algorithm:'argon2id',memoryKiB:19456,iterations:2})
},120_000)
beforeEach(async()=>{deliveries.length=0;await service.db.admin`TRUNCATE feishu_admin.tenant,feishu_admin.browser_session,feishu_admin.login_identifier,feishu_admin.auth_event,feishu_admin.auth_idempotency,feishu_admin.auth_rate_limit_bucket,feishu_admin.platform_job,feishu_admin.platform_consumer_receipt CASCADE`})
afterEach(async()=>recordLarkEvidence('database',{native_requests:await service.db.admin`SELECT public_id,client_id,approved_auth_version,consumed_at,revoked_at,issued_session_id FROM feishu_admin.native_auth_request ORDER BY id`,native_tokens:await service.db.admin`SELECT session_id,auth_version,expires_at,revoked_at FROM feishu_admin.native_access_token ORDER BY id`,refresh:await service.db.admin`SELECT session_id,generation,consumed_at,revoked_at FROM feishu_admin.session_refresh_token ORDER BY id`,outbox:await service.db.admin`SELECT event_type,payload FROM feishu_admin.outbox_event ORDER BY id`,challenges:await service.db.admin`SELECT public_id,status,approved_auth_version,consumed_at,row_version FROM feishu_admin.qr_login_challenge ORDER BY id`,flows:await service.db.admin`SELECT public_id,state,first_factor_method,mfa_at,proof_version FROM feishu_admin.auth_flow ORDER BY id`,sessions:await service.db.admin`SELECT public_id,auth_method,auth_level,revoked_reason FROM feishu_admin.login_session ORDER BY id`,audit:await service.db.admin`SELECT event_type FROM feishu_admin.auth_event ORDER BY id`}))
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
async function publicPost(op:string,body:unknown){const r=await fetch(service.base+routes[op],{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});return{r,body:await r.json()}}
async function nativeBegin(overrides:Record<string,unknown>={}){const verifier=randomBytes(32).toString('base64url'),state='原生状态 &=# '+randomUUID(),deviceId=randomUUID(),request={client_id:'mokelay.ios',platform:'ios',device_id:deviceId,redirect_uri:'https://app.example.test/oauth/callback?fixed=1',code_challenge:createHash('sha256').update(verifier).digest('base64url'),code_challenge_method:'S256',state,...overrides};const r=await publicPost('NATIVE_AUTH_START',request),value=success(r);const url=new URL(value.authorize_url);expect(url.pathname).toBe(routes.NATIVE_AUTH_AUTHORIZE);expect(url.searchParams.get('request_id')).toBe(value.request_id);expect(r.r.headers.get('set-cookie')).toBeNull();return{request,verifier,id:value.request_id as string,expires:value.expires_at}}
async function nativeApprove(a:Awaited<ReturnType<typeof authorizer>>,n:Awaited<ReturnType<typeof nativeBegin>>){
 const entered=await(await fetch(service.base+routes.NATIVE_AUTH_AUTHORIZE+'?request_id='+n.id,{headers:{cookie:a.cookie,'x-account-context':a.session.public_id}})).json();expect(entered,JSON.stringify(entered)).toMatchObject({ok:true,data:{next_action:'approve'}})
 const r=await post(a.b,'NATIVE_AUTH_APPROVE',{request_id:n.id,confirmed:true},undefined,a.cookie),value=success(r),redirect=new URL(value.redirect_uri);expect(redirect.searchParams.get('state')).toBe(n.request.state);expect(redirect.searchParams.get('fixed')).toBe('1');expect(redirect.searchParams.get('code')).toMatch(/^nac_[A-Za-z0-9_-]{43}$/);expect(r.cookie).toBeUndefined();return redirect.searchParams.get('code')!
}
async function exchange(n:Awaited<ReturnType<typeof nativeBegin>>,code:string,overrides:Record<string,unknown>={}){return publicPost('NATIVE_TOKEN',{grant_type:'authorization_code',client_id:n.request.client_id,code,code_verifier:n.verifier,redirect_uri:n.request.redirect_uri,...overrides})}
async function nativeBearer(op:string,access:string,method='GET',extra:Record<string,string>={}){const r=await fetch(service.base+routes[op],{method,headers:{authorization:'Bearer '+access,...extra,...(method==='POST'?{'content-type':'application/json'}:{})},...(method==='POST'?{body:'{}'}:{})});return{r,body:await r.json()}}
async function nativeLogin(){const a=await authorizer(),n=await nativeBegin(),code=await nativeApprove(a,n),r=await exchange(n,code);expect(r.r.headers.get('set-cookie')).toBeNull();expect(r.r.headers.get('cache-control')).toBe('no-store');return{a,n,code,tokens:success(r)}}
it('LARK-AUTH-NATIVE-001: real browser password, PKCE, Bearer, rotation and device logout preserve the Web session and deliver a committed new-device Job',async()=>{
 const {a,n,code,tokens}=await nativeLogin(),db=service.db.admin
 expect(tokens).toMatchObject({token_type:'Bearer',auth_version:1});expect(tokens.expires_in).toBeGreaterThan(0);expect(tokens.expires_in).toBeLessThanOrEqual(300);expect(tokens.device_id).not.toBe(n.request.device_id)
 const[request]=await db`SELECT * FROM feishu_admin.native_auth_request WHERE public_id=${n.id}`;expect(request!.consumed_at).toBeTruthy();expect(request!.code_hash).toBe(createHmac('sha256',lookup).update('lark.auth.native.code.v1:'+code).digest('base64url'))
 const[s]=await db`SELECT * FROM feishu_admin.login_session WHERE public_id=${tokens.context_id}`;expect(s).toMatchObject({client_kind:'ios',native_client_id:'mokelay.ios',browser_session_id:null});expect(s!.device_id).toBeTruthy();expect(s!.token_hash).toBe(createHmac('sha256',lookup).update('lark.auth.native.refresh.v1:'+tokens.refresh_token).digest('base64url'));expect((await db`SELECT token_hash FROM feishu_admin.native_access_token WHERE session_id=${s!.id}`)[0]!.token_hash).toBe(createHmac('sha256',lookup).update('lark.auth.native.access.v1:'+tokens.access_token).digest('base64url'))
 const current=await nativeBearer('NATIVE_SESSION_GET',tokens.access_token);expect(success(current)).toMatchObject({context_id:tokens.context_id,device_id:tokens.device_id,auth_version:1});expect(current.r.headers.get('cache-control')).toBe('no-store');expect(current.r.headers.get('set-cookie')).toBeNull()
 const rotated=success(await publicPost('NATIVE_TOKEN',{grant_type:'refresh_token',client_id:'mokelay.ios',refresh_token:tokens.refresh_token}));expect(rotated.access_token).not.toBe(tokens.access_token);expect(rotated.refresh_token).not.toBe(tokens.refresh_token);expect(rotated.context_id).toBe(tokens.context_id)
 expect((await nativeBearer('NATIVE_SESSION_GET',tokens.access_token)).body.ok).toBe(false);success(await nativeBearer('NATIVE_SESSION_GET',rotated.access_token))
 expect(success(await nativeBearer('NATIVE_SESSION_REVOKE',rotated.access_token,'POST'))).toEqual({completed:true,context_id:tokens.context_id});expect((await nativeBearer('NATIVE_SESSION_GET',rotated.access_token)).body.ok).toBe(false)
 expect(await db`SELECT id FROM feishu_admin.native_access_token WHERE session_id=${s!.id} AND revoked_at IS NULL`).toHaveLength(0);expect(await db`SELECT id FROM feishu_admin.session_refresh_token WHERE session_id=${s!.id} AND revoked_at IS NULL`).toHaveLength(0)
 expect(await db`SELECT event_key FROM feishu_admin.outbox_event WHERE aggregate_key=${tokens.context_id} AND event_type='auth.session.revoked'`).toHaveLength(1)
 expect(await(await fetch(service.base+routes.DEVICES_LIST,{headers:{cookie:a.cookie,'x-account-context':a.session.public_id}})).json()).toMatchObject({ok:true})
 const worker=authWorker('auth.delivery', sql,'native-security',service.application.snapshot,service.application.runtime,e=>recordLarkEvidence('worker',e));for(let i=0;i<4&&await worker.runOnce();i++){}
 expect(deliveries.some(x=>x.message.template==='new_device'&&x.message.variables.context_id===tokens.context_id)).toBe(true);expect(await db`SELECT id FROM feishu_admin.platform_job WHERE state!='succeeded'`).toHaveLength(0)
},30000)
it('LARK-AUTH-NATIVE-002: unregistered clients, redirects, PKCE methods and lossy state never create authorization requests',async()=>{
 const n=await nativeBegin(),db=service.db.admin,before=(await db`SELECT id FROM feishu_admin.native_auth_request`).length
 for(const override of [{client_id:'unknown'},{platform:'android'},{redirect_uri:n.request.redirect_uri+'#fragment'},{redirect_uri:'https://evil.example.test/'},{code_challenge_method:'plain'},{code_challenge:'short'},{state:'\ud800'},{tenant_id:randomUUID()}])expect((await publicPost('NATIVE_AUTH_START',{...n.request,...override})).body).toMatchObject({ok:false,error:{code:'INVALID_ARGUMENT'}})
 expect(await db`SELECT id FROM feishu_admin.native_auth_request`).toHaveLength(before)
})
it('LARK-AUTH-NATIVE-003: original browser, account selector, CSRF and explicit approval are mandatory; authorization codes cannot be displayed twice',async()=>{
 const a=await authorizer(),n=await nativeBegin(),other=await service.browser();await nativeApprove(a,n)
 const foreign=await(await fetch(service.base+routes.NATIVE_AUTH_AUTHORIZE+'?request_id='+n.id,{headers:{cookie:other.cookie}})).json();expect(foreign).toMatchObject({ok:false,error:{code:'NATIVE_REQUEST_NOT_VISIBLE'}})
 expect((await post(a.b,'NATIVE_AUTH_APPROVE',{request_id:n.id,confirmed:true},undefined,a.cookie)).body).toMatchObject({ok:false,error:{code:'NATIVE_CODE_UNAVAILABLE'}})
 expect((await post(a.b,'NATIVE_AUTH_APPROVE',{request_id:n.id,confirmed:false},undefined,a.cookie)).body).toMatchObject({ok:false,error:{code:'INVALID_ARGUMENT'}})
 for(const headers of [{cookie:a.cookie,origin:service.base,'x-csrf-token':a.b.csrf},{cookie:a.cookie,origin:'https://evil.example.test','x-csrf-token':a.b.csrf,'x-account-context':a.session.public_id},{cookie:a.cookie,origin:service.base,'x-csrf-token':'wrong','x-account-context':a.session.public_id}]){
  const r=await fetch(service.base+routes.NATIVE_AUTH_APPROVE,{method:'POST',headers:{'content-type':'application/json',...headers} as Record<string,string>,body:JSON.stringify({request_id:n.id,confirmed:true})});expect((await r.json()).ok).toBe(false)
 }
 expect(await service.db.admin`SELECT id FROM feishu_admin.login_session WHERE client_kind!='web'`).toHaveLength(0)
})
it('LARK-AUTH-NATIVE-004: wrong verifier, client, redirect and code cannot consume the grant or revoke another session',async()=>{
 const a=await authorizer(),n=await nativeBegin(),code=await nativeApprove(a,n),db=service.db.admin
 for(const changes of [{code_verifier:'X'.repeat(43)},{client_id:'mokelay.android'},{redirect_uri:'https://app.example.test/oauth/callback?fixed=2'},{code:'nac_'+randomBytes(32).toString('base64url')}])expect((await exchange(n,code,changes)).body.ok).toBe(false)
 expect((await db`SELECT consumed_at FROM feishu_admin.native_auth_request WHERE public_id=${n.id}`)[0]!.consumed_at).toBeNull();expect(await db`SELECT id FROM feishu_admin.login_session WHERE client_kind!='web'`).toHaveLength(0)
 success(await exchange(n,code));expect((await db`SELECT revoked_at FROM feishu_admin.login_session WHERE id=${a.session.id}`)[0]!.revoked_at).toBeNull()
})
it('LARK-AUTH-NATIVE-005: concurrent code exchange consumes once and creates one device session and token family',async()=>{
 const a=await authorizer(),n=await nativeBegin(),code=await nativeApprove(a,n),results=await Promise.all([exchange(n,code),exchange(n,code)])
 expect(results.filter(r=>r.body.ok)).toHaveLength(1);expect(results.find(r=>!r.body.ok)!.body.error.code).toBe('INVALID_NATIVE_GRANT')
 expect(await service.db.admin`SELECT id FROM feishu_admin.login_session WHERE client_kind!='web'`).toHaveLength(1);expect(await service.db.admin`SELECT id FROM feishu_admin.native_access_token`).toHaveLength(1)
})
it('LARK-AUTH-NATIVE-006: code expiry, source revocation, changed epoch and membership removal reject exchange without creating a native session',async()=>{
 for(const mutation of ['code_expiry','source_revoke','epoch','membership','browser_revoke']){
  const a=await authorizer(),n=await nativeBegin(),code=await nativeApprove(a,n),db=service.db.admin
  if(mutation==='code_expiry')await db`UPDATE feishu_admin.native_auth_request SET code_expires_at=now()-interval '1 second' WHERE public_id=${n.id}`
  if(mutation==='source_revoke')await db`UPDATE feishu_admin.login_session SET revoked_at=now() WHERE id=${a.session.id}`
  if(mutation==='epoch')await db`UPDATE feishu_admin.tenant_account SET auth_version=auth_version+1 WHERE id=${a.a.account.id}`
  if(mutation==='membership')await db`UPDATE feishu_admin.member SET account_status='disabled' WHERE id=${a.a.member.id}`
  if(mutation==='browser_revoke')await db`UPDATE feishu_admin.browser_session SET revoked_at=now() WHERE id=${a.b.id}`
  expect((await exchange(n,code)).body.ok,mutation).toBe(false);expect((await db`SELECT consumed_at FROM feishu_admin.native_auth_request WHERE public_id=${n.id}`)[0]!.consumed_at).toBeNull();expect(await db`SELECT id FROM feishu_admin.login_session WHERE tenant_account_id=${a.a.account.id} AND client_kind!='web'`).toHaveLength(0)
 }
},30000)
it('LARK-AUTH-NATIVE-007: refresh reuse commits family revocation and Outbox before returning the error; no Web grace applies',async()=>{
 const {a,tokens}=await nativeLogin(),db=service.db.admin,next=success(await publicPost('NATIVE_TOKEN',{grant_type:'refresh_token',client_id:'mokelay.ios',refresh_token:tokens.refresh_token}))
 const reuse=await publicPost('NATIVE_TOKEN',{grant_type:'refresh_token',client_id:'mokelay.ios',refresh_token:tokens.refresh_token});expect(reuse.body).toMatchObject({ok:false,error:{code:'TOKEN_REUSE_DETECTED'}})
 expect((await nativeBearer('NATIVE_SESSION_GET',next.access_token)).body.ok).toBe(false);expect((await publicPost('NATIVE_TOKEN',{grant_type:'refresh_token',client_id:'mokelay.ios',refresh_token:next.refresh_token})).body.ok).toBe(false)
 expect((await db`SELECT revoked_reason FROM feishu_admin.login_session WHERE public_id=${tokens.context_id}`)[0]!.revoked_reason).toBe('native_token_reuse');expect(await db`SELECT event_key FROM feishu_admin.outbox_event WHERE aggregate_key=${tokens.context_id}`).toHaveLength(1)
 expect((await db`SELECT revoked_at FROM feishu_admin.login_session WHERE id=${a.session.id}`)[0]!.revoked_at).toBeNull()
})
it('LARK-AUTH-NATIVE-008: concurrent native refresh has one rotation followed by durable reuse revocation, with no live successor',async()=>{
 const {tokens}=await nativeLogin(),results=await Promise.all([1,2].map(()=>publicPost('NATIVE_TOKEN',{grant_type:'refresh_token',client_id:'mokelay.ios',refresh_token:tokens.refresh_token})))
 expect(results.filter(r=>r.body.ok)).toHaveLength(1);expect(results.find(r=>!r.body.ok)!.body.error.code).toBe('TOKEN_REUSE_DETECTED')
 expect((await nativeBearer('NATIVE_SESSION_GET',results.find(r=>r.body.ok)!.body.data.access_token)).body.ok).toBe(false)
 const[s]=await service.db.admin`SELECT id,generation FROM feishu_admin.login_session WHERE public_id=${tokens.context_id}`;expect(s!.generation).toBe('2');expect(await service.db.admin`SELECT id FROM feishu_admin.session_refresh_token WHERE session_id=${s!.id} AND revoked_at IS NULL`).toHaveLength(0)
})
it('LARK-AUTH-NATIVE-009: Bearer rejects mixed credentials and current device, epoch, audience, expiry and MFA policy changes',async()=>{
 const {a,tokens}=await nativeLogin(),db=service.db.admin
 const mixedHeaders:Record<string,string>[]=[{cookie:a.cookie},{'x-account-context':a.session.public_id}]
 for(const extra of mixedHeaders)expect((await nativeBearer('NATIVE_SESSION_GET',tokens.access_token,'GET',extra)).body).toMatchObject({ok:false,error:{code:'UNAUTHENTICATED'}})
 expect((await nativeBearer('NATIVE_SESSION_GET','staff.jwt.token')).body.ok).toBe(false)
 await db`UPDATE feishu_admin.managed_device SET trust_status='blocked' WHERE public_id=${tokens.device_id}`;expect((await nativeBearer('NATIVE_SESSION_GET',tokens.access_token)).body.error.code).toBe('DEVICE_BLOCKED');await db`UPDATE feishu_admin.managed_device SET trust_status='unknown' WHERE public_id=${tokens.device_id}`
 await db`UPDATE feishu_admin.native_access_token SET audience='another.service'`;expect((await nativeBearer('NATIVE_SESSION_GET',tokens.access_token)).body.ok).toBe(false);await db`UPDATE feishu_admin.native_access_token SET audience='mokelay.workspace'`
 const[expiry]=await db`SELECT expires_at FROM feishu_admin.native_access_token`;await db`UPDATE feishu_admin.native_access_token SET expires_at=now()-interval '1 second'`;expect((await nativeBearer('NATIVE_SESSION_GET',tokens.access_token)).body.ok).toBe(false);await db`UPDATE feishu_admin.native_access_token SET expires_at=${expiry!.expires_at}`
 await db`UPDATE feishu_admin.tenant_account SET mfa_enabled=true WHERE id=${a.a.account.id}`;expect((await nativeBearer('NATIVE_SESSION_GET',tokens.access_token)).body.ok).toBe(false);await db`UPDATE feishu_admin.tenant_account SET mfa_enabled=false,auth_version=auth_version+1 WHERE id=${a.a.account.id}`
 expect((await nativeBearer('NATIVE_SESSION_GET',tokens.access_token)).body.ok).toBe(false)
})
it('LARK-AUTH-NATIVE-010: audit failure rolls back code consumption, device, session, access, refresh and notification writes',async()=>{
 const a=await authorizer(),n=await nativeBegin(),code=await nativeApprove(a,n),db=service.db.admin
 await db.unsafe(`CREATE OR REPLACE FUNCTION feishu_admin.reject_native_test_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.intent='native' THEN RAISE EXCEPTION 'synthetic native audit rejection'; END IF; RETURN NEW; END $$; CREATE TRIGGER native_test_audit BEFORE INSERT ON feishu_admin.login_event FOR EACH ROW EXECUTE FUNCTION feishu_admin.reject_native_test_audit()`)
 try{expect((await exchange(n,code)).body.ok).toBe(false);expect((await db`SELECT consumed_at FROM feishu_admin.native_auth_request WHERE public_id=${n.id}`)[0]!.consumed_at).toBeNull();expect(await db`SELECT id FROM feishu_admin.login_session WHERE client_kind!='web'`).toHaveLength(0);expect(await db`SELECT id FROM feishu_admin.managed_device`).toHaveLength(0);expect(await db`SELECT id FROM feishu_admin.native_access_token`).toHaveLength(0);expect(await db`SELECT id FROM feishu_admin.auth_delivery WHERE target_account_id=${a.a.account.id}`).toHaveLength(1)}
 finally{await db.unsafe('DROP TRIGGER native_test_audit ON feishu_admin.login_event; DROP FUNCTION feishu_admin.reject_native_test_audit()')}
 success(await exchange(n,code))
})
it('LARK-AUTH-NATIVE-011: stale browser proof requires reauthentication and wrong-client refresh never revokes the rightful family',async()=>{
 const {a,tokens}=await nativeLogin(),db=service.db.admin,n=await nativeBegin()
 const entered=await(await fetch(service.base+routes.NATIVE_AUTH_AUTHORIZE+'?request_id='+n.id,{headers:{cookie:a.b.cookie}})).json();expect(entered,JSON.stringify(entered)).toMatchObject({ok:true,data:{next_action:'login'}})
 await db`UPDATE feishu_admin.login_session SET auth_time=now()-interval '301 seconds' WHERE id=${a.session.id}`
 expect((await post(a.b,'NATIVE_AUTH_APPROVE',{request_id:n.id,confirmed:true},undefined,a.cookie)).body).toMatchObject({ok:false,error:{code:'NATIVE_APPROVAL_REQUIRED'}})
 expect((await publicPost('NATIVE_TOKEN',{grant_type:'refresh_token',client_id:'mokelay.android',refresh_token:tokens.refresh_token})).body.ok).toBe(false);success(await nativeBearer('NATIVE_SESSION_GET',tokens.access_token));success(await publicPost('NATIVE_TOKEN',{grant_type:'refresh_token',client_id:'mokelay.ios',refresh_token:tokens.refresh_token}))
})
async function phoneCommand(op:string,access:string,body:unknown){const r=await fetch(service.base+routes[op],{method:'POST',headers:{authorization:'Bearer '+access,'content-type':'application/json','idempotency-key':randomUUID()},body:JSON.stringify(body)});return{r,body:await r.json()}}
it('LARK-AUTH-NATIVE-012: a real native Bearer authorizes QR and the original browser completes without fabricating a source browser',async()=>{
 const {a,tokens}=await nativeLogin(),b=await service.browser(),q=await create(b)
 expect(success(await nativeBearer('DEVICES_LIST',tokens.access_token)).items.some((i:any)=>i.context_id===tokens.context_id)).toBe(true)
 success(await phoneCommand('QR_SCAN',tokens.access_token,{scan_secret:q.secret}));success(await phoneCommand('QR_APPROVE',tokens.access_token,{challenge_id:q.id,scan_secret:q.secret,account_id:a.a.account.public_id,confirmed:true}))
 const r=await post(b,'QR_CONSUME',{challenge_id:q.id});expect(success(r).next_action).toBe('COMPLETE');expect(success(await post(b,'AUTH_COMPLETE',{flow_id:q.flow}))).toMatchObject({account_id:a.a.account.public_id,auth_level:'single'})
 const[s]=await service.db.admin`SELECT browser_session_id FROM feishu_admin.login_session WHERE public_id=${tokens.context_id}`;expect(s!.browser_session_id).toBeNull()
})
it('LARK-AUTH-NATIVE-013: native QR rejection is terminal and revoked or blocked source devices cannot leave a usable approved proof',async()=>{
 const {a,tokens}=await nativeLogin(),b=await service.browser(),q=await create(b)
 success(await phoneCommand('QR_SCAN',tokens.access_token,{scan_secret:q.secret}));success(await phoneCommand('QR_REJECT',tokens.access_token,{challenge_id:q.id,scan_secret:q.secret}));expect((await post(b,'QR_CONSUME',{challenge_id:q.id})).body.ok).toBe(false)
 for(const revoke of [false,true]){
  const q2=await create(b);success(await phoneCommand('QR_SCAN',tokens.access_token,{scan_secret:q2.secret}));success(await phoneCommand('QR_APPROVE',tokens.access_token,{challenge_id:q2.id,scan_secret:q2.secret,account_id:a.a.account.public_id,confirmed:true}))
  if(revoke)success(await nativeBearer('NATIVE_SESSION_REVOKE',tokens.access_token,'POST'));else await service.db.admin`UPDATE feishu_admin.managed_device SET trust_status='blocked' WHERE public_id=${tokens.device_id}`
  expect((await post(b,'QR_CONSUME',{challenge_id:q2.id})).body.ok).toBe(false);expect((await service.db.admin`SELECT consumed_at FROM feishu_admin.qr_login_challenge WHERE public_id=${q2.id}`)[0]!.consumed_at).toBeNull()
  if(!revoke)await service.db.admin`UPDATE feishu_admin.managed_device SET trust_status='unknown' WHERE public_id=${tokens.device_id}`
 }
},30000)
it('LARK-AUTH-NATIVE-014: account device admission is bounded and reauthorizing one installation replaces only its existing native family',async()=>{
 const {a,n,tokens}=await nativeLogin(),others:any[]=[]
 for(let i=0;i<3;i++){const request=await nativeBegin(),code=await nativeApprove(a,request);others.push(success(await exchange(request,code)))}
 const excess=await nativeBegin(),code=await nativeApprove(a,excess);expect((await exchange(excess,code)).body).toMatchObject({ok:false,error:{code:'DEVICE_LIMIT_REACHED'}})
 expect(await service.db.admin`SELECT id FROM feishu_admin.managed_device`).toHaveLength(4);expect((await service.db.admin`SELECT consumed_at FROM feishu_admin.native_auth_request WHERE public_id=${excess.id}`)[0]!.consumed_at).toBeNull()
 const replace=await nativeBegin({device_id:n.request.device_id}),replacement=success(await exchange(replace,await nativeApprove(a,replace)))
 expect(replacement.device_id).toBe(tokens.device_id);expect(replacement.context_id).not.toBe(tokens.context_id);expect((await nativeBearer('NATIVE_SESSION_GET',tokens.access_token)).body.ok).toBe(false)
 for(const other of others)success(await nativeBearer('NATIVE_SESSION_GET',other.access_token))
 expect(await service.db.admin`SELECT id FROM feishu_admin.login_session WHERE revoked_at IS NULL`).toHaveLength(5)
},30000)
it('LARK-AUTH-NATIVE-015: failed public grants retain proof-scoped rate counters and return a real bounded retry time',async()=>{
 const invalid={grant_type:'authorization_code',client_id:'mokelay.ios',code:'nac_'+randomBytes(32).toString('base64url'),code_verifier:randomBytes(32).toString('base64url'),redirect_uri:'https://app.example.test/oauth/callback?fixed=1'},db=service.db.admin,key=createHmac('sha256',lookup).update('auth.native.subject.code:mokelay.ios:'+createHmac('sha256',lookup).update('lark.auth.native.code.v1:'+invalid.code).digest('base64url')).digest('base64url')
 expect((await publicPost('NATIVE_TOKEN',invalid)).body.ok).toBe(false);expect((await db`SELECT attempt_count FROM feishu_admin.auth_rate_limit_bucket WHERE key_hash=${key}`)[0]!.attempt_count).toBe(1)
 await db`UPDATE feishu_admin.auth_rate_limit_bucket SET attempt_count=99 WHERE key_hash=${key}`
 expect((await publicPost('NATIVE_TOKEN',invalid)).body.error.code).not.toBe('RATE_LIMITED');const limited=await publicPost('NATIVE_TOKEN',invalid);expect(limited.body).toMatchObject({ok:false,error:{code:'RATE_LIMITED'}});expect(Date.parse(limited.body.error.details.retry_at)).toBeGreaterThan(Date.now());expect(Number(limited.r.headers.get('retry-after'))).toBeGreaterThan(0)
 expect(await db`SELECT id FROM feishu_admin.login_session`).toHaveLength(0)
})
it('LARK-AUTH-NATIVE-016: tenant and account revocation barriers wait for prior restricted read transactions; after commit new Bearer commands cannot pass',async()=>{
 for(const barrier of ['tenant','account']){
 const {a,tokens}=await nativeLogin(),appSql=await roleProbe();let pending:ReturnType<typeof nativeBearer>|undefined,settled=false
 try{
  await appSql.read('BEGIN');await appSql.context('tenant_id',String(a.a.tenant.id))
  if(barrier==='tenant')expect(await appSql.read('SELECT id FROM feishu_admin.tenant WHERE id=? FOR SHARE',[a.a.tenant.id])).toHaveLength(1);else expect(await appSql.read('SELECT id FROM feishu_admin.tenant_account WHERE id=? FOR SHARE',[a.a.account.id])).toHaveLength(1)
  const[{pid}]=await appSql.read(service.db.dialect==='mysql'?'SELECT CONNECTION_ID() AS pid':'SELECT pg_backend_pid() AS pid')
  pending=nativeBearer('NATIVE_SESSION_REVOKE',tokens.access_token,'POST');pending.then(()=>{settled=true})
  let blocked=false;const deadline=Date.now()+3500
  while(Date.now()<deadline){
   const rows=service.db.dialect==='mysql'?await service.db.admin`SELECT w.REQUESTING_THREAD_ID FROM performance_schema.data_lock_waits w JOIN performance_schema.threads t ON t.THREAD_ID=w.BLOCKING_THREAD_ID WHERE t.PROCESSLIST_ID=${pid}`:await service.db.admin`SELECT pid FROM pg_stat_activity WHERE ${pid}::integer=ANY(pg_blocking_pids(pid))`
   if(rows.length){blocked=true;break}await new Promise(done=>setTimeout(done,30))
  }
  expect(blocked).toBe(true);expect(settled).toBe(false)
  expect(await appSql.read('SELECT id FROM feishu_admin.login_session WHERE public_id=? AND revoked_at IS NULL',[tokens.context_id])).toHaveLength(1)
  await appSql.read('COMMIT')
  expect(success(await pending!)).toEqual({completed:true,context_id:tokens.context_id});expect((await nativeBearer('NATIVE_SESSION_GET',tokens.access_token)).body.ok).toBe(false)
 }finally{await appSql.read('ROLLBACK');await appSql.close();if(pending)await pending}
 }
},20000)
it('LARK-AUTH-NATIVE-017: account isolation, refresh client binding and routing privileges hold on the complete restricted database model',async()=>{
 const first=await nativeLogin(),second=await nativeLogin(),appSql=await roleProbe(),restricted=await roleProbe(service.db.workerUrl)
 try{
  await appSql.context('tenant_id',String(first.a.a.tenant.id));expect(await appSql.read('SELECT id FROM feishu_admin.login_session WHERE public_id=?',[second.tokens.context_id])).toHaveLength(0)
  const denied=await(await fetch(service.base+routes.NATIVE_SESSION_GET+'?tenant_id='+second.a.a.tenant.public_id,{headers:{authorization:'Bearer '+first.tokens.access_token}})).json();expect(denied).toMatchObject({ok:false,error:{code:'INVALID_ARGUMENT'}})
  expect(success(await nativeBearer('NATIVE_SESSION_GET',first.tokens.access_token)).context_id).toBe(first.tokens.context_id)
  await expectRoleDenied(restricted.call('resolve_native_access_route',['x'.repeat(43)]))
  await expectRoleDenied(restricted.call('resolve_native_refresh_route',['x'.repeat(43),'mokelay.ios']))
  await expectRoleDenied(restricted.read('SELECT code_hash FROM feishu_admin.native_auth_request'))
  success(await nativeBearer('NATIVE_SESSION_REVOKE',first.tokens.access_token,'POST'));success(await nativeBearer('NATIVE_SESSION_GET',second.tokens.access_token))
 }finally{await appSql.close();await restricted.close()}
})
// Native limits are scoped independently of an enterprise's shared NAT.
async function seedNativeBucket(key:string,count=100,dimension='identifier'){
 await service.db.admin`INSERT INTO feishu_admin.auth_rate_limit_bucket(dimension,key_hash,window_start,window_seconds,attempt_count,expires_at) VALUES (${dimension},${key},date_trunc('hour',now()),3600,${count},date_trunc('hour',now())+interval '1 hour') ON CONFLICT(dimension,key_hash,window_start,window_seconds) DO UPDATE SET attempt_count=EXCLUDED.attempt_count`
}
function nativeLimitKey(value:string){return createHmac('sha256',lookup).update(value).digest('base64url')}
it('LARK-AUTH-NATIVE-018: shared NAT risk never blocks independent installations, code exchanges or authenticated refreshes',async()=>{
 for(const action of ['start','code','refresh'])await seedNativeBucket(nativeLimitKey(`auth.native.${action}:mokelay.ios:127.0.0.1`),100,'ip')
 const first=await nativeLogin(),second=await nativeLogin()
 for(const client of [first,second]){
  const value=success(await publicPost('NATIVE_TOKEN',{grant_type:'refresh_token',client_id:'mokelay.ios',refresh_token:client.tokens.refresh_token}))
  expect(value.context_id).toBe(client.tokens.context_id);success(await nativeBearer('NATIVE_SESSION_GET',value.access_token))
 }
 const events=await service.db.admin`SELECT intent,subject_hmac FROM feishu_admin.auth_event WHERE event_type='native.source_risk' ORDER BY intent`
 expect(events.map(x=>x.intent)).toEqual(['native_code','native_refresh','native_start']);expect(events.every(x=>/^[A-Za-z0-9_-]{43}$/.test(x.subject_hmac))).toBe(true)
 expect((await service.db.admin`SELECT attempt_count FROM feishu_admin.auth_rate_limit_bucket WHERE dimension='ip' AND key_hash=${nativeLimitKey('auth.native.refresh:mokelay.ios:127.0.0.1')}`)[0]!.attempt_count).toBe(102)
},30000)
it('LARK-AUTH-NATIVE-019: rotation shares a stable session budget, preserves another device and cannot suppress old-token revocation',async()=>{
 const {a,tokens}=await nativeLogin(),other=await nativeBegin(),otherTokens=success(await exchange(other,await nativeApprove(a,other))),db=service.db.admin
 const key=nativeLimitKey('auth.native.session.refresh:mokelay.ios:'+tokens.context_id);await seedNativeBucket(key,99)
 const rotated=success(await publicPost('NATIVE_TOKEN',{grant_type:'refresh_token',client_id:'mokelay.ios',refresh_token:tokens.refresh_token})),request={grant_type:'refresh_token',client_id:'mokelay.ios',refresh_token:rotated.refresh_token}
 for(let i=0;i<2;i++){const denied=await publicPost('NATIVE_TOKEN',request);expect(denied.body).toMatchObject({ok:false,error:{code:'RATE_LIMITED'}});expect(Number(denied.r.headers.get('retry-after'))).toBeGreaterThan(0)}
 expect((await db`SELECT attempt_count FROM feishu_admin.auth_rate_limit_bucket WHERE key_hash=${key}`)[0]!.attempt_count).toBe(100)
 const tokenHash=nativeLimitKey('lark.auth.native.refresh.v1:'+rotated.refresh_token)
 expect((await db`SELECT attempt_count FROM feishu_admin.auth_rate_limit_bucket WHERE key_hash=${nativeLimitKey('auth.native.subject.refresh:mokelay.ios:'+tokenHash)}`)[0]!.attempt_count).toBe(2)
 expect((await db`SELECT consumed_at FROM feishu_admin.session_refresh_token WHERE token_hash=${tokenHash}`)[0]!.consumed_at).toBeNull();success(await nativeBearer('NATIVE_SESSION_GET',rotated.access_token))
 const otherRotated=success(await publicPost('NATIVE_TOKEN',{grant_type:'refresh_token',client_id:'mokelay.ios',refresh_token:otherTokens.refresh_token}));success(await nativeBearer('NATIVE_SESSION_GET',otherRotated.access_token))
 const reuse=await publicPost('NATIVE_TOKEN',{grant_type:'refresh_token',client_id:'mokelay.ios',refresh_token:tokens.refresh_token});expect(reuse.body).toMatchObject({ok:false,error:{code:'TOKEN_REUSE_DETECTED'}})
 expect((await db`SELECT revoked_reason FROM feishu_admin.login_session WHERE public_id=${tokens.context_id}`)[0]!.revoked_reason).toBe('native_token_reuse');success(await nativeBearer('NATIVE_SESSION_GET',otherRotated.access_token))
},30000)
it('LARK-AUTH-NATIVE-020: source-risk audit is atomic and one noisy installation cannot spend another installation budget',async()=>{
 const initial=await nativeBegin(),db=service.db.admin,source=nativeLimitKey('auth.native.start:mokelay.ios:127.0.0.1'),subject=nativeLimitKey('auth.native.subject.start:mokelay.ios:'+initial.request.device_id+':127.0.0.1')
 await seedNativeBucket(subject);expect((await publicPost('NATIVE_AUTH_START',initial.request)).body).toMatchObject({ok:false,error:{code:'RATE_LIMITED'}})
 await seedNativeBucket(source,100,'ip')
 await db.unsafe("CREATE FUNCTION feishu_admin.fail_native_risk_test() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.event_type='native.source_risk' THEN RAISE EXCEPTION 'injected native risk audit'; END IF; RETURN NEW; END $$")
 await db.unsafe('CREATE TRIGGER fail_native_risk_test BEFORE INSERT ON feishu_admin.auth_event FOR EACH ROW EXECUTE FUNCTION feishu_admin.fail_native_risk_test()')
 try{
  expect((await publicPost('NATIVE_AUTH_START',{...initial.request,device_id:randomUUID()})).body.ok).toBe(false)
  expect(await db`SELECT id FROM feishu_admin.native_auth_request`).toHaveLength(1);expect((await db`SELECT attempt_count FROM feishu_admin.auth_rate_limit_bucket WHERE key_hash=${source}`)[0]!.attempt_count).toBe(100)
 }finally{await db.unsafe('DROP TRIGGER fail_native_risk_test ON feishu_admin.auth_event');await db.unsafe('DROP FUNCTION feishu_admin.fail_native_risk_test()')}
 await nativeBegin();expect(await db`SELECT id FROM feishu_admin.native_auth_request`).toHaveLength(2);expect(await db`SELECT event_key FROM feishu_admin.auth_event WHERE event_type='native.source_risk'`).toHaveLength(1)
})

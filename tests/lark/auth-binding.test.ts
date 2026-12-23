import { roleProbe, expectRoleDenied } from '../helpers/lark-role-probe'
import { openWorkerDatabase, type WorkerDatabase } from '../../server/utils/lark/worker'
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import postgres from 'postgres'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest'
import { hashPassword } from 'mokelay-server-core/utils/password'
import { authService } from '../helpers/lark-auth'
import { authWorker } from '../helpers/lark-auth-worker'
import { auditedFetch as fetch, recordLarkEvidence } from '../helpers/lark-evidence'

let service:Awaited<ReturnType<typeof authService>>,routes:Record<string,string>,verifier:string
const lookup=randomBytes(32),identifierKey=randomBytes(32),otpKey=randomBytes(32),contactKey=randomBytes(32),saved:Record<string,string|undefined>={},password='Binding test password with enough entropy!'
const deliveries:any[]=[],provider=createServer(async(req,res)=>{let raw='';for await(const chunk of req)raw+=chunk;deliveries.push(JSON.parse(raw));res.writeHead(202,{'content-type':'application/json'});res.end(JSON.stringify({accepted:true,message_id:randomUUID()}))})
beforeAll(async()=>{
 await new Promise<void>(done=>provider.listen(0,'127.0.0.1',done))
 for(const[k,v]of Object.entries({LARK_CONTACTS_RECEIPT_KEY_B64:randomBytes(32).toString('base64'),LARK_AUTH_LOOKUP_KEY_B64:lookup.toString('base64'),LARK_AUTH_IDENTIFIER_KEY_B64:identifierKey.toString('base64'),LARK_AUTH_OTP_KEY_B64:otpKey.toString('base64'),LARK_AUTH_DELIVERY_KEY_B64:randomBytes(32).toString('base64'),LARK_ORGANIZATION_CONTACT_KEY_B64:contactKey.toString('base64'),LARK_AUTH_DELIVERY_URL:`http://127.0.0.1:${(provider.address() as {port:number}).port}/send`})) {saved[k]=process.env[k];process.env[k]=v}
 service=await authService();const manifest=JSON.parse(await readFile('server/assets/lark/manifest.json','utf8'));routes=Object.fromEntries(manifest.http.map((e:any)=>[e.origin.operationId,e.path]));verifier=await hashPassword(password,{algorithm:'argon2id',memoryKiB:19456,iterations:2})
},120_000)
beforeEach(async()=>{deliveries.length=0;await service.db.admin`TRUNCATE feishu_admin.tenant,feishu_admin.browser_session,feishu_admin.login_identifier,feishu_admin.auth_event,feishu_admin.auth_idempotency,feishu_admin.platform_job,feishu_admin.platform_consumer_receipt,feishu_admin.auth_rate_limit_bucket CASCADE`})
afterEach(async()=>recordLarkEvidence('database',{bindings:await service.db.admin`SELECT tenant_id,tenant_account_id,identifier_id,revoked_at FROM feishu_admin.tenant_account_identifier ORDER BY id`,sessions:await service.db.admin`SELECT public_id,auth_version,revoked_reason FROM feishu_admin.login_session ORDER BY id`,audits:await service.db.admin`SELECT event_type,outcome FROM feishu_admin.auth_event WHERE event_type='binding.changed' ORDER BY id`}))
afterAll(async()=>{if(service)await service.close();provider.closeAllConnections();await new Promise<void>(done=>provider.close(()=>done()));for(const[k,v]of Object.entries(saved))if(v===undefined)delete process.env[k];else process.env[k]=v})
type Browser=Awaited<ReturnType<typeof service.browser>>
async function request(b:Browser,operation:string,body:unknown,key:string=randomUUID(),headers:Record<string,string>={}){const response=await fetch(service.base+routes[operation],{method:'POST',headers:{'content-type':'application/json',origin:service.base,cookie:b.cookie,'x-csrf-token':b.csrf,'idempotency-key':key,...headers},body:JSON.stringify(body)});return{response,body:await response.json()}}
async function post(b:Browser,operation:string,body:unknown,key?:string,headers?:Record<string,string>){return(await request(b,operation,body,key,headers)).body}
async function identifier(kind:string,value:string){
 const issuer=kind==='email'?'email:exact-local':'phone:e164',digest=createHmac('sha256',lookup).update(`auth.identifier.v1:${kind}:${issuer}:${value}`).digest('base64url'),nonce=randomBytes(12),cipher=createCipheriv('aes-256-gcm',identifierKey,nonce)
 cipher.setAAD(Buffer.from('auth.identifier.v1:'+digest));const encrypted=Buffer.concat([cipher.update(value),cipher.final()]),data=Buffer.from('v1.'+Buffer.concat([nonce,cipher.getAuthTag(),encrypted]).toString('base64url'))
 const[i]=await service.db.admin`INSERT INTO feishu_admin.login_identifier(kind,issuer,normalized_hmac,ciphertext,key_ref) VALUES (${kind},${issuer},${digest},${data},'lark.auth.identifier') ON CONFLICT(kind,issuer,normalized_hmac) DO UPDATE SET status=feishu_admin.login_identifier.status RETURNING id`;return i!
}
async function fixture(kind='email',sync=false,options:{same?:boolean,value?:string,realDelivery?:boolean}={}){
 const b=await service.browser(),a=await service.account(b),db=service.db.admin,email=randomUUID()+'@example.test',old=await identifier('email',email)
 await db`INSERT INTO feishu_admin.tenant_account_credential(tenant_id,tenant_account_id,kind,credential_key,status,verifier,enabled_at) VALUES (${a.tenant.id},${a.account.id},'password',${randomUUID()},'enabled',${verifier},now())`
 const[seed]=await db`INSERT INTO feishu_admin.auth_flow(browser_session_id,intent,return_path,expires_at) VALUES (${b.id},'login','/',now()+interval '5 minutes') RETURNING id`
 await db`INSERT INTO feishu_admin.tenant_account_identifier(tenant_id,tenant_account_id,identifier_id,verified_at,bound_at,verification_flow_id) VALUES (${a.tenant.id},${a.account.id},${old.id},now(),now(),${seed!.id})`
 const headers={cookie:a.cookie,'x-account-context':a.session.public_id},flow=await post(b,'AUTH_FLOW_CREATE',{intent:'change_binding',return_path:'/'},undefined,headers);expect(flow,JSON.stringify(flow)).toMatchObject({ok:true});const flowId=flow.data.flow_id
 expect(await post(b,'AUTH_PASSWORD_VERIFY',{flow_id:flowId,identifier:{kind:'email',value:email},password},undefined,headers)).toMatchObject({ok:true,data:{next_action:'COMPLETE'}})
 const value=options.same?email:options.value??(kind==='email'?randomUUID()+'@example.test':'+658'+String(Math.floor(Math.random()*10000000)).padStart(7,'0')),next=await identifier(kind,value),challengeId=randomUUID();let challenge=challengeId,code='345678'
 if(options.realDelivery){
  const sent=await post(b,'AUTH_OTP_SEND',{flow_id:flowId,identifier:{kind,value},purpose:'change_binding'},undefined,headers);expect(sent,JSON.stringify(sent)).toMatchObject({ok:true,data:{status:'pending'}});challenge=sent.data.challenge_id
  const workerSql=await openWorkerDatabase(service.db.workerUrl, 2);try{const worker=authWorker('auth.delivery', workerSql,'binding-proof',service.application.snapshot,service.application.runtime,e=>recordLarkEvidence('worker',e));expect(await worker.runOnce()).toBe(true);code=deliveries.at(-1).message.variables.code;expect(code).toMatch(/^[0-9]{6}$/)}finally{await workerSql.end()}
 }else{
  const digest=createHmac('sha256',otpKey).update(`auth.otp.v1:${challenge}:change_binding:${code}`).digest('base64url')
  await db`INSERT INTO feishu_admin.auth_challenge(public_id,flow_id,identifier_id,purpose,code_digest,key_ref,status,sent_at,resend_after,expires_at) SELECT ${challenge},id,${next.id},'change_binding',${digest},'lark.auth.otp','sent',now(),now(),now()+interval '5 minutes' FROM feishu_admin.auth_flow WHERE public_id=${flowId}`
 }
 expect(await post(b,'AUTH_OTP_VERIFY',{flow_id:flowId,challenge_id:challenge,code},undefined,headers)).toMatchObject({ok:true,data:{target_account_id:a.account.public_id}})
 const parameters={flow_id:flowId,new_identifier:{kind,value},new_challenge_id:challenge,sync_member_contact:sync},grantRequest={flow_id:flowId,purpose:'binding_change',operation_input:{operation_id:'BINDING_CHANGE',path_parameters:{},parameters}},grant=await post(b,'AUTH_GRANT_CREATE',grantRequest,undefined,headers);expect(grant,JSON.stringify(grant)).toMatchObject({ok:true})
 return{b,a,old,next,email,flowId,headers,grantRequest,body:{...parameters,proof:{grant_id:grant.data.grant_id,grant_secret:grant.data.grant_secret}}}
}
type Fixture=Awaited<ReturnType<typeof fixture>>
async function allow(f:Fixture,base='all',permission='member.contact.update'){
 const db=service.db.admin,[scope]=await db`INSERT INTO feishu_admin.scope_set(tenant_id,name,base_mode) VALUES (${f.a.tenant.id},'Contact scope',${base}) RETURNING id`,[role]=await db`INSERT INTO feishu_admin.admin_role(tenant_id,code,name) VALUES (${f.a.tenant.id},${randomUUID()},'Contact editor') RETURNING id`
 await db`INSERT INTO feishu_admin.admin_role_grant(tenant_id,role_id,permission_id,scope_id) SELECT ${f.a.tenant.id},${role!.id},id,${scope!.id} FROM feishu_admin.permission WHERE code=${permission}`
 const[assignment]=await db`INSERT INTO feishu_admin.admin_assignment(tenant_id,role_id,member_id) VALUES (${f.a.tenant.id},${role!.id},${f.a.member.id}) RETURNING id`
 return{scope:scope!,role:role!,assignment:assignment!}
}
it('LARK-AUTH-BIND-001: real password and new OTP authorize only one account; atomic renewal returns a fresh cookie and revokes old families',async()=>{
 const f=await fixture(),other=await fixture(),key=randomUUID(),db=service.db.admin,r=await request(f.b,'BINDING_CHANGE',f.body,key,f.headers);expect(r.body,JSON.stringify(r.body)).toMatchObject({ok:true,data:{account_id:f.a.account.public_id,tenant_id:f.a.tenant.public_id,auth_level:'single'}})
 expect(r.body.data.context_id).not.toBe(f.a.session.public_id);const cookies=r.response.headers.getSetCookie();expect(cookies).toHaveLength(2);expect(cookies[0]).toContain('__Host-auth_'+f.a.session.public_id+'=');expect(cookies[0]).toContain('Max-Age=0');expect(cookies[1]).toContain('__Host-auth_'+r.body.data.context_id+'=');expect(cookies[1]).toContain('HttpOnly');expect(cookies[1]).toContain('Secure')
 expect(await db`SELECT identifier_id FROM feishu_admin.tenant_account_identifier WHERE tenant_account_id=${f.a.account.id} AND revoked_at IS NULL`).toEqual([{identifier_id:f.next.id}]);expect((await db`SELECT auth_version FROM feishu_admin.tenant_account WHERE id=${f.a.account.id}`)[0]?.auth_version).toBe('2')
 expect((await db`SELECT revoked_reason FROM feishu_admin.login_session WHERE id=${f.a.session.id}`)[0]?.revoked_reason).toBe('binding_changed');expect((await db`SELECT revoked_at FROM feishu_admin.login_session WHERE id=${other.a.session.id}`)[0]?.revoked_at).toBeNull();expect(await db`SELECT id FROM feishu_admin.session_refresh_token WHERE tenant_id=${f.a.tenant.id}`).toHaveLength(1)
 const currentCookie=f.b.cookie+'; '+cookies[1]!.split(';')[0],currentHeaders={cookie:currentCookie,'x-account-context':r.body.data.context_id},security=await(await fetch(service.base+routes.ACCOUNT_SECURITY_GET,{headers:currentHeaders})).json();expect(security).toMatchObject({ok:true})
 const replay=await request(f.b,'BINDING_CHANGE',f.body,key,{...f.headers,cookie:currentCookie});expect(replay.body).toEqual(r.body);expect(replay.response.headers.getSetCookie()).toHaveLength(0)
 expect(await post(f.b,'BINDING_CHANGE',f.body,key,f.headers)).toMatchObject({ok:false,error:{code:'ONE_TIME_RESULT_UNAVAILABLE'}});expect(await post(f.b,'BINDING_CHANGE',f.body,undefined,currentHeaders)).toMatchObject({ok:false,error:{code:'PURPOSE_MISMATCH'}})
 expect(JSON.stringify(await db`SELECT * FROM feishu_admin.auth_idempotency WHERE idempotency_key=${key}`)).not.toContain(cookies[1]!.split('=')[1]!.split(';')[0]);expect(await db`SELECT id FROM feishu_admin.auth_event WHERE event_type='binding.changed'`).toHaveLength(1)
},30000)
it('LARK-AUTH-BIND-002: unchanged identifier consumes the command once without incrementing epoch or renewing the session',async()=>{
 const f=await fixture('email',false,{same:true}),key=randomUUID(),body:any={...f.body};delete body.sync_member_contact
 const r=await request(f.b,'BINDING_CHANGE',body,key,f.headers);expect(r.body,JSON.stringify(r.body)).toMatchObject({ok:true,data:{context_id:f.a.session.public_id}});expect(r.response.headers.getSetCookie()).toHaveLength(0)
 expect(await post(f.b,'BINDING_CHANGE',f.body,key,f.headers)).toEqual(r.body);expect((await service.db.admin`SELECT auth_version FROM feishu_admin.tenant_account WHERE id=${f.a.account.id}`)[0]?.auth_version).toBe('1');expect(await service.db.admin`SELECT id FROM feishu_admin.login_session WHERE tenant_account_id=${f.a.account.id}`).toHaveLength(1);expect(await service.db.admin`SELECT id FROM feishu_admin.auth_delivery WHERE kind='binding_changed'`).toHaveLength(0)
},30000)
it('LARK-AUTH-BIND-003: new-channel proof must be consumed, live, exact-purpose, exact-identifier and from the same flow',async()=>{
 for(const mode of ['unconsumed','expired','purpose','identifier','flow']){
  const f=await fixture(),db=service.db.admin
  if(mode==='unconsumed')await db`UPDATE feishu_admin.auth_challenge SET status='sent',consumed_at=NULL WHERE public_id=${f.body.new_challenge_id}`
  if(mode==='expired')await db`UPDATE feishu_admin.auth_challenge SET expires_at=now()-interval '1 second' WHERE public_id=${f.body.new_challenge_id}`
  if(mode==='purpose')await db`UPDATE feishu_admin.auth_challenge SET purpose='reset' WHERE public_id=${f.body.new_challenge_id}`
  if(mode==='identifier')await db`UPDATE feishu_admin.auth_challenge SET identifier_id=${f.old.id} WHERE public_id=${f.body.new_challenge_id}`
  if(mode==='flow'){const[g]=await db`INSERT INTO feishu_admin.auth_flow(browser_session_id,intent,return_path,expires_at) VALUES (${f.b.id},'change_binding','/',now()+interval '5 minutes') RETURNING id`;await db`UPDATE feishu_admin.auth_challenge SET flow_id=${g!.id} WHERE public_id=${f.body.new_challenge_id}`}
  expect(await post(f.b,'BINDING_CHANGE',f.body,undefined,f.headers)).toMatchObject({ok:false,error:{code:mode==='expired'?'CHALLENGE_EXPIRED':'NEW_CHANNEL_NOT_VERIFIED'}});expect((await db`SELECT consumed_at FROM feishu_admin.auth_grant WHERE public_id=${f.body.proof.grant_id}`)[0]?.consumed_at).toBeNull();expect(await db`SELECT identifier_id FROM feishu_admin.tenant_account_identifier WHERE tenant_account_id=${f.a.account.id} AND revoked_at IS NULL`).toEqual([{identifier_id:f.old.id}])
 }
},30000)
it('LARK-AUTH-BIND-004: browser, source cookie, payload, grant expiry and security epoch are all revalidated',async()=>{
 const f=await fixture(),other=await fixture()
 for(const [browser,body,headers]of [[other.b,f.body,other.headers],[f.b,f.body,{}],[f.b,f.body,{...f.headers,cookie:f.a.cookie+`; __Host-auth_${f.a.session.public_id}=${f.a.secret}`}],[f.b,{...f.body,sync_member_contact:true},f.headers],[f.b,{...f.body,new_challenge_id:randomUUID()},f.headers],[f.b,{...f.body,proof:{...f.body.proof,grant_secret:'x'.repeat(43)}},f.headers]] as const)expect((await post(browser,'BINDING_CHANGE',body,undefined,headers)).ok).toBe(false)
 await service.db.admin`UPDATE feishu_admin.auth_grant SET expires_at=now()-interval '1 second' WHERE public_id=${f.body.proof.grant_id}`;expect(await post(f.b,'BINDING_CHANGE',f.body,undefined,f.headers)).toMatchObject({ok:false,error:{code:'GRANT_EXPIRED'}})
 await service.db.admin`UPDATE feishu_admin.tenant_account SET auth_version=2 WHERE id=${other.a.account.id}`;expect(await post(other.b,'BINDING_CHANGE',other.body,undefined,other.headers)).toMatchObject({ok:false,error:{code:'PROOF_STALE'}});expect(await service.db.admin`SELECT id FROM feishu_admin.auth_grant WHERE consumed_at IS NOT NULL`).toHaveLength(0)
},30000)
it('LARK-AUTH-BIND-005: contact sync requires one role with both permission and matching scope; unrelated role scope cannot widen it',async()=>{
 const f=await fixture('email',true),db=service.db.admin
 expect(await post(f.b,'BINDING_CHANGE',f.body,undefined,f.headers)).toMatchObject({ok:false,error:{code:'CONTACT_EDIT_FORBIDDEN'}})
 const narrow=await allow(f,'selected');await allow(f,'all','organization.member.read')
 expect(await post(f.b,'BINDING_CHANGE',f.body,undefined,f.headers)).toMatchObject({ok:false,error:{code:'CONTACT_EDIT_FORBIDDEN'}})
 await db`INSERT INTO feishu_admin.scope_member(tenant_id,scope_id,target_id,effect) VALUES (${f.a.tenant.id},${narrow.scope.id},${f.a.member.id},'include')`
 expect(await post(f.b,'BINDING_CHANGE',f.body,undefined,f.headers)).toMatchObject({ok:true});expect((await db`SELECT work_email FROM feishu_admin.member WHERE id=${f.a.member.id}`)[0]?.work_email).toBe(f.body.new_identifier.value)
},30000)
it('LARK-AUTH-BIND-006: exclusions and current assignment or role revocation prevent optional sync and roll back binding',async()=>{
 for(const mode of ['exclude','expired','revoked','disabled']){
  const f=await fixture('email',true),grant=await allow(f),db=service.db.admin
  if(mode==='exclude')await db`INSERT INTO feishu_admin.scope_member(tenant_id,scope_id,target_id,effect) VALUES (${f.a.tenant.id},${grant.scope.id},${f.a.member.id},'exclude')`
  if(mode==='expired')await db`UPDATE feishu_admin.admin_assignment SET expires_at=now()-interval '1 second' WHERE id=${grant.assignment.id}`
  if(mode==='revoked')await db`UPDATE feishu_admin.admin_assignment SET revoked_at=now() WHERE id=${grant.assignment.id}`
  if(mode==='disabled')await db`UPDATE feishu_admin.admin_role SET enabled=false WHERE id=${grant.role.id}`
  expect(await post(f.b,'BINDING_CHANGE',f.body,undefined,f.headers)).toMatchObject({ok:false,error:{code:'CONTACT_EDIT_FORBIDDEN'}});expect((await db`SELECT auth_version FROM feishu_admin.tenant_account WHERE id=${f.a.account.id}`)[0]?.auth_version).toBe('1');expect((await db`SELECT consumed_at FROM feishu_admin.auth_grant WHERE public_id=${f.body.proof.grant_id}`)[0]?.consumed_at).toBeNull()
 }
},30000)
it('LARK-AUTH-BIND-007: phone contact ciphertext uses Organization credentials and member-bound associated data',async()=>{
 const f=await fixture('phone',true);await allow(f);expect(await post(f.b,'BINDING_CHANGE',f.body,undefined,f.headers)).toMatchObject({ok:true})
 const[row]=await service.db.admin`SELECT phone_ciphertext,phone_hash FROM feishu_admin.member WHERE id=${f.a.member.id}`,envelope=row!.phone_ciphertext.toString();expect(envelope).not.toContain(f.body.new_identifier.value);const packed=Buffer.from(envelope.slice(3),'base64url'),decipher=createDecipheriv('aes-256-gcm',contactKey,packed.subarray(0,12));decipher.setAuthTag(packed.subarray(12,28));decipher.setAAD(Buffer.from(`organization.contact.v1:${f.a.tenant.id}:${f.a.member.id}`));expect(Buffer.concat([decipher.update(packed.subarray(28)),decipher.final()]).toString()).toBe(f.body.new_identifier.value);expect(row!.phone_hash).toBe(createHmac('sha256',contactKey).update(`organization.contact.phone.v1:${f.a.tenant.id}:${f.body.new_identifier.value}`).digest('base64url'))
},30000)
it('LARK-AUTH-BIND-008: audit failure rolls back both modules, epoch, sessions, grant, notice and receipt without setting cookies',async()=>{
 const f=await fixture('email',true),db=service.db.admin,key=randomUUID();await allow(f)
 await db.unsafe(`CREATE FUNCTION feishu_admin.test_binding_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.event_type='binding.changed' THEN RAISE EXCEPTION 'controlled binding audit failure'; END IF; RETURN NEW; END $$`);await db.unsafe(`CREATE TRIGGER test_binding_failure BEFORE INSERT ON feishu_admin.auth_event FOR EACH ROW EXECUTE FUNCTION feishu_admin.test_binding_failure()`)
 try{const r=await request(f.b,'BINDING_CHANGE',f.body,key,f.headers);expect(r.body.ok).toBe(false);expect(r.response.headers.getSetCookie()).toHaveLength(0);expect((await db`SELECT work_email FROM feishu_admin.member WHERE id=${f.a.member.id}`)[0]?.work_email).toBeNull();expect((await db`SELECT auth_version FROM feishu_admin.tenant_account WHERE id=${f.a.account.id}`)[0]?.auth_version).toBe('1');expect((await db`SELECT revoked_at FROM feishu_admin.login_session WHERE id=${f.a.session.id}`)[0]?.revoked_at).toBeNull();expect((await db`SELECT consumed_at FROM feishu_admin.auth_grant WHERE public_id=${f.body.proof.grant_id}`)[0]?.consumed_at).toBeNull();expect(await db`SELECT id FROM feishu_admin.auth_delivery WHERE kind='binding_changed'`).toHaveLength(0);expect(await db`SELECT id FROM feishu_admin.auth_idempotency WHERE idempotency_key=${key}`).toHaveLength(0)}finally{await db.unsafe('DROP TRIGGER test_binding_failure ON feishu_admin.auth_event');await db.unsafe('DROP FUNCTION feishu_admin.test_binding_failure()')}
 expect(await post(f.b,'BINDING_CHANGE',f.body,key,f.headers)).toMatchObject({ok:true})
},30000)
it('LARK-AUTH-BIND-009: concurrent same-key requests issue exactly one fresh secret and one persisted transition',async()=>{
 const f=await fixture(),key=randomUUID(),results=await Promise.all(Array.from({length:4},()=>request(f.b,'BINDING_CHANGE',f.body,key,f.headers)));expect(results.filter(r=>r.body.ok)).toHaveLength(1);for(const r of results.filter(r=>!r.body.ok))expect(r.body.error.code).toBe('ONE_TIME_RESULT_UNAVAILABLE');expect(await service.db.admin`SELECT id FROM feishu_admin.login_session WHERE tenant_account_id=${f.a.account.id}`).toHaveLength(2);expect(await service.db.admin`SELECT id FROM feishu_admin.auth_event WHERE event_type='binding.changed'`).toHaveLength(1)
},30000)
it('LARK-AUTH-BIND-010: cross-tenant concurrent phone binding respects 30 nonclosed accounts and exposes only a bounded count',async()=>{
 const value='+6581234567',f=await fixture('phone',false,{value}),g=await fixture('phone',false,{value}),db=service.db.admin,[flow]=await db`SELECT id FROM feishu_admin.auth_flow WHERE public_id=${f.flowId}`
 for(let i=0;i<32;i++){const a=await service.account(f.b);await db`INSERT INTO feishu_admin.tenant_account_identifier(tenant_id,tenant_account_id,identifier_id,verified_at,bound_at,verification_flow_id) VALUES (${a.tenant.id},${a.account.id},${f.next.id},now(),now(),${flow!.id})`;if(i>=29)await db`UPDATE feishu_admin.tenant_account SET status='closed',closed_at=now() WHERE id=${a.account.id}`}
 const web=await roleProbe(),worker=await roleProbe(service.db.workerUrl);try{expect(await web.call('count_identifier_accounts',[f.next.id])).toEqual([{total:29}]);expect(await web.read('SELECT id FROM feishu_admin.tenant_account_identifier')).toHaveLength(0);await expectRoleDenied(worker.call('count_identifier_accounts',[f.next.id]))}finally{await web.close();await worker.close()}

 const replies=await Promise.all([post(f.b,'BINDING_CHANGE',f.body,undefined,f.headers),post(g.b,'BINDING_CHANGE',g.body,undefined,g.headers)]);expect(replies.filter(r=>r.ok)).toHaveLength(1);expect(replies.find(r=>!r.ok)).toMatchObject({error:{code:'ACCOUNT_LIMIT_REACHED'}});const route=await roleProbe();try{expect(await route.call('count_identifier_accounts',[f.next.id])).toEqual([{total:30}])}finally{await route.close()}
},30000)
it('LARK-AUTH-BIND-011: actual delivery Worker proves the new channel and sends the committed security notice to the old channel',async()=>{
 const f=await fixture('email',false,{realDelivery:true}),reply=await post(f.b,'BINDING_CHANGE',f.body,undefined,f.headers);expect(reply,JSON.stringify(reply)).toMatchObject({ok:true});const sql=await openWorkerDatabase(service.db.workerUrl, 2)
 try{const worker=authWorker('auth.delivery', sql,'binding-notice',service.application.snapshot,service.application.runtime,e=>recordLarkEvidence('worker',e));expect(await worker.runOnce()).toBe(true);const notice=deliveries.at(-1);expect(JSON.stringify(notice)).toContain(f.email);expect(JSON.stringify(notice)).not.toContain(f.body.new_identifier.value);expect(await service.db.admin`SELECT j.state FROM feishu_admin.platform_job j JOIN feishu_admin.auth_delivery d ON d.public_id::text=j.payload->>'delivery_id' WHERE d.target_tenant_id=${f.a.tenant.id} AND d.kind='binding_changed'`).toEqual([{state:'succeeded'}]);expect(await service.db.admin`SELECT r.id FROM feishu_admin.platform_consumer_receipt r JOIN feishu_admin.platform_job j ON r.source_event_id LIKE j.public_id::text||':%' JOIN feishu_admin.auth_delivery d ON d.public_id::text=j.payload->>'delivery_id' WHERE r.consumer='auth.delivery' AND d.target_tenant_id=${f.a.tenant.id} AND d.kind='binding_changed'`).toHaveLength(1)}finally{await sql.end()}
},30000)
it('LARK-AUTH-BIND-012: current group generation and department exclusions govern the same permission grant',async()=>{
 const f=await fixture('email',true),grant=await allow(f,'selected'),db=service.db.admin
 const[group]=await db`INSERT INTO feishu_admin.user_group(tenant_id,name,computed_version) VALUES (${f.a.tenant.id},'Contact group',2) RETURNING id`
 await db`INSERT INTO feishu_admin.user_group_member(tenant_id,group_id,member_id,computed_version) VALUES (${f.a.tenant.id},${group!.id},${f.a.member.id},1)`
 await db`INSERT INTO feishu_admin.scope_group(tenant_id,scope_id,target_id) VALUES (${f.a.tenant.id},${grant.scope.id},${group!.id})`
 expect(await post(f.b,'BINDING_CHANGE',f.body,undefined,f.headers)).toMatchObject({ok:false,error:{code:'CONTACT_EDIT_FORBIDDEN'}})
 await db`UPDATE feishu_admin.user_group_member SET computed_version=2 WHERE group_id=${group!.id}`
 const[parent]=await db`INSERT INTO feishu_admin.department(tenant_id,name,code) VALUES (${f.a.tenant.id},'Parent',${randomUUID()}) RETURNING id`,[child]=await db`INSERT INTO feishu_admin.department(tenant_id,name,parent_id,code) VALUES (${f.a.tenant.id},'Child',${parent!.id},${randomUUID()}) RETURNING id`
 await db`INSERT INTO feishu_admin.member_department(tenant_id,member_id,department_id) VALUES (${f.a.tenant.id},${f.a.member.id},${child!.id})`
 await db`INSERT INTO feishu_admin.scope_department(tenant_id,scope_id,target_id,include_descendants,effect) VALUES (${f.a.tenant.id},${grant.scope.id},${parent!.id},true,'exclude')`
 expect(await post(f.b,'BINDING_CHANGE',f.body,undefined,f.headers)).toMatchObject({ok:false,error:{code:'CONTACT_EDIT_FORBIDDEN'}})
 await db`UPDATE feishu_admin.scope_department SET include_descendants=false WHERE scope_id=${grant.scope.id}`
 expect(await post(f.b,'BINDING_CHANGE',f.body,undefined,f.headers)).toMatchObject({ok:true})
},30000)
it('LARK-AUTH-BIND-013: current factor requirements and source revocation override a previously issued grant',async()=>{
 for(const mode of ['mfa','session','member']){
  const f=await fixture(),db=service.db.admin
  if(mode==='mfa')await db`UPDATE feishu_admin.tenant_account SET mfa_enabled=true WHERE id=${f.a.account.id}`
  if(mode==='session')await db`UPDATE feishu_admin.login_session SET revoked_at=now(),revoked_reason='test_revoke' WHERE id=${f.a.session.id}`
  if(mode==='member')await db`UPDATE feishu_admin.member SET account_status='disabled' WHERE id=${f.a.member.id}`
  expect((await post(f.b,'BINDING_CHANGE',f.body,undefined,f.headers)).ok).toBe(false)
  expect((await db`SELECT consumed_at FROM feishu_admin.auth_grant WHERE public_id=${f.body.proof.grant_id}`)[0]?.consumed_at).toBeNull();expect(await db`SELECT identifier_id FROM feishu_admin.tenant_account_identifier WHERE tenant_account_id=${f.a.account.id} AND revoked_at IS NULL`).toEqual([{identifier_id:f.old.id}])
 }
},30000)

it('LARK-AUTH-BIND-014: verified binding change enqueues one Contacts job and Worker facts permit privacy opt-in through the renewed session',async()=>{
 const f=await fixture('email',false,{realDelivery:true}),key=randomUUID(),r=await request(f.b,'BINDING_CHANGE',f.body,key,f.headers),db=service.db.admin;expect(r.body,JSON.stringify(r.body)).toMatchObject({ok:true})
 const jobs=await db`SELECT public_id,tenant_id,payload,state FROM feishu_admin.platform_job WHERE kind='contacts.channel_sync'`;expect(jobs).toHaveLength(1);expect(jobs[0]).toMatchObject({tenant_id:f.a.tenant.id,payload:{account_id:f.a.account.id},state:'pending'})
 expect(await db`SELECT id FROM feishu_admin.ct_verified_channel WHERE tenant_id=${f.a.tenant.id}`).toHaveLength(0)
 const sql=await openWorkerDatabase(service.db.workerUrl,2)
 try{
  expect(await authWorker('auth.delivery',sql,'binding-notice',service.application.snapshot,service.application.runtime).runOnce()).toBe(true)
  const worker=authWorker('contacts.channel_sync',sql,'binding-contact-index',service.application.snapshot,service.application.runtime,e=>recordLarkEvidence('worker',e));for(let i=0;i<4;i++){if((await db`SELECT state FROM feishu_admin.platform_job WHERE public_id=${jobs[0]!.public_id}`)[0]!.state==='succeeded')break;expect(await worker.runOnce()).toBe(true)}}finally{await sql.end()}
 const[index]=await db`SELECT lookup_hmac,verified_at,revoked_at,row_version FROM feishu_admin.ct_verified_channel WHERE tenant_id=${f.a.tenant.id} AND member_id=${f.a.member.id}`,[binding]=await db`SELECT i.normalized_hmac,b.verified_at FROM feishu_admin.tenant_account_identifier b JOIN feishu_admin.login_identifier i ON i.id=b.identifier_id WHERE b.tenant_account_id=${f.a.account.id} AND b.revoked_at IS NULL`
 expect(index!.lookup_hmac).toBe(Buffer.from(binding!.normalized_hmac,'base64url').toString('hex'));expect(index!.verified_at).toEqual(binding!.verified_at);expect(index!.row_version).toBe('1');expect(index!.revoked_at).toBeNull()
 const currentCookie=f.b.cookie+'; '+r.response.headers.getSetCookie()[1]!.split(';')[0],headers={cookie:currentCookie,'x-account-context':r.body.data.context_id}
 expect(await post(f.b,'preferencesUpdate',{discover_phone:false,discover_email:true,allow_requests:true,expected_version:0},undefined,headers)).toMatchObject({ok:true,data:{discover_email:true,version:1}})
 expect((await db`SELECT discover_email FROM feishu_admin.ct_preferences WHERE member_id=${f.a.member.id}`)[0]!.discover_email).toBe(true)
 expect((await request(f.b,'BINDING_CHANGE',f.body,key,{...f.headers,cookie:currentCookie})).body).toEqual(r.body);expect(await db`SELECT id FROM feishu_admin.platform_job WHERE kind='contacts.channel_sync'`).toHaveLength(1)
 recordLarkEvidence('database',{producer:'BINDING_CHANGE',jobKind:'contacts.channel_sync',jobs:await db`SELECT public_id,tenant_id,payload,state FROM feishu_admin.platform_job WHERE kind='contacts.channel_sync'`,indexes:await db`SELECT kind,lookup_hmac,verified_at,revoked_at,row_version FROM feishu_admin.ct_verified_channel WHERE tenant_id=${f.a.tenant.id}`,receipts:await db`SELECT consumer,result_hash FROM feishu_admin.platform_consumer_receipt WHERE consumer='contacts.channel_sync'`})
},45000)

import { assertContactIndexProduction } from '../helpers/lark-contact-index'
import { roleProbe, expectRoleDenied } from '../helpers/lark-role-probe'
import { openWorkerDatabase, type WorkerDatabase } from '../../server/utils/lark/worker'
import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import postgres from 'postgres'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest'
import { authService } from '../helpers/lark-auth'
import { authWorker } from '../helpers/lark-auth-worker'
import { auditedFetch as fetch, recordLarkEvidence } from '../helpers/lark-evidence'

let service:Awaited<ReturnType<typeof authService>>,routes:Record<string,string>,sql: WorkerDatabase
const saved:Record<string,string|undefined>={},deliveries:any[]=[],vault=new Map<string,{tenant:string,secret:Buffer}>()
function base32(bytes:Buffer){let bits=0,value=0,out='';for(const byte of bytes){value=(value<<8)|byte;bits+=8;while(bits>=5){bits-=5;out+='ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'[(value>>>bits)&31]}}return out}
function totp(secret:Buffer,step=Math.floor(Date.now()/30000)){const c=Buffer.alloc(8);c.writeBigUInt64BE(BigInt(step));const h=createHmac('sha1',secret).update(c).digest(),o=h[19]!&15;return((h.readUInt32BE(o)&0x7fffffff)%1000000).toString().padStart(6,'0')}
const provider=createServer(async(req,res)=>{
 try{let raw='';for await(const part of req)raw+=part;const body=JSON.parse(raw);let status=200,response:unknown
  if(req.url==='/send'){deliveries.push(body);status=202;response={accepted:true,message_id:randomUUID()}}
  else if(req.url==='/screen'){if(req.headers.authorization!=='Bearer controlled-password-catalog'){res.writeHead(403);res.end('{}');return};response={algorithm:'sha256',prefix:body.prefix,complete:true,catalog_version:'controlled-v1',suffixes:[]}}
  else if(req.headers.authorization!=='Bearer controlled-vault'){res.writeHead(403);res.end('{}');return}
  else if(req.url==='/create'){const secret=randomBytes(20);if(vault.has(body.reference)){res.writeHead(409);res.end('{}');return};vault.set(body.reference,{tenant:body.tenant_id,secret});status=201;response={reference:body.reference,tenant_id:body.tenant_id,created:true,otpauth_uri:`otpauth://totp/Mokelay:${body.account_label}?secret=${base32(secret)}&issuer=Mokelay&algorithm=SHA1&digits=6&period=30`}}
  else{const entry=vault.get(body.reference);if(!entry||entry.tenant!==body.tenant_id){res.writeHead(404);res.end('{}');return};response={reference:body.reference,tenant_id:body.tenant_id,secret_base64:entry.secret.toString('base64')}}
  res.writeHead(status,{'content-type':'application/json'});res.end(JSON.stringify(response))
 }catch{res.writeHead(500);res.end('{}')}
})
beforeAll(async()=>{
 await new Promise<void>(done=>provider.listen(0,'127.0.0.1',done));const base=`http://127.0.0.1:${(provider.address() as {port:number}).port}`
 const env:Record<string,string>={LARK_AUTH_PASSWORD_SCREEN_URL:base+'/screen',LARK_AUTH_PASSWORD_SCREEN_API_TOKEN:'controlled-password-catalog',LARK_AUTH_DELIVERY_URL:base+'/send',LARK_AUTH_VAULT_CREATE_URL:base+'/create',LARK_AUTH_VAULT_RESOLVE_URL:base+'/resolve',LARK_AUTH_VAULT_DELETE_URL:base+'/delete',LARK_AUTH_VAULT_API_TOKEN:'controlled-vault'}
 for(const kind of ['SESSION','IDENTIFIER','DELIVERY','LOOKUP','RECOVERY','OTP'])env[`LARK_AUTH_${kind}_KEY_B64`]=randomBytes(32).toString('base64')
 for(const[k,v]of Object.entries(env)){saved[k]=process.env[k];process.env[k]=v}
 service=await authService();sql=await openWorkerDatabase(service.db.workerUrl, 2);const manifest=JSON.parse(await readFile('server/assets/lark/manifest.json','utf8'));routes=Object.fromEntries(manifest.http.map((e:any)=>[e.origin.operationId,e.path]))
},120_000)
beforeEach(async()=>{deliveries.length=0;vault.clear();await service.db.admin`TRUNCATE feishu_admin.tenant,feishu_admin.browser_session,feishu_admin.login_identifier,feishu_admin.auth_event,feishu_admin.auth_idempotency,feishu_admin.platform_job,feishu_admin.platform_consumer_receipt,feishu_admin.auth_rate_limit_bucket,feishu_admin.agreement_version CASCADE`;for(const code of ['terms','privacy'])await service.db.admin`INSERT INTO feishu_admin.agreement_version(code,version,content_url,content_sha256,published_at) VALUES (${code},'1','https://legal.example.test/agreement',${'a'.repeat(64)},'2025-01-01')`})
afterEach(async()=>{if(service)recordLarkEvidence('database',{tenants:await service.db.admin`SELECT public_id,name,status FROM feishu_admin.tenant`,accounts:await service.db.admin`SELECT public_id,status,auth_version,password_required,mfa_enabled FROM feishu_admin.tenant_account`,consents:await service.db.admin`SELECT tenant_id,tenant_account_id,auth_consent_id,purpose FROM feishu_admin.account_consent`,jobs:await service.db.admin`SELECT kind,state,attempts FROM feishu_admin.platform_job`,audits:await service.db.admin`SELECT event_type,outcome FROM feishu_admin.auth_event`})})
afterAll(async()=>{if(sql)await sql.end();if(service)await service.close();provider.closeAllConnections();await new Promise<void>(done=>provider.close(()=>done()));for(const[k,v]of Object.entries(saved))if(v===undefined)delete process.env[k];else process.env[k]=v})
type Browser=Awaited<ReturnType<typeof service.browser>>
async function request(b:Browser,operation:string,body:unknown,key:string=randomUUID(),headers:Record<string,string>={}){const response=await fetch(service.base+routes[operation],{method:'POST',headers:{'content-type':'application/json',origin:service.base,cookie:b.cookie,'x-csrf-token':b.csrf,'idempotency-key':key,...headers},body:JSON.stringify(body)});return{response,body:await response.json()}}
async function post(b:Browser,operation:string,body:unknown,key?:string){return(await request(b,operation,body,key)).body}
function worker(kind: 'auth.delivery' | 'contacts.channel_sync' = 'auth.delivery'){return authWorker(kind, sql,'onboarding-test',service.application.snapshot,service.application.runtime,e=>recordLarkEvidence('worker',e))}
async function fixture(options:{phone?:string,intent?:string,verify?:boolean}={}){
 const b=await service.browser(),intent=options.intent??'register',phone=options.phone??('+86138'+Math.floor(Math.random()*1e8).toString().padStart(8,'0'))
 const flow=await post(b,'AUTH_FLOW_CREATE',{intent,return_path:'/admin'});expect(flow,JSON.stringify(flow)).toMatchObject({ok:true})
 const ids=await service.db.admin`SELECT public_id FROM feishu_admin.agreement_version ORDER BY id`,consent=await post(b,'AGREEMENT_CONSENT',{flow_id:flow.data.flow_id,purpose:intent,accepted:true,agreement_ids:ids.map(r=>r.public_id)});expect(consent).toMatchObject({ok:true})
 const sent=await post(b,'AUTH_OTP_SEND',{flow_id:flow.data.flow_id,identifier:{kind:'phone',value:phone},purpose:intent,consent_ids:consent.data.consent_ids});expect(sent,JSON.stringify(sent)).toMatchObject({ok:true})
 expect(await worker().runOnce()).toBe(true);const code=deliveries.at(-1).message.variables.code;expect(code).toMatch(/^[0-9]{6}$/)
 if(options.verify!==false){const verified=await post(b,'AUTH_OTP_VERIFY',{flow_id:flow.data.flow_id,challenge_id:sent.data.challenge_id,code});expect(verified,JSON.stringify(verified)).toMatchObject({ok:true})}
 const[f]=await service.db.admin`SELECT id,proved_identifier_id FROM feishu_admin.auth_flow WHERE public_id=${flow.data.flow_id}`
 return{b,phone,flow_id:flow.data.flow_id,flow:f!,challenge_id:sent.data.challenge_id,body:{flow_id:flow.data.flow_id,tenant_name:' 测试企业 ',owner_name:' 创建人 ',consent_ids:consent.data.consent_ids}}
}
it('LARK-AUTH-ONBOARD-001: real OTP delivery and registration atomically create the owned graph, consent and all catalog grants without a session',async()=>{
 const f=await fixture(),r=await request(f.b,'ONBOARDING_TENANT_CREATE',f.body);expect(r.body,JSON.stringify(r.body)).toMatchObject({ok:true,data:{tenant_id:expect.any(String),account_id:expect.any(String),flow:{flow_id:f.flow_id,next_action:'SET_PASSWORD'}}});expect(r.response.headers.getSetCookie()).toHaveLength(0)
 const db=service.db.admin;expect(await db`SELECT name,industry FROM feishu_admin.tenant`).toEqual([{name:'测试企业',industry:null}]);expect(await db`SELECT display_name FROM feishu_admin.member`).toEqual([{display_name:'创建人'}]);expect(await db`SELECT id FROM feishu_admin.tenant_owner`).toHaveLength(1);expect(await db`SELECT is_primary FROM feishu_admin.member_department`).toEqual([{is_primary:true}]);expect(await db`SELECT kind FROM feishu_admin.admin_role`).toEqual([{kind:'super'}]);expect(await db`SELECT id FROM feishu_admin.admin_assignment`).toHaveLength(1)
 const [grants]=await db`SELECT (SELECT count(*)::int FROM feishu_admin.permission) AS catalog,(SELECT count(*)::int FROM feishu_admin.admin_role_grant) AS actual`;expect(grants!.actual).toBe(grants!.catalog);expect(grants!.actual).toBeGreaterThan(10)
 expect(await db`SELECT id FROM feishu_admin.account_consent`).toHaveLength(2);expect(await db`SELECT b.id FROM feishu_admin.tenant_account_identifier b JOIN feishu_admin.auth_challenge c ON c.flow_id=b.verification_flow_id AND c.identifier_id=b.identifier_id WHERE b.verified_at=c.consumed_at AND b.bound_at>=b.verified_at`).toHaveLength(1);expect(await db`SELECT id FROM feishu_admin.tenant_setting`).toHaveLength(1);expect(await db`SELECT id FROM feishu_admin.login_session`).toHaveLength(0);expect(await db`SELECT id FROM feishu_admin.auth_event WHERE event_type='tenant.registered'`).toHaveLength(1)
 const[policy]=await db`SELECT v.rules_hash,v.authoring_bindings FROM feishu_admin.security_policy p JOIN feishu_admin.security_policy_version v ON v.id=p.active_version_id WHERE p.code='auth.default'`;expect(policy).toEqual({rules_hash:'27c6424cb93368474a8375a82cf64c2d2e4fc66d8406785da0042621e07ac0b1',authoring_bindings:[{subject_kind:'tenant',subject_ids:[],include_descendants:false}]})
 await assertContactIndexProduction(service,'ONBOARDING_TENANT_CREATE',r.body.data.account_id,()=>worker('contacts.channel_sync').runOnce())
 expect(await post(f.b,'AUTH_COMPLETE',{flow_id:f.flow_id})).toMatchObject({ok:false,error:{code:'MFA_REQUIRED'}})
},30000)
it('LARK-AUTH-ONBOARD-002: same-key concurrent retries return one tenant and changed payloads cannot create a second tenant',async()=>{
 const f=await fixture(),key=randomUUID(),results=await Promise.all(Array.from({length:4},()=>post(f.b,'ONBOARDING_TENANT_CREATE',f.body,key)));expect(results[0],JSON.stringify(results)).toMatchObject({ok:true});results.forEach(r=>expect(r).toEqual(results[0]));expect(await service.db.admin`SELECT id FROM feishu_admin.tenant`).toHaveLength(1)
 expect(await post(f.b,'ONBOARDING_TENANT_CREATE',{...f.body,tenant_name:'changed'},key)).toMatchObject({ok:false,error:{code:'IDEMPOTENCY_CONFLICT'}});expect(await post(f.b,'ONBOARDING_TENANT_CREATE',f.body)).toMatchObject({ok:false,error:{code:'INVALID_FLOW_STATE'}})
},30000)
it('LARK-AUTH-ONBOARD-003: cross-browser, unproved, wrong-purpose, expired and cancelled flows have no business writes',async()=>{
 const f=await fixture(),other=await service.browser();expect(await post(other,'ONBOARDING_TENANT_CREATE',f.body)).toMatchObject({ok:false,error:{code:'FLOW_NOT_VISIBLE'}})
 const unproved=await fixture({verify:false});expect(await post(unproved.b,'ONBOARDING_TENANT_CREATE',unproved.body)).toMatchObject({ok:false,error:{code:'INVALID_FLOW_STATE'}})
 const join=await fixture({intent:'join'});expect(await post(join.b,'ONBOARDING_TENANT_CREATE',join.body)).toMatchObject({ok:false,error:{code:'PURPOSE_MISMATCH'}})
 await service.db.admin`UPDATE feishu_admin.auth_flow SET expires_at=now()-interval '1 second' WHERE id=${f.flow.id}`;expect(await post(f.b,'ONBOARDING_TENANT_CREATE',f.body)).toMatchObject({ok:false,error:{code:'FLOW_EXPIRED'}})
 await service.db.admin`UPDATE feishu_admin.auth_flow SET state='cancelled' WHERE id=${join.flow.id}`;expect((await post(join.b,'ONBOARDING_TENANT_CREATE',join.body)).ok).toBe(false);expect(await service.db.admin`SELECT id FROM feishu_admin.tenant`).toHaveLength(0)
},30000)
it('LARK-AUTH-ONBOARD-004: current explicit agreements and exact consumed challenge are required again at the commit boundary',async()=>{
 const f=await fixture();expect(await post(f.b,'ONBOARDING_TENANT_CREATE',{...f.body,consent_ids:[]})).toMatchObject({ok:false,error:{code:'CONSENT_REQUIRED'}})
 expect(await post(f.b,'ONBOARDING_TENANT_CREATE',{...f.body,consent_ids:[randomUUID()]})).toMatchObject({ok:false,error:{code:'CONSENT_REQUIRED'}})
 await service.db.admin`UPDATE feishu_admin.auth_challenge SET purpose='join' WHERE public_id=${f.challenge_id}`;expect(await post(f.b,'ONBOARDING_TENANT_CREATE',f.body)).toMatchObject({ok:false,error:{code:'PROOF_REQUIRED'}})
 await service.db.admin`UPDATE feishu_admin.auth_challenge SET purpose='register' WHERE public_id=${f.challenge_id}`
 await service.db.admin`INSERT INTO feishu_admin.agreement_version(code,version,content_url,content_sha256,published_at) VALUES ('terms','2','https://legal.example.test/new',${'b'.repeat(64)},now())`
 expect(await post(f.b,'ONBOARDING_TENANT_CREATE',f.body)).toMatchObject({ok:false,error:{code:'CONSENT_REQUIRED'}});expect(await service.db.admin`SELECT id FROM feishu_admin.tenant`).toHaveLength(0)
},30000)
it('LARK-AUTH-ONBOARD-005: display normalization, bounds, control characters and caller identity injection are validated before writes',async()=>{
 const f=await fixture();for(const body of [{tenant_name:' '},{tenant_name:'x'},{owner_name:'x'.repeat(51)},{owner_name:'bad\nname'},{tenant_name:'bad\u0000name'},{tenant_id:'1'},{owner_name:'a'.repeat(201)}])expect(await post(f.b,'ONBOARDING_TENANT_CREATE',{...f.body,...body})).toMatchObject({ok:false,error:{code:'INVALID_ARGUMENT'}})
 expect(await service.db.admin`SELECT id FROM feishu_admin.tenant`).toHaveLength(0)
},30000)
it('LARK-AUTH-ONBOARD-006: audit failure rolls back tenant, member, roles, bindings, consent and receipt; retry can commit',async()=>{
 const f=await fixture(),key=randomUUID(),db=service.db.admin
 await db.unsafe(`CREATE FUNCTION feishu_admin.test_fail_registration() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.event_type='tenant.registered' THEN RAISE EXCEPTION 'test audit failure'; END IF; RETURN NEW; END $$; CREATE TRIGGER test_fail_registration BEFORE INSERT ON feishu_admin.auth_event FOR EACH ROW EXECUTE FUNCTION feishu_admin.test_fail_registration()`)
 try{expect((await post(f.b,'ONBOARDING_TENANT_CREATE',f.body,key)).ok).toBe(false);for(const table of ['tenant','member','tenant_account','tenant_owner','department','admin_role','admin_role_grant','tenant_account_identifier','account_consent'])expect(await db.unsafe(`SELECT id FROM feishu_admin.${table}`)).toHaveLength(0);expect(await db`SELECT id FROM feishu_admin.platform_job WHERE kind='contacts.channel_sync'`).toHaveLength(0);expect(await db`SELECT id FROM feishu_admin.auth_idempotency WHERE idempotency_key=${key}`).toHaveLength(0)}finally{await db.unsafe('DROP TRIGGER test_fail_registration ON feishu_admin.auth_event; DROP FUNCTION feishu_admin.test_fail_registration()')}
 expect(await post(f.b,'ONBOARDING_TENANT_CREATE',f.body,key)).toMatchObject({ok:true});expect(await db`SELECT id FROM feishu_admin.tenant`).toHaveLength(1)
},30000)
it('LARK-AUTH-ONBOARD-007: first password and real TOTP enrollment complete restricted onboarding before an authenticated session is issued',async()=>{
 const f=await fixture(),created=await post(f.b,'ONBOARDING_TENANT_CREATE',f.body);expect(created,JSON.stringify(created)).toMatchObject({ok:true})
 const password=await post(f.b,'PASSWORD_INITIAL',{flow_id:f.flow_id,new_password:'Onboarding password with sufficient entropy!'});expect(password,JSON.stringify(password)).toMatchObject({ok:true,data:{next_action:'ENROLL_MFA'}})
 const start=await post(f.b,'MFA_ENROLL_START',{flow_id:f.flow_id});expect(start,JSON.stringify(start)).toMatchObject({ok:true,data:{otpauth_uri:expect.any(String)}})
 const secret=vault.get('vault://lark/auth/totp/'+start.data.enrollment_id)!.secret,confirm=await post(f.b,'MFA_ENROLL_CONFIRM',{flow_id:f.flow_id,enrollment_id:start.data.enrollment_id,totp_code:totp(secret)});expect(confirm,JSON.stringify(confirm)).toMatchObject({ok:true,data:{codes:expect.any(Array)}})
 expect(await post(f.b,'AUTH_COMPLETE',{flow_id:f.flow_id})).toMatchObject({ok:false,error:{code:'MFA_REQUIRED'}})
 expect(await post(f.b,'MFA_CODES_ACK',{flow_id:f.flow_id,batch_id:confirm.data.batch_id,saved:true})).toMatchObject({ok:true,data:{next_action:'COMPLETE'}})
 const completed=await request(f.b,'AUTH_COMPLETE',{flow_id:f.flow_id});expect(completed.body,JSON.stringify(completed.body)).toMatchObject({ok:true,data:{account_id:created.data.account_id,auth_level:'mfa'}});expect(completed.response.headers.getSetCookie()).toHaveLength(1)
 const session=await(await fetch(service.base+routes.ACCOUNT_SECURITY_GET,{headers:{cookie:f.b.cookie+'; '+completed.response.headers.getSetCookie()[0]!.split(';')[0],'x-account-context':completed.body.data.context_id}})).json();expect(session,JSON.stringify(session)).toMatchObject({ok:true})
 expect(await worker().runOnce()).toBe(true)
},30000)
it('LARK-AUTH-ONBOARD-008: concurrent tenants share the global phone quota; pending and locked count while closed accounts do not',async()=>{
 const f=await fixture(),db=service.db.admin,other=await fixture(),g=other
 // Both independently verified proof fixtures are attached to the same global
 // identifier to exercise the quota race without waiting out the SMS throttle.
 await db`UPDATE feishu_admin.auth_challenge SET identifier_id=${f.flow.proved_identifier_id} WHERE public_id=${g.challenge_id}`
 await db`UPDATE feishu_admin.auth_flow SET proved_identifier_id=${f.flow.proved_identifier_id} WHERE id=${g.flow.id}`
 for(let i=0;i<30;i++){
  const a=await service.account(f.b)
  await db`UPDATE feishu_admin.tenant_account SET status=${i===29?'closed':i%2?'pending':'locked'},closed_at=${i===29?new Date():null} WHERE id=${a.account.id}`
  await db`INSERT INTO feishu_admin.tenant_account_identifier(tenant_id,tenant_account_id,identifier_id,verified_at,bound_at,verification_flow_id) VALUES (${a.tenant.id},${a.account.id},${f.flow.proved_identifier_id},now(),now(),${f.flow.id})`
 }
 const replies=await Promise.all([post(f.b,'ONBOARDING_TENANT_CREATE',f.body),post(g.b,'ONBOARDING_TENANT_CREATE',g.body)])
 expect(replies.filter(r=>r.ok),JSON.stringify(replies)).toHaveLength(1);expect(replies.find(r=>!r.ok)).toMatchObject({error:{code:'ACCOUNT_LIMIT_REACHED'}})
 expect(await db`SELECT id FROM feishu_admin.tenant`).toHaveLength(31);expect((await db`SELECT count(*)::int AS n FROM feishu_admin.tenant_account_identifier b JOIN feishu_admin.tenant_account a ON a.id=b.tenant_account_id WHERE b.identifier_id=${f.flow.proved_identifier_id} AND b.revoked_at IS NULL AND a.status<>'closed'`)[0]?.n).toBe(30)
},30000)
it('LARK-AUTH-ONBOARD-009: runtime role cannot bypass tenant RLS or use the reservation function as a worker',async()=>{
 const f=await fixture(),created=await post(f.b,'ONBOARDING_TENANT_CREATE',f.body);expect(created).toMatchObject({ok:true})
 const runtime=await roleProbe(),restricted=await roleProbe(service.db.workerUrl)
 try{expect(await runtime.read('SELECT id FROM feishu_admin.tenant')).toHaveLength(0);await expect(runtime.read('INSERT INTO feishu_admin.tenant(code,name) VALUES (?,?)',[randomUUID(),'RLS bypass'])).rejects.toThrow();await expectRoleDenied(restricted.call('reserve_tenant_identity'))}
 finally{await runtime.close();await restricted.close()}

},30000)

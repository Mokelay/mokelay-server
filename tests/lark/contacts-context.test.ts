import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { resolve } from 'node:path'
import { startLarkWeb, stopLarkProcess } from '../helpers/lark-process'
import { createCipheriv, createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest'
import { hashPassword } from 'mokelay-server-core/utils/password'
import { authService } from '../helpers/lark-auth'
import { auditedFetch as fetch, recordLarkEvidence, assertLarkApiData } from '../helpers/lark-evidence'
let service:Awaited<ReturnType<typeof authService>>,routes:Record<string,string>,verifier:string
const lookup=randomBytes(32),recoveryKey=randomBytes(32),identifierKey=randomBytes(32),saved:Record<string,string|undefined>={},password='Administration test password with enough entropy!'
const vault=new Map<string,{tenant:string,secret:Buffer}>()
const provider=createServer(async(req,res)=>{let raw='';for await(const chunk of req)raw+=chunk;const body=JSON.parse(raw),entry=vault.get(body.reference);if(!entry||entry.tenant!==body.tenant_id){res.writeHead(403);res.end('{}');return}res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({reference:body.reference,tenant_id:entry.tenant,secret_base64:entry.secret.toString('base64')}))})
beforeAll(async()=>{
 await new Promise<void>(done=>provider.listen(0,'127.0.0.1',done))
 const nativePath=JSON.parse(await readFile('server/assets/lark/manifest.json','utf8')).http.find((e:any)=>e.module==='auth'&&e.origin.operationId==='NATIVE_AUTH_AUTHORIZE').path
 for(const[k,v]of Object.entries({LARK_CONTACTS_ADAPTERS_JSON:JSON.stringify([{kind:'call',key:'default',path:'/calls'},{kind:'okr',key:'default',path:'/okr'}]),LARK_CONTACTS_RECEIPT_KEY_B64:randomBytes(32).toString('base64'),LARK_CONTACTS_SHARE_KEY_B64:randomBytes(32).toString('base64'),LARK_CONTACTS_SHARE_URL:'https://contacts.example.test/share',LARK_AUTH_SESSION_KEY_B64:randomBytes(32).toString('base64'),LARK_AUTH_NATIVE_AUTHORIZE_URL:'https://auth.example.test'+nativePath,LARK_AUTH_NATIVE_CLIENTS:JSON.stringify([{client_id:'mokelay.ios',platform:'ios',redirect_uris:['https://app.example.test/org/callback']}]),LARK_ORGANIZATION_CURSOR_KEY_B64:randomBytes(32).toString('base64'),LARK_ORGANIZATION_DOMAIN_KEY_B64:randomBytes(32).toString('base64'),LARK_AUTH_RECOVERY_KEY_B64:recoveryKey.toString('base64'),LARK_AUTH_LOOKUP_KEY_B64:lookup.toString('base64'),LARK_AUTH_IDENTIFIER_KEY_B64:identifierKey.toString('base64'),LARK_AUTH_DELIVERY_KEY_B64:randomBytes(32).toString('base64'),LARK_AUTH_VAULT_RESOLVE_URL:`http://127.0.0.1:${(provider.address() as {port:number}).port}/resolve`,LARK_AUTH_VAULT_API_TOKEN:'administration-test-vault'})){saved[k]=process.env[k];process.env[k]=v}
 service=await authService()
 const {http}= (await service.application.snapshot()).manifest
 const contacts=http.filter(e=>e.module==='contacts')
 const dependencies=http.filter(e=>e.module==='auth' || (e.module==='organization'&&e.origin.operationId==='tenantGet'))
 routes=Object.fromEntries([...dependencies,...contacts].map(e=>[e.origin.operationId,e.path]))
 for(const entry of contacts) expect(routes[entry.origin.operationId]).toBe('/api/lark/'+entry.uuid)
 verifier=await hashPassword(password,{algorithm:'argon2id',memoryKiB:19456,iterations:2})
},120_000)
beforeEach(async()=>{vault.clear();await service.db.admin`TRUNCATE feishu_admin.tenant,feishu_admin.browser_session,feishu_admin.login_identifier,feishu_admin.auth_event,feishu_admin.auth_idempotency,feishu_admin.platform_job,feishu_admin.platform_consumer_receipt,feishu_admin.auth_rate_limit_bucket CASCADE`})
afterEach(async()=>{if(service)recordLarkEvidence('database',{policies:await service.db.admin`SELECT public_id,tenant_id,base_visibility,external_allowed,row_version FROM feishu_admin.ct_directory_policy ORDER BY id`})})
afterAll(async()=>{if(service)await service.close();provider.closeAllConnections();await new Promise<void>(done=>provider.close(()=>done()));for(const[k,v]of Object.entries(saved))if(v===undefined)delete process.env[k];else process.env[k]=v})
type Browser=Awaited<ReturnType<typeof service.browser>>
async function post(b:Browser,operation:string,body:unknown,headers:Record<string,string>={},key=randomUUID()){const response=await fetch(service.base+routes[operation],{method:'POST',headers:{'content-type':'application/json',origin:service.base,cookie:b.cookie,'x-csrf-token':b.csrf,'idempotency-key':key,...headers},body:JSON.stringify(body)});return{response,body:await response.json()}}
async function get(f:{headers:Record<string,string>},operation:string,query:Record<string,unknown>={}){const response=await fetch(service.base+routes[operation]+'?'+new URLSearchParams(Object.entries(query).map(([key,value])=>[key,String(value)])),{headers:f.headers});return{response,body:await response.json()}}
async function allow(a:any,permission='contacts.policy.manage',base='all',memberId=a.member.id){const db=service.db.admin,[scope]=await db`INSERT INTO feishu_admin.scope_set(tenant_id,name,base_mode) VALUES (${a.tenant.id},'Administration scope',${base}) RETURNING id`,[role]=await db`INSERT INTO feishu_admin.admin_role(tenant_id,code,name) VALUES (${a.tenant.id},${randomUUID()},'Security administrator') RETURNING id`;await db`INSERT INTO feishu_admin.admin_role_grant(tenant_id,role_id,permission_id,scope_id) SELECT ${a.tenant.id},${role!.id},id,${scope!.id} FROM feishu_admin.permission WHERE code=${permission}`;const[assignment]=await db`INSERT INTO feishu_admin.admin_assignment(tenant_id,role_id,member_id) VALUES (${a.tenant.id},${role!.id},${memberId}) RETURNING id`;return{scope:scope!,role:role!,assignment:assignment!}}
function totp(secret:Buffer,offset=0){const bytes=Buffer.alloc(8);bytes.writeBigUInt64BE(BigInt(Math.floor(Date.now()/30000)+offset));const h=createHmac('sha1',secret).update(bytes).digest(),i=h[19]!&15;return((h.readUInt32BE(i)&0x7fffffff)%1000000).toString().padStart(6,'0')}
async function credentials(a:any){const db=service.db.admin,secret=randomBytes(20),ref='vault://lark/auth/totp/'+randomUUID();vault.set(ref,{tenant:a.tenant.id,secret});await db`INSERT INTO feishu_admin.tenant_account_credential(tenant_id,tenant_account_id,kind,credential_key,status,verifier,enabled_at) VALUES (${a.tenant.id},${a.account.id},'password',${randomUUID()},'enabled',${verifier},now()-interval '1 minute')`;await db`INSERT INTO feishu_admin.tenant_account_credential(tenant_id,tenant_account_id,kind,credential_key,status,secret_ref,enabled_at) VALUES (${a.tenant.id},${a.account.id},'totp',${randomUUID()},'enabled',${ref},now()-interval '1 minute')`;await db`UPDATE feishu_admin.tenant_account SET mfa_enabled=true WHERE id=${a.account.id}`;return secret}
async function fixture(permission='contacts.policy.manage',base='all',existing?:any,recovery=false){
 const b=await service.browser(),a=existing??await service.account(b),db=service.db.admin,grant=await allow(a,permission,base),secret=await credentials(a),email=randomUUID()+'@example.test'
 if(a.session)await db`UPDATE feishu_admin.login_session SET revoked_at=now(),revoked_reason='fixture_previous_login' WHERE id=${a.session.id}`
 const flow=await post(b,'AUTH_FLOW_CREATE',{intent:'admin',return_path:'/admin'});expect(flow.body,JSON.stringify(flow.body)).toMatchObject({ok:true});const flowId=flow.body.data.flow_id
 const digest=createHmac('sha256',lookup).update('auth.identifier.v1:email:email:exact-local:'+email).digest('base64url'),nonce=randomBytes(12),cipher=createCipheriv('aes-256-gcm',identifierKey,nonce);cipher.setAAD(Buffer.from('auth.identifier.v1:'+digest));const encrypted=Buffer.concat([cipher.update(email),cipher.final()]),data=Buffer.from('v1.'+Buffer.concat([nonce,cipher.getAuthTag(),encrypted]).toString('base64url'))
 const[i]=await db`INSERT INTO feishu_admin.login_identifier(kind,issuer,normalized_hmac,ciphertext,key_ref) VALUES ('email','email:exact-local',${digest},${data},'lark.auth.identifier') RETURNING id`;await db`INSERT INTO feishu_admin.tenant_account_identifier(tenant_id,tenant_account_id,identifier_id,verified_at,bound_at,verification_flow_id) SELECT ${a.tenant.id},${a.account.id},${i!.id},now(),now(),id FROM feishu_admin.auth_flow WHERE public_id=${flowId}`
 expect((await post(b,'AUTH_PASSWORD_VERIFY',{flow_id:flowId,identifier:{kind:'email',value:email},password})).body).toMatchObject({ok:true,data:{next_action:'VERIFY_MFA'}})
 if(recovery){const batch=randomUUID(),code='CONTROLLED-ADMIN-RECOVERY-CODE',hash=createHmac('sha256',recoveryKey).update(`auth.recovery.v1:${a.account.public_id}:${batch}:${code}`).digest('base64url');await db`UPDATE feishu_admin.tenant_account SET recovery_batch_id=${batch},recovery_codes_acknowledged_at=now() WHERE id=${a.account.id}`;await db`INSERT INTO feishu_admin.mfa_recovery_code(tenant_id,tenant_account_id,batch_id,code_hash) VALUES (${a.tenant.id},${a.account.id},${batch},${hash})`;expect((await post(b,'AUTH_MFA_VERIFY',{flow_id:flowId,method:'recovery_code',value:code})).body).toMatchObject({ok:true,data:{next_action:'COMPLETE'}})}else expect((await post(b,'AUTH_MFA_VERIFY',{flow_id:flowId,method:'totp',value:totp(secret)})).body).toMatchObject({ok:true,data:{next_action:'COMPLETE'}})
 const completed=await post(b,'AUTH_COMPLETE',{flow_id:flowId});expect(completed.body,JSON.stringify(completed.body)).toMatchObject({ok:true,data:{auth_level:'admin_mfa'}});const headers={cookie:b.cookie+'; '+completed.response.headers.getSetCookie().at(-1)!.split(';')[0],'x-account-context':completed.body.data.context_id}
 await db`INSERT INTO feishu_admin.tenant_owner(tenant_id,member_id) VALUES (${a.tenant.id},${a.member.id}) ON CONFLICT DO NOTHING`;return{b,a,grant,secret,email,flowId,headers}
}
type Fixture=Awaited<ReturnType<typeof fixture>>
function success(r:any){expect(r.body,JSON.stringify(r.body)).toMatchObject({ok:true});return r.body.data}
async function version(f:Fixture){return String(success(await get(f,'tenantGet')).version)}
async function mutate(f:Fixture,op:string,body:unknown,revision?:string,key=randomUUID()){return post(f.b,op,body,{...f.headers,...(revision?{'if-match':'"'+revision+'"'}:{})},key)}

const baseCapabilities={can_message:false,can_call:true,can_okr:true,can_request:true,can_star:true,can_manage:false}
async function ordinary(){const b=await service.browser(),a=await service.account(b,{provenPassword:true});return{b,a,headers:{cookie:a.cookie,'x-account-context':a.session.public_id}}}
function context(a:any,version=1,canRequest=true){return{identity:{tenant_id:a.tenant.public_id,member_id:a.member.public_id},policy_version:version,admin:false,capabilities:{...baseCapabilities,can_request:canRequest}}}
async function title(a:any,code:string,label:string,enabled=true,sort=0){const db=service.db.admin;let[d]=await db`SELECT id FROM feishu_admin.org_dictionary WHERE tenant_id=${a.tenant.id} AND code='job_title'`;if(!d)[d]=await db`INSERT INTO feishu_admin.org_dictionary(tenant_id,code,name) VALUES (${a.tenant.id},'job_title','Job titles') RETURNING id`;await db`INSERT INTO feishu_admin.org_dictionary_item(tenant_id,dictionary_id,code,label,enabled,sort_order) VALUES (${a.tenant.id},${d!.id},${code},${label},${enabled},${sort})`}
it('LARK-CT-CONTEXT-001: the current identity and enabled capabilities match MySQL without private state materialization',async()=>{
 const f=await ordinary(),other=await ordinary();await title(f.a,'engineer','Private administrative dictionary')
 for(const who of [f,other]){const reply=await get(who,'contextGet');expect(reply.response.headers.get('cache-control')).toContain('no-store');assertLarkApiData('contextGet','public identity is exactly the selected active tenant and member',success(reply),context(who.a))}
 expect(await service.db.admin`SELECT id FROM feishu_admin.ct_preferences`).toHaveLength(0);expect(await service.db.admin`SELECT id FROM feishu_admin.ct_directory_policy`).toHaveLength(0)
 for(const query of [{tenant_id:other.a.tenant.public_id},{member_id:other.a.member.public_id},{authLevel:'admin_mfa'}])expect((await get(f,'contextGet',query)).body.ok).toBe(false)
})
it('LARK-CT-CONTEXT-002: policy revisions are current and registered call and OKR routes become ready while unpublished Messenger remains unavailable',async()=>{
 const f=await ordinary(),db=service.db.admin;await db`INSERT INTO feishu_admin.ct_directory_policy(tenant_id,public_id,base_visibility,external_allowed,row_version) VALUES (${f.a.tenant.id},${randomUUID()},'self',false,8)`;await db`INSERT INTO feishu_admin.ct_preferences(tenant_id,member_id,public_id,allow_requests,discover_phone,discover_email,starred_notifications) VALUES (${f.a.tenant.id},${f.a.member.id},${randomUUID()},false,false,false,true)`
 assertLarkApiData('contextGet','tenant policy version is read from its authoritative MySQL row',success(await get(f,'contextGet')),context(f.a,8,false));await db`UPDATE feishu_admin.ct_directory_policy SET external_allowed=true,row_version=9 WHERE tenant_id=${f.a.tenant.id}`;expect(success(await get(f,'contextGet'))).toEqual(context(f.a,9,false))
 await db`UPDATE feishu_admin.ct_preferences SET allow_requests=true,row_version=row_version+1 WHERE member_id=${f.a.member.id}`;assertLarkApiData('contextGet','published request entry becomes available only after current preference permits it',success(await get(f,'contextGet')),context(f.a,9));await db`INSERT INTO feishu_admin.msg_policy(public_id,tenant_id,external_allowed,edit_window_seconds,recall_window_seconds,group_limit) VALUES (${randomUUID()},${f.a.tenant.id},false,600,600,500)`;assertLarkApiData('contextGet','current Messenger external denial immediately suppresses request capability',success(await get(f,'contextGet')),context(f.a,9,false))
})
it('LARK-CT-CONTEXT-003: real MFA and current grants determine administration and limit job titles to member administrators',async()=>{
 const f=await fixture(),other=await ordinary();await title(f.a,'engineer','Engineer',true,2);await title(f.a,'lead','Lead',true,1);await title(f.a,'old','Retired',false);await title(other.a,'foreign','Foreign')
 const admin={...context(f.a),admin:true,capabilities:{...baseCapabilities,can_manage:true}}
 expect(success(await get(f,'contextGet'))).toEqual(admin)
 await allow(f.a,'contacts.member.manage');const result=success(await get(f,'contextGet'))
 const rows=await service.db.admin`SELECT code,label FROM feishu_admin.org_dictionary_item WHERE tenant_id=${f.a.tenant.id} AND enabled=true ORDER BY sort_order,id`
 assertLarkApiData('contextGet','only enabled tenant-owned job-title choices are exposed with member management permission',result,{...admin,job_titles:rows})
})
it('LARK-CT-CONTEXT-004: revoked, expired, disabled and empty-scope assignments immediately remove administration hints',async()=>{
 const f=await fixture(),db=service.db.admin
 expect(success(await get(f,'contextGet')).admin).toBe(true)
 // Auth revokes the admin session's eligibility before Contacts can emit a hint.
 await db`UPDATE feishu_admin.admin_assignment SET revoked_at=now() WHERE id=${f.grant.assignment.id}`;expect((await get(f,'contextGet')).body).toEqual({ok:false,error:{code:'ADMIN_ACCESS_DENIED',message:'当前账号没有有效管理员任职。'}})
 await db`UPDATE feishu_admin.admin_assignment SET revoked_at=NULL,expires_at=now()-interval '1 second' WHERE id=${f.grant.assignment.id}`;expect((await get(f,'contextGet')).body).toMatchObject({ok:false,error:{code:'ADMIN_ACCESS_DENIED'}})
 await db`UPDATE feishu_admin.admin_assignment SET expires_at=NULL WHERE id=${f.grant.assignment.id}`;await db`UPDATE feishu_admin.admin_role SET enabled=false WHERE id=${f.grant.role.id}`;expect((await get(f,'contextGet')).body).toMatchObject({ok:false,error:{code:'ADMIN_ACCESS_DENIED'}})
 await db`UPDATE feishu_admin.admin_role SET enabled=true WHERE id=${f.grant.role.id}`;await db`UPDATE feishu_admin.scope_set SET base_mode='none' WHERE id=${f.grant.scope.id}`;expect(success(await get(f,'contextGet')).admin).toBe(false)
 const normal=await ordinary();await allow(normal.a);expect(success(await get(normal,'contextGet'))).toEqual(context(normal.a))
})
it('LARK-CT-CONTEXT-005: revoked sessions and frozen members cannot reuse a previous identity context',async()=>{
 const f=await ordinary(),g=await ordinary();success(await get(f,'contextGet'));success(await get(g,'contextGet'));await service.db.admin`UPDATE feishu_admin.login_session SET revoked_at=now() WHERE id=${f.a.session.id}`;await service.db.admin`UPDATE feishu_admin.member SET account_status='disabled' WHERE id=${g.a.member.id}`
 for(const who of [f,g])expect((await get(who,'contextGet')).body).toMatchObject({ok:false,error:{code:'SESSION_REVOKED'}})
})
it('LARK-CT-CONTEXT-006: documented curl reaches the packaged Web and matches the selected persisted identity',async()=>{
 const f=await ordinary(),directory=resolve(process.env.LARK_SPEC_ROOT??'../../../mokelay-lark-workspace','design/contacts/tech-doc/api'),env={...process.env};delete env.LARK_ASSET_DIR;const web=await startLarkWeb(env)
 try{const{stdout}=await promisify(execFile)('sh',[resolve(directory,'dsl-calls.sh'),'contextGet'],{env:{...env,LARK_BASE_URL:web.base,LARK_AUTH_MODE:'cookie',LARK_BROWSER_COOKIE:f.b.cookie,LARK_ACCOUNT_COOKIE:f.a.cookie.split('; ').slice(1).join('; '),LARK_X_ACCOUNT_CONTEXT:f.a.session.public_id},timeout:20000});const response=JSON.parse(stdout);expect(response.ok).toBe(true)
 const[row]=await service.db.admin`SELECT m.public_id AS member_id,t.public_id AS tenant_id FROM feishu_admin.member m JOIN feishu_admin.tenant t ON t.id=m.tenant_id WHERE m.id=${f.a.member.id}`
 assertLarkApiData('contextGet','generated call returns the database identity and validated capability vector',response.data,{...context(f.a),identity:row});const sha=(b:Buffer)=>createHash('sha256').update(b).digest('hex');recordLarkEvidence('documentation',{runtime:'packaged Node Web',operationId:'contextGet',openapiSha256:sha(await readFile(resolve(directory,'openapi.json'))),callsSha256:sha(await readFile(resolve(directory,'dsl-calls.sh')))});recordLarkEvidence('http',{source:'generated-curl',request:{method:'GET',path:routes.contextGet},response:{status:200,body:response}})
 }finally{await stopLarkProcess(web.child)}
},60000)
it('LARK-CT-CONTEXT-007: oversized administrative title dictionaries fail explicitly without returning a truncated set',async()=>{
 const f=await fixture();await allow(f.a,'contacts.member.manage');for(let i=0;i<101;i++)await title(f.a,'title-'+i,'Title '+i);const result=(await get(f,'contextGet')).body;expect(result.ok).toBe(false);expect(result.data).toBeUndefined();expect(await service.db.admin`SELECT id FROM feishu_admin.org_dictionary_item WHERE tenant_id=${f.a.tenant.id}`).toHaveLength(101)
})

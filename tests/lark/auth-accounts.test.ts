import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { authService } from '../helpers/lark-auth'
import { auditedFetch as fetch, recordLarkEvidence } from '../helpers/lark-evidence'
let service:Awaited<ReturnType<typeof authService>>
beforeAll(async()=>{service=await authService();await service.application.snapshot()},120_000)
beforeEach(async()=>{await service.db.admin`TRUNCATE feishu_admin.tenant,feishu_admin.browser_session,feishu_admin.login_identifier,feishu_admin.auth_event,feishu_admin.auth_idempotency CASCADE`})
afterAll(async()=>{if(service)await service.close()})
const route='/api/lark/d48bdd3e-6dc0-5ac0-aec3-b81e38333f84'
async function fixture(){
 const b=await service.browser(),db=service.db.admin
 const [identifier]=await db`INSERT INTO feishu_admin.login_identifier(kind,issuer,normalized_hmac,ciphertext,key_ref) VALUES ('email','email:exact-local',${randomUUID()},${Buffer.from('fixture')},'lark.auth.identifier') RETURNING id`
 const [flow]=await db`INSERT INTO feishu_admin.auth_flow(browser_session_id,intent,return_path,expires_at,first_factor_method,first_factor_at,proved_identifier_id,state,next_action) VALUES (${b.id},'login','/',now()+interval '10 minutes','otp',now(),${identifier!.id},'channel_verified','SELECT_ACCOUNT') RETURNING id,public_id`
 return {b,flow:flow!,identifier:identifier!}
}
async function bind(f:Awaited<ReturnType<typeof fixture>>){
 const a=await service.account(f.b),db=service.db.admin
 await db`INSERT INTO feishu_admin.tenant_account_identifier(tenant_id,tenant_account_id,identifier_id,verified_at,bound_at,verification_flow_id) VALUES (${a.tenant.id},${a.account.id},${f.identifier.id},now(),now(),${f.flow.id})`
 await db`INSERT INTO feishu_admin.auth_flow_account(flow_id,target_tenant_id,target_account_id,proof_method,auth_version,verified_at,expires_at) VALUES (${f.flow.id},${a.tenant.id},${a.account.id},'otp',1,now(),now()+interval '5 minutes')`
 return a
}
async function accounts(f:Awaited<ReturnType<typeof fixture>>){return await(await fetch(service.base+route+'?flow_id='+f.flow.public_id,{headers:{cookie:f.b.cookie}})).json()}
describe('Auth proof-covered accounts and current effective policy',()=>{
 it('LARK-AUTH-ACCOUNTS-001: returns only proof-bound public accounts across RLS partitions, sorted by actual recent use',async()=>{
  const f=await fixture(),a=await bind(f),b=await bind(f);await service.account(f.b)
  await service.db.admin`UPDATE feishu_admin.tenant_account SET last_authenticated_at=now() WHERE id=${b.account.id}`
  const body=await accounts(f);expect(body,JSON.stringify(body)).toMatchObject({ok:true,data:{accounts:[{account_id:b.account.public_id,tenant_id:b.tenant.public_id,status:'active'},{account_id:a.account.public_id,tenant_id:a.tenant.public_id,status:'active'}]}})
  expect(body.data.accounts).toHaveLength(2);expect(body.data.accounts[0].account_suffix).toBe('…'+b.account.public_id.slice(-4));expect(body.data.accounts[0].available_methods).toEqual(['email_otp','password','phone_otp','qr','sso']);expect(Object.keys(body.data.accounts[0]).sort()).toEqual(['account_id','account_suffix','available_methods','last_used_at','member_name','status','tenant_id','tenant_name'])
  const storedProofs=await service.db.admin`SELECT target_tenant_id,target_account_id FROM feishu_admin.auth_flow_account WHERE flow_id=${f.flow.id} ORDER BY target_account_id`
  const asserted={storedProofs:storedProofs.map(row=>({tenant_id:String(row.target_tenant_id),account_id:String(row.target_account_id)})),visibleAccountIds:body.data.accounts.map((row:any)=>row.account_id)}
  expect(asserted).toEqual({storedProofs:[{tenant_id:String(a.tenant.id),account_id:String(a.account.id)},{tenant_id:String(b.tenant.id),account_id:String(b.account.id)}],visibleAccountIds:[b.account.public_id,a.account.public_id]})
  recordLarkEvidence('database',{operationId:'AUTH_ACCOUNTS',asserted})
 })
 it('LARK-AUTH-ACCOUNTS-002: binding revocation, auth-version change and proof expiration remove stale candidates',async()=>{
  const f=await fixture(),a=await bind(f),b=await bind(f),c=await bind(f),d=await bind(f),db=service.db.admin
  await db`UPDATE feishu_admin.tenant_account_identifier SET revoked_at=now() WHERE tenant_account_id=${a.account.id}`;await db`UPDATE feishu_admin.tenant_account SET auth_version=2 WHERE id=${b.account.id}`;await db`UPDATE feishu_admin.auth_flow_account SET expires_at=now()-interval '1 second' WHERE target_account_id=${c.account.id}`
  const body=await accounts(f);expect(body,JSON.stringify(body)).toMatchObject({ok:true});expect(body.data.accounts.map((r:any)=>r.account_id)).toEqual([d.account.public_id])
 })
 it('LARK-AUTH-ACCOUNTS-003: unproved, expired, cancelled and foreign flows cannot enumerate account existence',async()=>{
  const f=await fixture();await bind(f);const other=await fixture();expect(await accounts({...f,b:other.b})).toMatchObject({ok:false,error:{code:'FLOW_NOT_VISIBLE'}})
  await service.db.admin`UPDATE feishu_admin.auth_flow SET first_factor_at=NULL WHERE id=${f.flow.id}`;expect(await accounts(f)).toMatchObject({ok:false,error:{code:'PROOF_REQUIRED'}})
  await service.db.admin`UPDATE feishu_admin.auth_flow SET first_factor_at=now(),expires_at=now()-interval '1 second' WHERE id=${f.flow.id}`;expect(await accounts(f)).toMatchObject({ok:false,error:{code:'FLOW_EXPIRED'}})
  await service.db.admin`UPDATE feishu_admin.auth_flow SET expires_at=now()+interval '1 minute',state='cancelled' WHERE id=${f.flow.id}`;expect(await accounts(f)).toMatchObject({ok:false})
 })
 it('LARK-AUTH-ACCOUNTS-004: restricted and pending states reveal no internal restriction reason',async()=>{
  const f=await fixture(),a=await bind(f),b=await bind(f),c=await bind(f),db=service.db.admin
  await db`UPDATE feishu_admin.tenant SET status='suspended' WHERE id=${a.tenant.id}`;await db`UPDATE feishu_admin.member SET employment_status='departed',departed_at=now() WHERE id=${b.member.id}`;await db`UPDATE feishu_admin.tenant_account SET status='pending' WHERE id=${c.account.id}`
  const body=await accounts(f);expect(body,JSON.stringify(body)).toMatchObject({ok:true});for(const id of [a.account.public_id,b.account.public_id])expect(body.data.accounts.find((r:any)=>r.account_id===id)).toMatchObject({status:'restricted',available_methods:[]});expect(body.data.accounts.find((r:any)=>r.account_id===c.account.public_id).status).toBe('pending')
 })
})
const defaultRules={allowed_methods:['password','phone_otp','email_otp','sso','qr'],member_mfa:'optional',web_absolute_seconds:43200,web_idle_seconds:1800,remember_absolute_seconds:2592000,remember_idle_seconds:604800,admin_absolute_seconds:28800,admin_idle_seconds:1800,max_browser_sessions:5,sso_only:false,identity_provider_id:null}
async function policy(a:Awaited<ReturnType<typeof bind>>,kind:'tenant'|'member'|'group'|'department',target:string|null,rules:Record<string,unknown>,options:{excludeMember?:boolean,descendants?:boolean,from?:Date,to?:Date,priority?:number,depth?:number}={}){
 const db=service.db.admin,tid=a.tenant.id
 const [scope]=await db`INSERT INTO feishu_admin.scope_set(tenant_id,name,base_mode) VALUES (${tid},'Auth policy scope',${kind==='tenant'?'all':'selected'}) RETURNING id`
 if(target){const table={member:'scope_member',group:'scope_group',department:'scope_department',tenant:''}[kind];if(kind==='department')await db`INSERT INTO feishu_admin.scope_department(tenant_id,scope_id,target_id,include_descendants) VALUES (${tid},${scope!.id},${target},${options.descendants??true})`;else await db.unsafe(`INSERT INTO feishu_admin.${table}(tenant_id,scope_id,target_id) VALUES ($1,$2,$3)`,[tid,scope!.id,target])}
 if(options.excludeMember)await db`INSERT INTO feishu_admin.scope_member(tenant_id,scope_id,target_id,effect) VALUES (${tid},${scope!.id},${a.member.id},'exclude')`
 const [p]=await db`INSERT INTO feishu_admin.security_policy(tenant_id,code,name,kind,status) VALUES (${tid},${randomUUID()},'Login policy','login','draft') RETURNING id`
 const [v]=await db`INSERT INTO feishu_admin.security_policy_version(tenant_id,policy_id,version,rules) VALUES (${tid},${p!.id},1,${db.json({...defaultRules,...rules})}) RETURNING id`
 await db`INSERT INTO feishu_admin.policy_binding(tenant_id,policy_version_id,subject_scope_id,auth_subject_kind,priority,department_depth,effective_from,effective_to) VALUES (${tid},${v!.id},${scope!.id},${kind},${options.priority??100},${options.depth??null},${options.from??new Date(Date.now()-1000)},${options.to??null})`
 await db`UPDATE feishu_admin.security_policy_version SET published_at=now(),published_by_id=${a.member.id},rules_hash='test-fixture' WHERE id=${v!.id}`
 await db`UPDATE feishu_admin.security_policy SET status='enabled',active_version_id=${v!.id} WHERE id=${p!.id}`
 return {scope:scope!,policy:p!,version:v!}
}
async function department(a:Awaited<ReturnType<typeof bind>>,parent:string|null=null){const [d]=await service.db.admin`INSERT INTO feishu_admin.department(tenant_id,parent_id,code,name) VALUES (${a.tenant.id},${parent},${randomUUID()},'Policy department') RETURNING id`;return d!}
async function group(a:Awaited<ReturnType<typeof bind>>,version=1){const db=service.db.admin;const[g]=await db`INSERT INTO feishu_admin.user_group(tenant_id,name,computed_version) VALUES (${a.tenant.id},'Policy group',${version}) RETURNING id`;await db`INSERT INTO feishu_admin.user_group_member(tenant_id,group_id,member_id,computed_version) VALUES (${a.tenant.id},${g!.id},${a.member.id},${version})`;return g!}
import { executeFragmentCommand } from 'mokelay-server-core/utils/orchestration'
import { createExecutionContext } from 'mokelay-server-core/utils/execution-context'
async function effective(a:Awaited<ReturnType<typeof bind>>){const release=await service.application.snapshot();return(await executeFragmentCommand({fragmentUuid:'auth__effective_policy',params:{member_id:a.member.id}},{...service.application.runtime,loadApiJson:release.loadApiJson,context:createExecutionContext({entrypoint:'worker',principal:{tenantId:a.tenant.id},releaseId:release.releaseId})})).data as any}
it('LARK-AUTH-ACCOUNTS-005: actual department ancestry overrides stale depth snapshots and member/group precedence is deterministic',async()=>{
 const f=await fixture(),a=await bind(f),root=await department(a),leaf=await department(a,root.id),db=service.db.admin
 await db`INSERT INTO feishu_admin.member_department(tenant_id,member_id,department_id) VALUES (${a.tenant.id},${a.member.id},${leaf.id})`
 await policy(a,'tenant',null,{allowed_methods:['qr']});await policy(a,'department',root.id,{allowed_methods:['email_otp']},{depth:999,priority:1});await policy(a,'department',leaf.id,{allowed_methods:['phone_otp']},{depth:0,priority:999})
 let r=await accounts(f);expect(r,JSON.stringify(r)).toMatchObject({ok:true});expect(r.data.accounts[0].available_methods).toEqual(['phone_otp'])
 const g=await group(a);await policy(a,'group',g.id,{allowed_methods:['password','phone_otp']});r=await accounts(f);expect(r.data.accounts[0].available_methods).toEqual(['password','phone_otp'])
 await policy(a,'member',a.member.id,{allowed_methods:['password']});r=await accounts(f);expect(r.data.accounts[0].available_methods).toEqual(['password'])
})
it('LARK-AUTH-ACCOUNTS-006: same-tier intersections preserve empty results and use stronger MFA/minimum duration and sessions',async()=>{
 const f=await fixture(),a=await bind(f);await policy(a,'member',a.member.id,{allowed_methods:['password','phone_otp'],member_mfa:'password_channel',web_idle_seconds:600,max_browser_sessions:2},{priority:1});await policy(a,'member',a.member.id,{allowed_methods:['password','email_otp'],member_mfa:'password_totp',web_absolute_seconds:3600,max_browser_sessions:3},{priority:999});
 const result=await effective(a);expect(result.rules).toMatchObject({allowed_methods:['password'],member_mfa:'password_totp',web_idle_seconds:600,web_absolute_seconds:3600,max_browser_sessions:2});expect(result.matchedIds).toHaveLength(2)
 expect((await accounts(f)).data.accounts[0].available_methods).toEqual(['password']);await policy(a,'member',a.member.id,{allowed_methods:['sso']});expect((await accounts(f)).data.accounts[0].available_methods).toEqual([])
})
it('LARK-AUTH-ACCOUNTS-007: exclusions, effective windows and current group generations determine actual scope',async()=>{
 const f=await fixture(),a=await bind(f),db=service.db.admin;await policy(a,'tenant',null,{allowed_methods:['phone_otp']});await policy(a,'tenant',null,{allowed_methods:['sso']},{excludeMember:true});await policy(a,'member',a.member.id,{allowed_methods:['qr']},{from:new Date(Date.now()+60000)});await policy(a,'member',a.member.id,{allowed_methods:['qr']},{from:new Date(Date.now()-120000),to:new Date(Date.now()-60000)});
 const g=await group(a,1);await policy(a,'group',g.id,{allowed_methods:['password']});await db`UPDATE feishu_admin.user_group SET computed_version=2 WHERE id=${g.id}`;expect((await accounts(f)).data.accounts[0].available_methods).toEqual(['phone_otp']);await db`UPDATE feishu_admin.user_group_member SET computed_version=2 WHERE group_id=${g.id}`;expect((await accounts(f)).data.accounts[0].available_methods).toEqual(['password']);await db`UPDATE feishu_admin.user_group SET status='recomputing' WHERE id=${g.id}`;expect(await accounts(f)).toMatchObject({ok:false,error:{code:'POLICY_UNAVAILABLE'}})
})
it('LARK-AUTH-ACCOUNTS-008: department include_descendants=false cannot match ancestors and current topology is re-evaluated',async()=>{
 const f=await fixture(),a=await bind(f),root=await department(a),leaf=await department(a,root.id),db=service.db.admin
 await db`INSERT INTO feishu_admin.member_department(tenant_id,member_id,department_id) VALUES (${a.tenant.id},${a.member.id},${leaf.id})`;await policy(a,'tenant',null,{allowed_methods:['phone_otp']});await policy(a,'department',root.id,{allowed_methods:['password']},{descendants:false});expect((await accounts(f)).data.accounts[0].available_methods).toEqual(['phone_otp']);await policy(a,'department',root.id,{allowed_methods:['email_otp']});expect((await accounts(f)).data.accounts[0].available_methods).toEqual(['email_otp']);await db`UPDATE feishu_admin.department SET parent_id=NULL WHERE id=${leaf.id}`;expect((await accounts(f)).data.accounts[0].available_methods).toEqual(['phone_otp'])
})
it('LARK-AUTH-ACCOUNTS-009: SSO-only policy accepts only an enabled, tested current provider and never advertises local methods',async()=>{
 const f=await fixture(),a=await bind(f),db=service.db.admin;const [scope]=await db`INSERT INTO feishu_admin.scope_set(tenant_id,name,base_mode) VALUES (${a.tenant.id},'IdP scope','all') RETURNING id`
 const [provider]=await db`INSERT INTO feishu_admin.identity_provider(tenant_id,name,protocol,issuer,metadata,scope_id,enabled,tested_version) VALUES (${a.tenant.id},'Test provider','oidc','https://idp.example.test',${db.json({})},${scope!.id},true,1) RETURNING id,public_id`
 await policy(a,'member',a.member.id,{allowed_methods:['sso','password'],sso_only:true,identity_provider_id:provider!.public_id});let r=await accounts(f);expect(r,JSON.stringify(r)).toMatchObject({ok:true});expect(r.data.accounts[0].available_methods).toEqual(['sso'])
 await db`UPDATE feishu_admin.identity_provider SET configuration_version=2 WHERE id=${provider!.id}`;expect(await accounts(f)).toMatchObject({ok:false,error:{code:'POLICY_UNAVAILABLE'}});await db`UPDATE feishu_admin.identity_provider SET tested_version=2,enabled=false WHERE id=${provider!.id}`;expect(await accounts(f)).toMatchObject({ok:false,error:{code:'POLICY_UNAVAILABLE'}})
})
it('LARK-AUTH-ACCOUNTS-010: published policy versions, bindings and selector snapshots stay immutable without relying on caller search_path',async()=>{
 const f=await fixture(),a=await bind(f),p=await policy(a,'tenant',null,{allowed_methods:['password']}),db=service.db.admin
 for(const query of [`UPDATE feishu_admin.security_policy_version SET rules='{}'::jsonb WHERE id=${p.version.id}`,`DELETE FROM feishu_admin.policy_binding WHERE policy_version_id=${p.version.id}`,`UPDATE feishu_admin.scope_set SET base_mode='none' WHERE id=${p.scope.id}`,`INSERT INTO feishu_admin.scope_member(tenant_id,scope_id,target_id,effect) VALUES (${a.tenant.id},${p.scope.id},${a.member.id},'exclude')`])await expect(db.unsafe(query)).rejects.toMatchObject(service.db.dialect==='mysql'?{code:'ER_SIGNAL_EXCEPTION',sqlState:'45000'}:{code:'55000'})
 expect((await accounts(f)).data.accounts[0].available_methods).toEqual(['password'])
})
it('LARK-AUTH-ACCOUNTS-011: a concurrent tenant revocation finishes before any candidate metadata can be returned',async()=>{
 const f=await fixture(),a=await bind(f);let request:Promise<any>|undefined,settled=false
 await service.db.admin.begin(async sql=>{await sql`SELECT id FROM feishu_admin.tenant WHERE id=${a.tenant.id} FOR UPDATE`;request=accounts(f).finally(()=>{settled=true});await new Promise(done=>setTimeout(done,80));expect(settled).toBe(false);await sql`UPDATE feishu_admin.tenant_account SET auth_version=2 WHERE id=${a.account.id}`})
 expect(await request).toMatchObject({ok:true,data:{accounts:[]}})
})
it('LARK-AUTH-ACCOUNTS-012: candidate budget and request contract fail explicitly instead of returning a partial list',async()=>{
 const f=await fixture();for(let i=0;i<31;i++)await bind(f);expect(await accounts(f)).toMatchObject({ok:false,error:{code:'ACCOUNT_LIMIT_REACHED'}})
 for(const query of ['flow_id=invalid','flow_id='+f.flow.public_id+'&flow_id='+f.flow.public_id,'flow_id='+f.flow.public_id+'&tenant_id=1']){const body=await(await fetch(service.base+route+'?'+query,{headers:{cookie:f.b.cookie}})).json();expect(body).toMatchObject({ok:false,error:{code:'INVALID_ARGUMENT'}})}
})

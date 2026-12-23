import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { resolve } from 'node:path'
import { readFile } from 'node:fs/promises'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest'
import { authService } from '../helpers/lark-auth'
import { auditedFetch as fetch, assertLarkApiData, recordLarkEvidence } from '../helpers/lark-evidence'
import { mysqlRole } from '../helpers/lark-mysql-role'
import { startLarkWeb, stopLarkProcess } from '../helpers/lark-process'

let service:Awaited<ReturnType<typeof authService>>,routes:Record<string,string>
const saved:Record<string,string|undefined>={}
beforeAll(async()=>{
 for(const key of ['LARK_AUTH_SESSION_KEY_B64','LARK_CONTACTS_RECEIPT_KEY_B64']){saved[key]=process.env[key];process.env[key]=randomBytes(32).toString('base64')}
 service=await authService();const m=JSON.parse(await readFile('server/assets/lark/manifest.json','utf8'));routes=Object.fromEntries(m.http.filter((e:any)=>e.module==='contacts').map((e:any)=>[e.origin.operationId,e.path]))
},120000)
beforeEach(async()=>{await service.db.admin`TRUNCATE feishu_admin.tenant,feishu_admin.browser_session,feishu_admin.login_identifier,feishu_admin.auth_event,feishu_admin.auth_idempotency,feishu_admin.platform_job,feishu_admin.platform_consumer_receipt,feishu_admin.auth_rate_limit_bucket CASCADE`})
afterEach(async()=>{if(service)recordLarkEvidence('database',{
 personal:await service.db.admin`SELECT public_id,tenant_id,member_id,target_tenant_id,target_member_id,starred,row_version FROM feishu_admin.ct_personal ORDER BY id`,
 receipts:await service.db.admin`SELECT public_id,operation_id,response_kind,result_ref FROM feishu_admin.ct_idempotency ORDER BY id`,
 audit:await service.db.admin`SELECT action,object_key,changes FROM feishu_admin.audit_event WHERE action LIKE 'contacts.%' ORDER BY id`,
 events:await service.db.admin`SELECT event_type,payload FROM feishu_admin.outbox_event WHERE event_type LIKE 'contacts.%' ORDER BY id`,
})})
afterAll(async()=>{if(service)await service.close();for(const[key,value]of Object.entries(saved))if(value===undefined)delete process.env[key];else process.env[key]=value})
async function actor(){const browser=await service.browser(),account=await service.account(browser,{provenPassword:true});return{browser,account,headers:{cookie:account.cookie,'x-account-context':account.session.public_id}}}
type Actor=Awaited<ReturnType<typeof actor>>
const identity=(a:Actor)=>({tenant_id:a.account.tenant.public_id as string,member_id:a.account.member.public_id as string})
async function local(a:Actor){const[row]=await service.db.admin`INSERT INTO feishu_admin.member(tenant_id,public_id,display_name,account_status,remark) VALUES (${a.account.tenant.id},${randomUUID()},'Directory name','active','Organization remark') RETURNING id,public_id`;return{internal:row!,identity:{tenant_id:a.account.tenant.public_id as string,member_id:row!.public_id as string}}}
async function pair(a:Actor,b:Actor){const[left,right]=BigInt(a.account.member.id)<BigInt(b.account.member.id)?[a,b]:[b,a];const[row]=await service.db.admin`INSERT INTO feishu_admin.ct_pair(public_id,left_tenant_id,left_member_id,right_tenant_id,right_member_id,state,connected_at) VALUES (${randomUUID()},${left.account.tenant.id},${left.account.member.id},${right.account.tenant.id},${right.account.member.id},'connected',now()) RETURNING id,public_id`;return row!}
async function request(a:Actor,target:ReturnType<typeof identity>,input?:unknown,key=randomUUID()){
 const operation=input===undefined?'personalGet':'personalUpdate',body={...target,...(input as object)}
 const response=await fetch(service.base+routes[operation]+(input===undefined?'?'+new URLSearchParams(target):''),{method:input===undefined?'GET':'POST',headers:{...a.headers,...(input===undefined?{}:{'content-type':'application/json',origin:service.base,'x-csrf-token':a.browser.csrf,'idempotency-key':key})},...(input===undefined?{}:{body:JSON.stringify(body)})})
 return await response.json()
}
function success(result:any){expect(result,JSON.stringify(result)).toMatchObject({ok:true});return result.data}
async function check(a:Actor,target:ReturnType<typeof identity>,result:any,operation='personalUpdate'){
 const[row]=await service.db.admin`SELECT p.nickname,p.description,p.starred,p.row_version FROM feishu_admin.ct_personal p JOIN feishu_admin.tenant t ON t.id=p.target_tenant_id JOIN feishu_admin.member m ON m.id=p.target_member_id WHERE p.tenant_id=${a.account.tenant.id} AND p.member_id=${a.account.member.id} AND t.public_id=${target.tenant_id} AND m.public_id=${target.member_id}`
 assertLarkApiData(operation,'personal projection equals only the authenticated owner row',result,{identity:target,nickname:row!.nickname,description:row!.description,starred:row!.starred,version:Number(row!.row_version)})
}
it('LARK-CT-PERSONAL-001: own-tenant and connected external notes have exact private projections and never overwrite organizational contact data',async()=>{
 const a=await actor(),b=await actor(),same=await local(a);await pair(a,b)
 for(const target of [same.identity,identity(b)]){
  expect(success(await request(a,target))).toEqual({identity:target,nickname:'',description:'',starred:false,version:0})
  const value=success(await request(a,target,{nickname:'  Private name  ',description:'Private note',expected_version:0}));expect(value.nickname).toBe('Private name');await check(a,target,value)
  await check(a,target,success(await request(a,target)),'personalGet')
 }
 expect((await service.db.admin`SELECT display_name,remark FROM feishu_admin.member WHERE id=${same.internal.id}`)[0]).toEqual({display_name:'Directory name',remark:'Organization remark'})
 const audit=await service.db.admin`SELECT changes FROM feishu_admin.audit_event WHERE action='contacts.personal.updated'`;expect(audit).toHaveLength(2);expect(JSON.stringify(audit)).not.toContain('Private note');expect(JSON.stringify(audit)).not.toContain('Private name')
})
it('LARK-CT-PERSONAL-002: CAS and encrypted replay preserve the original result after later updates and do not duplicate audit or events',async()=>{
 const a=await actor(),target=(await local(a)).identity,key=randomUUID(),input={nickname:'First',description:'Note',expected_version:0}
 const first=success(await request(a,target,input,key)),second=success(await request(a,target,{nickname:'Second',description:'Changed',expected_version:1}));await check(a,target,second)
 expect(success(await request(a,target,input,key))).toEqual(first)
 expect(await request(a,target,{...input,nickname:'Different'},key)).toMatchObject({ok:false,error:{code:'IDEMPOTENCY_CONFLICT'}})
 expect(await request(a,target,input)).toMatchObject({ok:false,error:{code:'VERSION_CONFLICT'}})
 expect(await service.db.admin`SELECT id FROM feishu_admin.audit_event WHERE action='contacts.personal.updated'`).toHaveLength(2)
 expect(await service.db.admin`SELECT id FROM feishu_admin.outbox_event WHERE event_type='contacts.personal.changed'`).toHaveLength(2)
})
it('LARK-CT-PERSONAL-003: concurrent first creation has one CAS winner and keeps the stored star when editing remarks',async()=>{
 const a=await actor(),target=(await local(a)).identity,results=await Promise.all(['First','Second'].map(nickname=>request(a,target,{nickname,description:'',expected_version:0})))
 expect(results.filter(r=>r.ok)).toHaveLength(1);expect(results.find(r=>!r.ok).error.code).toBe('VERSION_CONFLICT')
 await service.db.admin`UPDATE feishu_admin.ct_personal SET starred=true WHERE member_id=${a.account.member.id}`
 const value=success(await request(a,target,{nickname:'',description:'Only my note',expected_version:1}));expect(value.starred).toBe(true);expect(value.nickname).toBe('');await check(a,target,value)
})
it('LARK-CT-PERSONAL-004: relationship removal denies read, write and old receipt replay without deleting the owner note',async()=>{
 const a=await actor(),b=await actor(),p=await pair(a,b),target=identity(b),key=randomUUID(),input={nickname:'Private',description:'Retained note',expected_version:0};success(await request(a,target,input,key))
 await service.db.admin`UPDATE feishu_admin.ct_pair SET state='removed',removed_at=now() WHERE id=${p.id}`
 for(const result of [await request(a,target),await request(a,target,input,key),await request(a,target,{...input,expected_version:1})])expect(result).toMatchObject({ok:false,error:{code:'CONTACT_UNAVAILABLE'}})
 const[row]=await service.db.admin`SELECT description,row_version FROM feishu_admin.ct_personal`;expect(row).toEqual({description:'Retained note',row_version:'1'})
 expect(await service.db.admin`SELECT id FROM feishu_admin.ct_idempotency`).toHaveLength(1)
})
it('LARK-CT-PERSONAL-005: discovery and lock routines require the exact pair endpoint and reveal no unrelated member or tenant columns',async()=>{
 const a=await actor(),b=await actor(),c=await actor();await pair(a,b)
 const web=await mysqlRole(),worker=await mysqlRole(service.db.workerUrl)
 try{
  await web.query('SET @mokelay_app_tenant_id=?,@mokelay_app_member_id=?',[a.account.tenant.id,a.account.member.id])
  const rows=await web.call('read_contact_pair_identity',[b.account.tenant.public_id,b.account.member.public_id]);expect(rows).toHaveLength(1)
  expect(Object.keys(rows[0]!).sort()).toEqual(['tenant_id','member_id','pair_id','pair_state','tenant_status','member_status','employment_status','deleted_at','account_status'].sort())
  expect(rows[0]).toMatchObject({tenant_id:b.account.tenant.id,member_id:b.account.member.id,pair_state:'connected'})
  expect(await web.call('read_contact_pair_identity',[c.account.tenant.public_id,c.account.member.public_id])).toEqual([])
  expect(await web.call('lock_contact_tenant_shared',[c.account.tenant.id])).toEqual([])
  expect(await web.call('lock_contact_tenant_exclusive',[c.account.tenant.id])).toEqual([])
  expect(await web.query('SELECT id FROM tenant WHERE id=?',[b.account.tenant.id])).toEqual([])
  await web.query('BEGIN');expect(await web.call('lock_contact_tenant_exclusive',[b.account.tenant.id])).toEqual([{tenant_id:b.account.tenant.id}]);await web.query('ROLLBACK')
  await worker.query('SET @mokelay_app_tenant_id=?,@mokelay_app_member_id=?',[a.account.tenant.id,a.account.member.id])
  for(const[name,args]of [['read_contact_pair_identity',[b.account.tenant.public_id,b.account.member.public_id]],['lock_contact_tenant_shared',[b.account.tenant.id]],['lock_contact_tenant_exclusive',[b.account.tenant.id]]] as [string,unknown[]][])await expect(worker.call(name,args)).rejects.toMatchObject({code:'ER_PROCACCESS_DENIED_ERROR'})
 }finally{await web.close();await worker.close()}
 expect(await request(c,identity(b))).toMatchObject({ok:false,error:{code:'CONTACT_UNAVAILABLE'}})
})
it('LARK-CT-PERSONAL-006: frozen, departed, deleted or disabled targets cannot reveal saved notes or accept writes',async()=>{
 const a=await actor(),b=await actor();await pair(a,b);const target=identity(b);success(await request(a,target,{nickname:'Private',description:'Note',expected_version:0}))
 const db=service.db.admin
 for(const change of ['member','employment','deleted','account','tenant']){
  if(change==='member')await db`UPDATE feishu_admin.member SET account_status='frozen' WHERE id=${b.account.member.id}`
  if(change==='employment')await db`UPDATE feishu_admin.member SET employment_status='departed' WHERE id=${b.account.member.id}`
  if(change==='deleted')await db`UPDATE feishu_admin.member SET deleted_at=now() WHERE id=${b.account.member.id}`
  if(change==='account')await db`UPDATE feishu_admin.tenant_account SET status='locked' WHERE id=${b.account.account.id}`
  if(change==='tenant')await db`UPDATE feishu_admin.tenant SET status='suspended' WHERE id=${b.account.tenant.id}`
  expect(await request(a,target)).toMatchObject({ok:false,error:{code:'CONTACT_UNAVAILABLE'}})
  expect(await request(a,target,{nickname:'Changed',description:'',expected_version:1})).toMatchObject({ok:false,error:{code:'CONTACT_UNAVAILABLE'}})
  await db`UPDATE feishu_admin.member SET account_status='active',employment_status='active',deleted_at=NULL WHERE id=${b.account.member.id}`
  await db`UPDATE feishu_admin.tenant_account SET status='active' WHERE id=${b.account.account.id}`
  await db`UPDATE feishu_admin.tenant SET status='active' WHERE id=${b.account.tenant.id}`
 }
 expect((await db`SELECT row_version FROM feishu_admin.ct_personal`)[0]!.row_version).toBe('1')
})
it('LARK-CT-PERSONAL-007: personal data remains private to a member within the same tenant and pair rows cannot be borrowed by another member',async()=>{
 const a=await actor(),b=await actor(),target=identity(b),same=await local(a);await pair(a,b);success(await request(a,target,{nickname:'Private',description:'Owner note',expected_version:0}))
 const web=await mysqlRole()
 try{
  await web.query('SET @mokelay_app_tenant_id=?,@mokelay_app_member_id=?',[a.account.tenant.id,same.internal.id])
  for(const table of ['ct_personal','ct_idempotency','ct_pair','ct_request'])expect(await web.query('SELECT id FROM '+table)).toEqual([])
  expect(await web.call('read_contact_pair_identity',[b.account.tenant.public_id,b.account.member.public_id])).toEqual([])
 }finally{await web.close()}
})
it('LARK-CT-PERSONAL-008: nickname limits count Unicode code points after trim and reject self, missing, foreign and malformed targets without writes',async()=>{
 const a=await actor(),target=(await local(a)).identity,nickname='界'.repeat(50),description='🙂'.repeat(500)
 const result=success(await request(a,target,{nickname:'  '+nickname+'  ',description,expected_version:0}));expect(result.nickname).toBe(nickname);await check(a,target,result)
 for(const input of [{nickname:'界'.repeat(51),description:'',expected_version:1},{nickname:'',description:'🙂'.repeat(501),expected_version:1},{nickname:null,description:'',expected_version:1},{nickname:'',description:'',expected_version:-1}])expect((await request(a,target,input)).ok).toBe(false)
 expect(await request(a,identity(a),{nickname:'Me',description:'',expected_version:0})).toMatchObject({ok:false,error:{code:'INVALID_TARGET'}})
 expect(await request(a,{...target,member_id:randomUUID()})).toMatchObject({ok:false,error:{code:'CONTACT_UNAVAILABLE'}})
 expect(await service.db.admin`SELECT id FROM feishu_admin.ct_personal`).toHaveLength(1)
})
it('LARK-CT-PERSONAL-009: directory base visibility is enforced before reading or replaying personal data',async()=>{
 const a=await actor(),target=(await local(a)).identity,key=randomUUID(),input={nickname:'Private',description:'Note',expected_version:0};success(await request(a,target,input,key))
 await service.db.admin`INSERT INTO feishu_admin.ct_directory_policy(tenant_id,public_id,base_visibility) VALUES (${a.account.tenant.id},${randomUUID()},'self')`
 expect(await request(a,target)).toMatchObject({ok:false,error:{code:'CONTACT_UNAVAILABLE'}})
 expect(await request(a,target,input,key)).toMatchObject({ok:false,error:{code:'CONTACT_UNAVAILABLE'}})
 expect((await service.db.admin`SELECT row_version FROM feishu_admin.ct_personal`)[0]!.row_version).toBe('1')
})
it('LARK-CT-PERSONAL-010: reciprocal cross-tenant writes acquire the same tenant order and both preserve their independent owner rows',async()=>{
 const a=await actor(),b=await actor();await pair(a,b)
 const results=await Promise.all([request(a,identity(b),{nickname:'My B',description:'A note',expected_version:0}),request(b,identity(a),{nickname:'My A',description:'B note',expected_version:0})])
 await check(a,identity(b),success(results[0]));await check(b,identity(a),success(results[1]))
 expect(await service.db.admin`SELECT id FROM feishu_admin.ct_personal`).toHaveLength(2)
})
it('LARK-CT-PERSONAL-011: a peer account revoked during an authorization-lock wait cannot receive a private-note mutation',async()=>{
 const a=await actor(),b=await actor();await pair(a,b);const db=service.db.admin
 let held!:()=>void,release!:()=>void;const ready=new Promise<void>(r=>held=r),finish=new Promise<void>(r=>release=r)
 const blocker=db.begin(async tx=>{await tx`SELECT id FROM feishu_admin.tenant WHERE id=${b.account.tenant.id} FOR UPDATE`;held();await finish;await tx`UPDATE feishu_admin.tenant_account SET status='locked' WHERE id=${b.account.account.id}`})
 await ready
 const pending=request(a,identity(b),{nickname:'Pending note',description:'Must roll back',expected_version:0})
 try {
  await expect.poll(async()=>Number((await db.unsafe('SELECT COUNT(*) AS total FROM performance_schema.data_lock_waits'))[0]!.total),{timeout:3000}).toBeGreaterThan(0)
 } finally {release();await blocker}
 expect(await pending).toMatchObject({ok:false,error:{code:'CONTACT_UNAVAILABLE'}})
 expect(await db`SELECT id FROM feishu_admin.ct_personal`).toHaveLength(0);expect(await db`SELECT id FROM feishu_admin.ct_idempotency`).toHaveLength(0)
})
it('LARK-CT-PERSONAL-012: an Audit failure rolls back notes, encrypted receipt and Outbox before retrying the same key',async()=>{
 const a=await actor(),target=(await local(a)).identity,key=randomUUID(),body={nickname:'Private',description:'Note',expected_version:0},db=service.db.admin
 await db.unsafe("CREATE FUNCTION feishu_admin.fail_contacts_personal_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.action='contacts.personal.updated' THEN RAISE EXCEPTION 'controlled Contacts audit failure'; END IF; RETURN NEW; END $$")
 await db.unsafe('CREATE TRIGGER fail_contacts_personal_audit BEFORE INSERT ON feishu_admin.audit_event FOR EACH ROW EXECUTE FUNCTION feishu_admin.fail_contacts_personal_audit()')
 try{expect((await request(a,target,body,key)).ok).toBe(false);expect(await db`SELECT id FROM feishu_admin.ct_personal`).toHaveLength(0);expect(await db`SELECT id FROM feishu_admin.ct_idempotency`).toHaveLength(0);expect(await db`SELECT id FROM feishu_admin.outbox_event WHERE event_type='contacts.personal.changed'`).toHaveLength(0)}
 finally{await db.unsafe('DROP TRIGGER fail_contacts_personal_audit ON feishu_admin.audit_event');await db.unsafe('DROP FUNCTION feishu_admin.fail_contacts_personal_audit()')}
 await check(a,target,success(await request(a,target,body,key)))
})
it('LARK-CT-PERSONAL-013: a matching allow expands the base scope while an explicit deny wins before private data or receipts are read',async()=>{
 const a=await actor(),target=(await local(a)).identity,db=service.db.admin,key=randomUUID(),input={nickname:'Private',description:'Note',expected_version:0}
 await db`INSERT INTO feishu_admin.ct_directory_policy(tenant_id,public_id,base_visibility) VALUES (${a.account.tenant.id},${randomUUID()},'self')`
 expect(await request(a,target)).toMatchObject({ok:false,error:{code:'CONTACT_UNAVAILABLE'}})
 const[scope]=await db`INSERT INTO feishu_admin.scope_set(tenant_id,name,base_mode) VALUES (${a.account.tenant.id},'Contact rule scope','all') RETURNING id`
 await db`INSERT INTO feishu_admin.ct_visibility_rule(tenant_id,public_id,viewer_scope_id,target_scope_id,kind,effect) VALUES (${a.account.tenant.id},${randomUUID()},${scope!.id},${scope!.id},'visibility','allow')`
 await check(a,target,success(await request(a,target,input,key)))
 await db`INSERT INTO feishu_admin.ct_visibility_rule(tenant_id,public_id,viewer_scope_id,target_scope_id,kind,effect) VALUES (${a.account.tenant.id},${randomUUID()},${scope!.id},${scope!.id},'visibility','deny')`
 expect(await request(a,target)).toMatchObject({ok:false,error:{code:'CONTACT_UNAVAILABLE'}})
 expect(await request(a,target,input,key)).toMatchObject({ok:false,error:{code:'CONTACT_UNAVAILABLE'}})
 expect((await db`SELECT row_version FROM feishu_admin.ct_personal`)[0]!.row_version).toBe('1')
})
it('LARK-CT-PERSONAL-014: generated note commands call the packaged Node Web with migrated query and body identities and exact MySQL values',async()=>{
 const a=await actor(),target=(await local(a)).identity,directory=resolve(process.env.LARK_SPEC_ROOT??'../../../mokelay-lark-workspace','design/contacts/tech-doc/api'),env={...process.env};delete env.LARK_ASSET_DIR
 const web=await startLarkWeb(env),sha=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex')
 try {
  recordLarkEvidence('documentation',{runtime:'packaged Node Web',operationIds:['personalUpdate','personalGet'],openapiSha256:sha(await readFile(resolve(directory,'openapi.json'))),callsSha256:sha(await readFile(resolve(directory,'dsl-calls.sh')))})
  for(const operation of ['personalUpdate','personalGet']) {
   const body={...target,nickname:'Private curl name',description:'Private curl note',expected_version:0},method=operation==='personalGet'?'GET':'POST'
   const {stdout}=await promisify(execFile)('sh',[resolve(directory,'dsl-calls.sh'),operation],{env:{...process.env,LARK_BASE_URL:web.base,LARK_AUTH_MODE:'cookie',LARK_BROWSER_COOKIE:a.browser.cookie,LARK_ACCOUNT_COOKIE:a.account.cookie.split('; ').slice(1).join('; '),LARK_X_ACCOUNT_CONTEXT:a.account.session.public_id,LARK_CSRF_TOKEN:a.browser.csrf,LARK_ORIGIN:web.base,LARK_IDEMPOTENCY_KEY:randomUUID(),LARK_REQUEST_JSON:JSON.stringify(body),LARK_QUERY_TENANT_ID:target.tenant_id,LARK_QUERY_MEMBER_ID:target.member_id},timeout:20000})
   const response=JSON.parse(stdout);expect(response.ok).toBe(true)
   recordLarkEvidence('http',{source:'generated-curl',request:{method,path:routes[operation],...(method==='GET'?{query:target}:{body})},response:{status:200,body:response}})
   await check(a,target,response.data,operation)
  }
 } finally {await stopLarkProcess(web.child)}
},60000)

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
async function personal(a:Actor,target:ReturnType<typeof identity>,input?:unknown,key=randomUUID()){
 const operation=input===undefined?'personalGet':'personalUpdate',body={...target,...(input as object)}
 const response=await fetch(service.base+routes[operation]+(input===undefined?'?'+new URLSearchParams(target):''),{method:input===undefined?'GET':'POST',headers:{...a.headers,...(input===undefined?{}:{'content-type':'application/json',origin:service.base,'x-csrf-token':a.browser.csrf,'idempotency-key':key})},...(input===undefined?{}:{body:JSON.stringify(body)})})
 return await response.json()
}
function success(result:any){expect(result,JSON.stringify(result)).toMatchObject({ok:true});return result.data}
async function check(a:Actor,target:ReturnType<typeof identity>,result:any,operation='personalUpdate'){
 const[row]=await service.db.admin`SELECT p.nickname,p.description,p.starred,p.row_version FROM feishu_admin.ct_personal p JOIN feishu_admin.tenant t ON t.id=p.target_tenant_id JOIN feishu_admin.member m ON m.id=p.target_member_id WHERE p.tenant_id=${a.account.tenant.id} AND p.member_id=${a.account.member.id} AND t.public_id=${target.tenant_id} AND m.public_id=${target.member_id}`
 assertLarkApiData(operation,'personal projection equals only the authenticated owner row',result,{identity:target,nickname:row!.nickname,description:row!.description,starred:row!.starred,version:Number(row!.row_version)})
}
async function star(a:Actor,targets:ReturnType<typeof identity>[],key=randomUUID()){
 const response=await fetch(service.base+routes.starPut,{method:'POST',headers:{...a.headers,'content-type':'application/json',origin:service.base,'x-csrf-token':a.browser.csrf,'idempotency-key':key},body:JSON.stringify({targets})});return await response.json()
}
async function starred(a:Actor,result:any,expected:ReturnType<typeof identity>[]){
 const rows=await service.db.admin`SELECT t.public_id AS tenant_id,m.public_id AS member_id FROM feishu_admin.ct_personal p JOIN feishu_admin.tenant t ON t.id=p.target_tenant_id JOIN feishu_admin.member m ON m.id=p.target_member_id WHERE p.tenant_id=${a.account.tenant.id} AND p.member_id=${a.account.member.id} AND p.starred=true ORDER BY t.public_id,m.public_id`
 const order=(a:ReturnType<typeof identity>,b:ReturnType<typeof identity>)=>a.tenant_id.localeCompare(b.tenant_id)||a.member_id.localeCompare(b.member_id)
 assertLarkApiData('starPut','all and only authorized unique targets are starred for this owner',rows,[...expected].sort(order))
 const[receipt]=await service.db.admin`SELECT public_id,response_kind FROM feishu_admin.ct_idempotency WHERE public_id=${result.id} AND member_id=${a.account.member.id}`;expect(receipt).toEqual({public_id:result.id,response_kind:'snapshot'});expect(result.version).toBe(1)
}
it('LARK-CT-STAR-001: a local and cross-tenant batch deduplicates identities, preserves private notes and emits only actual star changes',async()=>{
 const a=await actor(),b=await actor(),target=(await local(a)).identity;await pair(a,b)
 const note=success(await personal(a,target,{nickname:'My name',description:'My private note',expected_version:0}))
 const first=success(await star(a,[target,identity(b),target]));await starred(a,first,[target,identity(b)])
 const next=success(await personal(a,target));expect(next).toEqual({...note,starred:true,version:2})
 const again=success(await star(a,[identity(b),target]));await starred(a,again,[target,identity(b)]);expect(success(await personal(a,target))).toEqual(next)
 expect(await service.db.admin`SELECT id FROM feishu_admin.audit_event WHERE action='contacts.star.added'`).toHaveLength(2)
 expect(await service.db.admin`SELECT id FROM feishu_admin.outbox_event WHERE event_type='contacts.star.changed'`).toHaveLength(2)
})
it('LARK-CT-STAR-002: fifty targets commit together and an unauthorized final target leaves no partial note, receipt or event',async()=>{
 const a=await actor(),targets=[] as ReturnType<typeof identity>[]
 for(let i=0;i<50;i++)targets.push((await local(a)).identity)
 const invalid={tenant_id:a.account.tenant.public_id as string,member_id:randomUUID()}
 expect(await star(a,[...targets.slice(0,49),invalid])).toMatchObject({ok:false,error:{code:'CONTACT_UNAVAILABLE'}})
 expect(await service.db.admin`SELECT id FROM feishu_admin.ct_personal`).toHaveLength(0);expect(await service.db.admin`SELECT id FROM feishu_admin.ct_idempotency`).toHaveLength(0)
 const result=success(await star(a,targets));await starred(a,result,targets)
 expect(await service.db.admin`SELECT id FROM feishu_admin.audit_event WHERE action='contacts.star.added'`).toHaveLength(50)
},60000)
it('LARK-CT-STAR-003: same-key replay is exact, altered targets conflict and current withdrawal blocks old success',async()=>{
 const a=await actor(),b=await actor(),p=await pair(a,b),key=randomUUID(),targets=[identity(b)],first=success(await star(a,targets,key))
 expect(success(await star(a,targets,key))).toEqual({...first,replayed:true})
 expect(await star(a,[(await local(a)).identity],key)).toMatchObject({ok:false,error:{code:'IDEMPOTENCY_CONFLICT'}})
 await service.db.admin`UPDATE feishu_admin.ct_pair SET state='removed',removed_at=now() WHERE id=${p.id}`
 expect(await star(a,targets,key)).toMatchObject({ok:false,error:{code:'CONTACT_UNAVAILABLE'}})
 expect(await service.db.admin`SELECT id FROM feishu_admin.ct_idempotency`).toHaveLength(1)
})
it('LARK-CT-STAR-004: reversed multi-tenant target order in reciprocal batches has one ascending lock order and independent owners',async()=>{
 const a=await actor(),b=await actor(),c=await actor();await pair(a,b);await pair(a,c);await pair(b,c)
 const [left,right]=await Promise.all([star(a,[identity(c),identity(b)]),star(b,[identity(c),identity(a)])])
 await starred(a,success(left),[identity(b),identity(c)]);await starred(b,success(right),[identity(a),identity(c)])
 expect(await service.db.admin`SELECT id FROM feishu_admin.ct_personal`).toHaveLength(4)
})
it('LARK-CT-STAR-005: empty, oversized and self batches are rejected without any private-state or receipt mutation',async()=>{
 const a=await actor(),target=(await local(a)).identity
 for(const targets of [[],Array(51).fill(target)])expect(await star(a,targets)).toMatchObject({ok:false,error:{code:'VALIDATION'}})
 expect(await star(a,[target,identity(a)])).toMatchObject({ok:false,error:{code:'INVALID_TARGET'}})
 expect(await service.db.admin`SELECT id FROM feishu_admin.ct_personal`).toHaveLength(0);expect(await service.db.admin`SELECT id FROM feishu_admin.ct_idempotency`).toHaveLength(0)
})
it('LARK-CT-STAR-006: failure on a later Audit record rolls back earlier star writes, events and the entire idempotency claim',async()=>{
 const a=await actor(),first=(await local(a)).identity,second=(await local(a)).identity,key=randomUUID(),db=service.db.admin
 success(await personal(a,second,{nickname:'Retained',description:'Private',expected_version:0}))
 const[row]=await db`SELECT public_id FROM feishu_admin.ct_personal WHERE member_id=${a.account.member.id}`
 await db.unsafe(`CREATE FUNCTION feishu_admin.fail_contacts_star_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.action='contacts.star.added' AND NEW.object_key='${row!.public_id}' THEN RAISE EXCEPTION 'controlled star failure'; END IF; RETURN NEW; END $$`)
 await db.unsafe('CREATE TRIGGER fail_contacts_star_audit BEFORE INSERT ON feishu_admin.audit_event FOR EACH ROW EXECUTE FUNCTION feishu_admin.fail_contacts_star_audit()')
 try{expect((await star(a,[first,second],key)).ok).toBe(false);expect(await db`SELECT id FROM feishu_admin.ct_personal WHERE starred=true`).toHaveLength(0);expect(await db`SELECT id FROM feishu_admin.ct_idempotency WHERE operation_id='starPut'`).toHaveLength(0);expect(await db`SELECT id FROM feishu_admin.outbox_event WHERE event_type='contacts.star.changed'`).toHaveLength(0)}
 finally{await db.unsafe('DROP TRIGGER fail_contacts_star_audit ON feishu_admin.audit_event');await db.unsafe('DROP FUNCTION feishu_admin.fail_contacts_star_audit()')}
 await starred(a,success(await star(a,[first,second],key)),[first,second])
 expect((await db`SELECT nickname,description FROM feishu_admin.ct_personal WHERE public_id=${row!.public_id}`)[0]).toEqual({nickname:'Retained',description:'Private'})
})
it('LARK-CT-STAR-007: concurrent identical batches create one row and one event per target with deterministic receipt replay',async()=>{
 const a=await actor(),targets=[(await local(a)).identity,(await local(a)).identity],key=randomUUID(),results=await Promise.all([star(a,targets,key),star(a,targets,key)])
 const values=results.map(success);expect(values.map(v=>v.replayed).sort()).toEqual([false,true]);expect(values[0].id).toBe(values[1].id)
 await starred(a,values[0],targets);expect(await service.db.admin`SELECT id FROM feishu_admin.outbox_event WHERE event_type='contacts.star.changed'`).toHaveLength(2)
})
it('LARK-CT-STAR-008: version overflow on any target cannot partially commit the batch',async()=>{
 const a=await actor(),first=(await local(a)).identity,second=(await local(a)).identity,db=service.db.admin
 success(await personal(a,second,{nickname:'Private',description:'Kept',expected_version:0}));await db`UPDATE feishu_admin.ct_personal SET row_version=2147483647`
 expect(await star(a,[first,second])).toMatchObject({ok:false,error:{code:'VERSION_CONFLICT'}})
 expect(await db`SELECT id FROM feishu_admin.ct_personal WHERE starred=true`).toHaveLength(0);expect(await db`SELECT id FROM feishu_admin.ct_idempotency WHERE operation_id='starPut'`).toHaveLength(0)
})
async function unstar(a:Actor,target:ReturnType<typeof identity>,key=randomUUID()){
 const response=await fetch(service.base+routes.starDelete,{method:'POST',headers:{...a.headers,'content-type':'application/json',origin:service.base,'x-csrf-token':a.browser.csrf,'idempotency-key':key},body:JSON.stringify(target)});return await response.json()
}
async function unstarred(a:Actor,result:any){
 const[row]=await service.db.admin`SELECT public_id,starred,row_version FROM feishu_admin.ct_personal WHERE public_id=${result.id} AND member_id=${a.account.member.id}`
 assertLarkApiData('starDelete','owned private row is unstarred at the returned version',{id:result.id,version:result.version,starred:false},{id:row!.public_id,version:Number(row!.row_version),starred:row!.starred})
}
it('LARK-CT-STAR-009: removing an owned star remains possible after contact withdrawal and preserves private notes without redisclosing the target',async()=>{
 const a=await actor(),b=await actor(),p=await pair(a,b),target=identity(b);success(await personal(a,target,{nickname:'Keep nickname',description:'Keep note',expected_version:0}));success(await star(a,[target]))
 await service.db.admin`UPDATE feishu_admin.ct_pair SET state='removed',removed_at=now() WHERE id=${p.id}`
 await service.db.admin`UPDATE feishu_admin.member SET account_status='frozen' WHERE id=${b.account.member.id}`
 const result=success(await unstar(a,target));await unstarred(a,result)
 expect((await service.db.admin`SELECT nickname,description,row_version FROM feishu_admin.ct_personal WHERE public_id=${result.id}`)[0]).toEqual({nickname:'Keep nickname',description:'Keep note',row_version:'3'})
 expect(await personal(a,target)).toMatchObject({ok:false,error:{code:'CONTACT_UNAVAILABLE'}})
})
it('LARK-CT-STAR-010: missing and already removed stars succeed idempotently without creating a private row or duplicate event',async()=>{
 const a=await actor(),target={tenant_id:randomUUID(),member_id:randomUUID()},key=randomUUID(),first=success(await unstar(a,target,key));expect(first.version).toBe(1)
 const[receipt]=await service.db.admin`SELECT public_id FROM feishu_admin.ct_idempotency WHERE idempotency_key=${key}`
 assertLarkApiData('starDelete','missing target uses the owned idempotency resource ID',first,{id:receipt!.public_id,version:1,replayed:false});expect(success(await unstar(a,target,key))).toEqual({...first,replayed:true})
 expect(await service.db.admin`SELECT id FROM feishu_admin.ct_personal`).toHaveLength(0);expect(await service.db.admin`SELECT id FROM feishu_admin.outbox_event WHERE event_type='contacts.star.changed'`).toHaveLength(0)
 const localTarget=(await local(a)).identity;success(await star(a,[localTarget]));const removed=success(await unstar(a,localTarget));expect(success(await unstar(a,localTarget))).toEqual(removed)
 expect(await service.db.admin`SELECT id FROM feishu_admin.audit_event WHERE action='contacts.star.removed'`).toHaveLength(1)
})
it('LARK-CT-STAR-011: the private-target fact reader exposes only exact owner target IDs and denies Worker and other owners',async()=>{
 const a=await actor(),b=await actor(),c=await actor();await pair(a,b);success(await star(a,[identity(b)]));const web=await mysqlRole(),worker=await mysqlRole(service.db.workerUrl)
 try{
  await web.query('SET @mokelay_app_tenant_id=?,@mokelay_app_member_id=?',[a.account.tenant.id,a.account.member.id]);expect(await web.call('read_contact_personal_identity',[b.account.tenant.public_id,b.account.member.public_id])).toEqual([{tenant_id:b.account.tenant.id,member_id:b.account.member.id}])
  expect(await web.call('read_contact_personal_identity',[c.account.tenant.public_id,c.account.member.public_id])).toEqual([])
  await web.query('SET @mokelay_app_tenant_id=?,@mokelay_app_member_id=?',[c.account.tenant.id,c.account.member.id]);expect(await web.call('read_contact_personal_identity',[b.account.tenant.public_id,b.account.member.public_id])).toEqual([])
  await worker.query('SET @mokelay_app_tenant_id=?,@mokelay_app_member_id=?',[a.account.tenant.id,a.account.member.id]);await expect(worker.call('read_contact_personal_identity',[b.account.tenant.public_id,b.account.member.public_id])).rejects.toMatchObject({code:'ER_PROCACCESS_DENIED_ERROR'})
 }finally{await web.close();await worker.close()}
 success(await unstar(c,identity(b)));expect((await service.db.admin`SELECT starred FROM feishu_admin.ct_personal WHERE member_id=${a.account.member.id}`)[0]!.starred).toBe(true)
})
it('LARK-CT-STAR-012: removal Audit failure rolls back its row version, event and receipt while old exact replay survives a later re-add',async()=>{
 const a=await actor(),target=(await local(a)).identity,key=randomUUID(),db=service.db.admin;success(await star(a,[target]))
 await db.unsafe("CREATE FUNCTION feishu_admin.fail_contacts_unstar_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.action='contacts.star.removed' THEN RAISE EXCEPTION 'controlled unstar failure'; END IF; RETURN NEW; END $$")
 await db.unsafe('CREATE TRIGGER fail_contacts_unstar_audit BEFORE INSERT ON feishu_admin.audit_event FOR EACH ROW EXECUTE FUNCTION feishu_admin.fail_contacts_unstar_audit()')
 try{expect((await unstar(a,target,key)).ok).toBe(false);expect((await db`SELECT starred,row_version FROM feishu_admin.ct_personal`)[0]).toEqual({starred:true,row_version:'1'});expect(await db`SELECT id FROM feishu_admin.ct_idempotency WHERE operation_id='starDelete'`).toHaveLength(0)}
 finally{await db.unsafe('DROP TRIGGER fail_contacts_unstar_audit ON feishu_admin.audit_event');await db.unsafe('DROP FUNCTION feishu_admin.fail_contacts_unstar_audit()')}
 const removed=success(await unstar(a,target,key));await unstarred(a,removed);success(await star(a,[target]));expect(success(await unstar(a,target,key))).toEqual({...removed,replayed:true});expect((await db`SELECT starred,row_version FROM feishu_admin.ct_personal`)[0]).toEqual({starred:true,row_version:'3'})
})
it('LARK-CT-STAR-013: revoked sessions cannot remove private state or replay an old deletion receipt',async()=>{
 const a=await actor(),target=(await local(a)).identity,key=randomUUID();success(await star(a,[target]));success(await unstar(a,target,key));success(await star(a,[target]))
 await service.db.admin`UPDATE feishu_admin.login_session SET revoked_at=now(),revoked_reason='test' WHERE id=${a.account.session.id}`
 expect(await unstar(a,target,key)).toMatchObject({ok:false,error:{code:'SESSION_REVOKED'}});expect((await service.db.admin`SELECT starred FROM feishu_admin.ct_personal`)[0]!.starred).toBe(true)
})
it('LARK-CT-STAR-014: generated star commands invoke the packaged Web and persist the precise added and removed target sets',async()=>{
 const a=await actor(),target=(await local(a)).identity,directory=resolve(process.env.LARK_SPEC_ROOT??'../../../mokelay-lark-workspace','design/contacts/tech-doc/api'),env={...process.env};delete env.LARK_ASSET_DIR
 const web=await startLarkWeb(env),sha=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex')
 try{
  recordLarkEvidence('documentation',{runtime:'packaged Node Web',operationIds:['starPut','starDelete'],openapiSha256:sha(await readFile(resolve(directory,'openapi.json'))),callsSha256:sha(await readFile(resolve(directory,'dsl-calls.sh')))})
  for(const op of ['starPut','starDelete']){
   const body=op==='starPut'?{targets:[target]}:target
   const{stdout}=await promisify(execFile)('sh',[resolve(directory,'dsl-calls.sh'),op],{env:{...process.env,LARK_BASE_URL:web.base,LARK_AUTH_MODE:'cookie',LARK_BROWSER_COOKIE:a.browser.cookie,LARK_ACCOUNT_COOKIE:a.account.cookie.split('; ').slice(1).join('; '),LARK_X_ACCOUNT_CONTEXT:a.account.session.public_id,LARK_CSRF_TOKEN:a.browser.csrf,LARK_ORIGIN:web.base,LARK_IDEMPOTENCY_KEY:randomUUID(),LARK_REQUEST_JSON:JSON.stringify(body)},timeout:20000})
   const response=JSON.parse(stdout);expect(response.ok).toBe(true);recordLarkEvidence('http',{source:'generated-curl',request:{method:'POST',path:routes[op],body},response:{status:200,body:response}})
   if(op==='starPut')await starred(a,response.data,[target]);else await unstarred(a,response.data)
  }
 }finally{await stopLarkProcess(web.child)}
},60000)

import { createHash,randomBytes,randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { resolve } from 'node:path'
import { afterAll,afterEach,beforeAll,beforeEach,expect,it } from 'vitest'
import { authService } from '../helpers/lark-auth'
import { auditedFetch as fetch,assertLarkApiData,recordLarkEvidence } from '../helpers/lark-evidence'
import { mysqlRole } from '../helpers/lark-mysql-role'
import { startLarkWeb,stopLarkProcess } from '../helpers/lark-process'
let service:Awaited<ReturnType<typeof authService>>,route:string
const saved:Record<string,string|undefined>={}
beforeAll(async()=>{for(const key of ['LARK_AUTH_SESSION_KEY_B64','LARK_CONTACTS_RECEIPT_KEY_B64']){saved[key]=process.env[key];process.env[key]=randomBytes(32).toString('base64')};service=await authService();const m=JSON.parse(await readFile('server/assets/lark/manifest.json','utf8'));route=m.http.find((e:any)=>e.module==='contacts'&&e.origin.operationId==='requestWithdraw').path},120000)
beforeEach(async()=>{await service.db.admin`TRUNCATE feishu_admin.tenant,feishu_admin.browser_session,feishu_admin.login_identifier,feishu_admin.auth_event,feishu_admin.auth_idempotency,feishu_admin.platform_job,feishu_admin.platform_consumer_receipt,feishu_admin.auth_rate_limit_bucket CASCADE`})
afterEach(async()=>{if(service)recordLarkEvidence('database',{requests:await service.db.admin`SELECT public_id,pair_id,sender_tenant_id,sender_member_id,state,row_version,decided_at FROM feishu_admin.ct_request ORDER BY id`,pairs:await service.db.admin`SELECT public_id,state,row_version FROM feishu_admin.ct_pair ORDER BY id`,receipts:await service.db.admin`SELECT public_id,operation_id,response_kind,result_ref FROM feishu_admin.ct_idempotency ORDER BY id`,audit:await service.db.admin`SELECT action,object_key,changes FROM feishu_admin.audit_event WHERE action LIKE 'contacts.%' ORDER BY id`,events:await service.db.admin`SELECT event_type,payload FROM feishu_admin.outbox_event WHERE event_type LIKE 'contacts.%' ORDER BY id`})})
afterAll(async()=>{if(service)await service.close();for(const[k,v]of Object.entries(saved))if(v===undefined)delete process.env[k];else process.env[k]=v})
async function actor(){const browser=await service.browser(),a=await service.account(browser,{provenPassword:true});return{browser,a,headers:{cookie:a.cookie,'x-account-context':a.session.public_id}}}
type Actor=Awaited<ReturnType<typeof actor>>
const identity=(a:Actor)=>({tenant_id:a.a.tenant.public_id,member_id:a.a.member.public_id})
async function pending(sender:Actor,target:Actor,message:string|null='Private request note'){
 const[left,right]=BigInt(sender.a.member.id)<BigInt(target.a.member.id)?[sender,target]:[target,sender],db=service.db.admin
 const[pair]=await db`INSERT INTO feishu_admin.ct_pair(public_id,left_tenant_id,left_member_id,right_tenant_id,right_member_id,state) VALUES (${randomUUID()},${left.a.tenant.id},${left.a.member.id},${right.a.tenant.id},${right.a.member.id},'pending') RETURNING id,public_id`
 const[row]=await db`INSERT INTO feishu_admin.ct_request(public_id,pair_id,sender_tenant_id,sender_member_id,state,message) VALUES (${randomUUID()},${pair!.id},${sender.a.tenant.id},${sender.a.member.id},'pending',${message}) RETURNING id,public_id`
 return{row:row!,pair:pair!,sender,target}
}
type Request=Awaited<ReturnType<typeof pending>>
async function withdraw(a:Actor,r:Request,version=1,key:string=randomUUID(),extra:Record<string,unknown>={}){const response=await fetch(service.base+route,{method:'POST',headers:{...a.headers,'content-type':'application/json',origin:service.base,'x-csrf-token':a.browser.csrf,'idempotency-key':key},body:JSON.stringify({request_id:r.row.public_id,expected_version:version,...extra})});return await response.json()}
function ok(reply:any){expect(reply,JSON.stringify(reply)).toMatchObject({ok:true});return reply.data}
const iso=(value:unknown)=>new Date(value as string).toISOString()
async function assertCommitted(r:Request,result:any){const db=service.db.admin,[row]=await db`SELECT public_id,state,message,row_version,created_at,decided_at FROM feishu_admin.ct_request WHERE id=${r.row.id}`,[pair]=await db`SELECT state,row_version FROM feishu_admin.ct_pair WHERE id=${r.pair.id}`
 assertLarkApiData('requestWithdraw','response equals committed sender, target, state, exact message, version and decision time',result,{id:row!.public_id,sender:identity(r.sender),target:identity(r.target),state:row!.state,message:row!.message??'',version:Number(row!.row_version),created_at:iso(row!.created_at),decided_at:iso(row!.decided_at)});expect(row!.state).toBe('withdrawn');expect(pair).toEqual({state:'none',row_version:'2'})
 expect(await db`SELECT id FROM feishu_admin.audit_event WHERE action='contacts.request.withdraw' AND object_key=${r.row.public_id}`).toHaveLength(1);expect(await db`SELECT id FROM feishu_admin.outbox_event WHERE event_type='contacts.request.withdrawn' AND aggregate_key=${r.row.public_id}`).toHaveLength(1)
}
async function assertUnchanged(r:Request){expect((await service.db.admin`SELECT state,row_version,decided_at FROM feishu_admin.ct_request WHERE id=${r.row.id}`)[0]).toEqual({state:'pending',row_version:'1',decided_at:null});expect((await service.db.admin`SELECT state,row_version FROM feishu_admin.ct_pair WHERE id=${r.pair.id}`)[0]).toEqual({state:'pending',row_version:'1'});expect(await service.db.admin`SELECT id FROM feishu_admin.ct_idempotency`).toHaveLength(0)}
it('LARK-CT-WITHDRAW-001: either ordered endpoint can withdraw its own request with exact persisted data and private audit payloads',async()=>{
 const a=await actor(),b=await actor(),c=await actor();for(const[sender,target,message]of[[a,b,'Private 中文 note'],[c,a,null]]as const){const r=await pending(sender,target,message);await assertCommitted(r,ok(await withdraw(sender,r)))}
 const db=service.db.admin;expect(await db`SELECT id FROM feishu_admin.ct_external_identity`).toHaveLength(0);expect(await db`SELECT id FROM feishu_admin.ct_idempotency`).toHaveLength(2)
 for(const rows of [await db`SELECT changes FROM feishu_admin.audit_event WHERE action='contacts.request.withdraw'`,await db`SELECT payload FROM feishu_admin.outbox_event WHERE event_type='contacts.request.withdrawn'`])expect(JSON.stringify(rows)).not.toContain('Private 中文 note')
})
it('LARK-CT-WITHDRAW-002: recipient, unrelated member, unknown UUID and trusted-context spoofing cannot withdraw or expose a request',async()=>{
 const a=await actor(),b=await actor(),c=await actor(),r=await pending(a,b)
 for(const who of [b,c]){const reply=await withdraw(who,r);expect(reply).toMatchObject({ok:false,error:{code:'CONTACT_UNAVAILABLE'}});expect(JSON.stringify(reply)).not.toContain('Private request note')}
 expect(await withdraw(a,{...r,row:{...r.row,public_id:randomUUID()}})).toMatchObject({ok:false,error:{code:'CONTACT_UNAVAILABLE'}})
 expect((await withdraw(a,r,1,randomUUID(),{tenant_id:b.a.tenant.id,member_id:b.a.member.id})).ok).toBe(false);await assertUnchanged(r)
})
it('LARK-CT-WITHDRAW-003: encrypted idempotent replay preserves the original result without duplicate audit, events or versions',async()=>{
 const a=await actor(),b=await actor(),r=await pending(a,b),key=randomUUID();const first=ok(await withdraw(a,r,1,key));await assertCommitted(r,first);const replay=ok(await withdraw(a,r,1,key));expect(replay).toEqual(first);await assertCommitted(r,replay)
 expect(await withdraw(a,r,2,key)).toMatchObject({ok:false,error:{code:'IDEMPOTENCY_CONFLICT'}});const rows=await service.db.admin`SELECT response_kind,response_ciphertext FROM feishu_admin.ct_idempotency`;expect(rows).toHaveLength(1);expect(JSON.stringify(rows)).not.toContain('Private request note')
})
it('LARK-CT-WITHDRAW-004: stale and out-of-range versions cannot change either row or retain a failed receipt',async()=>{
 const a=await actor(),b=await actor(),r=await pending(a,b);expect(await withdraw(a,r,0)).toMatchObject({ok:false,error:{code:'VERSION_CONFLICT'}});await assertUnchanged(r)
 for(const version of [-1,1.5,2147483648]){expect((await withdraw(a,r,version)).ok).toBe(false);await assertUnchanged(r)}
 await service.db.admin`UPDATE feishu_admin.ct_request SET row_version=2147483647 WHERE id=${r.row.id}`;expect(await withdraw(a,r,2147483647)).toMatchObject({ok:false,error:{code:'VERSION_CONFLICT'}});expect((await service.db.admin`SELECT state,row_version FROM feishu_admin.ct_request WHERE id=${r.row.id}`)[0]).toEqual({state:'pending',row_version:'2147483647'});expect(await service.db.admin`SELECT id FROM feishu_admin.ct_idempotency`).toHaveLength(0)
})
it('LARK-CT-WITHDRAW-005: accepted, rejected, invalidated and withdrawn requests reject a fresh command without restoring pending state',async()=>{
 const a=await actor();for(const state of ['accepted','rejected','invalidated','withdrawn']){const b=await actor(),r=await pending(a,b);await service.db.admin`UPDATE feishu_admin.ct_request SET state=${state},decided_at=now(),row_version=2 WHERE id=${r.row.id}`;await service.db.admin`UPDATE feishu_admin.ct_pair SET state='none',row_version=2 WHERE id=${r.pair.id}`;expect(await withdraw(a,r,2)).toMatchObject({ok:false,error:{code:'REQUEST_CLOSED'}});expect((await service.db.admin`SELECT state,row_version FROM feishu_admin.ct_request WHERE id=${r.row.id}`)[0]).toEqual({state,row_version:'2'})};expect(await service.db.admin`SELECT id FROM feishu_admin.ct_idempotency`).toHaveLength(0)
})
it('LARK-CT-WITHDRAW-006: two concurrent fresh keys have one state transition and one closed-request result',async()=>{
 const a=await actor(),b=await actor(),r=await pending(a,b),results=await Promise.all([withdraw(a,r),withdraw(a,r)]);expect(results.filter(r=>r.ok)).toHaveLength(1);expect(results.find(r=>!r.ok)).toMatchObject({error:{code:'REQUEST_CLOSED'}});await assertCommitted(r,ok(results.find(r=>r.ok)));expect(await service.db.admin`SELECT id FROM feishu_admin.ct_idempotency`).toHaveLength(1)
})
it('LARK-CT-WITHDRAW-007: concurrent retries of the same key commit once and return a committed replay',async()=>{
 const a=await actor(),b=await actor(),r=await pending(a,b),key=randomUUID(),results=await Promise.all([withdraw(a,r,1,key),withdraw(a,r,1,key)]);const values=results.map(ok);expect(values[0]).toEqual(values[1]);await assertCommitted(r,values[0]);expect(await service.db.admin`SELECT id FROM feishu_admin.ct_idempotency`).toHaveLength(1)
})
it('LARK-CT-WITHDRAW-008: revoked sessions cannot execute or replay a previously committed private result',async()=>{
 const a=await actor(),b=await actor(),r=await pending(a,b),key=randomUUID();await assertCommitted(r,ok(await withdraw(a,r,1,key)));await service.db.admin`UPDATE feishu_admin.login_session SET revoked_at=now() WHERE id=${a.a.session.id}`;expect(await withdraw(a,r,1,key)).toMatchObject({ok:false,error:{code:'SESSION_REVOKED'}});expect(await service.db.admin`SELECT id FROM feishu_admin.ct_idempotency`).toHaveLength(1)
})
it('LARK-CT-WITHDRAW-009: audit and Outbox failures roll back both states and encrypted receipt before same-key retry',async()=>{
 const a=await actor(),db=service.db.admin
 for(const[table,condition]of[['audit_event',"NEW.action='contacts.request.withdraw'"],['outbox_event',"NEW.event_type='contacts.request.withdrawn'"]]as const){const b=await actor(),r=await pending(a,b),key=randomUUID();await db.unsafe(`CREATE FUNCTION feishu_admin.fail_contacts_withdraw() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF ${condition} THEN RAISE EXCEPTION 'controlled withdrawal failure'; END IF; RETURN NEW; END $$`);await db.unsafe(`CREATE TRIGGER fail_contacts_withdraw BEFORE INSERT ON feishu_admin.${table} FOR EACH ROW EXECUTE FUNCTION feishu_admin.fail_contacts_withdraw()`)
 try{expect((await withdraw(a,r,1,key)).ok).toBe(false);expect((await db`SELECT state,row_version,decided_at FROM feishu_admin.ct_request WHERE id=${r.row.id}`)[0]).toEqual({state:'pending',row_version:'1',decided_at:null});expect((await db`SELECT state,row_version FROM feishu_admin.ct_pair WHERE id=${r.pair.id}`)[0]).toEqual({state:'pending',row_version:'1'});expect(await db`SELECT id FROM feishu_admin.ct_idempotency WHERE result_ref=${r.row.public_id}`).toHaveLength(0);expect(await db`SELECT id FROM feishu_admin.audit_event WHERE action='contacts.request.withdraw' AND object_key=${r.row.public_id}`).toHaveLength(0);expect(await db`SELECT id FROM feishu_admin.outbox_event WHERE event_type='contacts.request.withdrawn' AND aggregate_key=${r.row.public_id}`).toHaveLength(0)}finally{await db.unsafe(`DROP TRIGGER fail_contacts_withdraw ON feishu_admin.${table}`);await db.unsafe('DROP FUNCTION feishu_admin.fail_contacts_withdraw()')};await assertCommitted(r,ok(await withdraw(a,r,1,key)))
 }
})
it('LARK-CT-WITHDRAW-010: sender revocation while waiting on the ordered tenant lock is rechecked before any writes',async()=>{
 const a=await actor(),b=await actor(),r=await pending(a,b),db=service.db.admin;let held!:()=>void,release!:()=>void;const ready=new Promise<void>(done=>held=done),finish=new Promise<void>(done=>release=done)
 const blocker=db.begin(async tx=>{await tx`SELECT id FROM feishu_admin.tenant WHERE id=${a.a.tenant.id} FOR UPDATE`;held();await finish;await tx`UPDATE feishu_admin.tenant_account SET status='locked' WHERE id=${a.a.account.id}`});await ready;const response=withdraw(a,r)
 try{await expect.poll(async()=>Number((await db.unsafe('SELECT COUNT(*) AS total FROM performance_schema.data_lock_waits'))[0]!.total),{timeout:3000}).toBeGreaterThan(0)}finally{release();await blocker};expect(await response).toMatchObject({ok:false,error:{code:'SESSION_REVOKED'}});await assertUnchanged(r)
})
it('LARK-CT-WITHDRAW-011: request-specific facts and locks expose only exact endpoint identities and cannot be invoked by Worker',async()=>{
 const a=await actor(),b=await actor(),c=await actor(),r=await pending(a,b),web=await mysqlRole(),worker=await mysqlRole(service.db.workerUrl)
 try{await web.query('SET @mokelay_app_tenant_id=?,@mokelay_app_member_id=?',[a.a.tenant.id,a.a.member.id]);const[facts]=await web.call('read_contact_request_identity',[r.row.public_id]);expect(facts).toMatchObject({request_id:r.row.id,pair_id:r.pair.id});expect(Object.keys(facts!)).toHaveLength(10);expect(await web.call('read_contact_request_identity',[randomUUID()])).toEqual([]);await web.query('BEGIN');expect(await web.call('lock_contact_request_tenant',[r.row.public_id,b.a.tenant.id])).toEqual([{tenant_id:b.a.tenant.id}]);expect(await web.call('lock_contact_request_tenant',[r.row.public_id,c.a.tenant.id])).toEqual([]);await web.query('ROLLBACK');expect(await web.query('SELECT id FROM tenant WHERE id=?',[b.a.tenant.id])).toEqual([])
 await web.query('SET @mokelay_app_tenant_id=?,@mokelay_app_member_id=?',[c.a.tenant.id,c.a.member.id]);expect(await web.call('read_contact_request_identity',[r.row.public_id])).toEqual([]);expect(await web.call('lock_contact_request_tenant',[r.row.public_id,a.a.tenant.id])).toEqual([])
 for(const[name,args]of[['read_contact_request_identity',[r.row.public_id]],['lock_contact_request_tenant',[r.row.public_id,a.a.tenant.id]]]as [string,unknown[]][])await expect(worker.call(name,args)).rejects.toMatchObject({code:'ER_PROCACCESS_DENIED_ERROR'})
 }finally{await web.close();await worker.close()};await assertUnchanged(r)
})
it('LARK-CT-WITHDRAW-012: documented POST calls packaged Web and commits the exact MySQL request, pair, receipt, audit and event',async()=>{
 const a=await actor(),b=await actor(),r=await pending(a,b),env={...process.env};delete env.LARK_ASSET_DIR;const web=await startLarkWeb(env),docs=resolve('../../../mokelay-lark-workspace/design/contacts/tech-doc/api')
 try{const{stdout}=await promisify(execFile)('sh',[resolve(docs,'dsl-calls.sh'),'requestWithdraw'],{env:{...env,LARK_BASE_URL:web.base,LARK_AUTH_MODE:'cookie',LARK_BROWSER_COOKIE:a.browser.cookie,LARK_ACCOUNT_COOKIE:a.a.cookie.split('; ').slice(1).join('; '),LARK_X_ACCOUNT_CONTEXT:a.a.session.public_id,LARK_CSRF_TOKEN:a.browser.csrf,LARK_ORIGIN:web.base,LARK_IDEMPOTENCY_KEY:randomUUID(),LARK_REQUEST_JSON:JSON.stringify({request_id:r.row.public_id,expected_version:1})},timeout:20000});const reply=JSON.parse(stdout);await assertCommitted(r,ok(reply));const sha=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');recordLarkEvidence('documentation',{runtime:'packaged Node Web',operationId:'requestWithdraw',openapiSha256:sha(await readFile(resolve(docs,'openapi.json'))),callsSha256:sha(await readFile(resolve(docs,'dsl-calls.sh')))});recordLarkEvidence('http',{source:'generated-curl',request:{method:'POST',path:route,body:{request_id:r.row.public_id,expected_version:1}},response:{status:200,body:reply}})
 }finally{await stopLarkProcess(web.child)}
},60000)
it('LARK-CT-WITHDRAW-013: old receipt replay cannot withdraw or reset a later reverse-direction request on the same pair',async()=>{
 const a=await actor(),b=await actor(),r=await pending(a,b),key=randomUUID(),first=ok(await withdraw(a,r,1,key)),db=service.db.admin;await db`UPDATE feishu_admin.ct_pair SET state='pending',row_version=3 WHERE id=${r.pair.id}`
 const[later]=await db`INSERT INTO feishu_admin.ct_request(public_id,pair_id,sender_tenant_id,sender_member_id,state,message) VALUES (${randomUUID()},${r.pair.id},${b.a.tenant.id},${b.a.member.id},'pending','Later reverse request') RETURNING id,public_id`
 expect(ok(await withdraw(a,r,1,key))).toEqual(first);expect(await withdraw(a,r,2)).toMatchObject({ok:false,error:{code:'REQUEST_CLOSED'}})
 expect((await db`SELECT state,row_version,decided_at FROM feishu_admin.ct_request WHERE id=${later!.id}`)[0]).toEqual({state:'pending',row_version:'1',decided_at:null});expect((await db`SELECT state,row_version FROM feishu_admin.ct_pair WHERE id=${r.pair.id}`)[0]).toEqual({state:'pending',row_version:'3'});expect(await db`SELECT id FROM feishu_admin.ct_idempotency`).toHaveLength(1);expect(await db`SELECT id FROM feishu_admin.outbox_event WHERE event_type='contacts.request.withdrawn'`).toHaveLength(1)
})
it('LARK-CT-WITHDRAW-014: pair version exhaustion rejects before changing the pending request or retaining a receipt',async()=>{
 const a=await actor(),b=await actor(),r=await pending(a,b),db=service.db.admin;await db`UPDATE feishu_admin.ct_pair SET row_version=2147483647 WHERE id=${r.pair.id}`
 expect(await withdraw(a,r)).toMatchObject({ok:false,error:{code:'VERSION_CONFLICT'}});expect((await db`SELECT state,row_version,decided_at FROM feishu_admin.ct_request WHERE id=${r.row.id}`)[0]).toEqual({state:'pending',row_version:'1',decided_at:null});expect((await db`SELECT state,row_version FROM feishu_admin.ct_pair WHERE id=${r.pair.id}`)[0]).toEqual({state:'pending',row_version:'2147483647'});expect(await db`SELECT id FROM feishu_admin.ct_idempotency`).toHaveLength(0)
})
it('LARK-CT-WITHDRAW-015: Cookie writes require valid Origin and CSRF and enforce the documented body and key constraints',async()=>{
 const a=await actor(),b=await actor(),r=await pending(a,b)
 for(const patch of[{'x-csrf-token':'invalid'}, {origin:'https://untrusted.example.test'}]){const response=await fetch(service.base+route,{method:'POST',headers:{...a.headers,'content-type':'application/json',origin:service.base,'x-csrf-token':a.browser.csrf,'idempotency-key':randomUUID(),...patch},body:JSON.stringify({request_id:r.row.public_id,expected_version:1})});expect((await response.json()).ok).toBe(false)}
 for(const key of ['short','x'.repeat(129)])expect((await withdraw(a,r,1,key)).ok).toBe(false)
 for(const body of[{request_id:'not-a-uuid'},{expected_version:null},{extra:true}])expect((await withdraw(a,r,1,randomUUID(),body)).ok).toBe(false)
 await assertUnchanged(r)
})

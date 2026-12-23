import { createHash,randomBytes,randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { resolve } from 'node:path'
import { afterAll,afterEach,beforeAll,beforeEach,expect,it } from 'vitest'
import { authService } from '../helpers/lark-auth'
import { auditedFetch as fetch,assertLarkApiData,recordLarkEvidence } from '../helpers/lark-evidence'
import { startLarkWeb,stopLarkProcess } from '../helpers/lark-process'
let service:Awaited<ReturnType<typeof authService>>,routes:Record<string,string>={}
const assets=process.env.LARK_TEST_ASSET_DIR??resolve('server/assets/lark')
const saved:Record<string,string|undefined>={}
beforeAll(async()=>{for(const key of ['LARK_AUTH_SESSION_KEY_B64','LARK_CONTACTS_RECEIPT_KEY_B64','LARK_ORGANIZATION_CURSOR_KEY_B64']){saved[key]=process.env[key];process.env[key]=randomBytes(32).toString('base64')};service=await authService(undefined,assets);const m=JSON.parse(await readFile(resolve(assets,'manifest.json'),'utf8'));routes=Object.fromEntries(m.http.filter((e:any)=>e.module==='contacts').map((e:any)=>[e.origin.operationId,e.path]))},120000)
beforeEach(async()=>{await service.db.admin`TRUNCATE feishu_admin.tenant,feishu_admin.browser_session,feishu_admin.login_identifier,feishu_admin.auth_event,feishu_admin.auth_idempotency,feishu_admin.platform_job,feishu_admin.platform_consumer_receipt,feishu_admin.auth_rate_limit_bucket CASCADE`})
afterEach(async()=>{if(service)recordLarkEvidence('database',{requests:await service.db.admin`SELECT public_id,pair_id,sender_tenant_id,sender_member_id,state,row_version,decided_at FROM feishu_admin.ct_request ORDER BY id`,pairs:await service.db.admin`SELECT public_id,state,row_version FROM feishu_admin.ct_pair ORDER BY id`,receipts:await service.db.admin`SELECT public_id,operation_id,response_kind,result_ref FROM feishu_admin.ct_idempotency ORDER BY id`,audit:await service.db.admin`SELECT action,object_key,changes FROM feishu_admin.audit_event WHERE action LIKE 'contacts.%' ORDER BY id`,events:await service.db.admin`SELECT event_type,payload FROM feishu_admin.outbox_event WHERE event_type LIKE 'contacts.%' ORDER BY id`})})
afterAll(async()=>{if(service)await service.close();for(const[k,v]of Object.entries(saved))if(v===undefined)delete process.env[k];else process.env[k]=v})
async function actor(){const browser=await service.browser(),a=await service.account(browser,{provenPassword:true});await service.db.admin`UPDATE feishu_admin.member SET display_name=${'Member '+a.member.id} WHERE id=${a.member.id}`;await service.db.admin`UPDATE feishu_admin.tenant SET name=${'Tenant '+a.tenant.id} WHERE id=${a.tenant.id}`;return{browser,a,headers:{cookie:a.cookie,'x-account-context':a.session.public_id}}}
type Actor=Awaited<ReturnType<typeof actor>>
const identity=(a:Actor)=>({tenant_id:a.a.tenant.public_id,member_id:a.a.member.public_id})
async function pending(sender:Actor,target:Actor,message:string|null='Private request note'){
 const[left,right]=BigInt(sender.a.member.id)<BigInt(target.a.member.id)?[sender,target]:[target,sender],db=service.db.admin
 const[pair]=await db`INSERT INTO feishu_admin.ct_pair(public_id,left_tenant_id,left_member_id,right_tenant_id,right_member_id,state) VALUES (${randomUUID()},${left.a.tenant.id},${left.a.member.id},${right.a.tenant.id},${right.a.member.id},'pending') RETURNING id,public_id`
 const[row]=await db`INSERT INTO feishu_admin.ct_request(public_id,pair_id,sender_tenant_id,sender_member_id,state,message) VALUES (${randomUUID()},${pair!.id},${sender.a.tenant.id},${sender.a.member.id},'pending',${message}) RETURNING id,public_id`
 return{row:row!,pair:pair!,sender,target}
}
type Request=Awaited<ReturnType<typeof pending>>
function ok(reply:any){expect(reply,JSON.stringify(reply)).toMatchObject({ok:true});return reply.data}
async function list(who:Actor,direction='received',query:Record<string,string>={}){return await(await fetch(service.base+routes.requestList+'?'+new URLSearchParams({direction,...query}),{headers:who.headers})).json()}
async function expected(r:Request,derived?:string){const[row]=await service.db.admin`SELECT public_id,state,message,row_version,created_at,decided_at FROM feishu_admin.ct_request WHERE id=${r.row.id}`;return{id:row!.public_id,sender:identity(r.sender),target:identity(r.target),state:derived??row!.state,message:row!.message??'',version:Number(row!.row_version),created_at:new Date(row!.created_at as string).toISOString(),...(row!.decided_at?{decided_at:new Date(row!.decided_at as string).toISOString()}:{})}}
async function exact(value:any,rows:Request[],derived?:string){assertLarkApiData('requestList','authorized request items equal persisted public identities, message, exact version and timestamps with only explicitly derived state',value.items,await Promise.all(rows.map(r=>expected(r,derived))))}
async function snapshot(){const db=service.db.admin;return{requests:await db`SELECT * FROM feishu_admin.ct_request ORDER BY id`,pairs:await db`SELECT * FROM feishu_admin.ct_pair ORDER BY id`,personal:await db`SELECT * FROM feishu_admin.ct_personal ORDER BY id`,receipts:await db`SELECT * FROM feishu_admin.ct_idempotency ORDER BY id`,audit:await db`SELECT * FROM feishu_admin.audit_event ORDER BY id`,events:await db`SELECT * FROM feishu_admin.outbox_event ORDER BY id`,jobs:await db`SELECT * FROM feishu_admin.platform_job ORDER BY id`}}
async function terminal(r:Request,state='rejected'){await service.db.admin`UPDATE feishu_admin.ct_request SET state=${state},decided_at=now(),row_version=2 WHERE id=${r.row.id}`;await service.db.admin`UPDATE feishu_admin.ct_pair SET state='none' WHERE id=${r.pair.id}`}
async function history(a:Actor,b:Actor,count:number){const seed=await pending(a,b);await terminal(seed);const rows=[seed];for(let i=1;i<count;i++){const[row]=await service.db.admin`INSERT INTO feishu_admin.ct_request(public_id,pair_id,sender_tenant_id,sender_member_id,state,message,decided_at,row_version) VALUES (${randomUUID()},${seed.pair.id},${a.a.tenant.id},${a.a.member.id},'rejected',${'History '+i},now(),2) RETURNING id,public_id`;rows.push({...seed,row:row!})}return rows}
it('LARK-CT-REQUEST-LIST-001: both endpoint orders see exact sent and received rows while unrelated tenants see none',async()=>{
 const a=await actor(),b=await actor(),c=await actor(),ab=await pending(a,b,'你好 requester'),ca=await pending(c,a,null),before=await snapshot()
 for(const[who,direction,rows]of[[a,'sent',[ab]],[a,'received',[ca]],[b,'received',[ab]],[c,'sent',[ca]],[b,'sent',[]],[c,'received',[]]]as const){const value=ok(await list(who,direction));await exact(value,[...rows]);expect(value.next_cursor).toBeNull()}
 assertLarkApiData('requestList','GET leaves all business state, private rows, receipts, events, audit and tasks unchanged',await snapshot(),before)
})
it('LARK-CT-REQUEST-LIST-002: all retained terminal states preserve real decision timestamps and versions',async()=>{
 const a=await actor(),b=await actor(),rows=await history(a,b,4)
 for(let i=0;i<4;i++)await terminal(rows[i]!,['accepted','rejected','withdrawn','invalidated'][i]);const value=ok(await list(b));await exact(value,[...rows].reverse());expect(value.items.map((r:any)=>r.state)).toEqual(['invalidated','withdrawn','rejected','accepted'])
})
it('LARK-CT-REQUEST-LIST-003: own disabled external policy derives invalidation without modifying pending state',async()=>{
 const a=await actor(),b=await actor(),r=await pending(a,b);await service.db.admin`INSERT INTO feishu_admin.ct_directory_policy(public_id,tenant_id,external_allowed) VALUES (${randomUUID()},${b.a.tenant.id},false)`;const before=await snapshot();await exact(ok(await list(b)),[r],'invalidated');expect(await snapshot()).toEqual(before)
})
it('LARK-CT-REQUEST-LIST-004: peer Contacts, preference and Messenger restrictions derive invalidation in both directions',async()=>{
 const a=await actor(),b=await actor(),r=await pending(a,b),db=service.db.admin
 for(const who of[a,b])for(const table of['ct_directory_policy','ct_preferences','msg_policy']){
  if(table==='ct_directory_policy')await db`INSERT INTO feishu_admin.ct_directory_policy(public_id,tenant_id,external_allowed) VALUES (${randomUUID()},${who.a.tenant.id},false)`
  if(table==='ct_preferences')await db`INSERT INTO feishu_admin.ct_preferences(public_id,tenant_id,member_id,allow_requests) VALUES (${randomUUID()},${who.a.tenant.id},${who.a.member.id},false)`
  if(table==='msg_policy')await db`INSERT INTO feishu_admin.msg_policy(public_id,tenant_id,external_allowed,edit_window_seconds,recall_window_seconds,group_limit) VALUES (${randomUUID()},${who.a.tenant.id},false,600,600,500)`
  const before=await snapshot();await exact(ok(await list(a,'sent')),[r],'invalidated');await exact(ok(await list(b)),[r],'invalidated');expect(await snapshot()).toEqual(before);await db.unsafe('DELETE FROM feishu_admin.'+table+' WHERE tenant_id=$1',[who.a.tenant.id])
 }
 await exact(ok(await list(b)),[r])
})
it('LARK-CT-REQUEST-LIST-005: inactive peer account and departed member expose only retained endpoint identity',async()=>{
 const a=await actor(),b=await actor(),r=await pending(a,b),db=service.db.admin
 await db`UPDATE feishu_admin.tenant_account SET status='locked' WHERE id=${a.a.account.id}`;await exact(ok(await list(b)),[r],'invalidated');await db`UPDATE feishu_admin.tenant_account SET status='active' WHERE id=${a.a.account.id}`;await db`UPDATE feishu_admin.member SET employment_status='departed' WHERE id=${a.a.member.id}`;await exact(ok(await list(b)),[r],'invalidated')
})
it('LARK-CT-REQUEST-LIST-006: inconsistent pending pair state is derived invalidated and never repaired by GET',async()=>{
 const a=await actor(),b=await actor(),r=await pending(a,b);await service.db.admin`UPDATE feishu_admin.ct_pair SET state='none' WHERE id=${r.pair.id}`;const before=await snapshot();await exact(ok(await list(b)),[r],'invalidated');expect(await snapshot()).toEqual(before)
})
it('LARK-CT-REQUEST-LIST-007: q is a literal authorized request-message or request-ID substring before pagination',async()=>{
 const a=await actor(),b=await actor(),c=await actor(),r=await pending(a,b,'Literal 50% _ value'),hidden=await pending(c,a,'Hidden unique text')
 for(const q of['50%','_','Literal',String(r.row.public_id).slice(5,16)])await exact(ok(await list(b,'received',{q})),[r])
 for(const q of['Hidden unique text',String(hidden.row.public_id),'absent'])await exact(ok(await list(b,'received',{q})),[])
})
it('LARK-CT-REQUEST-LIST-008: composite created-time and ID cursor returns 205 historical rows exactly once including microsecond ties',async()=>{
 const a=await actor(),b=await actor(),rows=await history(a,b,205),db=service.db.admin
 // Deliberately make insertion ID and creation order disagree. Six fractional
 // digits exercise database comparisons without a JavaScript Date round-trip.
 for(let i=0;i<rows.length;i++)await db`UPDATE feishu_admin.ct_request SET created_at=${'2026-11-20 08:00:00.'+(i%3===0?'123457':i%3===1?'123456':'123455')} WHERE id=${rows[i]!.row.id}`
 const ordered=await db`SELECT public_id FROM feishu_admin.ct_request ORDER BY created_at DESC,id DESC`,ids:string[]=[];let cursor:string|undefined
 do{const value=ok(await list(b,'received',{limit:'100',...(cursor?{cursor}:{})}));ids.push(...value.items.map((row:any)=>row.id));for(const item of value.items)await exact({items:[item]},[rows.find(r=>r.row.public_id===item.id)!]);cursor=value.next_cursor??undefined}while(cursor)
 assertLarkApiData('requestList','205-row cursor result exactly matches authoritative MySQL microsecond and ID ordering with no omission or duplication',ids,ordered.map(r=>r.public_id));expect(new Set(ids).size).toBe(205)
})
it('LARK-CT-REQUEST-LIST-009: cursors reject changed query, direction, limit, session and ciphertext',async()=>{
 const a=await actor(),b=await actor(),c=await actor();await history(a,b,3);const value=ok(await list(b,'received',{limit:'1'})),cursor=value.next_cursor;expect(cursor).toBeTruthy()
 for(const[who,direction,query]of[[b,'sent',{limit:'1',cursor}],[b,'received',{limit:'2',cursor}],[b,'received',{limit:'1',q:'History',cursor}],[c,'received',{limit:'1',cursor}],[b,'received',{limit:'1',cursor:cursor.slice(0,-3)+'xyz'}]]as const)expect((await list(who,direction,query)).ok).toBe(false)
 await exact(ok(await list(b,'received',{limit:'1',cursor})),[(await historyPlaceholder())])
 async function historyPlaceholder(){const[row]=await service.db.admin`SELECT id,public_id,pair_id FROM feishu_admin.ct_request ORDER BY id DESC LIMIT 1 OFFSET 1`;return{row:row!,pair:{id:row!.pair_id,public_id:''},sender:a,target:b}as Request}
})
it('LARK-CT-REQUEST-LIST-010: newer insert between pages does not duplicate older history',async()=>{
 const a=await actor(),b=await actor(),rows=await history(a,b,3),first=ok(await list(b,'received',{limit:'1'}));const[row]=await service.db.admin`INSERT INTO feishu_admin.ct_request(public_id,pair_id,sender_tenant_id,sender_member_id,state,message,decided_at) VALUES (${randomUUID()},${rows[0]!.pair.id},${a.a.tenant.id},${a.a.member.id},'rejected','newer',now()) RETURNING id,public_id`
 const second=ok(await list(b,'received',{limit:'1',cursor:first.next_cursor}));await exact(second,[rows[1]!]);expect(ok(await list(b)).items[0].id).toBe(row!.public_id)
})
it('LARK-CT-REQUEST-LIST-011: malformed directions, limits, cursors and forged trusted context fail before any business changes',async()=>{
 const a=await actor(),b=await actor();await pending(a,b);const before=await snapshot()
 for(const query of[{direction:'other'},{limit:'0'},{limit:'101'},{limit:'1.5'},{q:'x'.repeat(101)},{cursor:'tampered'},{subject:'forged'},{tenant_id:a.a.tenant.public_id}] as Record<string,string>[])expect((await list(b,'received',query)).ok).toBe(false)
 const missing=await(await fetch(service.base+routes.requestList,{headers:b.headers})).json();expect(missing.ok).toBe(false);expect(await snapshot()).toEqual(before)
})
it('LARK-CT-REQUEST-LIST-012: session revocation denies both mailbox directions and cursor continuation',async()=>{
 const a=await actor(),b=await actor();await history(a,b,2);const cursor=ok(await list(b,'received',{limit:'1'})).next_cursor;await service.db.admin`UPDATE feishu_admin.login_session SET revoked_at=now() WHERE id=${b.a.session.id}`
 for(const direction of['received','sent'])expect(await list(b,direction,{limit:'1',cursor})).toMatchObject({ok:false,error:{code:'SESSION_REVOKED'}})
})
it('LARK-CT-REQUEST-LIST-013: peer policy committed during tenant lock wait is reflected before returning pending actions',async()=>{
 const a=await actor(),b=await actor(),r=await pending(a,b),db=service.db.admin;let release!:()=>void,locked!:()=>void;const gate=new Promise<void>(done=>release=done),ready=new Promise<void>(done=>locked=done)
 const holder=db.begin(async sql=>{await sql`SELECT id FROM feishu_admin.tenant WHERE id=${a.a.tenant.id} FOR UPDATE`;locked();await gate;await sql`INSERT INTO feishu_admin.ct_directory_policy(public_id,tenant_id,external_allowed) VALUES (${randomUUID()},${a.a.tenant.id},false)`});await ready;const response=list(b);await new Promise(done=>setTimeout(done,100));release();await holder;await exact(ok(await response),[r],'invalidated')
})
it('LARK-CT-REQUEST-LIST-014: terminal state changed during lock wait returns the actual decision and version',async()=>{
 const a=await actor(),b=await actor(),r=await pending(a,b),db=service.db.admin;let release!:()=>void,locked!:()=>void;const gate=new Promise<void>(done=>release=done),ready=new Promise<void>(done=>locked=done)
 const holder=db.begin(async sql=>{await sql`SELECT id FROM feishu_admin.tenant WHERE id=${a.a.tenant.id} FOR UPDATE`;locked();await gate;await sql`UPDATE feishu_admin.ct_request SET state='withdrawn',decided_at=now(),row_version=2 WHERE id=${r.row.id}`;await sql`UPDATE feishu_admin.ct_pair SET state='none' WHERE id=${r.pair.id}`});await ready;const response=list(b);await new Promise(done=>setTimeout(done,100));release();await holder;await exact(ok(await response),[r])
})
it('LARK-CT-REQUEST-LIST-015: one hundred pending peers fit the published limit and return exact authorized rows',async()=>{
 const a=await actor(),rows:Request[]=[];for(let i=0;i<100;i++){const b=await actor();rows.push(await pending(b,a))}
 const value=ok(await list(a,'received',{limit:'100'}));await exact(value,[...rows].reverse());expect(value.next_cursor).toBeNull()
})
it('LARK-CT-REQUEST-LIST-016: packaged documented GET returns the exact MySQL mailbox and changes no business records',async()=>{
 const a=await actor(),b=await actor(),r=await pending(a,b),before=await snapshot(),env={...process.env};delete env.LARK_ASSET_DIR;delete env.LARK_TEST_ASSET_DIR
 const web=await startLarkWeb(env),docs=resolve('../../../mokelay-lark-workspace/design/contacts/tech-doc/api')
 try{const{stdout}=await promisify(execFile)('sh',[resolve(docs,'dsl-calls.sh'),'requestList'],{env:{...env,LARK_BASE_URL:web.base,LARK_AUTH_MODE:'cookie',LARK_BROWSER_COOKIE:b.browser.cookie,LARK_ACCOUNT_COOKIE:b.a.cookie.split('; ').slice(1).join('; '),LARK_X_ACCOUNT_CONTEXT:b.a.session.public_id,LARK_QUERY_DIRECTION:'received',LARK_QUERY_LIMIT:'20'},timeout:20000});const reply=JSON.parse(stdout);await exact(ok(reply),[r]);assertLarkApiData('requestList','documented packaged read preserves all business records',await snapshot(),before);const sha=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');recordLarkEvidence('documentation',{runtime:'packaged Node Web',operationId:'requestList',openapiSha256:sha(await readFile(resolve(docs,'openapi.json'))),callsSha256:sha(await readFile(resolve(docs,'dsl-calls.sh')))});recordLarkEvidence('http',{source:'generated-curl',request:{method:'GET',path:routes.requestList,query:{direction:'received',limit:'20'}},response:{status:200,body:reply}})}finally{await stopLarkProcess(web.child)}
},60000)
it('LARK-CT-REQUEST-LIST-017: another member of the same tenant cannot enumerate the mailbox or its private request text',async()=>{
 const a=await actor(),b=await actor(),otherBrowser=await service.browser(),db=service.db.admin,r=await pending(a,b,'Private endpoint verification'),[member]=await db`INSERT INTO feishu_admin.member(tenant_id,public_id,display_name,account_status) VALUES (${b.a.tenant.id},${randomUUID()},'Other colleague','active') RETURNING id,public_id`,[account]=await db`INSERT INTO feishu_admin.tenant_account(tenant_id,member_id,status) VALUES (${b.a.tenant.id},${member!.id},'active') RETURNING id,public_id`
 await db`INSERT INTO feishu_admin.tenant_account_credential(tenant_id,tenant_account_id,kind,credential_key,status,verifier,enabled_at) VALUES (${b.a.tenant.id},${account!.id},'password',${randomUUID()},'enabled','fixture-existing-proven-password',now())`
 const secret=randomBytes(32).toString('base64url'),[session]=await db`INSERT INTO feishu_admin.login_session(tenant_id,member_id,tenant_account_id,browser_session_id,token_hash,auth_method,expires_at,token_family_id,auth_version,auth_level,auth_time,absolute_expires_at,idle_expires_at) VALUES (${b.a.tenant.id},${member!.id},${account!.id},${otherBrowser.id},${createHash('sha256').update(secret).digest('hex')},'password',now()+interval '1 hour',${randomUUID()},1,'single',now(),now()+interval '1 day',now()+interval '1 hour') RETURNING id,public_id`
 const colleague={...b,headers:{cookie:otherBrowser.cookie+'; __Host-auth_'+session!.public_id+'='+secret,'x-account-context':session!.public_id}}
 for(const direction of['received','sent'])await exact(ok(await list(colleague,direction,{q:String(r.row.public_id)})),[])
 await exact(ok(await list(b)),[r])
})

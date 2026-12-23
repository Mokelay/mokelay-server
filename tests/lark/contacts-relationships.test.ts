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
let service:Awaited<ReturnType<typeof authService>>,routes:Record<string,string>={}
const assets=process.env.LARK_TEST_ASSET_DIR??resolve('server/assets/lark')
const saved:Record<string,string|undefined>={}
beforeAll(async()=>{for(const key of ['LARK_AUTH_SESSION_KEY_B64','LARK_CONTACTS_RECEIPT_KEY_B64']){saved[key]=process.env[key];process.env[key]=randomBytes(32).toString('base64')};service=await authService(undefined,assets);const m=JSON.parse(await readFile(resolve(assets,'manifest.json'),'utf8'));routes=Object.fromEntries(m.http.filter((e:any)=>e.module==='contacts').map((e:any)=>[e.origin.operationId,e.path]))},120000)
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
async function withdraw(a:Actor,r:Request,version=1,key:string=randomUUID(),extra:Record<string,unknown>={}){const response=await fetch(service.base+routes.requestWithdraw,{method:'POST',headers:{...a.headers,'content-type':'application/json',origin:service.base,'x-csrf-token':a.browser.csrf,'idempotency-key':key},body:JSON.stringify({request_id:r.row.public_id,expected_version:version,...extra})});return await response.json()}
function ok(reply:any){expect(reply,JSON.stringify(reply)).toMatchObject({ok:true});return reply.data}
const iso=(value:unknown)=>new Date(value as string).toISOString()

async function command(who:Actor,operation:string,body:unknown,key:string=randomUUID()) {
 const response=await fetch(service.base+routes[operation],{method:'POST',headers:{...who.headers,'content-type':'application/json',origin:service.base,'x-csrf-token':who.browser.csrf,'idempotency-key':key},body:JSON.stringify(body)})
 return await response.json()
}
const decide=(who:Actor,r:Request,decision='accept',version=1,key:string=randomUUID())=>command(who,'requestDecide',{request_id:r.row.public_id,decision,expected_version:version},key)
const remove=(who:Actor,target:Actor,version=2,key:string=randomUUID())=>command(who,'externalRemove',{...identity(target),expected_version:version},key)
async function unchanged(r:Request) {
 const db=service.db.admin
 expect((await db`SELECT state,row_version,decided_at FROM feishu_admin.ct_request WHERE id=${r.row.id}`)[0]).toEqual({state:'pending',row_version:'1',decided_at:null})
 expect((await db`SELECT state,row_version FROM feishu_admin.ct_pair WHERE id=${r.pair.id}`)[0]).toEqual({state:'pending',row_version:'1'})
 expect(await db`SELECT id FROM feishu_admin.ct_idempotency`).toHaveLength(0)
 for(const table of ['external_organization','external_contact','member_external_contact','ct_external_identity'])expect(await db.unsafe('SELECT id FROM feishu_admin.'+table)).toHaveLength(0)
 expect(await db`SELECT id FROM feishu_admin.audit_event WHERE action='contacts.request.decide'`).toHaveLength(0)
 expect(await db`SELECT id FROM feishu_admin.outbox_event WHERE event_type='contacts.request.decided'`).toHaveLength(0)
}
async function requestData(r:Request,value:any,state='accepted') {
 const db=service.db.admin,[row]=await db`SELECT public_id,state,message,row_version,created_at,decided_at FROM feishu_admin.ct_request WHERE id=${r.row.id}`
 assertLarkApiData('requestDecide','decision response equals exact committed request and real endpoint identities',value,{id:row!.public_id,sender:identity(r.sender),target:identity(r.target),state:row!.state,message:row!.message??'',version:Number(row!.row_version),created_at:iso(row!.created_at),decided_at:iso(row!.decided_at)})
 expect(row!.state).toBe(state)
 expect(await db`SELECT tenant_id,actor_member_id FROM feishu_admin.audit_event WHERE action='contacts.request.decide' AND object_key=${r.row.public_id}`).toEqual([{tenant_id:r.target.a.tenant.id,actor_member_id:r.target.a.member.id}])
 expect(await db`SELECT id FROM feishu_admin.outbox_event WHERE event_type='contacts.request.decided' AND aggregate_key=${r.row.public_id}`).toHaveLength(1)
}
async function projections(r:Request,removed=false) {
 const db=service.db.admin,[pair]=await db`SELECT state,row_version,connected_at,removed_at FROM feishu_admin.ct_pair WHERE id=${r.pair.id}`
 expect(pair!.state).toBe(removed?'removed':'connected')
 for(const[owner,peer]of[[r.sender,r.target],[r.target,r.sender]]) {
  const[person]=await db`SELECT m.display_name,t.name FROM feishu_admin.member m JOIN feishu_admin.tenant t ON t.id=m.tenant_id WHERE m.id=${peer!.a.member.id}`
  const rows=await db`SELECT c.external_key,c.display_name,c.profile,o.external_key AS org_key,o.name AS org_name,o.platform,i.target_tenant_id,i.target_member_id,l.member_id,l.connected_at,l.removed_at FROM feishu_admin.ct_external_identity i JOIN feishu_admin.external_contact c ON c.tenant_id=i.tenant_id AND c.id=i.external_contact_id JOIN feishu_admin.external_organization o ON o.tenant_id=c.tenant_id AND o.id=c.external_org_id JOIN feishu_admin.member_external_contact l ON l.tenant_id=c.tenant_id AND l.external_contact_id=c.id WHERE i.tenant_id=${owner!.a.tenant.id} AND l.member_id=${owner!.a.member.id} AND i.target_member_id=${peer!.a.member.id}`
  expect(rows).toHaveLength(1)
  const expected={external_key:'mokelay:'+peer!.a.tenant.public_id+':'+peer!.a.member.public_id,display_name:person!.display_name,profile:{},org_key:peer!.a.tenant.public_id,org_name:person!.name,platform:'mokelay',target_tenant_id:peer!.a.tenant.id,target_member_id:peer!.a.member.id,member_id:owner!.a.member.id,connected_at:pair!.connected_at,removed_at:removed?pair!.removed_at:null}
  assertLarkApiData(removed?'externalRemove':'requestDecide','both owner projections exactly match source identity and committed pair timestamps',rows,[expected])
 }
}
async function removedData(who:Actor,r:Request,value:any,replayed=false) {
 const db=service.db.admin,[pair]=await db`SELECT public_id,state,row_version FROM feishu_admin.ct_pair WHERE id=${r.pair.id}`
 assertLarkApiData('externalRemove','response identifies the committed relationship and exact current version',value,{id:pair!.public_id,version:Number(pair!.row_version),replayed})
 expect(pair!.state).toBe('removed')
 expect(await db`SELECT tenant_id,actor_member_id FROM feishu_admin.audit_event WHERE action='contacts.external.remove' AND object_key=${r.pair.public_id}`).toEqual([{tenant_id:who.a.tenant.id,actor_member_id:who.a.member.id}])
 expect(await db`SELECT id FROM feishu_admin.outbox_event WHERE event_type='contacts.relationship.removed' AND aggregate_key=${r.pair.public_id}`).toHaveLength(1)
}
async function privateRows(r:Request) {
 const db=service.db.admin
 for(const[owner,target]of[[r.sender,r.target],[r.target,r.sender]])await db`INSERT INTO feishu_admin.ct_personal(public_id,tenant_id,member_id,target_tenant_id,target_member_id,nickname,description,starred) VALUES (${randomUUID()},${owner!.a.tenant.id},${owner!.a.member.id},${target!.a.tenant.id},${target!.a.member.id},${'Private nickname '+owner!.a.member.id},${'Private note '+owner!.a.member.id},true)`
}

it('LARK-CT-RELATION-001: either recipient endpoint accepts with exact dual owner projections and real audit actor',async()=>{
 const a=await actor(),b=await actor(),c=await actor()
 for(const[sender,target,message]of[[a,b,'Private 中文 request'],[c,a,null]]as const){const r=await pending(sender,target,message);await requestData(r,ok(await decide(target,r)));await projections(r)}
 expect(await service.db.admin`SELECT id FROM feishu_admin.ct_external_identity`).toHaveLength(4)
 for(const table of ['audit_event','outbox_event'])expect(JSON.stringify(await service.db.admin.unsafe('SELECT * FROM feishu_admin.'+table))).not.toContain('Private 中文 request')
})
it('LARK-CT-RELATION-002: reject terminates only the request and pair without creating either projection',async()=>{
 const a=await actor(),b=await actor(),r=await pending(a,b)
 await requestData(r,ok(await decide(b,r,'reject')),'rejected')
 expect((await service.db.admin`SELECT state,row_version FROM feishu_admin.ct_pair WHERE id=${r.pair.id}`)[0]).toEqual({state:'none',row_version:'2'})
 for(const table of ['external_organization','external_contact','member_external_contact','ct_external_identity'])expect(await service.db.admin.unsafe('SELECT id FROM feishu_admin.'+table)).toHaveLength(0)
})
it('LARK-CT-RELATION-003: sender, unrelated caller and unknown request cannot decide or read its private message',async()=>{
 const a=await actor(),b=await actor(),c=await actor(),r=await pending(a,b)
 for(const who of [a,c]){const reply=await decide(who,r);expect(reply).toMatchObject({ok:false,error:{code:'CONTACT_UNAVAILABLE'}});expect(JSON.stringify(reply)).not.toContain('Private request note')}
 expect(await decide(b,{...r,row:{...r.row,public_id:randomUUID()}})).toMatchObject({ok:false,error:{code:'CONTACT_UNAVAILABLE'}});await unchanged(r)
})
it('LARK-CT-RELATION-004: encrypted same-key acceptance replays once while changed decision or version conflicts',async()=>{
 const a=await actor(),b=await actor(),r=await pending(a,b),key=randomUUID(),first=ok(await decide(b,r,'accept',1,key))
 expect(ok(await decide(b,r,'accept',1,key))).toEqual(first);await requestData(r,first);await projections(r)
 for(const[d,v]of[['reject',1],['accept',2]]as const)expect(await decide(b,r,d,v,key)).toMatchObject({ok:false,error:{code:'IDEMPOTENCY_CONFLICT'}})
 expect(await service.db.admin`SELECT operation_id,response_kind FROM feishu_admin.ct_idempotency`).toEqual([{operation_id:'requestDecide',response_kind:'snapshot'}])
 expect(JSON.stringify(await service.db.admin`SELECT response_ciphertext FROM feishu_admin.ct_idempotency`)).not.toContain('Private request note')
})
it('LARK-CT-RELATION-005: stale versions and exhausted request or pair counters leave all writes and receipts absent',async()=>{
 const a=await actor(),b=await actor(),r=await pending(a,b),db=service.db.admin
 expect(await decide(b,r,'accept',0)).toMatchObject({ok:false,error:{code:'VERSION_CONFLICT'}});await unchanged(r)
 for(const table of ['ct_pair','ct_request']){const id=table==='ct_pair'?r.pair.id:r.row.id;await db.unsafe('UPDATE feishu_admin.'+table+' SET row_version=2147483647 WHERE id=$1',[id]);expect(await decide(b,r,'accept',table==='ct_request'?2147483647:1)).toMatchObject({ok:false,error:{code:'VERSION_CONFLICT'}});await db.unsafe('UPDATE feishu_admin.'+table+' SET row_version=1 WHERE id=$1',[id]);await unchanged(r)}
})
it('LARK-CT-RELATION-006: both endpoints Contacts preferences and Messenger external policy are checked under current owner scope',async()=>{
 const a=await actor(),b=await actor(),r=await pending(a,b),db=service.db.admin
 for(const owner of[a,b]){
  await db`INSERT INTO feishu_admin.ct_directory_policy(public_id,tenant_id,external_allowed) VALUES (${randomUUID()},${owner.a.tenant.id},false)`;expect(await decide(b,r)).toMatchObject({ok:false,error:{code:'EXTERNAL_DISABLED'}});await db`DELETE FROM feishu_admin.ct_directory_policy WHERE tenant_id=${owner.a.tenant.id}`;await unchanged(r)
  await db`INSERT INTO feishu_admin.ct_preferences(public_id,tenant_id,member_id,allow_requests) VALUES (${randomUUID()},${owner.a.tenant.id},${owner.a.member.id},false)`;expect(await decide(b,r)).toMatchObject({ok:false,error:{code:'EXTERNAL_DISABLED'}});await db`DELETE FROM feishu_admin.ct_preferences WHERE tenant_id=${owner.a.tenant.id}`;await unchanged(r)
  await db`INSERT INTO feishu_admin.msg_policy(public_id,tenant_id,external_allowed,edit_window_seconds,recall_window_seconds,group_limit) VALUES (${randomUUID()},${owner.a.tenant.id},false,600,600,500)`;expect(await decide(b,r)).toMatchObject({ok:false,error:{code:'EXTERNAL_DISABLED'}});await db`DELETE FROM feishu_admin.msg_policy WHERE tenant_id=${owner.a.tenant.id}`;await unchanged(r)
 }
 await requestData(r,ok(await decide(b,r)))
})
it('LARK-CT-RELATION-007: inactive source account or departed source member cannot be accepted',async()=>{
 const a=await actor(),b=await actor(),r=await pending(a,b),db=service.db.admin
 await db`UPDATE feishu_admin.tenant_account SET status='locked' WHERE id=${a.a.account.id}`;expect(await decide(b,r)).toMatchObject({ok:false,error:{code:'EXTERNAL_DISABLED'}});await unchanged(r)
 await db`UPDATE feishu_admin.tenant_account SET status='active' WHERE id=${a.a.account.id}`;await db`UPDATE feishu_admin.member SET employment_status='departed' WHERE id=${a.a.member.id}`;expect(await decide(b,r)).toMatchObject({ok:false,error:{code:'EXTERNAL_DISABLED'}});await unchanged(r)
})
it('LARK-CT-RELATION-008: concurrent accept and reject have exactly one committed decision',async()=>{
 const a=await actor(),b=await actor(),r=await pending(a,b),replies=await Promise.all([decide(b,r),decide(b,r,'reject')])
 expect(replies.filter(value=>value.ok)).toHaveLength(1);expect(replies.find(value=>!value.ok)).toMatchObject({error:{code:'REQUEST_CLOSED'}})
 const value=ok(replies.find(value=>value.ok));await requestData(r,value,value.state);if(value.state==='accepted')await projections(r)
 expect(await service.db.admin`SELECT id FROM feishu_admin.ct_idempotency`).toHaveLength(1)
})
it('LARK-CT-RELATION-009: accept racing sender withdrawal cannot commit both transitions',async()=>{
 const a=await actor(),b=await actor(),r=await pending(a,b),replies=await Promise.all([decide(b,r),withdraw(a,r)])
 expect(replies.filter(value=>value.ok)).toHaveLength(1);expect(replies.find(value=>!value.ok)).toMatchObject({error:{code:'REQUEST_CLOSED'}})
 const winner=ok(replies.find(value=>value.ok));expect((await service.db.admin`SELECT state FROM feishu_admin.ct_request WHERE id=${r.row.id}`)[0]!.state).toBe(winner.state)
 expect(await service.db.admin`SELECT id FROM feishu_admin.ct_idempotency`).toHaveLength(1)
 expect(await service.db.admin`SELECT id FROM feishu_admin.audit_event WHERE object_key=${r.row.public_id}`).toHaveLength(1)
})
it('LARK-CT-RELATION-010: concurrent identical acceptance keys return the one committed result and two projections',async()=>{
 const a=await actor(),b=await actor(),r=await pending(a,b),key=randomUUID(),values=(await Promise.all([decide(b,r,'accept',1,key),decide(b,r,'accept',1,key)])).map(ok)
 expect(values[0]).toEqual(values[1]);await requestData(r,values[0]);await projections(r);expect(await service.db.admin`SELECT id FROM feishu_admin.ct_idempotency`).toHaveLength(1)
})
it('LARK-CT-RELATION-011: peer projection, audit and Outbox failures roll back both sides and allow the same key to retry',async()=>{
 const db=service.db.admin
 for(const[table,condition]of[['ct_external_identity','NEW.tenant_id='],['audit_event',"NEW.action='contacts.request.decide'"],['outbox_event',"NEW.event_type='contacts.request.decided'"]]as const){
  await db`TRUNCATE feishu_admin.tenant,feishu_admin.browser_session,feishu_admin.login_identifier,feishu_admin.auth_event,feishu_admin.auth_idempotency,feishu_admin.platform_job,feishu_admin.platform_consumer_receipt,feishu_admin.auth_rate_limit_bucket CASCADE`
  const a=await actor(),b=await actor(),r=await pending(a,b),key=randomUUID(),predicate=condition==='NEW.tenant_id='?condition+a.a.tenant.id:condition
  await db.unsafe(`CREATE FUNCTION feishu_admin.fail_ct_relationship() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF ${predicate} THEN RAISE EXCEPTION 'controlled relationship failure'; END IF; RETURN NEW; END $$`);await db.unsafe(`CREATE TRIGGER fail_ct_relationship BEFORE INSERT ON feishu_admin.${table} FOR EACH ROW EXECUTE FUNCTION feishu_admin.fail_ct_relationship()`)
  try{expect((await decide(b,r,'accept',1,key)).ok).toBe(false);await unchanged(r)}finally{await db.unsafe(`DROP TRIGGER fail_ct_relationship ON feishu_admin.${table}`);await db.unsafe('DROP FUNCTION feishu_admin.fail_ct_relationship()')}
  await requestData(r,ok(await decide(b,r,'accept',1,key)));await projections(r)
 }
})
it('LARK-CT-RELATION-012: removal closes both links and clears only pair stars while retaining private notes',async()=>{
 const a=await actor(),b=await actor(),c=await actor(),r=await pending(a,b),db=service.db.admin
 ok(await decide(b,r));await privateRows(r);await db`INSERT INTO feishu_admin.ct_personal(public_id,tenant_id,member_id,target_tenant_id,target_member_id,nickname,description,starred) VALUES (${randomUUID()},${a.a.tenant.id},${a.a.member.id},${c.a.tenant.id},${c.a.member.id},'unrelated','untouched',true)`
 const[conversation]=await db`INSERT INTO feishu_admin.msg_conversation(public_id,owner_tenant_id,owner_member_id,kind,governance_kind,name,next_seq,member_limit,settings) VALUES (${randomUUID()},${a.a.tenant.id},${a.a.member.id},'group','external','Independent shared group',2,5000,'{}') RETURNING id`
 const participants=[];for(const who of[a,b]){const[participant]=await db`INSERT INTO feishu_admin.msg_participant(public_id,conversation_id,identity_tenant_id,member_id,role,state,history_from_seq,joined_at,membership_version) VALUES (${randomUUID()},${conversation!.id},${who.a.tenant.id},${who.a.member.id},${who===a?'owner':'member'},'joined',1,now(),1) RETURNING id`;participants.push(participant!)}
 await db`INSERT INTO feishu_admin.msg_message(public_id,conversation_id,sender_participant_id,client_message_id,request_hash,seq,message_type,body_json,plain_text,sent_at,member_set_version,recipient_count,created_event_seq) VALUES (${randomUUID()},${conversation!.id},${participants[0]!.id},${randomUUID()},${'a'.repeat(64)},1,'text','{}','Retained conversation text',now(),1,1,1)`
 const independent={participants:await db`SELECT * FROM feishu_admin.msg_participant ORDER BY id`,messages:await db`SELECT * FROM feishu_admin.msg_message ORDER BY id`,conversation:await db`SELECT * FROM feishu_admin.msg_conversation ORDER BY id`}
 const original=await db`SELECT tenant_id,member_id,target_member_id,nickname,description,starred,row_version FROM feishu_admin.ct_personal ORDER BY id`
 await removedData(a,r,ok(await remove(a,b)));await projections(r,true)
 assertLarkApiData('externalRemove','both pair stars are cleared with one version increment and all private note values preserved',await db`SELECT tenant_id,member_id,target_member_id,nickname,description,starred,row_version FROM feishu_admin.ct_personal ORDER BY id`,original.map((row,index)=>index<2?{...row,starred:false,row_version:'2'}:row))
 expect(await db`SELECT id FROM feishu_admin.ct_external_identity`).toHaveLength(2)
 assertLarkApiData('externalRemove','independent group participants and conversation content remain byte-for-byte unchanged',{participants:await db`SELECT * FROM feishu_admin.msg_participant ORDER BY id`,messages:await db`SELECT * FROM feishu_admin.msg_message ORDER BY id`,conversation:await db`SELECT * FROM feishu_admin.msg_conversation ORDER BY id`},independent)
})
it('LARK-CT-RELATION-013: repeated removal and replay retain one event and do not increment relationship or personal versions',async()=>{
 const a=await actor(),b=await actor(),r=await pending(a,b),key=randomUUID();ok(await decide(b,r));await privateRows(r)
 await removedData(b,r,ok(await remove(b,a,2,key)));await removedData(b,r,ok(await remove(b,a,2,key)),true);await removedData(b,r,ok(await remove(b,a,2)),true)
 expect(await service.db.admin`SELECT row_version FROM feishu_admin.ct_personal ORDER BY id`).toEqual([{row_version:'2'},{row_version:'2'}]);expect((await service.db.admin`SELECT row_version FROM feishu_admin.ct_pair WHERE id=${r.pair.id}`)[0]!.row_version).toBe('3')
 expect(await remove(b,a,3,key)).toMatchObject({ok:false,error:{code:'IDEMPOTENCY_CONFLICT'}})
})
it('LARK-CT-RELATION-014: reconnect reuses owner identities and snapshots without restoring stars or losing notes',async()=>{
 const a=await actor(),b=await actor(),r=await pending(a,b),db=service.db.admin;ok(await decide(b,r));await privateRows(r);ok(await remove(a,b))
 const before=await db`SELECT id,tenant_id,external_contact_id,target_member_id FROM feishu_admin.ct_external_identity ORDER BY id`
 await db`UPDATE feishu_admin.ct_pair SET state='pending',row_version=row_version+1 WHERE id=${r.pair.id}`
 const[row]=await db`INSERT INTO feishu_admin.ct_request(public_id,pair_id,sender_tenant_id,sender_member_id,state) VALUES (${randomUUID()},${r.pair.id},${a.a.tenant.id},${a.a.member.id},'pending') RETURNING id,public_id`,next={...r,row:row!}
 await requestData(next,ok(await decide(b,next)));await projections(next)
 expect(await db`SELECT id,tenant_id,external_contact_id,target_member_id FROM feishu_admin.ct_external_identity ORDER BY id`).toEqual(before)
 expect(await db`SELECT starred,row_version FROM feishu_admin.ct_personal ORDER BY id`).toEqual([{starred:false,row_version:'2'},{starred:false,row_version:'2'}])
 for(const table of ['external_organization','external_contact','member_external_contact'])expect(await db.unsafe('SELECT id FROM feishu_admin.'+table)).toHaveLength(2)
})
it('LARK-CT-RELATION-015: concurrent removals by opposite endpoints serialize and emit one durable change',async()=>{
 const a=await actor(),b=await actor(),r=await pending(a,b);ok(await decide(b,r));await privateRows(r)
 const values=(await Promise.all([remove(a,b),remove(b,a)])).map(ok)
 expect(values.map(value=>value.replayed).sort()).toEqual([false,true]);expect(values.map(value=>value.version)).toEqual([3,3]);await projections(r,true)
 expect(await service.db.admin`SELECT id FROM feishu_admin.audit_event WHERE action='contacts.external.remove'`).toHaveLength(1);expect(await service.db.admin`SELECT id FROM feishu_admin.outbox_event WHERE event_type='contacts.relationship.removed'`).toHaveLength(1)
})
it('LARK-CT-RELATION-016: disabled external policy or inactive peer never prevents the remaining endpoint from removing a relationship',async()=>{
 const a=await actor(),b=await actor(),r=await pending(a,b),db=service.db.admin;ok(await decide(b,r))
 await db`UPDATE feishu_admin.tenant_account SET status='locked' WHERE id=${b.a.account.id}`;await db`INSERT INTO feishu_admin.ct_directory_policy(public_id,tenant_id,external_allowed) VALUES (${randomUUID()},${a.a.tenant.id},false)`
 await removedData(a,r,ok(await remove(a,b)));await projections(r,true)
})
it('LARK-CT-RELATION-017: failure clearing the second private star restores pair, both links and both private states',async()=>{
 const a=await actor(),b=await actor(),r=await pending(a,b),db=service.db.admin;ok(await decide(b,r));await privateRows(r)
 const before=await db`SELECT member_id,nickname,description,starred,row_version FROM feishu_admin.ct_personal ORDER BY id`
 await db.unsafe(`CREATE FUNCTION feishu_admin.fail_ct_remove() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.member_id=${b.a.member.id} THEN RAISE EXCEPTION 'controlled peer star failure'; END IF; RETURN NEW; END $$`);await db.unsafe('CREATE TRIGGER fail_ct_remove BEFORE UPDATE ON feishu_admin.ct_personal FOR EACH ROW EXECUTE FUNCTION feishu_admin.fail_ct_remove()')
 try{expect((await remove(a,b)).ok).toBe(false);expect(await db`SELECT member_id,nickname,description,starred,row_version FROM feishu_admin.ct_personal ORDER BY id`).toEqual(before);await projections(r);expect(await db`SELECT id FROM feishu_admin.ct_idempotency WHERE operation_id='externalRemove'`).toHaveLength(0)}finally{await db.unsafe('DROP TRIGGER fail_ct_remove ON feishu_admin.ct_personal');await db.unsafe('DROP FUNCTION feishu_admin.fail_ct_remove()')}
 await removedData(a,r,ok(await remove(a,b)))
})
it('LARK-CT-RELATION-018: revoked sessions cannot decide, remove or replay committed private results',async()=>{
 const a=await actor(),b=await actor(),r=await pending(a,b),key=randomUUID();ok(await decide(b,r,'accept',1,key));await service.db.admin`UPDATE feishu_admin.login_session SET revoked_at=now() WHERE id=${b.a.session.id}`
 expect(await decide(b,r,'accept',1,key)).toMatchObject({ok:false,error:{code:'SESSION_REVOKED'}});expect(await remove(b,a)).toMatchObject({ok:false,error:{code:'SESSION_REVOKED'}});await projections(r)
})
it('LARK-CT-RELATION-019: forged identity, malformed versions and absent CSRF cannot mutate either relationship endpoint',async()=>{
 const a=await actor(),b=await actor(),r=await pending(a,b)
 for(const body of[{request_id:r.row.public_id,decision:'accept',expected_version:1,subject:{tenantId:a.a.tenant.id}},{request_id:r.row.public_id,decision:'accept',expected_version:-1},{request_id:r.row.public_id,decision:'unknown',expected_version:1}])expect((await command(b,'requestDecide',body)).ok).toBe(false)
 const response=await fetch(service.base+routes.requestDecide,{method:'POST',headers:{...b.headers,'content-type':'application/json','idempotency-key':randomUUID()},body:JSON.stringify({request_id:r.row.public_id,decision:'accept',expected_version:1})});expect((await response.json()).ok).toBe(false);await unchanged(r)
 ok(await decide(b,r));expect(await remove(a,b,1)).toMatchObject({ok:false,error:{code:'VERSION_CONFLICT'}});expect((await command(a,'externalRemove',{...identity(b),expected_version:2,memberId:b.a.member.id})).ok).toBe(false);await projections(r)
})
it('LARK-CT-RELATION-020: sender policy changed while waiting for the ordered tenant lock is rechecked before accepting',async()=>{
 const a=await actor(),b=await actor(),r=await pending(a,b),db=service.db.admin
 let release!:()=>void,locked!:()=>void;const gate=new Promise<void>(done=>release=done),ready=new Promise<void>(done=>locked=done)
 const holder=db.begin(async sql=>{await sql`SELECT id FROM feishu_admin.tenant WHERE id=${a.a.tenant.id} FOR UPDATE`;locked();await gate;await sql`INSERT INTO feishu_admin.ct_directory_policy(public_id,tenant_id,external_allowed) VALUES (${randomUUID()},${a.a.tenant.id},false)`})
 await ready;const request=decide(b,r);await new Promise(done=>setTimeout(done,100));release();await holder;expect(await request).toMatchObject({ok:false,error:{code:'EXTERNAL_DISABLED'}});await unchanged(r)
})

it('LARK-CT-RELATION-021: old decision receipts cannot accept a later pending request on the same pair',async()=>{
 const a=await actor(),b=await actor(),r=await pending(a,b),key=randomUUID(),db=service.db.admin,first=ok(await decide(b,r,'reject',1,key))
 await db`UPDATE feishu_admin.ct_pair SET state='pending',row_version=3 WHERE id=${r.pair.id}`
 const[later]=await db`INSERT INTO feishu_admin.ct_request(public_id,pair_id,sender_tenant_id,sender_member_id,state,message) VALUES (${randomUUID()},${r.pair.id},${b.a.tenant.id},${b.a.member.id},'pending','Later private request') RETURNING id,public_id`
 expect(ok(await decide(b,r,'reject',1,key))).toEqual(first);expect(await decide(b,r,'accept',2)).toMatchObject({ok:false,error:{code:'REQUEST_CLOSED'}})
 expect((await db`SELECT state,row_version,decided_at FROM feishu_admin.ct_request WHERE id=${later!.id}`)[0]).toEqual({state:'pending',row_version:'1',decided_at:null});expect((await db`SELECT state,row_version FROM feishu_admin.ct_pair WHERE id=${r.pair.id}`)[0]).toEqual({state:'pending',row_version:'3'})
 expect(await db`SELECT id FROM feishu_admin.ct_external_identity`).toHaveLength(0)
})
it('LARK-CT-RELATION-022: unrelated callers and exhausted private versions cannot remove or partially unstar a pair',async()=>{
 const a=await actor(),b=await actor(),c=await actor(),r=await pending(a,b),db=service.db.admin;ok(await decide(b,r));await privateRows(r)
 expect(await remove(c,a)).toMatchObject({ok:false,error:{code:'CONTACT_UNAVAILABLE'}})
 await db`UPDATE feishu_admin.ct_personal SET row_version=2147483647 WHERE member_id=${b.a.member.id}`
 expect(await remove(a,b)).toMatchObject({ok:false,error:{code:'VERSION_CONFLICT'}});await projections(r)
 expect(await db`SELECT member_id,starred,row_version FROM feishu_admin.ct_personal ORDER BY id`).toEqual([{member_id:a.a.member.id,starred:true,row_version:'1'},{member_id:b.a.member.id,starred:true,row_version:'2147483647'}]);expect(await db`SELECT id FROM feishu_admin.ct_idempotency WHERE operation_id='externalRemove'`).toHaveLength(0)
})
it('LARK-CT-RELATION-023: generated decision and removal POST commands execute on packaged Web with exact MySQL results',async()=>{
 const a=await actor(),b=await actor(),r=await pending(a,b),env={...process.env};delete env.LARK_ASSET_DIR;delete env.LARK_TEST_ASSET_DIR
 const web=await startLarkWeb(env),docs=resolve('../../../mokelay-lark-workspace/design/contacts/tech-doc/api')
 try{
  for(const[operation,who,body]of[['requestDecide',b,{request_id:r.row.public_id,decision:'accept',expected_version:1}],['externalRemove',a,{...identity(b),expected_version:2}]]as const){
   const{stdout}=await promisify(execFile)('sh',[resolve(docs,'dsl-calls.sh'),operation],{env:{...env,LARK_BASE_URL:web.base,LARK_AUTH_MODE:'cookie',LARK_BROWSER_COOKIE:who.browser.cookie,LARK_ACCOUNT_COOKIE:who.a.cookie.split('; ').slice(1).join('; '),LARK_X_ACCOUNT_CONTEXT:who.a.session.public_id,LARK_CSRF_TOKEN:who.browser.csrf,LARK_ORIGIN:web.base,LARK_IDEMPOTENCY_KEY:randomUUID(),LARK_REQUEST_JSON:JSON.stringify(body)},timeout:20000})
   const reply=JSON.parse(stdout);if(operation==='requestDecide'){await requestData(r,ok(reply));await projections(r)}else{await removedData(a,r,ok(reply));await projections(r,true)}
   const sha=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');recordLarkEvidence('documentation',{runtime:'packaged Node Web',operationId:operation,openapiSha256:sha(await readFile(resolve(docs,'openapi.json'))),callsSha256:sha(await readFile(resolve(docs,'dsl-calls.sh')))});recordLarkEvidence('http',{source:'generated-curl',request:{method:'POST',path:routes[operation],body},response:{status:200,body:reply}})
  }
 }finally{await stopLarkProcess(web.child)}
},60000)
it('LARK-CT-RELATION-024: revoked or invalidated terminal requests remain closed without creating projections',async()=>{
 const a=await actor(),b=await actor(),r=await pending(a,b),db=service.db.admin
 for(const state of['withdrawn','invalidated','accepted','rejected']){await db`UPDATE feishu_admin.ct_request SET state=${state},decided_at=now(),row_version=2 WHERE id=${r.row.id}`;await db`UPDATE feishu_admin.ct_pair SET state='none',row_version=2 WHERE id=${r.pair.id}`;expect(await decide(b,r,'accept',2)).toMatchObject({ok:false,error:{code:'REQUEST_CLOSED'}});expect((await db`SELECT state,row_version FROM feishu_admin.ct_request WHERE id=${r.row.id}`)[0]).toEqual({state,row_version:'2'})}
 expect(await db`SELECT id FROM feishu_admin.ct_idempotency`).toHaveLength(0);expect(await db`SELECT id FROM feishu_admin.ct_external_identity`).toHaveLength(0)
})

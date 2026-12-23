import { randomUUID } from 'node:crypto'
import { expect,it } from 'vitest'
import { tasksFixture,type TasksActor } from '../helpers/tasks-fixture'
import { assertLarkApiData } from '../helpers/lark-evidence'
const ops=['listCreate','listGet','grantList','grantUpsert','grantRevoke','accessRequestCreate','accessRequestDecide','candidateList']
const f=tasksFixture(ops),request=f.request
const ok=(v:any)=>{expect(v,JSON.stringify(v)).toMatchObject({ok:true});return v.data}
const denied=(v:any,code:string)=>expect(v,JSON.stringify(v)).toMatchObject({ok:false,error:{code}})
const match=(version:number,key=randomUUID())=>({ifMatch:'"'+version+'"',key})
async function identity(a:TasksActor){
 const [row]=await f.database.admin`SELECT t.public_id AS tenant_id,m.public_id AS member_id FROM feishu_admin.member m JOIN feishu_admin.tenant t ON t.id=m.tenant_id WHERE m.id=${a.m}`
 return row!
}
async function list(a:TasksActor){return ok(await request(a,'listCreate',{name:'仅本人可见'}))}
it('AC-TASK-SHARE-GRANT: owner grants, viewer cannot delegate, replay and revoke exact source',async()=>{
 const a=await f.actor(),b=await f.actor(a.t),sql=f.database.admin,l=await list(a),peer=await identity(b),target={list_id:l.id}
 const body={...target,subject_kind:'member',identity:peer,role:'viewer'},k=match(1)
 const edge=ok(await request(a,'grantUpsert',body,k))
 expect(edge).toEqual({...body,id:expect.any(String),version:1})
 expect(ok(await request(a,'grantUpsert',body,k))).toEqual(edge)
 denied(await request(a,'grantUpsert',{...body,role:'editor'},k),'IDEMPOTENCY_CONFLICT')
 denied(await request(b,'grantUpsert',body,match(2)),'FORBIDDEN')
 assertLarkApiData('grantUpsert','Recipient and one ACL revision stored',await sql`SELECT l.row_version,l.acl_version,g.subject_member_id,g.role FROM feishu_admin.task_list l JOIN feishu_admin.task_grant g ON g.list_id=l.id WHERE g.public_id=${edge.id}`,
   [{row_version:'2',acl_version:'2',subject_member_id:b.m,role:'viewer'}])
 const page=ok(await request(a,'grantList',target))
 expect(page).toEqual({items:[edge],next_cursor:'',total_visible:1})
 const grants=await sql`SELECT public_id FROM feishu_admin.task_grant WHERE tenant_id=${a.t} AND revoked_at IS NULL`
 assertLarkApiData('grantList','Live IDs match database',page.items.map((item:any)=>item.id),grants.map((g:any)=>g.public_id))
 const obj={grant_id:edge.id}
 denied(await request(b,'grantRevoke',obj,match(1)),'FORBIDDEN')
 const key=match(1)
 expect(ok(await request(a,'grantRevoke',obj,key))).toEqual({id:edge.id,version:2,replayed:false})
 expect(ok(await request(a,'grantRevoke',obj,key))).toEqual({id:edge.id,version:2,replayed:true})
 denied(await request(b,'listGet',target),'LIST_UNAVAILABLE')
 assertLarkApiData('grantRevoke','Tombstone retained and list ACL advanced once',await sql`SELECT l.row_version,l.acl_version,g.row_version AS edge_version FROM feishu_admin.task_list l JOIN feishu_admin.task_grant g ON g.list_id=l.id WHERE g.public_id=${edge.id} AND g.revoked_at IS NOT NULL`,
 [{row_version:'3',acl_version:'3',edge_version:'2'}])
 expect(ok(await request(a,'grantList',target))).toMatchObject({items:[],total_visible:0})
},30000)

it('AC-TASK-SHARE-REQUEST: request omits content, pending dedup, owner-only approve and reject terminal decisions',async()=>{
 const a=await f.actor(),b=await f.actor(a.t),other=await f.actor(a.t),sql=f.database.admin,l=await list(a)
 const target={list_id:l.id},body={...target,requested_role:'editor'}
 denied(await request(b,'accessRequestCreate',{...body,list_id:randomUUID()}),'LIST_UNAVAILABLE')
 const first=ok(await request(b,'accessRequestCreate',body))
 expect(first).toEqual({...body,id:expect.any(String),state:'pending',version:1})
 expect(ok(await request(b,'accessRequestCreate',body))).toEqual(first)
 denied(await request(b,'listGet',target),'LIST_UNAVAILABLE')
 assertLarkApiData('accessRequestCreate','Unique pending request and one private notification to the owner',await sql`SELECT r.state,r.requester_member_id,n.recipient_member_id FROM feishu_admin.task_access_request r JOIN feishu_admin.task_notification n ON n.event_key=r.public_id WHERE r.public_id=${first.id} AND n.kind='access_request'`,[{state:'pending',requester_member_id:b.m,recipient_member_id:a.m}])
 const decision={request_id:first.id,decision:'approve'}
 denied(await request(other,'accessRequestDecide',decision,match(1)),'FORBIDDEN')
 const k=match(1)
 const approved=ok(await request(a,'accessRequestDecide',decision,k))
 expect(approved).toEqual({...first,state:'approved',version:2})
 expect(ok(await request(a,'accessRequestDecide',decision,k))).toEqual(approved)
 expect(ok(await request(a,'accessRequestDecide',decision,match(1)))).toEqual(approved)
 denied(await request(a,'accessRequestDecide',{...decision,decision:'reject'},match(2)),'VERSION_CONFLICT')
 expect(ok(await request(b,'listGet',target))).toMatchObject({capabilities:{can_edit:true}})
 const pending=ok(await request(other,'accessRequestCreate',body))
 expect(ok(await request(a,'accessRequestDecide',{request_id:pending.id,decision:'reject'},match(1)))).toMatchObject({state:'rejected'})
 denied(await request(other,'listGet',target),'LIST_UNAVAILABLE')
 assertLarkApiData('accessRequestDecide','Terminal decisions, editor granted only on approval, one ACL increment',await sql`SELECT r.state,l.acl_version,g.role FROM feishu_admin.task_access_request r JOIN feishu_admin.task_list l ON r.list_id=l.id LEFT JOIN feishu_admin.task_grant g ON g.list_id=l.id AND g.subject_member_id=r.requester_member_id WHERE l.public_id=${l.id} ORDER BY r.id`,[{state:'approved',acl_version:'2',role:'editor'},{state:'rejected',acl_version:'2',role:null}])
},30000)


it('AC-TASK-EXTERNAL-UNION: candidate discovery follows Contacts and grants no access',async()=>{
 const a=await f.actor(),b=await f.actor(a.t),foreign=await f.actor(),sql=f.database.admin,l=await list(a),target={list_id:l.id}
 await sql`UPDATE feishu_admin.member SET display_name='协作候选' WHERE id=${b.m}`
 const page=ok(await request(a,'candidateList',{...target,search:'候选'}))
 expect(page).toMatchObject({total_visible:1,next_cursor:'',items:[{identity:await identity(b),display_name:'协作候选',external:false,can_invite:true}]})
 const records=await sql`SELECT public_id,display_name FROM feishu_admin.member WHERE account_status='active' AND tenant_id=${a.t} AND id=${b.m}`
 assertLarkApiData('candidateList','Visible member identity and authorized display name, no implicit grant',page.items.map((item:any)=>({public_id:item.identity.member_id,display_name:item.display_name})),records)
 denied(await request(b,'listGet',target),'LIST_UNAVAILABLE')
 denied(await request(foreign,'candidateList',target),'LIST_UNAVAILABLE')
},30000)


it('AC-TASK-EXTERNAL-UNLINK: existing source survives unlink, new invitations disabled, no stale replay',async()=>{
 const a=await f.actor(),b=await f.actor(),l=await list(a),next=await list(a),sql=f.database.admin
 const who=await identity(b),body={list_id:l.id,subject_kind:'member',identity:who,role:'viewer'}
 const [pair]=await sql`INSERT INTO feishu_admin.ct_pair(public_id,left_tenant_id,left_member_id,right_tenant_id,right_member_id,state,connected_at)
   VALUES(${randomUUID()},${a.t},${a.m},${b.t},${b.m},'connected',now()) RETURNING id`
 const [org]=await sql`INSERT INTO feishu_admin.external_organization(tenant_id,external_key,name,platform) VALUES(${a.t},${who.tenant_id},'Contacts','mokelay') RETURNING id`
 const [contact]=await sql`INSERT INTO feishu_admin.external_contact(tenant_id,external_org_id,external_key,display_name) VALUES(${a.t},${org!.id},${'mokelay:'+who.tenant_id+':'+who.member_id},'联系人') RETURNING id`
 await sql`INSERT INTO feishu_admin.member_external_contact(tenant_id,member_id,external_contact_id,connected_at) VALUES(${a.t},${a.m},${contact!.id},now())`
 await sql`INSERT INTO feishu_admin.ct_external_identity(public_id,tenant_id,external_contact_id,target_tenant_id,target_member_id) VALUES(${randomUUID()},${a.t},${contact!.id},${b.t},${b.m})`
 const edge=ok(await request(a,'grantUpsert',body,match(1)))
 expect(ok(await request(a,'candidateList',{list_id:l.id})).items).toContainEqual(expect.objectContaining({identity:who,external:true}))
 await sql`UPDATE feishu_admin.ct_pair SET state='removed',removed_at=now() WHERE id=${pair!.id}`
 expect(ok(await request(b,'listGet',{list_id:l.id}))).toMatchObject({name:l.name})
 expect(ok(await request(a,'candidateList',{list_id:l.id})).items).not.toContainEqual(expect.objectContaining({identity:who}))
 denied(await request(a,'grantUpsert',{...body,list_id:next.id},match(1)),'EXTERNAL_RELATION_REQUIRED')
 ok(await request(a,'grantRevoke',{grant_id:edge.id},match(1)))
 denied(await request(b,'listGet',{list_id:l.id}),'LIST_UNAVAILABLE')
 assertLarkApiData('grantRevoke','External explicit relation revoked, no unrelated grants created',await sql`SELECT public_id FROM feishu_admin.task_grant WHERE subject_member_id=${b.m} AND revoked_at IS NULL`,[])
},30000)
it('AC-TASK-EXTERNAL-REVOKE: direct and live group source union, cancel only orphan notifications',async()=>{
 const a=await f.actor(),b=await f.actor(a.t),l=await list(a),sql=f.database.admin,target={list_id:l.id}
 const [room]=await sql`INSERT INTO feishu_admin.msg_conversation(public_id,owner_tenant_id,owner_member_id,kind,name,next_seq,member_limit,settings,active_member_count) VALUES(${randomUUID()},${a.t},${a.m},'group','授权群',1,5000,'{}',2) RETURNING id,public_id`
 for(const m of [a,b])await sql`INSERT INTO feishu_admin.msg_participant(public_id,conversation_id,identity_tenant_id,member_id,role,history_from_seq,joined_at,membership_version)
  VALUES(${randomUUID()},${room!.id},${m.t},${m.m},${m===a?'owner':'member'},1,now(),1)`
 const group={...target,subject_kind:'group',conversation_id:room!.public_id,role:'viewer'}
 const edge=ok(await request(a,'grantUpsert',group,match(1)))
 expect(edge).toMatchObject(group)
 const member=ok(await request(a,'grantUpsert',{...target,subject_kind:'member',identity:await identity(b),role:'editor'},match(2)))
 const [row]=await sql`SELECT id FROM feishu_admin.task_list WHERE public_id=${l.id}`
 const [notice]=await sql`INSERT INTO feishu_admin.task_notification(public_id,tenant_id,recipient_tenant_id,recipient_member_id,event_key,kind,list_id)
   VALUES(${randomUUID()},${a.t},${b.t},${b.m},${randomUUID()},'update',${row!.id}) RETURNING id`
 const state=()=>sql`SELECT state FROM feishu_admin.task_notification WHERE id=${notice!.id}`
 ok(await request(a,'grantRevoke',{grant_id:member.id},match(1)))
 expect(ok(await request(b,'listGet',target))).toMatchObject({capabilities:{can_edit:false,can_read:true}})
 expect(await state()).toEqual([{state:'pending'}])
 ok(await request(a,'grantRevoke',{grant_id:edge.id},match(1)))
 denied(await request(b,'listGet',target),'LIST_UNAVAILABLE')
 assertLarkApiData('grantRevoke','Only the final lost source cancels pending notification',await state(),[{state:'cancelled'}])
},30000)


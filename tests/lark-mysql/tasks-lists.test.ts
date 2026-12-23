import { mysqlRole } from '../helpers/lark-mysql-role'
import { randomUUID } from 'node:crypto'
import { expect,it } from 'vitest'
import { tasksFixture,type TasksActor as Actor } from '../helpers/tasks-fixture'
import { assertLarkApiData,recordLarkEvidence } from '../helpers/lark-evidence'
const operations=['listList','listCreate','listGet','listUpdate','listArchive','listDelete','listRestore','ownerTransfer','groupSave','groupDelete','listTaskAdd','listTaskRemove','listTaskReorder']
const f=tasksFixture(operations),request=f.request
const ok=(value:any)=>{expect(value,JSON.stringify(value)).toMatchObject({ok:true});return value.data}
const denied=(value:any,code:string)=>expect(value).toMatchObject({ok:false,error:{code}})
async function create(a:Actor,name='客户端发布') { return ok(await request(a,'listCreate',{name})) }
it('AC-TASK-LIST-MULTI-01: create a single owned list with one default group, audit, durable event, idempotent resource and current capability',async()=>{
  const a=await f.actor(),sql=f.database.admin,key=randomUUID(),body={name:'迭代 🦋',description:'不公开'}
  const value=ok(await request(a,'listCreate',body,{key}))
  expect(value).toMatchObject({...body,version:1,acl_version:1,archived:false,capabilities:{can_edit:true,can_read:true,can_delete:true},groups:[{position:1000,version:1}],dependencies:[]})
  expect(ok(await request(a,'listCreate',body,{key}))).toEqual(value)
  denied(await request(a,'listCreate',{...body,name:'different'},{key}),'IDEMPOTENCY_CONFLICT')
  const rows=await sql`SELECT l.name,l.description,l.row_version,l.acl_version,l.owner_member_id,l.owner_tenant_id,g.public_id AS group_id,
    a.action,e.event_type,r.outcome,i.result_ref FROM feishu_admin.task_list l JOIN feishu_admin.task_group g ON g.list_id=l.id
    JOIN feishu_admin.task_activity a ON a.list_id=l.id JOIN feishu_admin.audit_event r ON r.object_key=a.public_id JOIN feishu_admin.outbox_event e ON e.aggregate_key=a.public_id
    JOIN feishu_admin.task_idempotency i ON i.actor_member_id=l.owner_member_id AND i.request_key=${key} WHERE l.public_id=${value.id}`
  assertLarkApiData('listCreate','Owned list, one group, task activity, outbox, audit and reference-only receipt',rows,
    [{...body,row_version:'1',acl_version:'1',owner_member_id:a.m,owner_tenant_id:a.t,group_id:value.groups[0].id,
      action:'listCreate',event_type:'tasks.changed',outcome:'success',result_ref:JSON.stringify({id:value.id,version:1})}])
  const loaded=ok(await request(a,'listGet',{list_id:value.id}))
  assertLarkApiData('listGet','Current group and list values match authoritative SQL',loaded,value)
  denied(await request(await f.actor(a.t),'listGet',{list_id:value.id}),'LIST_UNAVAILABLE')
  denied(await request(await f.actor(),'listGet',{list_id:value.id}),'LIST_UNAVAILABLE')
},30000)


const match=(version:number,key=randomUUID())=>({ifMatch:'"'+version+'"',key})
it('AC-TASK-LIST-LIFECYCLE: guarded partial edits, stale writer, archive, recycle and owner recovery',async()=>{
  const a=await f.actor(),sql=f.database.admin,l=await create(a),id={list_id:l.id},m=match(1)
  const patch={...id,description:'新描述',icon:'🐳'}
  const changed=ok(await request(a,'listUpdate',patch,m))
  expect(changed).toMatchObject({name:l.name,description:patch.description,version:2,acl_version:1})
  expect(ok(await request(a,'listUpdate',patch,m))).toEqual(changed)
  denied(await request(a,'listUpdate',{...patch,description:''},m),'IDEMPOTENCY_CONFLICT')
  denied(await request(a,'listUpdate',patch,match(1)),'VERSION_CONFLICT')
  assertLarkApiData('listUpdate','CAS once, retain omitted columns and preserve Unicode',
    await sql`SELECT name,description,icon,row_version FROM feishu_admin.task_list WHERE public_id=${l.id}`,
    [{name:l.name,icon:patch.icon,description:patch.description,row_version:'2'}])
  const key=match(2)
  expect(ok(await request(a,'listArchive',id,key))).toEqual({id:l.id,version:3,replayed:false})
  expect(ok(await request(a,'listArchive',id,key))).toEqual({id:l.id,version:3,replayed:true})
  expect(ok(await request(a,'listGet',id))).toMatchObject({archived:true,capabilities:{can_edit:false}})
  denied(await request(a,'listUpdate',patch,match(3)),'FORBIDDEN')
  assertLarkApiData('listArchive','Archive retained with exact CAS and ACL increment',await sql`SELECT row_version,acl_version FROM feishu_admin.task_list WHERE public_id=${l.id} AND archived_at IS NOT NULL AND deleted_at IS NULL`,[{row_version:'3',acl_version:'2'}])
  expect(ok(await request(a,'listDelete',id,match(3)))).toMatchObject({version:4})
  denied(await request(a,'listGet',id),'LIST_UNAVAILABLE')
  assertLarkApiData('listDelete','Soft tombstone keeps group rows',await sql`SELECT l.row_version,g.public_id FROM feishu_admin.task_list l JOIN feishu_admin.task_group g ON g.list_id=l.id WHERE l.public_id=${l.id} AND l.deleted_at IS NOT NULL`,[{row_version:'4',public_id:l.groups[0].id}])
  expect(ok(await request(a,'listRestore',id,match(4)))).toMatchObject({version:5})
  assertLarkApiData('listRestore','Restored both archived and deleted flags',await sql`SELECT row_version,acl_version,deleted_at,archived_at FROM feishu_admin.task_list WHERE public_id=${l.id}`,[{row_version:'5',acl_version:'4',deleted_at:null,archived_at:null}])
  ok(await request(a,'listDelete',id,match(5)))
  await sql`UPDATE feishu_admin.task_list SET deleted_at=DATE_SUB(UTC_TIMESTAMP(),INTERVAL 31 DAY) WHERE public_id=${l.id}`
  denied(await request(a,'listRestore',id,match(6)),'RESTORE_EXPIRED')
},30000)

it('AC-TASK-LIST-OWNER: local active owner, preserve editor access, atomically change source',async()=>{
  const a=await f.actor(),b=await f.actor(a.t),sql=f.database.admin,l=await create(a),id={list_id:l.id}
  const [{member_id}]=await sql`SELECT public_id AS member_id FROM feishu_admin.member WHERE id=${b.m}`
  const body={...id,new_owner:{tenant_id:l.owner_tenant_id,member_id}}
  denied(await request(a,'ownerTransfer',{...id,new_owner:{tenant_id:randomUUID(),member_id}},match(1)),'INVALID_OWNER')
  expect(ok(await request(a,'ownerTransfer',body,match(1)))).toMatchObject({version:2,owner:body.new_owner,capabilities:{can_delete:false,can_edit:true}})
  expect(ok(await request(b,'listGet',id))).toMatchObject({owner:body.new_owner,capabilities:{can_delete:true}})
  denied(await request(a,'listDelete',id,match(2)),'FORBIDDEN')
  assertLarkApiData('ownerTransfer','Old owner editor grant and new owner stored once',await sql`SELECT l.owner_member_id,l.acl_version,g.subject_member_id,g.role FROM feishu_admin.task_list l JOIN feishu_admin.task_grant g ON g.list_id=l.id WHERE l.public_id=${l.id} AND g.revoked_at IS NULL`,
    [{owner_member_id:b.m,acl_version:'2',subject_member_id:a.m,role:'editor'}])
},30000)


it('AC-TASK-GROUP: keep public ID, protect list ownership, preserve order and CAS without duplicate inserts',async()=>{
  const a=await f.actor(),sql=f.database.admin,l=await create(a),other=await create(a,'另一清单')
  const body={list_id:l.id,name:'待核验',position:1.25},m=match(1)
  const g=ok(await request(a,'groupSave',body,m))
  expect(g).toMatchObject({name:body.name,position:1.25,version:1})
  expect(ok(await request(a,'groupSave',body,m))).toEqual(g)
  denied(await request(a,'groupDelete',{list_id:other.id,group_id:g.id},match(1)),'LIST_UNAVAILABLE')
  const changed=ok(await request(a,'groupSave',{...body,group_id:g.id,name:'复核'},match(2)))
  expect(changed).toEqual({...g,name:'复核',version:2})
  expect(ok(await request(a,'listGet',{list_id:l.id})).groups).toEqual([changed,l.groups[0]])
  assertLarkApiData('groupSave','Edited group preserved public ID and precise rank',await sql`SELECT g.name,g.position,g.row_version,l.row_version AS list_version FROM feishu_admin.task_group g JOIN feishu_admin.task_list l ON l.id=g.list_id WHERE g.public_id=${g.id}`,
    [{name:'复核',position:'1.250000',row_version:'2',list_version:'3'}])
  ok(await request(a,'groupDelete',{list_id:l.id,group_id:g.id},match(3)))
  assertLarkApiData('groupDelete','Only the selected group removed',await sql`SELECT g.public_id,l.row_version FROM feishu_admin.task_group g JOIN feishu_admin.task_list l ON l.id=g.list_id WHERE l.public_id=${l.id}`,
   [{public_id:l.groups[0].id,row_version:'4'}])
},30000)


async function seedTask(a:Actor) {
 const task_id=randomUUID(),sql=f.database.admin
 const [row]=await sql`INSERT INTO feishu_admin.task_item(tenant_id,creator_tenant_id,creator_member_id,public_id,title,description_ast)
   VALUES(${a.t},${a.t},${a.m},${task_id},'附件验收','[]') RETURNING id`
 return {task_id,id:String(row!.id)}
}
async function grant(a:Actor,l:{id:string},peer:Actor,role='viewer') {
 const sql=f.database.admin
 const [row]=await sql`SELECT id FROM feishu_admin.task_list WHERE public_id=${l.id}`
 await sql`INSERT INTO feishu_admin.task_grant(public_id,tenant_id,list_id,subject_kind,subject_tenant_id,subject_member_id,role,grantor_tenant_id,grantor_member_id)
   VALUES(${randomUUID()},${a.t},${row!.id},'member',${peer.t},${peer.m},${role},${a.t},${a.m})`
 return row!.id
}
it('AC-TASK-LIST-MULTI: confirm real audience additions, reject partial rank sets, ungroup and remove only one binding',async()=>{
 const a=await f.actor(),peer=await f.actor(a.t),sql=f.database.admin,l=await create(a),other=await create(a,'其他清单')
 const one=await seedTask(a),two=await seedTask(a),group_id=l.groups[0].id,list_id=l.id
 const li=await grant(a,l,peer)
 const add={list_id,group_id,task_id:one.task_id,confirm_audience_expansion:false}
 denied(await request(a,'listTaskAdd',add,match(1)),'FORBIDDEN')
 await sql`INSERT INTO feishu_admin.task_follower(tenant_id,task_id,public_id,follower_tenant_id,follower_member_id)
   VALUES(${a.t},${one.id},${randomUUID()},${peer.t},${peer.m})`
 expect(ok(await request(a,'listTaskAdd',add,match(1)))).toMatchObject({version:2})
 const more={...add,task_id:two.task_id,confirm_audience_expansion:true},key=match(2)
 expect(ok(await request(a,'listTaskAdd',more,key))).toMatchObject({version:3})
 expect(ok(await request(a,'listTaskAdd',more,key))).toMatchObject({replayed:true})
 ok(await request(a,'listTaskAdd',{list_id:other.id,task_id:one.task_id,confirm_audience_expansion:false},match(1)))
 const ranks=()=>sql`SELECT task_id,position FROM feishu_admin.task_list_item WHERE list_id=${li} ORDER BY position`
 assertLarkApiData('listTaskAdd','One row per binding, stable order and no duplicate on replay',await ranks(),[{task_id:one.id,position:'1000.000000'},{task_id:two.id,position:'2000.000000'}])
 const order={group_id,list_id,task_ids:[two.task_id,one.task_id]}
 denied(await request(a,'listTaskReorder',{...order,task_ids:[two.task_id]},match(3)),'VERSION_CONFLICT')
 denied(await request(a,'listTaskReorder',{...order,task_ids:[two.task_id,randomUUID()]},match(3)),'TASK_UNAVAILABLE')
 expect(await ranks()).toEqual([{task_id:one.id,position:'1000.000000'},{task_id:two.id,position:'2000.000000'}])
 ok(await request(a,'listTaskReorder',order,match(3)))
 assertLarkApiData('listTaskReorder','Ranks replaced atomically in one group',await ranks(),[{task_id:two.id,position:'1.000000'},{task_id:one.id,position:'2.000000'}])
 await sql`INSERT INTO feishu_admin.task_dependency(tenant_id,public_id,list_id,predecessor_id,successor_id) VALUES(${a.t},${randomUUID()},${li},${one.id},${two.id})`
 expect(ok(await request(a,'listGet',{list_id})).dependencies).toMatchObject([{predecessor_id:one.task_id,successor_id:two.task_id}])
 ok(await request(a,'groupDelete',{list_id,group_id},match(4)))
 assertLarkApiData('groupDelete','Both tasks now ungrouped and retained',await sql`SELECT task_id,group_id FROM feishu_admin.task_list_item WHERE list_id=${li} ORDER BY position`,
  [{task_id:two.id,group_id:null},{task_id:one.id,group_id:null}])
 ok(await request(a,'listTaskRemove',{list_id,task_id:one.task_id},match(5)))
 const bindings=await sql`SELECT t.public_id AS task_id,l.public_id AS list_id FROM feishu_admin.task_item t JOIN feishu_admin.task_list_item item ON item.task_id=t.id JOIN feishu_admin.task_list l ON l.id=item.list_id WHERE t.tenant_id=${a.t} AND t.deleted_at IS NULL ORDER BY t.id`
 const edges=await sql`SELECT public_id FROM feishu_admin.task_dependency WHERE list_id=${li}`
 assertLarkApiData('listTaskRemove','Remove scoped edges only, keep both tasks and second list', {bindings,edges},
 {bindings:[{task_id:one.task_id,list_id:other.id},{task_id:two.task_id,list_id}],edges:[]})
},30000)


it('AC-TASK-LIST-CURSOR: authorized count, joined/created/archive categories, literal search, actor and ACL bound cursor',async()=>{
 const a=await f.actor(),peer=await f.actor(a.t),sql=f.database.admin,empty={items:[],next_cursor:'',total_visible:0}
 expect(ok(await request(peer,'listList'))).toEqual(empty)
 const own=await create(peer,'成员'),first=await create(a,'第一项_100%'),second=await create(a,'第二项'),other=await create(a,'内部')
 const li=await grant(a,first,peer)
 await grant(a,second,peer)
 const role=await mysqlRole()
 try {
  await role.query('SET @mokelay_app_tenant_id=?,@mokelay_app_member_id=?',[peer.t,peer.m])
  expect(await role.call('read_task_list_facts',[own.id])).toMatchObject([{actor_owner:'1'}])
  expect(await role.call('read_task_list_facts',[first.id])).toMatchObject([{actor_viewer:'1'}])
  expect((await role.call('read_visible_task_lists',['0'])).map(x=>x.public_id)).toEqual([own.id,first.id,second.id])
 }finally{await role.close()}
 const all=ok(await request(peer,'listList'))
 expect(all.items.map((x:any)=>x.id)).toEqual([own.id,first.id,second.id])
 const ids=await sql`SELECT l.public_id FROM feishu_admin.task_list l LEFT JOIN feishu_admin.task_grant g ON g.list_id=l.id AND g.revoked_at IS NULL
   WHERE l.tenant_id=${a.t} AND (l.owner_member_id=${peer.m} OR g.subject_member_id=${peer.m}) ORDER BY l.id`
 assertLarkApiData('listList','Count and IDs match current ownership and live grants; hidden list excluded',
   {ids:all.items.map((x:any)=>x.id),visible:all.total_visible},{ids:ids.map((x:any)=>x.public_id),visible:ids.length})
 expect(ok(await request(peer,'listList',{category:'created'}))).toMatchObject({items:[{id:own.id}],total_visible:1})
 expect(ok(await request(peer,'listList',{search:'_100%'}))).toMatchObject({items:[{id:first.id}],total_visible:1})
 const query={limit:1,category:'joined'}
 const page=ok(await request(peer,'listList',query)),cursor=page.next_cursor
 expect(page).toMatchObject({total_visible:2,items:[{id:first.id,capabilities:{can_read:true,can_edit:false}}]})
 expect(cursor).toBeTruthy()
 expect(ok(await request(peer,'listList',{...query,cursor}))).toMatchObject({total_visible:2,next_cursor:'',items:[{id:second.id}]})
 for (const [p,params] of [[a,{...query,cursor}],[peer,{...query,cursor:cursor+'x'}],[peer,{...query,limit:5,cursor}]] as const)
   denied(await request(p,'listList',params),'CURSOR_STALE')
 await sql`UPDATE feishu_admin.task_grant SET revoked_at=UTC_TIMESTAMP() WHERE list_id=${li}`
 denied(await request(peer,'listList',{...query,cursor}),'CURSOR_STALE')
 denied(await request(peer,'listGet',{list_id:first.id}),'LIST_UNAVAILABLE')
 ok(await request(a,'listArchive',{list_id:second.id},match(1)))
 expect(ok(await request(peer,'listList',{category:'joined'}))).toEqual(empty)
 expect(ok(await request(peer,'listList',{category:'archived'}))).toMatchObject({items:[{id:second.id,archived:true}],total_visible:1})
 denied(await request(peer,'listGet',{list_id:other.id}),'LIST_UNAVAILABLE')
},30000)


it('AC-TASK-LIST-TENANT: recheck both tenants on a committed external editor grant and on replay',async()=>{
 const a=await f.actor(),b=await f.actor(),l=await create(a),sql=f.database.admin
 const li=await grant(a,l,b,'editor'),obj={list_id:l.id}
 expect(ok(await request(b,'listGet',obj))).toMatchObject({owner:l.owner,capabilities:{can_edit:true,can_delete:false}})
 const patch={...obj,name:'协作'},key=match(1)
 expect(ok(await request(b,'listUpdate',patch,key))).toMatchObject({name:patch.name,version:2})
 assertLarkApiData('listUpdate','External actor identity retained in owner partition',await sql`SELECT actor_tenant_id,actor_member_id,tenant_id FROM feishu_admin.task_activity WHERE list_id=${li} AND action='listUpdate'`,
 [{actor_tenant_id:b.t,actor_member_id:b.m,tenant_id:a.t}])
 for(const tenant of [b.t,a.t]){
  await sql`INSERT INTO feishu_admin.task_policy(tenant_id,public_id,external_allowed) VALUES(${tenant},${randomUUID()},0) ON DUPLICATE KEY UPDATE external_allowed=0`
  denied(await request(b,'listGet',obj),'LIST_UNAVAILABLE')
  denied(await request(b,'listUpdate',patch,key),'LIST_UNAVAILABLE')
  expect(ok(await request(b,'listList'))).toEqual({items:[],total_visible:0,next_cursor:''})
  await sql`UPDATE feishu_admin.task_policy SET external_allowed=1 WHERE tenant_id=${tenant}`
 }
 expect(ok(await request(b,'listGet',obj))).toMatchObject({name:patch.name,version:2})
},30000)

it('AC-TASK-LIST-CAS: serialize concurrent writers and roll back a failed outbox append',async()=>{
 const a=await f.actor(),l=await create(a),sql=f.database.admin,obj={list_id:l.id}
 const race=await Promise.all(['a','b'].map(name=>request(a,'listUpdate',{...obj,name},match(1))))
 expect(race.filter(r=>r.ok)).toHaveLength(1)
 denied(race.find(r=>!r.ok),'VERSION_CONFLICT')
 const key=match(2)
 await sql.unsafe("CREATE TRIGGER test_lists_failure BEFORE INSERT ON outbox_event FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='TEST_ROLLBACK'")
 try {expect(await request(a,'listArchive',obj,key)).toMatchObject({ok:false})}
 finally {await sql.unsafe('DROP TRIGGER test_lists_failure')}
 const rows=await sql`SELECT row_version,archived_at,name FROM feishu_admin.task_list WHERE public_id=${l.id}`
 const receipt=await sql`SELECT id FROM feishu_admin.task_idempotency WHERE actor_member_id=${a.m} AND request_key=${key.key}`
 assertLarkApiData('listArchive','Failed outbox trip rolled back business row and receipt',{rows,receipt},
 {rows:[{row_version:'2',archived_at:null,name:race.find(r=>r.ok).data.name}],receipt:[]})
 expect(ok(await request(a,'listArchive',obj,key))).toMatchObject({version:3,replayed:false})
},30000)


import { mysqlRole } from '../helpers/lark-mysql-role'
import { randomUUID } from 'node:crypto'
import { it, expect } from 'vitest'
import { tasksFixture, type TasksActor } from '../helpers/tasks-fixture'
import { assertLarkApiData } from '../helpers/lark-evidence'

const f=tasksFixture(['taskGet','taskCreate','subtaskCreate','taskUpdate','taskDelete','taskRestore','taskComplete','taskReopen','parentSet','taskList','trashList','assignmentSet','followerSet','scheduleUpdate','milestoneSet'])
const success=(v:any)=>{expect(v,JSON.stringify(v)).toMatchObject({ok:true});return v.data}
const error=(v:any,code:string)=>expect(v,JSON.stringify(v)).toMatchObject({ok:false,error:{code}})
const match=(version:number)=>({ifMatch:'"'+version+'"'})
async function actor(user:TasksActor) {
  const [row]=await f.database.admin`SELECT t.public_id AS tenant_id,m.public_id AS member_id FROM feishu_admin.tenant t JOIN feishu_admin.member m ON t.id=m.tenant_id WHERE m.id=${user.m}`
  return row!
}
async function seed(a:TasksActor) {
  const task_id=randomUUID()
  const [row]=await f.database.admin`INSERT INTO feishu_admin.task_item(tenant_id,creator_tenant_id,creator_member_id,public_id,title,description_ast)
    VALUES(${a.t},${a.t},${a.m},${task_id},'Secret','[]') RETURNING id`
  return {id:String(row!.id),task_id}
}
it('taskGet / creator-only task has no implicit tenant or external grants',async()=>{
  const a=await f.actor(),peer=await f.actor(a.t),foreign=await f.actor()
  const {id,task_id}=await seed(a)
  const item=success(await f.request(a,'taskGet',{task_id}))
  const creator=await actor(a)
  assertLarkApiData('taskGet','task.id, title, actor and capabilities match protected DB source',item,
    {id:task_id,title:'Secret',owner_tenant_id:creator.tenant_id,description:[],creator,
    state:'open',completion_mode:'any',assignees:[],followers:[],list_ids:[],subtask_ids:[],schedule:{kind:'none',timezone:'Asia/Singapore'},
    schedule_version:1,milestone:false,version:1,capabilities:{can_read:true,can_comment:true,can_edit:true,can_share:true,can_complete:true,can_delete:true}})
  for(const actor of [peer,foreign])error(await f.request(actor,'taskGet',{task_id}),'TASK_UNAVAILABLE')
  await f.database.admin`INSERT INTO feishu_admin.task_follower(tenant_id,task_id,public_id,follower_tenant_id,follower_member_id) VALUES(${a.t},${id},${randomUUID()},${peer.t},${peer.m})`
  const mysql=await mysqlRole()
  try{
    await mysql.query("SET @mokelay_app_tenant_id=?,@mokelay_app_member_id=?",[peer.t,peer.m])
    const acl=await mysql.call('read_task_visibility_facts',[task_id])
    expect(acl).toMatchObject([{actor_follower:'1'}])
    const users=await f.database.admin`SELECT a.tenant_id,a.task_id,m.id FROM feishu_admin.task_item t JOIN (SELECT tenant_id,task_id,assignee_tenant_id AS party_tenant,assignee_member_id AS party_member,'assignee' AS kind
       FROM feishu_admin.task_assignment WHERE revoked_at IS NULL
       UNION ALL
       SELECT tenant_id,task_id,follower_tenant_id,follower_member_id,'follower'
       FROM feishu_admin.task_follower WHERE revoked_at IS NULL) a ON a.tenant_id=t.tenant_id AND a.task_id=t.id
 JOIN feishu_admin.member m ON m.tenant_id=a.party_tenant AND m.id=a.party_member JOIN feishu_admin.tenant src ON src.id=m.tenant_id
 WHERE t.public_id=${task_id} AND t.deleted_at IS NULL`
    expect(users).toHaveLength(1)
    const facts=await mysql.call('read_task_participant_facts',[task_id])
    expect(facts).toMatchObject([{kind:'follower',member_id:peer.m,account_status:'active'}])
  } finally{await mysql.close()}
  expect(success(await f.request(peer,'taskGet',{task_id}))).toMatchObject({id:task_id,followers:[await actor(peer)],capabilities:{can_edit:false,can_delete:false}})
  await f.database.admin`UPDATE feishu_admin.task_follower SET revoked_at=now() WHERE task_id=${id}`
  error(await f.request(peer,'taskGet',{task_id}),'TASK_UNAVAILABLE')
},40000)

it('taskCreate / subtaskCreate / exact assignment and independent visibility, idempotent writes',async()=>{
 const a=await f.actor(),b=await f.actor(a.t)
 const payload={title:'  星轨  ',description:[{type:'paragraph',text:'目标'}],completion_mode:'all',
    schedule:{kind:'date',timezone:'Asia/Shanghai',due_date:'2026-12-25'}}
 const key=randomUUID()
 const created=success(await f.request(a,'taskCreate',payload,{key}))
 const task_id=created.id
 expect(created).toMatchObject({title:'星轨',version:1,description:payload.description,schedule:payload.schedule,
   completion_mode:'all',assignees:[{identity:await actor(a),completed:false}]})
 expect(success(await f.request(a,'taskCreate',payload,{key}))).toEqual(created)
 error(await f.request(a,'taskCreate',{...payload,title:'other'},{key}),'IDEMPOTENCY_CONFLICT')
 const rows=await f.database.admin`SELECT t.title,t.description_ast,t.completion_mode,t.schedule_kind,t.timezone,t.row_version,
    s.assignee_tenant_id,s.assignee_member_id,r.action FROM feishu_admin.task_item t
    JOIN feishu_admin.task_assignment s ON s.task_id=t.id JOIN feishu_admin.task_activity r ON r.task_id=t.id WHERE t.public_id=${task_id}`
 assertLarkApiData('taskCreate','exactly one task, assignment, activity after duplicate and conflicting submissions',rows,[{
   title:'星轨',description_ast:payload.description,completion_mode:'all',schedule_kind:'date',timezone:'Asia/Shanghai',
   row_version:'1',assignee_tenant_id:a.t,assignee_member_id:a.m,action:'taskCreate'}])
 const child=success(await f.request(a,'subtaskCreate',{task_id,title:'child',assignees:[]},match(1)))
 expect(child).toMatchObject({parent_id:task_id,version:1,title:'child',assignees:[]})
 expect(success(await f.request(a,'taskGet',{task_id})).subtask_ids).toEqual([child.id])
 error(await f.request(b,'taskGet',{task_id:child.id}),'TASK_UNAVAILABLE')
 const attached=await f.database.admin`SELECT c.public_id AS id,t.public_id AS parent_id,c.row_version,s.id AS assignment
  FROM feishu_admin.task_item c JOIN feishu_admin.task_item t ON c.parent_id=t.id LEFT JOIN feishu_admin.task_assignment s ON c.id=s.task_id WHERE t.public_id=${task_id}`
 assertLarkApiData('subtaskCreate','independent unassigned child with the exact parent row',attached,[{id:child.id,parent_id:task_id,row_version:'1',assignment:null}])
},45000)

it('taskUpdate / atomic CAS, actor audit and outbox, field omission and empty description',async()=>{
  const a=await f.actor(),peer=await f.actor(a.t)
  const created=success(await f.request(a,'taskCreate',{title:'before',description:[{type:'paragraph',text:'before'}]}))
  const task_id=created.id
  error(await f.request(peer,'taskUpdate',{task_id,title:'unauthorized'},match(1)),'TASK_UNAVAILABLE')
  const collisions=await Promise.all(['one','two'].map(title=>f.request(a,'taskUpdate',{task_id,title},match(1))))
  const winning=collisions.filter(x=>x.ok),losing=collisions.filter(x=>!x.ok)
  expect(winning,JSON.stringify(collisions)).toHaveLength(1)
  expect(losing).toHaveLength(1)
  error(losing[0],'VERSION_CONFLICT')
  const winner=success(winning[0])
  expect(winner.description).toEqual(created.description)
  const key=randomUUID(),payload={task_id,description:[]}
  const result=success(await f.request(a,'taskUpdate',payload,{...match(2),key}))
  expect(result).toEqual({...winner,version:3,description:[]})
  expect(success(await f.request(a,'taskUpdate',payload,{...match(2),key}))).toEqual(result)
  const rows=await f.database.admin`SELECT t.title,t.description_ast,t.row_version,r.actor_member_id,r.action,
    a.actor_member_id AS audit,o.event_type FROM feishu_admin.task_item t JOIN feishu_admin.task_activity r ON t.id=r.task_id
    JOIN feishu_admin.audit_event a ON a.object_key=r.public_id JOIN feishu_admin.outbox_event o ON o.aggregate_key=r.public_id
    WHERE t.public_id=${task_id} AND r.action='taskUpdate' ORDER BY r.id`
  assertLarkApiData('taskUpdate','two committed versions and exactly matching actor audit and outbox rows',rows,
    [1,2].map(()=>({title:winner.title,description_ast:[],row_version:'3',actor_member_id:a.m,action:'taskUpdate',audit:a.m,event_type:'tasks.changed'})))
},45000)

it('taskComplete / taskReopen / all assignments, whole-task and per-person completion',async()=>{
  const a=await f.actor(),peer=await f.actor(a.t)
  const ids=await Promise.all([actor(a),actor(peer)])
  const created=success(await f.request(a,'taskCreate',{title:'Complete',assignees:[...ids,ids[0]],completion_mode:'all'}))
  const task_id=created.id
  expect(created.assignees.map((row:any)=>row.identity)).toEqual(ids)
  const first=success(await f.request(a,'taskComplete',{task_id,scope:'self'},match(1)))
  expect(first).toMatchObject({state:'open',version:2,assignees:[{completed:true},{completed:false}]})
  const key=randomUUID(),args={task_id,scope:'self'},opts={...match(2),key}
  const second=success(await f.request(peer,'taskComplete',args,opts))
  const [stored]=await f.database.admin`SELECT id FROM feishu_admin.task_item WHERE public_id=${task_id}`
  const client=await mysqlRole()
  try{
    await client.query("SET @mokelay_app_tenant_id=?,@mokelay_app_member_id=?",[a.t,a.m])
    const people=await client.call('read_task_participant_facts',[task_id])
    expect(people).toHaveLength(2)
    await client.query("SET @mokelay_app_tenant_id=?,@mokelay_app_member_id=?",[peer.t,peer.m])
    expect(await client.call('read_task_participant_facts',[task_id])).toHaveLength(2)
    const facts=await client.call('read_web_task_assignment_facts',[stored!.id])
    expect(facts).toMatchObject([a,peer].map(u=>({assignee_member_id:u.m,member_deleted:0,member_account_status:'active',account_status:'active',completed_at:expect.any(Date)})))
  } finally{await client.close()}
  expect(second).toMatchObject({state:'completed',version:3,assignees:[{completed:true},{completed:true}]})
  expect(success(await f.request(peer,'taskComplete',args,opts))).toEqual(second)
  async function readState() {
    return f.database.admin`SELECT t.state,t.row_version,DATE_FORMAT(t.completed_at,'%Y-%m-%dT%H:%i:%s.%fZ') AS at,s.assignee_member_id AS member_id,
        DATE_FORMAT(s.completed_at,'%Y-%m-%dT%H:%i:%s.%fZ') AS completed_at
      FROM feishu_admin.task_item t JOIN feishu_admin.task_assignment s ON t.id=s.task_id
      WHERE t.public_id=${task_id} ORDER BY s.id`
  }
  assertLarkApiData('taskComplete','assignment completions exactly match the committed aggregate timestamp',await readState(),
    [a,peer].map((u,i)=>({member_id:u.m,state:'completed',row_version:'3',at:second.completed_at,completed_at:second.assignees[i].completed_at})))
  const reopened=success(await f.request(a,'taskReopen',{task_id},match(3)))
  expect(reopened).toMatchObject({version:4,state:'open',assignees:[{completed:false},{completed:false}]})
  assertLarkApiData('taskReopen','all personal completion flags cleared together with aggregate state',await readState(),
    [a,peer].map(u=>({member_id:u.m,state:'open',row_version:'4',at:null,completed_at:null})))
  error(await f.request(a,'taskReopen',{task_id},match(4)),'VERSION_CONFLICT')
  const done=success(await f.request(a,'taskComplete',{task_id,scope:'whole'},match(4)))
  expect(done).toMatchObject({version:5,state:'completed',assignees:[{completed:false},{completed:false}]})
  const events=await f.database.admin`SELECT r.actor_member_id FROM feishu_admin.task_activity r JOIN feishu_admin.task_item t ON t.id=r.task_id
    WHERE t.public_id=${task_id} AND r.action='task.completed' ORDER BY r.id`
  expect(events).toEqual([{actor_member_id:peer.m},{actor_member_id:a.m}])
},45000)

it('parentSet / taskDelete / taskRestore / detachment, owner and recovery window',async()=>{
  const a=await f.actor(),peer=await f.actor(a.t)
  const parent=success(await f.request(a,'taskCreate',{title:'parent',assignees:[await actor(peer)]}))
  const child=success(await f.request(a,'taskCreate',{title:'child'}))
  const task_id=parent.id
  const attached=success(await f.request(a,'parentSet',{task_id:child.id,parent_id:task_id},match(1)))
  expect(attached).toMatchObject({parent_id:task_id,version:2})
  error(await f.request(a,'parentSet',{task_id,parent_id:child.id},match(1)),'HIERARCHY_CYCLE')
  const state=()=>f.database.admin`SELECT t.title,t.row_version,t.deleted_at IS NOT NULL AS deleted,p.public_id AS parent
    FROM feishu_admin.task_item t LEFT JOIN feishu_admin.task_item p ON t.parent_id=p.id WHERE t.tenant_id=${a.t} ORDER BY t.id`
  const parentData={title:'parent',row_version:'1',deleted:false,parent:null}
  const childData={title:'child',row_version:'2',deleted:false,parent:task_id}
  assertLarkApiData('parentSet','cycle attempt leaves both rows unchanged after successful relation',await state(),[parentData,childData])
  error(await f.request(peer,'taskDelete',{task_id},match(1)),'CREATOR_REQUIRED')
  const key=randomUUID(),opts={...match(1),key}
  expect(success(await f.request(a,'taskDelete',{task_id},opts))).toEqual({id:task_id,version:2,replayed:false})
  expect(success(await f.request(a,'taskDelete',{task_id},opts))).toEqual({id:task_id,version:2,replayed:true})
  error(await f.request(a,'taskGet',{task_id}),'TASK_UNAVAILABLE')
  const detached={...childData,parent:null,row_version:'3'}
  assertLarkApiData('taskDelete','soft deletion detaches the live child exactly once',await state(),
    [{...parentData,deleted:true,row_version:'2'},detached])
  expect(success(await f.request(a,'taskRestore',{task_id},match(2)))).toEqual({id:task_id,version:3,replayed:false})
  assertLarkApiData('taskRestore','restore does not resurrect previous hierarchy',await state(),[{...parentData,row_version:'3'},detached])
  success(await f.request(a,'taskDelete',{task_id},match(3)))
  await f.database.admin`UPDATE feishu_admin.task_item SET deleted_at=now()-interval 31 day WHERE public_id=${task_id}`
  error(await f.request(a,'taskRestore',{task_id},match(4)),'RESTORE_EXPIRED')
},45000)

it('taskList / trashList / filter visible rows before count, stale cursor denied, creator-only restore',async()=>{
 const a=await f.actor(),other=await f.actor(a.t),foreign=await f.actor()
 const one=success(await f.request(a,'taskCreate',{title:'filter old'}))
 const two=success(await f.request(a,'taskCreate',{title:'filter new'}))
 const excluded=success(await f.request(other,'taskCreate',{title:'filter hidden'}))
 await seed(foreign)
 const query={search:'filter',sort:'created_desc',limit:1}
 const first=success(await f.request(a,'taskList',query))
 expect(first.next_cursor).toBeTruthy()
 expect(first.items).toEqual([two])
 const second=success(await f.request(a,'taskList',{...query,cursor:first.next_cursor}))
 expect(second).toEqual({items:[one],next_cursor:'',total_visible:2})
 const mine=await f.database.admin`SELECT public_id FROM feishu_admin.task_item WHERE tenant_id=${a.t} AND creator_member_id=${a.m} AND deleted_at IS NULL ORDER BY created_at DESC,id DESC`
 assertLarkApiData('taskList','authorized count and exact results across both signed pages',{count:first.total_visible,ids:[...first.items,...second.items].map(x=>x.id)},{count:mine.length,ids:mine.map(x=>x.public_id)})
 error(await f.request(a,'taskList',{...query,status:'open',cursor:first.next_cursor}),'CURSOR_STALE')
 expect(success(await f.request(other,'taskList',query)).items).toEqual([excluded])
 success(await f.request(a,'taskDelete',{task_id:one.id},match(1)))
 error(await f.request(a,'taskList',{...query,cursor:first.next_cursor}),'CURSOR_STALE')
 const trash=success(await f.request(a,'trashList'))
 const deleted=await f.database.admin`SELECT public_id FROM feishu_admin.task_item WHERE tenant_id=${a.t} AND creator_member_id=${a.m} AND deleted_at IS NOT NULL`
 assertLarkApiData('trashList','creator sees only own unexpired soft-deleted rows',trash.items.map((x:any)=>x.id),deleted.map(x=>x.public_id))
 expect(trash.total_visible).toBe(1)
 expect(success(await f.request(other,'trashList'))).toEqual({items:[],total_visible:0,next_cursor:''})
},45000)

it('assignmentSet / followerSet / distinct actors, retained personal completion and authority removal',async()=>{
 const a=await f.actor(),peer=await f.actor(a.t),nobody=await f.actor(a.t)
 const created=success(await f.request(a,'taskCreate',{title:'collective'}))
 const task_id=created.id
 const peer_id=await actor(peer)
 const added=success(await f.request(a,'assignmentSet',{task_id,completion_mode:'all',assignees:[await actor(a),peer_id,peer_id]},match(1)))
 expect(added).toMatchObject({version:2,completion_mode:'all',assignees:[{identity:await actor(a)},{identity:peer_id}]})
 const assigned=await f.database.admin`SELECT s.assignee_member_id,t.completion_mode,s.revoked_at,t.row_version
     FROM feishu_admin.task_item t JOIN feishu_admin.task_assignment s ON t.id=s.task_id WHERE t.public_id=${task_id} ORDER BY s.id`
 assertLarkApiData('assignmentSet','duplicate targets collapse, assignment set stored against exact task version',assigned,
   [a,peer].map(u=>({assignee_member_id:u.m,completion_mode:'all',revoked_at:null,row_version:'2'})))
 error(await f.request(nobody,'followerSet',{task_id,following:true}),'TASK_UNAVAILABLE')
 const key=randomUUID()
 const follow=success(await f.request(peer,'followerSet',{task_id,following:true},{key}))
 expect(follow).toEqual({id:task_id,version:3,replayed:false})
 expect(success(await f.request(peer,'followerSet',{task_id,following:true},{key}))).toEqual({...follow,replayed:true})
 const first=success(await f.request(a,'taskComplete',{task_id,scope:'self'},match(3)))
 expect(first.state).toBe('open')
 const reduced=success(await f.request(a,'assignmentSet',{task_id,completion_mode:'any',assignees:[await actor(a)]},match(4)))
 expect(reduced).toMatchObject({version:5,state:'completed',assignees:[{completed:true}],followers:[peer_id]})
 expect(success(await f.request(peer,'taskGet',{task_id})).capabilities.can_edit).toBe(false)
 expect(success(await f.request(peer,'followerSet',{task_id,following:false}))).toEqual({id:task_id,version:6,replayed:false})
 error(await f.request(peer,'taskGet',{task_id}),'TASK_UNAVAILABLE')
 const history=await f.database.admin`SELECT t.row_version,f.follower_member_id,f.revoked_at IS NOT NULL AS removed,a.revoked_at IS NOT NULL AS unassigned
   FROM feishu_admin.task_item t JOIN feishu_admin.task_follower f ON f.task_id=t.id
   JOIN feishu_admin.task_assignment a ON a.task_id=t.id AND a.assignee_member_id=f.follower_member_id WHERE t.public_id=${task_id}`
 assertLarkApiData('followerSet','actor-bound follow and revocation do not preserve assignment grants',history,
     [{row_version:'6',follower_member_id:peer.m,removed:true,unassigned:true}])
},45000)

it('scheduleUpdate / milestoneSet / reject malformed windows and expire reminders in the same commit',async()=>{
 const a=await f.actor()
 const created=success(await f.request(a,'taskCreate',{title:'milestone'}))
 const task_id=created.id
 error(await f.request(a,'milestoneSet',{task_id,milestone:true},match(1)),'INVALID_SCHEDULE')
 const schedule={kind:'time',timezone:'Asia/Shanghai',start_at:'2099-12-01T08:00:00Z',due_at:'2099-12-01T10:00:00Z'}
 error(await f.request(a,'scheduleUpdate',{task_id,schedule:{...schedule,start_at:'2099-12-01T11:00:00Z'}},match(1)),'INVALID_SCHEDULE')
 const edited=success(await f.request(a,'scheduleUpdate',{task_id,schedule},match(1)))
 expect(edited).toMatchObject({version:2,schedule_version:2,schedule:{kind:'time',timezone:'Asia/Shanghai'}})
 const milestone=success(await f.request(a,'milestoneSet',{task_id,milestone:true},match(2)))
 expect(milestone).toMatchObject({milestone:true,version:3,schedule:edited.schedule,schedule_version:2})
 const rows=await f.database.admin`SELECT row_version,schedule_version,milestone,DATE_FORMAT(due_at,'%Y-%m-%dT%H:%i:%sZ') AS due_at FROM feishu_admin.task_item WHERE public_id=${task_id}`
 assertLarkApiData('milestoneSet','flag advances row version independently of the schedule version and due date',rows,
   [{row_version:'3',schedule_version:'2',milestone:true,due_at:schedule.due_at}])
 const past={kind:'time',timezone:'Asia/Shanghai',due_at:'2000-01-01T10:00:00Z'}
 success(await f.request(a,'scheduleUpdate',{task_id,schedule:past},match(3)))
 const reminders=await f.database.admin`SELECT t.row_version,t.schedule_version,r.schedule_version AS old,r.state,r.recipient_member_id,
    DATE_FORMAT(r.fire_at,'%Y-%m-%dT%H:%i:%sZ') AS fire_at FROM feishu_admin.task_item t JOIN feishu_admin.task_reminder r ON t.id=r.task_id WHERE t.public_id=${task_id}`
 assertLarkApiData('scheduleUpdate','one previous reminder cancelled, never backfill the past',reminders,[{
    row_version:'4',schedule_version:'3',old:'2',state:'cancelled',recipient_member_id:a.m,fire_at:'2099-12-01T09:30:00Z'}])
},45000)


import { randomUUID } from 'node:crypto'
import { it, expect } from 'vitest'
import { tasksFixture } from '../helpers/tasks-fixture'
import { assertLarkApiData } from '../helpers/lark-evidence'

const f=tasksFixture(['taskHistory','activityList','taskCreate','taskUpdate','listCreate'])
const success=(v:any)=>{expect(v,JSON.stringify(v)).toMatchObject({ok:true});return v.data}
const error=(v:any,code:string)=>expect(v,JSON.stringify(v)).toMatchObject({ok:false,error:{code}})

it('taskHistory / activityList / exact actor, order, visible count and revocation across tasks and lists',async()=>{
  const a=await f.actor(),other=await f.actor(a.t)
  const list=success(await f.request(a,'listCreate',{name:'Confidential'}))
  const created=success(await f.request(a,'taskCreate',{title:'Secret'}))
  const task_id=created.id
  success(await f.request(a,'taskUpdate',{task_id,title:'Confidential'},{ifMatch:'"1"'}))
  const hidden=success(await f.request(other,'taskCreate',{title:'Hidden'}))
  const rows=await f.database.admin`SELECT h.public_id AS id,h.action,m.public_id AS member_id,t.public_id AS tenant_id,
    DATE_FORMAT(h.created_at,'%Y-%m-%dT%H:%i:%s.%fZ') AS occurred_at,s.public_id AS task_id,l.public_id AS list_id
    FROM feishu_admin.task_activity h JOIN feishu_admin.member m ON m.id=h.actor_member_id
    JOIN feishu_admin.tenant t ON t.id=h.actor_tenant_id LEFT JOIN feishu_admin.task_item s ON s.id=h.task_id
    LEFT JOIN feishu_admin.task_list l ON l.id=h.list_id WHERE h.tenant_id=${a.t} AND h.actor_member_id=${a.m}
    ORDER BY h.created_at DESC,h.id DESC`
  const expected=rows.map(r=>({id:r.id,action:r.action,summary:r.action,actor:{tenant_id:r.tenant_id,member_id:r.member_id},
       occurred_at:r.occurred_at,...(r.task_id?{task_id:r.task_id}:{})}))
  expect(rows).toHaveLength(3)
  expect(rows[2]!.list_id).toBe(list.id)
  const first=success(await f.request(a,'taskHistory',{task_id,limit:1}))
  expect(first.total_visible).toBe(2)
  expect(first.next_cursor).toBeTruthy()
  const second=success(await f.request(a,'taskHistory',{task_id,cursor:first.next_cursor,limit:1}))
  assertLarkApiData('taskHistory','signed pages project exactly two authorized task activities, no list or audit changes',
     [...first.items,...second.items],expected.filter(x=>'task_id'in x))
  error(await f.request(other,'taskHistory',{task_id}),'TASK_UNAVAILABLE')
  error(await f.request(a,'taskHistory',{task_id:hidden.id}),'TASK_UNAVAILABLE')
  const all=success(await f.request(a,'activityList'))
  assertLarkApiData('activityList','all task and list activities match current ACL ordered by timestamp and event ID',all,
    {items:expected,total_visible:3,next_cursor:''})
  const [task]=await f.database.admin`SELECT id FROM feishu_admin.task_item WHERE public_id=${task_id}`
  await f.database.admin`INSERT INTO feishu_admin.task_follower(public_id,tenant_id,task_id,follower_tenant_id,follower_member_id)
    VALUES(${randomUUID()},${a.t},${task!.id},${other.t},${other.m})`
  const page=success(await f.request(other,'activityList',{limit:1}))
  expect(page.total_visible).toBe(3)
  await f.database.admin`UPDATE feishu_admin.task_follower SET revoked_at=now() WHERE task_id=${task!.id}`
  error(await f.request(other,'activityList',{limit:1,cursor:page.next_cursor}),'CURSOR_STALE')
  expect(success(await f.request(other,'activityList')).total_visible).toBe(1)
},60000)


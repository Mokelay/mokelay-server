import { randomUUID } from 'node:crypto'
import { expect, it } from 'vitest'
import { tasksFixture } from '../helpers/tasks-fixture'
import { grantMessengerAdmin } from '../helpers/messenger-admin'
import { assertLarkApiData } from '../helpers/lark-evidence'

const f=tasksFixture(['viewList','viewSave','viewDelete','sidebarSave','contextGet','listCreate','listDelete'])
const ok=(response:any)=>{expect(response,JSON.stringify(response)).toMatchObject({ok:true});return response.data}
const fails=(value:any,code:string)=>expect(value,JSON.stringify(value)).toMatchObject({ok:false,error:{code}})
const config={status:'all',sort:'due_asc',layout:'gantt',group_by:'custom',field_ids:[]}
const parse=(value:unknown)=>typeof value==='string'?JSON.parse(value):value

it('AC-TASK-CONTEXT-SWITCH · current tenant and member, policy and current MFA grant, no guessed identity',async()=>{
  const a=await f.actor(),sql=f.database.admin
  const [row]=await sql`SELECT t.public_id tenant_id,m.public_id member_id,COALESCE(p.row_version,1) version
    FROM feishu_admin.tenant t JOIN feishu_admin.member m ON m.tenant_id=t.id LEFT JOIN feishu_admin.task_policy p ON p.tenant_id=t.id WHERE m.id=${a.m}`
  const context=ok(await f.request(a,'contextGet'))
  expect(context).toMatchObject({can_manage_policy:false,service_adapter_ready:false,sidebar:[]})
  assertLarkApiData('contextGet','Only the current session member and tenant policy version',
      {...context.identity,version:String(context.policy_version)},row)
  const admin=await grantMessengerAdmin(f,a,'tasks.policy.manage')
  expect(ok(await f.request(admin,'contextGet')).can_manage_policy).toBe(true)
  await sql`UPDATE feishu_admin.admin_assignment SET revoked_at=now() WHERE member_id=${a.m}`
  const denied=await f.request(admin,'contextGet')
  fails(denied,'ADMIN_ACCESS_DENIED')
})

it('Tasks sidebar · owner validation, idempotency, private ordering, revoke references on the next read',async()=>{
  const a=await f.actor(),other=await f.actor(a.t),sql=f.database.admin
  const list=ok(await f.request(a,'listCreate',{name:'仅本人可见'}))
  const folders=[{name:'近期',list_ids:[list.id]},{name:'以后',list_ids:[]}]
  const key=randomUUID()
  fails(await f.request(other,'sidebarSave',{folders}),'FORBIDDEN')
  const first=ok(await f.request(a,'sidebarSave',{folders},{key}))
  expect(first).toMatchObject({version:1,replayed:false})
  expect(ok(await f.request(a,'sidebarSave',{folders},{key}))).toEqual({...first,replayed:true})
  fails(await f.request(a,'sidebarSave',{folders:[]},{key}),'IDEMPOTENCY_CONFLICT')
  const rows=await sql`SELECT public_id,viewer_member_id,configuration,row_version FROM feishu_admin.task_sidebar WHERE tenant_id=${a.t}`
  assertLarkApiData('sidebarSave','One private ordered folder set, no copy for a denied peer',
    rows.map(x=>({...x,configuration:parse(x.configuration)})),[{public_id:first.id,viewer_member_id:a.m,configuration:folders,row_version:'1'}])
  expect(ok(await f.request(a,'contextGet')).sidebar).toEqual(folders)
  expect(ok(await f.request(other,'contextGet')).sidebar).toEqual([])
  ok(await f.request(a,'listDelete',{list_id:list.id},{ifMatch:'"1"'}))
  expect(ok(await f.request(a,'contextGet')).sidebar).toEqual(folders.map(x=>({...x,list_ids:[]})))
  fails(await f.request(a,'sidebarSave',{folders},{key}),'FORBIDDEN')
  expect(ok(await f.request(a,'sidebarSave',{folders:[]}))).toMatchObject({version:2,id:first.id})
})

it('Tasks private views · signed paging, cross-account rejection, stale delete, rollback and replay',async()=>{
  const a=await f.actor(),peer=await f.actor(a.t),foreign=await f.actor(),sql=f.database.admin
  const input={name:'交付',configuration:config},key=randomUUID()
  const first=ok(await f.request(a,'viewSave',input,{key}))
  expect(first).toEqual({...input,id:expect.any(String),version:1})
  expect(ok(await f.request(a,'viewSave',input,{key}))).toEqual(first)
  fails(await f.request(a,'viewSave',{...input,name:'冲突'},{key}),'IDEMPOTENCY_CONFLICT')
  const [saved]=await sql`SELECT public_id,name,layout,configuration,viewer_member_id,row_version FROM feishu_admin.task_view WHERE public_id=${first.id}`
  assertLarkApiData('viewSave','Stored viewer, whitelisted configuration, layout and version',
      {...saved,configuration:parse(saved!.configuration)},{public_id:first.id,...input,layout:config.layout,viewer_member_id:a.m,row_version:'1'})
  const second=ok(await f.request(a,'viewSave',{...input,name:'预览'}))
  const page=ok(await f.request(a,'viewList',{limit:1}))
  expect(page).toMatchObject({items:[first],total_visible:2})
  expect(page.next_cursor).not.toBe('')
  expect(ok(await f.request(a,'viewList',{limit:1,cursor:page.next_cursor}))).toEqual({items:[second],total_visible:2,next_cursor:''})
  const visible=ok(await f.request(a,'viewList'))
  const rows=await sql`SELECT public_id FROM feishu_admin.task_view WHERE viewer_member_id=${a.m} ORDER BY id`
  assertLarkApiData('viewList','Only owned view IDs in stable order',visible.items.map((x:any)=>x.id),rows.map(x=>x.public_id))
  for(const x of [foreign,peer]){
    expect(ok(await f.request(x,'viewList')).total_visible).toBe(0)
    fails(await f.request(x,'viewSave',{...input,id:first.id}),'FORBIDDEN')
    fails(await f.request(x,'viewDelete',{view_id:first.id},{ifMatch:'"1"'}),'FORBIDDEN')
    fails(await f.request(x,'viewList',{limit:1,cursor:page.next_cursor}),'CURSOR_STALE')
  }
  const next=ok(await f.request(a,'viewSave',{...input,id:first.id,name:'任务'}))
  expect(next).toEqual({...first,name:'任务',version:2})
  fails(await f.request(a,'viewList',{limit:1,cursor:page.next_cursor}),'CURSOR_STALE')
  fails(await f.request(a,'viewDelete',{view_id:first.id},{ifMatch:'"1"'}),'VERSION_CONFLICT')
  const options={ifMatch:'"2"',key:randomUUID()}
  const remove=()=>f.request(a,'viewDelete',{view_id:first.id},options)
  expect(ok(await remove())).toEqual({id:first.id,version:3,replayed:false})
  expect(ok(await remove())).toEqual({id:first.id,version:3,replayed:true})
  assertLarkApiData('viewDelete','CAS removes the requested row only and leaves a single committed receipt',
    await sql`SELECT public_id,(SELECT count(*) FROM feishu_admin.task_idempotency WHERE actor_member_id=${a.m} AND operation_id='viewDelete') receipts FROM feishu_admin.task_view WHERE viewer_member_id=${a.m}`,
    [{public_id:second.id,receipts:'1'}])
})

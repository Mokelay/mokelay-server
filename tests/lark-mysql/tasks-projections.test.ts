import { it,expect } from 'vitest'
import { tasksFixture, type TasksActor } from '../helpers/tasks-fixture'
import { assertLarkApiData } from '../helpers/lark-evidence'

const f=tasksFixture(['taskCreate','taskComplete','taskReopen','statisticsGet','taskOverlayGet'])
const ok=(v:any)=>{expect(v,JSON.stringify(v)).toMatchObject({ok:true});return v.data}
const error=(v:any,code:string)=>expect(v,JSON.stringify(v)).toMatchObject({ok:false,error:{code}})
const timed=(due_at:string)=>({kind:'time',timezone:'UTC',due_at})
const day=(due_date:string)=>({kind:'date',timezone:'Asia/Shanghai',due_date})
async function create(actor:TasksActor,title:string,schedule?:object) {
 return ok(await f.request(actor,'taskCreate',{title,...(schedule?{schedule}:{})}))
}
it('AC-CAL-TASKS · one ACL projection, DST, date intervals, signed cursor and exclusive window end',async()=>{
 const a=await f.actor(),b=await f.actor(a.t),other=await f.actor()
 const query={start:'2026-03-08',end:'2026-03-09',timezone:'America/New_York'}
 const range={...day('2026-03-12'),start_date:'2026-03-01'}
 const first=await create(a,'跨日',range)
 const second=await create(a,'23:59',timed('2026-03-09T03:59:59Z'))
 const exactEnd=await create(a,'次日零点',timed('2026-03-09T04:00:00Z'))
 await create(a,'未排期')
 await create(b,'无授权',day(query.start))
 await create(other,'其他租户',day(query.start))
 const read=(extra:object={})=>f.request(a,'taskOverlayGet',{...query,...extra})
 const result=ok(await read())
 expect(result.total_visible).toBe(2)
 expect(result.items.map((x:any)=>x.id).sort()).toEqual([first.id,second.id].sort())
 const rows=await f.database.admin`SELECT public_id,title,state,row_version FROM feishu_admin.task_item WHERE creator_member_id=${a.m} AND
   ((schedule_kind='date' AND COALESCE(start_date,due_date)<'2026-03-09' AND due_date>='2026-03-08') OR
    (schedule_kind='time' AND COALESCE(start_at,due_at)<'2026-03-09 04:00:00' AND due_at>='2026-03-08 05:00:00')) ORDER BY public_id`
 assertLarkApiData('taskOverlayGet','Date overlap and exact 23-hour display day agree with the current visible MySQL schedules',
   result.items.map((x:any)=>({public_id:x.id,title:x.title,state:x.state,row_version:String(x.version)})).sort((x:any,y:any)=>x.public_id.localeCompare(y.public_id)),rows)
 for(const item of result.items) {
   expect(Object.keys(item).sort()).toEqual(['id','read_only','route','schedule','state','title','version'])
   expect(item).toMatchObject({read_only:true,route:'/tasks/task/'+item.id})
 }
 const page=ok(await read({limit:1}))
 expect(page.next_cursor).not.toBe('')
 expect(ok(await read({limit:1,cursor:page.next_cursor})).items).toEqual(result.items.slice(1))
 error(await read({limit:1,cursor:page.next_cursor,category:'all'}),'CURSOR_STALE')
 error(await read({timezone:'Invalid/Zone'}),'VALIDATION')
 error(await read({end:query.start}),'VALIDATION')
 error(await read({end:'2026-06-10'}),'RANGE_TOO_LARGE')
 expect(ok(await read({timezone:'UTC'})).items.map((x:any)=>x.id)).not.toContain(exactEnd.id)
 ok(await f.request(a,'taskComplete',{task_id:first.id,scope:'whole'},{ifMatch:'"1"'}))
 expect(ok(await read()).total_visible).toBe(1)
 expect(ok(await read({include_completed:true})).total_visible).toBe(2)
 error(await read({limit:1,cursor:page.next_cursor}),'CURSOR_STALE')
},60000)

it('Tasks statistics · zero denominator, private scope, multi-assignee distribution and completion reversal',async()=>{
 const a=await f.actor(),b=await f.actor(a.t),sql=f.database.admin
 const read=async(query:Record<string,unknown>={})=>ok(await f.request(a,'statisticsGet',query))
 expect(await read()).toMatchObject({total:0,completed:0,completion_rate:null,assignees:[],trend:[]})
 const identities=await sql`SELECT t.public_id tenant_id,m.public_id member_id FROM feishu_admin.tenant t JOIN feishu_admin.member m ON m.tenant_id=t.id WHERE t.id=${a.t} AND m.id IN (${a.m},${b.m}) ORDER BY m.id`
 const task=ok(await f.request(a,'taskCreate',{title:'两人协作',assignees:identities,schedule:day('2025-04-20')}))
 await create(a,'另一个任务',day('2025-03-20'))
 await create(b,'隐藏')
 const completed=ok(await f.request(a,'taskComplete',{task_id:task.id,scope:'whole'},{ifMatch:'"1"'}))
 const summary=await read()
 expect(summary).toMatchObject({total:2,overdue:1,completed:1,completion_rate:0.5,trend:[{completed:1}]})
 expect(summary.assignees.map((r:any)=>r.count).sort()).toEqual([1,2])
 const [counts]=await sql`SELECT count(*) total,sum(state='completed') completed,sum(state='open' AND due_date<current_date) overdue FROM feishu_admin.task_item WHERE creator_member_id=${a.m}`
 assertLarkApiData('statisticsGet','Aggregate authorized distinct task rows before distributing them to assignees',
    [summary.total,summary.completed,summary.overdue,summary.completion_rate],
    [Number(counts!.total),Number(counts!.completed),Number(counts!.overdue),Number(counts!.completed)/Number(counts!.total)])
 expect((await read({from:'2025-04-01',to:'2025-04-30'})).completion_rate).toBe(1)
 ok(await f.request(a,'taskReopen',{task_id:task.id},{ifMatch:'"'+completed.version+'"'}))
 expect(await read()).toMatchObject({completed:0,completion_rate:0,trend:[],overdue:2})
 error(await f.request(a,'statisticsGet',{from:'2026-04-02',to:'2026-04-01'}),'VALIDATION')
},60000)

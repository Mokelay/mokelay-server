import { randomUUID } from 'node:crypto'
import { expect,it } from 'vitest'
import { tasksFixture } from '../helpers/tasks-fixture'
import { assertLarkApiData } from '../helpers/lark-evidence'

const f=tasksFixture(['dependencyAdd','dependencyRemove','listCreate','listGet','taskCreate','taskUpdate','taskGet','schedulePreview','scheduleApply'])
const success=(v:any)=>{expect(v,JSON.stringify(v)).toMatchObject({ok:true});return v.data}
const error=(v:any,code:string)=>expect(v,JSON.stringify(v)).toMatchObject({ok:false,error:{code}})
const match=(version:number)=>({ifMatch:'"'+version+'"'})
const day=(n:number)=>({kind:'date',timezone:'Asia/Shanghai',due_date:'2099-01-'+String(n).padStart(2,'0')})
async function setup(){
 const a=await f.actor(),b=await f.actor(a.t)
 const list=success(await f.request(a,'listCreate',{name:'Graph'}))
 const list_id=list.id
 async function task(title:string,n:number) {
   return success(await f.request(a,'taskCreate',{title,schedule:day(n),list_ids:[list_id]}))
 }
 const first=await task('first',1),second=await task('second',2),third=await task('third',3)
 const edges=()=>f.database.admin`SELECT d.public_id AS id,l.row_version AS version,x.public_id AS predecessor_id,
   y.public_id AS successor_id,d.lag_days FROM feishu_admin.task_dependency d
   JOIN feishu_admin.task_item x ON x.id=d.predecessor_id JOIN feishu_admin.task_item y ON y.id=d.successor_id
   JOIN feishu_admin.task_list l ON l.id=d.list_id WHERE l.public_id=${list_id} ORDER BY d.id`
 const link=(x:string,y:string)=>({list_id,predecessor_id:x,successor_id:y})
 const current=()=>f.request(a,'listGet',{list_id}).then(success)
 const next=async()=>match((await current()).version)
 return {a,b,list_id,first,second,third,edges,link,current,next}
}
it('TC-TASK-DEPENDENCY-CYCLE / deny opposite paths, exact list grants and replay of physically removed edge',async()=>{
 const {a,b,list_id,first,second,third,edges,link,current,next}=await setup()
 const pair=link(first.id,second.id),opts={...await next(),key:randomUUID()}
 error(await f.request(b,'dependencyAdd',pair,opts),'LIST_UNAVAILABLE')
 const edge=success(await f.request(a,'dependencyAdd',pair,opts))
 expect(edge).toMatchObject({...pair,lag_days:0,version:1})
 expect(success(await f.request(a,'dependencyAdd',pair,opts))).toEqual(edge)
 const pair2=link(second.id,third.id)
 const other=success(await f.request(a,'dependencyAdd',{...pair2,lag_days:1},await next()))
 error(await f.request(a,'dependencyAdd',link(third.id,first.id),await next()),'DEPENDENCY_CYCLE')
 error(await f.request(a,'dependencyAdd',link(first.id,first.id),await next()),'DEPENDENCY_CYCLE')
 const version=String((await current()).version)
 const expected=[{id:edge.id,predecessor_id:first.id,successor_id:second.id,lag_days:0,version},
   {id:other.id,predecessor_id:second.id,successor_id:third.id,lag_days:1,version}]
 assertLarkApiData('dependencyAdd','acyclic A→B→C, no duplicate or rejected edges, stable owner version',await edges(),expected)
 const remove={dependency_id:edge.id},headers={key:randomUUID(),...match(1)}
 error(await f.request(a,'dependencyRemove',remove,match(2)),'VERSION_CONFLICT')
 const removed=success(await f.request(a,'dependencyRemove',remove,headers))
 expect(removed).toEqual({id:edge.id,version:Number(version)+1,replayed:false})
 expect(success(await f.request(a,'dependencyRemove',remove,headers))).toEqual({...removed,replayed:true})
 assertLarkApiData('dependencyRemove','only the chosen dependency is physically removed once; other endpoints remain unchanged',await edges(),[{...expected[1],version:String(removed.version)}])
 expect((await current()).id).toBe(list_id)
},60000)

it('TC-TASK-DEPENDENCY-PREVIEW / stale, expired, tampered and committed DAG snapshots',async()=>{
 const {a,b,list_id,first,second,third,link,next}=await setup()
 success(await f.request(a,'dependencyAdd',link(first.id,second.id),await next()))
 success(await f.request(a,'dependencyAdd',link(second.id,third.id),await next()))
 const plan={list_id,task_id:first.id,schedule:day(9),mode:'avoid_overlap'}
 const before=()=>f.database.admin`SELECT public_id AS id,DATE_FORMAT(due_date,'%Y-%m-%d') AS due_date,
    row_version,schedule_version FROM feishu_admin.task_item WHERE tenant_id=${a.t} ORDER BY id ASC`
 const original=await before()
 const stale=success(await f.request(a,'schedulePreview',plan,await next()))
 expect(stale.changes).toEqual([first,second,third].map((t,i)=>({task_id:t.id,version:1,before:day(i+1),after:day(i+9)})))
 const stored=await f.database.admin`SELECT p.actor_member_id,p.digest,p.changes,p.mode,p.applied_at,
    DATE_FORMAT(p.expires_at,'%Y-%m-%dT%H:%i:%s.%fZ') AS expires_at FROM feishu_admin.task_schedule_preview p WHERE p.public_id=${stale.id}`
 assertLarkApiData('schedulePreview','persisted signed snapshot and untouched live dates before confirmation',
   {rows:stored,tasks:await before()},{rows:[{actor_member_id:a.m,digest:stale.digest,changes:{command:plan,changes:stale.changes},
       mode:plan.mode,applied_at:null,expires_at:stale.expires_at}],tasks:original})
 const deferred={preview_id:stale.id,digest:stale.digest}
 error(await f.request(b,'scheduleApply',deferred,match(1)),'PREVIEW_STALE')
 error(await f.request(a,'scheduleApply',{...deferred,digest:'f'.repeat(64)},match(1)),'PREVIEW_STALE')
 success(await f.request(a,'taskUpdate',{task_id:second.id,title:'new'},match(1)))
 error(await f.request(a,'scheduleApply',deferred,match(1)),'PREVIEW_STALE')
 const due=success(await f.request(a,'schedulePreview',plan,await next()))
 await f.database.admin`UPDATE feishu_admin.task_schedule_preview SET created_at=now()-interval 301 second,expires_at=now()-interval 1 second WHERE public_id=${due.id}`
 error(await f.request(a,'scheduleApply',{preview_id:due.id,digest:due.digest},match(1)),'PREVIEW_STALE')
 const options={key:randomUUID(),...await next()}
 const fresh=success(await f.request(a,'schedulePreview',plan,options))
 expect(success(await f.request(a,'schedulePreview',plan,options))).toEqual(fresh)
 const submit={preview_id:fresh.id,digest:fresh.digest}
 const headers={key:randomUUID(),...match(1)}
 const response=success(await f.request(a,'scheduleApply',submit,headers))
 expect(response).toMatchObject({id:fresh.id,replayed:false})
 expect(success(await f.request(a,'scheduleApply',submit,headers))).toEqual({...response,replayed:true})
 error(await f.request(a,'scheduleApply',submit,match(1)),'PREVIEW_STALE')
 const tasks=(await before()).sort((x,y)=>String(x.due_date).localeCompare(String(y.due_date)))
 const flags=await f.database.admin`SELECT public_id AS id,applied_at IS NOT NULL AS applied,row_version
   FROM feishu_admin.task_schedule_preview WHERE tenant_id=${a.t} ORDER BY id`
 const jobs=await f.database.admin`SELECT t.public_id AS id,r.schedule_version,r.state
   FROM feishu_admin.task_reminder r JOIN feishu_admin.task_item t ON t.id=r.task_id WHERE r.tenant_id=${a.t}
   AND r.state='pending' ORDER BY t.due_date`
 const objects=[first,second,third]
 assertLarkApiData('scheduleApply','one aggregate commit, exact dates, versions, reminder generations and replay-safe preview',
  {tasks,flags,jobs},{tasks:objects.map((t,i)=>({id:t.id,due_date:day(i+9).due_date,row_version:i===1?'3':'2',schedule_version:'2'})),
   flags:[stale,due,fresh].map((t,i)=>({id:t.id,applied:i===2,row_version:i===2?'2':'1'})).sort((x,y)=>x.id.localeCompare(y.id)),
   jobs:objects.map(t=>({id:t.id,state:'pending',schedule_version:'2'}))})
},60000)

it('TC-TASK-DEPENDENCY-CYCLE / concurrent opposite edges commit once, fixed-lag join rejects inconsistent inputs',async()=>{
 const {a,list_id,first,second,third,link,next,edges}=await setup()
 const same=await next()
 const attempts=await Promise.all([link(first.id,second.id),link(second.id,first.id)].map(payload=>f.request(a,'dependencyAdd',payload,same)))
 expect(attempts.filter(r=>r.ok)).toHaveLength(1)
 error(attempts.find(r=>!r.ok),'VERSION_CONFLICT')
 const winner=success(attempts.find(r=>r.ok))
 const target=winner.predecessor_id
 const successor=winner.successor_id
 expect(await edges()).toHaveLength(1)
 error(await f.request(a,'dependencyAdd',link(successor,target),await next()),'DEPENDENCY_CYCLE')
 success(await f.request(a,'dependencyAdd',link(third.id,successor),await next()))
 const plan={list_id,task_id:target,schedule:day(12),mode:'fixed'}
 error(await f.request(a,'schedulePreview',plan,await next()),'SCHEDULE_CONFLICT')
 const count=await f.database.admin`SELECT public_id FROM feishu_admin.task_schedule_preview WHERE tenant_id=${a.t}`
 expect(count).toHaveLength(0)
 const free=success(await f.request(a,'schedulePreview',{...plan,mode:'free'},await next()))
 expect(free.changes).toHaveLength(1)
 expect(free.changes[0]).toMatchObject({task_id:target,after:day(12)})
},60000)

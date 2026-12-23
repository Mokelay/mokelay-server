import { randomUUID } from 'node:crypto'
import { it, expect } from 'vitest'
import { tasksFixture } from '../helpers/tasks-fixture'
import { assertLarkApiData } from '../helpers/lark-evidence'

const f=tasksFixture(['recurrenceSet','recurrenceStop','taskComplete','taskGet','taskCreate','taskReopen','reminderSet'])
const success=(v:any)=>{expect(v,JSON.stringify(v)).toMatchObject({ok:true});return v.data}
const error=(v:any,code:string)=>expect(v,JSON.stringify(v)).toMatchObject({ok:false,error:{code}})
const match=(version:number)=>({ifMatch:'"'+version+'"'})
it('TC-TASK-REPEAT-NEXT, HISTORY, STOP / last-day clamp once, detach and stop without duplicating follow-up',async()=>{
 const a=await f.actor(),timezone='Asia/Shanghai'
 const task=success(await f.request(a,'taskCreate',{title:'Month end',schedule:{kind:'date',timezone,due_date:'2099-01-31'}}))
 const task_id=task.id
 const key=randomUUID(),rule={frequency:'monthly',interval:1,max_occurrences:4,timezone}
 error(await f.request(a,'recurrenceSet',{task_id,rule:{...rule,end_date:'2099-01-01'}},match(1)),'INVALID_SCHEDULE')
 const created=success(await f.request(a,'recurrenceSet',{task_id,rule},{key,...match(1)}))
 expect(created).toEqual({id:task_id,version:2,replayed:false})
 expect(success(await f.request(a,'recurrenceSet',{task_id,rule},{key,...match(1)}))).toEqual({...created,replayed:true})
 expect(success(await f.request(a,'taskGet',{task_id})).recurrence).toEqual(rule)
 const series=await f.database.admin`SELECT s.frequency,s.interval_value,s.timezone,s.max_occurrences,s.next_ordinal,
  DATE_FORMAT(s.anchor_date,'%Y-%m-%d') AS anchor,t.public_id,t.row_version
  FROM feishu_admin.task_series s JOIN feishu_admin.task_item t ON t.id=s.anchor_task_id WHERE t.public_id=${task_id}`
 assertLarkApiData('recurrenceSet','series anchor and row version created once after duplicate submission',series,[{
    frequency:'monthly',interval_value:1,timezone,max_occurrences:4,next_ordinal:'2',anchor:'2099-01-31',public_id:task_id,row_version:'2'}])
 const params={task_id,scope:'whole'},headers={key:randomUUID(),...match(2)}
 const done=success(await f.request(a,'taskComplete',params,headers))
 expect(success(await f.request(a,'taskComplete',params,headers))).toEqual(done)
 async function instances(){
   return f.database.admin`SELECT t.public_id,t.title,t.row_version,t.state,DATE_FORMAT(t.due_date,'%Y-%m-%d') AS due,o.ordinal,
       o.detached_at IS NOT NULL AS detached,s.stopped_at IS NOT NULL AS stopped,s.next_ordinal
     FROM feishu_admin.task_item t JOIN feishu_admin.task_occurrence o ON o.task_id=t.id JOIN feishu_admin.task_series s ON s.id=o.series_id
     WHERE t.tenant_id=${a.t} ORDER BY o.ordinal`
 }
 const rows=await instances()
 expect(rows).toHaveLength(2)
 const next=rows[1]!.public_id
 expect(rows[1]).toMatchObject({title:'Month end',row_version:'1',state:'open',ordinal:'2',due:'2099-02-28',detached:false,stopped:false,next_ordinal:'3'})
 const again=success(await f.request(a,'taskReopen',{task_id},match(3)))
 expect(again.state).toBe('open')
 expect((await instances())[0]).toMatchObject({detached:true,stopped:false})
 const stopped=success(await f.request(a,'recurrenceStop',{task_id:next},match(1)))
 expect(stopped).toEqual({id:next,version:2,replayed:false})
 success(await f.request(a,'taskComplete',{task_id:next,scope:'whole'},match(2)))
 assertLarkApiData('recurrenceStop','future generation stops, old instance stays detached and February keeps the month-end date',
    await instances(),[{...rows[0],state:'open',row_version:'4',detached:true,stopped:true},{...rows[1],row_version:'3',state:'completed',stopped:true}])
},60000)

it('TC-TASK-TIME-ALLDAY / exact personal reminders and cancellation, IANA offset, duplicate-safe reactivation',async()=>{
 const a=await f.actor(),timezone='Asia/Singapore'
 const day=success(await f.request(a,'taskCreate',{title:'All day',schedule:{kind:'date',due_date:'2099-06-01',timezone}}))
 const hour=success(await f.request(a,'taskCreate',{title:'Timed',schedule:{kind:'time',due_at:'2099-06-01T10:00:00.000001Z',timezone}}))
 const manual={task_id:hour.id,mode:'before',before_minutes:17}
 const defaults={task_id:day.id,mode:'default'}
 error(await f.request(a,'reminderSet',{...manual,task_id:day.id}),'INVALID_SCHEDULE')
 const key=randomUUID()
 success(await f.request(a,'reminderSet',defaults,{key}))
 expect(success(await f.request(a,'reminderSet',defaults,{key})).replayed).toBe(true)
 success(await f.request(a,'reminderSet',manual))
 expect(success(await f.request(a,'taskGet',{task_id:hour.id})).reminder).toEqual({mode:'before',before_minutes:17,fire_at:'2099-06-01T09:43:00.000001Z'})
 const rows=()=>f.database.admin`SELECT t.public_id,r.recipient_member_id,r.mode,r.before_minutes,r.state,r.schedule_version,
     DATE_FORMAT(r.fire_at,'%Y-%m-%dT%H:%i:%s.%fZ') AS fire_at FROM feishu_admin.task_item t JOIN feishu_admin.task_reminder r ON r.task_id=t.id
     WHERE t.tenant_id=${a.t} ORDER BY t.id`
 const expected=[{public_id:day.id,recipient_member_id:a.m,mode:'default',before_minutes:null,state:'pending',schedule_version:'1',fire_at:'2099-06-01T10:00:00.000000Z'},
  {public_id:hour.id,recipient_member_id:a.m,mode:'before',before_minutes:17,state:'pending',schedule_version:'1',fire_at:'2099-06-01T09:43:00.000001Z'}]
 assertLarkApiData('reminderSet','18:00 local day and 17 elapsed minutes preserve UTC microseconds',await rows(),expected)
 success(await f.request(a,'reminderSet',{task_id:hour.id,mode:'none'}))
 expect(await rows()).toEqual([expected[0],{...expected[1],state:'cancelled'}])
 success(await f.request(a,'reminderSet',manual))
 expect(await rows()).toEqual(expected)
},45000)

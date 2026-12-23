import { randomUUID } from 'node:crypto'
import { it, expect } from 'vitest'
import { calendarFixture,type CalendarActor } from '../helpers/calendar-fixture'
import { assertLarkApiData } from '../helpers/lark-evidence'

const f=calendarFixture(['eventGet','eventCreate','bookingWindowGet','bookingAttempt','bookingRelease','eventUpdate','eventMove','organizerTransfer','eventCopy','eventCancel','occurrenceList','eventSearch','changePreview','changeApply'])
const success=(v:any)=>{expect(v,JSON.stringify(v)).toMatchObject({ok:true});return v.data}
const error=(v:any,code:string)=>expect(v,JSON.stringify(v)).toMatchObject({ok:false,error:{code}})
const match=(version:number)=>({ifMatch:'"'+version+'"'})
async function identity(user:CalendarActor) {
  const [row]=await f.database.admin`SELECT t.public_id AS tenant_id,m.public_id AS member_id FROM feishu_admin.tenant t JOIN feishu_admin.member m ON t.id=m.tenant_id WHERE m.id=${user.m}`
  return row!
}
async function calendar(a:CalendarActor,kind='primary'){
  const cal=randomUUID()
  const [row]=await f.database.admin`INSERT INTO feishu_admin.cal_calendar(public_id,tenant_id,owner_tenant_id,owner_member_id,kind,name,timezone)
      VALUES(${cal},${a.t},${a.t},${a.m},${kind},'Personal','UTC') RETURNING id`
  return {calendar_id:cal,cid:String(row!.id)}
}
const date=(days=2)=>new Date(Date.now()+86400000*days).toISOString().slice(0,10)
const slot=(start='09:00',end='10:00',days=2)=>({kind:'timed',timezone:'UTC',start_at:date(days)+'T'+start+':00Z',end_at:date(days)+'T'+end+':00Z'})
it('occurrenceList / eventSearch / signed visible pages, private busy union, authorized search and range guards',async()=>{
  const a=await f.actor(),peer=await f.actor(a.t),unauthorized=await f.actor(),{calendar_id,cid}=await calendar(a)
  const sql=f.database.admin
  await sql`UPDATE feishu_admin.cal_calendar SET internal_visibility='reader' WHERE id=${cid}`
  const create=async(title:string,time:object,visibility='default')=>success(await f.request(a,'eventCreate',{title,time,calendar_id,visibility}))
  await create('Secret A',slot('08:00','10:00'),'private')
  await create('Secret B',slot('09:00','11:00'),'private')
  await create('Public',slot('10:00','11:00'))
  await create('Holiday',{kind:'all_day',timezone:'UTC',start_date:date(1),end_date:date(2)})
  const window={start:date(1),end:date(3),timezone:'UTC',limit:1}
  const first=success(await f.request(peer,'occurrenceList',window))
  expect(first.next_cursor).toBeTruthy()
  const second=success(await f.request(peer,'occurrenceList',{...window,cursor:first.next_cursor}))
  const visible=await sql`SELECT o.public_id AS id,o.snapshot_title AS title FROM feishu_admin.cal_occurrence o
     JOIN feishu_admin.cal_event e ON e.id=o.event_id WHERE e.calendar_id=${cid} AND e.visibility='default' ORDER BY original_key`
  assertLarkApiData('occurrenceList','Only public items count. Hidden overlapping occupancies collapse without event identifiers',
    {items:[...first.items,...second.items].map(({id,title})=>({id,title})),busy:first.busy_blocks,total:first.total_visible},
    {items:visible,busy:[{start_at:date()+'T08:00:00Z',end_at:date()+'T11:00:00Z'}],total:2})
  expect(JSON.stringify(first)).not.toContain('Secret')
  const denied=success(await f.request(peer,'eventSearch',{...window,search:'Secret'}))
  const found=success(await f.request(peer,'eventSearch',{...window,search:'Pub'}))
  assertLarkApiData('eventSearch','Only a detail-authorized title can match',
    {hidden:denied.total_visible,items:found.items.map((r:any)=>r.id)}, {hidden:0,items:[visible[1]!.id]})
  error(await f.request(peer,'occurrenceList',{...window,end:date(96)}),'RANGE_TOO_LARGE')
  error(await f.request(peer,'eventSearch',{...window,end:date(96)}),'RANGE_TOO_LARGE')
  expect(success(await f.request(unauthorized,'eventSearch',window)).total_visible).toBe(0)
  await sql`UPDATE feishu_admin.cal_calendar SET internal_visibility='none' WHERE id=${cid}`
  error(await f.request(peer,'occurrenceList',{...window,cursor:first.next_cursor}),'CURSOR_STALE')
},45000)

it('changePreview / changeApply / same occurrence identity, single consumption, stale preview rejection',async()=>{
  const a=await f.actor(),{calendar_id}=await calendar(a),sql=f.database.admin
  const made=success(await f.request(a,'eventCreate',{calendar_id,title:'Master',time:slot(),recurrence:{frequency:'daily',interval:1,count:3}}))
  const event_id=made.event.id,original_key=date(3)+'T09:00'
  const body={event_id,scope:'single',original_key,patch:{title:'Changed',time:slot('13:00','14:00',3)}}
  const plan=success(await f.request(a,'changePreview',body,match(1)))
  const [row]=await sql`SELECT p.kind,p.actor_member_id,p.digest,TIMESTAMPDIFF(SECOND,p.created_at,p.expires_at) AS seconds,
      e.row_version,p.applied_at FROM feishu_admin.cal_change_preview p JOIN feishu_admin.cal_event e ON e.id=p.event_id
      WHERE e.public_id=${event_id} AND p.public_id=${plan.id}`
  assertLarkApiData('changePreview','Preview bound to actor and master. Event stays untouched until apply',
    {...row,seconds:Number(row?.seconds)>=298&&Number(row?.seconds)<=300},
    {kind:'series',actor_member_id:a.m,digest:plan.digest,seconds:true,row_version:'1',applied_at:null})
  const command={preview_id:plan.id,digest:plan.digest},key=randomUUID()
  error(await f.request(a,'changeApply',{...command,digest:'a'.repeat(64)}),'PREVIEW_STALE')
  const saved=success(await f.request(a,'changeApply',command,{key}))
  expect(success(await f.request(a,'changeApply',command,{key}))).toEqual(saved)
  error(await f.request(a,'changeApply',command),'PREVIEW_STALE')
  const view=success(await f.request(a,'eventGet',{event_id,original_key}))
  const rows=await sql`SELECT o.snapshot_title AS title,o.original_key,e.row_version,
      DATE_FORMAT(o.start_at,'%H:%i') AS start,p.applied_at IS NOT NULL AS applied
      FROM feishu_admin.cal_event e JOIN feishu_admin.cal_occurrence o ON o.event_id=e.id
      JOIN feishu_admin.cal_change_preview p ON p.event_id=e.id WHERE p.public_id=${plan.id} ORDER BY o.original_key`
  assertLarkApiData('changeApply','Only selected instance retimed. Same original key, no duplicate version after replay',
    {rows:rows.map(r=>({...r,applied:Number(r.applied)})),title:view.title,version:saved.event.version},
    {rows:[2,3,4].map(d=>({title:d===3?'Changed':'Master',original_key:date(d)+'T09:00',row_version:'2',start:d===3?'13:00':'09:00',applied:1})),title:'Changed',version:2})
  const outdated=success(await f.request(a,'changePreview',body,match(2)))
  success(await f.request(a,'eventUpdate',{event_id,title:'New series name'},match(2)))
  error(await f.request(a,'changeApply',{preview_id:outdated.id,digest:outdated.digest}),'PREVIEW_STALE')
},45000)

it('changeApply / following splits finite count then all rewrites without forgetting detached edits',async()=>{
  const a=await f.actor(),{calendar_id}=await calendar(a),sql=f.database.admin
  const create=success(await f.request(a,'eventCreate',{calendar_id,title:'Earlier',time:slot(),recurrence:{frequency:'daily',interval:1,count:4}}))
  async function apply(event_id:string,version:number,change:object) {
    const preview=success(await f.request(a,'changePreview',{event_id,...change},match(version)))
    return success(await f.request(a,'changeApply',{preview_id:preview.id,digest:preview.digest})).event
  }
  const second=date(3)+'T09:00'
  const tail=await apply(create.event.id,1,{scope:'following',original_key:second,patch:{title:'Later'}})
  expect(tail.id).not.toBe(create.event.id)
  const split=await sql`SELECT e.title,r.cutoff_key,r.occurrence_count,
    (SELECT COUNT(*) FROM feishu_admin.cal_occurrence o WHERE o.event_id=e.id AND o.state='active') AS n
    FROM feishu_admin.cal_event e JOIN feishu_admin.cal_recurrence r ON r.event_id=e.id
    WHERE e.public_id IN (${tail.id},${create.event.id}) ORDER BY e.id`
  expect(split.map(r=>[r.title,r.cutoff_key,Number(r.occurrence_count),Number(r.n)])).toEqual([['Earlier',second,4,1],['Later',null,3,3]])
  await apply(tail.id,1,{scope:'single',original_key:second,patch:{title:'Detached'}})
  await apply(tail.id,2,{scope:'all',patch:{time:slot('11:00','12:00',3)}})
  const detached=await sql`SELECT d.title,o.state,ex.original_key FROM feishu_admin.cal_event e
    JOIN feishu_admin.cal_exception ex ON ex.event_id=e.id JOIN feishu_admin.cal_event d ON d.id=ex.detached_event_id
    JOIN feishu_admin.cal_occurrence o ON o.event_id=d.id WHERE e.public_id=${tail.id}`
  expect(detached).toEqual([{title:'Detached',state:'active',original_key:second}])
},45000)

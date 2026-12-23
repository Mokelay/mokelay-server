import { expect,it } from 'vitest'
import { randomUUID } from 'node:crypto'
import { assertLarkApiData } from '../helpers/lark-evidence'
import { calendarFixture } from '../helpers/calendar-fixture'

const f=calendarFixture(['calendarCreate','calendarList','calendarDiscover','calendarUpdate'])
const ok=(response:any)=>{expect(response,JSON.stringify(response)).toMatchObject({ok:true});return response.data}
const fail=(v:any,code:string)=>expect(v,JSON.stringify(v)).toMatchObject({ok:false,error:{code}})
const match=(version:number,key=randomUUID())=>({ifMatch:'"'+version+'"',key})
const input={name:'产品发布',timezone:'Asia/Shanghai'}
it('CAL-LIST · public defaults do not imply subscription, tenant isolation, stable cursor, masked private rows',async()=>{
 const a=await f.actor(),b=await f.actor(a.t),foreign=await f.actor(),sql=f.database.admin
 const key=randomUUID()
 const first=ok(await f.request(a,'calendarCreate',input,{key}))
 expect(first).toMatchObject({name:input.name,internal_visibility:'none',external_visibility:'none',kind:'shared',version:1,acl_version:1,capabilities:{can_manage:true}})
 expect(ok(await f.request(a,'calendarCreate',input,{key}))).toEqual(first)
 fail(await f.request(a,'calendarCreate',{...input,name:'冲突'},{key}),'IDEMPOTENCY_CONFLICT')
 for(const patch of [{color:'red'},{name:'  '},{timezone:'Mars/Base'},{owner_member_id:b.m}])
   fail(await f.request(a,'calendarCreate',{...input,...patch}),'VALIDATION')
 assertLarkApiData('calendarCreate','One private shared calendar and one activity linked to the authenticated creator',
  await sql`SELECT c.public_id,c.name,c.owner_member_id,c.timezone,c.internal_visibility,a.action FROM feishu_admin.cal_calendar c
    JOIN feishu_admin.cal_activity a ON a.calendar_id=c.id WHERE c.owner_member_id=${a.m}`,
  [{public_id:first.id,...input,owner_member_id:a.m,internal_visibility:'none',action:'calendar.create'}])
 const second=ok(await f.request(a,'calendarCreate',{...input,name:'季度评审',internal_visibility:'reader'}))
 const page=ok(await f.request(a,'calendarList',{limit:1}))
 expect(page).toMatchObject({total_visible:2,items:[first]})
 expect(page.next_cursor).toBeTruthy()
 const next=ok(await f.request(a,'calendarList',{limit:1,cursor:page.next_cursor}))
 expect(next).toEqual({total_visible:2,items:[second],next_cursor:''})
 assertLarkApiData('calendarList','Exactly the owned calendars in creation order across pages',
   await sql`SELECT public_id FROM feishu_admin.cal_calendar WHERE owner_member_id=${a.m} ORDER BY id`,[{public_id:first.id},{public_id:second.id}])
 fail(await f.request(b,'calendarList',{limit:1,cursor:page.next_cursor}),'CURSOR_STALE')
 expect(ok(await f.request(b,'calendarList')).items).toEqual([])
 const visible=ok(await f.request(b,'calendarDiscover',{search:'季度'}))
 expect(visible).toMatchObject({items:[{id:second.id,capabilities:{can_read_details:true,can_edit:false}}],total_visible:1})
 expect(ok(await f.request(foreign,'calendarDiscover')).items).toEqual([])
 assertLarkApiData('calendarDiscover','Only the matching internally discoverable calendars',
  await sql`SELECT public_id FROM feishu_admin.cal_calendar WHERE tenant_id=${a.t} AND internal_visibility='reader' AND name LIKE '%季度%'`,
  visible.items.map((v:any)=>({public_id:v.id})))
},60000)

it('CAL-EDIT · recheck manager, stale version, omitted fields, replay and ACL changes',async()=>{
 const a=await f.actor(),b=await f.actor(a.t),sql=f.database.admin
 const item=ok(await f.request(a,'calendarCreate',{...input,description:'说明',internal_visibility:'reader'}))
 const change={calendar_id:item.id,name:'架构讨论'}
 fail(await f.request(b,'calendarUpdate',change,match(1)),'FORBIDDEN')
 const options=match(1)
 const updated=ok(await f.request(a,'calendarUpdate',change,options))
 expect(updated).toMatchObject({name:change.name,version:2,acl_version:1,description:'说明',timezone:input.timezone})
 expect(ok(await f.request(a,'calendarUpdate',change,options))).toEqual(updated)
 fail(await f.request(a,'calendarUpdate',change,match(1)),'VERSION_CONFLICT')
 const restricted=ok(await f.request(a,'calendarUpdate',{calendar_id:item.id,internal_visibility:'none'},match(2)))
 expect(restricted).toMatchObject({version:3,acl_version:2,internal_visibility:'none'})
 expect(ok(await f.request(b,'calendarDiscover')).items).toEqual([])
 assertLarkApiData('calendarUpdate','Only successful edits increment row version, and only the visibility edit increments ACL version',
  await sql`SELECT name,description,internal_visibility,row_version,acl_version FROM feishu_admin.cal_calendar WHERE public_id=${item.id}`,
  [{name:change.name,description:'说明',internal_visibility:'none',row_version:'3',acl_version:'2'}])
},60000)

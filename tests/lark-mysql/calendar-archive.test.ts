import { expect,it } from 'vitest'
import { randomUUID } from 'node:crypto'
import { assertLarkApiData } from '../helpers/lark-evidence'
import { calendarFixture } from '../helpers/calendar-fixture'

const f=calendarFixture("calendarArchive calendarRestore calendarCreate auditList".split(" "))
const ok=(response:any)=>{expect(response,JSON.stringify(response)).toMatchObject({ok:true});return response.data}
const fail=(v:any,code:string)=>expect(v,JSON.stringify(v)).toMatchObject({ok:false,error:{code}})
const match=(version:number,key=randomUUID())=>({ifMatch:'"'+version+'"',key})
const input={name:'产品发布',timezone:'Asia/Shanghai'}

import { grantMessengerAdmin } from '../helpers/messenger-admin'
it('CAL-ARCHIVE · 5 minute digest, stale and expired previews, once-only cancellation and non-reviving restore',async()=>{
 const owner=await f.actor(),peer=await f.actor(owner.t),sql=f.database.admin
 const cal=ok(await f.request(owner,'calendarCreate',{...input,internal_visibility:'reader'}))
 const calendar_id=cal.id,b={calendar_id}
 const [row]=await sql`SELECT id FROM feishu_admin.cal_calendar WHERE public_id=${calendar_id}`
 const [e]=await sql`INSERT INTO feishu_admin.cal_event(public_id,tenant_id,calendar_id,organizer_tenant_id,organizer_member_id,title,description_ast,time_kind,timezone,start_at,end_at)
 VALUES(${randomUUID()},${owner.t},${row!.id},${owner.t},${owner.m},'Weekly','[]','timed','UTC','2033-01-01 09:00','2033-01-01 10:00') RETURNING id`
 const eid=String(e!.id)
 await sql`INSERT INTO feishu_admin.cal_attendee(public_id,tenant_id,event_id,attendee_tenant_id,attendee_member_id)
 VALUES(${randomUUID()},${owner.t},${eid},${peer.t},${peer.m})`
 for(const anchor of ['2001-01-01','2033-01-01']){
   await sql`INSERT INTO feishu_admin.cal_occurrence(public_id,tenant_id,event_id,original_key,time_kind,timezone,start_at,end_at,snapshot_title,materialized_at)
   VALUES(${randomUUID()},${owner.t},${eid},${anchor},'timed','UTC',${anchor+' 09:00'},${anchor+' 10:00'},'Weekly',now())`
 }
 fail(await f.request(peer,'calendarArchive',b,match(1)),'FORBIDDEN')
 const preview=async()=>ok(await f.request(owner,'calendarArchive',b,match(1)))
 const apply=(p:any,k=match(1))=>f.request(owner,'calendarArchive',{...b,preview_id:p.id,digest:p.digest},k)
 const old=await preview()
 expect(old.impact).toMatchObject([{original_key:'2033-01-01',action:'cancel',version:1}])
 await sql`UPDATE feishu_admin.cal_occurrence SET row_version=2 WHERE event_id=${eid} AND original_key='2033-01-01'`
 fail(await apply(old),'PREVIEW_STALE')
 const expired=await preview()
 await sql`UPDATE feishu_admin.cal_change_preview SET created_at=DATE_SUB(NOW(),INTERVAL 10 MINUTE),expires_at=DATE_SUB(NOW(),INTERVAL 5 MINUTE) WHERE public_id=${expired.id}`
 fail(await apply(expired),'PREVIEW_STALE')
 const p=await preview(),k=match(1)
 fail(await apply({...p,digest:'a'.repeat(64)}),'PREVIEW_STALE')
 expect(ok(await apply(p,k))).toEqual(p)
 expect(ok(await apply(p,k))).toEqual(p)
 assertLarkApiData('calendarArchive','Current digest consumed once, only future instance cancelled and one notification',
   [await sql`SELECT state FROM feishu_admin.cal_occurrence WHERE event_id=${eid} ORDER BY original_key`,
    await sql`SELECT recipient_member_id,kind FROM feishu_admin.cal_notification WHERE event_id=${eid}`,
    await sql`SELECT public_id FROM feishu_admin.cal_change_preview WHERE calendar_id=${row!.id} AND applied_at IS NOT NULL`],
   [[{state:'active'},{state:'cancelled'}],[{recipient_member_id:peer.m,kind:'cancellation'}],[{public_id:p.id}]])
 fail(await f.request(owner,'calendarRestore',b,match(1)),'VERSION_CONFLICT')
 const restored=ok(await f.request(owner,'calendarRestore',b,match(2)))
 expect(restored).toMatchObject({id:calendar_id,version:3,archived:false})
 assertLarkApiData('calendarRestore','Archive cleared without recreating cancelled instances',
  await sql`SELECT c.archived_at,c.row_version,o.state FROM feishu_admin.cal_calendar c JOIN feishu_admin.cal_event e ON e.calendar_id=c.id
  JOIN feishu_admin.cal_occurrence o ON o.event_id=e.id WHERE c.public_id=${calendar_id} AND o.original_key='2033-01-01'`,
  [{archived_at:null,row_version:'3',state:'cancelled'}])
},60000)
it('CAL-AUDIT · global permission, MFA and content-free tenant projection',async()=>{
 const admin=await grantMessengerAdmin(f,await f.actor(),'calendar.policy.manage'),peer=await f.actor(admin.t),other=await f.actor(),sql=f.database.admin
 ok(await f.request(other,'calendarCreate',input))
 const record=ok(await f.request(peer,'calendarCreate',{...input,description:'confidential'}))
 fail(await f.request(peer,'auditList'),'MFA_REQUIRED')
 const page=ok(await f.request(admin,'auditList'))
 expect(page).toMatchObject({items:[{action:'calendar.create',resource_id:record.id}],total_visible:1})
 expect(JSON.stringify(page)).not.toContain('confidential')
 assertLarkApiData('auditList','Exact action and public activity keys from the admin tenant',
  await sql`SELECT public_id,action FROM feishu_admin.cal_activity WHERE tenant_id=${admin.t}`,
  page.items.map((v:any)=>({public_id:v.id,action:v.action})))
},60000)

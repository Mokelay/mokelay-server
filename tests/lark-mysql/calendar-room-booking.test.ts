import {randomUUID} from 'node:crypto'
import {expect,it} from 'vitest'
import {calendarFixture} from '../helpers/calendar-fixture'
import {assertLarkApiData} from '../helpers/lark-evidence'
import {grantMessengerAdmin} from '../helpers/messenger-admin'

const f=calendarFixture(['roomList','roomCreate','roomUpdate','roomAvailability','bookingApprovalDecide','roomDisablePreview','roomDisableApply']), request=f.request
const ok=(v:any)=>{expect(v,JSON.stringify(v)).toMatchObject({ok:true});return v.data}
const denied=(v:any,code:string)=>expect(v,JSON.stringify(v)).toMatchObject({ok:false,error:{code}})
const match={ifMatch:'"1"'}
const day=new Date(Date.now()+86400000*5).toISOString().slice(0,10)
const at=(h:number)=>day+'T'+String(h).padStart(2,'0')+':00:00Z'
const weekly=Array.from({length:7},(_,i)=>({weekday:i+1,start:'08:00',end:'20:00'}))
async function fixture(){
 const a=await grantMessengerAdmin(f,await f.actor(),'calendar.resources.manage'),sql=f.database.admin,b=await f.actor(a.t)
 const room=ok(await request(a,'roomCreate',{code:randomUUID(),name:'Resource',building:'A',floor:'F2',capacity:10,timezone:'UTC',opening_hours:weekly,approval_required:true}))
 const [row]=await sql`SELECT id FROM feishu_admin.cal_room WHERE public_id=${room.id}`
 const [calendar]=await sql`INSERT INTO feishu_admin.cal_calendar(public_id,tenant_id,owner_tenant_id,owner_member_id,kind,name,timezone)
 VALUES(${randomUUID()},${b.t},${b.t},${b.m},'primary','Hidden','UTC') RETURNING id`
 const rid=String(row!.id),cid=String(calendar!.id)
 async function booking(from:number,until:number,state='pending_approval'){
   const eventId=randomUUID(),occurrence_id=randomUUID(),booking_id=randomUUID(),start=new Date(at(from)),end=new Date(at(until))
   const [event]=await sql`INSERT INTO feishu_admin.cal_event(public_id,tenant_id,calendar_id,organizer_tenant_id,organizer_member_id,title,description_ast,time_kind,timezone,start_at,end_at,visibility)
   VALUES(${eventId},${b.t},${cid},${b.t},${b.m},'Confidential','{}','timed','UTC',${start},${end},'private') RETURNING id`
   const eid=String(event!.id)
   const [occ]=await sql`INSERT INTO feishu_admin.cal_occurrence(public_id,tenant_id,event_id,original_key,time_kind,timezone,start_at,end_at,snapshot_title,materialized_at)
   VALUES(${occurrence_id},${b.t},${eid},${at(from)},'timed','UTC',${start},${end},'Confidential',now()) RETURNING id`
   const oid=String(occ!.id)
   await sql`INSERT INTO feishu_admin.cal_booking(public_id,tenant_id,room_id,occurrence_id,start_at,end_at,state,schedule_version,attempt_key,decided_at)
    VALUES(${booking_id},${b.t},${rid},${oid},${start},${end},${state},1,${randomUUID()},now())`
   return {booking_id,oid,eid,occurrence_id}
 }
 return {a,b,sql,room_id:room.id,rid,booking}
}
it('AC-CAL-APPROVAL: two concurrent approvals one interval, independent invitations, reason and replay',async()=>{
 const {a,b,sql,room_id,rid,booking}=await fixture()
 const left=await booking(10,11),right=await booking(10,11)
 const approve=({booking_id}:{booking_id:string})=>({booking_id,reason:'ok',decision:'approve'})
 const opts=[{...match,key:randomUUID()},{...match,key:randomUUID()}]
 const decisions=await Promise.all([left,right].map(async (x,i)=>ok(await request(a,'bookingApprovalDecide',approve(x),opts[i]))))
 expect(decisions.map(row=>row.state).sort()).toEqual(['confirmed','conflict'])
 for(const [i,booking] of [left,right].entries()){
   expect(decisions[i]).toMatchObject({id:booking.booking_id,room_id,version:2,occurrence_id:booking.occurrence_id})
   expect(ok(await request(a,'bookingApprovalDecide',approve(booking),opts[i]))).toEqual(decisions[i])
   expect(JSON.stringify(decisions[i])).not.toContain('Confidential')
 }
 const adjacent=await booking(11,12)
 expect(ok(await request(a,'bookingApprovalDecide',approve(adjacent),match))).toMatchObject({state:'confirmed'})
 const rejected=await booking(12,13)
 expect(ok(await request(a,'bookingApprovalDecide',{...approve(rejected),decision:'reject',reason:'Maintenance'},match))).toMatchObject({state:'rejected'})
 const stale=await booking(13,14)
 await sql`UPDATE feishu_admin.cal_occurrence SET schedule_version=2,row_version=row_version+1 WHERE id=${stale.oid}`
 denied(await request(a,'bookingApprovalDecide',approve(stale),match),'VERSION_CONFLICT')
 const live=await sql`SELECT b.state,b.approval_actor_member_id,n.recipient_member_id FROM feishu_admin.cal_booking b
  JOIN feishu_admin.cal_notification n ON b.occurrence_id=n.occurrence_id WHERE b.room_id=${rid} ORDER BY b.state`
 assertLarkApiData('bookingApprovalDecide','Exactly one confirmation for a concurrent overlap, adjacent slot succeeds and each decision notifies the organizer once',
    live.map(x=>[x.state,x.approval_actor_member_id,x.recipient_member_id]),['confirmed','confirmed','conflict','rejected'].map(s=>[s,a.m,b.m]))
 denied(await request(a,'roomUpdate',{room_id,timezone:'Asia/Tokyo'},match),'ROOM_TIMEZONE_IMMUTABLE')
 denied(await request(a,'roomUpdate',{room_id,capacity:2},match),'VALIDATION')
 const next=new Date(Date.parse(at(12))+86400000).toISOString().slice(0,10)
 const availability=ok(await request(b,'roomAvailability',{room_id,start:day,end:next,timezone:'UTC'}))
 expect(ok(await request(b,'roomList',{start_at:at(10),end_at:at(11)})).items).toEqual([])
 expect(ok(await request(b,'roomList',{start_at:at(12),end_at:at(13)})).items).toMatchObject([{id:room_id}])
 expect(availability.blocks).toEqual([{start_at:at(10),end_at:at(12)}])
})
it('AC-CAL-DISABLE: stale snapshot and expired preview fail atomically, valid apply preserves event and notifies only organizer',async()=>{
 const {a,b,sql,room_id,rid,booking}=await fixture()
 const existing=await booking(9,11,'confirmed')
 await booking(12,13,'confirmed')
 const command={room_id,start_at:at(10),end_at:at(12),reason:'maintenance'}
 const create=async()=>ok(await request(a,'roomDisablePreview',command,match))
 const apply=(p:any,opts=match)=>request(a,'roomDisableApply',{room_id,preview_id:p.id,digest:p.digest},opts)
 const first=await create()
 expect(first.impact).toHaveLength(1)
 expect(first.impact[0]).toMatchObject({original_key:existing.booking_id,action:'invalidate',version:1})
 expect(JSON.stringify(first)).not.toContain('Confidential')
 const snapshot=await sql`SELECT digest,impact FROM feishu_admin.cal_change_preview WHERE room_id=${rid}`
 assertLarkApiData('roomDisablePreview','Persisted signed snapshot exposes only public booking key and affected intervals',snapshot,[{digest:first.digest,impact:first.impact}])
 const newer=await booking(11,12,'confirmed')
 denied(await apply(first),'PREVIEW_STALE')
 const expired=await create()
 await sql`UPDATE feishu_admin.cal_change_preview SET expires_at=now()-interval '1 minute',created_at=now()-interval '10 minutes',row_version=row_version+1 WHERE public_id=${expired.id}`
 denied(await apply(expired),'PREVIEW_STALE')
 expect(await sql`SELECT id FROM feishu_admin.cal_room_block WHERE room_id=${rid}`).toHaveLength(0)
 const latest=await create(),opts={...match,key:randomUUID()}
 expect(ok(await apply(latest,opts))).toEqual({id:room_id,version:2,replayed:false})
 expect(ok(await apply(latest,opts))).toEqual({id:room_id,version:2,replayed:true})
 const rows=await sql`SELECT b.public_id,b.state,e.state AS event_state,n.recipient_member_id
 FROM feishu_admin.cal_booking b JOIN feishu_admin.cal_occurrence o ON b.occurrence_id=o.id
 JOIN feishu_admin.cal_event e ON o.event_id=e.id LEFT JOIN feishu_admin.cal_notification n ON n.occurrence_id=o.id
 WHERE b.room_id=${rid} ORDER BY b.start_at`
 assertLarkApiData('roomDisableApply','Only confirmed overlaps invalidated, both organizers notified, adjacent booking and calendar events preserved',
   rows.map(r=>[r.state,r.event_state,r.recipient_member_id]),[['invalidated','active',b.m],['invalidated','active',b.m],['confirmed','active',null]])
 expect(rows.slice(0,2).map(r=>r.public_id)).toEqual([existing.booking_id,newer.booking_id])
 expect(await sql`SELECT reason FROM feishu_admin.cal_room_block WHERE room_id=${rid}`).toEqual([{reason:'maintenance'}])
})

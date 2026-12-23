import { randomUUID } from 'node:crypto'
import { it, expect } from 'vitest'
import { calendarFixture,type CalendarActor } from '../helpers/calendar-fixture'
import { assertLarkApiData } from '../helpers/lark-evidence'

const f=calendarFixture(['eventGet','eventCreate','bookingWindowGet','bookingAttempt','bookingRelease','eventUpdate','eventMove','organizerTransfer','eventCopy','eventCancel'])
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
it('eventGet / hide private details and rosters, recheck revocation on the following request',async()=>{
  const a=await f.actor(),peer=await f.actor(a.t),other=await f.actor(a.t),foreign=await f.actor()
  const sql=f.database.admin,{calendar_id,cid}=await calendar(a)
  const event_id=randomUUID(),organizer=await identity(a)
  const [item]=await sql`INSERT INTO feishu_admin.cal_event(public_id,tenant_id,calendar_id,organizer_tenant_id,organizer_member_id,title,description_ast,time_kind,timezone,start_at,end_at,visibility,attendee_list)
      VALUES(${event_id},${a.t},${cid},${a.t},${a.m},'private title','[]','timed','UTC','2030-01-01 10:00','2030-01-01 11:00','private',false) RETURNING id`
  const eid=String(item!.id)
  await sql`UPDATE feishu_admin.cal_calendar SET internal_visibility='reader' WHERE id=${cid}`
  for(const actor of [peer,foreign])error(await f.request(actor,'eventGet',{event_id}),'EVENT_UNAVAILABLE')
  for(const actor of [a,peer,other])await sql`INSERT INTO feishu_admin.cal_attendee(public_id,tenant_id,event_id,attendee_tenant_id,attendee_member_id,response)
    VALUES(${randomUUID()},${a.t},${eid},${actor.t},${actor.m},${actor===a?'accepted':'needs_action'})`
  const owner=success(await f.request(a,'eventGet',{event_id})), invited=success(await f.request(peer,'eventGet',{event_id}))
  const people=await sql`SELECT t.public_id AS tenant_id,m.public_id AS member_id,m.display_name,r.response,r.participation
    FROM feishu_admin.cal_attendee r JOIN feishu_admin.member m ON m.id=r.attendee_member_id JOIN feishu_admin.tenant t ON t.id=m.tenant_id
    WHERE r.event_id=${eid} ORDER BY r.id`
  const attendees=people.map(({tenant_id,member_id,...row})=>({...row,identity:{tenant_id,member_id},external:false}))
  assertLarkApiData('eventGet','Exact stored organizer and attendees, restricted roster for attendee with hidden names', [owner.attendees,invited.attendees],[attendees,attendees.slice(0,2)])
  expect(owner).toMatchObject({id:event_id,title:'private title',description:[],calendar_id,organizer,
      version:1,schedule_version:1,capabilities:{can_edit:true,can_cancel:true,can_view_attendees:true}})
  expect(invited.capabilities).toMatchObject({can_edit:false,can_cancel:false,can_view_attendees:false,can_invite:true})
  await sql`UPDATE feishu_admin.cal_attendee SET left_at=now(),response='left' WHERE event_id=${eid} AND attendee_member_id=${peer.m}`
  error(await f.request(peer,'eventGet',{event_id}),'EVENT_UNAVAILABLE')
  error(await f.request(a,'eventGet',{event_id,original_key:'unknown'}),'EVENT_UNAVAILABLE')
  error(await f.request(a,'eventGet',{event_id:'bad'}),'VALIDATION')
})

const timed={kind:'timed',timezone:'America/New_York',start_at:'2030-03-09T15:00:00Z',end_at:'2030-03-09T16:00:00Z'}
it('eventCreate / canonical attendee, DST wall time, invitation, idempotency and settings',async()=>{
  const a=await f.actor(),invitee=await f.actor(a.t),{calendar_id,cid}=await calendar(a)
  const body={calendar_id,time:timed,title:'Series',description:[{type:'paragraph',text:'plan'}],
      recurrence:{frequency:'daily',interval:1,count:3},attendees:[{identity:await identity(invitee),participation:'optional'}]}
  const key=randomUUID()
  const result=success(await f.request(a,'eventCreate',body,{key})),id=result.event.id
  expect(result.event).toMatchObject({title:'Series',recurrence:body.recurrence,description:body.description,attendees:[{response:'accepted'},{participation:'optional',response:'needs_action'}]})
  expect(success(await f.request(a,'eventCreate',body,{key}))).toEqual(result)
  error(await f.request(a,'eventCreate',{...body,title:'different'},{key}),'IDEMPOTENCY_CONFLICT')
  error(await f.request(invitee,'eventCreate',body),'CALENDAR_UNAVAILABLE')
  const rows=await f.database.admin`SELECT e.public_id AS event_id,e.title,o.original_key,DATE_FORMAT(o.start_at,'%Y-%m-%dT%H:%i:%sZ') AS start_at,
      DATE_FORMAT(o.end_at,'%Y-%m-%dT%H:%i:%sZ') AS end_at,r.tzdb_version,r.occurrence_count
      FROM feishu_admin.cal_event e JOIN feishu_admin.cal_occurrence o ON o.event_id=e.id JOIN feishu_admin.cal_recurrence r ON r.event_id=e.id WHERE e.calendar_id=${cid} ORDER BY o.original_key`
  assertLarkApiData('eventCreate','DST preserves civil time and actual duration. Exactly three committed occurrences after replay',rows,
      ['09','10','11'].map((day,index)=>({event_id:id,title:'Series',original_key:'2030-03-'+day+'T10:00',
        start_at:'2030-03-'+day+'T'+(index===0?'15':'14')+':00:00Z',end_at:'2030-03-'+day+'T'+(index===0?'16':'15')+':00:00Z',
        tzdb_version:process.versions.tz,occurrence_count:3})))
  expect(await f.database.admin`SELECT n.kind,n.recipient_member_id FROM feishu_admin.cal_notification n JOIN feishu_admin.cal_event e ON e.id=n.event_id WHERE e.public_id=${id}`).toEqual([{kind:'invitation',recipient_member_id:invitee.m}])
  expect(await f.database.admin`SELECT COUNT(*) AS n FROM feishu_admin.cal_reminder r JOIN feishu_admin.cal_occurrence o ON o.id=r.occurrence_id JOIN feishu_admin.cal_event e ON e.id=o.event_id WHERE e.public_id=${id} AND r.state='pending'`).toEqual([{n:'3'}])
  const occurrence=success(await f.request(invitee,'eventGet',{event_id:id,original_key:rows[1]!.original_key}))
  expect(new Date(occurrence.time.start_at).toISOString()).toBe('2030-03-10T14:00:00.000Z')
})

async function room(a:CalendarActor,approval=false) {
  const room_id=randomUUID()
  const hours=JSON.stringify(Array.from({length:7},(_,n)=>({weekday:n+1,start:'00:00',end:'23:59'})))
  const [r]=await f.database.admin`INSERT INTO feishu_admin.cal_room(public_id,tenant_id,code,name,building,floor,capacity,equipment,approval_required,timezone,opening_hours,allowed_members)
    VALUES(${room_id},${a.t},${room_id},'room','B','1',4,'[]',${approval},'UTC',${hours},'[]') RETURNING id`
  return {room_id,rid:String(r!.id)}
}
const date=(days=2)=>new Date(Date.now()+86400000*days).toISOString().slice(0,10)
const slot=(start='09:00',end='10:00',days=2)=>({kind:'timed',timezone:'UTC',start_at:date(days)+'T'+start+':00Z',end_at:date(days)+'T'+end+':00Z'})
async function instance(event:string){
 const [row]=await f.database.admin`SELECT o.public_id AS occurrence_id,o.id FROM feishu_admin.cal_occurrence o
    JOIN feishu_admin.cal_event e ON e.id=o.event_id WHERE e.public_id=${event} ORDER BY original_key`
 return {occurrence_id:String(row!.occurrence_id),id:String(row!.id)}
}
it('bookingAttempt / bookingRelease / bookingWindowGet / concurrent claims, adjacency, pending approvals, explicit horizon',async()=>{
  const a=await f.actor(),b=await f.actor(a.t),outsider=await f.actor()
  const {calendar_id}=await calendar(a),other=await calendar(b),{room_id,rid}=await room(a)
  const first=success(await f.request(a,'eventCreate',{calendar_id,title:'A',time:slot()}))
  const second=success(await f.request(b,'eventCreate',{calendar_id:other.calendar_id,title:'B',time:slot()}))
  const one=await instance(first.event.id),two=await instance(second.event.id)
  const actions=[a,b].map((u,n)=>({u,occurrence_id:[one,two][n]!.occurrence_id,event_id:[first,second][n]!.event.id,key:randomUUID()}))
  const attempt=async({u,occurrence_id,key}:typeof actions[number])=>success(await f.request(u,'bookingAttempt',{room_id,occurrence_id},{...match(1),key}))
  const outcomes=await Promise.all(actions.map(attempt))
  expect(outcomes.map(r=>r.state).sort()).toEqual(['confirmed','conflict'])
  const winner=outcomes.findIndex(r=>r.state==='confirmed'),current=actions[winner]!
  expect(await attempt(current)).toEqual(outcomes[winner])
  error(await f.request(outsider,'bookingAttempt',{room_id,occurrence_id:one.occurrence_id},match(1)),'EVENT_UNAVAILABLE')
  error(await f.request(current.u,'bookingAttempt',{room_id,occurrence_id:current.occurrence_id},match(2)),'VERSION_CONFLICT')
  const committed=await f.database.admin`SELECT b.public_id AS id,b.state,o.public_id AS occurrence_id,b.failure_code AS reason
      FROM feishu_admin.cal_booking b JOIN feishu_admin.cal_occurrence o ON o.id=b.occurrence_id WHERE b.room_id=${rid} ORDER BY b.state`
  expect(committed).toHaveLength(2)
  assertLarkApiData('bookingAttempt','Only one event owns the exact interval and one durable conflict',
    outcomes.map(({id,state,occurrence_id,reason})=>({id,state,occurrence_id,reason})).sort((a,b)=>a.state.localeCompare(b.state)),
    [...committed].sort((a,b)=>String(a.state).localeCompare(String(b.state))))
  const adjacent=success(await f.request(a,'eventCreate',{calendar_id,title:'C',room_id,time:slot('10:00','11:00')}))
  expect(adjacent.bookings.map((x:any)=>x.state)).toEqual(['confirmed'])
  const pending=await room(a,true)
  const approval=success(await f.request(a,'eventCreate',{calendar_id,title:'D',room_id:pending.room_id,time:slot()}))
  expect(approval.bookings.map((x:any)=>x.state)).toEqual(['pending_approval'])
  const window=success(await f.request(current.u,'bookingWindowGet',{event_id:current.event_id}))
  assertLarkApiData('bookingWindowGet','The only winning occupancy for this event agrees with the room ledger',
     window,{event_id:current.event_id,reserved_until:date(90),future_status:'not_reserved',items:[outcomes[winner]]})
  error(await f.request(outsider,'bookingWindowGet',{event_id:current.event_id}),'EVENT_UNAVAILABLE')
  const future=success(await f.request(a,'eventCreate',{calendar_id,title:'Future',room_id,time:slot('09:00','10:00',90)}))
  expect(future.bookings.map((x:any)=>x.state)).toEqual(['not_reserved'])
  const key=randomUUID()
  const release=()=>f.request(current.u,'bookingRelease',{occurrence_id:current.occurrence_id},{...match(1),key})
  const released=success(await release())
  expect(released.state).toBe('released')
  expect(success(await release())).toEqual(released)
  const [row]=await f.database.admin`SELECT public_id AS id,state,row_version FROM feishu_admin.cal_booking WHERE public_id=${released.id}`
  assertLarkApiData('bookingRelease','Release advances the winner exactly once',row,{id:outcomes[winner].id,state:'released',row_version:'2'})
  error(await f.request(outsider,'bookingRelease',{occurrence_id:current.occurrence_id},match(1)),'EVENT_UNAVAILABLE')
},45000)

it('eventUpdate / reschedule retains event on room conflict and resets only active responses',async()=>{
  const a=await f.actor(),att=await f.actor(a.t),{calendar_id}=await calendar(a),{room_id}=await room(a)
  const invite={identity:await identity(att),participation:'required'}
  const original=success(await f.request(a,'eventCreate',{calendar_id,time:slot(),title:'Original',room_id,attendees:[invite]}))
  const event_id=original.event.id, key=randomUUID()
  const other=success(await f.request(a,'eventCreate',{calendar_id,time:slot('10:00','11:00'),title:'Overlap',room_id}))
  const sql=f.database.admin
  await sql`UPDATE feishu_admin.cal_attendee SET response='accepted',responded_at=now() WHERE attendee_member_id=${att.m}`
  const payload={event_id,time:slot('10:00','11:00'),title:'Shifted',attendee_invite:false}
  error(await f.request(att,'eventUpdate',payload,match(1)),'FORBIDDEN')
  const update=()=>f.request(a,'eventUpdate',payload,{...match(1),key})
  const moved=success(await update())
  expect(success(await update())).toEqual(moved)
  error(await f.request(a,'eventUpdate',payload,match(1)),'VERSION_CONFLICT')
  expect(moved.event).toMatchObject({title:'Shifted',version:2,schedule_version:2,attendee_invite:false,attendees:[{response:'accepted'},{response:'needs_action'}]})
  expect(moved.bookings[0].state).toBe('conflict')
  const rows=await sql`SELECT e.title,b.state,o.snapshot_title,o.schedule_version,e.row_version,r.response
    FROM feishu_admin.cal_event e JOIN feishu_admin.cal_occurrence o ON e.id=o.event_id JOIN feishu_admin.cal_booking b ON b.occurrence_id=o.id
    JOIN feishu_admin.cal_attendee r ON r.event_id=e.id AND r.attendee_member_id=${att.m} WHERE e.public_id=${event_id}`
  assertLarkApiData('eventUpdate','Both event and instance move, rebooking reports a real conflict, attendee resets',
      rows,[{title:'Shifted',state:'conflict',snapshot_title:'Shifted',schedule_version:'2',row_version:'2',response:'needs_action'}])
  expect(await sql`SELECT state FROM feishu_admin.cal_booking WHERE public_id=${other.bookings[0].id}`).toEqual([{state:'confirmed'}])
  const patched=success(await f.request(a,'eventUpdate',{event_id,location:'Only location'},match(2)))
  expect(patched.event).toMatchObject({title:'Shifted',version:3,schedule_version:2,attendee_invite:false,location:'Only location'})
})
it('eventMove / organizerTransfer / old calendar readers lose access and same-tenant editor becomes organizer',async()=>{
  const a=await f.actor(),old=await f.actor(a.t),next=await f.actor(a.t),stranger=await f.actor()
  const primary=await calendar(a),shared=await calendar(a,'shared'),sql=f.database.admin
  for(const [cal,actor,role] of [[primary,old,'reader'],[shared,next,'editor']] as const){
    await sql`INSERT INTO feishu_admin.cal_grant(public_id,tenant_id,calendar_id,subject_tenant_id,subject_member_id,role,grantor_tenant_id,grantor_member_id)
      VALUES(${randomUUID()},${a.t},${cal.cid},${a.t},${actor.m},${role},${a.t},${a.m})`
  }
  const created=success(await f.request(a,'eventCreate',{calendar_id:primary.calendar_id,time:slot(),title:'Shift'}))
  const event_id=created.event.id
  expect(success(await f.request(old,'eventGet',{event_id})).id).toBe(event_id)
  const move={event_id,target_calendar_id:shared.calendar_id,confirm_audience_expansion:true}
  error(await f.request(a,'eventMove',{...move,confirm_audience_expansion:false},match(1)),'VALIDATION')
  error(await f.request(old,'eventMove',move,match(1)),'FORBIDDEN')
  const response=success(await f.request(a,'eventMove',move,match(1)))
  const rows=await sql`SELECT e.public_id,c.public_id AS calendar_id,e.row_version FROM feishu_admin.cal_event e
     JOIN feishu_admin.cal_calendar c ON c.id=e.calendar_id WHERE e.public_id=${event_id}`
  assertLarkApiData('eventMove','Stable event ID now resolves to target calendar',rows,[{public_id:event_id,calendar_id:response.calendar_id,row_version:'2'}])
  expect(response.calendar_id).toBe(shared.calendar_id)
  error(await f.request(old,'eventGet',{event_id}),'EVENT_UNAVAILABLE')
  const change={event_id,new_organizer:await identity(next),confirm:true}
  error(await f.request(a,'organizerTransfer',{...change,new_organizer:await identity(stranger)},match(2)),'INVALID_ORGANIZER')
  const key=randomUUID()
  const transfer=()=>f.request(a,'organizerTransfer',change,{...match(2),key})
  const assigned=success(await transfer())
  expect(assigned.organizer).toEqual(change.new_organizer)
  expect(success(await transfer())).toEqual(assigned)
  const att=await sql`SELECT e.organizer_member_id,a.attendee_member_id,a.response FROM feishu_admin.cal_event e
      JOIN feishu_admin.cal_attendee a ON a.event_id=e.id WHERE e.public_id=${event_id} ORDER BY a.id`
  assertLarkApiData('organizerTransfer','Old organizer remains an attendee. New organizer accepted once',
      att,[a,next].map(x=>({organizer_member_id:next.m,attendee_member_id:x.m,response:'accepted'})))
})

it('eventCancel / eventCopy / one cancelled instance releases only its room. Copy re-authorizes attendees',async()=>{
  const a=await f.actor(),att=await f.actor(a.t),unauthorized=await f.actor()
  const {calendar_id}=await calendar(a),{room_id}=await room(a),sql=f.database.admin
  const source=success(await f.request(a,'eventCreate',{title:'Series',calendar_id,time:slot(),room_id,recurrence:{frequency:'daily',interval:1,count:3},
    attendees:[{identity:await identity(att),participation:'optional'}]}))
  const event_id=source.event.id,original_key=date(3)+'T09:00',key=randomUUID()
  const cancel={event_id,scope:'single',original_key}
  error(await f.request(att,'eventCancel',cancel,match(1)),'FORBIDDEN')
  const perform=()=>f.request(a,'eventCancel',cancel,{...match(1),key})
  expect(success(await perform())).toEqual({id:event_id,version:2,replayed:false})
  expect(success(await perform())).toEqual({id:event_id,version:2,replayed:true})
  expect(success(await f.request(att,'eventGet',{event_id,original_key})).state).toBe('cancelled')
  const rows=await sql`SELECT o.state,b.state AS occupancy FROM feishu_admin.cal_event e JOIN feishu_admin.cal_occurrence o ON o.event_id=e.id
    JOIN feishu_admin.cal_booking b ON b.occurrence_id=o.id WHERE e.public_id=${event_id} ORDER BY original_key`
  assertLarkApiData('eventCancel','Only selected instance released, unchanged sibling occupations',rows,
    ['active','cancelled','active'].map(state=>({state,occupancy:state==='active'?'confirmed':'released'})))
  expect(await sql`SELECT n.kind FROM feishu_admin.cal_notification n JOIN feishu_admin.cal_event e ON n.event_id=e.id
     WHERE n.recipient_member_id=${att.m} AND e.public_id=${event_id} AND n.kind='cancellation'`).toHaveLength(1)
  const copy={event_id,original_key,confirm_attendees:true,overrides:{title:'Copy',time:slot('11:00','12:00')}}
  error(await f.request(unauthorized,'eventCopy',copy),'EVENT_UNAVAILABLE')
  const duplicated=success(await f.request(a,'eventCopy',copy,{key}))
  expect(duplicated.event.id).not.toBe(event_id)
  expect(duplicated.event).not.toHaveProperty('recurrence')
  expect(duplicated.event).toMatchObject({title:'Copy',state:'active',attendees:[{response:'accepted'},{response:'needs_action'}]})
  expect(success(await f.request(a,'eventCopy',copy,{key}))).toEqual(duplicated)
  const copied=await sql`SELECT e.title,e.organizer_member_id,r.id AS rule_id,b.id AS booking_id FROM feishu_admin.cal_event e
    JOIN feishu_admin.cal_occurrence o ON o.event_id=e.id LEFT JOIN feishu_admin.cal_recurrence r ON r.event_id=e.id
    LEFT JOIN feishu_admin.cal_booking b ON b.occurrence_id=o.id WHERE e.public_id=${duplicated.event.id}`
  assertLarkApiData('eventCopy','One independent occurrence without inherited recurrence or room claim',copied,[{title:'Copy',organizer_member_id:a.m,rule_id:null,booking_id:null}])
  expect(success(await f.request(a,'eventCancel',{event_id,scope:'all'},match(2))).version).toBe(3)
  expect(success(await f.request(a,'eventGet',{event_id})).state).toBe('cancelled')
},45000)


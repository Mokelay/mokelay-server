import {randomUUID} from 'node:crypto'
import {expect,it} from 'vitest'
import {calendarFixture,type CalendarActor} from '../helpers/calendar-fixture'
import {assertLarkApiData} from '../helpers/lark-evidence'

const f=calendarFixture(['freeBusyGet','slotSuggest'],{extraContracts:['contracts/calendar/db-read-calendar-busy-subject.json','contracts/calendar/db-read-calendar-busy-facts.json']})
const ok=(v:any)=>{expect(v,JSON.stringify(v)).toMatchObject({ok:true});return v.data}
const denied=(v:any,code:string)=>expect(v,JSON.stringify(v)).toMatchObject({ok:false,error:{code}})
const at=(hours:string)=>'2030-01-01T'+hours+':00Z'
const span=(start:string,end:string)=>({start_at:at(start),end_at:at(end)})
const window=span('09:00','12:00')
async function identity(a:CalendarActor){
 const [row]=await f.database.admin`SELECT m.public_id AS member_id,t.public_id AS tenant_id FROM feishu_admin.member m
 JOIN feishu_admin.tenant t ON m.tenant_id=t.id WHERE m.id=${a.m}`
 return {tenant_id:row!.tenant_id,member_id:row!.member_id}
}
async function calendar(a:CalendarActor){
 const [row]=await f.database.admin`INSERT INTO feishu_admin.cal_calendar(public_id,tenant_id,owner_tenant_id,owner_member_id,kind,name,timezone,internal_visibility)
 VALUES(${randomUUID()},${a.t},${a.t},${a.m},'primary','My calendar','UTC','free_busy') RETURNING id`
 return String(row!.id)
}
async function meeting(a:CalendarActor,cid:string,start:string,end:string){
 const sql=f.database.admin,from=new Date(at(start)),until=new Date(at(end))
 const [row]=await sql`INSERT INTO feishu_admin.cal_event(public_id,tenant_id,calendar_id,organizer_tenant_id,organizer_member_id,title,description_ast,time_kind,timezone,start_at,end_at,visibility)
 VALUES(${randomUUID()},${a.t},${cid},${a.t},${a.m},'Confidential','{}','timed','UTC',${from},${until},'private') RETURNING id`
 const eid=String(row!.id)
 const [occ]=await sql`INSERT INTO feishu_admin.cal_occurrence(public_id,tenant_id,event_id,original_key,time_kind,timezone,start_at,end_at,snapshot_title,materialized_at)
 VALUES(${randomUUID()},${a.t},${eid},${at(start)},'timed','UTC',${from},${until},'Confidential',now()) RETURNING id`
 return {eid,oid:String(occ!.id)}
}
it('AC-CAL-BUSY-INTERVALS: owner, independent permission, event merges, no title/ID, required and optional conflicts',async()=>{
 const a=await f.actor(),b=await f.actor(a.t),c=await f.actor(),sql=f.database.admin
 const ia=await identity(a),ib=await identity(b),ic=await identity(c)
 const aid=await calendar(a),bid=await calendar(b);await calendar(c)
 await meeting(a,aid,'09:15','10:00')
 await meeting(a,aid,'09:45','10:15')
 await meeting(b,bid,'10:30','11:00')
 const response=ok(await f.request(a,'freeBusyGet',{...window,people:[ia,ib,ic]}))
 const known={state:'known',working_hours:[window]}
 expect(response.people).toEqual([
  {...known,identity:ia,blocks:[span('09:15','10:15')]},
  {...known,identity:ib,blocks:[span('10:30','11:00')]},
  {identity:ic,state:'unknown',blocks:[],working_hours:[]}])
 const raw=await sql`SELECT o.start_at,o.end_at FROM feishu_admin.cal_occurrence o JOIN feishu_admin.cal_event e ON o.event_id=e.id
 WHERE e.calendar_id=${aid} ORDER BY o.start_at`
 const time=(x:any)=>new Date(x).toISOString()
 assertLarkApiData('freeBusyGet','Adjacent or overlapping occupied intervals merged without title or identity leak',
    [time(response.people[0].blocks[0].start_at),time(response.people[0].blocks[0].end_at)],[time(raw[0]!.start_at),time(raw[1]!.end_at)])
 const query={...window,timezone:'UTC',duration_minutes:30,required:[ia],optional:[ib]}
 const slots=ok(await f.request(a,'slotSuggest',query))
 expect(slots.items[0]).toEqual({...span('10:15','10:45'),all_required_known:true,optional_conflicts:[ib]})
 expect(slots.items.at(-1)).toEqual({...span('11:30','12:00'),all_required_known:true,optional_conflicts:[]})
 const am=await sql`SELECT end_at FROM feishu_admin.cal_occurrence WHERE tenant_id=${a.t} AND snapshot_title='Confidential' ORDER BY end_at`
 assertLarkApiData('slotSuggest','First slot starts at merged mandatory busy end, optional conflict is advisory',
    [time(slots.items[0].start_at),slots.items[0].optional_conflicts],[time(am[1]!.end_at),[ib]])
 expect(ok(await f.request(a,'slotSuggest',{...query,required:[ia,ic]}))).toMatchObject({items:[],unknown_required:[ic]})
 denied(await f.request(a,'freeBusyGet',{...window,people:[ia],end_at:'2031-01-01T00:00:00Z'}),'RANGE_TOO_LARGE')
})
it('AC-CAL-BUSY-SCHEDULE: remote invitation, per-instance RSVP overrides range rule, removal and policy revocation',async()=>{
 const a=await f.actor(),b=await f.actor(),sql=f.database.admin
 const aid=await calendar(a);await calendar(b)
 const {eid,oid}=await meeting(a,aid,'10:00','11:00')
 await sql`INSERT INTO feishu_admin.cal_attendee(public_id,tenant_id,event_id,attendee_tenant_id,attendee_member_id,participation,response)
 VALUES(${randomUUID()},${a.t},${eid},${b.t},${b.m},'required','accepted')`
 const ib=await identity(b),check=async()=>ok(await f.request(b,'freeBusyGet',{...window,people:[ib]})).people[0].blocks
 expect(await check()).toEqual([span('10:00','11:00')])
 await sql`INSERT INTO feishu_admin.cal_response_rule(public_id,tenant_id,event_id,attendee_tenant_id,attendee_member_id,start_key,response,schedule_version)
 VALUES(${randomUUID()},${a.t},${eid},${b.t},${b.m},${at('09:00')},'declined',1)`
 expect(await check()).toEqual([])
 await sql`INSERT INTO feishu_admin.cal_rsvp(public_id,tenant_id,occurrence_id,attendee_tenant_id,attendee_member_id,response,responding_schedule_version,responded_at)
 VALUES(${randomUUID()},${a.t},${oid},${b.t},${b.m},'accepted',1,now())`
 expect(await check()).toEqual([span('10:00','11:00')])
 await sql`INSERT INTO feishu_admin.cal_policy(public_id,tenant_id,external_allowed) VALUES(${randomUUID()},${a.t},false)`
 expect(await check()).toEqual([])
 await sql`UPDATE feishu_admin.cal_policy SET external_allowed=true,row_version=row_version+1 WHERE tenant_id=${a.t}`
 await sql`UPDATE feishu_admin.cal_attendee SET left_at=now(),response='left',row_version=row_version+1 WHERE event_id=${eid}`
 expect(await check()).toEqual([])
 const live=await sql`SELECT response FROM feishu_admin.cal_attendee WHERE event_id=${eid} AND left_at IS NOT NULL`
 assertLarkApiData('freeBusyGet','Departed participant removal wins over older accepted instance',live,[{response:'left'}])
})

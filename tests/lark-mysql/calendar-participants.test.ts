import { expect,it } from 'vitest'
import { randomUUID } from 'node:crypto'
import { assertLarkApiData } from '../helpers/lark-evidence'
import { calendarFixture } from '../helpers/calendar-fixture'

const f=calendarFixture("candidateList attendeeAdd attendeeRemove attendeeLeave rsvpSet eventGet".split(" "))
const ok=(response:any)=>{expect(response,JSON.stringify(response)).toMatchObject({ok:true});return response.data}
const fail=(v:any,code:string)=>expect(v,JSON.stringify(v)).toMatchObject({ok:false,error:{code}})
const match=(version:number,key=randomUUID())=>({ifMatch:'"'+version+'"',key})
const input={name:'产品发布',timezone:'Asia/Shanghai'}

async function identity(a:{m:string}){
 const [row]=await f.database.admin`SELECT t.public_id AS tenant_id,m.public_id AS member_id FROM feishu_admin.member m
 JOIN feishu_admin.tenant t ON t.id=m.tenant_id WHERE m.id=${a.m}`
 return row!
}
async function seed(){
 const owner=await f.actor(),peer=await f.actor(owner.t),other=await f.actor(owner.t),sql=f.database.admin,event_id=randomUUID()
 const [cal]=await sql`INSERT INTO feishu_admin.cal_calendar(public_id,tenant_id,owner_tenant_id,owner_member_id,kind,name,timezone)
  VALUES(${randomUUID()},${owner.t},${owner.t},${owner.m},'primary','Primary','UTC') RETURNING id`
 const [e]=await sql`INSERT INTO feishu_admin.cal_event(public_id,tenant_id,calendar_id,organizer_tenant_id,organizer_member_id,title,description_ast,time_kind,timezone,start_at,end_at)
  VALUES(${event_id},${owner.t},${String(cal!.id)},${owner.t},${owner.m},'Interview','[]','timed','UTC','2030-01-01 10:00','2030-01-01 11:00') RETURNING id`
 const id=String(e!.id)
 await sql`INSERT INTO feishu_admin.cal_attendee(public_id,tenant_id,event_id,attendee_tenant_id,attendee_member_id,response)
   VALUES(${randomUUID()},${owner.t},${id},${owner.t},${owner.m},'accepted')`
 return {owner,peer,other,sql,event_id,id}
}
it('CAL-INVITE · directory projection, no spoofed identity, duplicate invite and targeted removal',async()=>{
 const {owner,peer,other,sql,event_id,id}=await seed()
 const target=await identity(peer)
 const page=ok(await f.request(owner,'candidateList',{event_id}))
 const candidate=page.items.find((v:any)=>v.identity.member_id===target.member_id)
 expect(candidate).toMatchObject({identity:target,external:false,can_invite:true})
 assertLarkApiData('candidateList','Exact visible peer name and member identity from the local directory',
  await sql`SELECT display_name,public_id FROM feishu_admin.member WHERE id=${peer.m}`,
  [{display_name:candidate.display_name,public_id:target.member_id}])
 const invite={identity:target,participation:'required'}
 const body={event_id,attendees:[invite,invite,{identity:await identity(other),participation:'optional'}]}
 const opts=match(1)
 const event=ok(await f.request(owner,'attendeeAdd',body,opts))
 expect(event.attendees).toHaveLength(3)
 expect(event.version).toBe(2)
 expect(ok(await f.request(owner,'attendeeAdd',body,opts))).toEqual(event)
 fail(await f.request(owner,'attendeeAdd',body,match(1)),'VERSION_CONFLICT')
 assertLarkApiData('attendeeAdd','One invitation per distinct invitee and no extra action on replay',
   await sql`SELECT a.attendee_member_id,a.participation,a.response,n.kind FROM feishu_admin.cal_attendee a
   JOIN feishu_admin.cal_notification n ON n.event_id=a.event_id AND n.recipient_member_id=a.attendee_member_id
   WHERE a.event_id=${id} ORDER BY a.id`,[peer,other].map((p,i)=>({attendee_member_id:p.m,participation:i?'optional':'required',response:'needs_action',kind:'invitation'})))
 const remove={event_id,identity:target}
 fail(await f.request(peer,'attendeeRemove',remove,match(2)),'FORBIDDEN')
 fail(await f.request(owner,'attendeeRemove',{event_id,identity:await identity(owner)},match(2)),'INVALID_ORGANIZER')
 expect(ok(await f.request(owner,'attendeeRemove',remove,match(2)))).toMatchObject({version:3,replayed:false})
 fail(await f.request(peer,'eventGet',{event_id}),'EVENT_UNAVAILABLE')
 assertLarkApiData('attendeeRemove','Only the named attendee left, organizer and other attendee stayed',
   await sql`SELECT attendee_member_id,response FROM feishu_admin.cal_attendee WHERE event_id=${id} ORDER BY id`,
   [owner,peer,other].map((a,i)=>({attendee_member_id:a.m,response:['accepted','left','needs_action'][i]})))
},60000)
it('CAL-RSVP · interval split, override precedence, cancelling only matching future reminders and leaving',async()=>{
 const {owner,peer,sql,event_id,id}=await seed()
 await sql`INSERT INTO feishu_admin.cal_attendee(public_id,tenant_id,event_id,attendee_tenant_id,attendee_member_id)
   VALUES(${randomUUID()},${owner.t},${id},${peer.t},${peer.m})`
 const keys=['2030-01-01T10:00','2030-01-02T10:00','2030-01-03T10:00']
 for(const key of keys){
   const [occ]=await sql`INSERT INTO feishu_admin.cal_occurrence(public_id,tenant_id,event_id,original_key,time_kind,timezone,start_at,end_at,snapshot_title,materialized_at)
    VALUES(${randomUUID()},${owner.t},${id},${key},'timed','UTC',${key},${key.replace('10:','11:')},'Interview',NOW()) RETURNING id`
   for(const a of [peer,owner])await sql`INSERT INTO feishu_admin.cal_reminder(public_id,tenant_id,occurrence_id,recipient_tenant_id,recipient_member_id,reminder_key,fire_at,schedule_version)
     VALUES(${randomUUID()},${owner.t},${String(occ!.id)},${a.t},${a.m},'before:5',${key},1)`
 }
 const answer=(v:number,scope:string,response:string,original_key?:string)=>f.request(peer,'rsvpSet',{event_id,scope,response,original_key},match(v))
 fail(await answer(1,'following','accepted'),'VALIDATION')
 fail(await answer(2,'all','accepted'),'VERSION_CONFLICT')
 expect(ok(await answer(1,'following','accepted',keys[0])).version).toBe(2)
 expect(ok(await answer(2,'following','tentative',keys[2])).version).toBe(3)
 expect(ok(await answer(3,'single','declined',keys[1])).version).toBe(4)
 assertLarkApiData('rsvpSet','Distinct end-exclusive ranges and an instance-specific override with one reminder cancelled',
  [await sql`SELECT start_key,end_key,response FROM feishu_admin.cal_response_rule WHERE event_id=${id} AND attendee_member_id=${peer.m} ORDER BY start_key`,
   await sql`SELECT o.original_key,r.response,m.state FROM feishu_admin.cal_occurrence o JOIN feishu_admin.cal_rsvp r ON r.occurrence_id=o.id
    JOIN feishu_admin.cal_reminder m ON m.occurrence_id=o.id AND m.recipient_member_id=r.attendee_member_id WHERE o.event_id=${id}`],
  [[{start_key:keys[0],end_key:keys[2],response:'accepted'},{start_key:keys[2],end_key:null,response:'tentative'}],
    [{original_key:keys[1],response:'declined',state:'cancelled'}]])
 expect(ok(await f.request(peer,'attendeeLeave',{event_id,scope:'all'},match(4))).version).toBe(5)
 assertLarkApiData('attendeeLeave','Only departing member reminders cancelled and overrides cleared',
  [await sql`SELECT m.recipient_member_id,m.state FROM feishu_admin.cal_reminder m JOIN feishu_admin.cal_occurrence o ON m.occurrence_id=o.id WHERE o.event_id=${id} ORDER BY m.id`,
   await sql`SELECT id FROM feishu_admin.cal_response_rule WHERE event_id=${id}`,
   await sql`SELECT r.id FROM feishu_admin.cal_rsvp r JOIN feishu_admin.cal_occurrence o ON o.id=r.occurrence_id WHERE o.event_id=${id}`],
  [keys.flatMap(()=>[{recipient_member_id:peer.m,state:'cancelled'},{recipient_member_id:owner.m,state:'pending'}]),[],[]])
},60000)

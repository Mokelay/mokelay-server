import {randomUUID} from 'node:crypto'
import {expect,it} from 'vitest'
import {calendarFixture,type CalendarActor} from '../helpers/calendar-fixture'
import {assertLarkApiData} from '../helpers/lark-evidence'
import {grantMessengerAdmin} from '../helpers/messenger-admin'

const ops=['roomList','roomAvailability','roomDeviceList','roomDeviceCreate','roomDeviceUpdate','roomDeviceDelete','roomCreate','roomUpdate','roomAdminsSet','roomGet','roomHierarchyList','roomHierarchyCreate','roomHierarchyUpdate','roomHierarchyDelete']
const f=calendarFixture(ops), request=f.request
const ok=(v:any)=>{expect(v,JSON.stringify(v)).toMatchObject({ok:true});return v.data}
const denied=(v:any,code:string)=>expect(v,JSON.stringify(v)).toMatchObject({ok:false,error:{code}})
async function administrator(){return grantMessengerAdmin(f,await f.actor(),'calendar.resources.manage')}
const v1={ifMatch:'"1"'}
it('AC-CAL-ROOM-HIERARCHY: MFA, tree, cycles, CAS, deletion and receipt replay',async()=>{
 const a=await administrator(), b=await f.actor(a.t), sql=f.database.admin
 denied(await request(b,'roomHierarchyList'),'MFA_REQUIRED')
 const key=randomUUID(), data={name:'Campus',settings:{approval_required:true,max_duration_minutes:60}}
 const root=ok(await request(a,'roomHierarchyCreate',data,{key}))
 expect(root).toMatchObject({...data,sort_order:0,version:1})
 expect(ok(await request(a,'roomHierarchyCreate',data,{key}))).toEqual(root)
 denied(await request(a,'roomHierarchyCreate',{...data,name:'Campus2'},{key}),'IDEMPOTENCY_CONFLICT')
 const attrs={name:'North',parent_id:root.id,sort_order:3}
 const child=ok(await request(a,'roomHierarchyCreate',attrs))
 const live=await sql`SELECT c.public_id AS id,p.public_id AS parent_id,c.name,c.sort_order FROM feishu_admin.cal_room_hierarchy c
   JOIN feishu_admin.cal_room_hierarchy p ON p.id=c.parent_id WHERE c.tenant_id=${a.t}`
 assertLarkApiData('roomHierarchyCreate','Persisted child and internal parent mapped to correct public identity',live,[{id:child.id,...attrs}])
 denied(await request(a,'roomHierarchyUpdate',{hierarchy_id:root.id,parent_id:child.id},v1),'VALIDATION')
 denied(await request(a,'roomHierarchyDelete',{hierarchy_id:root.id},v1),'VALIDATION')
 const updated=ok(await request(a,'roomHierarchyUpdate',{hierarchy_id:child.id,name:'South'},v1))
 expect(updated).toEqual({...child,name:'South',version:2})
 denied(await request(a,'roomHierarchyUpdate',{hierarchy_id:child.id,name:'North'},v1),'VERSION_CONFLICT')
 const dataAfter=(await sql`SELECT public_id AS id,name,row_version AS version FROM feishu_admin.cal_room_hierarchy WHERE tenant_id=${a.t} ORDER BY sort_order`).map(x=>({...x,version:Number(x.version)}))
 const expected=[root,updated].map(({id,name,version})=>({id,name,version}))
 assertLarkApiData('roomHierarchyUpdate','Acyclic parent persisted, exactly one CAS change, stale update leaves current version intact',dataAfter,expected)
 const first=ok(await request(a,'roomHierarchyList',{limit:1}))
 expect(first).toMatchObject({items:[root],total_visible:2})
 const last=ok(await request(a,'roomHierarchyList',{limit:1,cursor:first.next_cursor}))
 expect(last).toEqual({items:[updated],total_visible:2,next_cursor:''})
 assertLarkApiData('roomHierarchyList','All authorized hierarchy entries in DB order',first.items.concat(last.items).map(({id,name,version}:any)=>({id,name,version})),dataAfter)
 const opts={key:randomUUID(),ifMatch:'"2"'}
 expect(ok(await request(a,'roomHierarchyDelete',{hierarchy_id:child.id},opts))).toMatchObject({id:child.id,replayed:false})
 expect(ok(await request(a,'roomHierarchyDelete',{hierarchy_id:child.id},opts))).toMatchObject({id:child.id,replayed:true})
 const left=await sql`SELECT public_id AS id FROM feishu_admin.cal_room_hierarchy WHERE tenant_id=${a.t}`
 assertLarkApiData('roomHierarchyDelete','Leaf only deleted, root preserved',left,[{id:root.id}])
})

const roomData=(fields:Record<string,unknown>={})=>({code:randomUUID(),name:'Conference',building:'A',floor:'F2',capacity:8,timezone:'Asia/Shanghai',...fields})
async function identity(a:CalendarActor){
 const [row]=await f.database.admin`SELECT m.public_id AS member_id,t.public_id AS tenant_id FROM feishu_admin.member m
 JOIN feishu_admin.tenant t ON m.tenant_id=t.id WHERE m.id=${a.m}`
 return {tenant_id:row!.tenant_id,member_id:row!.member_id}
}
it('AC-CAL-ROOM-SCOPE: nearest inherited setting, whitelist intersection, CAS and replacement rollback',async()=>{
 const a=await administrator(),b=await f.actor(a.t),c=await f.actor(a.t),outside=await f.actor(),sql=f.database.admin
 const ib=await identity(b),ic=await identity(c),other=await identity(outside)
 const root=ok(await request(a,'roomHierarchyCreate',{name:'Main',settings:{max_duration_minutes:60,approval_required:true}}))
 const child=ok(await request(a,'roomHierarchyCreate',{name:'Annex',parent_id:root.id,settings:{max_duration_minutes:90}}))
 const data=roomData({hierarchy_id:child.id,allowed_members:[ib],equipment:['screen']})
 denied(await request(a,'roomCreate',{...data,timezone:'Bad/Timezone'}),'VALIDATION')
 const key=randomUUID(),room=ok(await request(a,'roomCreate',data,{key}))
 expect(room).toMatchObject({...data,can_book:false,admins:[],approval_required:true,max_duration_minutes:90,horizon_days:90,version:1})
 expect(ok(await request(a,'roomCreate',data,{key}))).toEqual(room)
 denied(await request(a,'roomCreate',data),'VALIDATION')
 denied(await request(a,'roomHierarchyDelete',{hierarchy_id:child.id},v1),'VALIDATION')
 const live=await sql`SELECT r.public_id AS id,h.public_id AS parent,r.max_duration_minutes AS duration,
 r.approval_required AS approval FROM feishu_admin.cal_room r JOIN feishu_admin.cal_room_hierarchy h ON h.id=r.hierarchy_id WHERE r.tenant_id=${a.t}`
 assertLarkApiData('roomCreate','Scoped public hierarchy resolved, inherited enabled approval and nearest duration materialized once',
  live.map(row=>({...row,approval:Boolean(row.approval)})),[{id:room.id,parent:child.id,duration:90,approval:true}])
 const target={room_id:room.id},visible=ok(await request(b,'roomGet',target))
 expect(visible.can_book).toBe(true)
 for(const field of ['booking_scope_id','allowed_members','admins'])expect(visible).not.toHaveProperty(field)
 denied(await request(c,'roomGet',target),'ROOM_UNAVAILABLE')
 denied(await request(outside,'roomGet',target),'ROOM_UNAVAILABLE')
 const [current]=await sql`SELECT allowed_members,name,public_id FROM feishu_admin.cal_room WHERE public_id=${room.id}`
 assertLarkApiData('roomGet','Allowed viewer sees projected row but no management settings',
  {id:visible.id,name:visible.name,can_book:visible.can_book},{id:current!.public_id,name:current!.name,can_book:JSON.stringify(current!.allowed_members).includes(String(ib.member_id))})
 denied(await request(a,'roomUpdate',{...target,enabled:false},v1),'VALIDATION')
 const edited=ok(await request(a,'roomUpdate',{...target,name:'Renamed',approval_required:false},v1))
 expect(edited).toEqual({...room,name:'Renamed',approval_required:false,version:2})
 denied(await request(a,'roomUpdate',{...target,name:'Stale'},v1),'VERSION_CONFLICT')
 const changed=await sql`SELECT name,row_version AS version,approval_required AS approval FROM feishu_admin.cal_room WHERE public_id=${room.id}`
 assertLarkApiData('roomUpdate','CAS changed version once, explicit false persisted',changed.map(r=>[r.name,Number(r.version),Number(r.approval)]),[['Renamed',2,0]])
 const admin=ok(await request(a,'roomAdminsSet',{...target,members:[ib]},{ifMatch:'"2"'}))
 expect(admin).toEqual({...edited,admins:[ib],version:3})
 denied(await request(a,'roomAdminsSet',{...target,members:[ic,other]},{ifMatch:'"3"'}),'VALIDATION')
 const admins=await sql`SELECT a.member_id,r.row_version AS version FROM feishu_admin.cal_room_admin a
 JOIN feishu_admin.cal_room r ON a.room_id=r.id WHERE r.public_id=${room.id}`
 assertLarkApiData('roomAdminsSet','Cross-tenant replacement rolled back prior delete and first inserted valid member',admins.map(x=>[String(x.member_id),Number(x.version)]),[[b.m,3]])
})

function iso(day:string,hour:number){return day+'T'+String(hour).padStart(2,'0')+':00:00Z'}
function daysFuture(n:number){return new Date(Date.now()+86400000*n).toISOString().slice(0,10)}
const wholeWeek=Array.from({length:7},(_,i)=>({weekday:i+1,start:'00:00',end:'24:00'}))
it('AC-CAL-ROOM-TIME: scoped room pages, clipped blocked interval and exclusive boundary',async()=>{
 const a=await administrator(),b=await f.actor(a.t),sql=f.database.admin,identityA=await identity(a)
 const base=roomData({equipment:['screen'],timezone:'UTC',opening_hours:wholeWeek})
 const room=ok(await request(a,'roomCreate',base))
 ok(await request(a,'roomCreate',{...base,code:randomUUID(),allowed_members:[identityA]}))
 const day=daysFuture(2),after=daysFuture(3)
 await sql`INSERT INTO feishu_admin.cal_room_block(public_id,tenant_id,room_id,start_at,end_at,reason)
  SELECT ${randomUUID()},tenant_id,id,${new Date(iso(day,9))},${new Date(iso(day,11))},'private reason' FROM feishu_admin.cal_room WHERE public_id=${room.id}`
 const filters={equipment:'screen',building:'A',capacity_min:8,start_at:iso(day,11),end_at:iso(day,12)}
 const rooms=ok(await request(b,'roomList',filters))
 expect(rooms).toMatchObject({total_visible:1,items:[{id:room.id,can_book:true}]})
 expect(ok(await request(b,'roomList',{...filters,start_at:iso(day,10)})).items).toEqual([])
 expect(ok(await request(b,'roomList',{equipment:'phone'})).items).toEqual([])
 const ids=await sql`SELECT r.public_id AS id FROM feishu_admin.cal_room r WHERE tenant_id=${a.t} AND JSON_LENGTH(allowed_members)=0`
 assertLarkApiData('roomList','Only visible available room passes equipment, building, occupancy and requester scope',rooms.items.map((r:any)=>({id:r.id})),ids)
 const data=ok(await request(b,'roomAvailability',{room_id:room.id,start:day,end:after,timezone:'UTC'}))
 expect(data).toEqual({room_id:room.id,timezone:'UTC',blocks:[],unavailable:[{start_at:iso(day,9),end_at:iso(day,11)}]})
 const saved=await sql`SELECT start_at,end_at FROM feishu_admin.cal_room_block WHERE tenant_id=${a.t}`
 const asISO=(x:any)=>new Date(x).toISOString()
 assertLarkApiData('roomAvailability','Blocked intervals without reason or organizer identifiers',
  data.unavailable.map((r:any)=>[asISO(r.start_at),asISO(r.end_at)]),saved.map(r=>[asISO(r.start_at),asISO(r.end_at)]))
 denied(await request(b,'roomAvailability',{room_id:room.id,start:day,end:daysFuture(99),timezone:'UTC'}),'RANGE_TOO_LARGE')
})
it('AC-CAL-ROOM-DEVICE: room ownership, privacy, offline activation, disable, re-enable and remove',async()=>{
 const a=await administrator(),b=await f.actor(a.t),sql=f.database.admin
 const room=ok(await request(a,'roomCreate',roomData())),other=ok(await request(a,'roomCreate',roomData()))
 const room_id=room.id,properties={name:'North panel',device_key:randomUUID(),kind:'display'}
 const device=ok(await request(a,'roomDeviceCreate',{room_id,...properties}))
 expect(device).toEqual({room_id,...properties,status:'offline',version:1,id:device.id})
 denied(await request(a,'roomDeviceCreate',{room_id,...properties}),'VALIDATION')
 denied(await request(b,'roomDeviceList',{room_id}),'MFA_REQUIRED')
 const live=async()=>sql`SELECT d.public_id AS id,r.public_id AS room_id,d.device_key,d.status,d.name,d.kind,d.row_version AS version
 FROM feishu_admin.cal_room_device d JOIN feishu_admin.cal_room r ON d.room_id=r.id WHERE d.tenant_id=${a.t}`
 const state=async()=>(await live()).map(r=>({...r,version:Number(r.version)}))
 assertLarkApiData('roomDeviceCreate','One registration for unique tenant key, initially offline',await state(),[device])
 const list=ok(await request(a,'roomDeviceList',{room_id}))
 assertLarkApiData('roomDeviceList','Scoped inventory matches live room device ownership',list.items,await state())
 const target={room_id,device_id:device.id}
 denied(await request(a,'roomDeviceUpdate',{...target,room_id:other.id,enabled:false},v1),'FORBIDDEN')
 const disabled=ok(await request(a,'roomDeviceUpdate',{...target,enabled:false},v1))
 expect(disabled).toEqual({...device,status:'disabled',version:2})
 const enabled=ok(await request(a,'roomDeviceUpdate',{...target,enabled:true},{ifMatch:'"2"'}))
 expect(enabled).toEqual({...device,version:3})
 assertLarkApiData('roomDeviceUpdate','Disable and re-enable cannot manufacture an online status',await state(),[enabled])
 const opts={ifMatch:'"3"',key:randomUUID()}
 expect(ok(await request(a,'roomDeviceDelete',target,opts))).toMatchObject({id:device.id,version:4,replayed:false})
 expect(ok(await request(a,'roomDeviceDelete',target,opts))).toMatchObject({id:device.id,version:4,replayed:true})
 assertLarkApiData('roomDeviceDelete','No residual device registration remains after replay',await state(),[])
})

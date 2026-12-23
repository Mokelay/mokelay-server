import { expect,it } from 'vitest'
import { randomUUID } from 'node:crypto'
import { assertLarkApiData } from '../helpers/lark-evidence'
import { calendarFixture } from '../helpers/calendar-fixture'

const f=calendarFixture("calendarCreate grantUpsert grantRevoke grantList ownerTransfer".split(" "))
const ok=(response:any)=>{expect(response,JSON.stringify(response)).toMatchObject({ok:true});return response.data}
const fail=(v:any,code:string)=>expect(v,JSON.stringify(v)).toMatchObject({ok:false,error:{code}})
const match=(version:number,key=randomUUID())=>({ifMatch:'"'+version+'"',key})
const input={name:'产品发布',timezone:'Asia/Shanghai'}

async function identity(a:{m:string}){
 const [row]=await f.database.admin`SELECT t.public_id AS tenant_id,m.public_id AS member_id FROM feishu_admin.member m
 JOIN feishu_admin.tenant t ON t.id=m.tenant_id WHERE m.id=${a.m}`
 return row!
}
it('CAL-GRANT · managers see participants, others see self, revoke only one source and recheck replay',async()=>{
 const a=await f.actor(),b=await f.actor(a.t),c=await f.actor(a.t),sql=f.database.admin
 const cal=ok(await f.request(a,'calendarCreate',input)),calendar_id=cal.id
 const upsert={calendar_id,subject:await identity(b),role:'editor'}
 fail(await f.request(a,'grantUpsert',upsert,match(1)),'VALIDATION')
 const options=match(1),confirmed={...upsert,confirm_private_access:true}
 const grant=ok(await f.request(a,'grantUpsert',confirmed,options))
 expect(grant).toMatchObject({...upsert,version:1})
 expect(ok(await f.request(a,'grantUpsert',confirmed,options))).toEqual(grant)
 const other={calendar_id,subject:await identity(c),role:'reader'}
 fail(await f.request(b,'grantUpsert',other,match(2)),'FORBIDDEN')
 fail(await f.request(a,'grantUpsert',other,match(1)),'VERSION_CONFLICT')
 const additional=ok(await f.request(a,'grantUpsert',other,match(2)))
 const edited=ok(await f.request(a,'grantUpsert',{...upsert,role:'reader'},match(3)))
 expect(edited).toEqual({...grant,role:'reader',version:2})
 assertLarkApiData('grantUpsert','Only one row per grantee, only successful writes bump ACL and grant versions',
   await sql`SELECT g.public_id,g.role,g.row_version,g.subject_member_id,c.acl_version FROM feishu_admin.cal_grant g
     JOIN feishu_admin.cal_calendar c ON g.calendar_id=c.id WHERE c.public_id=${cal.id} ORDER BY g.id`,
   [{public_id:grant.id,role:'reader',row_version:'2',subject_member_id:b.m,acl_version:'4'},
    {public_id:additional.id,role:'reader',row_version:'1',subject_member_id:c.m,acl_version:'4'}])
 expect(ok(await f.request(a,'grantList',{calendar_id})).items).toEqual([edited,additional])
 const own=ok(await f.request(b,'grantList',{calendar_id}))
 expect(own).toEqual({items:[edited],total_visible:1,next_cursor:''})
 assertLarkApiData('grantList','Non-manager projection equals just the grantee member record',
   await sql`SELECT public_id FROM feishu_admin.cal_grant WHERE subject_member_id=${b.m} AND revoked_at IS NULL`,
   own.items.map((i:any)=>({public_id:i.id})))
 const body={grant_id:grant.id},key=match(2)
 fail(await f.request(b,'grantRevoke',body,key),'FORBIDDEN')
 fail(await f.request(a,'grantRevoke',body,match(1)),'VERSION_CONFLICT')
 expect(ok(await f.request(a,'grantRevoke',body,key))).toEqual({id:grant.id,version:3,replayed:false})
 expect(ok(await f.request(a,'grantRevoke',body,key)).replayed).toBe(true)
 fail(await f.request(b,'grantList',{calendar_id}),'CALENDAR_UNAVAILABLE')
 expect(ok(await f.request(c,'grantList',{calendar_id})).items).toEqual([additional])
 assertLarkApiData('grantRevoke','One ACL increment, removed subject denied while unrelated grant stays live',
   await sql`SELECT g.public_id,IF(g.revoked_at IS NULL,'live','revoked') AS state,c.acl_version FROM feishu_admin.cal_grant g
     JOIN feishu_admin.cal_calendar c ON g.calendar_id=c.id WHERE c.public_id=${cal.id} ORDER BY g.id`,
   [{public_id:grant.id,state:'revoked',acl_version:'5'},{public_id:additional.id,state:'live',acl_version:'5'}])
},60000)
it('CAL-OWNER · same tenant only, former owner retains manager, redundant grant is revoked',async()=>{
 const a=await f.actor(),b=await f.actor(a.t),foreign=await f.actor(),sql=f.database.admin
 const calendar_id=ok(await f.request(a,'calendarCreate',input)).id,subject=await identity(b)
 ok(await f.request(a,'grantUpsert',{calendar_id,subject,role:'reader'},match(1)))
 fail(await f.request(a,'ownerTransfer',{calendar_id,new_owner:await identity(foreign)},match(2)),'INVALID_ORGANIZER')
 const body={calendar_id,new_owner:subject},opts=match(2)
 const v=ok(await f.request(a,'ownerTransfer',body,opts))
 expect(v).toMatchObject({id:calendar_id,owner:subject,version:3,acl_version:3,capabilities:{can_manage:true}})
 expect(ok(await f.request(a,'ownerTransfer',body,opts))).toEqual(v)
 fail(await f.request(a,'ownerTransfer',body,match(3)),'FORBIDDEN')
 assertLarkApiData('ownerTransfer','One new owner, only the old owner has an active manager grant',
   await sql`SELECT c.owner_member_id,g.subject_member_id,g.role,c.row_version FROM feishu_admin.cal_grant g
     JOIN feishu_admin.cal_calendar c ON g.calendar_id=c.id WHERE c.public_id=${calendar_id} AND g.revoked_at IS NULL`,
   [{owner_member_id:b.m,subject_member_id:a.m,role:'manager',row_version:'3'}])
},60000)

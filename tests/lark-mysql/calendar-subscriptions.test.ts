import { randomUUID } from 'node:crypto'
import { expect,it } from 'vitest'
import { calendarFixture,type CalendarActor } from '../helpers/calendar-fixture'
import { assertLarkApiData } from '../helpers/lark-evidence'

const f=calendarFixture(['subscriptionCreate','subscriptionList','subscriptionUpdate','subscriptionDelete'])
async function calendar(role:'primary'|'shared',owner:CalendarActor){
 const db=f.database,calendar_id=randomUUID()
 const [row]=await db.admin`INSERT INTO feishu_admin.cal_calendar(public_id,tenant_id,owner_tenant_id,owner_member_id,kind,name,color,timezone)
     VALUES(${calendar_id},${owner.t},${owner.t},${owner.m},${role},'Private calendar','#00aa55','Asia/Shanghai') RETURNING id`
 return {calendar_id,id:String(row!.id)}
}
it('AC-CAL-SUBSCRIPTION-SUBSCRIBE · personal display, conditional updates, current grant and cancellation',async()=>{
 const db=f.database,owner=await f.actor(),actor=await f.actor(owner.t)
 const {calendar_id,id}=await calendar('shared',owner),body={calendar_id}
 expect(await f.request(actor,'subscriptionCreate',body)).toMatchObject({ok:false,error:{code:'CALENDAR_UNAVAILABLE'}})
 expect(await db.admin`SELECT id FROM feishu_admin.cal_subscription WHERE calendar_id=${id}`).toEqual([])
 await db.admin`INSERT INTO feishu_admin.cal_grant(public_id,tenant_id,calendar_id,subject_tenant_id,subject_member_id,role,grantor_tenant_id,grantor_member_id)
    VALUES(${randomUUID()},${owner.t},${id},${actor.t},${actor.m},'reader',${owner.t},${owner.m})`
 const opts={key:randomUUID()},created=await f.request(actor,'subscriptionCreate',body,opts)
 expect(created,JSON.stringify(created.error)).toMatchObject({ok:true,data:{calendar_id,color:'#00aa55',position:0,visible:true,version:1}})
 expect(await f.request(actor,'subscriptionCreate',body,opts)).toEqual(created)
 const subscription_id=created.data.id
 const rows=()=>db.admin`SELECT s.public_id,s.subscriber_tenant_id,s.subscriber_member_id,s.row_version,s.visible,s.color,s.position,
      IF(s.unsubscribed_at IS NULL,0,1) AS removed,c.color AS original_color,c.row_version AS original_version,g.revoked_at
      FROM feishu_admin.cal_subscription s JOIN feishu_admin.cal_calendar c ON c.id=s.calendar_id
      JOIN feishu_admin.cal_grant g ON g.calendar_id=c.id AND s.subscriber_member_id=g.subject_member_id WHERE c.id=${id}`
 const before={public_id:subscription_id,subscriber_tenant_id:actor.t,subscriber_member_id:actor.m,row_version:'1',visible:true,color:null,position:0,removed:'0',original_color:'#00aa55',original_version:'1',revoked_at:null}
 assertLarkApiData('subscriptionCreate','One personal subscription, untouched grant and shared color',await rows(),[before])
 const args={subscription_id,color:'#c0ffee',visible:false,position:12},cas={ifMatch:'"1"',key:randomUUID()}
 expect(await f.request(owner,'subscriptionUpdate',args,cas)).toMatchObject({ok:false})
 expect(await f.request(actor,'subscriptionUpdate',{...args,color:'#zzzzzz'},cas)).toMatchObject({ok:false,error:{code:'VALIDATION'}})
 const patch=await f.request(actor,'subscriptionUpdate',args,cas)
 expect(patch,JSON.stringify(patch.error)).toEqual({ok:true,data:{calendar_id,id:subscription_id,color:args.color,visible:false,position:12,version:2}})
 expect(await f.request(actor,'subscriptionUpdate',args,cas)).toEqual(patch)
 expect(await f.request(actor,'subscriptionUpdate',{...args,visible:true},cas)).toMatchObject({ok:false,error:{code:'IDEMPOTENCY_CONFLICT'}})
 expect(await f.request(actor,'subscriptionUpdate',args,{ifMatch:'"1"'})).toMatchObject({ok:false,error:{code:'VERSION_CONFLICT'}})
 const partial=await f.request(actor,'subscriptionUpdate',{subscription_id,position:0},{ifMatch:'"2"'})
 expect(partial,JSON.stringify(partial.error)).toEqual({ok:true,data:{...patch.data,version:3,position:0}})
 const after={...before,visible:false,color:args.color,row_version:'3'}
 assertLarkApiData('subscriptionUpdate','Explicit false and zero survive partial updates and CAS failure',await rows(),[after])
 expect(await f.request(actor,'subscriptionList')).toEqual({ok:true,data:{items:[partial.data],total_visible:1,next_cursor:''}})
 expect(await f.request(owner,'subscriptionList')).toMatchObject({ok:true,data:{items:[],total_visible:0}})
 await db.admin`UPDATE feishu_admin.cal_grant SET revoked_at=now() WHERE calendar_id=${id}`
 expect(await f.request(actor,'subscriptionList')).toMatchObject({ok:true,data:{items:[],total_visible:0}})
 expect(await f.request(actor,'subscriptionCreate',body,opts)).toMatchObject({ok:false})
 await db.admin`UPDATE feishu_admin.cal_grant SET revoked_at=NULL WHERE calendar_id=${id}`
 assertLarkApiData('subscriptionList','Revoked users no longer see calendar titles, personal subscription retained',await rows(),[after])
 const cancel={ifMatch:'"3"',key:randomUUID()}
 const result=await f.request(actor,'subscriptionDelete',{subscription_id},cancel)
 expect(result,JSON.stringify(result.error)).toEqual({ok:true,data:{id:subscription_id,version:4,replayed:false}})
 expect(await f.request(actor,'subscriptionDelete',{subscription_id},cancel)).toEqual({ok:true,data:{id:subscription_id,version:4,replayed:true}})
 assertLarkApiData('subscriptionDelete','Soft deletion leaves independent sharing and calendar unchanged',await rows(),[{...after,removed:'1',row_version:'4'}])
 expect(await f.request(actor,'subscriptionList')).toMatchObject({ok:true,data:{items:[]}})
 expect(await f.request(actor,'subscriptionCreate',body)).toMatchObject({ok:true,data:{id:subscription_id,visible:true,color:args.color,version:5}})
},30000)
it('AC-CAL-SUBSCRIPTION-UNSUBSCRIBE · principal calendar cannot be unsubscribed',async()=>{
 const owner=await f.actor(),{calendar_id}=await calendar('primary',owner)
 const res=await f.request(owner,'subscriptionCreate',{calendar_id})
 expect(res,JSON.stringify(res.error)).toMatchObject({ok:true})
 const subscription_id=res.data.id
 expect(await f.request(owner,'subscriptionDelete',{subscription_id},{ifMatch:'"1"'})).toMatchObject({ok:false,error:{code:'PRIMARY_CALENDAR_REQUIRED'}})
 assertLarkApiData('subscriptionDelete','Denied primary unsubscribe leaves the row unchanged',
    await f.database.admin`SELECT row_version,unsubscribed_at FROM feishu_admin.cal_subscription WHERE public_id=${subscription_id}`,
    [{row_version:'1',unsubscribed_at:null}])
},30000)

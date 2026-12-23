import { expect,it } from 'vitest'
import { randomUUID } from 'node:crypto'
import { assertLarkApiData } from '../helpers/lark-evidence'
import { calendarFixture } from '../helpers/calendar-fixture'
import { grantMessengerAdmin } from '../helpers/messenger-admin'

const f=calendarFixture(['contextGet','contextEnsure','preferenceGet','preferenceUpdate','policyGet','policyUpdate'])
const ok=(response:any)=>{expect(response,JSON.stringify(response)).toMatchObject({ok:true});return response.data}
const fails=(v:any,code:string)=>expect(v,JSON.stringify(v)).toMatchObject({ok:false,error:{code}})
const match=(n:number,key=randomUUID())=>({ifMatch:'"'+n+'"',key})

it('CAL-CONTEXT · read-only first view, concurrent ensure creates one primary with exact owner, policy and event',async()=>{
 const a=await f.actor(),other=await f.actor(a.t),sql=f.database.admin
 const initial=ok(await f.request(a,'contextGet'))
 expect(initial).not.toHaveProperty('primary_calendar_id')
 expect(initial).toMatchObject({can_manage_policy:false,can_manage_resources:false,policy:{external_allowed:true,version:1}})
 const [actual]=await sql`SELECT t.public_id tenant_id,m.public_id member_id,
    (SELECT count(*) FROM feishu_admin.cal_calendar WHERE owner_member_id=m.id) n FROM feishu_admin.tenant t JOIN feishu_admin.member m ON m.tenant_id=t.id WHERE m.id=${a.m}`
 assertLarkApiData('contextGet','Trusted actor identity from the web session, GET creates no primary row',actual,{...initial.identity,n:'0'})
 const key=randomUUID()
 const ensure=async(k:string)=>ok(await f.request(a,'contextEnsure',{},{key:k}))
 const [one,two]=await Promise.all([ensure(key),ensure(randomUUID())])
 expect(one).toEqual(two)
 expect(one.primary_calendar_id).toBeTruthy()
 expect(await ensure(key)).toEqual(one)
 expect(ok(await f.request(a,'contextGet'))).toEqual(one)
 expect(ok(await f.request(other,'contextGet'))).not.toHaveProperty('primary_calendar_id')
 const rows=await sql`SELECT c.public_id,c.tenant_id,c.owner_member_id,c.kind,c.internal_visibility,c.external_visibility,c.row_version,
   a.action,e.event_type FROM feishu_admin.cal_calendar c INNER JOIN feishu_admin.cal_activity a ON a.calendar_id=c.id
   INNER JOIN feishu_admin.outbox_event e ON e.aggregate_key=a.event_key WHERE c.tenant_id=${a.t}`
 assertLarkApiData('contextEnsure','One committed primary, single creation event with correct actor and initial privacy',rows,[
  {public_id:one.primary_calendar_id,tenant_id:a.t,owner_member_id:a.m,kind:'primary',internal_visibility:'free_busy',external_visibility:'none',
    row_version:'1',action:'calendar.primary.create',event_type:'calendar.changed'}])
},60000)
it('CAL-PREFERENCE · defaults, own settings only, validate named zones, local intervals, explicit false, idempotent receipt',async()=>{
 const a=await f.actor(),peer=await f.actor(a.t),sql=f.database.admin
 const {version,...defaults}=ok(await f.request(a,'preferenceGet'))
 expect(version).toBe(0)
 expect(defaults.working_hours).toHaveLength(5)
 assertLarkApiData('preferenceGet','Defaults returned without materializing personal settings',await sql`SELECT id FROM feishu_admin.cal_preference WHERE viewer_member_id=${a.m}`,[])
 const input={...defaults,default_view:'month',timezone:'Asia/Shanghai',secondary_zones:['Europe/Paris'],notifications_enabled:false,reminders_enabled:false}
 const key=randomUUID()
 const save=()=>f.request(a,'preferenceUpdate',input,{key})
 expect(ok(await save())).toEqual({...input,version:1})
 expect(ok(await save())).toEqual({...input,version:1})
 fails(await f.request(a,'preferenceUpdate',{...input,default_view:'week'},{key}),'IDEMPOTENCY_CONFLICT')
 for(const patch of [{timezone:'Unknown/Zone'},{secondary_zones:['Asia/Shanghai']},{working_hours:[{weekday:1,start:'18:00',end:'09:00'}]},
   {reminders:[{kind:'before',hour:'9'}]},{viewer_member_id:peer.m}])fails(await f.request(a,'preferenceUpdate',{...input,...patch}),'VALIDATION')
 expect(ok(await f.request(peer,'preferenceGet')).version).toBe(0)
 expect(ok(await f.request(a,'preferenceGet'))).toEqual({...input,version:1})
 const [actual]=await sql`SELECT viewer_member_id,default_view,timezone,row_version,secondary_zones,notifications_enabled,reminders_enabled FROM feishu_admin.cal_preference WHERE tenant_id=${a.t}`
 assertLarkApiData('preferenceUpdate','Only the current viewer, no fallback over disabled switches',
   [actual!.viewer_member_id,actual!.default_view,actual!.timezone,actual!.row_version,Number(actual!.notifications_enabled),Number(actual!.reminders_enabled),
    typeof actual!.secondary_zones==='string'?JSON.parse(actual!.secondary_zones):actual!.secondary_zones],
   [a.m,'month','Asia/Shanghai','1',0,0,input.secondary_zones])
},60000)
it('CAL-POLICY · admin MFA and optimistic version protect tenant policy',async()=>{
 const admin=await grantMessengerAdmin(f,await f.actor(),'calendar.policy.manage'),peer=await f.actor(admin.t),sql=f.database.admin
 fails(await f.request(peer,'policyGet'),'MFA_REQUIRED')
 const before=ok(await f.request(admin,'policyGet'))
 expect(before).toEqual({external_allowed:true,version:1})
 assertLarkApiData('policyGet','Effective default before first policy write',await sql`SELECT id FROM feishu_admin.cal_policy WHERE tenant_id=${admin.t}`,[])
 const key=randomUUID()
 const save=(k=randomUUID())=>f.request(admin,'policyUpdate',{external_allowed:false},match(1,k))
 const after=ok(await save(key))
 expect(after).toEqual({external_allowed:false,version:2})
 expect(ok(await save(key))).toEqual(after)
 fails(await save(),'VERSION_CONFLICT')
 expect(ok(await f.request(peer,'contextGet')).policy).toEqual(after)
 const [row]=await sql`SELECT tenant_id,external_allowed,row_version FROM feishu_admin.cal_policy WHERE tenant_id=${admin.t}`
 assertLarkApiData('policyUpdate','Stale writer and duplicate leave one committed version',
 [row!.tenant_id,Number(row!.external_allowed),row!.row_version],[admin.t,0,'2'])
},60000)

import { randomUUID } from 'node:crypto'
import { expect, it } from 'vitest'
import { tasksFixture } from '../helpers/tasks-fixture'
import { grantMessengerAdmin } from '../helpers/messenger-admin'
import { assertLarkApiData } from '../helpers/lark-evidence'

const f=tasksFixture(['preferenceGet','preferenceUpdate','policyGet','policyUpdate'])
const preferences={changes_enabled:false,reminders_enabled:true,mentions_enabled:false}
const defaults={changes_enabled:true,reminders_enabled:true,mentions_enabled:true}
it('Tasks preferences default to enabled, isolate two viewers, preserve false and replay the committed version',async()=>{
  const a=await f.actor(),b=await f.actor(a.t),sql=f.database.admin
  expect(await f.request(a,'preferenceGet')).toEqual({ok:true,data:{...defaults,version:0}})
  const key=randomUUID()
  const save=(body:object,k:string=randomUUID())=>f.request(a,'preferenceUpdate',{...body},{key:k})
  const [one,two]=await Promise.all([save(preferences,key),save(preferences,key)])
  expect(one).toEqual({ok:true,data:{...preferences,version:1}})
  expect(two).toEqual(one)
  expect(await save(defaults,key)).toMatchObject({ok:false,error:{code:'IDEMPOTENCY_CONFLICT'}})
  const [stored]=await sql`SELECT tenant_id,viewer_tenant_id,viewer_member_id,changes_enabled,reminders_enabled,mentions_enabled,row_version
    FROM feishu_admin.task_preference WHERE tenant_id=${a.t} AND viewer_member_id=${a.m}`
  assertLarkApiData('preferenceUpdate','The two concurrent same-key writes produced a single viewer row',
    [stored!.tenant_id,stored!.viewer_tenant_id,stored!.viewer_member_id,Number(stored!.changes_enabled),Number(stored!.reminders_enabled),
      Number(stored!.mentions_enabled),stored!.row_version],[a.t,a.t,a.m,0,1,0,'1'])
  const result=await f.request(a,'preferenceGet')
  assertLarkApiData('preferenceGet','HTTP reads match the active viewer SQL flags and version',result.data,
    {changes_enabled:!!Number(stored!.changes_enabled),reminders_enabled:!!Number(stored!.reminders_enabled),
      mentions_enabled:!!Number(stored!.mentions_enabled),version:Number(stored!.row_version)})
  expect(await f.request(b,'preferenceGet')).toEqual({ok:true,data:{...defaults,version:0}})
  expect(await save(defaults)).toEqual({ok:true,data:{...defaults,version:2}})
  expect(await save(preferences,key)).toEqual(one)
  expect((await f.request(a,'preferenceGet')).data.version).toBe(2)
  expect((await save({...preferences,viewer_member_id:b.m})).ok).toBe(false)
  expect((await save({mentions_enabled:true})).ok).toBe(false)
  const [proof]=await sql`SELECT COUNT(*) n FROM feishu_admin.task_idempotency WHERE actor_member_id=${a.m} AND operation_id='preferenceUpdate'`
  expect(Number(proof!.n)).toBe(2)
})
it('Tasks external policy requires admin MFA and tenant permission and commits the invalidation and audit once',async()=>{
  const a=await grantMessengerAdmin(f,await f.actor(),'tasks.policy.manage')
  const other=await f.actor(a.t),sql=f.database.admin
  const read=()=>f.request(a,'policyGet')
  const save=(value:boolean,key:string=randomUUID())=>f.request(a,'policyUpdate',{external_allowed:value},{key})
  expect((await f.request(other,'policyGet')).ok).toBe(false)
  expect((await f.request(other,'policyUpdate',{external_allowed:false})).ok).toBe(false)
  expect(await read()).toEqual({ok:true,data:{version:1,external_allowed:true}})
  const key=randomUUID(),saved=await save(false,key)
  expect(saved).toEqual({ok:true,data:{version:2,external_allowed:false}})
  expect(await save(false,key)).toEqual(saved)
  expect(await save(true,key)).toMatchObject({ok:false,error:{code:'IDEMPOTENCY_CONFLICT'}})
  const [row]=await sql`SELECT external_allowed,row_version FROM feishu_admin.task_policy WHERE tenant_id=${a.t}`
  assertLarkApiData('policyGet','Administrator response reflects the real tenant policy',(await read()).data,
    {external_allowed:!!Number(row!.external_allowed),version:Number(row!.row_version)})
  const proof=await sql`SELECT p.row_version,o.event_type,a.actor_member_id,a.action FROM feishu_admin.task_policy p
    JOIN feishu_admin.outbox_event o ON o.tenant_id=p.tenant_id AND o.aggregate_key=p.public_id
    JOIN feishu_admin.audit_event a ON a.tenant_id=p.tenant_id AND a.object_key=p.public_id WHERE p.tenant_id=${a.t}`
  assertLarkApiData('policyUpdate','Policy CAS, Outbox and audit are correlated by tenant and public id',proof,
    [{row_version:'2',event_type:'tasks.policy.changed',actor_member_id:a.m,action:'tasks.policy.update'}])
  expect((await f.request(a,'policyUpdate',{external_allowed:'true'})).ok).toBe(false)
  await sql`UPDATE feishu_admin.admin_assignment SET revoked_at=now() WHERE tenant_id=${a.t} AND member_id=${a.m}`
  expect((await save(false,key)).ok).toBe(false)
  expect((await read()).ok).toBe(false)
  expect(await sql`SELECT row_version FROM feishu_admin.task_policy WHERE tenant_id=${a.t}`).toEqual([{row_version:'2'}])
})

import { randomBytes,randomUUID,createDecipheriv,hkdfSync } from 'node:crypto'
import { beforeAll, expect, it, vi } from 'vitest'
import { realtimeFixture,type RealtimeTestActor } from '../helpers/messenger-realtime-fixture'
import { pushRegister,pushDelete,pushRelease } from '../helpers/messenger-push-release'
import { auditedFetch,assertLarkApiData } from '../helpers/lark-evidence'

const master=randomBytes(32)
beforeAll(()=>{
  vi.stubEnv('LARK_MESSENGER_PUSH_KEY_B64',master.toString('base64'))
  vi.stubEnv('LARK_PUSH_APNS_SANDBOX_URL','http://127.0.0.1:23456/submit')
  vi.stubEnv('LARK_PUSH_APNS_SANDBOX_API_TOKEN',randomBytes(32).toString('base64url'))
  vi.stubEnv('LARK_PUSH_FCM_SANDBOX_URL','')
})
const fixture=realtimeFixture(false,false,pushRelease)
const request=(actor:RealtimeTestActor)=>({device_id:actor.device,provider:'apns',environment:'sandbox',push_token:randomBytes(32).toString('base64url')})
async function post(actor:RealtimeTestActor,uuid:string,body:object,key:string=randomUUID(),cookie=false){
  const response=await auditedFetch(fixture.base+'/api/lark/'+uuid,{method:'POST',headers:{...(cookie?actor.cookie:actor.bearer),
    'Content-Type':'application/json','Idempotency-Key':key},body:JSON.stringify(body)})
  expect(response.status).toBe(200)
  return response.json()
}
async function snapshot(a:RealtimeTestActor){
  const sql=fixture.database.admin
  return {bindings:await sql`SELECT public_id,context_id,identity_tenant_id,member_id,device_id,provider,environment,token_ciphertext,key_ref,active,row_version FROM feishu_admin.msg_device_push WHERE identity_tenant_id=${a.t}`,
    receipts:await sql`SELECT operation_id,state,result_json,request_hash,target_key FROM feishu_admin.msg_idempotency WHERE identity_tenant_id=${a.t} ORDER BY id`}
}
it('TC-MSG-NATIVE-REGISTER binds the native context, seals the token and replaces one channel with an idempotent receipt',async()=>{
  const a=await fixture.actor(),first=request(a),key=randomUUID()
  const result=await post(a,pushRegister,first,key)
  expect(result).toMatchObject({ok:true,data:{id:a.device,version:1}})
  const after=await snapshot(a)
  const row=after.bindings[0]!
  expect(after.bindings).toHaveLength(1)
  expect(JSON.stringify([result,after])).not.toContain(first.push_token)
  expect(String(row.token_ciphertext).startsWith('v1.')).toBe(true)
  const raw=Buffer.from(String(row.token_ciphertext).slice(3),'base64url')
  const keyBytes=Buffer.from(hkdfSync('sha256',master,'mokelay.push.v1','lark.messenger.push.v1',32))
  const dec=createDecipheriv('aes-256-gcm',keyBytes,raw.subarray(0,12))
  dec.setAAD(Buffer.from(['lark.push.v1',a.t,a.m,a.device,a.native,'apns','sandbox'].join(':')))
  dec.setAuthTag(raw.subarray(12,28))
  expect(Buffer.concat([dec.update(raw.subarray(28)),dec.final()]).toString()===first.push_token).toBe(true)
  assertLarkApiData('devicePushRegister','MySQL account, tenant, device, provider and protected token',row,{public_id:row.public_id,
    identity_tenant_id:a.t,member_id:a.m,context_id:a.native,device_id:a.device,provider:'apns',environment:'sandbox',
    token_ciphertext:row.token_ciphertext,key_ref:'lark.messenger.push.v1',active:true,row_version:'1'})
  expect(await post(a,pushRegister,first,key)).toEqual(result)
  expect(await post(a,pushRegister,request(a),key)).toMatchObject({ok:false,error:{code:'IDEMPOTENCY_CONFLICT'}})
  expect(await snapshot(a)).toEqual(after)
  expect(await post(a,pushRegister,request(a))).toMatchObject({ok:true,data:{id:a.device,version:2}})
  const replaced=await snapshot(a)
  expect(replaced.bindings).toHaveLength(1)
  expect(replaced.bindings[0]!.token_ciphertext).not.toBe(row.token_ciphertext)
  expect(replaced.bindings[0]).toMatchObject({public_id:row.public_id,row_version:'2'})
  expect(replaced.receipts).toHaveLength(2)
})
it('TC-MSG-NATIVE-DEVICE rejects another device, browser credentials, absent channels and malformed tokens without durable effects',async()=>{
  const a=await fixture.actor(),other=await fixture.actor(a.t),body=request(a)
  for(const [uuid,body] of [[pushRegister,request(other)],[pushDelete,{device_id:other.device}]] as const)
    expect(await post(a,uuid,body)).toMatchObject({ok:false,error:{code:'DEVICE_MISMATCH'}})
  expect(await post(a,pushRegister,body,randomUUID(),true)).toMatchObject({ok:false,error:{code:'SESSION_REVOKED'}})
  expect(await post(a,pushRegister,{...body,provider:'fcm'})).toMatchObject({ok:false,error:{code:'PUSH_PROVIDER_UNAVAILABLE'}})
  expect(await post(a,pushRegister,{...body,push_token:''})).toMatchObject({ok:false,error:{code:'VALIDATION_FAILED'}})
  assertLarkApiData('devicePushRegister','Denied device and channel create no receipt or binding',await snapshot(a),{bindings:[],receipts:[]})
})
it('TC-MSG-NATIVE-DELETE only clears the current binding and repeated deletion is harmless',async()=>{
  const a=await fixture.actor(),other=await fixture.actor(a.t),body={device_id:a.device}
  expect(await post(a,pushDelete,body)).toMatchObject({ok:true,data:{id:a.device,version:1}})
  expect((await snapshot(a)).bindings).toHaveLength(0)
  for (const user of [a,other]) expect(await post(user,pushRegister,request(user))).toMatchObject({ok:true})
  const before=await snapshot(a), key=randomUUID()
  const response=await post(a,pushDelete,body,key)
  expect(response).toMatchObject({ok:true,data:{id:a.device,version:2}})
  expect(await post(a,pushDelete,body,key)).toEqual(response)
  expect(await post(a,pushDelete,body)).toEqual(response)
  const after=await snapshot(a)
  assertLarkApiData('devicePushDelete','Only the authenticated device is disabled, its ciphertext is erased exactly once',after.bindings,
    before.bindings.map(row=>row.device_id===a.device?{...row,active:false,token_ciphertext:'',key_ref:'',row_version:'2'}:row))
  expect(after.receipts).toHaveLength(5)
})

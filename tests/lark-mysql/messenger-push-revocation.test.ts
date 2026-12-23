import { beforeAll,expect,it,vi } from 'vitest'
import { randomBytes,randomUUID } from 'node:crypto'
import { realtimeFixture,type RealtimeTestActor } from '../helpers/messenger-realtime-fixture'
import { auditedFetch,assertLarkApiData,recordLarkEvidence } from '../helpers/lark-evidence'
import { pushRegister } from '../helpers/messenger-push-release'
import { pushRevokeCandidate,revoke } from '../helpers/messenger-push-revocation'
beforeAll(()=>{
  vi.stubEnv('LARK_MESSENGER_PUSH_KEY_B64',randomBytes(32).toString('base64'))
  vi.stubEnv('LARK_PUSH_APNS_SANDBOX_URL','http://127.0.0.1:23456/submit')
  vi.stubEnv('LARK_PUSH_APNS_SANDBOX_API_TOKEN',randomBytes(32).toString('base64url'))
})
const fixture=realtimeFixture(false,false,pushRevokeCandidate)
async function call(actor:RealtimeTestActor,uuid:string){
  const payload=uuid===revoke?{}:{device_id:actor.device,provider:'apns',environment:'sandbox',push_token:randomBytes(32).toString('base64url')}
  const response=await auditedFetch(fixture.base+'/api/lark/'+uuid,{method:'POST',headers:{...actor.bearer,
    'Content-Type':'application/json','Idempotency-Key':randomUUID()},body:JSON.stringify(payload)})
  expect(response.status).toBe(200)
  return response.json()
}
it('TC-MSG-NATIVE-REVOKE-ATOMIC: native signout erases only its own push binding and session in a shared transaction',async()=>{
  const sql=fixture.database.admin
  const a=await fixture.actor(),other=await fixture.actor(a.t)
  for(const actor of [a,other])expect(await call(actor,pushRegister)).toMatchObject({ok:true})
  const rows=async()=>sql`SELECT b.context_id,b.row_version,b.active,b.key_ref,b.token_ciphertext,s.revoked_at,
    (SELECT count(*) FROM feishu_admin.outbox_event e WHERE e.aggregate_key=s.public_id AND e.event_type='auth.session.revoked') AS events
    FROM feishu_admin.msg_device_push b JOIN feishu_admin.login_session s ON b.context_id=s.public_id
    WHERE b.identity_tenant_id=${a.t} ORDER BY b.id`
  const before=await rows()
  expect(before).toHaveLength(2)
  // Force the outbox write to fail after both domain writes. This trigger
  // exists only within the isolated test process.
  await sql.unsafe("CREATE TRIGGER push_test_fence BEFORE INSERT ON outbox_event FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='TEST_ROLLBACK'")
  try {
    expect(await call(a,revoke)).toMatchObject({ok:false})
    expect(await rows()).toEqual(before)
  } finally { await sql.unsafe('DROP TRIGGER push_test_fence') }
  expect(await call(a,revoke)).toMatchObject({ok:true})
  const after=await rows()
  expect(after[0]!.revoked_at).not.toBeNull()
  assertLarkApiData('NATIVE_SESSION_REVOKE','Session, device ciphertext and revocation event are committed atomically',after,
    [{context_id:a.native,row_version:'2',active:false,key_ref:'',token_ciphertext:'',revoked_at:after[0]!.revoked_at,events:'1'},before[1]])
  recordLarkEvidence('database',{before,after})
})


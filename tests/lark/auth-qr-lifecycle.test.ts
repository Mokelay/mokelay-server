import { randomUUID } from 'node:crypto'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { authService } from '../helpers/lark-auth'
import { auditedFetch as fetch, recordLarkEvidence } from '../helpers/lark-evidence'
let service: Awaited<ReturnType<typeof authService>>
beforeAll(async () => { service = await authService() }, 120_000)
beforeEach(async () => { await service.db.admin`TRUNCATE feishu_admin.browser_session,feishu_admin.tenant,feishu_admin.auth_idempotency,feishu_admin.auth_event CASCADE` })
afterEach(async () => recordLarkEvidence('database', { challenges: await service.db.admin`SELECT public_id,status FROM feishu_admin.qr_login_challenge ORDER BY id`, flows: await service.db.admin`SELECT public_id,state FROM feishu_admin.auth_flow ORDER BY id`, audit: await service.db.admin`SELECT event_type FROM feishu_admin.auth_event ORDER BY id` }))
afterAll(async () => { if (service) await service.close() })
async function setup(status = 'issued', expired = false) {
  const b = await service.browser(), a = await service.account(b)
  const [flow] = await service.db.admin`INSERT INTO feishu_admin.auth_flow(browser_session_id,intent,state,return_path,expires_at) VALUES (${b.id},'login','started','/',now()+interval '10 minutes') RETURNING id,public_id`
  const approved = ['approved','consumed'].includes(status)
  const [qr] = await service.db.admin`INSERT INTO feishu_admin.qr_login_challenge(flow_id,scan_secret_hash,status,target_tenant_id,target_account_id,approved_at,approved_auth_version,consumed_at,expires_at)
    VALUES (${flow!.id},${randomUUID()},${status},${approved ? a.tenant.id : null},${approved ? a.account.id : null},${approved ? new Date() : null},${approved ? 1 : null},${status === 'consumed' ? new Date() : null},now()+${expired ? '-1 second' : '2 minutes'}::interval) RETURNING id,public_id`
  return { b, a, flow: flow!, qr: qr! }
}
async function status(b: Awaited<ReturnType<typeof service.browser>>, challengeId: string) { return await (await fetch(service.base + '/api/lark/87ad4666-38ea-5b4f-a3c1-214520ccba50?challenge_id=' + challengeId, { headers: { cookie: b.cookie } })).json() }
async function cancel(b: Awaited<ReturnType<typeof service.browser>>, challengeId: string, key = randomUUID(), headers = {}) {
  return await (await fetch(service.base + '/api/lark/3876a649-d58a-580b-91b4-e9edf90c7bae', { method: 'POST', headers: { 'content-type':'application/json', cookie:b.cookie, 'x-csrf-token':b.csrf, origin:service.base, 'idempotency-key':key, ...headers }, body:JSON.stringify({ challenge_id:challengeId }) })).json()
}
describe('QR observation and cancellation DSL', () => {
  it('LARK-AUTH-QR-STATUS-001: reports persisted lifecycle states without returning secrets, account ids or issuing cookies', async () => {
    for (const state of ['issued','scanned','approved','consumed','cancelled']) {
      const { b, qr } = await setup(state), result = await status(b, qr.public_id)
      expect(result, JSON.stringify(result)).toEqual({ ok:true, data:{ challenge_id:qr.public_id,status:state,expires_at:expect.any(String),poll_after_seconds:2 } })
    }
    expect(await service.db.admin`SELECT id FROM feishu_admin.auth_event`).toHaveLength(0)
  })
  it('LARK-AUTH-QR-STATUS-002: another browser and unknown challenge produce the same error; expiry uses the server clock', async () => {
    const { b, qr, flow } = await setup(), other = await service.browser()
    expect(await status(other, qr.public_id)).toEqual(await status(b, randomUUID()))
    expect(await status(other, qr.public_id)).toMatchObject({ ok:false,error:{code:'QR_NOT_VISIBLE'} })
    await service.db.admin`UPDATE feishu_admin.qr_login_challenge SET expires_at=now()-interval '1 second' WHERE id=${qr.id}`
    expect(await status(b, qr.public_id)).toMatchObject({ ok:false,error:{code:'QR_EXPIRED'} })
    await service.db.admin`UPDATE feishu_admin.qr_login_challenge SET expires_at=now()+interval '1 minute' WHERE id=${qr.id}`
    await service.db.admin`UPDATE feishu_admin.auth_flow SET expires_at=now()-interval '1 second' WHERE id=${flow.id}`
    expect(await status(b, qr.public_id)).toMatchObject({ ok:false,error:{code:'QR_EXPIRED'} })
  })
  it('LARK-AUTH-QR-CANCEL-001: concurrent cancel replays once, leaves the flow active and exposes cancelled status', async () => {
    const { b, qr, flow } = await setup('approved'), key = randomUUID()
    const results = await Promise.all(Array.from({ length:4 },()=>cancel(b,qr.public_id,key)))
    for (const result of results) expect(result, JSON.stringify(result)).toMatchObject({ok:true,data:{result:'completed'}})
    expect(await status(b,qr.public_id)).toMatchObject({ok:true,data:{status:'cancelled'}})
    expect(await cancel(b,qr.public_id)).toMatchObject({ok:true,data:{result:'already_completed'}})
    expect((await service.db.admin`SELECT state FROM feishu_admin.auth_flow WHERE id=${flow.id}`)[0]!.state).toBe('started')
    expect(await service.db.admin`SELECT event_type FROM feishu_admin.auth_event`).toEqual([{event_type:'qr.cancelled'}])
  })
  it('LARK-AUTH-QR-CANCEL-002: consumed challenges and login sessions remain untouched; expired unconsumed codes can be cancelled', async () => {
    const { b, qr, a } = await setup('consumed',true)
    expect(await cancel(b,qr.public_id)).toMatchObject({ok:true,data:{result:'already_completed'}})
    expect((await service.db.admin`SELECT revoked_at FROM feishu_admin.login_session WHERE id=${a.session.id}`)[0]!.revoked_at).toBeNull()
    expect((await service.db.admin`SELECT status FROM feishu_admin.qr_login_challenge WHERE id=${qr.id}`)[0]!.status).toBe('consumed')
    const expired = await setup('issued',true)
    expect(await cancel(expired.b,expired.qr.public_id)).toMatchObject({ok:true,data:{result:'completed'}})
  })
  it('LARK-AUTH-QR-CANCEL-003: foreign ownership and failed CSRF cannot mutate a challenge', async () => {
    const { b, qr } = await setup(), other = await service.browser()
    expect(await cancel(other,qr.public_id)).toMatchObject({ok:false,error:{code:'QR_NOT_VISIBLE'}})
    expect(await cancel(b,qr.public_id,undefined,{'x-csrf-token':'a'.repeat(43)})).toMatchObject({ok:false,error:{code:'CSRF_INVALID'}})
    expect((await service.db.admin`SELECT status FROM feishu_admin.qr_login_challenge WHERE id=${qr.id}`)[0]!.status).toBe('issued')
  })
  it('LARK-AUTH-QR-CANCEL-004: failed audit rolls back cancellation and the receipt', async () => {
    const { b, qr } = await setup()
    await service.db.admin.unsafe("CREATE FUNCTION feishu_admin.reject_qr_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'test audit failure'; END $$; CREATE TRIGGER test_qr_audit BEFORE INSERT ON feishu_admin.auth_event FOR EACH ROW EXECUTE FUNCTION feishu_admin.reject_qr_audit()")
    try {
      expect((await cancel(b,qr.public_id)).ok).toBe(false)
      expect((await service.db.admin`SELECT status FROM feishu_admin.qr_login_challenge WHERE id=${qr.id}`)[0]!.status).toBe('issued')
      expect(await service.db.admin`SELECT id FROM feishu_admin.auth_idempotency`).toHaveLength(0)
    } finally { await service.db.admin.unsafe('DROP TRIGGER test_qr_audit ON feishu_admin.auth_event; DROP FUNCTION feishu_admin.reject_qr_audit()') }
  })
})

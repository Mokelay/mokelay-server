import { randomUUID } from 'node:crypto'
import { beforeAll, afterAll, afterEach, describe, expect, it } from 'vitest'
import { authService } from '../helpers/lark-auth'
import { auditedFetch, recordLarkEvidence } from '../helpers/lark-evidence'
const receiptPath = '/api/lark/314622d6-4bca-5c7f-b22e-a227947308e8'
const retryPath = '/api/lark/80550901-e6cb-545a-bd47-49ad421bae9c'
let service: Awaited<ReturnType<typeof authService>>
beforeAll(async () => { service = await authService() }, 120_000)
afterAll(async () => { if (service) await service.close() })
afterEach(async () => {
  if (!service) return
  recordLarkEvidence('database', { deliveries: await service.db.admin`SELECT public_id,status,attempts,dispatch_version,provider_event_at,(payload_ciphertext IS NULL) AS payload_cleared FROM feishu_admin.auth_delivery ORDER BY id`,
    jobs: await service.db.admin`SELECT kind,state,source_event_id,dedupe_key,payload,max_attempts FROM feishu_admin.platform_job ORDER BY id`,
    receipts: await service.db.admin`SELECT provider,event_id,outcome,result_payload FROM feishu_admin.auth_delivery_receipt ORDER BY id` })
})
async function fixture(status = 'accepted', attempts = 1, provider = 'controlled-test') {
  const db = service.db.admin
  const [identifier] = await db`INSERT INTO feishu_admin.login_identifier(kind,issuer,normalized_hmac,ciphertext,key_ref) VALUES ('email','email:exact-local',${randomUUID()},${Buffer.from('test-only-encrypted')},'test') RETURNING id`
  const [delivery] = await db`INSERT INTO feishu_admin.auth_delivery(event_key,recipient_id,kind,payload_ciphertext,key_ref,status,provider,provider_message_id,attempts,available_at,expires_at)
    VALUES (${randomUUID()},${identifier!.id},'password_changed',${Buffer.from('test-ciphertext')},'test',${status},${provider},${randomUUID()},${attempts},now(),now()+interval '1 hour') RETURNING *`
  const state = async () => (await db`SELECT * FROM feishu_admin.auth_delivery WHERE id=${delivery!.id}`)[0]!
  return { delivery: delivery!, state }
}
function receipt(f: Awaited<ReturnType<typeof fixture>>, outcome = 'delivered', extra: Record<string, unknown> = {}) {
  return { provider: f.delivery.provider, event_id: randomUUID(), message_id: f.delivery.provider_message_id, event_time: new Date().toISOString(), outcome, ...extra }
}
function send(path: string, body: unknown, options: Parameters<typeof service.db.service.send>[3] = {}) { return service.db.service.send(service.serviceBase, path, body, options) }
function retry(f: Awaited<ReturnType<typeof fixture>>, extra: Record<string, unknown> = {}) { return { delivery_id: f.delivery.public_id, expected_version: Number(f.delivery.row_version), reason: 'Controlled provider recovered', ...extra } }
describe('Auth delivery service DSL over verified mTLS', () => {
  it('LARK-AUTH-DELIVERY-001: signed final delivery commits once and replays its immutable result', async () => {
    const f = await fixture(), body = receipt(f)
    const first = await send(receiptPath, body)
    expect(first.body).toEqual({ ok: true, data: { result: 'completed', resource_id: f.delivery.public_id, next_action: null } })
    expect((await send(receiptPath, body)).body).toEqual(first.body)
    expect(await f.state()).toMatchObject({ status: 'delivered', payload_ciphertext: null, key_ref: null })
    expect(await service.db.admin`SELECT id FROM feishu_admin.auth_delivery_receipt WHERE delivery_id=${f.delivery.id}`).toHaveLength(1)
    expect(await service.db.admin`SELECT id FROM feishu_admin.auth_event WHERE resource_public_id=${f.delivery.public_id}`).toHaveLength(1)
    expect((await send(receiptPath, { ...body, outcome: 'failed' })).body.error.code).toBe('IDEMPOTENCY_CONFLICT')
    expect((await send(receiptPath, receipt(f, 'failed'))).body.ok).toBe(true)
    expect((await f.state()).status).toBe('delivered')
  })
  it('LARK-AUTH-DELIVERY-002: certificate, independent raw signature and registered provider are all mandatory', async () => {
    const f = await fixture(), body = receipt(f)
    await expect(send(receiptPath, body, { peer: null })).rejects.toThrow()
    await expect(send(receiptPath, body, { peer: service.db.service.certs.untrusted })).rejects.toThrow()
    const invalidOptions: NonNullable<Parameters<typeof send>[2]>[] = [{ peer: service.db.service.certs.unregistered }, { headers: { 'x-provider-signature': '0'.repeat(64) } }, { headers: { cookie: '__Host-auth_browser=forged' } }, { headers: { 'x-verified-service': 'delivery-test' } }]
    for (const options of invalidOptions) {
      expect((await send(receiptPath, body, options)).body.error.code).toBe('INVALID_SERVICE_SIGNATURE')
    }
    const raw = JSON.stringify(body)
    expect((await send(receiptPath, { ...body, outcome: 'failed' }, { headers: service.db.service.headers(receiptPath, raw) })).body.error.code).toBe('INVALID_SERVICE_SIGNATURE')
    expect((await send(receiptPath, { ...body, provider: 'other-provider' })).body.error.code).toBe('INVALID_SERVICE_SIGNATURE')
    const ordinary = await auditedFetch(service.base + receiptPath, { method: 'POST', headers: { 'content-type': 'application/json', ...service.db.service.headers(receiptPath, raw) }, body: raw })
    expect((await ordinary.json()).error.code).toBe('INVALID_SERVICE_SIGNATURE')
    expect((await f.state()).status).toBe('accepted')
    expect(await service.db.admin`SELECT id FROM feishu_admin.auth_delivery_receipt WHERE delivery_id=${f.delivery.id}`).toHaveLength(0)
  })
  it('LARK-AUTH-DELIVERY-003: early and out-of-window callbacks fail explicitly without losing the event', async () => {
    const f = await fixture(), body = receipt(f)
    await service.db.admin`UPDATE feishu_admin.auth_delivery SET provider_message_id=NULL WHERE id=${f.delivery.id}`
    expect((await send(receiptPath, body)).body.error.code).toBe('UNKNOWN_PROVIDER_MESSAGE')
    await service.db.admin`UPDATE feishu_admin.auth_delivery SET provider_message_id=${body.message_id} WHERE id=${f.delivery.id}`
    for (const seconds of [-86401, 301]) expect((await send(receiptPath, receipt(f, 'delivered', { event_time: new Date(Date.now() + seconds * 1000).toISOString() }))).body.error.code).toBe('INVALID_EVENT_TIME')
    expect((await send(receiptPath, body)).body.ok).toBe(true)
  })
  it('LARK-AUTH-DELIVERY-004: failure schedules one new generation and older failures cannot schedule another', async () => {
    const f = await fixture(), failed = receipt(f, 'failed')
    expect((await send(receiptPath, failed)).body.ok).toBe(true)
    expect(await f.state()).toMatchObject({ status: 'queued', dispatch_version: '2', attempts: 1, attempt_lease_token: null })
    const jobs = await service.db.admin`SELECT * FROM feishu_admin.platform_job WHERE source_event_id=${f.delivery.event_key}`
    expect(jobs).toHaveLength(1); expect(jobs[0]).toMatchObject({ state: 'pending', max_attempts: 4, dedupe_key: f.delivery.event_key + ':2', payload: { delivery_id: f.delivery.public_id, dispatch_version: '2' } })
    expect((await send(receiptPath, receipt(f, 'failed'))).body.ok).toBe(true)
    await service.db.admin`UPDATE feishu_admin.platform_job SET state='succeeded',finished_at=now() WHERE id=${jobs[0]!.id}`
    await service.db.admin`UPDATE feishu_admin.auth_delivery SET status='accepted',attempts=2 WHERE id=${f.delivery.id}`
    expect((await send(receiptPath, receipt(f, 'failed', { event_time: new Date(Date.now() - 10000).toISOString() }))).body.ok).toBe(true)
    expect(await f.state()).toMatchObject({ status: 'accepted', dispatch_version: '2', attempts: 2 })
    expect(await service.db.admin`SELECT id FROM feishu_admin.platform_job WHERE source_event_id=${f.delivery.event_key}`).toHaveLength(1)
  })
  it('LARK-AUTH-DELIVERY-005: exhausted delivery enters an explicit dead dispatch and expired payload cannot be revived', async () => {
    const f = await fixture('accepted', 5)
    expect((await send(receiptPath, receipt(f, 'failed'))).body.ok).toBe(true)
    expect(await f.state()).toMatchObject({ status: 'failed', attempts: 5, payload_ciphertext: null, last_error_code: 'DELIVERY_RETRIES_EXHAUSTED' })
    expect((await service.db.admin`SELECT state,last_error_code FROM feishu_admin.platform_job WHERE source_event_id=${f.delivery.event_key}`)[0]).toMatchObject({ state: 'dead', last_error_code: 'DELIVERY_RETRIES_EXHAUSTED' })
    const expired = await fixture(); await service.db.admin`UPDATE feishu_admin.auth_delivery SET expires_at=now()-interval '1 second' WHERE id=${expired.delivery.id}`
    expect((await send(receiptPath, receipt(expired))).body.ok).toBe(true)
    expect(await expired.state()).toMatchObject({ status: 'expired', payload_ciphertext: null })
  })
  it('LARK-AUTH-DELIVERY-006: manual retry uses CAS, stable supplier identity and exact idempotency replay', async () => {
    const f = await fixture('failed'), body = retry(f), options = { signed: false, headers: { 'Idempotency-Key': randomUUID() } }
    const first = await send(retryPath, body, options)
    expect(first.body).toEqual({ ok: true, data: { result: 'completed', resource_id: f.delivery.public_id, next_action: null } })
    expect((await send(retryPath, body, options)).body).toEqual(first.body)
    expect((await send(retryPath, { ...body, reason: 'different request' }, options)).body.error.code).toBe('IDEMPOTENCY_CONFLICT')
    expect(await f.state()).toMatchObject({ status: 'queued', attempts: 1, dispatch_version: '2', event_key: f.delivery.event_key })
    expect(await service.db.admin`SELECT id FROM feishu_admin.platform_job WHERE source_event_id=${f.delivery.event_key}`).toHaveLength(1)
    const audit = (await service.db.admin`SELECT service_id,reason_digest FROM feishu_admin.auth_event WHERE resource_public_id=${f.delivery.public_id}`)[0]!
    expect(audit.service_id).toBe('delivery-test'); expect(audit.reason_digest).toMatch(/^[a-f0-9]{64}$/)
  })
  it('LARK-AUTH-DELIVERY-007: retry cannot cross provider, live-job, CAS, terminal, payload or global-budget boundaries', async () => {
    const check = async (f: Awaited<ReturnType<typeof fixture>>, code: string, extra = {}) => expect((await send(retryPath, retry(f, extra), { signed: false, headers: { 'Idempotency-Key': randomUUID() } })).body.error.code).toBe(code)
    await check(await fixture('failed', 1, 'other-provider'), 'DELIVERY_NOT_VISIBLE')
    await check(await fixture('failed'), 'VERSION_CONFLICT', { expected_version: 999 })
    await check(await fixture('delivered'), 'INVALID_DELIVERY_STATE')
    await check(await fixture('failed', 5), 'DELIVERY_RETRIES_EXHAUSTED')
    const cleared = await fixture('failed'); await service.db.admin`UPDATE feishu_admin.auth_delivery SET payload_ciphertext=NULL,key_ref=NULL WHERE id=${cleared.delivery.id}`; cleared.delivery.row_version = (await cleared.state()).row_version; await check(cleared, 'DELIVERY_PAYLOAD_UNAVAILABLE')
    const expired = await fixture('failed'); await service.db.admin`UPDATE feishu_admin.auth_delivery SET expires_at=now()-interval '1 second' WHERE id=${expired.delivery.id}`; expired.delivery.row_version = (await expired.state()).row_version; await check(expired, 'DELIVERY_EXPIRED')
    const active = await fixture('failed'); await service.db.admin`INSERT INTO feishu_admin.platform_job(kind,source_event_id,dedupe_key,payload,max_attempts) VALUES ('auth.delivery',${active.delivery.event_key},${active.delivery.event_key},${service.db.admin.json({ delivery_id: active.delivery.public_id })},5)`; await check(active, 'OPERATION_IN_PROGRESS')
    expect((await active.state()).dispatch_version).toBe('1')
  })
  it('LARK-AUTH-DELIVERY-008: concurrent retry requests commit one schedule and preserve conflicts', async () => {
    const f = await fixture('failed'), body = retry(f), options = { signed: false, headers: { 'Idempotency-Key': randomUUID() } }
    const same = await Promise.all([send(retryPath, body, options), send(retryPath, body, options)])
    expect(same.map(r => r.body.ok)).toEqual([true, true]); expect(same[0]!.body).toEqual(same[1]!.body)
    expect((await send(retryPath, body, { signed: false, headers: { 'Idempotency-Key': randomUUID() } })).body.error.code).toBe('VERSION_CONFLICT')
    expect(await service.db.admin`SELECT id FROM feishu_admin.platform_job WHERE source_event_id=${f.delivery.event_key}`).toHaveLength(1)
  })
  it('LARK-AUTH-DELIVERY-009: late OTP receipts cannot reactivate consumed or superseded challenges', async () => {
    const f = await fixture(), browser = await service.browser(), db = service.db.admin
    const [flow] = await db`INSERT INTO feishu_admin.auth_flow(browser_session_id,intent,state,return_path,expires_at) VALUES (${browser.id},'login','completed','/',now()+interval '5 minutes') RETURNING id`
    const [old] = await db`INSERT INTO feishu_admin.auth_challenge(flow_id,identifier_id,purpose,code_digest,key_ref,status,resend_after,expires_at,sent_at,consumed_at) VALUES (${flow!.id},${f.delivery.recipient_id},'login','test-old','test','consumed',now(),now()+interval '5 minutes',now(),now()) RETURNING id`
    const [current] = await db`INSERT INTO feishu_admin.auth_challenge(flow_id,identifier_id,purpose,code_digest,key_ref,status,resend_after,expires_at,sent_at) VALUES (${flow!.id},${f.delivery.recipient_id},'login','test-new','test','sent',now(),now()+interval '5 minutes',now()) RETURNING id`
    await db`UPDATE feishu_admin.auth_delivery SET kind='otp',flow_id=${flow!.id},challenge_id=${old!.id},payload_ciphertext=NULL,key_ref=NULL WHERE id=${f.delivery.id}`
    for (const outcome of ['failed', 'accepted', 'delivered']) expect((await send(receiptPath, receipt(f, outcome))).body.ok).toBe(true)
    expect((await db`SELECT status FROM feishu_admin.auth_challenge WHERE id=${old!.id}`)[0]?.status).toBe('consumed')
    expect((await db`SELECT status FROM feishu_admin.auth_challenge WHERE id=${current!.id}`)[0]?.status).toBe('sent')
    expect(await db`SELECT id FROM feishu_admin.platform_job WHERE source_event_id=${f.delivery.event_key}`).toHaveLength(0)
    await db`UPDATE feishu_admin.auth_delivery SET status='failed',payload_ciphertext=${Buffer.from('test-unavailable-otp')},key_ref='test' WHERE id=${f.delivery.id}`
    f.delivery.row_version = (await f.state()).row_version
    expect((await send(retryPath, retry(f), { signed: false, headers: { 'Idempotency-Key': randomUUID() } })).body.error.code).toBe('DELIVERY_EXPIRED')
  })
  it('LARK-AUTH-DELIVERY-010: Job enqueue rejection rolls back receipt, high-watermark, audit and delivery changes together', async () => {
    const f = await fixture(), body = receipt(f, 'failed'), db = service.db.admin
    const [job] = await db`INSERT INTO feishu_admin.platform_job(kind,source_event_id,dedupe_key,payload,max_attempts) VALUES ('auth.delivery',${f.delivery.event_key},${f.delivery.event_key},${db.json({ delivery_id: f.delivery.public_id })},5) RETURNING id`
    expect((await send(receiptPath, body)).body.error.code).toBe('OPERATION_IN_PROGRESS')
    expect(await f.state()).toMatchObject({ status: 'accepted', provider_event_at: null, dispatch_version: '1', attempts: 1 })
    expect(await db`SELECT id FROM feishu_admin.auth_delivery_receipt WHERE delivery_id=${f.delivery.id}`).toHaveLength(0)
    expect(await db`SELECT id FROM feishu_admin.auth_event WHERE resource_public_id=${f.delivery.public_id}`).toHaveLength(0)
    await db`UPDATE feishu_admin.platform_job SET state='succeeded',finished_at=now() WHERE id=${job!.id}`
    expect((await send(receiptPath, body)).body.ok).toBe(true)
    expect(await f.state()).toMatchObject({ status: 'queued', dispatch_version: '2' })
    expect(await db`SELECT id FROM feishu_admin.auth_delivery_receipt WHERE delivery_id=${f.delivery.id}`).toHaveLength(1)
  })

})

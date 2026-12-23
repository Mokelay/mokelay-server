import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { createApp, createRouter, toNodeListener } from 'h3'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { executeDatasourceTransaction } from 'mokelay-server-core/utils/db'
import { createLarkApplication } from '../../server/utils/lark/application'
import { createLarkTestDatabase } from '../helpers/lark-postgres'
import { auditedFetch as fetch, recordLarkEvidence } from '../helpers/lark-evidence'

const uuid = '40a4716c-0fef-5ad0-b1a1-29f9641e4088'
let db: Awaited<ReturnType<typeof createLarkTestDatabase>>, server: Server, base: string
let revokeBeforeBusiness: string | undefined, transactions = 0
const saved = { key: process.env.LARK_AUTH_CSRF_KEY_B64, origins: process.env.LARK_PUBLIC_ORIGINS }
beforeAll(async () => {
  db = await createLarkTestDatabase()
  process.env.LARK_AUTH_CSRF_KEY_B64 = randomBytes(32).toString('base64')
  const app = createLarkApplication({ readAsset: path => readFile(resolve('server/assets/lark', path)), runtime: {
    executeTransaction: async (datasource, callback, options) => {
      if (revokeBeforeBusiness && ++transactions === 2) await db.admin`UPDATE feishu_admin.browser_session SET revoked_at=now() WHERE public_id=${revokeBeforeBusiness}`
      return await executeDatasourceTransaction(datasource, callback, options)
    },
  } })
  await app.snapshot()
  const h3 = createApp(), router = createRouter(); router.use('/api/lark/:apiJsonUuid', app.handler); h3.use(router)
  server = createServer(toNodeListener(h3)); await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  process.env.LARK_PUBLIC_ORIGINS = base
}, 120_000)
beforeEach(async () => {
  revokeBeforeBusiness = undefined; transactions = 0
  await db.admin`TRUNCATE feishu_admin.browser_session,feishu_admin.auth_idempotency,feishu_admin.auth_event,feishu_admin.tenant,feishu_admin.login_identifier CASCADE`
})
afterEach(async () => {
  recordLarkEvidence('database', { flows: await db.admin`SELECT public_id,state,next_action FROM feishu_admin.auth_flow ORDER BY id`,
    idempotency: await db.admin`SELECT status,result_type,http_status FROM feishu_admin.auth_idempotency ORDER BY id`,
    audit: await db.admin`SELECT event_type,outcome,flow_public_id,request_id FROM feishu_admin.auth_event ORDER BY id` })
})
afterAll(async () => {
  if (server) await new Promise<void>(done => server.close(() => done()))
  if (db) await db.close()
  for (const [name, value] of Object.entries({ LARK_AUTH_CSRF_KEY_B64: saved.key, LARK_PUBLIC_ORIGINS: saved.origins })) {
    if (value === undefined) delete process.env[name]; else process.env[name] = value
  }
})
async function browser() {
  const r = await fetch(base + '/api/lark/5fb67883-9e52-5682-8e2f-3aa275ec8cb1'); const body = await r.json()
  expect(body, JSON.stringify(body)).toMatchObject({ ok: true })
  const cookie = r.headers.get('set-cookie')!.split(';')[0]!
  const [row] = await db.admin`SELECT id,public_id FROM feishu_admin.browser_session WHERE binding_hash=${createHash('sha256').update(cookie.split('=')[1]!).digest('hex')}`
  return { cookie, csrf: body.data.csrf_token as string, id: row!.id as string, publicId: row!.public_id as string }
}
async function flow(b: Awaited<ReturnType<typeof browser>>, state = 'started', expired = false) {
  const [row] = await db.admin`INSERT INTO feishu_admin.auth_flow (browser_session_id,intent,state,return_path,expires_at)
    VALUES (${b.id},'login',${state},'/',now()+${expired ? '-1 hour' : '10 minutes'}::interval) RETURNING id,public_id`
  return { id: row!.id as string, uuid: row!.public_id as string }
}
async function cancel(b: Awaited<ReturnType<typeof browser>>, f: { uuid: string }, key: string = randomUUID(), overrides: Record<string, string> = {}, extraBody = {}) {
  const response = await fetch(base + '/api/lark/' + uuid, { method: 'POST', headers: {
    'content-type': 'application/json', cookie: b.cookie, 'x-csrf-token': b.csrf, origin: base, 'idempotency-key': key, ...overrides,
  }, body: JSON.stringify({ flow_id: f.uuid, ...extraBody }) })
  return { response, body: await response.json() }
}
async function proofs(b: Awaited<ReturnType<typeof browser>>, f: { id: string }) {
  const [tenant] = await db.admin`INSERT INTO feishu_admin.tenant(code,name) VALUES (${randomUUID()},'test tenant') RETURNING id`
  const [member] = await db.admin`INSERT INTO feishu_admin.member(tenant_id,public_id,display_name) VALUES (${tenant!.id},${randomUUID()},'test member') RETURNING id`
  const [account] = await db.admin`INSERT INTO feishu_admin.tenant_account(tenant_id,member_id,status) VALUES (${tenant!.id},${member!.id},'locked') RETURNING id`
  const [identifier] = await db.admin`INSERT INTO feishu_admin.login_identifier(kind,issuer,normalized_hmac,ciphertext,key_ref) VALUES ('email','test',${randomUUID()},${Buffer.from('encrypted')},'test-only') RETURNING id`
  for (const consumed of [false, true]) await db.admin`INSERT INTO feishu_admin.auth_grant(flow_id,browser_session_id,target_tenant_id,target_account_id,purpose,token_hash,payload_hash,auth_version,expires_at,consumed_at)
    VALUES (${f.id},${b.id},${tenant!.id},${account!.id},'password_reset',${randomUUID()},'test-only',1,now()+interval '5 minutes',${consumed ? new Date() : null})`
  for (const status of ['issued', 'consumed']) await db.admin`INSERT INTO feishu_admin.qr_login_challenge(flow_id,scan_secret_hash,status,target_tenant_id,target_account_id,approved_at,approved_auth_version,expires_at)
    VALUES (${f.id},${randomUUID()},${status},${tenant!.id},${account!.id},now(),1,now()+interval '2 minutes')`
  const [challenge] = await db.admin`INSERT INTO feishu_admin.auth_challenge(flow_id,identifier_id,purpose,code_digest,key_ref,status,resend_after,expires_at)
    VALUES (${f.id},${identifier!.id},'login','test-digest','test-only','sent',now(),now()+interval '5 minutes') RETURNING id`
  for (const status of ['queued', 'sending', 'accepted']) await db.admin`INSERT INTO feishu_admin.auth_delivery(event_key,flow_id,challenge_id,recipient_id,kind,payload_ciphertext,key_ref,status,provider,available_at,expires_at)
    VALUES (${randomUUID()},${f.id},${challenge!.id},${identifier!.id},'otp',${Buffer.from('encrypted')},'test-only',${status},'controlled-test',now(),now()+interval '5 minutes')`
}

describe('transactional Auth flow cancellation', () => {
  it('TC-AUTH-01-004/backend: cancels the flow and unconsumed proofs with one audit and idempotency commit', async () => {
    const b = await browser(), f = await flow(b); await proofs(b, f)
    const r = await cancel(b, f)
    expect(r.body).toEqual({ ok: true, data: { result: 'completed', resource_id: null, next_action: null } })
    expect((await db.admin`SELECT state,next_action FROM feishu_admin.auth_flow WHERE id=${f.id}`)[0]).toEqual({ state: 'cancelled', next_action: 'BLOCKED' })
    expect((await db.admin`SELECT consumed_at IS NOT NULL AS consumed,revoked_at IS NOT NULL AS revoked FROM feishu_admin.auth_grant ORDER BY id`)).toEqual([{ consumed: false, revoked: true }, { consumed: true, revoked: false }])
    expect((await db.admin`SELECT status FROM feishu_admin.qr_login_challenge ORDER BY id`).map(x => x.status)).toEqual(['cancelled', 'consumed'])
    expect((await db.admin`SELECT status FROM feishu_admin.auth_challenge`)[0]!.status).toBe('expired')
    expect((await db.admin`SELECT status,payload_ciphertext IS NULL AS erased FROM feishu_admin.auth_delivery ORDER BY id`)).toEqual([{ status: 'expired', erased: true }, { status: 'expired', erased: true }, { status: 'accepted', erased: false }])
    expect((await db.admin`SELECT status FROM feishu_admin.tenant_account`)[0]!.status).toBe('locked')
    expect((await db.admin`SELECT request_id,event_type FROM feishu_admin.auth_event`)).toEqual([{ request_id: r.response.headers.get('x-request-id'), event_type: 'flow.cancelled' }])
    expect((await db.admin`SELECT status FROM feishu_admin.auth_idempotency`)[0]!.status).toBe('succeeded')
  })
  it('LARK-AUTH-CANCEL-002: completed flows and their already created resources are preserved', async () => {
    const b = await browser(), f = await flow(b, 'completed', true); await proofs(b, f)
    expect((await cancel(b, f)).body).toMatchObject({ ok: true, data: { result: 'already_completed' } })
    expect((await db.admin`SELECT state FROM feishu_admin.auth_flow`)[0]!.state).toBe('completed')
    expect(await db.admin`SELECT id FROM feishu_admin.auth_grant WHERE revoked_at IS NOT NULL`).toHaveLength(0)
    expect(await db.admin`SELECT id FROM feishu_admin.auth_event`).toHaveLength(0)
    expect(await db.admin`SELECT id FROM feishu_admin.tenant_account`).toHaveLength(1)
  })
  it('LARK-AUTH-CANCEL-003: concurrent retries replay once; a new key recognizes prior cancellation', async () => {
    const b = await browser(), f = await flow(b), key = randomUUID()
    const results = await Promise.all(Array.from({ length: 6 }, () => cancel(b, f, key)))
    for (const r of results) expect(r.body).toMatchObject({ ok: true, data: { result: 'completed' } })
    expect(await db.admin`SELECT id FROM feishu_admin.auth_event`).toHaveLength(1)
    expect(await db.admin`SELECT id FROM feishu_admin.auth_idempotency`).toHaveLength(1)
    expect((await cancel(b, { uuid: f.uuid.toUpperCase() }, key)).body).toMatchObject({ ok: true, data: { result: 'completed' } })
    expect(await db.admin`SELECT id FROM feishu_admin.auth_idempotency`).toHaveLength(1)
    expect((await cancel(b, f)).body).toMatchObject({ ok: true, data: { result: 'already_completed' } })
    expect(await db.admin`SELECT id FROM feishu_admin.auth_event`).toHaveLength(1)
  })
  it('LARK-AUTH-CANCEL-004: another browser and unknown flow have the same public error', async () => {
    const b = await browser(), other = await browser(), f = await flow(other)
    const foreign = await cancel(b, f), missing = await cancel(b, { uuid: randomUUID() })
    expect(foreign.body).toEqual(missing.body)
    expect(foreign.body).toMatchObject({ ok: false, error: { code: 'FLOW_NOT_VISIBLE' } })
    expect((await db.admin`SELECT state FROM feishu_admin.auth_flow`)[0]!.state).toBe('started')
    expect(await db.admin`SELECT id FROM feishu_admin.auth_idempotency`).toHaveLength(0)
  })
  it('LARK-AUTH-CANCEL-005: rejects forged, expired, revoked and duplicate browser credentials', async () => {
    const b = await browser(), f = await flow(b)
    for (const cookie of ['', '__Host-auth_browser=' + randomBytes(32).toString('base64url'), b.cookie + '; ' + b.cookie]) {
      const r = await cancel(b, f, randomUUID(), { cookie })
      expect(r.body.ok).toBe(false); expect(['UNAUTHENTICATED', 'CSRF_INVALID']).toContain(r.body.error.code)
    }
    await db.admin`UPDATE feishu_admin.browser_session SET expires_at=now()-interval '1 second'`
    expect((await cancel(b, f)).body).toMatchObject({ ok: false, error: { code: 'UNAUTHENTICATED' } })
    await db.admin`UPDATE feishu_admin.browser_session SET expires_at=now()+interval '1 day',revoked_at=now()`
    expect((await cancel(b, f)).body).toMatchObject({ ok: false, error: { code: 'UNAUTHENTICATED' } })
  })
  it('LARK-AUTH-CANCEL-006: requires both browser CSRF proof and configured origin', async () => {
    const b = await browser(), f = await flow(b), other = await browser()
    for (const headers of [{ 'x-csrf-token': '' }, { 'x-csrf-token': other.csrf }, { origin: 'https://evil.example.test' }, { origin: '' }, { 'sec-fetch-site': 'cross-site' }] as Record<string, string>[]) {
      expect((await cancel(b, f, randomUUID(), headers)).body).toMatchObject({ ok: false, error: { code: 'CSRF_INVALID' } })
    }
    expect(await db.admin`SELECT id FROM feishu_admin.auth_idempotency`).toHaveLength(0)
    expect(await db.admin`SELECT id FROM feishu_admin.auth_event`).toHaveLength(0)
  })
  it('LARK-AUTH-CANCEL-007: expiry and malformed requests cannot produce partial writes', async () => {
    const b = await browser(), f = await flow(b, 'started', true)
    expect((await cancel(b, f)).body).toMatchObject({ ok: false, error: { code: 'FLOW_EXPIRED' } })
    for (const args of [{ uuid: 'not-a-uuid' }, { uuid: f.uuid, extra: true }]) {
      expect((await cancel(b, args, randomUUID(), {}, 'extra' in args ? { browser: { id: b.id } } : {})).body).toMatchObject({ ok: false, error: { code: 'INVALID_ARGUMENT' } })
    }
    expect((await cancel(b, f, 'short')).body).toMatchObject({ ok: false, error: { code: 'INVALID_ARGUMENT' } })
    expect(await db.admin`SELECT id FROM feishu_admin.auth_idempotency`).toHaveLength(0)
  })
  it('LARK-AUTH-CANCEL-008: hash conflict and incomplete receipt never replay as success', async () => {
    const b = await browser(), f = await flow(b), key = randomUUID(); expect((await cancel(b, f, key)).body.ok).toBe(true)
    await db.admin`UPDATE feishu_admin.auth_idempotency SET request_hash=${'a'.repeat(64)}`
    expect((await cancel(b, f, key)).body).toMatchObject({ ok: false, error: { code: 'IDEMPOTENCY_CONFLICT' } })
    await db.admin`UPDATE feishu_admin.auth_idempotency SET request_hash=${createHash('sha256').update(f.uuid).digest('hex')},status='processing'`
    const pending = await cancel(b, f, key)
    expect(pending.body).toMatchObject({ ok: false, error: { code: 'OPERATION_IN_PROGRESS' } })
    expect(pending.response.headers.get('retry-after')).toBe('1')
    await db.admin`UPDATE feishu_admin.auth_idempotency SET expires_at=now()-interval '1 second'`
    expect((await cancel(b, f, key)).body).toMatchObject({ ok: true, data: { result: 'already_completed' } })
  })
  it('LARK-AUTH-CANCEL-009: audit failure rolls back cancellation, proof revocation and idempotency together', async () => {
    const b = await browser(), f = await flow(b); await proofs(b, f)
    await db.admin.unsafe(`CREATE FUNCTION feishu_admin.test_reject_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'controlled audit failure'; END $$;
      CREATE TRIGGER test_reject_audit BEFORE INSERT ON feishu_admin.auth_event FOR EACH ROW EXECUTE FUNCTION feishu_admin.test_reject_audit()`)
    const key = randomUUID()
    try {
      expect((await cancel(b, f, key)).body).toMatchObject({ ok: false, error: { code: 'INTERNAL_ERROR' } })
      expect((await db.admin`SELECT state FROM feishu_admin.auth_flow`)[0]!.state).toBe('started')
      expect(await db.admin`SELECT id FROM feishu_admin.auth_grant WHERE revoked_at IS NOT NULL`).toHaveLength(0)
      expect(await db.admin`SELECT id FROM feishu_admin.qr_login_challenge WHERE status='cancelled'`).toHaveLength(0)
      expect(await db.admin`SELECT id FROM feishu_admin.auth_delivery WHERE status='expired'`).toHaveLength(0)
      expect(await db.admin`SELECT id FROM feishu_admin.auth_idempotency`).toHaveLength(0)
    } finally { await db.admin.unsafe('DROP TRIGGER test_reject_audit ON feishu_admin.auth_event; DROP FUNCTION feishu_admin.test_reject_audit()') }
    expect((await cancel(b, f, key)).body.ok).toBe(true)
  })
  it('LARK-AUTH-CANCEL-011: a flow that expires while waiting for its lock cannot be cancelled', async () => {
    const b = await browser(), f = await flow(b)
    await db.admin`UPDATE feishu_admin.auth_flow SET expires_at=clock_timestamp()+interval '500 milliseconds' WHERE id=${f.id}`
    let request!: ReturnType<typeof cancel>
    await db.admin.begin(async tx => {
      await tx`SELECT id FROM feishu_admin.auth_flow WHERE id=${f.id} FOR UPDATE`
      request = cancel(b, f)
      await new Promise(done => setTimeout(done, 1200))
    })
    expect((await request).body).toMatchObject({ ok: false, error: { code: 'FLOW_EXPIRED' } })
    expect((await db.admin`SELECT state FROM feishu_admin.auth_flow`)[0]!.state).toBe('started')
    expect(await db.admin`SELECT id FROM feishu_admin.auth_event`).toHaveLength(0)
    expect(await db.admin`SELECT id FROM feishu_admin.auth_idempotency`).toHaveLength(0)
  })
  it('LARK-AUTH-CANCEL-010: rechecks browser revocation inside the business transaction', async () => {
    const b = await browser(), f = await flow(b); revokeBeforeBusiness = b.publicId
    expect((await cancel(b, f)).body).toMatchObject({ ok: false, error: { code: 'UNAUTHENTICATED' } })
    expect((await db.admin`SELECT state FROM feishu_admin.auth_flow`)[0]!.state).toBe('started')
    expect(await db.admin`SELECT id FROM feishu_admin.auth_event`).toHaveLength(0)
  })
})

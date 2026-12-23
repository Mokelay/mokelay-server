import { createCipheriv, randomBytes, randomUUID } from 'node:crypto'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { authService } from '../helpers/lark-auth'
import { auditedFetch as fetch, recordLarkEvidence } from '../helpers/lark-evidence'
let service: Awaited<ReturnType<typeof authService>>, hintKey: Buffer
const previous = process.env.LARK_AUTH_HINT_KEY_B64
beforeAll(async () => { hintKey = randomBytes(32); process.env.LARK_AUTH_HINT_KEY_B64 = hintKey.toString('base64'); service = await authService() }, 120_000)
beforeEach(async () => { await service.db.admin`TRUNCATE feishu_admin.browser_session,feishu_admin.tenant,feishu_admin.auth_idempotency,feishu_admin.auth_event CASCADE` })
afterEach(async () => recordLarkEvidence('database', { flows: await service.db.admin`SELECT public_id,intent,state,next_action,return_path,remember_me,source_context_id FROM feishu_admin.auth_flow ORDER BY id`, receipts: await service.db.admin`SELECT status,result_type,result_public_id FROM feishu_admin.auth_idempotency ORDER BY id` }))
afterAll(async () => { if (service) await service.close(); if (previous === undefined) delete process.env.LARK_AUTH_HINT_KEY_B64; else process.env.LARK_AUTH_HINT_KEY_B64 = previous })
async function create(browser: Awaited<ReturnType<typeof service.browser>>, body: unknown, key = randomUUID(), headers = {}) {
  const response = await fetch(service.base + '/api/lark/77cd1801-6a37-5b5f-b061-3694d022632f', { method: 'POST', headers: { 'content-type': 'application/json', cookie: browser.cookie, 'x-csrf-token': browser.csrf, origin: service.base, 'idempotency-key': key, ...headers }, body: JSON.stringify(body) })
  return { response, body: await response.json() }
}
function hint(browser: { publicId: string }, claims: object) {
  const nonce = randomBytes(12), cipher = createCipheriv('aes-256-gcm', hintKey, nonce)
  cipher.setAAD(Buffer.from(`auth.account-hint.v1:${browser.publicId}`))
  const data = Buffer.concat([cipher.update(JSON.stringify(claims)), cipher.final()])
  return 'v1.' + Buffer.concat([nonce, cipher.getAuthTag(), data]).toString('base64url')
}
describe('Auth flow creation DSL', () => {
  it('TC-AUTH-01-001/backend: creates every pre-auth intent with a 600-second lifetime and no business session', async () => {
    const b = await service.browser()
    for (const intent of ['login','register','join','admin','reset','recovery']) {
      const result = await create(b, { intent, return_path: '/admin', remember_me: true })
      expect(result.body, JSON.stringify(result.body)).toMatchObject({ ok: true, data: { intent, state: 'started', next_action: 'ENTER_OTP', target_account_id: null } })
      const [row] = await service.db.admin`SELECT remember_me,extract(epoch from (expires_at-created_at)) AS lifetime FROM feishu_admin.auth_flow WHERE public_id=${result.body.data.flow_id}`
      expect(row!.remember_me).toBe(intent !== 'admin'); expect(Number(row!.lifetime)).toBeGreaterThan(599); expect(Number(row!.lifetime)).toBeLessThan(601)
    }
    expect(await service.db.admin`SELECT id FROM feishu_admin.login_session`).toHaveLength(0)
    expect(await service.db.admin`SELECT id FROM feishu_admin.auth_event`).toHaveLength(6)
  })
  it('TC-AUTH-01-003/backend: binds all three sensitive intents to the verified source account', async () => {
    const b = await service.browser(), a = await service.account(b, { provenPassword: true })
    for (const intent of ['step_up','change_binding','mfa_enroll']) {
      expect((await create(b, { intent, return_path: '/' })).body).toMatchObject({ ok: false, error: { code: 'UNAUTHENTICATED' } })
      const result = await create(b, { intent, return_path: '/' }, undefined, { cookie: a.cookie, 'x-account-context': a.session.public_id })
      expect(result.body, JSON.stringify(result.body)).toMatchObject({ ok: true, data: { target_account_id: a.account.public_id } })
      expect(await service.db.admin`SELECT source_context_id,target_tenant_id,target_account_id FROM feishu_admin.auth_flow WHERE public_id=${result.body.data.flow_id}`).toEqual([{ source_context_id: a.session.public_id, target_tenant_id: a.tenant.id, target_account_id: a.account.id }])
    }
    expect(await service.db.admin`SELECT id FROM feishu_admin.auth_flow`).toHaveLength(3)
  })
  it('LARK-AUTH-CREATE-003: one normalized request and key create one flow; changed intent conflicts', async () => {
    const b = await service.browser(), key = randomUUID()
    const results = await Promise.all(Array.from({ length: 5 }, () => create(b, { intent: 'login', return_path: '/docs' }, key)))
    for (const r of results) expect(r.body, JSON.stringify(r.body)).toMatchObject({ ok: true })
    expect(new Set(results.map(r => r.body.data.flow_id)).size).toBe(1)
    expect((await create(b, { intent: 'reset', return_path: '/docs' }, key)).body).toMatchObject({ ok: false, error: { code: 'IDEMPOTENCY_CONFLICT' } })
    expect(await service.db.admin`SELECT id FROM feishu_admin.auth_flow`).toHaveLength(1)
    expect(await service.db.admin`SELECT id FROM feishu_admin.auth_event`).toHaveLength(1)
  })
  it('TC-AUTH-01-002/backend: normalizes encoded allowed paths and replaces external/traversal destinations with home', async () => {
    const b = await service.browser()
    for (const [path, expected] of [['/%64ocs/123','/docs/123'],['//evil.invalid','/'],['https://evil.invalid','/'],['/%2f%2fevil.invalid','/'],['/docs/%2e%2e/admin','/'],['/docs/%252e%252e/admin','/'],['/unknown','/']]) {
      const r = await create(b, { intent: 'login', return_path: path })
      expect(r.body, JSON.stringify(r.body)).toMatchObject({ ok: true })
      expect((await service.db.admin`SELECT return_path FROM feishu_admin.auth_flow WHERE public_id=${r.body.data.flow_id}`)[0]!.return_path).toBe(expected)
    }
  })
  it('LARK-AUTH-CREATE-005: authenticated hints are browser-bound, expire and never authenticate their named account', async () => {
    const b = await service.browser(), other = await service.browser()
    const claims = { browser_id: b.publicId, account_id: randomUUID(), expires_at: new Date(Date.now()+60_000).toISOString() }
    const valid = hint(b, claims)
    const ok = await create(b, { intent: 'login', return_path: '/', account_hint: valid })
    expect(ok.body, JSON.stringify(ok.body)).toMatchObject({ ok: true, data: { target_account_id: null } })
    for (const [browser, token] of [[other, valid], [b, valid.slice(0,-4)], [b, hint(b, { ...claims, expires_at: new Date(Date.now()-1000).toISOString() })]] as const) expect((await create(browser, { intent: 'login', return_path: '/', account_hint: token })).body).toMatchObject({ ok: false, error: { code: 'INVALID_ACCOUNT_HINT' } })
    expect(await service.db.admin`SELECT id FROM feishu_admin.login_session`).toHaveLength(0)
  })
  it('LARK-AUTH-CREATE-006: rejects caller-supplied identity, unsupported intent and missing request fields without writes', async () => {
    const b = await service.browser()
    for (const body of [{ intent: 'admin', return_path: '/', source_context_id: randomUUID() }, { intent: 'other', return_path: '/' }, { intent: 'login' }, { intent: 'login', return_path: 1 }]) expect((await create(b, body)).body).toMatchObject({ ok: false, error: { code: 'INVALID_ARGUMENT' } })
    expect(await service.db.admin`SELECT id FROM feishu_admin.auth_flow`).toHaveLength(0)
  })
})

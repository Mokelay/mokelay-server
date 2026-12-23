import { randomUUID } from 'node:crypto'
import { beforeAll, beforeEach, afterAll, afterEach, describe, expect, it } from 'vitest'
import { authService } from '../helpers/lark-auth'
import { auditedFetch as fetch, recordLarkEvidence } from '../helpers/lark-evidence'
let service: Awaited<ReturnType<typeof authService>>
beforeAll(async () => { service = await authService() }, 120_000)
beforeEach(async () => { await service.db.admin`TRUNCATE feishu_admin.browser_session,feishu_admin.auth_event,feishu_admin.agreement_version,feishu_admin.auth_idempotency CASCADE` })
afterAll(async () => { if (service) await service.close() })
afterEach(async () => recordLarkEvidence('database', { consents: await service.db.admin`SELECT public_id,flow_id,agreement_version_id,purpose,channel,accepted_at FROM feishu_admin.auth_consent ORDER BY id`, audit: await service.db.admin`SELECT event_type,outcome FROM feishu_admin.auth_event ORDER BY id`, idempotency: await service.db.admin`SELECT status,result_type,result_public_id FROM feishu_admin.auth_idempotency ORDER BY id` }))
async function agreement(code: string, version = '1', reconfirm = false) {
  const [row] = await service.db.admin`INSERT INTO feishu_admin.agreement_version(code,version,content_url,content_sha256,published_at,reconfirm_required) VALUES (${code},${version},'https://legal.example.test/agreement',${'a'.repeat(64)},${version === '1' ? '2025-01-01' : '2025-02-01'},${reconfirm}) RETURNING public_id`
  return row!.public_id as string
}
async function flow(intent = 'register') {
  const b = await service.browser()
  const [row] = await service.db.admin`INSERT INTO feishu_admin.auth_flow(browser_session_id,intent,return_path,expires_at) VALUES (${b.id},${intent},'/',now()+interval '10 minutes') RETURNING id,public_id`
  return { b, id: row!.id as string, public_id: row!.public_id as string }
}
async function consent(f: Awaited<ReturnType<typeof flow>>, ids: string[], options: { key?: string, body?: object, headers?: object } = {}) {
  return await (await fetch(service.base + '/api/lark/901ffddd-3ef1-5d55-8ebb-422a3029d393', { method: 'POST', headers: { 'content-type': 'application/json', cookie: f.b.cookie, 'x-csrf-token': f.b.csrf, origin: service.base, 'idempotency-key': options.key ?? randomUUID(), ...options.headers }, body: JSON.stringify({ flow_id: f.public_id, agreement_ids: ids, purpose: 'register', accepted: true, ...options.body }) })).json()
}
describe('Auth explicit agreement confirmation DSL', () => {
  it('TC-AUTH-22-001/consent-backend: records only current actively selected necessary versions and leaves marketing unset', async () => {
    const ids = [await agreement('terms'), await agreement('privacy')], f = await flow()
    const result = await consent(f, ids)
    expect(result, JSON.stringify(result)).toMatchObject({ ok: true, data: { consent_ids: [expect.any(String), expect.any(String)] } })
    const rows = await service.db.admin`SELECT public_id,purpose,channel FROM feishu_admin.auth_consent WHERE flow_id=${f.id} ORDER BY id`
    expect(rows.map(r => r.public_id)).toEqual(result.data.consent_ids); expect(rows.every(r => r.purpose === 'register' && r.channel === 'web')).toBe(true)
    expect(await service.db.admin`SELECT * FROM feishu_admin.account_notification_preference`).toHaveLength(0)
    expect(await service.db.admin`SELECT * FROM feishu_admin.auth_event WHERE event_type='agreement.confirmed'`).toHaveLength(1)
  })
  it('LARK-AUTH-CONSENT-002: serializes concurrent retries, preserves evidence time and detects changed parameters', async () => {
    const ids = [await agreement('terms')], f = await flow(), key = randomUUID()
    const responses = await Promise.all(Array.from({ length: 4 }, () => consent(f, ids, { key })))
    responses.forEach(r => expect(r, JSON.stringify(r)).toEqual(responses[0])); expect(responses[0]).toMatchObject({ ok: true })
    const before = await service.db.admin`SELECT public_id,accepted_at FROM feishu_admin.auth_consent`
    expect(await consent(f, ids)).toEqual(responses[0]); expect(await service.db.admin`SELECT public_id,accepted_at FROM feishu_admin.auth_consent`).toEqual(before)
    expect(await consent(f, ids, { key, body: { accepted: false } })).toMatchObject({ ok: false, error: { code: 'IDEMPOTENCY_CONFLICT' } })
  })
  it('TC-AUTH-22-002/consent-backend: rejects obsolete versions atomically while preserving an original idempotent receipt', async () => {
    const terms = await agreement('terms'), privacy = await agreement('privacy'), f = await flow(), key = randomUUID()
    const original = await consent(f, [terms], { key }); expect(original).toMatchObject({ ok: true })
    await agreement('terms', '2')
    expect(await consent(f, [terms], { key })).toEqual(original)
    expect(await consent(f, [privacy, terms])).toMatchObject({ ok: false, error: { code: 'AGREEMENT_VERSION_CHANGED' } })
    expect(await service.db.admin`SELECT public_id FROM feishu_admin.auth_consent`).toHaveLength(1)
  })
  it('LARK-AUTH-CONSENT-004: refuses another browser, cancelled or expired flows, false consent and incompatible purposes', async () => {
    const ids = [await agreement('terms')], f = await flow(), other = await flow()
    expect(await consent(other, ids, { body: { flow_id: f.public_id } })).toMatchObject({ ok: false, error: { code: 'FLOW_NOT_VISIBLE' } })
    expect(await consent(f, ids, { body: { accepted: false } })).toMatchObject({ ok: false, error: { code: 'CONSENT_REQUIRED' } })
    expect(await consent(f, ids, { body: { purpose: 'join' } })).toMatchObject({ ok: false, error: { code: 'CONSENT_REQUIRED' } })
    expect(await consent(f, ids, { headers: { 'x-csrf-token': 'invalid' } })).toMatchObject({ ok: false, error: { code: 'CSRF_INVALID' } })
    await service.db.admin`UPDATE feishu_admin.auth_flow SET state='cancelled' WHERE id=${f.id}`
    expect(await consent(f, ids)).toMatchObject({ ok: false, error: { code: 'FLOW_EXPIRED' } })
    await service.db.admin`UPDATE feishu_admin.auth_flow SET expires_at=now()-interval '1 second' WHERE id=${other.id}`
    expect(await consent(other, ids)).toMatchObject({ ok: false, error: { code: 'FLOW_EXPIRED' } })
    expect(await service.db.admin`SELECT * FROM feishu_admin.auth_consent`).toHaveLength(0)
  })
  it('LARK-AUTH-CONSENT-005: reconfirms only a current version requiring reconfirmation and rejects duplicates or injected fields', async () => {
    const ids = [await agreement('terms', '1', true)], f = await flow('login')
    expect(await consent(f, ids, { body: { purpose: 'reconfirm' } })).toMatchObject({ ok: true })
    for (const body of [{ agreement_ids: [...ids, ...ids] }, { agreement_ids: [] }, { tenant_id: '123' }, { accepted: 'true' }]) expect(await consent(f, ids, { body })).toMatchObject({ ok: false, error: { code: 'INVALID_ARGUMENT' } })
    const optional = await agreement('privacy'); expect(await consent(f, [optional], { body: { purpose: 'reconfirm' } })).toMatchObject({ ok: false, error: { code: 'AGREEMENT_VERSION_CHANGED' } })
  })
})

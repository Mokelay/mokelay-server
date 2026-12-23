import { randomUUID } from 'node:crypto'
import postgres from 'postgres'
import { mysqlRole } from '../helpers/lark-mysql-role'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { executeDatasourceTransaction } from 'mokelay-server-core/utils/db'
import { authService } from '../helpers/lark-auth'
import { auditedFetch as fetch, recordLarkEvidence } from '../helpers/lark-evidence'

let service: Awaited<ReturnType<typeof authService>>
let transactions = 0, beforeBusiness: (() => Promise<unknown>) | undefined
beforeAll(async () => { service = await authService({ executeTransaction: async (source, fn, options) => {
  if (++transactions === 4 && beforeBusiness) await beforeBusiness()
  return await executeDatasourceTransaction(source, fn, options)
} }) }, 120_000)
beforeEach(async () => {
  transactions = 0; beforeBusiness = undefined
  await service.db.admin`TRUNCATE feishu_admin.browser_session,feishu_admin.tenant,feishu_admin.auth_idempotency,feishu_admin.auth_event CASCADE`
})
afterEach(async () => recordLarkEvidence('database', {
  preferences: await service.db.admin`SELECT marketing_enabled,row_version FROM feishu_admin.account_notification_preference ORDER BY id`,
  audit: await service.db.admin`SELECT event_type,tenant_public_id,account_public_id FROM feishu_admin.auth_event ORDER BY id`,
  receipts: await service.db.admin`SELECT status,result_type FROM feishu_admin.auth_idempotency ORDER BY id`,
}))
afterAll(async () => { if (service) await service.close() })
const endpoint = '/api/lark/4f599fd3-9759-5389-a8cc-933fd973e07f'
async function setup() { const browser = await service.browser(); const account = await service.account(browser, { provenPassword: true }); transactions = 0; return { browser, ...account } }
async function update(a: Awaited<ReturnType<typeof setup>>, body: unknown = { marketing_enabled: true, expected_version: 1 }, key = randomUUID(), headers = {}) {
  const response = await fetch(service.base + endpoint, { method: 'POST', headers: { 'content-type': 'application/json', cookie: a.cookie, 'x-csrf-token': a.browser.csrf, origin: service.base, 'x-account-context': a.session.public_id, 'idempotency-key': key, ...headers }, body: JSON.stringify(body) })
  return { response, body: await response.json() }
}
describe('account credentials and notification preference DSL', () => {
  it('LARK-AUTH-PREF-001: authenticates account cookies and atomically stores preference, CAS version, audit and receipt', async () => {
    const a = await setup(), r = await update(a)
    expect(r.body, JSON.stringify(r.body)).toEqual({ ok: true, data: { result: 'completed', resource_id: null, next_action: null } })
    expect(await service.db.admin`SELECT marketing_enabled,row_version FROM feishu_admin.account_notification_preference`).toEqual([{ marketing_enabled: true, row_version: '2' }])
    expect(await service.db.admin`SELECT event_type,tenant_public_id,account_public_id FROM feishu_admin.auth_event`).toEqual([{ event_type: 'notification.preference.changed', tenant_public_id: a.tenant.public_id, account_public_id: a.account.public_id }])
    expect(await service.db.admin`SELECT status FROM feishu_admin.auth_idempotency`).toEqual([{ status: 'succeeded' }])
  })
  it('LARK-AUTH-PREF-002: duplicate concurrent requests replay, altered payload conflicts and stale versions cannot overwrite', async () => {
    const a = await setup(), key = randomUUID(), body = { marketing_enabled: false, expected_version: 1 }
    const results = await Promise.all(Array.from({ length: 4 }, () => update(a, body, key)))
    for (const r of results) expect(r.body).toMatchObject({ ok: true })
    expect((await update(a, { ...body, marketing_enabled: true }, key)).body).toMatchObject({ ok: false, error: { code: 'IDEMPOTENCY_CONFLICT' } })
    expect((await update(a, { ...body, marketing_enabled: true })).body).toMatchObject({ ok: false, error: { code: 'VERSION_CONFLICT' } })
    expect(await service.db.admin`SELECT marketing_enabled,row_version FROM feishu_admin.account_notification_preference`).toEqual([{ marketing_enabled: false, row_version: '2' }])
    expect(await service.db.admin`SELECT id FROM feishu_admin.auth_event`).toHaveLength(1)
    expect(await service.db.admin`SELECT id FROM feishu_admin.auth_idempotency`).toHaveLength(1)
  })
  it('LARK-AUTH-PREF-003: selector alone, mismatched browser, duplicate account cookie and forged secrets are rejected', async () => {
    const a = await setup(), other = await service.browser()
    for (const headers of [
      { cookie: a.browser.cookie },
      { cookie: `${other.cookie}; __Host-auth_${a.session.public_id}=${a.secret}`, 'x-csrf-token': other.csrf },
      { cookie: a.cookie + `; __Host-auth_${a.session.public_id}=${a.secret}` },
      { cookie: `${a.browser.cookie}; __Host-auth_${a.session.public_id}=${'a'.repeat(43)}` },
      { 'x-account-context': randomUUID() },
    ]) expect((await update(a, undefined, undefined, headers)).body).toMatchObject({ ok: false, error: { code: 'UNAUTHENTICATED' } })
    expect(await service.db.admin`SELECT id FROM feishu_admin.account_notification_preference`).toHaveLength(0)
  })
  it('LARK-AUTH-PREF-004: tenant, member, account, credential version and expiry are authoritative', async () => {
    const a = await setup()
    for (const [deny, restore] of [
      [`UPDATE feishu_admin.tenant SET status='suspended' WHERE id=${a.tenant.id}`, `UPDATE feishu_admin.tenant SET status='active' WHERE id=${a.tenant.id}`],
      [`UPDATE feishu_admin.member SET account_status='frozen' WHERE id=${a.member.id}`, `UPDATE feishu_admin.member SET account_status='active' WHERE id=${a.member.id}`],
      [`UPDATE feishu_admin.tenant_account SET status='locked' WHERE id=${a.account.id}`, `UPDATE feishu_admin.tenant_account SET status='active' WHERE id=${a.account.id}`],
      [`UPDATE feishu_admin.tenant_account SET auth_version=2 WHERE id=${a.account.id}`, `UPDATE feishu_admin.tenant_account SET auth_version=1 WHERE id=${a.account.id}`],
      [`UPDATE feishu_admin.login_session SET idle_expires_at=now()-interval '1 second' WHERE id=${a.session.id}`, `UPDATE feishu_admin.login_session SET idle_expires_at=now()+interval '1 hour' WHERE id=${a.session.id}`],
    ]) { await service.db.admin.unsafe(deny); expect((await update(a)).body).toMatchObject({ ok: false, error: { code: 'UNAUTHENTICATED' } }); await service.db.admin.unsafe(restore) }
    expect(await service.db.admin`SELECT id FROM feishu_admin.auth_event`).toHaveLength(0)
  })
  it('LARK-AUTH-PREF-005: revocation between identity verification and business transaction prevents writes', async () => {
    const a = await setup()
    beforeBusiness = () => service.db.admin`UPDATE feishu_admin.login_session SET revoked_at=now(),revoked_reason='test' WHERE id=${a.session.id}`
    expect((await update(a)).body).toMatchObject({ ok: false, error: { code: 'UNAUTHENTICATED' } })
    expect(await service.db.admin`SELECT id FROM feishu_admin.account_notification_preference`).toHaveLength(0)
  })
  it('LARK-AUTH-PREF-006: audit failure rolls back preference and idempotency; security notifications cannot be disabled', async () => {
    const a = await setup()
    expect((await update(a, { marketing_enabled: false, expected_version: 1, security_enabled: false })).body).toMatchObject({ ok: false, error: { code: 'INVALID_ARGUMENT' } })
    await service.db.admin.unsafe("CREATE FUNCTION feishu_admin.reject_pref_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'test audit failure'; END $$; CREATE TRIGGER test_pref_audit BEFORE INSERT ON feishu_admin.auth_event FOR EACH ROW EXECUTE FUNCTION feishu_admin.reject_pref_audit()")
    try {
      expect((await update(a)).body.ok).toBe(false)
      expect(await service.db.admin`SELECT id FROM feishu_admin.account_notification_preference`).toHaveLength(0)
      expect(await service.db.admin`SELECT id FROM feishu_admin.auth_idempotency`).toHaveLength(0)
    } finally { await service.db.admin.unsafe('DROP TRIGGER test_pref_audit ON feishu_admin.auth_event; DROP FUNCTION feishu_admin.reject_pref_audit()') }
  })
  it('LARK-AUTH-PREF-007: routing role cannot be assumed; wrong credentials reveal no tenant and reused connections do not cross tenants', async () => {
    const a = await setup(), b = await setup()
    for (const account of [a, b, a]) {
      const rows = await service.db.admin`SELECT row_version FROM feishu_admin.account_notification_preference WHERE tenant_id=${account.tenant.id}`
      const result = await update(account, { marketing_enabled: account === a, expected_version: Number(rows[0]?.row_version ?? 1) })
      expect(result.body, JSON.stringify(result.body)).toMatchObject({ ok: true })
    }
    if (service.db.dialect === 'mysql') {
      const web = await mysqlRole()
      try {
        expect(await web.call('resolve_web_session_route', [a.session.public_id, a.browser.id, 'f'.repeat(64)])).toEqual([])
        expect(await web.query('SELECT id FROM login_session')).toEqual([])
        await web.assertRestricted('web')
        await expect(web.query("SET ROLE 'mokelay_auth_router'")).rejects.toMatchObject({ code: 'ER_ROLE_NOT_GRANTED' })
      } finally { await web.close() }
    } else {
    const sql = postgres(process.env.Lark_DATABASE_URL!, { max: 1 })
    try {
      expect(await sql`SELECT * FROM feishu_admin.resolve_web_session_route(${a.session.public_id},${a.browser.id},${'f'.repeat(64)})`).toEqual([])
      expect(await sql`SELECT id FROM feishu_admin.login_session`).toEqual([])
      await expect(sql.unsafe('SET ROLE mokelay_auth_router')).rejects.toMatchObject({ code: '42501' })
    } finally { await sql.end() }
    }
    expect(await service.db.admin`SELECT tenant_id,marketing_enabled FROM feishu_admin.account_notification_preference ORDER BY tenant_id`).toEqual([{ tenant_id: a.tenant.id, marketing_enabled: true }, { tenant_id: b.tenant.id, marketing_enabled: false }])
  })
})

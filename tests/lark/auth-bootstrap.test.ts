import { createHash, randomBytes } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { createApp, createRouter, toNodeListener } from 'h3'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { auditedFetch as fetch, recordLarkEvidence } from '../helpers/lark-evidence'
import { createLarkApplication } from '../../server/utils/lark/application'
import { createLarkTestDatabase } from '../helpers/lark-postgres'
import { mysqlRole } from '../helpers/lark-mysql-role'

const uuid = '5fb67883-9e52-5682-8e2f-3aa275ec8cb1'
const readAsset = (path: string) => readFile(resolve('server/assets/lark', path))

describe('Lark Auth bootstrap: real HTTP and complete canonical database model', () => {
  let database: Awaited<ReturnType<typeof createLarkTestDatabase>>
  let server: Server, base: string
  let failCredential = false
  const key = randomBytes(32)
  const app = createLarkApplication({ readAsset, runtime: { resolveCredential: async () => {
    if (failCredential) throw new Error('test credential failure')
    return key
  } } })
  beforeAll(async () => {
    database = await createLarkTestDatabase()
    await app.snapshot()
    const h3 = createApp(); const router = createRouter()
    router.use('/api/lark/:apiJsonUuid', app.handler)
    h3.use(router)
    server = createServer(toNodeListener(h3))
    await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  }, 120_000)
  afterAll(async () => {
    if (server) await new Promise<void>((done, reject) => server.close(error => error ? reject(error) : done()))
    if (database) await database.close()
  })
  afterEach(async () => {
    recordLarkEvidence('database', (await database.admin`SELECT
      (SELECT count(*)::int FROM feishu_admin.browser_session) AS browsers,
      (SELECT count(*)::int FROM feishu_admin.tenant_account) AS accounts,
      (SELECT count(*)::int FROM feishu_admin.login_session) AS sessions`)[0])
  })
  async function request(cookie?: string) {
    const response = await fetch(`${base}/api/lark/${uuid}`, { headers: cookie ? { Cookie: cookie } : {} })
    const body = await response.json()
    expect(body, JSON.stringify(body)).toMatchObject({ ok: true })
    return { response, body, cookie: response.headers.get('set-cookie')!.split(';')[0]! }
  }

  it('creates every canonical owned table and executes with non-owner, non-bypass privileges', async () => {
    const specs = resolve(process.env.LARK_SPEC_ROOT ?? '../../../mokelay-lark-workspace')
    const ownership = JSON.parse(await readFile(resolve(specs, 'design/platform/ownership.json'), 'utf8')) as { tables: Array<{ table: string }> }
    const expectedTables = ownership.tables.map(row => row.table).sort()
    expect(new Set(expectedTables).size).toBe(expectedTables.length)
    expect(expectedTables.length).toBeGreaterThan(0)
    if (database.dialect === 'mysql') {
      const tables = await database.admin`SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA='lark' AND TABLE_TYPE='BASE TABLE' AND LEFT(TABLE_NAME,9)<>'_mokelay_'`
      expect(tables.map(row => String(row.TABLE_NAME)).sort()).toEqual(expectedTables)
      const web = await mysqlRole()
      try { await web.assertRestricted('web') } finally { await web.close() }
      return
    }
    const tables = await database.admin`SELECT tablename FROM pg_tables WHERE schemaname='feishu_admin'`
    expect(tables.map(row => String(row.tablename)).sort()).toEqual(expectedTables)
    const [role] = await database.admin`SELECT rolsuper,rolbypassrls FROM pg_roles WHERE rolname='lark_test_web'`
    expect(role).toEqual({ rolsuper: false, rolbypassrls: false })
  })

  it('LARK-AUTH-BOOTSTRAP-001: creates an opaque browser binding without creating an account/session', async () => {
    const r = await request()
    expect(r.response.headers.get('cache-control')).toBe('no-store')
    expect(r.response.headers.get('set-cookie')).toMatch(/HttpOnly/)
    expect(r.response.headers.get('set-cookie')).toMatch(/Secure/)
    expect(r.response.headers.get('set-cookie')).toMatch(/SameSite=Lax/)
    expect(Object.keys(r.body.data).sort()).toEqual(['available_methods', 'csrf_token', 'registration_regions'])
    expect(r.body.data.csrf_token).toMatch(/^[A-Za-z0-9_-]{43}$/)
    const secret = r.cookie.split('=')[1]!
    const digest = createHash('sha256').update(secret).digest('hex')
    const [record] = await database.admin`SELECT binding_hash FROM feishu_admin.browser_session WHERE binding_hash=${digest}`
    expect(record.binding_hash).not.toBe(secret)
    expect((await database.admin`SELECT count(*)::int AS count FROM feishu_admin.tenant_account`)[0]!.count).toBe(0)
    expect((await database.admin`SELECT count(*)::int AS count FROM feishu_admin.login_session`)[0]!.count).toBe(0)
  })

  it('LARK-AUTH-BOOTSTRAP-002: reuses only a live matching binding and CSRF token', async () => {
    const first = await request()
    const second = await request(first.cookie)
    expect(second.cookie).toBe(first.cookie)
    expect(second.body.data.csrf_token).toBe(first.body.data.csrf_token)
    const digest = createHash('sha256').update(first.cookie.split('=')[1]!).digest('hex')
    await database.admin`UPDATE feishu_admin.browser_session SET revoked_at=now() WHERE binding_hash=${digest}`
    const renewed = await request(first.cookie)
    expect(renewed.cookie).not.toBe(first.cookie)
    expect(renewed.body.data.csrf_token).not.toBe(first.body.data.csrf_token)
  })

  it('LARK-AUTH-BOOTSTRAP-003: expires bindings and rejects a forged binding', async () => {
    const original = await request()
    const digest = createHash('sha256').update(original.cookie.split('=')[1]!).digest('hex')
    await database.admin`UPDATE feishu_admin.browser_session SET expires_at=now()-interval '1 second' WHERE binding_hash=${digest}`
    expect((await request(original.cookie)).cookie).not.toBe(original.cookie)
    expect((await request('__Host-auth_browser=forged')).cookie).not.toBe('__Host-auth_browser=forged')
  })

  it('LARK-AUTH-BOOTSTRAP-004: rolls back creation and sends no cookie on credential failure', async () => {
    const before = (await database.admin`SELECT count(*)::int AS count FROM feishu_admin.browser_session`)[0]!.count
    failCredential = true
    try {
      const response = await fetch(`${base}/api/lark/${uuid}`)
      expect((await response.json()).ok).toBe(false)
      expect(response.headers.get('set-cookie')).toBeNull()
    } finally { failCredential = false }
    expect((await database.admin`SELECT count(*)::int AS count FROM feishu_admin.browser_session`)[0]!.count).toBe(before)
  })

  it('TC-AUTH-23-001/backend: advertises published password login and hides unconfigured delivery, QR and SSO', async () => {
    expect((await request()).body.data.available_methods).toEqual(['password'])
  })

  it('rejects direct Fragment access, wrong methods and unauthorized debug traces', async () => {
    expect((await (await fetch(`${base}/api/lark/auth__bootstrap`)).json()).ok).toBe(false)
    expect((await (await fetch(`${base}/api/lark/${uuid}`, { method: 'POST' })).json()).error.code).toBe('REQUEST_METHOD_MISMATCH')
    const response = await fetch(`${base}/api/lark/${uuid}?debug=true`, { headers: { 'x-mokelay-debug': '1' } })
    expect(await response.json()).not.toHaveProperty('debug')
  })
})

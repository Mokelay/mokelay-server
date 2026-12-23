import { createHash, randomBytes } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { createApp, createRouter, toNodeListener } from 'h3'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { auditedFetch as fetch, assertLarkApiData } from '../helpers/lark-evidence'
import { createLocalMysqlFixture } from '../helpers/lark-mysql-local'
import { createLarkApplication } from '../../server/utils/lark/application'

const uuid = '5fb67883-9e52-5682-8e2f-3aa275ec8cb1', operation = 'AUTH_BOOTSTRAP'
describe('Auth bootstrap on local MySQL lark through the actual DSL HTTP handler', () => {
  let database: Awaited<ReturnType<typeof createLocalMysqlFixture>>
  let server: Server, base: string, failCredential = false
  const key = randomBytes(32), owned = new Set<string>()
  const app = createLarkApplication({ readAsset: path => readFile(resolve('server/assets/lark', path)), runtime: {
    resolveCredential: async () => { if (failCredential) throw new Error('controlled credential failure'); return key },
  } })
  beforeAll(async () => {
    database = await createLocalMysqlFixture()
    await app.snapshot()
    const h3 = createApp(), router = createRouter()
    router.use('/api/lark/:apiJsonUuid', app.handler); h3.use(router)
    server = createServer(toNodeListener(h3))
    await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  }, 120_000)
  afterAll(async () => {
    if (server) await new Promise<void>((done, reject) => server.close(error => error ? reject(error) : done()))
    if (database) {
      for (const digest of owned) await database.execute('DELETE FROM browser_session WHERE binding_hash=?', [digest])
      await database.close()
    }
  })
  async function request(cookie?: string) {
    const response = await fetch(`${base}/api/lark/${uuid}`, { headers: cookie ? { Cookie: cookie } : {} })
    const body = await response.json()
    expect(body, JSON.stringify(body)).toMatchObject({ ok: true })
    const actualCookie = response.headers.get('set-cookie')!.split(';')[0]!
    const digest = createHash('sha256').update(actualCookie.split('=')[1]!).digest('hex')
    owned.add(digest)
    return { response, body, cookie: actualCookie, digest }
  }
  async function counts() { return (await database.query('SELECT (SELECT COUNT(*) FROM tenant_account) AS accounts,(SELECT COUNT(*) FROM login_session) AS sessions,(SELECT COUNT(*) FROM browser_session) AS browsers'))[0]! }

  it('LARK-AUTH-BOOTSTRAP-001: persists the opaque browser binding and leaves account/session data unchanged', async () => {
    const before = await counts(), result = await request()
    expect(result.response.headers.get('cache-control')).toBe('no-store')
    expect(result.response.headers.get('set-cookie')).toMatch(/HttpOnly.*Secure.*SameSite=Lax/)
    expect(Object.keys(result.body.data).sort()).toEqual(['available_methods','csrf_token','registration_regions'])
    expect(result.body.data.csrf_token).toMatch(/^[A-Za-z0-9_-]{43}$/)
    const rows = await database.query('SELECT binding_hash,revoked_at FROM browser_session WHERE binding_hash=?', [result.digest])
    assertLarkApiData(operation, 'stored binding is exactly the returned secret digest', rows, [{ binding_hash: result.digest, revoked_at: null }])
    const after = await counts()
    assertLarkApiData(operation, 'no account/session creation and exactly one browser row', after, { ...before, browsers: String(BigInt(String(before.browsers)) + 1n) })
  })

  it('LARK-AUTH-BOOTSTRAP-002: reuses a live binding and replaces a revoked binding', async () => {
    const first = await request(), before = await counts(), second = await request(first.cookie)
    expect(second.cookie).toBe(first.cookie); expect(second.body.data.csrf_token).toBe(first.body.data.csrf_token)
    assertLarkApiData(operation, 'live reuse writes no new records', await counts(), before)
    await database.execute('UPDATE browser_session SET revoked_at=NOW(6) WHERE binding_hash=?', [first.digest])
    const renewed = await request(first.cookie)
    expect(renewed.cookie).not.toBe(first.cookie)
    assertLarkApiData(operation, 'revoked row remains revoked', (await database.query('SELECT revoked_at IS NOT NULL AS revoked FROM browser_session WHERE binding_hash=?', [first.digest]))[0], { revoked: '1' })
  })

  it('LARK-AUTH-BOOTSTRAP-003: expiry and forged cookies cannot reuse the stored binding', async () => {
    const first = await request()
    await database.execute('UPDATE browser_session SET expires_at=NOW(6)-INTERVAL 1 SECOND WHERE binding_hash=?', [first.digest])
    expect((await request(first.cookie)).cookie).not.toBe(first.cookie)
    const forged = await request('__Host-auth_browser=forged')
    expect(forged.cookie).not.toBe('__Host-auth_browser=forged')
    assertLarkApiData(operation, 'forged secret was never stored', await database.query('SELECT id FROM browser_session WHERE binding_hash=?', [createHash('sha256').update('forged').digest('hex')]), [])
  })

  it('LARK-AUTH-BOOTSTRAP-004: credential failure rolls back the candidate browser row and sends no cookie', async () => {
    const before = await counts(); failCredential = true
    try {
      const response = await fetch(`${base}/api/lark/${uuid}`)
      expect((await response.json()).ok).toBe(false); expect(response.headers.get('set-cookie')).toBeNull()
    } finally { failCredential = false }
    assertLarkApiData(operation, 'failed request leaves all tested rows unchanged', await counts(), before)
  })

  it('TC-AUTH-23-001/backend: advertises published password login and hides unconfigured delivery, QR and SSO', async () => {
    expect((await request()).body.data.available_methods).toEqual(['password'])
  })

  it('LARK-AUTH-BOOTSTRAP-005: rejects direct Fragment calls, wrong methods and unauthorized debug access', async () => {
    expect((await (await fetch(`${base}/api/lark/auth__bootstrap`)).json()).ok).toBe(false)
    expect((await (await fetch(`${base}/api/lark/${uuid}`, { method: 'POST' })).json()).error.code).toBe('REQUEST_METHOD_MISMATCH')
    const response = await fetch(`${base}/api/lark/${uuid}?debug=true`, { headers: { 'x-mokelay-debug': '1' } })
    expect(await response.json()).not.toHaveProperty('debug')
    const cookie = response.headers.get('set-cookie')
    if (cookie) owned.add(createHash('sha256').update(cookie.split(';')[0]!.split('=')[1]!).digest('hex'))
  })
})

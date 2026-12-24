import { createServer } from 'node:http'
import { createApp, createRouter, defineEventHandler, getRouterParam, toNodeListener } from 'h3'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { assetDigest } from 'mokelay-server-core/utils/application-release'
import cors from '../../server/middleware/cors'
import role from '../../server/middleware/lark-role'
import { createLarkApplication } from '../../server/utils/lark/application'
import { handleLarkPreflight } from '../../server/utils/lark/cors'
import { larkApiOrigin, larkPublicOrigins } from '../../server/utils/lark/origins'
import { larkReadiness } from '../../server/utils/lark/readiness'
import { finishLarkSsoCallback } from '../../server/utils/lark/sso-protocol'

const web = 'https://127.0.0.1:5188'
const staff = 'https://staff.mokelay.com'
const general = 'https://editor.mokelay.com'
const api = 'https://api.mokelay.com'
const path = '/api/lark/cors_probe'

// Mount the real role gate, CORS middleware and release handler. The browser
// entry fails authentication before querying a database.
function fixture() {
  const blocks = [{ uuid: 'starter', nextBlock: null }]
  const common = { schemaVersion: 2, module: 'auth', blocks, response: { ready: true } }
  const defs = [
    { ...common, uuid: 'cors_probe', method: 'POST', fragment: false },
    { ...common, uuid: 'auth__browser_identity', params: ['bindingHash'], fragment: true },
  ]
  const files = new Map<string, string>()
  const assets = defs.map(def => {
    const path = 'apis/' + (def.fragment ? 'fragment/' : '') + def.uuid + '.json'
    const bytes = JSON.stringify(def)
    files.set(path, bytes)
    return { path, uuid: def.uuid, kind: def.fragment ? 'fragment' : 'endpoint', module: 'auth', sha256: assetDigest(bytes) }
  })
  files.set('manifest.json', JSON.stringify({
    schemaVersion: 1, application: 'lark', releaseId: 'cors_v1', status: 'published', assets,
    internal: [{ name: 'auth.browser.identity', module: 'auth', fragmentUuid: 'auth__browser_identity' }],
    http: [{ uuid: 'cors_probe', module: 'auth', method: 'POST', path, auth: 'browser', transport: 'json',
      origin: { method: 'POST', path: '/probe', operationId: 'probe' } }],
  }))
  return createLarkApplication({ readAsset: async key => files.get(key)! })
}

let base: string
const server = createServer()
beforeAll(async () => {
  const lark = fixture()
  await lark.snapshot()
  const app = createApp()
  app.use(cors)
  app.use(role)
  const router = createRouter()
  router.get('/api/mokelay/me', defineEventHandler(() => ({ ok: true })))
  router.use('/api/lark/:apiJsonUuid', defineEventHandler(event => {
    const id = getRouterParam(event, 'apiJsonUuid')
    if (id === 'cors_probe') return lark.handler(event)
    const entry = id === 'staff' ? { auth: 'staff', method: 'POST' } as const
      : id === 'service' ? { auth: 'service', method: 'POST' } as const
      : id === 'callback' ? { auth: 'public', method: 'POST', protocolPolicy: 'auth.sso.saml' } as const
      : { auth: 'session', method: id === 'upload' ? 'PUT' : 'GET' } as const
    if (handleLarkPreflight(event, entry, [staff])) return ''
    return id === 'callback' ? finishLarkSsoCallback(event) : { ok: true }
  }))
  app.use(router)
  larkReadiness.complete()
  server.on('request', toNodeListener(app))
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
  base = 'http://127.0.0.1:' + (server.address() as { port: number }).port
})
beforeEach(() => {
  vi.stubEnv('LARK_RUN_ROLE', 'web')
  vi.stubEnv('LARK_PUBLIC_ORIGINS', web + ', https://lark.mokelay.com')
  vi.stubEnv('LARK_API_ORIGIN', api)
  vi.stubEnv('Lark_DATABASE_URL', undefined)
})
afterEach(() => vi.unstubAllEnvs())
afterAll(async () => {
  server.closeAllConnections()
  await new Promise<void>(done => server.close(() => done()))
})

function options(url: string, origin: string, method: string, headers = 'content-type') {
  return fetch(base + url, { method: 'OPTIONS', headers: {
    origin, 'Access-Control-Request-Method': method, 'Access-Control-Request-Headers': headers,
  } })
}

it('checks preflight against the published method before authenticating and exposes JSON errors and download headers', async () => {
  const headers = 'Content-Type, X-CSRF-Token, X-Account-Context, Idempotency-Key, If-Match'
  for (const [url, method, requested] of [
    [path + '?a=1', 'POST', headers], ['/api/lark/upload', 'PUT', headers],
    ['/api/lark/download', 'GET', 'Range, X-Account-Context'],
  ]) {
    const response = await options(url, web, method, requested)
    expect(response.status).toBe(204)
    expect(response.headers.get('access-control-allow-origin')).toBe(web)
    expect(response.headers.get('access-control-allow-credentials')).toBe('true')
    expect(response.headers.get('access-control-allow-methods')).toBe(method)
    expect(response.headers.get('access-control-allow-headers')).toBe(requested.toLowerCase())
    expect(response.headers.get('vary')).toContain('Access-Control-Request-Headers')
  }
  const response = await fetch(base + path, { method: 'POST', headers: { origin: web } })
  expect(await response.json()).toMatchObject({ ok: false, error: { code: 'UNAUTHENTICATED' } })
  expect(response.headers.get('access-control-allow-origin')).toBe(web)
  expect(response.headers.get('access-control-allow-credentials')).toBe('true')
  expect(response.headers.get('vary')).toContain('Origin')
  for (const name of ['X-Request-Id', 'Content-Range', 'Content-Disposition', 'Retry-After']) {
    expect(response.headers.get('access-control-expose-headers')).toContain(name)
  }
})

it('rejects unregistered origins, methods and headers, preserving cookie CSRF enforcement on actual writes', async () => {
  for (const [origin, method, name] of [
    [general, 'POST', 'content-type'], [web + '.evil.test', 'POST', 'content-type'], ['null', 'POST', 'content-type'],
    [web, 'GET', 'content-type'], [web, 'POST', 'X-Verified-Staff'],
  ]) {
    const denied = await options(path, origin, method, name)
    expect(denied.status).toBe(403)
    expect(denied.headers.has('access-control-allow-origin')).toBe(false)
  }
  for (const origin of [web, general]) {
    const denied = await fetch(base + path, { method: 'POST', headers: { origin, cookie: '__Host-auth_browser=' + 'a'.repeat(43) } })
    expect(await denied.json()).toMatchObject({ ok: false, error: { code: 'CSRF_INVALID' } })
    expect(denied.headers.get('access-control-allow-origin')).toBe(origin === web ? web : null)
  }
})

it('keeps staff, mTLS and SSO separate, preserving the fixed IdP redirect to the primary frontend', async () => {
  const staffRequest = await options('/api/lark/staff', staff, 'POST', 'authorization')
  expect(staffRequest.headers.get('access-control-allow-origin')).toBe(staff)
  expect(staffRequest.headers.has('access-control-allow-credentials')).toBe(false)
  for (const id of ['staff', 'service', 'callback']) {
    expect((await options('/api/lark/' + id, web, 'POST')).status).toBe(403)
  }
  const callback = () => fetch(base + '/api/lark/callback?next=https://evil.test', {
    method: 'POST', redirect: 'manual', headers: { origin: general, 'x-forwarded-host': 'evil.test' },
  })
  const redirect = await callback()
  expect(redirect.status).toBe(303)
  expect(redirect.headers.get('location')).toBe(web + '/auth/sso/result')
  expect(redirect.headers.has('access-control-allow-origin')).toBe(false)
  vi.stubEnv('LARK_API_ORIGIN', undefined)
  expect((await callback()).headers.get('location')).toBe('/auth/sso/result')
})

it('keeps non-Lark and legacy routes compatible and does not short circuit the worker role', async () => {
  for (const url of ['/api/mokelay/example', '/api/lark/reimbursement_init']) {
    const res = await options(url, general, 'POST')
    expect(res.status).toBe(204)
    expect(res.headers.get('access-control-allow-origin')).toBe(general)
  }
  for (const url of ['/api/docs/v1/realtime', '/api/messenger/v1/realtime']) {
    expect((await options(url, general, 'GET')).headers.has('access-control-allow-origin')).toBe(false)
  }
  vi.stubEnv('LARK_RUN_ROLE', 'worker')
  expect((await fetch(base + '/api/mokelay/me')).status).toBe(503)
  expect((await options('/api/mokelay/me', general, 'GET')).status).toBe(503)
  expect((await options(path, web, 'POST')).status).toBe(503)
})

it('rejects wildcard, credential, insecure external API and path origins', () => {
  expect(larkPublicOrigins()).toEqual([web, 'https://lark.mokelay.com'])
  expect(larkApiOrigin()).toBe(api)
  for (const invalid of ['*', 'https://*.mokelay.com', 'https://user@mokelay.com', web + '/foo']) {
    vi.stubEnv('LARK_PUBLIC_ORIGINS', invalid)
    vi.stubEnv('LARK_API_ORIGIN', invalid)
    expect(larkPublicOrigins).toThrow()
    expect(larkApiOrigin).toThrow()
  }
  vi.stubEnv('LARK_API_ORIGIN', 'http://api.mokelay.com')
  expect(larkApiOrigin).toThrow()
})

it('keeps platform routes available while a new Lark release is starting', async () => {
  const readiness = vi.spyOn(larkReadiness, 'ready', 'get').mockReturnValue(false)
  try {
    expect((await fetch(base + '/api/mokelay/me')).status).toBe(200)
    expect((await options('/api/lark/reimbursement_init', general, 'GET')).status).toBe(204)
    expect((await fetch(base + path, { method: 'POST' })).status).toBe(503)
    expect((await options(path, web, 'POST')).status).toBe(503)
  } finally {
    readiness.mockRestore()
  }
})

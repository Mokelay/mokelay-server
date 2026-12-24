import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { X509Certificate } from 'node:crypto'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { handleUpgrade } from '../../scripts/lark-dev/web.mjs'
import { devConfig, developmentKeys, ensureBrowserTls, platformEnvironment } from '../../scripts/lark-dev/config.mjs'
import { serviceEnvironment } from '../../scripts/lark-dev/services.mjs'

let dir
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'mokelay-local-test-')) })
afterEach(() => rmSync(dir, { recursive: true, force: true }))

it('keeps the front end and HTTPS API on distinct loopback ports', () => {
  expect(devConfig({})).toMatchObject({ origin: 'https://127.0.0.1:5188', apiOrigin: 'https://127.0.0.1:8787' })
  expect(devConfig({ LARK_WEB_PORT: '5101', LARK_API_PORT: '8101' })).toMatchObject({
    origin: 'https://127.0.0.1:5101', apiOrigin: 'https://127.0.0.1:8101',
  })
  for (const port of ['0', '3000', '3100', '5173', '5188', '8793', 'http://localhost', '65536']) {
    expect(() => devConfig({ LARK_API_PORT: port })).toThrow()
  }
  expect(() => devConfig({ NODE_ENV: 'production' })).toThrow()
})

it('retains local encryption and lookup keys, and refuses silent key replacement', () => {
  const first = developmentKeys(dir, 'server-a')
  expect(developmentKeys(dir, 'server-a')).toEqual(first)
  expect(statSync(join(dir, 'keys.json')).mode & 0o077).toBe(0)
  expect(() => developmentKeys(dir, 'server-b')).toThrow()
  writeFileSync(join(dir, 'accounts.json'), '{}')
  rmSync(join(dir, 'keys.json'))
  expect(() => developmentKeys(dir, 'server-a')).toThrow()
})

it('uses a stable browser certificate and distinct mTLS service identities', () => {
  const config = devConfig({ LARK_DEV_DIR: dir })
  const tls = ensureBrowserTls(config, {})
  const cert = new X509Certificate(readFileSync(tls.LARK_DEV_TLS_CERT))
  expect(cert.checkIP('127.0.0.1')).toBe('127.0.0.1')
  expect(ensureBrowserTls(config, {})).toEqual(tls)
  expect(() => ensureBrowserTls(config, { LARK_DEV_TLS_KEY: tls.LARK_DEV_TLS_KEY })).toThrow()

  const { web, worker } = serviceEnvironment(config)
  const ca = new X509Certificate(web.LARK_SERVICE_CLIENT_CA)
  expect(cert.verify(ca.publicKey)).toBe(false)
  expect(worker.LARK_SERVICE_TLS_KEY).toBeUndefined()
  expect(web.LARK_TASKS_CARD_CLIENTS_JSON).toBeUndefined()
  const { services } = JSON.parse(web.LARK_SERVICE_REGISTRY_JSON)
  expect(new Set(services.map(row => row.certificateSha256)).size).toBe(services.length)
  for (const name of ['TASKS_CARD', 'CALENDAR_CARD', 'CALENDAR_SERVICE']) {
    for (const client of JSON.parse(worker['LARK_' + name + '_CLIENTS_JSON'])) {
      const peer = new X509Certificate(client.cert)
      expect(peer.verify(ca.publicKey)).toBe(true)
      const actual = peer.fingerprint256.replaceAll(':', '').toLowerCase()
      expect(services.find(row => row.id === client.serviceId).certificateSha256).toBe(actual)
    }
  }
})

it('merges platform settings without exposing the Lark installer or Worker credentials', () => {
  const config = devConfig({ LARK_API_PORT: '9100' })
  const file = {
    Mokelay_DATABASE_URL: 'mysql://user@localhost/mokelay',
    Lark_DATABASE_URL: 'mysql://installer@localhost/lark',
    CORS_ORIGINS: 'https://custom.example.test',
    OAUTH_CALLBACK_BASE_URL: 'http://localhost:8787',
  }
  const web = platformEnvironment(config, file, { LARK_WORKER_DATABASE_URL: 'worker', SESSION_SECRET: 'local' })
  expect(web.CORS_ORIGINS.split(',')).toEqual(expect.arrayContaining([
    'https://custom.example.test', 'https://127.0.0.1:5173', 'https://127.0.0.1:3000',
  ]))
  expect(web.CORS_ORIGINS).not.toContain(config.origin)
  expect(web.Lark_DATABASE_URL).toBeUndefined()
  expect(web.LARK_WORKER_DATABASE_URL).toBeUndefined()
  expect(web.Reimbursement_DATABASE_URL).toBeUndefined()
  expect(web.Mokelay_DATABASE_URL).toBe(file.Mokelay_DATABASE_URL)
  expect(web.OAUTH_CALLBACK_BASE_URL).toBe('https://127.0.0.1:9100')
  expect(web.OAUTH_APP_BASE_URL).toBe(config.websiteOrigin)
  file.Lark_DATABASE_URL = 'mysql://user@localhost/lark'
  expect(platformEnvironment(config, file, {}).Reimbursement_DATABASE_URL).toBe(file.Lark_DATABASE_URL)
})

it.each(['EPIPE', 'ECONNRESET'])('isolates %s on a disconnected dev WSS client', async code => {
  const warn = vi.fn()
  const proxy = vi.fn().mockRejectedValueOnce(Object.assign(new Error(), { code })).mockResolvedValueOnce()
  const handle = handleUpgrade(proxy, warn)
  const old = { destroy: vi.fn() }, next = { destroy: vi.fn() }
  const request = { url: '/api/messenger/v1/realtime' }, head = Buffer.from('ws')
  await handle(request, old, head)
  await handle(request, next, head)
  expect(old.destroy).toHaveBeenCalledOnce()
  expect(proxy).toHaveBeenLastCalledWith(request, next, head)
  expect(next.destroy).not.toHaveBeenCalled()
  expect(warn).not.toHaveBeenCalled()
})

it('reports other upgrade failures without logging the request or private error text', async () => {
  const warn = vi.fn(), socket = { destroy: vi.fn() }
  const handle = handleUpgrade(() => { throw Object.assign(new Error('private'), { statusCode: 503 }) }, warn)
  await handle({ headers: { cookie: 'private' } }, socket, Buffer.alloc(0))
  expect(socket.destroy).toHaveBeenCalledOnce()
  expect(warn).toHaveBeenCalledWith('[lark] WebSocket proxy failed', 503)
})

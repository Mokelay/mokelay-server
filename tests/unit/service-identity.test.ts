import assert from 'node:assert/strict'
import { it, expect } from 'vitest'
import { createHmac, randomBytes } from 'node:crypto'
import { request } from 'node:https'
import { defineEventHandler } from 'h3'
import { parseServiceRegistry, verifyServiceRequest } from '../../server/utils/service-identity'
import { startServiceListener, closeServiceListener } from '../../server/utils/service-listener'
import { serviceTestCertificates } from '../helpers/lark-service-certificates'
import { serviceTestEnvironment } from '../helpers/lark-service'
import { larkServiceConfiguration } from '../../server/utils/lark/service-config'
import { readFile } from 'node:fs/promises'
it('verifies actual mTLS peers and raw provider proofs without trusting browser or proxy identity', async () => {
const certs = serviceTestCertificates(), signingKey = randomBytes(32)
const path = '/api/lark/00000000-0000-4000-8000-000000000001', timestamp = String(Math.floor(Date.now() / 1000))
const registry = parseServiceRegistry(JSON.stringify({ services: [{ id: 'delivery-test', certificateSha256: certs.fingerprint,
  bindings: ['auth.delivery.receipt'], providers: ['controlled-test'] }], providers: { 'controlled-test': signingKey.toString('base64') } }))
const policy = { binding: 'auth.delivery.receipt', method: 'POST' as const, path, providerSignature: true, maxBodyBytes: 16384 }
let executions = 0
const server = await startServiceListener({ ...certs.server, ca: certs.ca, host: '127.0.0.1', port: 0 }, [path], defineEventHandler(async event => {
  try { const service = await verifyServiceRequest(event, policy, registry); executions++; return { ok: true, service } }
  catch (error) { return { ok: false, code: (error as { data?: { code?: string } }).data?.code } }
}))
const port = (server.address() as { port: number }).port
const raw = JSON.stringify({ provider: 'controlled-test', event_id: 'one', outcome: 'delivered' })
function headers(body = raw, time = timestamp, signPath = path) {
  return { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), 'x-provider-timestamp': time,
    'x-provider-signature': createHmac('sha256', signingKey).update(`mokelay.provider-receipt.v1\nPOST\n${signPath}\n${time}\n`).update(body).digest('hex') }
}
function send(options: { body?: string, headers?: Record<string, string | number | string[]>, peer?: typeof certs.delivery | null, path?: string } = {}) {
  return new Promise<any>((done, reject) => {
    const req = request({ hostname: '127.0.0.1', port, path: options.path ?? path, method: 'POST', ca: certs.ca,
      ...(options.peer === null ? {} : options.peer ?? certs.delivery), headers: options.headers ?? headers(options.body), agent: false }, res => {
      const chunks: Buffer[] = []; res.on('data', chunk => chunks.push(chunk)); res.on('end', () => { try { done(JSON.parse(Buffer.concat(chunks).toString())) } catch (e) { reject(e) } })
    }); req.setTimeout(5000, () => req.destroy(new Error('Test request timed out'))); req.on('error', reject); req.end(options.body ?? raw)
  })
}
try {
  const valid = await send(); assert.equal(valid.ok, true); assert.deepEqual(valid.service, { id: 'delivery-test', authentication: 'mtls', binding: 'auth.delivery.receipt', providers: ['controlled-test'], provider: 'controlled-test' })
  assert.equal((await send({ body: raw.replace('delivered', 'rejected!'), headers: headers() })).ok, false)
  assert.equal((await send({ headers: headers(raw, String(Number(timestamp) - 301)) })).ok, false)
  assert.equal((await send({ headers: headers(raw, timestamp, '/api/lark/other') })).ok, false)
  assert.equal((await send({ headers: { ...headers(), cookie: '__Host-auth_browser=forged' } })).ok, false)
  assert.equal((await send({ headers: { ...headers(), 'x-verified-service': 'delivery-test' } })).ok, false)
  assert.equal((await send({ headers: { ...headers(), 'x-provider-signature': [headers()['x-provider-signature'], headers()['x-provider-signature']] } })).ok, false)
  assert.equal((await send({ body: raw.replace('controlled-test', 'different-agent'), headers: headers(raw.replace('controlled-test', 'different-agent')) })).ok, false)
  assert.equal((await send({ body: JSON.stringify({ provider: 'controlled-test', padding: 'x'.repeat(17000) }) })).ok, false)
  assert.equal((await send({ peer: certs.unregistered })).ok, false)
  await assert.rejects(send({ peer: certs.untrusted }))
  await assert.rejects(send({ peer: null }))
  assert.equal((await send({ path: '/api/lark/not-registered' })).ok, false)
  assert.equal(executions, 1)
  assert.throws(() => parseServiceRegistry('{"services":[],"providers":{}}'))
  expect((await send({ headers: { ...headers(), 'x-provider-signature': '0'.repeat(64) } })).code).toBe('INVALID_SERVICE_SIGNATURE')
} finally { await closeServiceListener(server); certs.cleanup() }

}, 30_000)

it('covers current release callbacks with separate Auth and Files test certificates without widening either identity', async () => {
  const fixture = serviceTestEnvironment()
  const manifest = JSON.parse(await readFile('server/assets/lark/manifest.json', 'utf8'))
  const configuration = larkServiceConfiguration(manifest)!
  const authPath = '/api/lark/auth-proof', filesPath = '/api/lark/files-proof'
  const server = await startServiceListener(configuration.listener, [authPath, filesPath], defineEventHandler(async event => {
    try {
      const auth = event.path === authPath
      const service = await verifyServiceRequest(event, { binding: auth ? 'auth.delivery.receipt' : 'files.scan.result',
        method: 'POST', path: auth ? authPath : filesPath, providerSignature: auth, maxBodyBytes: 16384 }, configuration.registry)
      return { ok: true, service }
    } catch (error) { return { ok: false, code: (error as { data?: { code?: string } }).data?.code } }
  }))
  try {
    const base = `https://127.0.0.1:${(server.address() as { port: number }).port}`
    expect(configuration.registry.services.map(s => [s.id, s.bindings])).toEqual([
      ['delivery-test', ['auth.delivery.receipt', 'auth.delivery.retry']],
      ['files-test', ['files.scan.result', 'messenger.media.result']],
      ['organization-test', ['messenger.organization.sync']],
      ['calendar-device-test', ['calendar.room.heartbeat']],
      ['calendar-events-test', ['calendar.events.ingest']],
      ['calendar-reminder-test', ['calendar.reminder.dispatch']],
      ['calendar-booking-test', ['calendar.booking.roll_forward']],
      ['tasks-test', ['tasks.sync.consume']],
      ['messenger-test', ['messenger.service.ingest']],
      ['retention-test', ['messenger.retention.run']],
    ])
    expect(new Set(configuration.registry.services.map(s => s.certificateSha256)).size).toBe(10)
    expect((await fixture.send(base, authPath, { provider: 'controlled-test' })).body).toMatchObject({ ok: true, service: { id: 'delivery-test' } })
    expect((await fixture.send(base, filesPath, {}, { peer: fixture.certs.files, signed: false })).body).toMatchObject({ ok: true, service: { id: 'files-test' } })
    expect((await fixture.send(base, filesPath, {}, { signed: false })).body).toEqual({ ok: false, code: 'INVALID_SERVICE_SIGNATURE' })
    expect((await fixture.send(base, authPath, { provider: 'controlled-test' }, { peer: fixture.certs.files })).body).toEqual({ ok: false, code: 'INVALID_SERVICE_SIGNATURE' })
    expect((await fixture.send(base, filesPath, {}, { peer: fixture.certs.unregistered, signed: false })).body).toEqual({ ok: false, code: 'INVALID_SERVICE_SIGNATURE' })
  } finally { await closeServiceListener(server); fixture.close() }
}, 30_000)

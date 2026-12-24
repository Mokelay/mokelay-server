// Live checks for the existing stack. No launch, migrations or credentials.
import assert from 'node:assert/strict'
import { X509Certificate } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { get } from 'node:https'
import { join } from 'node:path'
import { devConfig } from './config.mjs'

const { dir, ports, origin, editorOrigin, websiteOrigin, apiOrigin } = devConfig()
const ca = readFileSync(process.env.LARK_DEV_TLS_CERT || join(dir, 'localhost.crt'))
const certificate = new X509Certificate(ca)

function httpsCheck(url) {
  return new Promise((resolve, reject) => {
    const request = get(url, { ca, agent: false, signal: AbortSignal.timeout(15000) }, response => {
      const fingerprint = response.socket.getPeerCertificate().fingerprint256
      let body = ''
      response.setEncoding('utf8')
      response.on('data', chunk => { body += chunk })
      response.on('error', reject)
      response.on('end', () => resolve({ status: response.statusCode, fingerprint, body }))
    })
    request.on('error', reject)
  })
}

for (const url of [apiOrigin + '/health', websiteOrigin, editorOrigin, origin + '/auth/login']) {
  const { status, fingerprint, body } = await httpsCheck(url)
  assert.equal(fingerprint, certificate.fingerprint256, 'Unexpected TLS certificate on ' + url)
  assert.equal(status, 200, 'Wait for npm run dev to finish starting ' + url)
  if (url === apiOrigin + '/health') {
    assert.deepEqual(JSON.parse(body), { ok: true, service: 'mokelay-server', state: 'ready' })
  }
}

const worker = 'http://127.0.0.1:' + ports.WORKER
const request = (path, method = 'GET') => fetch(worker + path, {
  method, signal: AbortSignal.timeout(5000), redirect: 'error', headers: { Origin: editorOrigin },
})
const health = await request('/health')
assert.equal(health.status, 200)
assert.deepEqual(await health.json(), { ok: true, service: 'mokelay-server', state: 'ready' })
for (const method of ['GET', 'OPTIONS']) {
  const response = await request('/api/mokelay/me', method)
  await response.body?.cancel()
  assert.equal(response.status, 503, 'Worker must reject ' + method + ' on platform routes')
  assert.equal(response.headers.has('access-control-allow-origin'), false)
}
console.log('Passed shared HTTPS certificate, Web and Worker readiness and Worker API isolation')

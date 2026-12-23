import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'

/** Isolated, controlled workforce IdP; never connects to a real employee directory. */
export async function workforceTestEnvironment() {
  const issuer = 'https://controlled-workforce.example.test', audience = 'lark-support-test'
  const keys = await generateKeyPair('ES256'), active = new Map<string, Record<string, unknown>>()
  const credential = 'Bearer controlled-introspection-' + randomUUID()
  let calls = 0
  const server = createServer(async (request, response) => {
    calls++
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(chunk)
    if (request.method !== 'POST' || request.headers.authorization !== credential) {
      response.writeHead(401); response.end(); return
    }
    const token = new URLSearchParams(Buffer.concat(chunks).toString()).get('token') ?? ''
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify(active.get(token) ?? { active: false }))
  })
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
  const env = {
    LARK_STAFF_IDENTITY_JSON: JSON.stringify({ issuer, audience, algorithms: ['ES256'], acr: 'test:staff:mfa', secondFactors: ['otp'], allowedOrigins: [],
      jwks: { keys: [{ ...await exportJWK(keys.publicKey), kid: 'test-workforce', alg: 'ES256', use: 'sig' }] } }),
    LARK_STAFF_INTROSPECTION_URL: `http://127.0.0.1:${(server.address() as { port: number }).port}/introspect`,
    LARK_STAFF_INTROSPECTION_AUTHORIZATION: credential,
  }
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]))
  Object.assign(process.env, env)
  async function issue(subject: string, changes: Record<string, unknown> = {}) {
    const now = Math.floor(Date.now() / 1000), claims = { iss: issuer, aud: audience, sub: subject, sid: randomUUID(), jti: randomUUID(),
      iat: now, exp: now + 300, auth_time: now - 60, mfa_time: now, amr: ['pwd', 'otp'], acr: 'test:staff:mfa', scope: 'support.auth.recovery.review', ...changes }
    const token = await new SignJWT(claims).setProtectedHeader({ alg: 'ES256', kid: 'test-workforce', typ: 'at+jwt' }).sign(keys.privateKey)
    active.set(token, { active: true, iss: claims.iss, sub: claims.sub, sid: claims.sid, jti: claims.jti })
    return { token, authorization: 'Bearer ' + token, subject, issuer, revoke: () => active.delete(token) }
  }
  async function close() {
    server.closeAllConnections(); await new Promise<void>(done => server.close(() => done()))
    for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value }
  }
  return { issue, close, env, issuer, get introspections() { return calls } }
}

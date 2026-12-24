import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'
import { devConfig } from './config.mjs'
import { agreements, developmentPassword, workforceIssuer as issuer } from './seed.mjs'

const reviewers = ['reviewer-a', 'reviewer-b']
const audience = 'lark-support-local'
const acr = 'local:staff:mfa'
const kid = 'local-workforce'
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/
const cliFile = 'identity-cli.json'

function localDirectory(dir) {
  const stat = lstatSync(dir)
  if (process.env.NODE_ENV === 'production' || !stat.isDirectory() || stat.mode & 0o077 ||
      (process.getuid && stat.uid !== process.getuid())) throw new Error('Expected a private local Lark development directory')
}

function readPrivate(path) {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat) return null
  if (!stat.isFile() || stat.mode & 0o077 || (process.getuid && stat.uid !== process.getuid())) {
    throw new Error('Expected a private Lark development file (0600)')
  }
  return JSON.parse(readFileSync(path, 'utf8'))
}

// Short synchronous writes keep local key and case mutations serialized.
function savePrivate(path, data) {
  const temp = path + '.' + randomUUID()
  try {
    writeFileSync(temp, JSON.stringify(data, null, 2) + '\n', { flag: 'wx', mode: 0o600, flush: true })
    renameSync(temp, path)
  } finally {
    rmSync(temp, { force: true })
  }
}

function totp(secret) {
  const step = Buffer.alloc(8)
  step.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)))
  const bytes = createHmac('sha1', secret).update(step).digest()
  const value = bytes.readUInt32BE(bytes.at(-1) & 15) & 0x7fffffff
  return String(value % 1_000_000).padStart(6, '0')
}

function base32(secret) {
  let bits = 0, value = 0, encoded = ''
  for (const byte of secret) {
    value = (value << 8) | byte
    bits += 8
    while (bits >= 5) {
      bits -= 5
      encoded += 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'[(value >>> bits) & 31]
    }
  }
  return encoded
}

function serve(handle) {
  return createServer(async (req, res) => {
    res.setHeader('cache-control', 'no-store')
    res.setHeader('x-content-type-options', 'nosniff')
    const reply = (result, status = 200) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(result))
    try {
      const url = new URL(req.url, 'http://127.0.0.1')
      const chunks = []
      let size = 0
      for await (const chunk of req) {
        if ((size += chunk.length) > 131072) return reply({}, 413)
        chunks.push(chunk)
      }
      const text = Buffer.concat(chunks).toString('utf8')
      const body = url.pathname === '/introspect' ? new URLSearchParams(text) : text ? JSON.parse(text) : {}
      await handle(req, url, body, reply, res)
    } catch {
      if (!res.headersSent) reply({}, 400)
    }
  })
}

function listen(server, port) {
  return new Promise((resolve, reject) => server.once('error', reject).listen(port, '127.0.0.1', resolve))
}

function vaultRequest(path, body, reply, state, file) {
  const { reference, tenant_id } = body
  const match = /^vault:\/\/lark\/auth\/(sso|totp)\/([a-f0-9-]+)$/.exec(reference)
  if (!match || !uuid.test(match[2]) || typeof tenant_id !== 'string' || !/^[1-9][0-9]*$/.test(tenant_id)) {
    return reply({}, 400)
  }
  const kind = match[1]
  const vault = new Map(state.vault)
  const entry = vault.get(reference)
  if (entry && entry.tenant !== tenant_id) return reply({}, 403)
  if (path === '/vault') {
    if (!entry) return reply({}, 403)
    return reply({ reference, tenant_id, secret_base64: entry.secret })
  }
  const result = { reference, tenant_id }
  if (path === '/vault-delete') {
    vault.delete(reference)
    result.deleted = true
  } else {
    if (path !== '/' + kind + '-create') return reply({}, 404)
    if (entry) return reply({}, 409)
    const secret = kind === 'totp' ? randomBytes(20) : Buffer.from(JSON.stringify(body.secret))
    if (secret.length > 2048 || (kind === 'totp' && !uuid.test(body.account_label))) return reply({}, 400)
    vault.set(reference, { tenant: tenant_id, secret: secret.toString('base64'), account: body.account_label })
    result.created = true
    if (kind === 'totp') result.otpauth_uri = 'otpauth://totp/Mokelay:' + body.account_label +
      '?secret=' + base32(secret) + '&issuer=Mokelay&algorithm=SHA1&digits=6&period=30'
  }
  const updated = [...vault]
  savePrivate(file, { ...state, vault: updated })
  state.vault = updated
  return reply(result, result.created ? 201 : 200)
}

function recoveryRequest(path, body, reply, { cases, caseFile, staff, accounts }) {
  // Only the dedicated development recovery account is eligible. Applicant hints
  // cannot choose the target, action, evidence, reviewer or verification status.
  const target = accounts.recover?.accountId
  const { request_id, operation } = body
  if (!target) return reply({}, 503)
  if (path === '/register' && uuid.test(request_id)) {
    if (!cases.has(request_id)) {
      const evidence = Object.fromEntries(reviewers.map(name => [name, 'evidence://' + randomUUID()]))
      const entry = { target_account_id: target, allowed_action: 'reset_password', evidence }
      savePrivate(caseFile, [...cases, [request_id, entry]])
      cases.set(request_id, entry)
    }
    return reply({ request_id, case_ref: 'case://' + request_id, status: 'registered' })
  }
  const expires_at = new Date(Date.now() + 20_000).toISOString()
  const subject = body.staff?.subject
  if (path === '/case') {
    if (body.staff?.issuer !== issuer || ![...staff.values()].some(actor =>
      actor.sub === subject && actor.sid === body.staff.session_id && actor.jti === body.staff.token_id)) return reply({}, 403)
    if (operation === 'list') {
      const offset = Number(body.cursor || 0), limit = Number(body.limit)
      if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) return reply({}, 400)
      const ids = [...cases.keys()].reverse()
      return reply({ issuer, subject, request_ids: ids.slice(offset, offset + limit),
        next_cursor: offset + limit < ids.length ? String(offset + limit) : null, expires_at })
    }
  }
  const item = cases.get(request_id)
  if (!item || item.target_account_id !== target || body.case_ref !== 'case://' + request_id) return reply({}, 403)
  const valid_review_ids = body.reviews.filter(review => review.issuer === issuer && reviewers.includes(review.subject) &&
    review.evidence_ref === item.evidence[review.subject]).map(review => review.review_id)
  const result = { request_id, case_ref: body.case_ref, target_account_id: target,
    allowed_action: item.allowed_action, request_version: Number(body.request_version), valid_review_ids, expires_at }
  if (path === '/execution') {
    if (body.target_account_id !== target || body.allowed_action !== item.allowed_action || !valid_review_ids.length ||
        valid_review_ids.length !== body.reviews.length || body.reviews.some(review => review.decision !== 'approve') ||
        !/^[0-9a-f]{64}$/.test(body.verification_hash)) return reply({}, 403)
    return reply({ ...result, verification_hash: body.verification_hash, verified: true })
  }
  const verified = operation === 'detail' || item.evidence[subject] === body.evidence_ref
  return reply({ ...result, issuer, subject, allowed: true, verified, evidence_ref: body.evidence_ref ?? null })
}

// Browser traffic is proxied only to the workforce listener. The provider and
// CLI endpoints have separate bearer credentials on an unpublished loopback port.
export async function startIdentity({ origin, dir, port, apiOrigin }) {
  localDirectory(dir)
  for (const value of [origin, apiOrigin]) {
    const url = new URL(value)
    if (url.origin !== value || url.protocol !== 'https:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
      throw new Error('Development identity requires local HTTPS origins')
    }
  }
  const keys = await generateKeyPair('ES256')
  const jwks = { keys: [{ ...await exportJWK(keys.publicKey), alg: 'ES256', use: 'sig', kid }] }
  const token = randomBytes(32).toString('base64url')
  const introspection = 'Bearer ' + randomBytes(32).toString('base64url')
  const cli = randomBytes(32).toString('base64url')
  const cliPath = join(dir, cliFile)
  const seed = readPrivate(join(dir, 'accounts.json'))
  const file = join(dir, seed ? 'accounts.json' : 'vault.json')
  const state = seed ?? readPrivate(file) ?? { accounts: {}, vault: [] }
  const caseFile = join(dir, 'cases.json')
  const cases = new Map(readPrivate(caseFile) ?? [])
  const inbox = new Map(), staff = new Map()
  const prune = () => {
    for (const [key, entry] of inbox) if (entry.deadline <= Date.now()) inbox.delete(key)
    for (const [key, actor] of staff) if (actor.exp * 1000 <= Date.now()) staff.delete(key)
  }

  const web = serve(async (req, url, body, reply, res) => {
    prune()
    if (req.method === 'GET' && url.pathname.startsWith('/api/workforce/legal/')) {
      const code = url.pathname.slice('/api/workforce/legal/'.length)
      if (!Object.hasOwn(agreements, code)) return reply({}, 404)
      return res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' }).end(agreements[code])
    }
    if (req.headers.cookie || req.headers['x-account-context'] || (req.headers.origin && req.headers.origin !== origin)) {
      return reply({}, 403)
    }
    if (url.pathname === '/api/workforce/login' && req.method === 'POST' && req.headers.origin === origin) {
      if (!reviewers.includes(body.username) || body.password !== developmentPassword || body.code !== '123456') return reply({}, 401)
      const now = Math.floor(Date.now() / 1000)
      const claims = { iss: issuer, aud: audience, sub: body.username, sid: randomUUID(), jti: randomUUID(), iat: now,
        exp: now + 300, auth_time: now, mfa_time: now, amr: ['pwd', 'otp'], acr, scope: 'support.auth.recovery.review' }
      const signed = await new SignJWT(claims).setProtectedHeader({ alg: 'ES256', typ: 'at+jwt', kid }).sign(keys.privateKey)
      staff.set('Bearer ' + signed, claims)
      return reply({ token: signed, expires_at: new Date(claims.exp * 1000).toISOString() })
    }
    if (url.pathname !== '/api/workforce/case' || req.method !== 'GET') return reply({}, 404)
    const actor = staff.get(req.headers.authorization)
    if (!actor) return reply({}, 401)
    const entry = cases.get(url.searchParams.get('request_id'))
    if (!entry) return reply({}, 404)
    return reply({ target_account_id: entry.target_account_id, allowed_action: entry.allowed_action, evidence_ref: entry.evidence[actor.sub] })
  })

  const providers = serve((req, url, body, reply) => {
    prune()
    const path = url.pathname
    const auth = req.headers.authorization
    if (req.method !== 'POST' || req.headers.origin || req.headers.cookie) return reply({}, 403)
    if (path === '/introspect' && auth === introspection) {
      const actor = staff.get('Bearer ' + body.get('token'))
      return reply(actor ? { active: true, iss: issuer, sub: actor.sub, sid: actor.sid, jti: actor.jti } : { active: false })
    }
    if (path === '/code' && auth === 'Bearer ' + cli) {
      const code = body.event ? inbox.get(body.event)?.code : [...inbox.values()].filter(item => item.code).at(-1)?.code
      return code ? reply({ code }) : reply({}, 404)
    }
    if (auth !== 'Bearer ' + token) return reply({}, 401)
    if (path === '/delivery' && body.event_key) {
      if (!inbox.has(body.event_key)) inbox.set(body.event_key, {
        id: randomUUID(), code: body.message?.variables?.code, deadline: Date.now() + 300_000,
      })
      return reply({ accepted: true, message_id: inbox.get(body.event_key).id }, 202)
    }
    if (path === '/push' && req.headers['x-mokelay-channel'] === 'apns:sandbox' && body.delivery_id && body.token) {
      return reply({ delivery_id: body.delivery_id }, 202)
    }
    if (path === '/password' && body.algorithm === 'sha256' && /^[a-f0-9]{5}$/.test(body.prefix)) {
      const suffixes = ['123456789012345', 'passwordpassword', 'qwertyuiopasdfgh']
        .map(value => createHash('sha256').update(value).digest('hex')).filter(hash => hash.startsWith(body.prefix)).map(hash => hash.slice(5))
      return reply({ algorithm: 'sha256', prefix: body.prefix, complete: true, catalog_version: 'local-development', suffixes })
    }
    if (['/vault', '/vault-delete', '/totp-create', '/sso-create'].includes(path)) return vaultRequest(path, body, reply, state, file)
    if (['/register', '/case', '/execution'].includes(path)) {
      return recoveryRequest(path, body, reply, { cases, caseFile, staff, accounts: state.accounts })
    }
    return reply({}, 404)
  })

  async function close() {
    await Promise.all([providers, web].filter(server => server.listening).map(server => new Promise(done => {
      server.close(done)
      server.closeAllConnections()
    })))
    if (readPrivate(cliPath)?.token === cli) rmSync(cliPath, { force: true })
  }
  try {
    await listen(web, port)
    await listen(providers, 0)
    const privatePort = providers.address().port
    savePrivate(cliPath, { port: privatePort, token: cli })
    const base = 'http://127.0.0.1:' + privatePort
    return { close, env: {
      LARK_STAFF_IDENTITY_JSON: JSON.stringify({ issuer, audience, algorithms: ['ES256'], acr, secondFactors: ['otp'], allowedOrigins: [origin], jwks }),
      LARK_STAFF_INTROSPECTION_URL: base + '/introspect',
      LARK_STAFF_INTROSPECTION_AUTHORIZATION: introspection,
      LARK_AUTH_QR_AUTHORIZE_URL: origin + '/auth/qr/authorize',
      LARK_AUTH_NATIVE_AUTHORIZE_URL: origin + '/auth/native/authorize',
      LARK_AUTH_NATIVE_CLIENTS: JSON.stringify([{ client_id: 'mokelay.ios', platform: 'ios', redirect_uris: ['https://app.example.test/oauth/callback'] }]),
      LARK_AUTH_SSO_CALLBACK_ORIGIN: apiOrigin,
      LARK_PUSH_APNS_SANDBOX_URL: base + '/push',
      LARK_PUSH_APNS_SANDBOX_API_TOKEN: token,
      LARK_AUTH_VAULT_CREATE_URL: base + '/totp-create',
      LARK_AUTH_SSO_VAULT_CREATE_URL: base + '/sso-create',
      LARK_AUTH_VAULT_DELETE_URL: base + '/vault-delete',
      LARK_AUTH_VAULT_RESOLVE_URL: base + '/vault',
      LARK_AUTH_VAULT_API_TOKEN: token,
      LARK_AUTH_DELIVERY_URL: base + '/delivery',
      LARK_AUTH_DELIVERY_API_TOKEN: token,
      LARK_AUTH_PASSWORD_SCREEN_URL: base + '/password',
      LARK_AUTH_PASSWORD_SCREEN_API_TOKEN: token,
      LARK_AUTH_RECOVERY_CASE_URL: base + '/case',
      LARK_AUTH_RECOVERY_CASE_API_TOKEN: token,
      LARK_AUTH_RECOVERY_CASE_REGISTER_URL: base + '/register',
      LARK_AUTH_RECOVERY_EXECUTION_URL: base + '/execution',
      LARK_CONTACTS_SHARE_URL: origin + '/contacts/share',
      LARK_CONTACTS_ADAPTERS_JSON: JSON.stringify(['message', 'group'].map(kind => ({ kind, key: 'default', path: '/messenger' }))),
    } }
  } catch (error) {
    await close()
    throw error
  }
}

async function readCode(args) {
  const dir = ['otp', 'admin'].includes(args[0]) ? devConfig().dir : resolve(args.shift() || '.')
  localDirectory(dir)
  if (args[0] === 'admin') {
    const state = readPrivate(join(dir, 'accounts.json'))
    const id = state?.accounts?.admin?.accountId
    const entry = state?.vault.find(([ref, value]) => ref.startsWith('vault://lark/auth/totp/') && (!value.account || value.account === id))
    if (!id || !entry) throw new Error('未找到已初始化的本地管理员 TOTP')
    return totp(Buffer.from(entry[1].secret, 'base64'))
  }
  if (args[0] !== 'otp') throw new Error('Usage: node scripts/lark-dev/identity.mjs [dir] admin | otp [event_key]')
  const cli = readPrivate(join(dir, cliFile))
  if (!Number.isSafeInteger(cli?.port)) throw new Error('请先启动 Lark 开发服务')
  const response = await fetch('http://127.0.0.1:' + cli.port + '/code', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(3000),
    headers: { authorization: 'Bearer ' + cli.token, 'content-type': 'application/json' }, body: JSON.stringify({ event: args[1] }),
  })
  if (!response.ok) throw new Error('未找到有效的本地验证码')
  return (await response.json()).code
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    console.log(await readCode(process.argv.slice(2)))
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}

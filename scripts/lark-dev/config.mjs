import { execFileSync } from 'node:child_process'
import { createPrivateKey, randomBytes, X509Certificate } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

export function devConfig(env = process.env) {
  if (env.NODE_ENV === 'production') throw new Error('Lark local services are disabled in production')
  const dir = resolve(env.LARK_DEV_DIR || join(homedir(), '.local/share/mokelay/lark-dev'))
  const ports = {}
  for (const [name, fallback] of Object.entries({ WEB: 5188, API: 8787, WORKFORCE: 8792, WORKER: 8793, SERVICE: 8794 })) {
    const key = 'LARK_' + name + '_PORT'
    const port = Number(env[key] || fallback)
    if (!Number.isInteger(port) || port < 1024 || port > 65535 || [3000, 3100, 5173, ...Object.values(ports)].includes(port)) {
      throw new Error('Invalid or duplicate port for ' + key)
    }
    ports[name] = port
  }
  const local = port => 'https://127.0.0.1:' + port
  return {
    dir, ports, origin: local(ports.WEB), apiOrigin: local(ports.API),
    editorOrigin: local(5173), websiteOrigin: local(3000), renderOrigin: 'http://localhost:3100',
  }
}

// Only the Web role needs platform credentials. The Lark database URL is
// supplied separately from the restricted runtime installation.
export function platformEnvironment(config, file, shell = process.env) {
  const { apiOrigin, websiteOrigin, editorOrigin, renderOrigin } = config
  const entries = Object.entries({ ...file, ...shell }).filter(([key]) =>
    !/^lark_/i.test(key) && (key.endsWith('_DATABASE_URL') ||
      /^(?:MOKELAY_|SESSION_SECRET$|COOKIE_DOMAIN$|OPENAI_|SMTP_|OAUTH_|CLOUDFLARE_)/.test(key)))
  const platform = Object.fromEntries(entries)
  // Older workspaces install the independent reimbursement example in lark
  // with the same login as the platform. Never import a separate installer.
  if (!platform.Reimbursement_DATABASE_URL && platform.Mokelay_DATABASE_URL && file.Lark_DATABASE_URL) {
    const existing = new URL(platform.Mokelay_DATABASE_URL)
    if (existing.protocol === 'mysql:' && ['127.0.0.1', 'localhost', '[::1]'].includes(existing.hostname)) {
      existing.pathname = '/lark'
      if (existing.href === new URL(file.Lark_DATABASE_URL).href) platform.Reimbursement_DATABASE_URL = existing.href
    }
  }
  const configured = (shell.CORS_ORIGINS ?? file.CORS_ORIGINS ?? '').split(',').map(value => value.trim()).filter(Boolean)
  const origins = new Set([...configured, editorOrigin, websiteOrigin, renderOrigin])
  return {
    ...platform,
    CORS_ORIGINS: [...origins].join(','),
    OAUTH_APP_BASE_URL: websiteOrigin,
    OAUTH_CALLBACK_BASE_URL: apiOrigin,
  }
}

function privateDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const info = lstatSync(dir)
  if (!info.isDirectory() || info.mode & 0o077 || (process.getuid && info.uid !== process.getuid())) {
    throw new Error('LARK_DEV_DIR must be a private directory owned by the current user (0700)')
  }
}

export function ensureBrowserTls({ dir }, env = process.env) {
  privateDir(dir)
  const { LARK_DEV_TLS_KEY: key, LARK_DEV_TLS_CERT: cert } = env
  if (Boolean(key) !== Boolean(cert)) throw new Error('Configure both LARK_DEV_TLS_KEY and LARK_DEV_TLS_CERT')
  const keyPath = key ? resolve(key) : join(dir, 'localhost.key')
  const certPath = cert ? resolve(cert) : join(dir, 'localhost.crt')
  if (!cert && (!existsSync(certPath) || !existsSync(keyPath) ||
    Date.parse(new X509Certificate(readFileSync(certPath)).validTo) < Date.now() + 86400000)) {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
      '-nodes', '-subj', '/CN=localhost', '-days', '365', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1',
      '-addext', 'extendedKeyUsage=serverAuth', '-keyout', keyPath, '-out', certPath], {stdio:'pipe'})
  }
  const certificate = new X509Certificate(readFileSync(certPath))
  if (!certificate.checkIP('127.0.0.1') || !certificate.checkPrivateKey(createPrivateKey(readFileSync(keyPath)))
    || Date.parse(certificate.validTo) < Date.now() || Date.parse(certificate.validFrom) > Date.now()) {
    throw new Error('Expected a valid local certificate for 127.0.0.1 and its matching private key')
  }
  return { LARK_DEV_TLS_CERT: certPath, LARK_DEV_TLS_KEY: keyPath }
}

const names = [
  'AUTH_LOOKUP', 'AUTH_HINT', 'AUTH_CSRF', 'AUTH_DELIVERY', 'AUTH_IDENTIFIER', 'AUTH_SESSION',
  'AUTH_OTP', 'AUTH_RECOVERY', 'AUTH_RECOVERY_REQUEST', 'AUTH_CURSOR', 'CALENDAR_CURSOR', 'TASKS_CURSOR',
  'CONTACTS_RECEIPT', 'CONTACTS_DISCOVERY', 'CONTACTS_SHARE', 'DOCS_LINK', 'DOCS_CURSOR', 'FILES_ACCESS',
  'MESSENGER_CURSOR', 'MESSENGER_TICKET', 'MESSENGER_INVITE', 'MESSENGER_PUSH', 'ORGANIZATION_DOMAIN',
  'ORGANIZATION_CURSOR', 'ORGANIZATION_CONTACT', 'ORGANIZATION_SCOPE', 'ORGANIZATION_FIELD',
].map(name => 'LARK_' + name + '_KEY_B64')

// Keep lookup keys stable across restarts. Never silently replace a missing key for a seeded database.
export function developmentKeys(dir, serverId) {
  privateDir(dir)
  const path = join(dir, 'keys.json')
  if (!existsSync(path)) {
    if (existsSync(join(dir, 'accounts.json'))) throw new Error('Restore the original Lark development keys.json')
    const keys = Object.fromEntries(names.map(key => [key, randomBytes(32).toString('base64')]))
    writeFileSync(path, JSON.stringify({ serverId, keys }), { flag: 'wx', mode: 0o600, flush: true })
  }
  const state = JSON.parse(readFileSync(path, 'utf8'))
  if (state.serverId !== serverId || names.some(name => !/^[A-Za-z0-9+/]{43}=$/.test(state.keys?.[name]))) {
    throw new Error('Lark development secrets do not match this MySQL instance. Check LARK_DEV_DIR.')
  }
  return Object.fromEntries(names.map(name => [name, state.keys[name]]))
}

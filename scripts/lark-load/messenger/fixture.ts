import { spawn } from 'node:child_process'
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { setTimeout as wait } from 'node:timers/promises'
import { getCACertificates, setDefaultCACertificates } from 'node:tls'
import type { ApplicationRelease } from 'mokelay-server-core/utils/application-release'
import { createLarkMysqlTestDatabase } from '../../../tests/helpers/lark-mysql'
import { startLarkWorker, stopLarkProcess } from '../../../tests/helpers/lark-process'

export const sha = (data: Buffer | string) => createHash('sha256').update(data).digest('hex')
export type Database = Awaited<ReturnType<typeof createLarkMysqlTestDatabase>>
export type Actor = { index: number; id: string; browser: string; headers: Record<string, string>; identity: { tenant_id: string; member_id: string } }
export type Group = {
  id: string; cid: string; users: Actor[]; memberVersion: string; epoch: Map<number, string>
  startSeq: string; startEvent: string
}
const webEntry = '.output/server/index.mjs'

export async function releaseInfo() {
  const local = await readFile('server/assets/lark/manifest.json', 'utf8')
  const chunk = await readFile('.output/server/chunks/raw/manifest.mjs', 'utf8')
  const marker = 'const manifest = '
  const first = chunk.indexOf(marker)
  // Inspect Rollup's literal without executing any generated JS in the driver.
  const line = chunk.slice(first + marker.length).split('\n', 1)[0].trim()
  if (first < 0 || !line.endsWith(';') || JSON.parse(line.slice(0, -1)) !== local)
    throw Error('Published and bundled Lark manifests differ')
  const manifest = JSON.parse(local) as ApplicationRelease
  const ws = await readFile('server/assets/lark/ws/messenger.json', 'utf8')
  if (manifest.status !== 'published' ||
      !manifest.assets.some(a => a.path === 'ws/messenger.json' && a.sha256 === sha(ws)))
    throw Error('Messenger binding not published')
  const { path, protocol } = JSON.parse(ws)
  if (path !== '/api/messenger/v1/realtime' || protocol !== 'mokelay.messenger.v1.json')
    throw Error('Unexpected Messenger protocol')
  function route(name: string) {
    const module = name === 'NATIVE_AUTH_AUTHORIZE' ? 'auth' : 'messenger'
    const entry = manifest.http.find(e => e.module === module && e.origin.operationId === name)
    if (!entry || !/^[a-z][a-z0-9_]*$/.test(entry.uuid) || entry.path !== '/api/lark/' + entry.uuid) throw Error('Missing route ' + name)
    return entry.path
  }
  return {
    releaseId: manifest.releaseId, manifestSha256: sha(local), artifactSha256: sha(await readFile(webEntry)),
    nitroSha256: sha(await readFile('.output/server/chunks/nitro/nitro.mjs')),
    path, protocol, routes: Object.fromEntries(['groupCreate', 'realtimeTicket', 'syncBatch', 'messageSend'].map(n => [n, route(n)])),
    authorize: route('NATIVE_AUTH_AUTHORIZE'),
  }
}
type Release = Awaited<ReturnType<typeof releaseInfo>>

async function freePort() {
  const listener = createServer()
  await new Promise<void>((done, fail) => {
    listener.once('error', fail)
    listener.listen(0, '127.0.0.1', done)
  })
  const port = (listener.address() as {port: number}).port
  await new Promise<void>(done => listener.close(() => done()))
  return port
}

// The production test helper starts a plain HTTP socket. The load case requires
// TLS at the packaged endpoint itself, including the websocket upgrade.
async function webRole(env: NodeJS.ProcessEnv, db: Database) {
  const port = await freePort()
  const base = 'https://127.0.0.1:' + port
  const child = spawn(process.execPath, [webEntry], {
    env: { ...env, LARK_PUBLIC_ORIGINS: base, LARK_RUN_ROLE: 'web', NITRO_HOST: '127.0.0.1',
      NITRO_PORT: String(port), NITRO_SSL_CERT: db.service.certs.server.cert, NITRO_SSL_KEY: db.service.certs.server.key },
    stdio: 'ignore',
  })
  const started = Date.now()
  try {
    while (Date.now() - started < 180_000) {
      if (child.exitCode !== null || child.signalCode !== null) throw Error('Packaged Web exited before readiness')
      const res = await fetch(base + '/health', { signal: AbortSignal.timeout(1500) }).catch(() => undefined)
      if (res) {
        const health = await res.json()
        if (res.ok && health.state === 'ready') return { child, base, port, startupMs: Date.now() - started }
        if (health.state === 'failed') throw Error('Packaged Web initialization failed')
      }
      await wait(200)
    }
    throw Error('Packaged Web readiness timeout')
  } catch (e) { await stopLarkProcess(child); throw e }
}

export async function startFixture(release: Release) {
  if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0' || process.env.LARK_EVIDENCE_DIR)
    throw Error('Require TLS verification and an isolated load evidence directory')
  const original = getCACertificates()
  const db = await createLarkMysqlTestDatabase()
  let web: Awaited<ReturnType<typeof webRole>> | undefined
  let worker: Awaited<ReturnType<typeof startLarkWorker>> | undefined
  const cleanup = async () => {
    try {
      for (const role of [worker, web]) if (role) await stopLarkProcess(role.child)
    } finally {
      setDefaultCACertificates(original)
      await db.close()
    }
  }
  try {
    // Only this Vitest fork trusts this fixture CA. No user-supplied DB, asset,
    // transport or supplier environment is passed through to either subprocess.
    setDefaultCACertificates([db.service.certs.ca])
    const csrf = randomBytes(32)
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH, TZ: 'UTC', NODE_ENV: 'test',
      ...db.service.env, ...db.workforce.env, Lark_DATABASE_URL: process.env.Lark_DATABASE_URL,
      LARK_MYSQL_VIEWS_SCHEMA: 'lark_runtime', LARK_MYSQL_SECURITY_SHA256: process.env.LARK_MYSQL_SECURITY_SHA256,
      LARK_AUTH_CSRF_KEY_B64: csrf.toString('base64'), LARK_TEST_BOOT_TIMEOUT_MS: '180000',
      LARK_AUTH_NATIVE_AUTHORIZE_URL: 'https://auth.example.test' + release.authorize,
      LARK_AUTH_NATIVE_CLIENTS: JSON.stringify([{client_id:'host.ios', platform:'ios', redirect_uris:['https://native.test/callback']}]),
    }
    for (const k of ['AUTH_LOOKUP','ORGANIZATION_CURSOR','ORGANIZATION_FIELD','MESSENGER_CURSOR','MESSENGER_TICKET','TASKS_CURSOR','CALENDAR_CURSOR','DOCS_CURSOR'])
      env['LARK_' + k + '_KEY_B64'] = randomBytes(32).toString('base64')
    web = await webRole(env, db)
    worker = await startLarkWorker({ ...env, LARK_PUBLIC_ORIGINS: web.base, LARK_WORKER_DATABASE_URL: db.workerUrl })
    const base = web.base
    const http: Record<string, { attempted: number; ok: number }> = {}
    async function post(who: Actor, name: keyof Release['routes'], body: object, key: string = randomUUID()) {
      const count = http[name] ??= { attempted: 0, ok: 0 }
      count.attempted++
      const response = await fetch(base + release.routes[name], {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30000),
        headers: { ...who.headers, origin: base, 'content-type': 'application/json', 'idempotency-key': key },
        body: JSON.stringify(body),
      })
      const value = await response.json()
      if (response.status !== 200 || value.ok !== true)
        throw Error(name + ' HTTPS ' + response.status + ' ' + String(value.error?.code ?? 'BAD_RESPONSE').replace(/[^\w]/g, '').slice(0, 48))
      count.ok++
      return value.data
    }
    const sql = db.admin
    const [tenant] = await sql`INSERT INTO feishu_admin.tenant(code,name) VALUES(${randomUUID()},'Messenger synthetic load') RETURNING id,public_id`
    const t = String(tenant.id)
    async function actor(index: number): Promise<Actor> {
      const publicId = randomUUID(), context = randomUUID(), browser = randomUUID()
      const [member] = await sql`INSERT INTO feishu_admin.member(tenant_id,public_id,display_name,account_status)
        VALUES(${t},${publicId},${'test-' + index},'active') RETURNING id`
      const id = String(member.id)
      const [account] = await sql`INSERT INTO feishu_admin.tenant_account(tenant_id,member_id,status) VALUES(${t},${id},'active') RETURNING id`
      const a = String(account.id)
      await sql`INSERT INTO feishu_admin.tenant_account_credential(tenant_id,tenant_account_id,kind,credential_key,status,verifier,enabled_at)
        VALUES(${t},${a},'password',${randomUUID()},'enabled','fixture',now())`
      const binding = randomBytes(32).toString('base64url'), secret = randomBytes(32).toString('base64url')
      const [b] = await sql`INSERT INTO feishu_admin.browser_session(public_id,binding_hash,display_name,expires_at)
        VALUES(${browser},${sha(binding)},'fixture',now()+interval '1 day') RETURNING id`
      await sql`INSERT INTO feishu_admin.login_session(public_id,tenant_id,member_id,tenant_account_id,browser_session_id,
        token_hash,auth_method,expires_at,token_family_id,auth_version,auth_level,auth_time,absolute_expires_at,idle_expires_at,remember_me)
        VALUES(${context},${t},${id},${a},${b.id},${sha(secret)},'password',now()+interval '1 hour',${randomUUID()},1,'single',now(),
        now()+interval '1 day',now()+interval '1 hour',true)`
      return { index, id, browser, identity: { tenant_id: String(tenant.public_id), member_id: publicId },
        headers: { cookie: '__Host-auth_browser=' + binding + '; __Host-auth_' + context + '=' + secret,
          'x-account-context': context,
          'x-csrf-token': createHmac('sha256', csrf).update('lark.auth.csrf.v1:' + binding).digest('base64url') } }
    }
    async function group(users: Actor[], index: number): Promise<Group> {
      const {id} = await post(users[0], 'groupCreate', { name:'Load ' + index, member_ids: users.slice(1).map(who => who.identity) })
      const rows = await sql`SELECT c.id, c.member_set_version, c.next_seq, c.next_event_seq, p.member_id, p.membership_version
        FROM feishu_admin.msg_conversation c JOIN feishu_admin.msg_participant p ON p.conversation_id=c.id
        WHERE c.public_id=${id} AND p.state='joined' AND p.identity_tenant_id=${t}`
      const epoch = new Map<number,string>()
      for (const row of rows) {
        const member = users.find(u => u.id === String(row.member_id))
        if (!member) throw Error('Unexpected group member')
        epoch.set(member.index, String(row.membership_version))
      }
      if (epoch.size !== users.length || rows.length !== users.length) throw Error('Incomplete group membership')
      return {id, cid: String(rows[0].id), users, epoch, memberVersion: String(rows[0].member_set_version),
        startSeq: String(rows[0].next_seq), startEvent: (BigInt(rows[0].next_event_seq) - 1n).toString()}
    }
    return {db, web, worker, cleanup, http, post, actor, group, tenantId: t, release}
  } catch (e) { await cleanup(); throw e }
}
export type Fixture = Awaited<ReturnType<typeof startFixture>>


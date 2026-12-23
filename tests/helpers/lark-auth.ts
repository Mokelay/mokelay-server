import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { createApp, createRouter, toNodeListener } from 'h3'
import { createLarkApplication } from '../../server/utils/lark/application'
import { createLarkTestDatabase } from './lark-postgres'
import { startServiceListener, closeServiceListener } from '../../server/utils/service-listener'
import { auditedFetch as fetch } from './lark-evidence'
import { executeDatasourceTransaction } from 'mokelay-server-core/utils/db'
import { MySqlDialect } from 'drizzle-orm/mysql-core'

export async function authService(runtime?: NonNullable<Parameters<typeof createLarkApplication>[0]>['runtime'], assetDirectory = resolve('server/assets/lark')) {
  const db = await createLarkTestDatabase()
  const saved = { LARK_AUTH_CSRF_KEY_B64: process.env.LARK_AUTH_CSRF_KEY_B64, LARK_PUBLIC_ORIGINS: process.env.LARK_PUBLIC_ORIGINS }
  process.env.LARK_AUTH_CSRF_KEY_B64 = randomBytes(32).toString('base64')
  const diagnostics: NonNullable<Parameters<typeof createLarkApplication>[0]>['runtime'] = process.env.LARK_TEST_SQL_DIAGNOSTICS === '1' && db.dialect === 'mysql' ? {
    executeTransaction: async (datasource, run, options) =>
      await executeDatasourceTransaction(datasource, execute => run(async query => {
        try { return await execute(query) }
        catch (error) {
          // Bound values, driver messages and connection strings may contain
          // credentials. Only the parameterized SQL and stable code are logged.
          console.error('MYSQL_TEST_SQL', JSON.stringify({ code: (error as { code?: string }).code, sql: new MySqlDialect().sqlToQuery(query).sql }))
          throw error
        }
      }), options).catch(error => {
        // Keep transaction-level contract failures diagnosable without logging
        // error messages, bound values, credentials or private request data.
        console.error('MYSQL_TEST_TRANSACTION', JSON.stringify({
          code: (error as { data?: { code?: string }; code?: string }).data?.code ?? (error as { code?: string }).code,
          frames: error instanceof Error ? error.stack?.split('\n').slice(1, 5) : [],
        }))
        throw error
      }),
  } : {}
  const application = createLarkApplication({ readAsset: path => readFile(resolve(assetDirectory, path)), runtime: { ...diagnostics, ...runtime } })
  // Match the packaged service's startup preflight. Compilation of the complete
  // release belongs to beforeAll, not to the first request's five-second budget.
  try { await application.snapshot() }
  catch (error) {
    await db.close()
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value }
    throw error
  }
  const h3 = createApp(), router = createRouter(); router.use('/api/lark/:apiJsonUuid', application.handler); h3.use(router)
  const server = createServer(toNodeListener(h3)); await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  const serviceServer = await startServiceListener({ ...db.service.certs.server, ca: db.service.certs.ca, host: '127.0.0.1', port: 0 },
    (await application.snapshot()).manifest.http.filter(entry => entry.auth === 'service').map(entry => entry.path), application.handler)
  const serviceBase = `https://127.0.0.1:${(serviceServer.address() as { port: number }).port}`
  process.env.LARK_PUBLIC_ORIGINS = base
  async function browser() {
    const r = await fetch(base + '/api/lark/5fb67883-9e52-5682-8e2f-3aa275ec8cb1'), body = await r.json()
    if (!body.ok) throw new Error(JSON.stringify(body))
    const cookie = r.headers.get('set-cookie')!.split(';')[0]!
    const [row] = await db.admin`SELECT id,public_id FROM feishu_admin.browser_session WHERE binding_hash=${createHash('sha256').update(cookie.split('=')[1]!).digest('hex')}`
    return { cookie, csrf: body.data.csrf_token as string, id: row!.id as string, publicId: row!.public_id as string }
  }
  async function account(b: Awaited<ReturnType<typeof browser>>, options: { provenPassword?: boolean } = {}) {
    const [tenant] = await db.admin`INSERT INTO feishu_admin.tenant(code,name) VALUES (${randomUUID()},'Auth test tenant') RETURNING id,public_id`
    const [member] = await db.admin`INSERT INTO feishu_admin.member(tenant_id,public_id,display_name,account_status) VALUES (${tenant!.id},${randomUUID()},'Auth test member','active') RETURNING id,public_id`
    const [account] = await db.admin`INSERT INTO feishu_admin.tenant_account(tenant_id,member_id,status) VALUES (${tenant!.id},${member!.id},'active') RETURNING id,public_id`
    if (options.provenPassword) await db.admin`INSERT INTO feishu_admin.tenant_account_credential(tenant_id,tenant_account_id,kind,credential_key,status,verifier,enabled_at) VALUES (${tenant!.id},${account!.id},'password',${randomUUID()},'enabled','fixture-existing-proven-password',now())`
    const secret = randomBytes(32).toString('base64url')
    const [session] = await db.admin`INSERT INTO feishu_admin.login_session(tenant_id,member_id,tenant_account_id,browser_session_id,token_hash,auth_method,expires_at,token_family_id,auth_version,auth_level,auth_time,absolute_expires_at,idle_expires_at)
      VALUES (${tenant!.id},${member!.id},${account!.id},${b.id},${createHash('sha256').update(secret).digest('hex')},'password',now()+interval '1 hour',${randomUUID()},1,'single',now(),now()+interval '1 day',now()+interval '1 hour') RETURNING id,public_id`
    return { tenant: tenant!, member: member!, account: account!, session: session!, secret, cookie: `${b.cookie}; __Host-auth_${session!.public_id}=${secret}` }
  }
  async function close() {
    await closeServiceListener(serviceServer)
    await new Promise<void>(done => server.close(() => done())); await db.close()
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value }
  }
  return { db, base, serviceBase, browser, account, close, application }
}

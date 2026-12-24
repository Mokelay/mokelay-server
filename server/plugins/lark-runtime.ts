import { executeOperatorCommand, openOperatorDatabase, readOperatorInput } from '../utils/lark/operator'
import { ensureLarkMysqlRuntime } from '../utils/lark/mysql-runtime'
import { toMokelayErrorResponse } from 'mokelay-server-core/utils/mokelay-error'
import { hostname } from 'node:os'
import { randomUUID } from 'node:crypto'
import postgres from 'postgres'
import { defineNitroPlugin } from 'nitropack/runtime'
import { createExecutionContext } from 'mokelay-server-core/utils/execution-context'
import { larkApplication, resolveLarkCredential } from '../utils/lark/application'
import { DslWorker, openWorkerDatabase, type WorkerDatabase } from '../utils/lark/worker'
import { MysqlWorkerDatabase } from '../utils/lark/mysql-worker-database'
import { larkApiOrigin, larkPublicOrigins } from '../utils/lark/origins'
import { larkReadiness } from '../utils/lark/readiness'
import { larkServiceConfiguration } from '../utils/lark/service-config'
import { larkStaffConfiguration } from '../utils/lark/staff-config'
import { startServiceListener, closeServiceListener } from '../utils/service-listener'

// Nitro invokes plugins without awaiting returned promises. Keep initialization
// explicit, catch failure, and gate both readiness and requests until it finishes.
export default defineNitroPlugin(nitro => {
  const role = process.env.LARK_RUN_ROLE
  if (!role) return
  let sql: WorkerDatabase | undefined, worker: DslWorker | undefined, closing = false
  let serviceListener: Awaited<ReturnType<typeof startServiceListener>> | undefined
  const initialization = (async () => {
    if (!['web', 'worker', 'operator'].includes(role)) throw new Error('Invalid Lark role')
    if (role === 'worker') {
      if (!process.env.LARK_WORKER_DATABASE_URL) throw new Error('Worker database is required')
      process.env.Lark_DATABASE_URL = process.env.LARK_WORKER_DATABASE_URL
    }
    const release = await larkApplication.snapshot()
    if (role === 'operator') {
      if (!process.env.LARK_OPERATOR_DATABASE_URL) throw new Error('Operator database is required')
      const input = await readOperatorInput()
      sql = await openOperatorDatabase(process.env.LARK_OPERATOR_DATABASE_URL)
      const result = await executeOperatorCommand(sql, input, release, larkApplication.runtime)
      await sql.end({ timeout: 5 }); sql = undefined
      process.stdout.write(JSON.stringify(result) + '\n', () => process.exit(0))
      return
    }
    if (role === 'web') {
      larkApiOrigin()
      await ensureLarkMysqlRuntime()
      if (release.manifest.http.some(entry => entry.auth === 'staff')) larkStaffConfiguration()
      if (release.manifest.http.some(entry => entry.auth === 'browser')) larkPublicOrigins()
      await resolveLarkCredential('lark.auth.csrf', 'hmac', 'auth', createExecutionContext())
      const service = larkServiceConfiguration(release.manifest)
      if (service && !closing) {
        serviceListener = await startServiceListener(service.listener,
          release.manifest.http.filter(entry => entry.auth === 'service').map(entry => entry.path), larkApplication.handler)
        const address = serviceListener.address()
        console.info(JSON.stringify({ component: 'lark-runtime', event: 'service_listening',
          port: address && typeof address !== 'string' ? address.port : undefined }))
      }
    } else {
      const profile = process.env.LARK_WORKER_PROFILE ?? 'default'
      if (profile !== 'default' && profile !== 'auth_retention') throw new Error('Unknown Worker profile')
      sql = await openWorkerDatabase(process.env.LARK_WORKER_DATABASE_URL!, 4, profile)
      if (sql instanceof MysqlWorkerDatabase) {
        if (sql.role !== (profile === 'auth_retention' ? 'retention' : 'worker')) throw new Error('Worker profile does not match its database identity')
      } else {
      const [identity] = await sql`SELECT current_user AS name,rolsuper,rolbypassrls,rolcreaterole,rolcreatedb,pg_has_role(current_user,'mokelay_worker','MEMBER') AS worker,
        pg_has_role(current_user,'mokelay_app','MEMBER') AS app FROM pg_roles WHERE rolname=current_user`
      if (!identity || identity.rolsuper || identity.rolbypassrls || identity.rolcreaterole || identity.rolcreatedb
        || (profile === 'default' ? !identity.worker : identity.name !== 'auth_retention' || identity.worker || identity.app)) throw new Error('Worker must use a restricted role')
      }
      if (!closing) {
        const owner = process.env.LARK_WORKER_ID ?? `${hostname().slice(0,40)}:${randomUUID()}`
        worker = new DslWorker(sql, owner, larkApplication.snapshot, larkApplication.runtime,
          event => console.info(JSON.stringify({ component: 'lark-worker', ...event })), profile).start()
      }
    }
    if (!closing) larkReadiness.complete()
  })().catch(async error => {
    if (role === 'operator') {
      if (sql) { await sql.end({ timeout: 5 }); sql = undefined }
      process.stdout.write(JSON.stringify(toMokelayErrorResponse(error)) + '\n', () => process.exit(1))
      return
    }
    larkReadiness.fail()
    // Do not publish configuration paths, connection strings or credentials.
    console.error(JSON.stringify({ component: 'lark-runtime', event: 'startup_failed' }))
    if (sql) { await sql.end({ timeout: 5 }); sql = undefined }
  })
  nitro.hooks.hook('close', async () => {
    closing = true; larkReadiness.stop()
    await initialization
    if (serviceListener) await closeServiceListener(serviceListener)
    if (worker) await worker.stop()
    if (sql) await sql.end({ timeout: 5 })
  })
})

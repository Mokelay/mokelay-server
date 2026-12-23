import { resolveJobReceipt } from 'mokelay-server-core/utils/job-receipt'
import { createHash } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import postgres from 'postgres'
import { PgDialect } from 'drizzle-orm/pg-core'
import type { ApplicationSnapshot } from 'mokelay-server-core/utils/application-release'
import { blockDefinitions } from 'mokelay-server-core/utils/blocks'
import { initializeTransactionContext } from 'mokelay-server-core/utils/db'
import { createExecutionContext, type ExecutionContext } from 'mokelay-server-core/utils/execution-context'
import { checkJsonContract } from 'mokelay-server-core/utils/json-contract'
import { blockEffect } from 'mokelay-server-core/utils/orchestration-compiler'
import { executeFragmentCommand } from 'mokelay-server-core/utils/orchestration'
import type { OrchestrationHandlerOptions, SqlExecutor } from 'mokelay-server-core/utils/orchestration-schema'
import { PersistentJobStore } from './job-store'
import { MysqlWorkerDatabase, MysqlWorkerTransaction } from './mysql-worker-database'
import { MysqlPersistentJobStore } from './mysql-job-store'
import { resolveWorkerIdentity } from './worker-identity'
import { resolveWorkerTenant } from './worker-tenant'

export type WorkerDatabase = postgres.Sql | MysqlWorkerDatabase
type WorkerTransaction = postgres.TransactionSql | MysqlWorkerTransaction
export async function openWorkerDatabase(url: string, max = 4, profile: 'default' | 'auth_retention' = 'default'): Promise<WorkerDatabase> {
  return new URL(url).protocol === 'mysql:' ? await MysqlWorkerDatabase.open(url, max, profile === 'auth_retention' ? 'retention' : 'worker') : postgres(url, { max, prepare: false })
}
export function workerJobStore(database: WorkerDatabase, owner: string) {
  return database instanceof MysqlWorkerDatabase ? new MysqlPersistentJobStore(database, owner) : new PersistentJobStore(database, owner)
}

async function beginWorkerTransaction<T>(database: WorkerDatabase, isolation: string, run: (tx: WorkerTransaction) => Promise<T>): Promise<T> {
  if (database instanceof MysqlWorkerDatabase) return await database.transaction(run, isolation)
  return await database.begin(`isolation level ${isolation}`, run) as T
}

type WorkerEvent = { event: 'completed' | 'retry_scheduled' | 'dead' | 'failed' | 'lease_lost' | 'runtime_error', jobId?: string, kind?: string, releaseId?: string, code?: string }
const dialect = new PgDialect()
function queryExecutor(tx: WorkerTransaction, context?: ExecutionContext): SqlExecutor {
  if (tx instanceof MysqlWorkerTransaction) { tx.context = context; return tx.execute }
  return async query => {
    const compiled = dialect.sqlToQuery(query)
    const rows = await tx.unsafe(compiled.sql, compiled.params as postgres.ParameterOrJSON<never>[])
    return { databaseType: 'postgres', rows: rows as never, affectedRows: rows.count }
  }
}

/** Candidate digest is independent of JSON object key order. */
function candidateDigest(value: unknown): string {
  const canonical = (item: unknown): unknown => Array.isArray(item) ? item.map(canonical)
    : item && typeof item === 'object' ? Object.fromEntries(Object.keys(item).sort().map(key => [key, canonical((item as Record<string, unknown>)[key])])) : item
  return createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex')
}

/** Protocol/infrastructure adapter. All domain decisions remain in registered Fragments. */
export class DslWorker {
  private readonly store: PersistentJobStore | MysqlPersistentJobStore
  private readonly stopping = new AbortController()
  private running?: Promise<void>
  private cursor = 0
  constructor(private readonly sql: WorkerDatabase, private readonly owner: string,
    private readonly snapshot: () => Promise<ApplicationSnapshot>,
    private readonly runtime: OrchestrationHandlerOptions,
    private readonly emit: (event: WorkerEvent) => void = () => {},
    private readonly workerRole = 'default') {
    if (!/^[a-z][a-z0-9_-]{0,63}$/.test(workerRole)) throw new Error('Invalid Worker role')
    this.store = workerJobStore(sql, owner)
  }

  start(pollMs = 1000) {
    if (!Number.isInteger(pollMs) || pollMs < 10 || pollMs > 60000) throw new Error('Invalid worker polling interval')
    this.running ??= this.loop(pollMs)
    return this
  }
  async stop() { this.stopping.abort(); await this.running }

  private async loop(pollMs: number) {
    while (!this.stopping.signal.aborted) {
      try { if (await this.runOnce()) continue }
      catch { this.emit({ event: 'runtime_error' }) }
      try { await delay(pollMs, undefined, { signal: this.stopping.signal }) } catch { /* Shutdown. */ }
    }
  }

  async runOnce(): Promise<boolean> {
    if (this.stopping.signal.aborted) return false
    const release = await this.snapshot() // Status is rechecked before every claim.
    const definitions = release.jobDefinitions().filter(job => (job.workerRole ?? 'default') === this.workerRole)
    for (const definition of definitions) if (definition.schedule) {
      await this.store.enqueueScheduled(definition.kind, definition.schedule.intervalSeconds, definition.retry.maxAttempts)
    }
    for (let offset = 0; offset < definitions.length; offset++) {
      const index = (this.cursor + offset) % definitions.length
      const definition = definitions[index]!
      await this.store.expireExhausted(definition.kind, definition.retry.maxAgeSeconds, definition.retry.maxAttempts)
      const lease = await this.store.claim(definition.kind, definition.lease.seconds, definition.retry.maxAttempts)
      if (!lease) continue
      this.cursor = (index + 1) % definitions.length
      const abort = new AbortController()
      const cancel = () => abort.abort()
      this.stopping.signal.addEventListener('abort', cancel, { once: true })
      const timeout = setTimeout(cancel, definition.budget.timeoutMs)
      const heartbeatStop = new AbortController()
      const heartbeat = (async () => {
        while (!heartbeatStop.signal.aborted) {
          try { await delay(definition.lease.renewSeconds * 1000, undefined, { signal: heartbeatStop.signal }) } catch { break }
          try { if (!await this.store.renew(lease, definition.lease.seconds)) { abort.abort(); break } }
          catch { abort.abort(); break }
        }
      })()
      let context = createExecutionContext({ entrypoint: 'worker', releaseId: release.releaseId,
        principal: lease.tenant_id ? { tenantId: String(lease.tenant_id) } : undefined,
        databaseScope: { worker: true }, signal: abort.signal, deadline: Date.now() + definition.budget.timeoutMs,
        job: { publicId: lease.public_id, kind: lease.kind, owner: this.owner, token: lease.lease_token, attempt: lease.attempts - lease.retry_base_attempts, workerRole: this.workerRole, phase: 'commit' } })
      const limits = { ...this.runtime.limits, maxSteps: definition.budget.maxSteps, maxItems: definition.budget.maxItems }
      const leaseContext = context
      const resolveActor = async (transaction?: WorkerTransaction) => {
        if (!definition.identityFragmentUuid) return context
        let entered = false
        return await resolveWorkerIdentity(definition.identityFragmentUuid, lease.payload, leaseContext, {
          ...this.runtime, limits, loadApiJson: release.loadApiJson,
          executeSql: async () => { throw new Error('Worker identity requires an RLS transaction') },
          executeTransaction: async (datasource, run, options) => {
            if (entered || datasource !== 'Lark' || options?.rls === false || (options?.retries ?? 0) !== 0
              || (options?.isolationLevel ?? 'read committed') !== 'read committed') throw new Error('Unsupported Worker identity transaction')
            entered = true
            const identityContext = createExecutionContext({ ...leaseContext, job: { ...leaseContext.job!, phase: 'identity' } })
            const execute = async (tx: WorkerTransaction) => {
              const query = queryExecutor(tx, identityContext)
              await initializeTransactionContext(query, { ...options, rls: true, context: identityContext }, 'Lark')
              return await run(query)
            }
            return transaction ? await execute(transaction) : await beginWorkerTransaction(this.sql, 'read committed', execute)
          },
        }).then(resolved => {
          if (!entered || abort.signal.aborted) throw new Error('Worker identity cancelled or lacks transaction')
          return resolved
        })
      }
      try {
        if (lease.attempts - lease.retry_base_attempts > definition.retry.maxAttempts) throw new Error('Job exceeds release retry policy')
        checkJsonContract(lease.payload, release.readContract(definition.inputContract), 'job.payload')
        context = await resolveActor()
        const common = { ...this.runtime, context, limits, loadApiJson: release.loadApiJson }
        if (definition.reserveFragmentUuid) {
          const blocks = { ...blockDefinitions, ...this.runtime.blockDefinitions }
          await this.store.reserve(lease, async tx => {
            context = await resolveActor(tx)
            const reservationContext = createExecutionContext({ ...context, job: { ...context.job!, phase: 'reserve' } })
            const query = queryExecutor(tx, reservationContext)
            let entered = false
            const result = await executeFragmentCommand({ fragmentUuid: definition.reserveFragmentUuid!, params: { payload: lease.payload } }, {
              ...common, context: reservationContext,
              resolveCapabilities: (module, execution) => {
                const policy = this.runtime.resolveCapabilities!(module, execution)
                return { ...policy, blocks: policy.blocks.filter(name => blocks[name] && !['external', 'http'].includes(blockEffect(name, blocks[name]!))) }
              },
              executeSql: async () => { throw new Error('Worker reservation requires its fenced transaction') },
              executeTransaction: async (datasource, run, options) => {
                if (entered || datasource !== 'Lark' || options?.rls === false || (options?.retries ?? 0) !== 0
                  || (options?.isolationLevel ?? 'read committed') !== 'read committed') throw new Error('Unsupported Worker reservation transaction')
                entered = true
                await initializeTransactionContext(query, { ...options, rls: true, context: reservationContext }, 'Lark')
                return await run(query)
              },
            })
            if (!entered || abort.signal.aborted) throw new Error('Worker reservation cancelled or lacks transaction')
            return result.data
          })
        }
        let prepared: Record<string, unknown> | undefined
        if (definition.prepareFragmentUuid) {
          // Preparation may read via short transactions and call providers, but
          // must not persist domain writes before the final lease fence.
          const definitions = { ...blockDefinitions, ...this.runtime.blockDefinitions }
          const preparationContext = createExecutionContext({ ...context, job: { ...context.job!, phase: 'prepare' } })
          const prepareRuntime: OrchestrationHandlerOptions = { ...common, context: preparationContext,
            resolveCapabilities: (module, execution) => {
              const policy = this.runtime.resolveCapabilities!(module, execution)
              return { ...policy,
                datasources: Object.fromEntries(Object.entries(policy.datasources).map(([name, grant]) => [name, { ...grant, write: [], writeFunctions: [] }])),
                blocks: policy.blocks.filter(name => definitions[name] && !['write', 'http'].includes(blockEffect(name, definitions[name]!))) }
            },
            executeSql: async () => { throw new Error('Worker reads require an RLS transaction') },
            executeTransaction: async (datasource, run, options) => {
              if (datasource !== 'Lark' || (options?.retries ?? 0) !== 0) throw new Error('Unsupported Worker transaction')
              const isolation = options?.isolationLevel ?? 'read committed'
              if (!['read committed', 'repeatable read', 'serializable'].includes(isolation)) throw new Error('Unsupported Worker isolation level')
              return await beginWorkerTransaction(this.sql, isolation, async tx => { const query = queryExecutor(tx, preparationContext); await initializeTransactionContext(query, { ...options, rls: true, context: preparationContext }, 'Lark'); return await run(query) })
            },
          }
          prepared = (await executeFragmentCommand({ fragmentUuid: definition.prepareFragmentUuid, params: { payload: lease.payload } }, { ...prepareRuntime, context: preparationContext })).data
        }
        if (abort.signal.aborted) throw new Error('Worker cancelled')
        const params = { payload: lease.payload, ...(definition.prepareFragmentUuid ? { prepared } : {}) }
        const receipt = definition.receipt ? resolveJobReceipt(params, definition.receipt, release.readContract) : { resultHash: candidateDigest(params), resourceVersion: undefined }
        const result = await this.store.complete(lease, receipt.resultHash, async tx => {
          let scope: Record<string, unknown> | undefined
          let resolved: ExecutionContext
          if (definition.tenantRouting) {
            let routedTransaction = false
            const identityContext = createExecutionContext({ ...leaseContext, job: { ...leaseContext.job!, phase: 'identity' } })
            const routed = await resolveWorkerTenant(definition.tenantRouting, definition.fragmentUuid, definition.module,
              lease.payload, leaseContext, { ...common,
                executeSql: async () => { throw new Error('Worker routing requires its fenced transaction') },
                executeTransaction: async (datasource, run, options) => {
                  if (routedTransaction || datasource !== 'Lark' || options?.rls === false || (options?.retries ?? 0) !== 0
                    || (options?.isolationLevel ?? 'read committed') !== 'read committed') throw new Error('Unsupported Worker routing transaction')
                  routedTransaction = true
                  const query = queryExecutor(tx, identityContext)
                  await initializeTransactionContext(query, { ...options, rls: true, context: identityContext }, 'Lark')
                  return await run(query)
                },
              })
            if (!routedTransaction || abort.signal.aborted) throw new Error('Worker routing cancelled or lacks transaction')
            if (!routed.active) return definition.outcomeField ? { [definition.outcomeField]: { state: 'success' } } : {}
            resolved = routed.context
            scope = routed.scope
          } else resolved = await resolveActor(tx)
          // A changed valid actor cannot commit a candidate prepared under another identity.
          // Revocation returns tenant-only identity so the DSL can close its durable task.
          if (resolved.principal?.accountId && candidateDigest(resolved.principal) !== candidateDigest(context.principal)) {
            throw Object.assign(new Error('Worker actor changed during preparation'), { code: 'JOB_ACTOR_CHANGED' })
          }
          context = resolved
          const query = queryExecutor(tx, context)
          let entered = false
          const result = await executeFragmentCommand({ fragmentUuid: definition.fragmentUuid, params: { ...params, ...(scope ? { scope } : {}) } }, { ...common, context,
            ...(definition.tenantRouting ? { resolveCapabilities: (module: string, execution: ExecutionContext) => {
              const policy = this.runtime.resolveCapabilities!(module, execution)
              const definitions = { ...blockDefinitions, ...this.runtime.blockDefinitions }
              return { ...policy, blocks: policy.blocks.filter(name => definitions[name] && !['external', 'http'].includes(blockEffect(name, definitions[name]!))) }
            } } : {}),
            executeSql: async () => { throw new Error('Worker writes require the committing transaction') },
            executeTransaction: async (datasource, run, options) => {
              if (entered || datasource !== 'Lark' || options?.rls === false || (options?.retries ?? 0) !== 0
                || (options?.isolationLevel ?? 'read committed') !== 'read committed') throw new Error('Unsupported Worker commit transaction')
              entered = true
              await initializeTransactionContext(query, { ...options, rls: true, context }, 'Lark')
              return await run(query)
            },
          })
          if (!entered || abort.signal.aborted) throw new Error('Worker commit cancelled or lacks transaction')
          return result.data
        }, receipt.resourceVersion, definition.outcomeField ? {
          maxAttempts: definition.retry.maxAttempts, maxAgeSeconds: definition.retry.maxAgeSeconds,
          disposition: result => {
            const value = result?.[definition.outcomeField!]
            checkJsonContract(value, { oneOf: [
              { type: 'object', properties: { state: { const: 'success' } }, required: ['state'], additionalProperties: false },
              { type: 'object', properties: { state: { const: 'retry' }, code: { type: 'string', pattern: '^[A-Z][A-Z0-9_]{0,99}$' }, delaySeconds: { type: 'integer', minimum: 0, maximum: 3600 } }, required: ['state','code','delaySeconds'], additionalProperties: false },
            ] }, 'job.outcome')
            return value as import('./job-store').JobDisposition
          },
        } : undefined)
        this.emit({ event: 'state' in result && result.state === 'pending' ? 'retry_scheduled' : 'state' in result && result.state === 'dead' ? 'dead' : 'completed', jobId: lease.public_id, kind: lease.kind, releaseId: release.releaseId })
      } catch (error) {
        const rawCode = (error as { data?: { code?: unknown }, code?: unknown })?.data?.code ?? (error as { code?: unknown })?.code
        const code = typeof rawCode === 'string' && /^[A-Z][A-Z0-9_]{0,99}$/.test(rawCode) ? rawCode : 'JOB_EXECUTION_FAILED'
        const failed = !this.stopping.signal.aborted && await this.store.fail(lease, code,
          Math.min(300, 2 ** Math.min(lease.attempts - lease.retry_base_attempts, 8)), definition.retry.maxAgeSeconds, definition.retry.maxAttempts)
        this.emit({ event: failed ? 'failed' : 'lease_lost', jobId: lease.public_id, kind: lease.kind, releaseId: release.releaseId, code })
      } finally {
        clearTimeout(timeout); heartbeatStop.abort(); await heartbeat
        this.stopping.signal.removeEventListener('abort', cancel)
      }
      return true
    }
    return false
  }
}

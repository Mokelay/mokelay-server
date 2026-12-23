import type { CapabilityPolicy, ExecutionContext } from 'mokelay-server-core/utils/execution-context'

const denied: CapabilityPolicy = Object.freeze({ blocks: [], modules: [], datasources: {} })
const errors = { FILE_GC_OBSOLETE: { statusCode: 409, message: '文件清理任务已失效。' } }
const filesRead = ['feishu_admin.managed_resource', 'feishu_admin.stored_object']
const blocks = ['read', 'list', 'assert', 'executeFragment', 'randomId', 'upsert', 'callDbFunction']
const tables = ['feishu_admin.platform_job']

/** Dedicated tenant-bound recheck work only. Release compilation supplies the
 * core's structural worker context without a principal; actual execution still
 * proves tenant, kind, exact payload and current lease against the locked row. */
export function resolveFileRetentionRecheckCapabilities(module: string, context?: ExecutionContext): CapabilityPolicy | undefined {
  if (context?.job?.kind !== 'files.retention_recheck') return undefined
  const scope = context.databaseScope
  if (context.entrypoint !== 'worker' || context.job.phase !== 'commit' || (context.job.workerRole ?? 'default') !== 'default'
    || scope?.worker !== true || scope.authFlow || scope.routingTenantId || scope.subject || scope.service || scope.staff || scope.operator
    || context.service || context.staff || context.operator || context.protocol || context.browser
    || context.principal?.accountId || context.principal?.memberId
    || (!context.principal?.tenantId && context.job.owner !== 'preflight')) return denied
  if (module === 'files') return { errors, blocks, modules: ['files', 'platformjobs'], datasources: { Lark: { read: filesRead, write: [] } } }
  if (module === 'platformjobs') return { errors, blocks, modules: ['platformjobs', 'files'], datasources: { Lark: { read: tables, write: tables, functions: ['feishu_admin.current_database_time'] } } }
  return denied
}

const union = (a: readonly string[] = [], b: readonly string[] = []) => [...new Set([...a, ...b])]
/** Host composition for already-authorized ordinary retention release, or the
 * dedicated GC reserve policy. This adds only the enqueue closure: no Files
 * write, other module tables, provider calls, or Worker identity permissions.
 * The host must not apply it to unrelated special roles or protocol contexts. */
export function augmentFileRetentionRecheckEnqueueCapabilities(module: string, base: CapabilityPolicy): CapabilityPolicy {
  if (!['files', 'platformjobs'].includes(module)) return base
  const old = base.datasources.Lark
  return { ...base, errors: { ...base.errors, ...errors },
    blocks: union(base.blocks, module === 'files' ? ['read', 'assert', 'executeFragment'] : ['read', 'assert', 'executeFragment', 'randomId', 'upsert']),
    modules: union(base.modules, ['files', 'platformjobs']),
    datasources: { ...base.datasources, Lark: { ...old,
      read: union(old?.read, module === 'files' ? ['feishu_admin.managed_resource'] : tables),
      write: union(old?.write, module === 'files' ? [] : tables),
    } },
  }
}

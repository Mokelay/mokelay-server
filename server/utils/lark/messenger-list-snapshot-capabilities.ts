import type { CapabilityPolicy, ExecutionContext } from 'mokelay-server-core/utils/execution-context'
const kind = 'messenger.list_snapshot_gc'
const denied: CapabilityPolicy = Object.freeze({ blocks: [], modules: [], datasources: {} })
const errors = { LIST_SNAPSHOT_GC_INVALID: { statusCode: 409, message: '列表快照清理任务或领取凭证已失效。' } }
/** Global expired-reference cleanup only. The original principal is absent;
 * database policies expose only expired technical rows, never chat content. */
export function resolveMessengerListSnapshotCapabilities(module: string, context?: ExecutionContext): CapabilityPolicy | undefined {
  if (context?.job?.kind !== kind) return undefined
  if (context.entrypoint !== 'worker' || context.databaseScope?.worker !== true
    || Object.keys(context.databaseScope).some(key => key !== 'worker')
    || context.job.phase !== 'commit' || (context.job.workerRole ?? 'default') !== 'default'
    || context.principal || context.browser || context.service || context.staff || context.operator || context.protocol) return denied
  if (module === 'messenger') return { errors, blocks: ['read', 'list', 'count', 'delete', 'assert', 'executeFragment'],
    modules: ['messenger', 'platformjobs'], datasources: { Lark: {
      read: ['feishu_admin.msg_list_snapshot', 'feishu_admin.msg_list_snapshot_item'],
      write: ['feishu_admin.msg_list_snapshot', 'feishu_admin.msg_list_snapshot_item'],
    } } }
  if (module === 'platformjobs') return { errors, blocks: ['read', 'upsert', 'assert', 'executeFragment', 'randomId', 'callDbFunction'],
    modules: ['platformjobs'], datasources: { Lark: { read: ['feishu_admin.platform_job'], write: ['feishu_admin.platform_job'],
      functions: ['feishu_admin.current_database_time'] } } }
  return denied
}

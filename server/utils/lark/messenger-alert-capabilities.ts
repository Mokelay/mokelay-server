import { augmentMessengerPushEnqueueCapabilities } from './messenger-push-runtime'
import type { CapabilityPolicy, ExecutionContext } from 'mokelay-server-core/utils/execution-context'

const tables = ['feishu_admin.msg_notification', 'feishu_admin.msg_urgent']
const union = (a: readonly string[] = [], b: readonly string[]) => [...new Set([...a, ...b])]

export function augmentMessengerAlertCapabilities(module: string, base: CapabilityPolicy, context?: ExecutionContext): CapabilityPolicy {
  base = augmentMessengerPushEnqueueCapabilities(module, base, context)
  if (module === 'messenger' && context?.entrypoint === 'websocket' && context.principal?.credentialKind === 'realtime'
      && context.principal.memberId && !context.service && !context.staff && !context.operator && !context.job && !context.protocol
      && !context.databaseScope?.worker && !context.databaseScope?.service && !context.databaseScope?.operator && !context.databaseScope?.authFlow) {
    return { ...base, modules: union(base.modules, ['platformjobs']) }
  }
  if (module !== 'messenger' || !context || !['http', 'internal'].includes(context.entrypoint)
      || context.databaseScope?.worker || context.databaseScope?.service || context.databaseScope?.staff
      || context.databaseScope?.operator || context.databaseScope?.authFlow || context.service || context.job
      || context.operator || context.staff || context.protocol
      || (!context.principal?.memberId && context.entrypoint !== 'internal')) return base
  const source = base.datasources.Lark
  const subject = base.readScopes?.messenger__conversation_subject
  if (!source || !subject) return base
  return {
    ...base,
    readScopes: { ...base.readScopes, messenger__conversation_subject: {
      ...subject,
      fragments: union(subject.fragments, ['organization__messenger_subject_facts']),
      blocks: union(subject.blocks, ['executeFragment']),
      datasources: { Lark: { ...subject.datasources.Lark, read: union(subject.datasources.Lark?.read, ['feishu_admin.tenant_account']) } },
    } },
    errors: {
      ...base.errors,
      URGENT_COOLDOWN: { statusCode: 429, message: '同一消息向同一接收人再次加急需间隔 60 秒。' },
    },
    datasources: { ...base.datasources, Lark: { ...source, read: union(source.read, tables), write: union(source.write, tables) } },
  }
}

const denied: CapabilityPolicy = Object.freeze({ blocks: [], modules: [], datasources: {} })
const projections = ['msg_notification', 'msg_consumer_checkpoint']
const sources = ['msg_event', 'msg_message', 'msg_conversation', 'msg_participant', 'msg_membership_epoch',
  'msg_mention', 'msg_thread_follow', 'msg_hidden', 'msg_personal_state', 'msg_policy']
const qualified = (names: string[]) => names.map(name => 'feishu_admin.' + name)

/** The projection Worker executes only from a leased tenant job. Authentication,
 * account reads, delivery credentials and outbound network calls stay outside. */
export function resolveMessengerAlertJobCapabilities(module: string, context?: ExecutionContext): CapabilityPolicy | undefined {
  if (context?.job?.kind !== 'messenger.notification') return undefined
  if (context.entrypoint !== 'worker' || context.databaseScope?.worker !== true
    || Object.keys(context.databaseScope).some(key => key !== 'worker') || context.job.phase !== 'commit'
    || (context.job.workerRole ?? 'default') !== 'default' || context.principal?.memberId || context.principal?.accountId
    || context.browser || context.service || context.staff || context.operator || context.protocol) return denied
  const errors = {
    NOTIFICATION_JOB_INVALID: { statusCode: 409, message: '通知任务的来源事件或领取凭证已失效。' },
    NOTIFICATION_GAP: { statusCode: 409, message: '前序消息尚未完成投影。' },
  }
  const functions = ['feishu_admin.current_database_time']
  if (module === 'platformjobs') return augmentMessengerPushEnqueueCapabilities(module, {
    errors, modules: ['platformjobs'], blocks: ['read', 'upsert', 'assert', 'callDbFunction', 'randomId', 'executeFragment', 'currentTime'],
    datasources: { Lark: { read: qualified(['platform_job']), write: qualified(['platform_job']), functions } },
  }, context)
  if (module === 'messenger') return augmentMessengerPushEnqueueCapabilities(module, {
    errors, modules: ['messenger', 'platformjobs'],
    blocks: ['read', 'list', 'page', 'count', 'upsert', 'update', 'assert', 'executeFragment', 'callDbFunction', 'randomId'],
    datasources: { Lark: { read: qualified([...sources, ...projections]), write: qualified(projections), functions } },
  }, context)
  return denied
}

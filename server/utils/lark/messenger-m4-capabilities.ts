import type { CapabilityPolicy, ExecutionContext } from 'mokelay-server-core/utils/execution-context'

const personal = ['msg_mark', 'msg_label', 'msg_label_conversation', 'msg_hidden', 'msg_reaction', 'msg_thread_follow', 'msg_pin'].map(t => 'feishu_admin.' + t)
const eventTables = ['feishu_admin.msg_conversation', 'feishu_admin.msg_event']
const union = (a: readonly string[] = [], b: readonly string[]) => [...new Set([...a, ...b])]

/** The caller may change its own marks and labels. An external participant
 * advances only the owner's durable event stream, under a fresh owner proof. */
export function augmentMessengerM4Capabilities(module: string, base: CapabilityPolicy, context?: ExecutionContext): CapabilityPolicy {
  if (module !== 'messenger' || !context || !['http', 'internal', 'websocket'].includes(context.entrypoint)
      || context.databaseScope?.worker || context.databaseScope?.service || context.databaseScope?.staff
      || context.databaseScope?.operator || context.databaseScope?.authFlow || context.service || context.job
      || context.operator || context.staff || context.protocol
      || (!context.principal?.memberId && context.entrypoint !== 'internal')) return base
  const socket = context.entrypoint === 'websocket'
  if (socket && context.principal?.credentialKind !== 'realtime') return base
  const source = base.datasources.Lark
  if (!source) return base
  return {
    ...base,
    blocks: socket ? base.blocks : union(base.blocks, ['delete']),
    errors: {
      ...base.errors,
      MESSAGE_UNAVAILABLE: { statusCode: 409, message: '消息已撤回或到期。' },
      LABEL_LIMIT: { statusCode: 409, message: '个人标签已达到 20 个上限。' },
      LABEL_EXISTS: { statusCode: 409, message: '已有同名个人标签。' },
    },
    datasources: socket ? base.datasources : { ...base.datasources, Lark: { ...source, read: union(source.read, personal), write: union(source.write, personal) } },
    writeScopes: {
      ...base.writeScopes,
      messenger__private_event_owner: {
        fragments: ['messenger__append_event'],
        blocks: ['read', 'update', 'create', 'assert', 'currentTime', 'randomId'],
        datasources: { Lark: { read: eventTables, write: eventTables, functions: [] } },
      },
    },
  }
}

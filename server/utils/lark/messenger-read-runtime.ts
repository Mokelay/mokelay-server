import type { ApplicationRelease } from 'mokelay-server-core/utils/application-release'
import type { CapabilityPolicy, ExecutionContext } from 'mokelay-server-core/utils/execution-context'

const entries = new Map([
  ['messenger_receipts_get', ['receiptsGet', 'GET']],
  ['messenger_message_search', ['messageSearch', 'GET']],
  ['messenger_message_context', ['messageContext', 'GET']],
  ['messenger_thread_list', ['threadList', 'GET']],
  ['messenger_sync_snapshot', ['syncSnapshot', 'GET']],
  ['messenger_read_state_get', ['readStateGet', 'GET']],
  ['messenger_read_update', ['readUpdate', 'POST']],
  ['messenger_delivery_ack', ['deliveryAck', 'POST']],
  ['messenger_sync_batch', ['syncBatch', 'POST']],
])

export function isMessengerReadEntry(entry: ApplicationRelease['http'][number]): boolean {
  const known = entries.get(entry.uuid)
  const kinds = entry.credentialKinds ?? ['cookie']
  return !!known && entry.module === 'messenger' && entry.auth === 'session' && entry.transport === 'json'
    && entry.method === known[1] && entry.path === '/api/lark/' + entry.uuid && entry.origin.operationId === known[0]
    && !entry.routing && !entry.protocolPolicy && !entry.servicePolicy && !entry.staffPolicy && !entry.accountContext
    && kinds.length > 0 && kinds.every(kind => kind === 'cookie' || kind === 'bearer')
}

export function augmentMessengerReadCapabilities(module: string, base: CapabilityPolicy, context?: ExecutionContext): CapabilityPolicy {
  const db = context?.databaseScope
  if (module !== 'messenger' || !context || !['http', 'internal', 'websocket'].includes(context.entrypoint)
    || (context.entrypoint === 'websocket' && context.principal?.credentialKind !== 'realtime')
    || db?.worker || db?.service || db?.staff || db?.operator || db?.authFlow
    || context.service || context.job || context.operator || context.staff || context.protocol
    || (!context.principal?.memberId && context.entrypoint !== 'internal')) return base
  const tables = ['feishu_admin.msg_read_range', 'feishu_admin.msg_device_cursor']
  const extend = (values: readonly string[] = []) => [...new Set([...values, ...tables])]
  const current = base.datasources.Lark
  return {
    ...base, blocks: [...new Set([...base.blocks, 'delete'])],
    errors: { ...base.errors,
      SYNC_REQUIRED: { statusCode: 409, message: '快照过期或游标无效，请从首屏重新同步。' },
      ACK_OUT_OF_RANGE: { statusCode: 409, message: '送达位置超过当前设备已获准接收的会话事件。' },
      DEVICE_MISMATCH: { statusCode: 403, message: '设备与当前会话不匹配。' },
    },
    datasources: { ...base.datasources, Lark: { ...current, read: extend(current?.read), write: extend(current?.write) } },
  }
}

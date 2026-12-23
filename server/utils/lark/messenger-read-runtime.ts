import type { ApplicationRelease } from 'mokelay-server-core/utils/application-release'
import type { CapabilityPolicy, ExecutionContext } from 'mokelay-server-core/utils/execution-context'

const entries = new Map([
  ['1e44e649-2192-5484-9efb-116960f633f9', ['receiptsGet', 'GET']],
  ['2d25d090-b250-5362-bf1f-3ee220b7d11d', ['messageSearch', 'GET']],
  ['59e5a632-d889-5ea7-80ff-c0e390390190', ['messageContext', 'GET']],
  ['dec1e682-71b1-5eb1-b7a5-2a9f66178973', ['threadList', 'GET']],
  ['2fa2a80f-8b07-5a60-b6d5-35d42bfd99cb', ['syncSnapshot', 'GET']],
  ['353ed4ce-01a8-5eec-97cb-515bd3508195', ['readStateGet', 'GET']],
  ['3d13c67f-a8b3-5aed-9421-aafb62c9171e', ['readUpdate', 'POST']],
  ['03660a1d-c0a6-56b0-b3a2-f423d9440b97', ['deliveryAck', 'POST']],
  ['2789de12-d37e-5d87-8993-6001050c0ff2', ['syncBatch', 'POST']],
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

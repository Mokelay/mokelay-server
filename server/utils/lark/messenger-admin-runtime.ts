import type { ApplicationRelease } from 'mokelay-server-core/utils/application-release'
import type { CapabilityPolicy, ExecutionContext } from 'mokelay-server-core/utils/execution-context'

const adminEntries = new Map([
  ['f14249e2-f60d-5ea3-b4c4-3da6b8150577', ['adminGroupList', 'GET', 'groups']],
  ['783585d5-92ab-5fdf-84f2-8c296424838c', ['adminGroupUpdate', 'PATCH', 'groups/{conversation_id}']],
  ['b77be924-2d1c-5ae9-a949-7053bd3fcb35', ['adminPolicyGet', 'GET', 'policy']],
  ['2dc64f83-5f57-55ae-a336-f813f5ab51db', ['adminPolicyUpdate', 'PUT', 'policy']],
])

export function isMessengerAdminEntry(e: ApplicationRelease['http'][number]) {
  const record = adminEntries.get(e.uuid)
  return !!record && e.module === 'messenger' && e.path === '/api/lark/' + e.uuid
    && e.origin.operationId === record[0] && e.origin.method === record[1]
    && e.origin.path === '/api/messenger/v1/admin/' + record[2]
    && e.method === (record[1] === 'GET' ? 'GET' : 'POST')
    && e.auth === 'session' && e.credentialKinds?.length === 1 && e.credentialKinds[0] === 'cookie'
    && e.transport === 'json' && !e.servicePolicy && !e.routing && !e.protocolPolicy && !e.staffPolicy && !e.accountContext
}

export function augmentMessengerAdminCapabilities(module: string, base: CapabilityPolicy, context?: ExecutionContext): CapabilityPolicy {
  if (module !== 'messenger' || !context || context.service || context.staff || context.operator || context.job
    || context.protocol || context.principal?.credentialKind === 'bearer') return base
  return { ...base, errors: { ...base.errors,
    RETENTION_PREVIEW_REQUIRED: { statusCode: 409, message: '请通过保留预览和确认流程修改保留期限。' },
  } }
}

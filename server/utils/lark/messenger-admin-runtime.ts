import type { ApplicationRelease } from 'mokelay-server-core/utils/application-release'
import type { CapabilityPolicy, ExecutionContext } from 'mokelay-server-core/utils/execution-context'

const adminEntries = new Map([
  ['messenger_admin_group_list', ['adminGroupList', 'GET', 'groups']],
  ['messenger_admin_group_update', ['adminGroupUpdate', 'PATCH', 'groups/{conversation_id}']],
  ['messenger_admin_policy_get', ['adminPolicyGet', 'GET', 'policy']],
  ['messenger_admin_policy_update', ['adminPolicyUpdate', 'PUT', 'policy']],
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

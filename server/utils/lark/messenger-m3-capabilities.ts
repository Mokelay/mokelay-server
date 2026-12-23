import type { CapabilityPolicy, ExecutionContext } from 'mokelay-server-core/utils/execution-context'

/** Issuance is limited to signed-in HTTP members. Only a routed WS bootstrap
 * may lock and consume a ticket. Established WS members get no ticket grant. */
export function augmentMessengerM3Capabilities(module: string, base: CapabilityPolicy, context?: ExecutionContext): CapabilityPolicy {
  if (!context || context.service || context.job || context.operator || context.staff || context.protocol
    || context.databaseScope?.worker || context.databaseScope?.service || context.databaseScope?.staff
    || context.databaseScope?.operator || context.databaseScope?.authFlow || context.databaseScope?.routingTenantId
    || context.databaseScope?.subject || !['auth', 'messenger'].includes(module)) return base
  const { principal, entrypoint } = context
  if (entrypoint === 'websocket' && !principal && module === 'messenger') {
    return { blocks: ['secretCrypto','executeFragment','assert'], modules: ['messenger'], datasources: {},
      errors: { UNAUTHENTICATED: { statusCode: 401, message: '请重新认证。' } } }
  }
  const compile = entrypoint === 'internal' && !principal
  const issue = entrypoint === 'http' && principal?.memberId && principal.accountId && principal.sessionId
    && ['cookie', 'bearer'].includes(principal.credentialKind ?? '')
  const consume = entrypoint === 'websocket' && principal && Object.keys(principal).join() === 'tenantId'
  const authenticated = entrypoint === 'websocket' && principal?.credentialKind === 'realtime'
  const authSession = module === 'auth' && entrypoint === 'http' && principal?.memberId && principal.accountId && principal.sessionId
  if (!compile && !issue && !consume && !authenticated && !authSession) return base
  const functions = ['feishu_admin.current_database_time']
  const current = base.datasources.Lark
  const tables = module === 'messenger' && (compile || issue || consume)
    ? ['feishu_admin.msg_connection_ticket', ...(compile || issue ? ['feishu_admin.msg_idempotency'] : [])] : []
  const union = (a: readonly string[] = [], b: string[]) => [...new Set([...a, ...b])]
  return {
    ...base,
    modules: union(base.modules, module === 'messenger' ? ['messenger', 'auth'] : ['auth', 'organization']),
    blocks: union(base.blocks, ['read', 'assert', 'callDbFunction', 'executeFragment',
      ...(module === 'messenger' && (compile || issue) ? ['create', 'upsert', 'randomId', 'secretCrypto'] : []),
      ...(tables.length ? ['update'] : [])]),
    datasources: { ...base.datasources, Lark: {
      ...current, read: union(current?.read, tables), write: union(current?.write, tables), functions: union(current?.functions, functions),
    } },
    errors: {
      ...base.errors,
      DEVICE_MISMATCH: { statusCode: 403, message: '设备与会话绑定不一致。' },
      ...(module === 'messenger' ? {
        TICKET_EXPIRED: { statusCode: 401, message: '连接票据已过期。' },
        TICKET_ALREADY_CONSUMED: { statusCode: 401, message: '连接票据已使用。' },
        TICKET_ALREADY_ISSUED: { statusCode: 409, message: '本次请求已签发票据，请用新的幂等键申请。' },
        SESSION_REVOKED: { statusCode: 401, message: '会话已撤销。' },
        UNAUTHENTICATED: { statusCode: 401, message: '请重新认证。' },
        IDEMPOTENCY_CONFLICT: { statusCode: 409, message: '同一幂等键对应不同请求。' },
        VERSION_CONFLICT: { statusCode: 409, message: '版本已变化。' },
      } : {}),
    },
  }
}

const bootstrapTables:Record<string,readonly string[]> = {
  auth:['managed_device','security_policy_version','auth_recovery_admin','login_session','member_federated_identity',
    'tenant_account','sso_auth_transaction','security_policy','identity_provider','policy_binding','account_recovery_execution',
    'tenant_account_credential','browser_session','account_recovery_request'],
  organization:['member_department','admin_role','scope_member','user_group_member','member','scope_department','tenant',
    'admin_assignment','user_group','scope_group','scope_set','department'],
  messenger:['msg_connection_ticket'],
}

/** Intersect the host grants with a separate bootstrap ceiling. A decrypted
 * partition is not a logged-in actor, even if its tenant exists. */
export function restrictMessengerBootstrap(module:string, base:CapabilityPolicy, routed:boolean):CapabilityPolicy {
  const denied = {blocks:[],modules:[],datasources:{}}
  if (!routed) return module==='messenger' ? {
    errors:base.errors, modules:base.modules.filter(m=>m==='messenger'), datasources:{},
    blocks:base.blocks.filter(b=>['executeFragment','secretCrypto','assert'].includes(b)),
  }:denied
  const allowed=bootstrapTables[module], source=base.datasources.Lark
  if (!Object.hasOwn(bootstrapTables,module)||!source) return denied
  const tables=new Set(allowed.map(name=>'feishu_admin.'+name))
  const proof = module!=='messenger'
  return {
    errors:base.errors, modules:base.modules.filter(m=>m===module||(module==='auth'&&m==='organization')||(module==='messenger'&&m==='auth')),
    blocks:base.blocks.filter(b=>['assert','executeFragment','read','callDbFunction'].includes(b)
      || (proof ? ['currentTime','treeQuery','page'].includes(b) : b==='update')),
    datasources:{Lark:{
      read:source.read.filter(t=>tables.has(t)),write:proof?[]:source.write.filter(t=>tables.has(t)),
      functions:source.functions?.filter(f=>f==='feishu_admin.current_database_time'),
    }},
  }
}

import type { ApplicationRelease } from 'mokelay-server-core/utils/application-release'
import type { CapabilityPolicy, ExecutionContext } from 'mokelay-server-core/utils/execution-context'
import { mokelayError } from 'mokelay-server-core/utils/mokelay-error'
import type { ServiceRegistry } from '../service-identity'

export const retentionBinding = 'messenger.retention.run'
const serviceUuid = '14eb34d8-cc65-5da3-878b-a74524cfb338'
const commands = new Map([
  ['a50af899-8a3d-5c2a-bbef-f66ed531509a', 'retentionPreview'],
  ['9bf29b9b-0199-528c-bb27-ef9e5023abd4', 'retentionApply'],
])
type Entry = ApplicationRelease['http'][number]
function jsonPost(e: Entry) {
  return e.module === 'messenger' && e.method === 'POST' && e.transport === 'json' && e.path === '/api/lark/' + e.uuid
    && !e.routing && !e.protocolPolicy && !e.staffPolicy && !e.accountContext
}
export function isMessengerRetentionEntry(e: Entry) {
  return jsonPost(e) && e.auth === 'session' && e.credentialKinds?.length === 1 && e.credentialKinds[0] === 'cookie'
    && !e.servicePolicy && commands.has(e.uuid) && commands.get(e.uuid) === e.origin.operationId
}
export function isMessengerRetentionServiceEntry(e: Entry) {
  return jsonPost(e) && e.auth === 'service' && e.uuid === serviceUuid && e.origin.operationId === 'retentionRun'
    && e.servicePolicy === retentionBinding && !e.credentialKinds
}
export function assertMessengerRetentionConfiguration(registry: ServiceRegistry) {
  for (const service of registry.services.filter(s => s.bindings.includes(retentionBinding))) {
    if (service.bindings.length !== 1 || service.providers.length || registry.services.some(other => other !== service
      && (other.id === service.id || other.certificateSha256 === service.certificateSha256))) {
      throw mokelayError('APPLICATION_RELEASE_INVALID', '消息清理需要独立的双向 TLS 服务身份。', 503)
    }
  }
}
const errors = {
  STALE_PREVIEW: {statusCode:409, message:'预览已失效，请重新预览。'},
  VERSION_CONFLICT: {statusCode:409, message:'数据版本已变更，请刷新后重试。'},
  IDEMPOTENCY_CONFLICT: {statusCode:409, message:'幂等键与原请求不一致。'},
  SERVICE_FORBIDDEN: {statusCode:403, message:'服务无权执行消息清理。'},
  RESOURCE_NOT_FOUND: {statusCode:404, message:'消息或租户不可见。'},
  OPERATION_IN_PROGRESS: {statusCode:409, message:'操作正在执行。'},
}
const denied: CapabilityPolicy = {modules:[], blocks:[], datasources:{}}
const table = (s:string) => 'feishu_admin.'+s
function grant(base:CapabilityPolicy, modules:string[], blocks:string[], read:string[], write:string[], functions:string[]=[]):CapabilityPolicy {
  const current=base.datasources.Lark
  const union=(a:readonly string[]=[], b:string[])=>[...new Set([...a,...b])]
  return {...base, modules:union(base.modules,modules), blocks:union(base.blocks,blocks), errors:{...base.errors,...errors},
    datasources:{...base.datasources,Lark:{...current,read:union(current?.read,read.map(table)),
      write:union(current?.write,write.map(table)), functions:union(current?.functions,functions.map(table))}}}
}
const common=['executeFragment','assert','read','callDbFunction','create','randomId','update','upsert']
const policy=['msg_policy','msg_conversation','msg_message','msg_attachment']
export function augmentMessengerRetentionCapabilities(module:string, base:CapabilityPolicy, context?:ExecutionContext) {
  if (module!=='messenger' || !context || context.service || context.job || context.operator || context.staff || context.protocol
    || context.databaseScope?.worker || context.databaseScope?.staff || context.databaseScope?.service || context.databaseScope?.operator
    || context.databaseScope?.subject || context.databaseScope?.authFlow || context.databaseScope?.routingTenantId) return base
  if (!(context.entrypoint==='internal' && !context.principal) && !(context.entrypoint==='http' && context.principal?.memberId
      && context.principal.sessionId && (!context.principal.credentialKind || context.principal.credentialKind==='cookie'))) return base
  const rw=['msg_policy','msg_retention_preview','msg_idempotency']
  return grant(base,['messenger','organization'],[...common,'aggregate'],[...policy,...rw],[...rw,'msg_audit'],['current_database_time'])
}
const readTables=[...policy,'msg_audit','msg_inbox']
const writeTables=['msg_conversation','msg_message','msg_attachment','msg_event','msg_audit','msg_inbox','msg_pin','msg_revision','msg_forward_item']
const fileTables=['file_reference','stored_object','file_upload']
export function resolveMessengerRetentionCapabilities(module:string,context?:ExecutionContext):CapabilityPolicy|undefined {
  if (context?.service?.binding!==retentionBinding) return undefined
  const scope=context.databaseScope
  if (context.entrypoint!=='http' || context.service.authentication!=='mtls' || context.service.provider || scope?.service!=='mtls'
    || context.staff || context.job || context.principal || context.operator || context.protocol || context.browser
    || scope?.worker || scope?.staff || scope?.operator || scope?.subject || scope?.authFlow) return denied
  if(module==='messenger')return {...grant(denied,['messenger','organization','files'],[...common.filter(name=>name!=='upsert'),'list','page','delete','currentTime'],readTables,
    writeTables,['current_database_time','resolve_tenant_route']), routingFragments:['messenger__retention_route']}
  if(module==='organization')return grant(denied,[],['read','assert'],['tenant'],[])
  if(module==='files')return grant(denied,['platformjobs'],['read','update','executeFragment','assert'],fileTables,['file_reference'])
  if(module==='platformjobs')return grant(denied,[],['upsert','randomId'],[],['platform_job'])
  return denied
}

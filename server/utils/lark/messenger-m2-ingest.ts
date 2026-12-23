import type { ApplicationRelease } from 'mokelay-server-core/utils/application-release'
import type { CapabilityPolicy, ExecutionContext, ServiceIdentity } from 'mokelay-server-core/utils/execution-context'
import { mokelayError } from 'mokelay-server-core/utils/mokelay-error'
import type { ServiceRegistry } from '../service-identity'

export const ingestBinding = 'messenger.service.ingest'
const uuid = 'fa1eeec5-c5e5-5642-96a4-2696b5c0e702'
const providers = ['mokelay.tasks','mokelay.calendar','mokelay.docs'] as const
type Subject = Readonly<{ serviceId:string; provider:typeof providers[number]; tenantId:string; memberId:string }>
const denied: CapabilityPolicy = Object.freeze({ blocks:[], modules:[], datasources:{} })

export function isMessengerIngestEntry(entry: ApplicationRelease['http'][number]) {
  return entry.module === 'messenger' && entry.auth === 'service' && entry.servicePolicy === ingestBinding
    && entry.method === 'POST' && entry.transport === 'json' && entry.uuid === uuid && entry.path === '/api/lark/'+uuid
    && entry.origin.operationId === 'serviceMessageIngest' && entry.origin.method === 'POST'
    && entry.origin.path === '/api/messenger/v1/internal/service-messages' && !entry.credentialKinds && !entry.routing
    && !entry.protocolPolicy && !entry.staffPolicy && !entry.accountContext
}
function misconfigured(): never {
  throw mokelayError('RUNTIME_CONTEXT_INVALID','消息投递身份或受限成员映射未正确配置。',503)
}
function subjects(): Map<string, Subject> {
  let data: unknown
  try { data = JSON.parse(process.env.LARK_MESSENGER_SERVICE_MEMBERS_JSON ?? '') } catch { return misconfigured() }
  if (!Array.isArray(data) || !data.length || data.length>128) return misconfigured()
  const mapped = new Map<string, Subject>()
  const internalId = (id: unknown) => typeof id==='string' && /^[1-9]\d{0,18}$/.test(id) && BigInt(id)<=9223372036854775807n
  for (const item of data) {
    if (!item || typeof item !== 'object' || Object.keys(item).sort().join(',') !== 'memberId,provider,serviceId,tenantId'
      || typeof item.serviceId!=='string' || !/^[a-z][a-z0-9_.-]{0,99}$/.test(item.serviceId)
      || !providers.includes(item.provider) || !internalId(item.tenantId) || !internalId(item.memberId)
      || mapped.has(item.serviceId)) return misconfigured()
    mapped.set(item.serviceId,Object.freeze(item))
  }
  return mapped
}
/** One registry service ID may select one tenant, one service participant and
 * one provider. The caller supplies no tenant or delegation hints. */
export function assertMessengerIngestConfiguration(registry: ServiceRegistry) {
  const mapped = subjects()
  const services = registry.services.filter(s=>s.bindings.includes(ingestBinding))
  if (!services.length || services.length !== mapped.size || services.some(s => !mapped.has(s.id) || s.providers.length > 0
    || registry.services.filter(candidate=>candidate.id===s.id).length !== 1)) return misconfigured()
}
export function messengerIngestActor(service: ServiceIdentity): Subject {
  if (service.authentication !== 'mtls' || service.binding !== ingestBinding || service.provider !== undefined) return misconfigured()
  return subjects().get(service.id) ?? misconfigured()
}

const errors = {
  RESOURCE_NOT_FOUND:{ statusCode:404,message:'消息不可见。' },
  SERVICE_FORBIDDEN:{ statusCode:403,message:'服务身份、成员或投递范围不匹配。' },
  CONTENT_INVALID:{ statusCode:422,message:'服务卡片或固定摘要不符合已登记的提供方。' },
  SPEAK_FORBIDDEN:{ statusCode:403,message:'服务成员没有当前会话发言权。' },
  IDEMPOTENCY_CONFLICT:{ statusCode:409,message:'事件或请求键已绑定到其他内容。' },
  VERSION_CONFLICT:{ statusCode:409,message:'会话版本已改变。' },
  OPERATION_IN_PROGRESS:{ statusCode:409,message:'事件正在处理。' },
}
const tables = (...names: string[]) => names.map(name => 'feishu_admin.' + name)
const grant = (modules:string[], blocks:string[], read:string[], write:string[]=[], functions:string[]=[]):CapabilityPolicy =>
  ({ modules, blocks, errors, datasources:{ Lark:{read,write,functions} } })
const locked = ['read','assert']
const common = ['executeFragment','assert','read']
const msg = tables('msg_message','msg_conversation','msg_membership_epoch','msg_participant','msg_policy','msg_inbox','msg_idempotency','msg_hidden')
const docs = tables('doc_resource','doc_space','doc_event','doc_notification','doc_acl','doc_space_member')
const grants: Readonly<Record<string, CapabilityPolicy>> = {
  messenger: grant(['messenger','organization','tasks','calendar','docs','platformjobs'],
    [...common,'create','update','upsert','randomId','callDbFunction'], msg,
    tables('msg_message','msg_conversation','msg_inbox','msg_idempotency','msg_audit','msg_event'), ['feishu_admin.current_database_time']),
  organization: grant([],locked,tables('tenant','member')),
  platformjobs: grant([],['randomId','upsert'],[],tables('platform_job')),
  tasks: grant([],locked,tables('task_item','task_list','task_card_delivery')),
  calendar: grant([],locked,tables('cal_calendar','cal_event','cal_card_delivery')),
  docs: grant(['docs'],[...common,'treeQuery','callDbFunction'],docs,[],['feishu_admin.current_database_time']),
}
/** These grants are exclusive. A service never receives ordinary member, file,
 * session, staff, protocol, job or operator capabilities. */
export function resolveMessengerIngestCapabilities(module:string, context?:ExecutionContext):CapabilityPolicy | undefined {
  if (context?.service?.binding !== ingestBinding) return undefined
  if (context.entrypoint !== 'http' || context.service.authentication !== 'mtls' || context.databaseScope?.service !== 'mtls'
    || context.staff || context.operator || context.principal || context.browser || context.protocol || context.job
    || context.databaseScope?.worker || context.databaseScope?.operator || context.databaseScope?.staff
    || context.databaseScope?.subject || context.databaseScope?.authFlow) return denied
  return Object.hasOwn(grants,module) ? grants[module] : denied
}

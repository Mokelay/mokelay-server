import { createHmac, timingSafeEqual } from 'node:crypto'
import { getHeader, readRawBody, type H3Event } from 'h3'
import type { ApplicationRelease } from 'mokelay-server-core/utils/application-release'
import type { CapabilityPolicy, ExecutionContext, ServiceIdentity } from 'mokelay-server-core/utils/execution-context'
import { moduleError, mokelayError } from 'mokelay-server-core/utils/mokelay-error'
import { parseServiceRegistry, type ServiceRegistry } from '../service-identity'

export const organizationSyncBinding = 'messenger.organization.sync'
const uuid = '42dbcfa4-379f-5119-9cf1-5c3f3aa6d5e2'
const path = '/api/lark/' + uuid
const forbidden = {statusCode:403,message:'组织事件签名、来源或租户无效。'}
const deny = ():never => { throw moduleError('SERVICE_FORBIDDEN',forbidden) }
const misconfigured = ():never => { throw mokelayError('RUNTIME_CONTEXT_INVALID','组织事件签名和租户路由未正确配置。',503) }

export function isMessengerOrganizationEntry(entry: ApplicationRelease['http'][number]) {
  return entry.uuid===uuid && entry.path===path && entry.module==='messenger' && entry.auth==='service'
    && entry.servicePolicy===organizationSyncBinding && entry.transport==='json' && entry.method==='POST'
    && entry.origin.operationId==='organizationSync' && entry.origin.method==='POST'
    && entry.origin.path==='/api/messenger/v1/internal/organization-events'
    && !entry.credentialKinds && !entry.routing && !entry.protocolPolicy && !entry.staffPolicy && !entry.accountContext
}

/** A certificate, signature key and RLS partition are an indivisible deployment binding. */
function signers(registry:ServiceRegistry) {
  const services=registry.services.filter(s=>s.bindings.includes(organizationSyncBinding))
  let input:unknown
  try { input=JSON.parse(process.env.LARK_MESSENGER_ORGANIZATION_SIGNERS_JSON ?? '') } catch { return misconfigured() }
  if(!Array.isArray(input)||!input.length||input.length!==services.length) return misconfigured()
  const result=new Map<string,{tenantId:string,key:Buffer}>(), keys=new Set<string>()
  for(const item of input) {
    if(!item || typeof item!=='object' || Object.keys(item).sort().join()!=='keyBase64,serviceId,tenantId'
      || typeof item.serviceId!=='string' || typeof item.tenantId!=='string' || !/^[1-9]\d{0,18}$/.test(item.tenantId)
      || BigInt(item.tenantId)>9223372036854775807n || result.has(item.serviceId)
      || typeof item.keyBase64!=='string' || !/^[A-Za-z0-9+/]{43}=$/.test(item.keyBase64) || keys.has(item.keyBase64)) return misconfigured()
    const registered=services.find(s=>s.id===item.serviceId)
    const key=Buffer.from(item.keyBase64,'base64')
    if(!registered||registered.providers.length||registered.bindings.length!==1||key.toString('base64')!==item.keyBase64
      ||registry.services.some(other=>other!==registered&&other.id===item.serviceId))return misconfigured()
    keys.add(item.keyBase64)
    result.set(item.serviceId,{tenantId:item.tenantId,key})
  }
  return result
}
export function assertMessengerOrganizationConfiguration(registry: ServiceRegistry) { signers(registry) }

/** Call only after verifyServiceRequest has checked TLS, exact path, framing,
 * length and absence of conflicting account or proxy authorization headers. */
export async function verifyMessengerOrganizationEvent(event:H3Event, service:ServiceIdentity):Promise<string> {
  if(service.binding!==organizationSyncBinding || service.authentication!=='mtls' || service.provider || service.providers.length
    || event.method!=='POST' || event.node.req.url!==path)return deny()
  const signer=signers(parseServiceRegistry(process.env.LARK_SERVICE_REGISTRY_JSON)).get(service.id)
  if(!signer)return deny()
  function single(name:string) {
    if(event.node.req.rawHeaders.filter((h,i)=>i%2===0&&h.toLowerCase()===name).length!==1)return deny()
    return getHeader(event,name) ?? ''
  }
  const timestamp=single('x-organization-timestamp'), signature=single('x-organization-signature'), key=single('idempotency-key')
  if(!/^\d{10}$/.test(timestamp)||Math.abs(Date.now()-Number(timestamp)*1000)>300_000
    ||!/^[a-f0-9]{64}$/.test(signature)||!/^[\x21-\x7e]{8,128}$/.test(key))return deny()
  const raw=await readRawBody(event,false)
  if(!raw)return deny()
  const expected=createHmac('sha256',signer.key)
    .update(['mokelay.organization-event.v1','POST',path,timestamp,key,''].join('\n')).update(raw).digest()
  if(!timingSafeEqual(expected,Buffer.from(signature,'hex')))return deny()
  return signer.tenantId
}

const denied:CapabilityPolicy={blocks:[],modules:[],datasources:{}}
const errors={
  SERVICE_FORBIDDEN:forbidden, SCOPE_FORBIDDEN:forbidden,
  RESOURCE_NOT_FOUND:{statusCode:404,message:'组织成员或消息群不可用。'},
  VERSION_CONFLICT:{statusCode:409,message:'群成员版本已变更。'},
  IDEMPOTENCY_CONFLICT:{statusCode:409,message:'组织事件或请求键已绑定至其他内容。'},
  GROUP_FULL:{statusCode:409,message:'群成员已达上限。'},
  OFFBOARDING_NO_GROUP_SUCCESSOR:{statusCode:409,message:'群主暂无符合条件的继任者。'},
}
const tables=(names:string)=>names.split(' ').map(t=>'feishu_admin.'+t)
const membership='msg_conversation msg_participant msg_membership_epoch msg_personal_state msg_account_sync_state msg_account_conversation msg_inbox msg_idempotency'
export function resolveMessengerOrganizationCapabilities(module:string,context?:ExecutionContext):CapabilityPolicy|undefined {
  if(context?.service?.binding!==organizationSyncBinding)return undefined
  const scope=context.databaseScope
  if(context.entrypoint!=='http'||context.service.authentication!=='mtls'||context.service.provider||context.service.providers.length
    ||scope?.service!=='mtls'||context.operator||context.staff||context.browser||context.principal||context.protocol||context.job
    ||scope.operator||scope.staff||scope.worker||scope.authFlow||scope.subject)return denied
  if(module==='messenger')return {errors,blocks:['read','list','page','create','update','upsert','currentTime','callDbFunction','randomId','assert','executeFragment'],
    modules:['messenger','organization','auth'],datasources:{Lark:{
      read:tables(membership+' member member_department tenant_account'),write:tables(membership+' msg_event msg_account_event msg_audit'),
      functions:['feishu_admin.current_database_time']}}}
  if(module==='organization')return {errors,blocks:['read','assert'],modules:[],
    datasources:{Lark:{read:tables('tenant member member_department department'),write:[]}}}
  if(module==='auth')return {errors,blocks:['read','assert'],modules:[],datasources:{Lark:{read:tables('tenant_account'),write:[]}}}
  return denied
}

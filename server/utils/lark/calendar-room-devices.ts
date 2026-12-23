import type { ApplicationRelease } from 'mokelay-server-core/utils/application-release'
import type { CapabilityPolicy, ExecutionContext, ServiceIdentity } from 'mokelay-server-core/utils/execution-context'
import { mokelayError } from 'mokelay-server-core/utils/mokelay-error'
import { parseServiceRegistry, type ServiceRegistry } from '../service-identity'

export const calendarDeviceBinding='calendar.room.heartbeat'
export const calendarDeviceUuid='a1a3aeef-c1c7-5f50-bf30-b447d24ab6bf'
export function isCalendarDeviceEntry(e:ApplicationRelease['http'][number]) {
  return e.module==='calendar' && e.transport==='json' && e.path==='/api/lark/'+calendarDeviceUuid
    && e.uuid===calendarDeviceUuid && e.auth==='service' && e.method==='POST' && e.servicePolicy===calendarDeviceBinding
    && e.origin.operationId==='roomDeviceHeartbeat' && e.origin.method==='POST'
    && e.origin.path==='/api/calendar/v1/internal/room-devices/{device_id}/heartbeat'
    && !e.credentialKinds && !e.protocolPolicy && !e.accountContext && !e.staffPolicy && !e.routing
}
type Device=Readonly<{tenantId:string;deviceId:string;deviceKey:string;offlineSeconds:number}>
function invalid():never {throw mokelayError('RUNTIME_CONTEXT_INVALID','日历设备证书与设备登记不一致。',503)}
export function calendarDeviceBindings(registry:ServiceRegistry) {
  const services=registry.services.filter(s=>s.bindings.includes(calendarDeviceBinding))
  const actors=new Map<string,Device>()
  const timeout=process.env.LARK_CALENDAR_DEVICE_OFFLINE_SECONDS ?? '300'
  if(!/^[1-9]\d{0,4}$/.test(timeout)||Number(timeout)>86400)return invalid()
  let rows:unknown
  try {rows=JSON.parse(process.env.LARK_CALENDAR_DEVICE_SERVICES_JSON??'')}catch{return invalid()}
  if(!Array.isArray(rows)||!rows.length||rows.length!==services.length)return invalid()
  for(const row of rows){
    const service=services.find(s=>s.id===row?.serviceId)
    if(!service||service.bindings.length!==1||service.providers.length||actors.has(service.id)
      ||registry.services.filter(s=>s.id===service.id).length!==1||Object.keys(row).sort().join()!=='deviceId,deviceKey,serviceId,tenantId'
      ||typeof row.tenantId!=='string'||!/^[1-9]\d{0,18}$/.test(row.tenantId)||BigInt(row.tenantId)>9223372036854775807n
      ||typeof row.deviceId!=='string'||!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(row.deviceId)
      ||typeof row.deviceKey!=='string'||!row.deviceKey.trim()||row.deviceKey.length>200)return invalid()
    actors.set(service.id,Object.freeze({deviceKey:row.deviceKey,deviceId:row.deviceId,tenantId:row.tenantId,offlineSeconds:Number(timeout)}))
  }
  return actors
}
export function calendarDeviceActor(service:ServiceIdentity):Device {
  if(service.authentication!=='mtls'||service.binding!==calendarDeviceBinding||service.provider||service.providers.length)return invalid()
  const registry=parseServiceRegistry(process.env.LARK_SERVICE_REGISTRY_JSON)
  return calendarDeviceBindings(registry).get(service.id)??invalid()
}
const deny:CapabilityPolicy={blocks:[],modules:[],datasources:{}}
const errors={
  SERVICE_FORBIDDEN:{statusCode:403,message:'设备不可用。'},
  IDEMPOTENCY_CONFLICT:{statusCode:409,message:'设备事件键已用于不同的请求。'},
  VALIDATION:{statusCode:422,message:'请检查设备请求参数。'},
  VERSION_CONFLICT:{statusCode:409,message:'设备状态已发生变化。'},
}
export function resolveCalendarDeviceCapabilities(module:string,ctx?:ExecutionContext):CapabilityPolicy|undefined {
  if(!ctx||(ctx.service?.binding!==calendarDeviceBinding&&ctx.job?.kind!=='calendar.device_offline'))return
  const scope=ctx.databaseScope
  if(ctx.staff||ctx.operator||ctx.protocol||ctx.browser||scope?.staff||scope?.operator||scope?.authFlow||scope?.subject)return deny
  const blocks=['read','executeFragment','assert','callDbFunction']
  const functions=['feishu_admin.current_database_time']
  const device='feishu_admin.cal_room_device'
  if(ctx.service){
    if(ctx.entrypoint!=='http'||ctx.service.authentication!=='mtls'||ctx.job||ctx.principal||scope?.service!=='mtls'||scope.worker)return deny
    const tables=[device,'feishu_admin.cal_inbox']
    if(module==='platformjobs')return {modules:[],blocks:['create','randomId'],errors,datasources:{Lark:{read:[],write:['feishu_admin.platform_job']}}}
    if(module==='calendar')return {modules:['calendar','platformjobs'],blocks:[...blocks,'randomId','create','update'],errors,
      datasources:{Lark:{functions,read:[...tables,'feishu_admin.cal_room'],write:tables}}}
    return deny
  }
  if(ctx.entrypoint!=='worker'||!ctx.job||(ctx.job.workerRole??'default')!=='default'||scope?.service||scope?.routingTenantId
    ||!scope?.worker||ctx.principal?.memberId||ctx.principal?.accountId||!['prepare','commit'].includes(ctx.job.phase??''))return deny
  if(module==='platformjobs')return {modules:[],blocks,errors,datasources:{Lark:{functions,read:['feishu_admin.platform_job'],write:[]}}}
  if(module==='calendar')return {modules:['platformjobs','calendar'],blocks:[...blocks,'update'],errors,
    datasources:{Lark:{functions,read:[device],write:ctx.job.phase==='prepare'?[]:[device]}}}
  return deny
}

import type { ApplicationRelease } from 'mokelay-server-core/utils/application-release'
import type { CapabilityPolicy,ExecutionContext,ServiceIdentity } from 'mokelay-server-core/utils/execution-context'
import { mokelayError } from 'mokelay-server-core/utils/mokelay-error'
import { parseServiceRegistry,type ServiceRegistry } from '../service-identity'

type Entry=ApplicationRelease['http'][number]
export const calendarEventBinding='calendar.events.ingest'
export const calendarBookingBinding='calendar.booking.roll_forward'
export const calendarReminderBinding='calendar.reminder.dispatch'
const entries=[
  ['60010672-0e24-57b1-b187-187fd17acc83','attachmentRemove','POST','DELETE','/api/calendar/v1/attachments/{attachment_id}'],
  ['d2396197-efcf-5335-92d3-de52b4c94f24','subscriptionDelete','POST','DELETE','/api/calendar/v1/subscriptions/{subscription_id}'],
  ['3070572c-6663-5120-a6e2-c9c0c8a0afab','attachmentGet','GET','GET','/api/calendar/v1/attachments/{attachment_id}'],
  ['aaefafbd-da50-590e-ba66-af8e51ce9171','cardResolve','GET','GET','/api/calendar/v1/cards/{resource_id}'],
  ['437eb2f0-c4ce-5a41-9ad0-28ae5526acf0','notificationList','GET','GET','/api/calendar/v1/notifications'],
  ['6d6a7d10-36d3-5f24-9d15-c2f64c6616bc','subscriptionList','GET','GET','/api/calendar/v1/subscriptions'],
  ['06801b31-06ef-5382-9999-057f745b29f4','subscriptionUpdate','POST','PATCH','/api/calendar/v1/subscriptions/{subscription_id}'],
  ['2e8b3f87-3f00-5272-846a-bab159c4351e','cardDispatch','POST','POST','/api/calendar/v1/cards'],
  ['dd325574-c459-5328-aa2b-be6b96767a4c','deliveryRetry','POST','POST','/api/calendar/v1/deliveries/{delivery_id}/retry'],
  ['033c3f3d-3b92-5305-809b-63941b018cbe','attachmentBind','POST','POST','/api/calendar/v1/events/{event_id}/attachments'],
  ['88fe3014-129a-5517-8b28-93a3d7208055','serviceEventIngest','POST','POST','/api/calendar/v1/internal/events'],
  ['5480c687-332a-53bc-89f8-3ffc9ec903a3','reminderDispatch','POST','POST','/api/calendar/v1/internal/reminders/dispatch'],
  ['d7b3f5d8-37df-5dcd-a538-c262ed47eac1','subscriptionCreate','POST','POST','/api/calendar/v1/subscriptions'],
  ['6dff79c0-d870-5de2-96a5-5f1701774af4','notificationSeen','POST','PUT','/api/calendar/v1/notifications/{notification_id}/seen'],
  ['c6bf931e-cdd2-5d33-9d04-e01ba98a58de','reminderSave','POST','PUT','/api/calendar/v1/occurrences/{occurrence_id}/reminders'],
] as const
function registered(entry:Entry) {
 return entry.module==='calendar'&&entry.transport==='json'&&entry.path==='/api/lark/'+entry.uuid
    && !entry.staffPolicy&&!entry.protocolPolicy&&!entry.accountContext&&!entry.routing
    && entries.some(([uuid,operationId,verb,method,path])=>uuid===entry.uuid&&operationId===entry.origin.operationId
       &&verb===entry.method&&method===entry.origin.method&&path===entry.origin.path)
}
function policy(id?:string) {
 return id==='serviceEventIngest'?calendarEventBinding:id==='reminderDispatch'?calendarReminderBinding:undefined
}
export function isCalendarCollaborationEntry(e:Entry) {
 return registered(e)&&!policy(e.origin.operationId)&&e.auth==='session'&&!e.servicePolicy
   &&e.credentialKinds?.length===1&&e.credentialKinds[0]==='cookie'
}
export function isCalendarEventsEntry(e:Entry) {
 return registered(e)&&e.auth==='service'&&!e.credentialKinds&&!!e.servicePolicy&&e.servicePolicy===policy(e.origin.operationId)
}
type Actor=Readonly<{tenantId:string;provider:'contacts'|'auth'|'messenger'|'scheduler'}>
function invalid():never{throw mokelayError('RUNTIME_CONTEXT_INVALID','日历服务身份与证书绑定不一致。',503)}
function allowed(binding:string){return binding===calendarEventBinding||binding===calendarReminderBinding}
export function calendarServiceBindings(registry:ServiceRegistry){
 const services=registry.services.filter(s=>s.bindings.some(b=>allowed(b)||b===calendarBookingBinding))
 const actors=new Map<string,Actor>()
 let rows:unknown
 try{rows=JSON.parse(process.env.LARK_CALENDAR_EVENT_SERVICES_JSON??'')}catch{return invalid()}
 if(!Array.isArray(rows)||!rows.length||rows.length!==services.length)return invalid()
 for(const item of rows){
   const service=services.find(s=>s.id===item?.serviceId)
   if(!service||service.bindings.length!==1||service.providers.length||actors.has(service.id)
    ||registry.services.filter(s=>s.id===service.id).length!==1||Object.keys(item).sort().join()!=='provider,serviceId,tenantId'
    ||typeof item.tenantId!=='string'||!/^[1-9]\d{0,18}$/.test(item.tenantId)||BigInt(item.tenantId)>9223372036854775807n
    ||!(service.bindings[0]===calendarEventBinding?['auth','contacts','messenger']:['scheduler']).includes(item.provider))return invalid()
   actors.set(service.id,Object.freeze({provider:item.provider,tenantId:item.tenantId}))
 }
 return actors
}
export function calendarServiceActor(service:ServiceIdentity):Actor {
 if(service.authentication!=='mtls'||(!allowed(service.binding)&&service.binding!==calendarBookingBinding)||service.provider||service.providers.length)return invalid()
 const registry=parseServiceRegistry(process.env.LARK_SERVICE_REGISTRY_JSON)
 if(!registry.services.some(s=>s.id===service.id&&s.bindings.includes(service.binding)))return invalid()
 return calendarServiceBindings(registry).get(service.id)??invalid()
}
const union=(a:readonly string[]=[],b:readonly string[]=[])=>[...new Set([...a,...b])]
const names=(s:string)=>s.split(' ').filter(Boolean).map(n=>'feishu_admin.'+n)
const errors={
  VALIDATION:{statusCode:422,message:'请检查参数或提醒时间。'},
  EVENT_UNAVAILABLE:{statusCode:404,message:'日程不可访问或不存在。'},
  CALENDAR_UNAVAILABLE:{statusCode:404,message:'日历不可访问或不存在。'},
  VERSION_CONFLICT:{statusCode:409,message:'目标已经修改。'},
  FILE_NOT_READY:{statusCode:422,message:'文件尚未通过完整性与扫描检查。'},
  LIMIT_EXCEEDED:{statusCode:422,message:'超过允许的资源上限。'},
  ADAPTER_UNAVAILABLE:{statusCode:409,message:'尚未接入日历助手。'},
  SERVICE_FORBIDDEN:{statusCode:403,message:'当前身份不可调用日历服务。'},
  IDEMPOTENCY_CONFLICT:{statusCode:409,message:'事件编号已用于其他内容。'},
  CARD_JOB_INVALID:{statusCode:409,message:'卡片投递作业已失效。'},
}
export function augmentCalendarCollaborationCapabilities(module:string,base:CapabilityPolicy,ctx?:ExecutionContext):CapabilityPolicy {
 if(!ctx||ctx.service||ctx.staff||ctx.operator||ctx.job||ctx.protocol||ctx.databaseScope?.authFlow||ctx.databaseScope?.staff
  ||ctx.databaseScope?.service||ctx.databaseScope?.worker||ctx.databaseScope?.operator||ctx.databaseScope?.routingTenantId
  ||!((ctx.entrypoint==='internal'&&!ctx.principal)||(ctx.entrypoint==='http'&&ctx.principal?.credentialKind==='cookie'&&ctx.principal.memberId&&ctx.principal.sessionId)))return base
 const db=base.datasources.Lark
 if(module==='platformjobs')return {...base,blocks:union(base.blocks,['create','randomId']),errors:{...base.errors,...errors},datasources:{...base.datasources,Lark:{...db,write:union(db?.write,names('platform_job'))}}}
 if(module==='files')return {...base,blocks:union(base.blocks,['aggregate']),errors:{...base.errors,EVENT_UNAVAILABLE:errors.EVENT_UNAVAILABLE,
   FILE_NOT_READY:errors.FILE_NOT_READY,LIMIT_EXCEEDED:errors.LIMIT_EXCEEDED,VERSION_CONFLICT:errors.VERSION_CONFLICT}}
 if(module!=='calendar')return base
 const activity=base.writeScopes?.calendar__event_subject
 const scoped=base.writeScopes?.calendar__files_read_subject
 const read=names('cal_attachment cal_card_delivery cal_subscription cal_occurrence cal_preference cal_notification cal_reminder cal_rsvp cal_response_rule')
 const write=names('cal_attachment cal_card_delivery cal_subscription cal_notification cal_reminder')
 return {...base,blocks:union(base.blocks,['list','upsert','callDbFunction']),modules:union(base.modules,['files','messenger','calendar','organization']),
   errors:{...base.errors,...errors},datasources:{...base.datasources,Lark:{...db,functions:union(db?.functions,names('read_calendar_relation_target current_database_time')),
    read:union(db?.read,read),write:union(db?.write,write)}},
   writeScopes:{...base.writeScopes,...(activity?{calendar__event_subject:{...activity,
      fragments:union(activity.fragments,['calendar__record_subject_change','calendar__reminder_enqueue']),
      datasources:{...activity.datasources,Lark:{...activity.datasources.Lark,write:union(activity.datasources.Lark?.write,names('platform_job'))}}}}:{}),...(scoped?{calendar__files_read_subject:{
      ...scoped,blocks:union(scoped.blocks,['create','randomId','update','list','aggregate']),
      fragments:union(scoped.fragments,['calendar__attachment_release','calendar__attachment_save','calendar__attachment_visible','calendar__attachment_rows','calendar__attachment_copy_owned']),
      datasources:{...scoped.datasources,Lark:{...scoped.datasources.Lark,
        read:union(scoped.datasources.Lark?.read,names('file_upload cal_attachment')),
        write:union(scoped.datasources.Lark?.write,names('file_upload cal_attachment cal_event'))}}
   }}:{})}}
}
const deny:CapabilityPolicy={blocks:[],modules:[],datasources:{}}
function grant(modules:string[],blocks:string[],read:string,write='',extra=''):CapabilityPolicy {
 return {modules,blocks,errors,datasources:{Lark:{read:names(read),write:names(write),functions:names('current_database_time '+extra)}}}
}
export function resolveCalendarCollaborationCapabilities(module:string,ctx?:ExecutionContext):CapabilityPolicy|undefined {
 if(!ctx||(ctx.job?.kind!=='calendar.card_delivery'&&ctx.job?.kind!=='calendar.reminder'&&(!ctx.service||!allowed(ctx.service.binding))))return
 const scope=ctx.databaseScope
 if(ctx.staff||ctx.operator||ctx.protocol||ctx.browser||scope?.staff||scope?.operator||scope?.authFlow||scope?.subject)return deny
 const read=['read','executeFragment','assert','callDbFunction']
 if(ctx.service){
   if(ctx.entrypoint!=='http'||ctx.service.authentication!=='mtls'||ctx.job||ctx.principal||scope?.service!=='mtls'||scope.worker)return deny
   const digest=ctx.service.binding===calendarEventBinding
   if(module==='calendar')return grant(['calendar','organization','contacts','messenger','platformjobs'],[...read,'list','upsert','update','randomId',...(digest?[]:['create'])],
     'cal_inbox cal_calendar cal_event cal_occurrence cal_attendee cal_grant cal_notification cal_reminder cal_subscription cal_preference cal_response_rule cal_rsvp cal_policy',
     'cal_inbox cal_notification cal_reminder',digest?'':'read_calendar_reminder_recipient')
   if(module==='organization')return grant([],read,'member tenant')
   if(module==='messenger'&&digest)return grant([],read,'msg_conversation msg_participant')
   if(module==='contacts')return grant([],read,'ct_directory_policy')
   if(module==='platformjobs')return grant([],['create','randomId'],'','outbox_event')
   return deny
 }
 if(ctx.entrypoint!=='worker'||!ctx.job||(ctx.job.workerRole??'default')!=='default'||scope?.service||scope?.routingTenantId
   ||!scope?.worker||ctx.principal?.memberId||ctx.principal?.accountId||!['prepare','commit'].includes(ctx.job.phase??''))return deny
 const prepare=ctx.job.phase==='prepare'
 if(module==='platformjobs')return grant([],read,'platform_job')
 if(ctx.job.kind==='calendar.reminder')return module==='calendar'?grant(['platformjobs','calendar'],prepare?[...read,'httpRequest']:read,'cal_reminder'):deny
 if(module==='organization')return grant([],read,'member tenant')
 if(module==='messenger')return grant(['messenger'],read,'msg_conversation msg_participant msg_message msg_membership_epoch msg_inbox')
 if(module==='calendar')return grant(['calendar','messenger','platformjobs','organization'],
   [...read,'list',prepare?'httpRequest':'update'],'cal_card_delivery cal_event cal_occurrence cal_calendar cal_grant cal_attendee cal_activity',
   prepare?'':'cal_card_delivery')
 return deny
}

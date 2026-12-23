import type { ApplicationRelease } from 'mokelay-server-core/utils/application-release'
import type { CapabilityPolicy, ExecutionContext, ServiceIdentity } from 'mokelay-server-core/utils/execution-context'
import { mokelayError } from 'mokelay-server-core/utils/mokelay-error'
import { parseServiceRegistry,type ServiceRegistry } from '../service-identity'

export const tasksSyncBinding='tasks.sync.consume'
const syncId='e138dcf0-07a1-50f9-b7c3-40b620b77e34'
type Entry=ApplicationRelease['http'][number]
function common(entry:Entry) {
 return entry.module==='tasks'&&entry.transport==='json'&&entry.path==='/api/lark/'+entry.uuid
    && !entry.staffPolicy&&!entry.protocolPolicy&&!entry.accountContext&&!entry.routing
}
export function isTasksSyncEntry(entry:Entry) {
 return common(entry)&&entry.uuid===syncId&&entry.method==='POST'&&entry.origin.operationId==='syncEventConsume'
   &&entry.origin.method==='POST'&&entry.origin.path==='/api/tasks/v1/internal/events'
   &&entry.auth==='service'&&!entry.credentialKinds&&entry.servicePolicy===tasksSyncBinding
}
const entries=[
 ['9109e17a-72a7-5f12-9f4f-17d48df55a1e','subscriptionDelete','POST'],
 ['57f49a69-6d0c-5f47-8aff-3442d3faa41b','subscriptionList','GET'],
 ['6716ae6b-4331-5e5b-966a-ec82fe60eaaa','notificationList','GET'],
 ['72f327da-500a-5819-bb65-4b6f0cab7540','subscriptionSave','POST'],
 ['d1754203-b311-5652-8971-818eacbdcfb1','notificationRead','POST'],
] as const
export function isTasksSubscriptionEntry(entry:Entry){
 return common(entry)&&entry.auth==='session'&&!entry.servicePolicy&&entry.credentialKinds?.length===1&&entry.credentialKinds[0]==='cookie'
  &&entries.some(([id,name,method])=>entry.uuid===id&&entry.origin.operationId===name&&entry.method===method)
}
type EventActor=Readonly<{provider:'auth'|'contacts'|'messenger';tenantId:string}>
function invalid():never{throw mokelayError('RUNTIME_CONTEXT_INVALID','Tasks 事件凭证与登记路由不一致。',503)}
export function tasksEventBindings(registry:ServiceRegistry){
 const services=registry.services.filter(s=>s.bindings.includes(tasksSyncBinding))
 const actors=new Map<string,EventActor>()
 let rows:unknown
 try{rows=JSON.parse(process.env.LARK_TASKS_EVENT_SERVICES_JSON??'')}catch{return invalid()}
 if(!Array.isArray(rows)||!rows.length||rows.length!==services.length)return invalid()
 for(const item of rows){
   const service=services.find(s=>s.id===item?.serviceId)
   if(!service||service.bindings.length!==1||service.providers.length||actors.has(service.id)
    ||registry.services.filter(s=>s.id===service.id).length!==1||Object.keys(item).sort().join()!=='provider,serviceId,tenantId'
    ||typeof item.tenantId!=='string'||!/^[1-9]\d{0,18}$/.test(item.tenantId)||BigInt(item.tenantId)>9223372036854775807n
    ||!['auth','contacts','messenger'].includes(item.provider))return invalid()
   actors.set(service.id,Object.freeze({provider:item.provider,tenantId:item.tenantId}))
 }
 return actors
}
export function tasksEventActor(service:ServiceIdentity):EventActor {
 if(service.authentication!=='mtls'||service.binding!==tasksSyncBinding||service.provider||service.providers.length)return invalid()
 return tasksEventBindings(parseServiceRegistry(process.env.LARK_SERVICE_REGISTRY_JSON)).get(service.id)??invalid()
}
const names=(s:string)=>s.split(' ').filter(Boolean).map(n=>'feishu_admin.'+n)
const union=(a:readonly string[]=[],b:string[])=>[...new Set([...a,...b])]
const errors={
 SERVICE_FORBIDDEN:{statusCode:403,message:'服务或租户与权威来源不符。'},
 VERSION_CONFLICT:{statusCode:409,message:'内容已有新版本。'},
 IDEMPOTENCY_CONFLICT:{statusCode:409,message:'事件编号已用于其他内容。'},
 SUBSCRIPTION_STALE:{statusCode:409,message:'订阅任务或领取记录已失效。'},
}
const deny:CapabilityPolicy={blocks:[],modules:[],datasources:{}}
function grant(modules:string[],blocks:string[],read:string,write=''):CapabilityPolicy {
 return {modules,blocks,errors,datasources:{Lark:{read:names(read),write:names(write),functions:names('current_database_time')}}}
}
export function resolveTasksSubscriptionCapabilities(module:string,ctx?:ExecutionContext):CapabilityPolicy|undefined {
 if(!ctx||(ctx.job?.kind!=='tasks.subscription'&&ctx.service?.binding!==tasksSyncBinding))return
 const scope=ctx.databaseScope
 if(ctx.staff||ctx.operator||ctx.protocol||ctx.browser||scope?.staff||scope?.operator||scope?.authFlow||scope?.subject)return deny
 const read=['read','executeFragment','assert','callDbFunction']
 if(ctx.service?.binding===tasksSyncBinding){
   if(ctx.entrypoint!=='http'||ctx.service.authentication!=='mtls'||ctx.job||ctx.principal||scope?.service!=='mtls'||scope.worker)return deny
   if(module==='tasks')return grant(['tasks','organization','contacts','messenger','platformjobs'],[...read,'list','upsert','update','randomId'],
     'task_inbox task_notification task_grant task_item task_list task_subscription task_preference task_policy task_list_item task_assignment task_follower','task_inbox task_notification task_subscription')
   if(module==='organization')return grant([],read,'member tenant')
   if(module==='messenger')return grant([],read,'msg_conversation msg_participant')
   if(module==='contacts')return grant([],read,'ct_directory_policy')
   if(module==='platformjobs')return grant([],['create','randomId'],'','outbox_event')
   return deny
 }
 if(ctx.entrypoint!=='worker'||!ctx.job||(ctx.job.workerRole??'default')!=='default'||ctx.service||scope?.service||scope?.routingTenantId
   ||!scope?.worker||ctx.principal?.memberId||ctx.principal?.accountId||!['prepare','reserve','commit'].includes(ctx.job.phase??''))return deny
 const prepare=ctx.job.phase==='prepare',commit=ctx.job.phase==='commit'
 if(module==='platformjobs')return grant([],commit?[...read,'randomId','upsert']:read,'platform_job',commit?'platform_job':'')
 if(module==='organization')return grant([],read,'member tenant')
 if(module==='messenger')return grant(['messenger'],read,'msg_conversation msg_participant msg_message msg_membership_epoch msg_inbox')
 if(module==='tasks')return grant(['tasks','messenger','platformjobs','organization'],
   [...read,'list',...(prepare?['httpRequest']:commit?['update','upsert','randomId']:['randomId','upsert'])],
   'task_card_delivery task_subscription task_list task_grant task_preference',prepare?'':commit?'task_card_delivery task_subscription task_notification':'task_card_delivery')
 return deny
}
export function augmentTasksSubscriptionCapabilities(module:string,base:CapabilityPolicy,ctx?:ExecutionContext):CapabilityPolicy {
 if(!ctx||ctx.service||ctx.staff||ctx.operator||ctx.job||ctx.protocol||ctx.databaseScope?.authFlow||ctx.databaseScope?.staff
  ||ctx.databaseScope?.service||ctx.databaseScope?.worker||ctx.databaseScope?.operator||ctx.databaseScope?.routingTenantId
  ||!((ctx.entrypoint==='internal'&&!ctx.principal)||(ctx.entrypoint==='http'&&ctx.principal?.credentialKind==='cookie'&&ctx.principal.memberId&&ctx.principal.sessionId)))return base
 const db=base.datasources.Lark
 if(!db)return base
 if(module==='platformjobs')return {...base,blocks:union(base.blocks,['upsert','update','read']),datasources:{...base.datasources,Lark:{
   ...db,read:union(db.read,names('platform_job')),write:union(db.write,names('platform_job'))}}}
 if(module!=='tasks')return base
 const read=names('task_preference task_notification task_subscription task_card_delivery')
 return {...base,blocks:union(base.blocks,['list','delete','upsert']),errors:{...base.errors,...errors},
   datasources:{...base.datasources,Lark:{...db,functions:union(db.functions,names('read_task_notification_target')),
    read:union(db.read,read),write:union(db.write,names('task_notification task_subscription task_card_delivery'))}}}
}


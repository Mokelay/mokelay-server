import type {ApplicationRelease} from 'mokelay-server-core/utils/application-release'
import type {CapabilityPolicy,ExecutionContext} from 'mokelay-server-core/utils/execution-context'

const entries=new Map([
 ['tasks_template_list','templateList'],
 ['tasks_template_preview','templatePreview'],
 ['tasks_template_instantiate','templateInstantiate'],
])
export function isTasksTemplateEntry(entry:ApplicationRelease['http'][number]) {
 const op=entries.get(entry.uuid)
 return !!op && entry.module==='tasks' && entry.origin.operationId===op && entry.transport==='json'
   && entry.path==='/api/lark/'+entry.uuid && entry.method===(op==='templateInstantiate'?'POST':'GET')
   && entry.auth==='session' && entry.credentialKinds?.length===1 && entry.credentialKinds[0]==='cookie'
   && !entry.routing && !entry.staffPolicy && !entry.protocolPolicy && !entry.servicePolicy && !entry.accountContext
}
export function augmentTasksTemplateCapabilities(module:string,base:CapabilityPolicy,context?:ExecutionContext):CapabilityPolicy {
 if(module!=='tasks'||!context||!['http','internal'].includes(context.entrypoint)
   ||context.protocol||context.staff||context.service||context.job||context.operator||context.databaseScope?.worker
   ||context.databaseScope?.authFlow||context.databaseScope?.service||context.databaseScope?.staff||context.databaseScope?.operator
   ||context.databaseScope?.routingTenantId
   ||(context.entrypoint==='http'&&(!context.principal?.memberId||context.principal.credentialKind!=='cookie')))return base
 const source=base.datasources.Lark
 if(!source)return base
 return {...base,datasources:{...base.datasources,Lark:{...source,read:[...new Set([...(source.read??[]),'feishu_admin.task_template'])]}}}
}

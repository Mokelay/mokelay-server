import type { ApplicationRelease } from 'mokelay-server-core/utils/application-release'
import type { CapabilityPolicy,ExecutionContext } from 'mokelay-server-core/utils/execution-context'

type Entry=ApplicationRelease['http'][number]
const entries=[
  ['a7b8596a-7797-543e-a61a-76ba0d723ff1', 'docEventsGet', 'GET', 'GET', '/api/docs/v1/events'],
  ['5d5e48c6-88e8-53a1-8ea4-0dc3a50767b1', 'docContentGet', 'GET', 'GET', '/api/docs/v1/resources/{resource_id}/content'],
  ['dddaf256-bc48-5a96-a3f4-944449557f34', 'docUpdatesGet', 'GET', 'GET', '/api/docs/v1/resources/{resource_id}/updates'],
  ['7b382629-909f-5638-ad3e-abfdd371f1cb', 'docVersionList', 'GET', 'GET', '/api/docs/v1/resources/{resource_id}/versions'],
  ['42401c1f-4af9-5ba3-bf28-152568b93cef', 'docVersionGet', 'GET', 'GET', '/api/docs/v1/resources/{resource_id}/versions/{version_id}'],
  ['19c53eae-8b98-5450-97c9-7404439469f5', 'docTicketCreate', 'POST', 'POST', '/api/docs/v1/resources/{resource_id}/realtime-ticket'],
  ['7805da71-3740-5755-b29d-6ac9446b8fde', 'docSync', 'POST', 'POST', '/api/docs/v1/resources/{resource_id}/sync'],
  ['fb30ceeb-8ad1-54aa-a08f-fc8455373970', 'docUpdateAppend', 'POST', 'POST', '/api/docs/v1/resources/{resource_id}/updates'],
  ['56d385be-5e65-5b36-baab-d649a76b6e39', 'docVersionCreate', 'POST', 'POST', '/api/docs/v1/resources/{resource_id}/versions'],
  ['9aa30f58-03e0-5071-9ef3-ffdf23f9b390', 'docVersionRestore', 'POST', 'POST', '/api/docs/v1/resources/{resource_id}/versions/{version_id}/restore'],
] as const
export function isDocsContentEntry(e:Entry) {
  return e.module==='docs'&&e.path==='/api/lark/'+e.uuid&&e.auth==='session'&&e.transport==='json'
    &&!e.routing&&!e.staffPolicy&&!e.servicePolicy&&!e.accountContext&&!e.protocolPolicy
    &&e.credentialKinds?.length===1&&e.credentialKinds[0]==='cookie'
    &&entries.some(([uuid,operationId,verb,method,path])=>uuid===e.uuid&&operationId===e.origin.operationId
       &&verb===e.method&&method===e.origin.method&&path===e.origin.path)
}
const union=(a:readonly string[]=[],b:readonly string[]=[])=>[...new Set([...a,...b])]
const names=(s:string)=>s.split(' ').filter(Boolean).map(n=>'feishu_admin.'+n)
const errors={
  RESOURCE_UNAVAILABLE:{statusCode:404,message:'文档不可用。'},
  FORBIDDEN:{statusCode:403,message:'没有权限查看或修改此正文。'},
  CONTENT_INVALID:{statusCode:422,message:'内容或引用无效。'},
  CONTENT_TOO_LARGE:{statusCode:413,message:'正文超出处理预算。'},
  EPOCH_MISMATCH:{statusCode:409,message:'编辑版本已切换，请先重新同步。'},
  SYNC_REQUIRED:{statusCode:410,message:'补拉窗口已过，请同步完整状态。'},
  TICKET_INVALID:{statusCode:401,message:'实时连接票据已失效。'},
}
export function augmentDocsContentCapabilities(module:string,base:CapabilityPolicy,ctx?:ExecutionContext):CapabilityPolicy {
  if(module==='files'&&ctx?.entrypoint==='http'&&ctx.principal?.credentialKind==='cookie'&&ctx.principal.memberId&&ctx.principal.sessionId)
    return {...base,errors:{...errors,...base.errors}}
  if(module==='files'&&ctx?.entrypoint==='internal'&&!ctx.principal)return {...base,errors:{...errors,...base.errors}}
  if(module!=='docs'||!ctx||ctx.service||ctx.staff||ctx.operator||ctx.job||ctx.protocol
    ||ctx.databaseScope?.authFlow||ctx.databaseScope?.staff||ctx.databaseScope?.service||ctx.databaseScope?.worker
    ||ctx.databaseScope?.operator||ctx.databaseScope?.routingTenantId
    ||!((ctx.entrypoint==='internal'&&!ctx.principal)||(['http','websocket'].includes(ctx.entrypoint)&&ctx.principal?.credentialKind==='cookie'&&ctx.principal.memberId&&ctx.principal.sessionId)))return base
  const scope=base.writeScopes?.docs__files_owner_subject,db=base.datasources.Lark
  const extra=names('doc_content doc_update doc_version doc_file_binding doc_comment_thread')
  const writes=names('doc_ticket doc_event doc_policy doc_resource audit_event outbox_event')
  const functions=names('current_database_time read_docs_content_actor'+(ctx.entrypoint==='internal'?' read_docs_ticket_target':''))
  const blocks=['page','read','assert','create','update','randomId','list','executeFragment','callDbFunction']
  const leaves=['snapshot','named','known_version','append','versions','version','updates','restore','ticket','consume','watermark'].map(x=>'docs__content_'+x)
  leaves.push('docs__mention_subject_target')
  const largeJsonContracts=union(base.largeJsonContracts,[
    ...entries.filter(e=>['docContentGet','docUpdatesGet','docSync','docVersionGet','docVersionRestore'].includes(e[1])).map(e=>e[0]),
    ...['doc_content_get','doc_updates_get','doc_sync','doc_version_get','doc_version_restore',
        'content_snapshot','content_updates','content_merge','content_difference','content_reencode',
        'content_restore','content_version','content_reset','content_delta_page'].map(x=>'docs__'+x)])
  return {...base,largeJsonContracts,errors:{...errors,...base.errors},blocks:union(base.blocks,blocks),
    datasources:{...base.datasources,Lark:{...db,read:union(db?.read,extra),write:union(db?.write,extra),
      functions:union(db?.functions,functions)}},
    writeScopes:{...base.writeScopes,...(scope?{docs__files_owner_subject:{
      ...scope,blocks:union(scope.blocks,blocks),fragments:union(scope.fragments,leaves),
      datasources:{...scope.datasources,Lark:{...scope.datasources.Lark,
        read:union(scope.datasources.Lark?.read,[...extra,...writes,'feishu_admin.member']),write:union(scope.datasources.Lark?.write,[...extra,...writes]),
        functions:union(scope.datasources.Lark?.functions,functions)}}}}:{})}}
}

const deny:CapabilityPolicy={blocks:[],modules:[],datasources:{}}
export function resolveDocsCompactCapabilities(module:string,ctx?:ExecutionContext):CapabilityPolicy|undefined {
 if(!ctx||ctx.job?.kind!=='docs.compact')return
 const d=ctx.databaseScope
 if(ctx.entrypoint!=='worker'||ctx.job.phase!=='commit'||(ctx.job.workerRole??'default')!=='default'||!d?.worker||
   d.staff||d.authFlow||d.operator||d.subject||d.service||d.routingTenantId||ctx.browser||ctx.operator||
   ctx.staff||ctx.service||ctx.protocol||ctx.principal?.accountId||ctx.principal?.memberId||
   (!ctx.principal?.tenantId&&ctx.job.owner!=='preflight'))return deny
 const runtimeErrors={...errors,DOC_JOB_INVALID:{statusCode:409,message:'文档任务领取无效。'}}
 const common=['assert','read','callDbFunction','randomId']
 const functions=names('current_database_time')
 if(module==='platformjobs')return {modules:[],errors:runtimeErrors,blocks:[...common,'upsert'],
   datasources:{Lark:{read:names('platform_job'),write:names('platform_job'),functions}}}
 if(module==='files')return {modules:[],errors:runtimeErrors,blocks:[...common,'create'],
   datasources:{Lark:{read:names('file_reference stored_object'),write:names('file_reference stored_object'),functions}}}
 if(module!=='docs')return deny
 return {modules:['docs','platformjobs','files'],errors:runtimeErrors,blocks:[...common,'list','executeFragment','create','delete'],
   largeJsonContracts:['docs__version_pin','docs__auto_version_pin'],
   datasources:{Lark:{read:names('doc_resource doc_content doc_version doc_update doc_file_binding'),functions,
      write:names('doc_resource doc_content doc_version doc_update doc_file_binding')}}}
}


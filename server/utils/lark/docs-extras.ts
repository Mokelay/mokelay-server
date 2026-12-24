import type { ApplicationRelease } from 'mokelay-server-core/utils/application-release'
import type { CapabilityPolicy,ExecutionContext } from 'mokelay-server-core/utils/execution-context'

type Entry=ApplicationRelease['http'][number]
const entries=[
  ['docs_doc_file_unbind', 'docFileUnbind', 'POST', 'DELETE', '/api/docs/v1/resources/{resource_id}/files/{binding_id}'],
  ['docs_doc_card_resolve', 'docCardResolve', 'GET', 'GET', '/api/docs/v1/cards/{resource_id}'],
  ['docs_doc_job_get', 'docJobGet', 'GET', 'GET', '/api/docs/v1/jobs/{job_id}'],
  ['docs_doc_export_download', 'docExportDownload', 'GET', 'GET', '/api/docs/v1/jobs/{job_id}/content'],
  ['docs_doc_notification_list', 'docNotificationList', 'GET', 'GET', '/api/docs/v1/notifications'],
  ['docs_doc_file_version_list', 'docFileVersionList', 'GET', 'GET', '/api/docs/v1/resources/{resource_id}/file-versions'],
  ['docs_doc_search', 'docSearch', 'GET', 'GET', '/api/docs/v1/search'],
  ['docs_doc_storage_get', 'docStorageGet', 'GET', 'GET', '/api/docs/v1/storage'],
  ['docs_doc_template_list', 'docTemplateList', 'GET', 'GET', '/api/docs/v1/templates'],
  ['docs_doc_job_retry', 'docJobRetry', 'POST', 'POST', '/api/docs/v1/jobs/{job_id}/retry'],
  ['docs_doc_export_create', 'docExportCreate', 'POST', 'POST', '/api/docs/v1/resources/{resource_id}/exports'],
  ['docs_doc_file_version_create', 'docFileVersionCreate', 'POST', 'POST', '/api/docs/v1/resources/{resource_id}/file-versions'],
  ['docs_doc_file_version_restore', 'docFileVersionRestore', 'POST', 'POST', '/api/docs/v1/resources/{resource_id}/file-versions/{binding_id}/restore'],
  ['docs_doc_file_bind', 'docFileBind', 'POST', 'POST', '/api/docs/v1/resources/{resource_id}/files'],
  ['docs_doc_import_create', 'docImportCreate', 'POST', 'POST', '/api/docs/v1/resources/{resource_id}/imports'],
  ['docs_doc_template_create', 'docTemplateCreate', 'POST', 'POST', '/api/docs/v1/resources/{resource_id}/templates'],
  ['docs_doc_template_use', 'docTemplateUse', 'POST', 'POST', '/api/docs/v1/templates/{template_id}/use'],
  ['docs_doc_notification_read', 'docNotificationRead', 'POST', 'PUT', '/api/docs/v1/notifications/{notification_id}/read'],
] as const
export const docsExportBinding={ uuid:'docs_doc_export_download', operationId:'docExportDownload', method:'GET', fields:['job_id'] } as const
function registered(e:Entry) {
 return e.module==='docs'&&e.path==='/api/lark/'+e.uuid&&e.auth==='session'
    &&!e.routing&&!e.staffPolicy&&!e.servicePolicy&&!e.accountContext
    &&e.credentialKinds?.length===1&&e.credentialKinds[0]==='cookie'
    &&entries.some(([uuid,operationId,verb,method,path])=>uuid===e.uuid&&operationId===e.origin.operationId
       &&verb===e.method&&method===e.origin.method&&path===e.origin.path)
}
export function isDocsExtrasEntry(e:Entry) {
 return registered(e)&&e.uuid!==docsExportBinding.uuid&&e.transport==='json'&&!e.protocolPolicy
}
export function isDocsExportEntry(e:Entry) {
 return registered(e)&&e.uuid===docsExportBinding.uuid&&e.transport==='protocol'&&e.protocolPolicy==='files.download'
}
const union=(a:readonly string[]=[],b:readonly string[]=[])=>[...new Set([...a,...b])]
const names=(s:string)=>s.split(' ').filter(Boolean).map(n=>'feishu_admin.'+n)
const errors={
  POLICY_UNAVAILABLE:{statusCode:409,message:'文档策略暂不可用。'},
  FILE_UNAVAILABLE:{statusCode:404,message:'文档对象不可用。'},
  FILE_SCAN_OBSOLETE:{statusCode:409,message:'扫描结果已失效。'},
  IDEMPOTENCY_CONFLICT:{statusCode:409,message:'该幂等键已用于其他请求。'},
  QUOTA_EXCEEDED:{statusCode:409,message:'文件字节数超过当前配额。'},
  QUOTA_RULE_AMBIGUOUS:{statusCode:409,message:'可用配额规则存在同优先级冲突。'},
  UPLOAD_EXPIRED:{statusCode:410,message:'上传已过期。'},
  ACCOUNT_OUTSIDE_PROOF:{statusCode:403,message:'文件属主不在当前范围。'},
  JOB_NOT_READY:{statusCode:409,message:'任务不处于允许的状态。'},
  RESOURCE_UNAVAILABLE:{statusCode:404,message:'资源已不可用。'},
  REFERENCE_IN_USE:{statusCode:409,message:'当前内容或历史版本仍在使用该引用。'},
  FILE_NOT_READY:{statusCode:409,message:'文件未通过扫描或就绪检查。'},
  FILE_INVALID:{statusCode:422,message:'文件与文档目标不匹配。'},
  VERSION_CONFLICT:{statusCode:409,message:'资源已发生改变。'},
  FORBIDDEN:{statusCode:403,message:'当前成员无权执行此操作。'},
  VALIDATION:{statusCode:422,message:'请检查请求参数。'},
}
export function augmentDocsExtrasCapabilities(module:string,base:CapabilityPolicy,ctx?:ExecutionContext):CapabilityPolicy {
 if(!ctx||ctx.service||ctx.staff||ctx.operator||ctx.job||ctx.protocol&&ctx.protocol.binding!=='files.download'
  ||ctx.databaseScope?.authFlow||ctx.databaseScope?.staff||ctx.databaseScope?.service||ctx.databaseScope?.worker
  ||ctx.databaseScope?.operator||ctx.databaseScope?.routingTenantId
  ||!((ctx.entrypoint==='internal'&&!ctx.principal)||(['http','websocket'].includes(ctx.entrypoint)&&ctx.principal?.credentialKind==='cookie'&&ctx.principal.memberId&&ctx.principal.sessionId)))return base
 if(ctx.entrypoint==='websocket'){
   const scope=base.writeScopes?.docs__files_owner_subject
   if(module!=='docs'||!scope||ctx.protocol)return base
   return {...base,writeScopes:{...base.writeScopes,docs__files_owner_subject:{...scope,
     blocks:union(scope.blocks,['upsert','randomId']),fragments:union(scope.fragments,['docs__index_schedule_subject']),
     datasources:{...scope.datasources,Lark:{...scope.datasources.Lark,
       read:union(scope.datasources.Lark?.read,names('doc_event')),write:union(scope.datasources.Lark?.write,names('platform_job'))}}}}}
 }
 const db=base.datasources.Lark
 if(module==='files')return {...base,errors:{...errors,...base.errors}}
 if(module!=='docs')return base
 const scope=base.writeScopes?.docs__files_owner_subject
 const read=names('doc_file_binding doc_content doc_version doc_notification doc_event doc_template doc_job doc_search')
 const write=names('doc_file_binding doc_content doc_version doc_notification doc_template doc_job')
 return {...base,blocks:union(base.blocks,['list','upsert','callDbFunction']),modules:union(base.modules,['files','platformadministration']),
   errors:{...errors,...base.errors},datasources:{...base.datasources,Lark:{...db,functions:union(db?.functions,names('current_database_time read_docs_relation_target')),
    read:union(db?.read,read),write:union(db?.write,write)}},
   writeScopes:{...base.writeScopes,...(scope?{docs__files_owner_subject:{
      ...scope,blocks:union(scope.blocks,['create','randomId','update','list','upsert']),
      fragments:union(scope.fragments,['docs__file_save','docs__file_remove','docs__file_view','docs__index_schedule_subject','files__docs_candidate']),
      datasources:{...scope.datasources,Lark:{...scope.datasources.Lark,
        read:union(scope.datasources.Lark?.read,names('file_upload doc_content doc_event quota_rule quota_reservation')),
        write:union(scope.datasources.Lark?.write,names('file_upload doc_content doc_event quota_rule quota_reservation doc_policy audit_event outbox_event platform_job'))}}
   }}:{})}}
}

const deny:CapabilityPolicy={blocks:[],modules:[],datasources:{}}
function grant(modules:string[],blocks:string[],read:string,write='',extra=''):CapabilityPolicy {
 return {modules,blocks,errors:{...errors,DOC_JOB_INVALID:{statusCode:409,message:'文档任务领取或事件已无效。'}},
   datasources:{Lark:{read:names(read),write:names(write),functions:names('current_database_time '+extra)}}}
}
export function resolveDocsExtrasCapabilities(module:string,ctx?:ExecutionContext):CapabilityPolicy|undefined {
 if(!ctx||!ctx.job||!['docs.notify','docs.search','docs.import','docs.export'].includes(ctx.job.kind))return
 const scope=ctx.databaseScope
 if(ctx.staff||ctx.operator||ctx.protocol||ctx.browser||ctx.service||scope?.staff||scope?.operator||scope?.authFlow||scope?.subject
   ||scope?.service||scope?.routingTenantId||!scope?.worker||ctx.principal?.accountId||ctx.principal?.memberId
   ||(ctx.job.workerRole??'default')!=='default'||ctx.entrypoint!=='worker')return deny
 const read=['read','executeFragment','assert','callDbFunction','list','page']
 if(!ctx.principal?.tenantId&&ctx.job.owner!=='preflight')return deny
 if(ctx.job.kind==='docs.export'||ctx.job.kind==='docs.import'){
   const out=ctx.job.kind==='docs.export'
   if(ctx.job.phase==='prepare'){
     if(module==='platformjobs')return grant([],read,'platform_job')
     if(module==='organization')return grant([],['read'],'member')
     if(module==='docs')return grant(['docs','files','platformjobs','organization'],[...read,'httpRequest'],
       'doc_resource doc_job '+(out?'doc_version doc_acl doc_space_member':'doc_content'))
     if(module==='files')return out?grant([],['read','assert','httpRequest'],'stored_object managed_resource'):grant([],['read'],'stored_object')
     return deny
   }
   if(ctx.job.phase!=='commit')return deny
   const writes=[...read,'create','randomId','update']
   if(module==='docs'){
      const tables='doc_event doc_job doc_resource doc_policy '+(out?'doc_version':'doc_content')
      return grant(['audit','docs','files','platformjobs'],writes,tables,tables+(out?' doc_file_binding':''))
   }
   if(module==='platformjobs')return grant([],[...read,'create','randomId','upsert'],'platform_job','outbox_event platform_job')
   if(module==='audit')return grant([],['create'],'','audit_event')
   if(module==='files')return out?grant(['files','platformadministration'],writes,'stored_object managed_resource','stored_object managed_resource file_reference'):grant([],['read'],'stored_object')
   if(module==='platformadministration'&&out)return grant(['files','organization','platformadministration'],[...writes,'aggregate'],
       'file_reference file_upload managed_resource member quota_reservation quota_rule stored_object','managed_resource quota_reservation quota_rule')
   if(module==='organization'&&out)return grant(['organization'],[...read,'treeQuery'],'department member member_department scope_department scope_group scope_member scope_set tenant user_group user_group_member','tenant')
   return deny
 }
 if(module==='platformjobs')return grant(['platformjobs'],read,'platform_job')
 if(ctx.job.phase!=='commit')return deny
 if(ctx.job.kind==='docs.notify'&&module==='organization')return grant(['organization'],read,'member tenant')
 if(module!=='docs')return deny
 if(ctx.job.kind==='docs.notify')return grant(['docs','platformjobs','organization'],[...read,'upsert','randomId','treeQuery'],
    'doc_resource doc_space doc_acl doc_space_member doc_notification doc_event doc_personal doc_mention doc_comment',
    'doc_resource doc_notification')
 if(ctx.job.kind==='docs.search')return grant(['docs','platformjobs'],[...read,'update','create','delete','randomId'],
    'doc_event doc_resource doc_content doc_search','doc_resource doc_content doc_search')
 return deny
}

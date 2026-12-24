import type { ApplicationRelease } from 'mokelay-server-core/utils/application-release'
import type { CapabilityPolicy,ExecutionContext } from 'mokelay-server-core/utils/execution-context'

type Entry=ApplicationRelease['http'][number]
const entries=[
  ['docs_doc_space_member_delete','docSpaceMemberDelete','POST','DELETE','/api/docs/v1/spaces/{space_id}/members/{member_id}'],
  ['docs_doc_space_member_upsert','docSpaceMemberUpsert','POST','PUT','/api/docs/v1/spaces/{space_id}/members/{member_id}'],
  ['docs_doc_list','docList','GET','GET','/api/docs/v1/resources'],
  ['docs_doc_get','docGet','GET','GET','/api/docs/v1/resources/{resource_id}'],
  ['docs_doc_space_list','docSpaceList','GET','GET','/api/docs/v1/spaces'],
  ['docs_doc_tree','docTree','GET','GET','/api/docs/v1/spaces/{space_id}/tree'],
  ['docs_doc_trash_list','docTrashList','GET','GET','/api/docs/v1/trash'],
  ['docs_doc_rename','docRename','POST','PATCH','/api/docs/v1/resources/{resource_id}'],
  ['docs_doc_space_update','docSpaceUpdate','POST','PATCH','/api/docs/v1/spaces/{space_id}'],
  ['docs_doc_move_commit','docMoveCommit','POST','POST','/api/docs/v1/moves/commit'],
  ['docs_doc_move_preview','docMovePreview','POST','POST','/api/docs/v1/moves/preview'],
  ['docs_doc_create','docCreate','POST','POST','/api/docs/v1/resources'],
  ['docs_doc_copy','docCopy','POST','POST','/api/docs/v1/resources/{resource_id}/copies'],
  ['docs_doc_purge','docPurge','POST','POST','/api/docs/v1/resources/{resource_id}/purge'],
  ['docs_doc_restore','docRestore','POST','POST','/api/docs/v1/resources/{resource_id}/restore'],
  ['docs_doc_shortcut_create','docShortcutCreate','POST','POST','/api/docs/v1/resources/{resource_id}/shortcuts'],
  ['docs_doc_transfer_create','docTransferCreate','POST','POST','/api/docs/v1/resources/{resource_id}/transfers'],
  ['docs_doc_transfer_decide','docTransferDecide','POST','POST','/api/docs/v1/resources/{resource_id}/transfers/{transfer_id}/decision'],
  ['docs_doc_trash','docTrash','POST','POST','/api/docs/v1/resources/{resource_id}/trash'],
  ['docs_doc_visit','docVisit','POST','POST','/api/docs/v1/resources/{resource_id}/visit'],
  ['docs_doc_space_create','docSpaceCreate','POST','POST','/api/docs/v1/spaces'],
  ['docs_doc_favorite_set','docFavoriteSet','POST','PUT','/api/docs/v1/resources/{resource_id}/favorite'],
  ['docs_doc_watch_set','docWatchSet','POST','PUT','/api/docs/v1/resources/{resource_id}/watch'],
] as const
export function isDocsResourceEntry(e:Entry) {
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
  FORBIDDEN:{statusCode:403,message:'当前成员无权执行此操作。'},
  VALIDATION:{statusCode:422,message:'请检查文档参数。'},
  VERSION_CONFLICT:{statusCode:409,message:'文档或空间版本已变化。'},
  TITLE_INVALID:{statusCode:422,message:'标题为空或长度超限。'},
  TREE_CYCLE:{statusCode:409,message:'不能将资源移至自身或后代。'},
  TREE_DEPTH_LIMIT:{statusCode:422,message:'资源路径最多 20 层。'},
  PREVIEW_STALE:{statusCode:409,message:'移动预览已失效。'},
  RESTORE_TARGET_REQUIRED:{statusCode:409,message:'原目录不可用，请选择还原位置。'},
  TRANSFER_STALE:{statusCode:409,message:'所有权交接已失效。'},
  RETENTION_HELD:{statusCode:409,message:'资源正在保留期内。'},
  EXTERNAL_ROLE_FORBIDDEN:{statusCode:403,message:'不能向外部协作者授予管理权限。'},
  COPY_FORBIDDEN:{statusCode:403,message:'资源不允许复制。'},
}
export function augmentDocsResourceCapabilities(module:string,base:CapabilityPolicy,ctx?:ExecutionContext):CapabilityPolicy {
  if(!ctx||ctx.service||ctx.staff||ctx.operator||ctx.job||ctx.protocol
    ||ctx.databaseScope?.authFlow||ctx.databaseScope?.staff||ctx.databaseScope?.service||ctx.databaseScope?.worker
    ||ctx.databaseScope?.operator||ctx.databaseScope?.routingTenantId
    ||!((ctx.entrypoint==='internal'&&!ctx.principal)||(ctx.entrypoint==='http'&&ctx.principal?.credentialKind==='cookie'&&ctx.principal.memberId&&ctx.principal.sessionId)))return base
  const db=base.datasources.Lark
  if(module==='audit')return {...base,blocks:union(base.blocks,['page']),
    datasources:{...base.datasources,Lark:{...db,read:union(db?.read,names('audit_event'))}}}
  if(module==='files')return {...base,errors:{...errors,...base.errors},datasources:{...base.datasources,Lark:{...db,
    read:union(db?.read,names('managed_resource retention_hold')),write:union(db?.write,names('managed_resource'))}}}
  if(module==='platformjobs')return {...base,errors:{...errors,...base.errors},
    blocks:union(base.blocks,['callDbFunction','create','read','assert','randomId']),
    datasources:{...base.datasources,Lark:{...db,read:union(db?.read,names('platform_job')),write:union(db?.write,names('platform_job')),
      functions:union(db?.functions,names('current_database_time'))}}}
  if(module==='organization'||module==='auth'||module==='contacts')return {...base,errors:{...errors,...base.errors}}
  if(module!=='docs')return base
  const scope=base.writeScopes?.docs__files_owner_subject
  const route=base.readScopes?.docs__files_owner_subject
  const extra=names('doc_content doc_job doc_search doc_file_binding')
  const scopeRead=names('member doc_resource doc_space doc_policy doc_personal doc_event managed_resource')
  const scopeWrite=names('doc_resource doc_space doc_policy doc_personal doc_event managed_resource audit_event outbox_event')
  const procedures=names('read_docs_visible_resources read_docs_visible_spaces read_docs_space_route read_docs_space_member current_database_time')
  return {...base,errors:{...errors,...base.errors},blocks:union(base.blocks,['treeQuery','upsert','list','callDbFunction','secretCrypto']),
    modules:union(base.modules,['files','audit','organization','platformjobs','auth','contacts']),
    datasources:{...base.datasources,Lark:{...db,read:union(db?.read,extra),write:union(db?.write,extra),functions:union(db?.functions,procedures)}},
    readScopes:{...base.readScopes,...(route?{docs__files_owner_subject:{...route,fragments:union(route.fragments,['docs__trash_plan'])}}:{}),docs__space_subject:{fragments:['docs__space_read'],blocks:['read','assert','executeFragment'],
        datasources:{Lark:{read:names('doc_space')}}}},
    writeScopes:{...base.writeScopes,...(scope?{docs__files_owner_subject:{
      ...scope,blocks:union(scope.blocks,['create','randomId','update','upsert','list','delete']),
      fragments:union(scope.fragments,['docs__trash_snapshot','docs__trash_details','docs__resource_profile','docs__resource_rename','docs__personal_update','docs__resource_tree_path','docs__resource_visited']),
      datasources:{...scope.datasources,Lark:{...scope.datasources.Lark,
         read:union(scope.datasources.Lark?.read,scopeRead),write:union(scope.datasources.Lark?.write,scopeWrite)}}}}:{})}}
}
const deny:CapabilityPolicy={blocks:[],modules:[],datasources:{}}
export function resolveDocsPurgeCapabilities(module:string,ctx?:ExecutionContext):CapabilityPolicy|undefined {
  if(ctx?.job?.kind!=='docs.purge')return
  if(ctx.entrypoint!=='worker'||ctx.service||ctx.staff||ctx.operator||ctx.protocol||ctx.browser
     ||ctx.job.phase!=='commit'||(ctx.job.workerRole??'default')!=='default'||!ctx.databaseScope?.worker
     ||ctx.principal?.memberId||ctx.principal?.accountId)return deny
  const functions=names('current_database_time')
  if(!ctx.principal?.tenantId&&ctx.job.owner!=='preflight'||ctx.databaseScope.authFlow||ctx.databaseScope.routingTenantId
     ||ctx.databaseScope.subject||ctx.databaseScope.staff||ctx.databaseScope.operator||ctx.databaseScope.service)return deny
  if(module==='platformjobs')return {modules:[],blocks:['read','assert','callDbFunction'],errors,
       datasources:{Lark:{read:names('platform_job'),write:[],functions}}}
  if(module==='files')return {modules:['files'],blocks:['executeFragment','read','assert','callDbFunction','update'],errors,
       datasources:{Lark:{read:names('managed_resource retention_hold file_reference'),write:names('managed_resource file_reference'),functions}}}
  const tables=names('doc_resource doc_job doc_comment doc_mention doc_comment_thread doc_share_link doc_link_session doc_personal doc_notification doc_transfer doc_access_request doc_acl doc_ticket doc_file_binding doc_search doc_update doc_content doc_version doc_template')
  if(module==='docs')return {modules:['docs','platformjobs','files'],blocks:['read','assert','callDbFunction','executeFragment','list','treeQuery','update','delete'],errors,
       datasources:{Lark:{read:tables,write:tables,functions}}}
  return deny
}

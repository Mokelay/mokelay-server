import type { ApplicationRelease } from 'mokelay-server-core/utils/application-release'
import type { CapabilityPolicy,ExecutionContext } from 'mokelay-server-core/utils/execution-context'

type Entry=ApplicationRelease['http'][number]
const entries=[
  ['11bc2ba8-da1b-5696-977f-9aefda2a3a8d','docSpaceMemberDelete','POST','DELETE','/api/docs/v1/spaces/{space_id}/members/{member_id}'],
  ['d243c6e1-2f26-5197-9cd1-02b9e2321d72','docSpaceMemberUpsert','POST','PUT','/api/docs/v1/spaces/{space_id}/members/{member_id}'],
  ['1161548a-5159-5246-b199-65bc88bd0667','docList','GET','GET','/api/docs/v1/resources'],
  ['8ff13876-e1fc-5e0d-b3b2-c2728d79cde0','docGet','GET','GET','/api/docs/v1/resources/{resource_id}'],
  ['88697dd0-acdc-59e1-ac7d-8be0731ee12a','docSpaceList','GET','GET','/api/docs/v1/spaces'],
  ['4ea27315-9106-5c15-9587-fe057731eabd','docTree','GET','GET','/api/docs/v1/spaces/{space_id}/tree'],
  ['323e1687-b32e-551b-b425-6d84eb9b3a93','docTrashList','GET','GET','/api/docs/v1/trash'],
  ['e1eb8c1a-1869-5cbd-822e-70c2c7021322','docRename','POST','PATCH','/api/docs/v1/resources/{resource_id}'],
  ['20d2f33c-5614-5009-857c-17cc35d09bde','docSpaceUpdate','POST','PATCH','/api/docs/v1/spaces/{space_id}'],
  ['9d86cf50-14d3-5beb-bf1c-0f20c5a365e9','docMoveCommit','POST','POST','/api/docs/v1/moves/commit'],
  ['f91eed45-e9aa-5935-ab5a-ac72db3eaacd','docMovePreview','POST','POST','/api/docs/v1/moves/preview'],
  ['a9685cd2-8129-5b71-912a-af7ea2e4798c','docCreate','POST','POST','/api/docs/v1/resources'],
  ['3236ad2f-aada-53b5-8de6-d47043fa6a6f','docCopy','POST','POST','/api/docs/v1/resources/{resource_id}/copies'],
  ['00595014-e834-55ea-90ee-5f090e209bfd','docPurge','POST','POST','/api/docs/v1/resources/{resource_id}/purge'],
  ['0d67507a-357a-5f70-b81f-017ce11b7025','docRestore','POST','POST','/api/docs/v1/resources/{resource_id}/restore'],
  ['7d19016c-783b-5401-b2a8-20dca426bffd','docShortcutCreate','POST','POST','/api/docs/v1/resources/{resource_id}/shortcuts'],
  ['55aa4b24-2880-555f-a380-d5a9659cab8a','docTransferCreate','POST','POST','/api/docs/v1/resources/{resource_id}/transfers'],
  ['89304fe3-17bb-579e-93ef-ed0ddad176d3','docTransferDecide','POST','POST','/api/docs/v1/resources/{resource_id}/transfers/{transfer_id}/decision'],
  ['30cdd71c-eeab-5594-a1ef-31a0878037ca','docTrash','POST','POST','/api/docs/v1/resources/{resource_id}/trash'],
  ['4dda3bb1-55c6-5372-a9dd-46508e9c916b','docVisit','POST','POST','/api/docs/v1/resources/{resource_id}/visit'],
  ['db635a74-2305-57f0-8430-192cf8f19f5f','docSpaceCreate','POST','POST','/api/docs/v1/spaces'],
  ['23663127-c57e-5bc1-a0b3-e1f99380c024','docFavoriteSet','POST','PUT','/api/docs/v1/resources/{resource_id}/favorite'],
  ['fb6d4c30-e9fc-593b-851c-317068b379a7','docWatchSet','POST','PUT','/api/docs/v1/resources/{resource_id}/watch'],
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

import type { CapabilityPolicy,ExecutionContext } from 'mokelay-server-core/utils/execution-context'
import type { ApplicationRelease } from 'mokelay-server-core/utils/application-release'
const entries=[
  ['docs_doc_comment_delete', 'docCommentDelete', 'POST', 'DELETE', '/api/docs/v1/resources/{resource_id}/comments/{comment_id}'],
  ['docs_doc_grant_delete', 'docGrantDelete', 'POST', 'DELETE', '/api/docs/v1/resources/{resource_id}/grants/{grant_id}'],
  ['docs_doc_audit_list', 'docAuditList', 'GET', 'GET', '/api/docs/v1/audit'],
  ['docs_doc_capabilities', 'docCapabilities', 'GET', 'GET', '/api/docs/v1/capabilities'],
  ['docs_doc_tenant_policy_get', 'docTenantPolicyGet', 'GET', 'GET', '/api/docs/v1/policy'],
  ['docs_doc_access_list', 'docAccessList', 'GET', 'GET', '/api/docs/v1/resources/{resource_id}/access-requests'],
  ['docs_doc_permission_get', 'docPermissionGet', 'GET', 'GET', '/api/docs/v1/resources/{resource_id}/permissions'],
  ['docs_doc_thread_list', 'docThreadList', 'GET', 'GET', '/api/docs/v1/resources/{resource_id}/threads'],
  ['docs_doc_tenant_policy_update', 'docTenantPolicyUpdate', 'POST', 'PATCH', '/api/docs/v1/policy'],
  ['docs_doc_policy_update', 'docPolicyUpdate', 'POST', 'PATCH', '/api/docs/v1/resources/{resource_id}/policy'],
  ['docs_doc_thread_state', 'docThreadState', 'POST', 'PATCH', '/api/docs/v1/resources/{resource_id}/threads/{thread_id}'],
  ['docs_doc_access_request', 'docAccessRequest', 'POST', 'POST', '/api/docs/v1/resources/{resource_id}/access-requests'],
  ['docs_doc_access_decide', 'docAccessDecide', 'POST', 'POST', '/api/docs/v1/resources/{resource_id}/access-requests/{request_id}/decision'],
  ['docs_doc_thread_create', 'docThreadCreate', 'POST', 'POST', '/api/docs/v1/resources/{resource_id}/threads'],
  ['docs_doc_comment_reply', 'docCommentReply', 'POST', 'POST', '/api/docs/v1/resources/{resource_id}/threads/{thread_id}/comments'],
  ['docs_doc_grant_upsert', 'docGrantUpsert', 'POST', 'PUT', '/api/docs/v1/resources/{resource_id}/grants'],
] as const
export function isDocsBaseEntry(e:ApplicationRelease['http'][number]){
  return e.module==='docs'&&e.path==='/api/lark/'+e.uuid&&e.auth==='session'&&!e.routing&&!e.staffPolicy&&!e.servicePolicy&&!e.accountContext
    &&e.transport==='json'&&!e.protocolPolicy&&e.credentialKinds?.length===1&&e.credentialKinds[0]==='cookie'
    &&entries.some(([id,name,method,original,path])=>e.uuid===id&&e.origin.operationId===name&&e.method===method&&e.origin.method===original&&e.origin.path===path)
}
const union=(a:readonly string[]=[],b:readonly string[]=[])=>[...new Set([...a,...b])]
const names=(v:string)=>v.split(' ').map(n=>'feishu_admin.'+n)
export function augmentDocsBaseCapabilities(module:string,base:CapabilityPolicy,ctx?:ExecutionContext):CapabilityPolicy {
  if(module!=='docs'||!ctx||ctx.job||ctx.operator||ctx.staff||ctx.service||ctx.protocol&&ctx.protocol.binding!=='files.download'
    ||ctx.databaseScope?.authFlow||ctx.databaseScope?.routingTenantId||ctx.databaseScope?.worker||ctx.databaseScope?.service
    ||ctx.databaseScope?.staff||ctx.databaseScope?.operator||!(ctx.entrypoint==='internal'&&!ctx.principal
      ||['http','websocket'].includes(ctx.entrypoint)&&ctx.principal?.credentialKind==='cookie'&&ctx.principal.memberId&&ctx.principal.sessionId))return base
  const src=base.datasources.Lark,scope=base.writeScopes?.docs__files_owner_subject
  const discussions=names('doc_comment_thread doc_comment doc_mention')
  const extra=[...names('doc_idempotency'),...discussions]
  return {...base,errors:{...base.errors,
    RESOURCE_UNAVAILABLE:{statusCode:404,message:'文档不可用。'},
    REQUEST_STALE:{statusCode:409,message:'访问申请已过期或已处理。'},
    EXTERNAL_ROLE_FORBIDDEN:{statusCode:422,message:'外部协作者不能成为管理员。'},
    POLICY_UNAVAILABLE:{statusCode:503,message:'暂时无法验证文档权限。'},
    IDEMPOTENCY_CONFLICT:{statusCode:409,message:'该幂等键已用于其他请求。'},
    CURSOR_STALE:{statusCode:409,message:'访问权限或查询条件已变化。'},
    VERSION_CONFLICT:{statusCode:409,message:'文档已发生变化。'},
    VALIDATION:{statusCode:422,message:'请检查输入字段。'},
    MFA_REQUIRED:{statusCode:403,message:'请重新验证管理员身份。'},
    SESSION_REVOKED:{statusCode:401,message:'登录已失效。'}},
    blocks:union(base.blocks,['list','upsert','callDbFunction','secretCrypto']),
    modules:union(base.modules,['auth','organization','contacts','messenger']),
    datasources:{...base.datasources,Lark:{...src,read:union(src?.read,extra),write:union(src?.write,extra),
      functions:union(src?.functions,names('current_database_time read_docs_grant_tenant read_docs_request_actor read_docs_comment_actor read_docs_content_actor'))}},
    writeScopes:{...base.writeScopes,...(scope?{docs__files_owner_subject:{...scope,
      blocks:union(scope.blocks,['page','list','callDbFunction','create','update','randomId']),
      datasources:{...scope.datasources,Lark:{...scope.datasources.Lark,
        read:union(scope.datasources.Lark?.read,discussions),write:union(scope.datasources.Lark?.write,discussions),
        functions:union(scope.datasources.Lark?.functions,names('read_docs_comment_actor current_database_time'))}},
      fragments:union(scope.fragments,['docs__access_details','docs__threads','docs__thread_start','docs__thread_reply','docs__thread_change','docs__thread_delete'])}}:{})}}
}

import type { CapabilityPolicy,ExecutionContext } from 'mokelay-server-core/utils/execution-context'
import type { ApplicationRelease } from 'mokelay-server-core/utils/application-release'
const entries=[
  ['dedc3909-beef-51cf-a1b3-dbb10f6830eb', 'docCommentDelete', 'POST', 'DELETE', '/api/docs/v1/resources/{resource_id}/comments/{comment_id}'],
  ['35d80544-6a5f-5b6e-901e-b6615a214e00', 'docGrantDelete', 'POST', 'DELETE', '/api/docs/v1/resources/{resource_id}/grants/{grant_id}'],
  ['1a79cc99-b2ac-55a6-b31f-5f0e2acf2466', 'docAuditList', 'GET', 'GET', '/api/docs/v1/audit'],
  ['b4f398ea-f9e2-54aa-b661-f0a2521e2489', 'docCapabilities', 'GET', 'GET', '/api/docs/v1/capabilities'],
  ['8ef52917-4615-52fd-9e2c-c0977681a0a9', 'docTenantPolicyGet', 'GET', 'GET', '/api/docs/v1/policy'],
  ['042b0716-943b-5bab-b633-c7997a64eb61', 'docAccessList', 'GET', 'GET', '/api/docs/v1/resources/{resource_id}/access-requests'],
  ['05f43b04-dfda-532d-aa97-36efc80ec868', 'docPermissionGet', 'GET', 'GET', '/api/docs/v1/resources/{resource_id}/permissions'],
  ['fd7f7962-c56f-5d02-8bec-d8ece48a464c', 'docThreadList', 'GET', 'GET', '/api/docs/v1/resources/{resource_id}/threads'],
  ['6167b711-f973-5c97-9a75-9717614830e4', 'docTenantPolicyUpdate', 'POST', 'PATCH', '/api/docs/v1/policy'],
  ['041fe879-ccad-562e-abf6-6ea926faf793', 'docPolicyUpdate', 'POST', 'PATCH', '/api/docs/v1/resources/{resource_id}/policy'],
  ['b224b18f-5867-5585-9ed9-4f2728ff2af8', 'docThreadState', 'POST', 'PATCH', '/api/docs/v1/resources/{resource_id}/threads/{thread_id}'],
  ['66b434eb-a201-5e93-8397-9b536c7d74cb', 'docAccessRequest', 'POST', 'POST', '/api/docs/v1/resources/{resource_id}/access-requests'],
  ['753634af-5e38-5d1b-b7b3-dfa479035606', 'docAccessDecide', 'POST', 'POST', '/api/docs/v1/resources/{resource_id}/access-requests/{request_id}/decision'],
  ['bb4af0fd-ac8a-5e51-8e79-5ac49d9a39dd', 'docThreadCreate', 'POST', 'POST', '/api/docs/v1/resources/{resource_id}/threads'],
  ['1ca93f12-5164-5ff3-8195-c8b27e08ada6', 'docCommentReply', 'POST', 'POST', '/api/docs/v1/resources/{resource_id}/threads/{thread_id}/comments'],
  ['eced11be-d007-52a8-b31b-826b498581eb', 'docGrantUpsert', 'POST', 'PUT', '/api/docs/v1/resources/{resource_id}/grants'],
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

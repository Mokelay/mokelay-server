import type { ApplicationRelease } from 'mokelay-server-core/utils/application-release'
import type { CapabilityPolicy, ExecutionContext } from 'mokelay-server-core/utils/execution-context'

const operations = [
  ['tasks_attachment_remove','attachmentRemove','POST'],
  ['tasks_comment_delete','commentDelete','POST'],
  ['tasks_attachment_download','attachmentDownload','GET'],
  ['tasks_card_resolve','cardResolve','GET'],
  ['tasks_attachment_list','attachmentList','GET'],
  ['tasks_comment_list','commentList','GET'],
  ['tasks_source_resolve','sourceResolve','GET'],
  ['tasks_comment_update','commentUpdate','POST'],
  ['tasks_delivery_retry','deliveryRetry','POST'],
  ['tasks_task_from_messages','taskFromMessages','POST'],
  ['tasks_attachment_bind','attachmentBind','POST'],
  ['tasks_card_dispatch','cardDispatch','POST'],
  ['tasks_comment_create','commentCreate','POST'],
] as const

export function isTasksCollaborationEntry(entry: ApplicationRelease['http'][number]) {
  return entry.module==='tasks' && entry.transport==='json' && entry.auth==='session' && entry.path==='/api/lark/'+entry.uuid
    && operations.some(([uuid,id,method])=>uuid===entry.uuid && entry.origin.operationId===id && entry.method===method)
    && entry.credentialKinds?.length===1 && entry.credentialKinds[0]==='cookie'
    && !entry.servicePolicy && !entry.routing && !entry.staffPolicy && !entry.protocolPolicy && !entry.accountContext
}
const union=(a:readonly string[]=[],b:readonly string[]=[])=>[...new Set([...a,...b])]
const tables=(...names:string[])=>names.map(n=>'feishu_admin.'+n)
const errors={
  MENTION_FORBIDDEN:{statusCode:403,message:'被提及者没有当前任务访问权限。'},
  FORBIDDEN:{statusCode:403,message:'当前身份无权执行该操作。'},
  VALIDATION:{statusCode:422,message:'请检查请求字段。'},
  TASK_UNAVAILABLE:{statusCode:404,message:'任务或关联对象不可用。'},
  VERSION_CONFLICT:{statusCode:409,message:'该对象已有新版本。'},
  ATTACHMENT_REJECTED:{statusCode:422,message:'附件未通过扫描或超过上限。'},
  ATTACHMENT_NOT_READY:{statusCode:409,message:'附件尚未通过完整性或扫描检查。'},
  ADAPTER_UNAVAILABLE:{statusCode:409,message:'未登记投递适配器。'},
  SERVICE_FORBIDDEN:{statusCode:403,message:'当前身份不能向目标会话投递。'},
}
export function augmentTasksCollaborationCapabilities(module:string,base:CapabilityPolicy,context?:ExecutionContext):CapabilityPolicy {
  if (!context || !((context.entrypoint==='http' && context.principal?.memberId && context.principal.sessionId && context.principal.credentialKind==='cookie')
      || (context.entrypoint==='internal' && !context.principal)) || context.protocol || context.job || context.service || context.operator || context.staff
      || context.databaseScope?.authFlow || context.databaseScope?.service || context.databaseScope?.worker || context.databaseScope?.operator || context.databaseScope?.staff) return base
  const data=base.datasources.Lark
  if(module==='contacts')return {...base,errors:{...base.errors,MENTION_FORBIDDEN:errors.MENTION_FORBIDDEN}}
  if(module==='organization'||module==='files')return {...base,errors:{...base.errors,TASK_UNAVAILABLE:errors.TASK_UNAVAILABLE,ATTACHMENT_NOT_READY:errors.ATTACHMENT_NOT_READY,ATTACHMENT_REJECTED:errors.ATTACHMENT_REJECTED}}
  if(module!=='tasks')return base
  const scoped=base.writeScopes?.tasks__files_read_subject
  const writes=tables('task_comment','task_comment_mention','task_notification','task_attachment','task_source','task_card_delivery')
  const profile=tables('member','tenant')
  const facts=['feishu_admin.read_task_visibility_facts']
  return {
    ...base,errors:{...base.errors,...errors},blocks:union(base.blocks,['list','page','callDbFunction']),
    modules:union(base.modules,['contacts','organization','files','messenger']),
    datasources:{...base.datasources,Lark:{...data,read:union(data?.read,[...writes,...profile]),write:union(data?.write,writes),
        functions:union(data?.functions,[...facts,'feishu_admin.current_database_time','feishu_admin.read_task_relation_target'])}},
    readScopes:{...base.readScopes,tasks__collaboration_person_subject:{
      fragments:['organization__task_collaboration_person','tasks__comment_check_mention'],blocks:['read','assert','callDbFunction'],
      datasources:{Lark:{read:profile,functions:facts}},
    }},
    writeScopes:{...base.writeScopes,...(scoped?{tasks__files_read_subject:{
      ...scoped,blocks:union(scoped.blocks,['create','randomId','update']),
      fragments:union(scoped.fragments,['tasks__comment_mentions','tasks__comment_create_mention','tasks__attachment_release','tasks__attachment_save','tasks__attachment_visible','tasks__attachment_rows','tasks__source_rows','tasks__collaboration_activity']),
      datasources:{...scoped.datasources,Lark:{...scoped.datasources.Lark,
        read:union(scoped.datasources.Lark?.read,tables('task_comment_mention','file_upload','task_source')),
        write:union(scoped.datasources.Lark?.write,tables('task_comment_mention','task_notification','file_upload','task_activity'))}},
    }}:{})},
  }
}


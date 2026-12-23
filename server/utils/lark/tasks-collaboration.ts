import type { ApplicationRelease } from 'mokelay-server-core/utils/application-release'
import type { CapabilityPolicy, ExecutionContext } from 'mokelay-server-core/utils/execution-context'

const operations = [
  ['0505c00a-acb3-53c7-91db-bf7196c96e40','attachmentRemove','POST'],
  ['683e4691-cd4e-5532-8d1c-4861bd4ad6a1','commentDelete','POST'],
  ['8066593e-a1ab-54a1-a917-425a3fbe45d2','attachmentDownload','GET'],
  ['16e9aa10-0753-574d-8e0b-76dd019f144f','cardResolve','GET'],
  ['ebcaa925-bc9a-5900-9e7c-851bcf6f6941','attachmentList','GET'],
  ['55abd9bc-603e-5cc5-aa2a-dcdc416bf13a','commentList','GET'],
  ['82376852-7a8d-5512-8710-cb450aa47d82','sourceResolve','GET'],
  ['af5a880d-90ad-5054-9b3c-91b10917c2cc','commentUpdate','POST'],
  ['dc398d9e-5912-549b-9d3d-a681023f84d1','deliveryRetry','POST'],
  ['c54a4590-e636-5a47-959a-9f15c834c291','taskFromMessages','POST'],
  ['9c75d2dd-90fd-5e72-b609-14e7de6f81b1','attachmentBind','POST'],
  ['0a66e178-4f96-54fb-92a1-ca5fe245b196','cardDispatch','POST'],
  ['aa21c0b2-ec08-5065-a0ca-45b92026914b','commentCreate','POST'],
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


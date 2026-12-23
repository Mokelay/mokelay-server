import type { ApplicationRelease } from 'mokelay-server-core/utils/application-release'
import type { CapabilityPolicy,ExecutionContext } from 'mokelay-server-core/utils/execution-context'

/** Tasks owns its completion, recurrence instances and offboarding mutations. */
export function tasksCapabilities(shared: CapabilityPolicy['errors']): CapabilityPolicy {
  const tables = (names: string[]) => names.map(name => 'feishu_admin.' + name)
  const writable = tables(['task_item', 'task_assignment', 'task_follower', 'task_list', 'task_list_item',
    'task_grant', 'task_access_request', 'task_series', 'task_occurrence', 'task_reminder', 'task_field_value',
    'task_activity', 'task_notification', 'task_subscription'])
  return {
    errors: shared,
    blocks: ['read', 'page', 'count', 'update', 'create', 'assert', 'executeFragment', 'randomId', 'currentTime', 'callDbFunction'],
    modules: ['tasks', 'platformjobs', 'audit'],
    datasources: { Lark: { read: [...writable, ...tables(['member', 'tenant_account', 'task_field', 'task_field_mount'])], write: writable, functions: ['feishu_admin.read_task_assignment_facts', 'feishu_admin.read_task_lock_tenants'] } },
  }
}

const listEntries = new Map([
  ['14d61af6-aacd-53b3-8354-9a9a7570a7ac','listDelete'],
  ['992aa3eb-8eeb-5429-bf4b-81e217c6d396','groupDelete'],
  ['198280c6-74d0-50ac-a6fa-13bebb4b1351','listTaskRemove'],
  ['beee3a67-03fc-57d8-9471-a6c1a79536f4','listList'],
  ['0baa5e9a-d6d9-5cc3-a4ee-3d770f648d0a','listGet'],
  ['c00ee6cc-2745-5f98-8545-1fcfd3d9fe6e','listUpdate'],
  ['ccc9cdc9-3b88-5a6a-afa3-166911dc52b0','listCreate'],
  ['f80a344c-156b-5acf-8ced-38ff3eeb94f5','listArchive'],
  ['24c2a2ea-8acf-58ad-adea-73723c9697bd','groupSave'],
  ['dbcf1728-4ae9-5b72-9b5f-6e543ed1bc13','ownerTransfer'],
  ['6342107a-b3fd-59b9-8d39-bcd714b7ac16','listRestore'],
  ['1c705c21-f58c-5fd8-8fc2-f2a989d2defa','listTaskAdd'],
  ['bc090de7-613e-510c-b89b-fad36923cb84','listTaskReorder'],
])
export function isTasksListEntry(entry:ApplicationRelease['http'][number]) {
  const operation=listEntries.get(entry.uuid)
  return !!operation && entry.module==='tasks' && entry.origin.operationId===operation && entry.transport==='json'
    && entry.path==='/api/lark/'+entry.uuid && entry.method===(['listList','listGet'].includes(operation)?'GET':'POST')
    && entry.auth==='session' && entry.credentialKinds?.length===1 && entry.credentialKinds[0]==='cookie'
    && !entry.routing && !entry.staffPolicy && !entry.protocolPolicy && !entry.servicePolicy && !entry.accountContext
}
const taskErrors={
  SESSION_REVOKED:{statusCode:401,message:'登录状态已失效，请重新登录。'},
  FORBIDDEN:{statusCode:403,message:'当前身份没有此操作权限。'},
  LIST_UNAVAILABLE:{statusCode:404,message:'清单不可访问或不存在。'},
  TASK_UNAVAILABLE:{statusCode:404,message:'任务不可访问或不存在。'},
  VALIDATION:{statusCode:422,message:'请检查输入字段。'},
  INVALID_OWNER:{statusCode:422,message:'新所有者必须是本租户的有效成员。'},
  OWNER_TENANT_MISMATCH:{statusCode:409,message:'任务与清单需属于同一租户。'},
  CREATOR_REQUIRED:{statusCode:403,message:'仅所有者可以恢复清单。'},
  RESTORE_EXPIRED:{statusCode:409,message:'已超过恢复期限。'},
  EXTERNAL_DISABLED:{statusCode:403,message:'当前外部协作不可用。'},
  VERSION_CONFLICT:{statusCode:409,message:'内容已被修改，请重新载入。'},
  IDEMPOTENCY_CONFLICT:{statusCode:409,message:'幂等键与原请求不一致。'},
  CURSOR_STALE:{statusCode:409,message:'清单游标已失效。'},
}
const facts=['read_visible_task_lists','read_task_list_facts','read_task_visibility_facts','read_visible_tasks',
  'read_visible_tasks_after','read_task_relation_target','read_task_list_audience_facts','read_task_participant_facts','read_web_task_assignment_facts','read_web_task_lock_tenants']
const tables=(items:string[])=>items.map(x=>'feishu_admin.'+x)
const merge=(left:readonly string[]=[],right:string[])=>[...new Set([...left,...right])]
function member(context?:ExecutionContext) {
  const scope=context?.databaseScope
  return !!context && !context.service && !context.job && !context.operator && !context.staff && !context.protocol
    && !scope?.worker && !scope?.staff && !scope?.service && !scope?.operator && !scope?.authFlow && !scope?.routingTenantId
    && ((context.entrypoint==='internal' && !context.principal) || (context.entrypoint==='http'
       && !!context.principal?.memberId && !!context.principal.sessionId && (!context.principal.credentialKind || context.principal.credentialKind==='cookie')))
}
export function augmentTasksCapabilities(module:string,base:CapabilityPolicy,context?:ExecutionContext):CapabilityPolicy {
  if(module!=='tasks'||!member(context))return base
  const current=base.datasources.Lark
  return {...base,modules:merge(base.modules,['tasks','organization','auth','contacts','messenger']),
    blocks:merge(base.blocks,['secretCrypto','aggregate','list','delete','upsert']),errors:{...base.errors,...taskErrors},
    datasources:{...base.datasources,Lark:{...current,read:merge(current?.read,tables(['task_idempotency','task_policy'])),
      write:merge(current?.write,tables(['task_idempotency'])),functions:merge(current?.functions,tables([...facts,'current_database_time']))}}}
}
export function augmentTasksListCapabilities(module:string,base:CapabilityPolicy,context?:ExecutionContext):CapabilityPolicy {
  const common=augmentTasksCapabilities(module,base,context)
  if(module!=='tasks'||!member(context))return common
  const current=common.datasources.Lark
  const extra=tables(['task_group','task_dependency'])
  const policy=common.readScopes?.tasks__files_subject
  const locking=tables(['tenant','task_list','task_group','task_grant','task_list_item','task_dependency','task_activity','task_item','member','tenant_account'])
  const readable=merge(locking,tables(['task_assignment','task_follower']))
  const writable=merge(locking,tables(['audit_event','outbox_event']))
  return {...common,datasources:{...common.datasources,Lark:{...current,read:merge(current?.read,extra),write:merge(current?.write,extra)}},
    readScopes:{...common.readScopes,...(policy?{tasks__list_subject:{...policy,fragments:['tasks__list_policy']}}:{})},
    writeScopes:{...common.writeScopes,tasks__list_subject:{
      fragments:['organization__lock_tenant_exclusive','tasks__list_row','tasks__list_details','tasks__list_change',
        'tasks__list_query_row','tasks__list_group_result','tasks__list_update_write','tasks__list_archive_write',
        'tasks__list_delete_write','tasks__list_restore_write','tasks__owner_transfer_write','tasks__group_save_write',
        'tasks__group_delete_write','tasks__list_task_add_write','tasks__list_task_remove_write','tasks__list_task_reorder_write'],
      blocks:['read','count','list','page','aggregate','executeFragment','assert','create','upsert','update','delete','randomId'],
      datasources:{Lark:{read:readable,write:writable}},
    }},
  }
}

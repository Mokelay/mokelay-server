import type { ApplicationRelease } from 'mokelay-server-core/utils/application-release'
import type { CapabilityPolicy, ExecutionContext } from 'mokelay-server-core/utils/execution-context'

const operations = [
  ['tasks_dependency_remove','dependencyRemove','POST'],
  ['tasks_dependency_add','dependencyAdd','POST'],
  ['tasks_schedule_preview','schedulePreview','POST'],
  ['tasks_schedule_apply','scheduleApply','POST'],
  ['tasks_recurrence_stop','recurrenceStop','POST'],
  ['tasks_recurrence_set','recurrenceSet','POST'],
  ['tasks_reminder_set','reminderSet','POST'],
  ['tasks_assignment_set','assignmentSet','POST'],
  ['tasks_follower_set','followerSet','POST'],
  ['tasks_milestone_set','milestoneSet','POST'],
  ['tasks_schedule_update','scheduleUpdate','POST'],
  ['tasks_task_delete','taskDelete','POST'],
  ['tasks_activity_list','activityList','GET'],
  ['tasks_task_list','taskList','GET'],
  ['tasks_task_get','taskGet','GET'],
  ['tasks_task_history','taskHistory','GET'],
  ['tasks_trash_list','trashList','GET'],
  ['tasks_task_update','taskUpdate','POST'],
  ['tasks_task_create','taskCreate','POST'],
  ['tasks_task_complete','taskComplete','POST'],
  ['tasks_task_reopen','taskReopen','POST'],
  ['tasks_task_restore','taskRestore','POST'],
  ['tasks_subtask_create','subtaskCreate','POST'],
  ['tasks_parent_set','parentSet','POST'],
] as const
export function isTasksCommandEntry(entry: ApplicationRelease['http'][number]) {
  return operations.some(([id,name,method])=>id===entry.uuid && entry.origin.operationId===name && method===entry.method)
    && entry.path==='/api/lark/'+entry.uuid && entry.module==='tasks' && entry.auth==='session' && entry.transport==='json'
    && !entry.protocolPolicy && !entry.routing && !entry.servicePolicy && !entry.staffPolicy && !entry.accountContext
    && (entry.credentialKinds ?? ['cookie']).join()==='cookie'
}

const names=(s:string)=>s.split(' ').map(k=>'feishu_admin.'+k)
const union=(left:readonly string[]=[],right:readonly string[]=[])=>[...new Set([...left,...right])]
const modifications=names('task_schedule_preview task_item task_assignment task_series task_occurrence task_reminder task_activity task_notification task_field_value task_list_item')
const rowReads=union(modifications,names('task_list task_follower task_grant task_field task_field_mount task_policy task_field_option'))
const functions=names('read_task_schedule_target read_task_activity_facts read_task_visibility_facts read_visible_tasks read_visible_tasks_after read_task_participant_facts read_web_task_assignment_facts read_web_task_lock_tenants current_database_time')
const errors={
  DEPENDENCY_CYCLE:{statusCode:409,message:'清单中的任务依赖不能成环。'},
  SCHEDULE_CONFLICT:{statusCode:409,message:'排期无法满足全部前置约束。'},
  PREVIEW_STALE:{statusCode:409,message:'排期预览已失效，请重新预览。'},
  TASK_UNAVAILABLE:{statusCode:404,message:'任务不可访问或不存在。'},
  LIST_UNAVAILABLE:{statusCode:404,message:'清单不可访问或不存在。'},
  FORBIDDEN:{statusCode:403,message:'当前身份没有此操作权限。'},
  CONTENT_INVALID:{statusCode:422,message:'内容格式或长度不符合要求。'},
  VALIDATION:{statusCode:422,message:'请检查输入字段。'},
  HIERARCHY_CYCLE:{statusCode:409,message:'父子关系不能形成循环。'},
  CREATOR_REQUIRED:{statusCode:403,message:'仅任务创建者可操作。'},
  OWNER_TENANT_MISMATCH:{statusCode:409,message:'任务和关联目标需要属于同一企业。'},
  RESTORE_EXPIRED:{statusCode:409,message:'已超过可恢复期限。'},
  INVALID_SCHEDULE:{statusCode:422,message:'排期或时区无效。'},
  EXTERNAL_DISABLED:{statusCode:403,message:'组织策略不允许外部协作。'},
  EXTERNAL_RELATION_REQUIRED:{statusCode:403,message:'新增协作需要有效的外部联系。'},
}
export function augmentTasksCommandCapabilities(module:string,base:CapabilityPolicy,context?:ExecutionContext):CapabilityPolicy {
  if(module!=='tasks'||!context||!['http','internal'].includes(context.entrypoint)
     ||context.protocol||context.staff||context.service||context.job||context.operator||context.databaseScope?.worker
     ||context.databaseScope?.authFlow||context.databaseScope?.service||context.databaseScope?.staff||context.databaseScope?.operator
     ||(context.entrypoint==='http'&&(!context.principal?.memberId||context.principal.credentialKind!=='cookie')))return base
  const source=base.datasources.Lark
  if(!source)return base
  const policy=base.readScopes?.tasks__files_subject
  const listScope=base.writeScopes?.tasks__list_subject
  const schedule=names('task_schedule_preview')
  return {
    ...base,errors:{...base.errors,...errors},
    modules:union(base.modules,['organization','auth','contacts']),
    blocks:union(base.blocks,['list','page','aggregate','treeQuery','upsert','callDbFunction']),
    datasources:{...base.datasources,Lark:{...source,read:union(source.read,rowReads),write:union(source.write,modifications),
      functions:union(source.functions,functions)}},
    readScopes:{...base.readScopes,...(policy ? {
      tasks__task_subject:{...policy,fragments:['tasks__list_policy']},
      tasks__task_assignee_subject:{...policy,fragments:['tasks__list_policy']},
      tasks__task_caller_scope:{...policy,fragments:['tasks__list_policy']},
    } : {})},
    writeScopes:{...base.writeScopes,
      ...(listScope?{tasks__list_subject:{...listScope,fragments:union(listScope.fragments,[
        'tasks__dependency_write','tasks__dependency_remove_write','tasks__dependency_present',
        'tasks__schedule_graph','tasks__schedule_save','tasks__schedule_load','tasks__schedule_commit','tasks__list_advance'
      ]),datasources:{Lark:{
        read:union(listScope.datasources.Lark?.read,schedule),write:union(listScope.datasources.Lark?.write,schedule)
      }}}}:{}),
      tasks__task_subject:{fragments:['tasks__task_locked','tasks__task_projection_locked','tasks__task_search','organization__lock_tenant_exclusive',
          'tasks__task_update_write','tasks__parent_set_write','tasks__task_complete_write','tasks__task_reopen_write',
          'tasks__task_delete_write','tasks__task_restore_write','tasks__milestone_set_write',
          'tasks__recurrence_set_write','tasks__recurrence_stop_write','tasks__reminder_set_write',
          'tasks__assignment_set_write','tasks__follower_set_write','tasks__schedule_update_write'],
        blocks:['read','list','page','assert','executeFragment','aggregate','treeQuery','create','update','randomId','count','callDbFunction'],
        datasources:{Lark:{read:union(rowReads,names('tenant')),
          write:union(modifications,names('tenant task_list task_follower audit_event outbox_event')),functions:names('read_web_task_assignment_facts')}}},
    }
  }
}

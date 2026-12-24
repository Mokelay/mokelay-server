import type {ApplicationRelease} from 'mokelay-server-core/utils/application-release'
import type {CapabilityPolicy,ExecutionContext} from 'mokelay-server-core/utils/execution-context'
const entries=new Map([
 ['tasks_field_list','fieldList'],
 ['tasks_field_update','fieldUpdate'],
 ['tasks_field_option_remove','fieldOptionRemove'],
 ['tasks_field_create','fieldCreate'],
 ['tasks_field_mount','fieldMount'],
 ['tasks_field_value_set','fieldValueSet'],
])
export function isTasksFieldEntry(entry:ApplicationRelease['http'][number]) {
 const op=entries.get(entry.uuid)
 return !!op && entry.module==='tasks' && entry.origin.operationId===op && entry.transport==='json'
   && entry.path==='/api/lark/'+entry.uuid && entry.method===(op==='fieldList'?'GET':'POST')
   && entry.auth==='session' && entry.credentialKinds?.length===1 && entry.credentialKinds[0]==='cookie'
   && !entry.routing && !entry.staffPolicy && !entry.protocolPolicy && !entry.servicePolicy && !entry.accountContext
}
const names=(list:string)=>list.split(' ').map(name=>'feishu_admin.'+name)
const reading=names('task_item task_list task_list_item task_field task_field_value task_field_option task_field_mount')
const writing=names('task_item task_list task_list_item task_field task_field_value task_field_option task_field_mount task_activity audit_event outbox_event')
const errors={
 TYPE_IMMUTABLE:{statusCode:422,message:'字段类型创建后不可修改。'},
 FIELD_VALUE_INVALID:{statusCode:422,message:'字段值与字段定义不匹配。'},
 OPTION_IN_USE:{statusCode:422,message:'选项仍被引用，请选择清空或替换。'},
}
export function augmentTasksFieldCapabilities(module:string,base:CapabilityPolicy,context?:ExecutionContext):CapabilityPolicy {
 if(module!=='tasks'||!context||!['http','internal'].includes(context.entrypoint)
   ||context.protocol||context.staff||context.service||context.job||context.operator||context.databaseScope?.worker
   ||context.databaseScope?.authFlow||context.databaseScope?.service||context.databaseScope?.staff||context.databaseScope?.operator
   ||context.databaseScope?.routingTenantId
   ||(context.entrypoint==='http'&&(!context.principal?.memberId||context.principal.credentialKind!=='cookie')))return base
 const source=base.datasources.Lark
 if(!source)return base
 return {...base,errors:{...base.errors,...errors},datasources:{...base.datasources,Lark:{...source,
   read:[...new Set([...(source.read??[]),...reading])],
   write:[...new Set([...(source.write??[]),...names('task_field task_field_mount task_field_value task_field_option')])],
   functions:[...new Set([...(source.functions??[]),...names('read_task_field_editor')])]}},
   writeScopes:{...base.writeScopes,
    tasks__field_task_scope:{fragments:['tasks__field_visible_locked'],blocks:['read','list','page','assert','executeFragment'],
      datasources:{Lark:{read:reading,write:[]}}},
    tasks__field_scope:{fragments:['tasks__field_page','tasks__field_view','tasks__field_create_write','tasks__field_update_write',
        'tasks__field_value_write','tasks__field_mount_write','tasks__field_option_plan','tasks__field_option_write'],
      blocks:['read','list','page','executeFragment','assert','randomId','create','update','delete','upsert','count'],
      datasources:{Lark:{read:reading,write:writing}}},
   }}
}

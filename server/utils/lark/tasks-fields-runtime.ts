import type {ApplicationRelease} from 'mokelay-server-core/utils/application-release'
import type {CapabilityPolicy,ExecutionContext} from 'mokelay-server-core/utils/execution-context'
const entries=new Map([
 ['9725f056-ea3e-5b2a-bef6-f9f2e22c49b0','fieldList'],
 ['01a7f02e-4ef0-50a3-afbd-f39549186906','fieldUpdate'],
 ['b64edca1-9e4b-5f9e-887d-fab67f5d6315','fieldOptionRemove'],
 ['dc0d5332-d457-5ce1-a470-7b3b1ed0ad4d','fieldCreate'],
 ['3fd8ca4f-b0a4-5330-bc45-08cf4a364a86','fieldMount'],
 ['17be8e3b-6a04-5f03-ae4d-f471cf7e3e4f','fieldValueSet'],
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

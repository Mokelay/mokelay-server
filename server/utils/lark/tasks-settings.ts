import type { ApplicationRelease } from 'mokelay-server-core/utils/application-release'
import type { CapabilityPolicy, ExecutionContext } from 'mokelay-server-core/utils/execution-context'

const entries = new Map([
  ['tasks_statistics_get','statisticsGet'],
  ['tasks_task_overlay_get','taskOverlayGet'],
  ['tasks_context_get','contextGet'],
  ['tasks_view_list','viewList'],
  ['tasks_view_save','viewSave'],
  ['tasks_view_delete','viewDelete'],
  ['tasks_sidebar_save','sidebarSave'],
  ['tasks_policy_get','policyGet'],
  ['tasks_policy_update','policyUpdate'],
  ['tasks_preference_get','preferenceGet'],
  ['tasks_preference_update','preferenceUpdate'],
])
export function isTasksSettingsEntry(entry: ApplicationRelease['http'][number]) {
  const name=entries.get(entry.uuid)
  return !!name && entry.module==='tasks' && entry.origin.operationId===name && entry.transport==='json'
    && entry.path==='/api/lark/'+entry.uuid && entry.method===(name.endsWith('Get') || name==='viewList'?'GET':'POST')
    && entry.auth==='session' && entry.credentialKinds?.length===1 && entry.credentialKinds[0]==='cookie'
    && !entry.routing && !entry.staffPolicy && !entry.protocolPolicy && !entry.servicePolicy && !entry.accountContext
}
export function augmentTasksSettings(module:string, base:CapabilityPolicy, context?:ExecutionContext):CapabilityPolicy {
  // Only extend the already authenticated Tasks member capability set.
  const source=base.datasources.Lark
  if (module!=='tasks' || !context || !source?.read?.includes('feishu_admin.task_idempotency') ||
      context.job || context.service || context.staff || context.operator || context.protocol ||
      context.databaseScope?.worker || context.databaseScope?.service || context.databaseScope?.authFlow ||
      context.principal?.credentialKind==='bearer') return base
  const extend=(values:readonly string[]=[])=>[...new Set([...values,'feishu_admin.task_preference','feishu_admin.task_policy','feishu_admin.task_view','feishu_admin.task_sidebar'])]
  return {...base,errors:{...base.errors,RANGE_TOO_LARGE:{statusCode:422,message:'日历查询窗口不得超过 93 天。'}},datasources:{...base.datasources,Lark:{...source,read:extend(source.read),write:extend(source.write)}}}
}

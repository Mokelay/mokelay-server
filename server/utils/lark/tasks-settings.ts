import type { ApplicationRelease } from 'mokelay-server-core/utils/application-release'
import type { CapabilityPolicy, ExecutionContext } from 'mokelay-server-core/utils/execution-context'

const entries = new Map([
  ['09e112e0-fb53-5663-a993-f7b8ab24d8ba','statisticsGet'],
  ['c2f6c164-c319-5dd4-a38d-e957601226ea','taskOverlayGet'],
  ['1431fd54-589c-5fb0-8ac8-df2c406d2526','contextGet'],
  ['375def0b-b664-5a20-9067-68a87bee7072','viewList'],
  ['d7ca2482-5680-58f7-b1f3-c7f3bf96cd04','viewSave'],
  ['ea0c8708-ffb2-5d38-8140-bea274bdade1','viewDelete'],
  ['08a05564-d854-554e-8cb5-dbdaf0721f37','sidebarSave'],
  ['f1bcb320-8fd3-58e2-9bea-fd9490b6511c','policyGet'],
  ['c3f7f85a-9601-5c51-a22b-daafaf29d6c9','policyUpdate'],
  ['32b62353-4941-5c67-9874-e50eca1d271b','preferenceGet'],
  ['4b8f6429-1a04-5547-a896-a4e795ef3b40','preferenceUpdate'],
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

import type { ApplicationRelease } from 'mokelay-server-core/utils/application-release'
import type { CapabilityPolicy,ExecutionContext } from 'mokelay-server-core/utils/execution-context'

const entries=new Map([
  ['fe07e89e-f3b9-5865-b35b-45ef55dc7723','grantRevoke'],
  ['50110a08-a975-50bf-a534-420e9d4db20f','candidateList'],
  ['590d3695-b3d3-53dd-bc5c-34db7c45cb6f','grantList'],
  ['afc9005e-e023-5ff9-ba29-e12f1360ea5b','accessRequestDecide'],
  ['ac211db9-c71b-559a-82a2-e083b81286c5','grantUpsert'],
  ['f2606c83-9653-57ee-b2f2-7eea286e715a','accessRequestCreate'],
])
export function isTasksGrantEntry(entry:ApplicationRelease['http'][number]) {
  const op=entries.get(entry.uuid)
  return !!op && entry.module==='tasks' && entry.origin.operationId===op && entry.transport==='json'
    && entry.path==='/api/lark/'+entry.uuid && entry.method===(op.endsWith('List')?'GET':'POST')
    && entry.auth==='session' && entry.credentialKinds?.length===1 && entry.credentialKinds[0]==='cookie'
    && !entry.routing && !entry.staffPolicy && !entry.protocolPolicy && !entry.servicePolicy && !entry.accountContext
}
const names=(list:string)=>list.split(' ').map(name=>'feishu_admin.'+name)
const grantFunctions=names('read_task_grant_facts read_task_group_facts read_task_access_request_route read_task_request_facts read_task_orphan_notifications read_contact_pair_identity')
export function augmentTasksGrantCapabilities(module:string,base:CapabilityPolicy,context?:ExecutionContext):CapabilityPolicy {
  if(module!=='tasks'||!context||!['http','internal'].includes(context.entrypoint)
    ||context.protocol||context.staff||context.service||context.job||context.operator||context.databaseScope?.worker
    ||context.databaseScope?.authFlow||context.databaseScope?.service||context.databaseScope?.staff||context.databaseScope?.operator
    ||context.databaseScope?.routingTenantId
    ||(context.entrypoint==='http'&&(!context.principal?.memberId||context.principal.credentialKind!=='cookie')))return base
  const source=base.datasources.Lark,policy=base.readScopes?.tasks__files_subject
  if(!source)return base
  const request=names('tenant task_list task_access_request task_notification')
  const grants=names('task_list task_item task_grant task_access_request task_notification')
  const events=names('task_activity audit_event outbox_event')
  const blocks=['read','executeFragment','assert','randomId','create','update']
  return {...base,datasources:{...base.datasources,Lark:{...source,
      functions:[...new Set([...(source.functions??[]),...grantFunctions])]}},
    readScopes:{...base.readScopes,...(policy?{tasks__grant_request_subject:{...policy,fragments:['tasks__list_policy']}}:{})},
    writeScopes:{...base.writeScopes,
      tasks__grant_request_subject:{fragments:['organization__lock_tenant_exclusive','tasks__request_write','tasks__request_current'],
        blocks,datasources:{Lark:{read:request,write:[...request,...events]}}},
      tasks__grant_subject:{fragments:['tasks__grant_write','tasks__grant_revoke_write','tasks__request_decide_write'],
        blocks:[...blocks,'callDbFunction'],datasources:{Lark:{read:grants,write:[...grants,...events],functions:names('read_task_orphan_notifications')}}},
    }}
}

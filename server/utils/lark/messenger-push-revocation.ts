import type { CapabilityPolicy, ExecutionContext } from 'mokelay-server-core/utils/execution-context'

/** Grant a single Auth hand-off after a successful session transition.
 * Pre-authentication flows run under Auth's existing tenant route and RLS.
 * They never obtain SELECT access to Messenger device tokens. */
export function augmentPushRevocation(module:string,base:CapabilityPolicy,context?:ExecutionContext):CapabilityPolicy {
  if(!context||context.service||context.staff||context.job||context.operator||context.protocol
    ||context.databaseScope?.worker||context.databaseScope?.service||context.databaseScope?.staff
    ||context.databaseScope?.operator||context.databaseScope?.subject
    ||!['internal','http'].includes(context.entrypoint))return base
  if(module==='auth')return {...base,additionalFragmentCalls:[...(base.additionalFragmentCalls??[]),{
    callerUuid:'auth__revoke_session_family',blockUuid:'disable_push',
    module:'messenger',fragmentUuid:'messenger__push_disable_session',
  }]}
  if(module!=='messenger')return base
  const db=base.datasources.Lark
  return {...base,blocks:[...new Set([...base.blocks,'update'])],datasources:{...base.datasources,Lark:{
    ...db,read:db?.read??[],write:[...new Set([...(db?.write??[]),'feishu_admin.msg_device_push'])],
  }}}
}

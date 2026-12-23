import type { CapabilityPolicy, ExecutionContext } from 'mokelay-server-core/utils/execution-context'

const union = (left: readonly string[] = [], right: readonly string[] = []) => [...new Set([...left, ...right])]
const inviteTables = ['feishu_admin.msg_invite', 'feishu_admin.msg_join_request']

export function augmentMessengerGroupCapabilities(module:string, base:CapabilityPolicy, context?:ExecutionContext):CapabilityPolicy {
  if (module !== 'messenger' || !context || !['http','internal'].includes(context.entrypoint)
      || context.databaseScope?.worker || context.databaseScope?.service || context.databaseScope?.staff
      || context.databaseScope?.operator || context.databaseScope?.authFlow || context.service || context.job
      || context.operator || context.staff || context.protocol
      || (!context.principal?.memberId && context.entrypoint !== 'internal')) return base
  const source = base.datasources.Lark
  const event = base.writeScopes?.messenger__private_event_owner
  const membership = base.writeScopes?.messenger__projection_subject
  const policy = base.readScopes?.messenger__conversation_subject
  if (!source || !event || !membership || !policy) return base
  const write = ['msg_conversation','msg_participant','msg_membership_epoch','msg_personal_state',
    'msg_invite','msg_join_request','msg_event'].map(k=>'feishu_admin.'+k)
  const invite = {
    blocks:['read','create','update','assert','executeFragment','randomId','currentTime','callDbFunction'],
    datasources:{ Lark:{read:[...write,'feishu_admin.msg_policy'],write,functions:['feishu_admin.current_database_time']} },
  }
  const applicant = base.readScopes?.messenger__prospective_subject
  const tenant = base.writeScopes?.messenger__conversation_subject
  if (!applicant || !tenant) return base
  return {
    ...base,
    errors: { ...base.errors, VERSION_CONFLICT:{statusCode:409,message:'资源版本已发生变化。'}, INVITE_UNAVAILABLE:{statusCode:409,message:'邀请已失效或不适用于当前成员。'}, ROLE_FORBIDDEN: { statusCode:403, message:'当前角色无权执行此操作。' } },
    datasources: { ...base.datasources, Lark:{...source, read:union(source.read,inviteTables), write:union(source.write,inviteTables)} },
    readScopes: { ...base.readScopes, messenger__join_applicant_subject:{
      ...applicant, fragments:['organization__messenger_subject_facts','contacts__messenger_group_eligibility'],
    }, messenger__conversation_subject:{
      ...policy, fragments:union(policy.fragments,['messenger__group_leave_policy','messenger__group_search_policy']),
    } },
    writeScopes: {
      ...base.writeScopes,
      messenger__invite_tenant_subject: { ...tenant, fragments:['organization__messenger_subject_tenant_state'] },
      messenger__invite_subject: { ...invite, fragments:['messenger__invite_apply_locked'] },
      messenger__join_manager: { ...invite, fragments:['messenger__join_decide_locked'] },
      messenger__group_enter_subject: { ...membership, fragments:['messenger__group_enter_projection'] },
      messenger__group_update_owner: {
        ...event, fragments:['messenger__group_update_commit','messenger__group_settings_commit'],
      },
      messenger__group_exit_owner: {
        ...event, fragments:['messenger__group_exit_event'], blocks:union(event.blocks,['executeFragment']),
      },
      messenger__group_exit_subject: {
        ...membership, fragments:['messenger__group_exit_projection'],
      },
    },
  }
}

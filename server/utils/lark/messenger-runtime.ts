import type { CapabilityPolicy } from 'mokelay-server-core/utils/execution-context'

/** Messenger owns its event log, participant epochs and discovery projections. */
export function messengerCapabilities(shared: CapabilityPolicy['errors']): CapabilityPolicy {
  const tables = (names: string[]) => names.map(name => 'feishu_admin.' + name)
  const writable = tables(['msg_conversation', 'msg_participant', 'msg_membership_epoch', 'msg_personal_state',
    'msg_event', 'msg_account_sync_state', 'msg_account_event', 'msg_account_conversation', 'msg_audit'])
  return {
    errors: {
      ...shared,
      GROUP_FULL: { statusCode: 409, message: '群成员数量已达到上限。' },
      CONTACT_UNAVAILABLE: { statusCode: 404, message: '联系人或资源不可用' },
      OFFBOARDING_NO_GROUP_SUCCESSOR: { statusCode: 409, message: '系统群没有可接任的有效成员。' },
    },
    blocks: ['read', 'page', 'count', 'aggregate', 'callDbFunction', 'update', 'create', 'upsert', 'assert', 'executeFragment', 'randomId', 'currentTime'],
    modules: ['messenger'],
    datasources: { Lark: { read: [...writable, ...tables(['member', 'tenant_account', 'msg_policy', 'msg_group_origin'])],
      writeFunctions: ['feishu_admin.lock_messenger_directory_tenant'], write: writable } },
  }
}

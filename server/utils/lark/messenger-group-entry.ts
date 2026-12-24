import type { ApplicationRelease } from 'mokelay-server-core/utils/application-release'

const entries = new Map([
  ['messenger_invite_create', 'inviteCreate'],
  ['messenger_invite_revoke', 'inviteRevoke'],
  ['messenger_join_apply', 'joinApply'],
  ['messenger_join_decide', 'joinDecide'],
  ['messenger_group_settings_get', 'groupSettingsGet'],
  ['messenger_group_settings_update', 'groupSettingsUpdate'],
  ['messenger_group_update', 'groupUpdate'],
  ['messenger_member_remove', 'memberRemove'],
  ['messenger_member_list', 'memberList'],
  ['messenger_member_role_update', 'memberRoleUpdate'],
  ['messenger_group_dissolve', 'groupDissolve'],
  ['messenger_group_leave', 'groupLeave'],
  ['messenger_owner_transfer', 'ownerTransfer'],
])

export function isMessengerGroupEntry(entry: ApplicationRelease['http'][number]): boolean {
  const name = entries.get(entry.uuid)
  const kinds = entry.credentialKinds ?? ['cookie']
  return !!name && name === entry.origin.operationId && entry.module === 'messenger'
    && entry.method === (name === 'memberList' || name === 'groupSettingsGet' ? 'GET' : 'POST') && entry.path === '/api/lark/' + entry.uuid
    && entry.auth === 'session' && entry.transport === 'json' && !entry.routing && !entry.protocolPolicy
    && !entry.servicePolicy && !entry.staffPolicy && !entry.accountContext && kinds.length > 0
    && kinds.every(kind => kind === 'cookie' || kind === 'bearer')
}

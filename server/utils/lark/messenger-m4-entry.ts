import type { ApplicationRelease } from 'mokelay-server-core/utils/application-release'

const entries = new Map([
  ['messenger_message_hide', 'messageHide'],
  ['messenger_reaction_put', 'reactionPut'],
  ['messenger_reaction_delete', 'reactionDelete'],
  ['messenger_thread_follow', 'threadFollow'],
  ['messenger_pin_list', 'pinList'],
  ['messenger_pin_put', 'pinPut'],
  ['messenger_pin_delete', 'pinDelete'],
  ['messenger_personal_state_update', 'personalStateUpdate'],
  ['messenger_mark_put', 'markPut'],
  ['messenger_mark_delete', 'markDelete'],
  ['messenger_label_list', 'labelList'],
  ['messenger_label_create', 'labelCreate'],
  ['messenger_label_delete', 'labelDelete'],
  ['messenger_label_assign', 'labelAssign'],
])

export function isMessengerM4SessionEntry(entry: ApplicationRelease['http'][number]): boolean {
  const name = entries.get(entry.uuid)
  const kinds = entry.credentialKinds ?? ['cookie']
  return !!name && name === entry.origin.operationId && entry.module === 'messenger'
    && entry.method === (name === 'labelList' || name === 'pinList' ? 'GET' : 'POST') && entry.path === '/api/lark/' + entry.uuid
    && entry.auth === 'session' && entry.transport === 'json' && !entry.routing && !entry.protocolPolicy
    && !entry.servicePolicy && !entry.staffPolicy && !entry.accountContext && kinds.length > 0
    && kinds.every(kind => kind === 'cookie' || kind === 'bearer')
}

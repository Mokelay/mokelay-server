import type { ApplicationRelease } from 'mokelay-server-core/utils/application-release'

const entries = new Map([
  ['messenger_mention_list', 'mentionList'],
  ['messenger_notification_list', 'notificationList'],
  ['messenger_urgent_create', 'urgentCreate'],
  ['messenger_urgent_ack', 'urgentAck'],
])

export function isMessengerAlertEntry(entry: ApplicationRelease['http'][number]): boolean {
  const name = entries.get(entry.uuid)
  const kinds = entry.credentialKinds ?? ['cookie']
  return !!name && name === entry.origin.operationId && entry.module === 'messenger'
    && entry.method === (name === 'mentionList' || name === 'notificationList' ? 'GET' : 'POST') && entry.path === '/api/lark/' + entry.uuid
    && entry.auth === 'session' && entry.transport === 'json' && !entry.routing && !entry.protocolPolicy
    && !entry.servicePolicy && !entry.staffPolicy && !entry.accountContext && kinds.length > 0
    && kinds.every(kind => kind === 'cookie' || kind === 'bearer')
}

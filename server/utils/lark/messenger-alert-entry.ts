import type { ApplicationRelease } from 'mokelay-server-core/utils/application-release'

const entries = new Map([
  ['b80b6c9e-d990-5c64-86d1-88f45dc7507d', 'mentionList'],
  ['0af188c2-7171-5b38-9007-dc60cdea6ada', 'notificationList'],
  ['04837857-5146-59c5-920b-ff286b3427d2', 'urgentCreate'],
  ['38d25a9c-52de-5694-b519-d3cb623d1024', 'urgentAck'],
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

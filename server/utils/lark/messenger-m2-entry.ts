import type { ApplicationRelease } from 'mokelay-server-core/utils/application-release'

/** Only the reviewed JSON bindings may use the ordinary Messenger session. */
const commands: Record<string, readonly [string, 'GET' | 'POST']> = {
  'messenger_message_forward': ['messageForward', 'POST'],
  'messenger_message_edit': ['messageEdit', 'POST'],
  'messenger_message_recall': ['messageRecall', 'POST'],
  'messenger_message_list': ['messageList', 'GET'],
  'messenger_message_send': ['messageSend', 'POST'],
}

export function isMessengerM2SessionEntry(entry: ApplicationRelease['http'][number]): boolean {
  const known = commands[entry.uuid]
  const kinds = entry.credentialKinds ?? ['cookie']
  return !!known && entry.module === 'messenger' && entry.auth === 'session' && entry.transport === 'json'
    && entry.method === known[1] && entry.path === '/api/lark/' + entry.uuid && entry.origin.operationId === known[0]
    && !entry.routing && !entry.protocolPolicy && !entry.servicePolicy && !entry.staffPolicy && !entry.accountContext
    && kinds.length > 0 && kinds.every(kind => kind === 'cookie' || kind === 'bearer')
}

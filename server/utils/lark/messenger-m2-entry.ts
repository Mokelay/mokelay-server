import type { ApplicationRelease } from 'mokelay-server-core/utils/application-release'

/** Only the reviewed JSON bindings may use the ordinary Messenger session. */
const commands: Record<string, readonly [string, 'GET' | 'POST']> = {
  'd4a8c622-a69e-534d-8764-b67ac366a626': ['messageForward', 'POST'],
  '25aa0114-8c18-57db-b5cd-bb64ebca8fa9': ['messageEdit', 'POST'],
  'b32137f7-3443-5477-aff5-1a3b11dcfbd7': ['messageRecall', 'POST'],
  '28d9d0d8-7a6a-50ed-98e9-c37e6b7f46c6': ['messageList', 'GET'],
  'b418631b-aefe-529a-845d-ad3e41431137': ['messageSend', 'POST'],
}

export function isMessengerM2SessionEntry(entry: ApplicationRelease['http'][number]): boolean {
  const known = commands[entry.uuid]
  const kinds = entry.credentialKinds ?? ['cookie']
  return !!known && entry.module === 'messenger' && entry.auth === 'session' && entry.transport === 'json'
    && entry.method === known[1] && entry.path === '/api/lark/' + entry.uuid && entry.origin.operationId === known[0]
    && !entry.routing && !entry.protocolPolicy && !entry.servicePolicy && !entry.staffPolicy && !entry.accountContext
    && kinds.length > 0 && kinds.every(kind => kind === 'cookie' || kind === 'bearer')
}

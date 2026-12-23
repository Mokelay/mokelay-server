import type { ApplicationRelease } from 'mokelay-server-core/utils/application-release'

export const realtimeTicketUuid = 'b8ac8a12-c8ed-5f3e-9a1d-5229765dafd1'

export function isMessengerM3SessionEntry(entry: ApplicationRelease['http'][number]): boolean {
  return entry.uuid === realtimeTicketUuid && entry.module === 'messenger' && entry.auth === 'session'
    && entry.transport === 'json' && entry.method === 'POST' && entry.path === '/api/lark/' + entry.uuid
    && entry.origin.operationId === 'realtimeTicket' && !entry.routing && !entry.protocolPolicy
    && !entry.servicePolicy && !entry.staffPolicy && !entry.accountContext
    && (entry.credentialKinds ?? ['cookie']).length > 0
    && (entry.credentialKinds ?? ['cookie']).every(kind => kind === 'cookie' || kind === 'bearer')
}

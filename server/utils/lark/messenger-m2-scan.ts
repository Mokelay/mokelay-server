import type { ApplicationRelease } from 'mokelay-server-core/utils/application-release'

const uuid = '0649191a-9339-57b2-a3d9-0425cb5271bf'
/** Only the registered Files scanner may submit this Messenger upload projection. */
export function isMessengerScanEntry(entry: ApplicationRelease['http'][number]): boolean {
  return entry.module === 'messenger' && entry.auth === 'service' && entry.servicePolicy === 'files.scan.result'
    && entry.method === 'POST' && entry.transport === 'json' && entry.uuid === uuid && entry.path === '/api/lark/'+uuid
    && entry.origin.operationId === 'scanResult' && entry.origin.method === 'POST'
    && entry.origin.path === '/api/messenger/v1/internal/uploads/{upload_id}/scan-result'
    && !entry.credentialKinds && !entry.routing && !entry.protocolPolicy && !entry.staffPolicy && !entry.accountContext
}


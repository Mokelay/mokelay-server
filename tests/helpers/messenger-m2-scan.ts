import type { ApplicationRelease } from 'mokelay-server-core/utils/application-release'
import { messengerM2ErrorMap } from './messenger-m2-release'
const uuid='0649191a-9339-57b2-a3d9-0425cb5271bf'
export const scanEntry: ApplicationRelease['http'][number] = {
  uuid,module:'messenger',method:'POST',path:'/api/lark/'+uuid,transport:'json',auth:'service',
  servicePolicy:'files.scan.result',
  origin:{operationId:'scanResult',method:'POST',path:'/api/messenger/v1/internal/uploads/{upload_id}/scan-result'},
  errorMap:{...messengerM2ErrorMap,JOB_RECEIPT_CONFLICT:'IDEMPOTENCY_CONFLICT',FILE_SCAN_OBSOLETE:'NOT_FOUND',FILE_SCAN_UNAVAILABLE:'RETRY_LATER',FILE_SCAN_RESULT_INVALID:'ATTACHMENT_REJECTED'},
}

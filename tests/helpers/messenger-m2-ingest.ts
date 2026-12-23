import type { ApplicationRelease } from 'mokelay-server-core/utils/application-release'
import { messengerM2ErrorMap } from './messenger-m2-release'
const uuid='fa1eeec5-c5e5-5642-96a4-2696b5c0e702'
export const ingestEntry: ApplicationRelease['http'][number] = {
  uuid,module:'messenger',method:'POST',path:'/api/lark/'+uuid,transport:'json',auth:'service',
  servicePolicy:'messenger.service.ingest',
  origin:{operationId:'serviceMessageIngest',method:'POST',path:'/api/messenger/v1/internal/service-messages'},
  errorMap:messengerM2ErrorMap,
}

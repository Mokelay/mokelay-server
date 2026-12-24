import type { ApplicationRelease } from 'mokelay-server-core/utils/application-release'
import { messengerM2ErrorMap } from './messenger-m2-release'
const uuid='messenger_service_message_ingest'
export const ingestEntry: ApplicationRelease['http'][number] = {
  uuid,module:'messenger',method:'POST',path:'/api/lark/'+uuid,transport:'json',auth:'service',
  servicePolicy:'messenger.service.ingest',
  origin:{operationId:'serviceMessageIngest',method:'POST',path:'/api/messenger/v1/internal/service-messages'},
  errorMap:messengerM2ErrorMap,
}

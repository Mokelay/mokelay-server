import type { ApplicationRelease } from 'mokelay-server-core/utils/application-release'
import { messengerM2ErrorMap } from './messenger-m2-release'
const uuid='messenger_message_forward'
export const forwardEntry: ApplicationRelease['http'][number] = {
  uuid,module:'messenger',method:'POST',path:'/api/lark/'+uuid,transport:'json',auth:'session',credentialKinds:['cookie','bearer'],
  origin:{operationId:'messageForward',method:'POST',path:'/api/messenger/v1/conversations/{conversation_id}/forwards'},
  errorMap:{...messengerM2ErrorMap,SPEAK_FORBIDDEN:'FORBIDDEN',FILE_UNAVAILABLE:'FORWARD_SOURCE_UNAVAILABLE',ATTACHMENT_NOT_READY:'FORWARD_SOURCE_UNAVAILABLE'},
}

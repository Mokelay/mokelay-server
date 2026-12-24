import type { ApplicationRelease } from 'mokelay-server-core/utils/application-release'
import { messengerM2ErrorMap } from './messenger-m2-release'
const specs = [
  ['attachmentGet', 'messenger_attachment_get', 'GET', '/attachments/{attachment_id}/content', 'files.download'],
  ['uploadCreate', 'messenger_upload_create', 'POST', '/conversations/{conversation_id}/uploads'],
  ['uploadStatus', 'messenger_upload_status', 'GET', '/uploads/{upload_id}'],
  ['uploadComplete', 'messenger_upload_complete', 'POST', '/uploads/{upload_id}/complete'],
  ['uploadContent', 'messenger_upload_content', 'PUT', '/uploads/{upload_id}/content', 'files.upload'],
] as const
export const attachmentErrors = { ...messengerM2ErrorMap, VALIDATION:'VALIDATION_FAILED', FILE_NOT_READY:'ATTACHMENT_NOT_READY',
  FILE_REJECTED:'ATTACHMENT_REJECTED', FILE_LIMIT_EXCEEDED:'ATTACHMENT_REJECTED' }
export const attachmentEntries: ApplicationRelease['http'] = specs.map(([operationId, uuid, method, path, protocolPolicy]) => ({
  uuid, method, module:'messenger', auth:'session', credentialKinds:['cookie','bearer'], path:'/api/lark/'+uuid,
  ...(protocolPolicy ? {transport:'protocol',protocolPolicy} : {transport:'json'}),
  origin:{operationId,method,path:'/api/messenger/v1'+path},errorMap:attachmentErrors,
}))

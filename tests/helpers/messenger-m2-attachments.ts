import type { ApplicationRelease } from 'mokelay-server-core/utils/application-release'
import { messengerM2ErrorMap } from './messenger-m2-release'
const specs = [
  ['attachmentGet', '48db0ffb-80ae-5d2a-851a-c6e2359e8705', 'GET', '/attachments/{attachment_id}/content', 'files.download'],
  ['uploadCreate', '48e2fead-9bdf-567c-9abc-323547662859', 'POST', '/conversations/{conversation_id}/uploads'],
  ['uploadStatus', '70da5d69-6ca2-5291-b309-b8e968753f45', 'GET', '/uploads/{upload_id}'],
  ['uploadComplete', 'be552d3c-364b-54d8-b962-b61db0af823a', 'POST', '/uploads/{upload_id}/complete'],
  ['uploadContent', '5f374f2a-770d-5a62-88ff-c02dbd355838', 'PUT', '/uploads/{upload_id}/content', 'files.upload'],
] as const
export const attachmentErrors = { ...messengerM2ErrorMap, VALIDATION:'VALIDATION_FAILED', FILE_NOT_READY:'ATTACHMENT_NOT_READY',
  FILE_REJECTED:'ATTACHMENT_REJECTED', FILE_LIMIT_EXCEEDED:'ATTACHMENT_REJECTED' }
export const attachmentEntries: ApplicationRelease['http'] = specs.map(([operationId, uuid, method, path, protocolPolicy]) => ({
  uuid, method, module:'messenger', auth:'session', credentialKinds:['cookie','bearer'], path:'/api/lark/'+uuid,
  ...(protocolPolicy ? {transport:'protocol',protocolPolicy} : {transport:'json'}),
  origin:{operationId,method,path:'/api/messenger/v1'+path},errorMap:attachmentErrors,
}))

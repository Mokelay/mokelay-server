import { readFile } from 'node:fs/promises'
import type { ApplicationRelease } from 'mokelay-server-core/utils/application-release'
import { larkCandidateRelease } from './lark-candidate-release'
import { messengerM1ErrorMap } from './messenger-m1-release'

const uuid='42dbcfa4-379f-5119-9cf1-5c3f3aa6d5e2'
export const orgEntry: ApplicationRelease['http'][number]={
  uuid,module:'messenger',method:'POST',path:'/api/lark/'+uuid,transport:'json',auth:'service',
  servicePolicy:'messenger.organization.sync',
  errorMap:{...messengerM1ErrorMap,INVALID_SERVICE_SIGNATURE:'SERVICE_FORBIDDEN'},
  origin:{operationId:'organizationSync',method:'POST',path:'/api/messenger/v1/internal/organization-events'},
}
export async function messengerOrganizationRelease(){
  if(process.env.LARK_MESSENGER_RELEASE){
    const readAsset=(path:string)=>readFile('server/assets/lark/'+path,'utf8')
    const manifest:ApplicationRelease=JSON.parse(await readAsset('manifest.json'))
    if(manifest.releaseId!==process.env.LARK_MESSENGER_RELEASE)throw Error('Release mismatch')
    return {manifest,readAsset}
  }
  return larkCandidateRelease([orgEntry],{[uuid]:'apis/messenger_organization_sync.json'},'messenger-organization-development',[],
    ['contracts/messenger/organization-sync.request.json','contracts/messenger/organization-sync.response.json'])
}

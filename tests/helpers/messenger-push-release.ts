import { larkCandidateRelease } from './lark-candidate-release'
import { messengerM1ErrorMap } from './messenger-m1-release'
import type { ApplicationRelease } from 'mokelay-server-core/utils/application-release'
import { readFile } from 'node:fs/promises'
export const pushRegister='0e8e5232-93cb-5cce-8713-4678589a43f1',pushDelete='5adae544-edfa-54e3-a32e-3d0d2d016a5c'
export async function pushRelease(jobs=false) {
  if(process.env.LARK_MESSENGER_RELEASE){
    const readAsset=(path:string)=>readFile('server/assets/lark/'+path,'utf8')
    const manifest=JSON.parse(await readAsset('manifest.json')) as ApplicationRelease
    if(manifest.releaseId!==process.env.LARK_MESSENGER_RELEASE)throw new Error('Messenger release ID mismatch')
    return {manifest,readAsset}
  }
  const entries:ApplicationRelease['http']=[pushRegister,pushDelete].map(uuid=>({uuid,module:'messenger',method:'POST',
    path:'/api/lark/'+uuid,transport:'json',credentialKinds:['bearer'],auth:'session',errorMap:messengerM1ErrorMap,
    origin:{operationId:uuid===pushRegister?'devicePushRegister':'devicePushDelete',method:uuid===pushRegister?'PUT':'DELETE',path:'/api/messenger/v1/devices/push'}}))
  const paths:Record<string,string>={[pushRegister]:'apis/messenger_device_push_register.json',[pushDelete]:'apis/messenger_device_push_delete.json'}
  return larkCandidateRelease(entries,paths,'messenger-push-candidate',jobs?['jobs/messenger.push_dispatch.json','jobs/messenger.push.json']:[],
    ['contracts/messenger/device_push_register.request.json','contracts/messenger/device_push_delete.request.json','contracts/messenger/device_push.response.json'])
}

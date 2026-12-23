import { readFile } from 'node:fs/promises'
import { type ApplicationRelease } from 'mokelay-server-core/utils/application-release'
import { larkCandidateRelease } from './lark-candidate-release'
import { pushRegister,pushRelease } from './messenger-push-release'

const read=(asset:string)=>readFile('server/assets/lark/'+asset,'utf8')
export const revoke='14137738-dab6-5d02-8a6f-3ef0fcbada05'
export async function pushRevokeCandidate(){
  if(process.env.LARK_MESSENGER_RELEASE)return pushRelease()
  const live=JSON.parse(await read('manifest.json')) as ApplicationRelease
  const entries=live.http.filter(e=>e.uuid===revoke||e.uuid===pushRegister)
  return larkCandidateRelease(entries,{[pushRegister]:'apis/messenger_device_push_register.json',
    [revoke]:'apis/auth_native_session_revoke.json'},'messenger-push-revocation-candidate')
}

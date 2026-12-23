import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { assetDigest, type ApplicationRelease } from 'mokelay-server-core/utils/application-release'
import { messengerM1ErrorMap, messengerM1Ids } from './messenger-m1-release'

const operations = {
  inviteCreate: ['75652e9c-c229-5d62-8fce-05d87bffa162', 'POST', 'groups/{conversation_id}/invites'],
  inviteRevoke: ['30c08713-0f4e-5ed9-9a99-e8018d4baf4b', 'DELETE', 'invites/{invite_id}'],
  joinApply: ['8a2c7e9c-4b11-565c-8083-5be293cc0ce6', 'POST', 'joins'],
  joinDecide: ['fa62fd5e-c768-59ed-9358-d762399105e2', 'POST', 'joins/{join_id}/decision'],
  groupSettingsGet: ['f9a80936-dd4f-5de0-9a50-405336673eda', 'GET', 'groups/{conversation_id}/settings'],
  groupSettingsUpdate: ['e355f03e-224d-53f9-b8a3-89c4b7810f3e', 'PUT', 'groups/{conversation_id}/settings'],
  groupUpdate: ['9707b291-63b7-504c-9f26-c89c8cad841d', 'PATCH', 'groups/{conversation_id}'],
  memberRemove: ['c7076e75-2706-5084-aad8-a5954b7353c7', 'DELETE', 'groups/{conversation_id}/members/{participant_id}'],
  memberList: ['7b1ac68c-e96a-52dc-b38d-73dbd406344d', 'GET', 'groups/{conversation_id}/members'],
  memberRoleUpdate: ['cba69a7d-203d-5e36-b04b-9c4c31860bad', 'PATCH', 'groups/{conversation_id}/members/{participant_id}/role'],
  groupDissolve: ['2b662e76-fba9-59e2-a0ae-0a58302de15c', 'POST', 'groups/{conversation_id}/dissolve'],
  groupLeave: ['63dcc8c1-d531-5dd8-b881-b7efb24b4ba5', 'POST', 'groups/{conversation_id}/leave'],
  ownerTransfer: ['25b986c8-7bd5-5ba3-9aa1-7a23124e8e64', 'POST', 'groups/{conversation_id}/owner'],
  groupCreate: [messengerM1Ids.groupCreate, 'POST', 'groups'],
} as const
export type GroupOperation = keyof typeof operations
export const endpoint = (operation: GroupOperation) => '/api/lark/' + operations[operation][0]

/** The web host applies normal authorization and preflight to every root. */
export async function messengerGroupRelease() {
  const root = resolve('server/assets/lark')
  const read = (path:string) => readFile(resolve(root, path), 'utf8')
  const active: ApplicationRelease = JSON.parse(await read('manifest.json'))
  if (process.env.LARK_MESSENGER_RELEASE) {
    if (active.releaseId !== process.env.LARK_MESSENGER_RELEASE) throw new Error('Messenger release ID mismatch')
    return { manifest:active, readAsset:(path:string)=>readFile(resolve(root,path),'utf8') }
  }
  const names = ['auth.browser.identity', 'auth.session.route', 'auth.session.identity', 'auth.native.route', 'auth.native.identity']
  const internal = active.internal!.filter(e => names.includes(e.name))
  const files = new Map<string,string>()
  const pending = new Map<string,string>()
  const assets: ApplicationRelease['assets'] = []
  const registered = new Set<string>()
  const add = (uuid:string) => {
    if (!registered.has(uuid)) pending.set(uuid,'apis/fragment/' + uuid + '.json')
  }
  internal.forEach(item => add(item.fragmentUuid))
  const http = (Object.keys(operations) as GroupOperation[]).map((operationId): ApplicationRelease['http'][number] => {
    const [uuid, method, path] = operations[operationId]
    const slug = operationId.replace(/[A-Z]/g, c => '_' + c.toLowerCase())
    pending.set(uuid,'apis/messenger_' + slug + '.json')
    return { uuid, module:'messenger', method: method==='GET' ? 'GET':'POST', path:endpoint(operationId),
      auth:'session', transport:'json', credentialKinds:['cookie','bearer'],
      errorMap:{ ...messengerM1ErrorMap, FILE_UNAVAILABLE:'NOT_FOUND' },
      origin:{operationId, method, path:'/api/messenger/v1/' + path} }
  })
  function visit(input:unknown) {
    if (typeof input !== 'object' || !input) return
    for (const [k,v] of Object.entries(input)) {
      if (k === 'fragmentUuid' && typeof v === 'string') add(v)
      else visit(v)
    }
  }
  for (const [uuid, path] of pending) {
    const body = await read(path)
    const json = JSON.parse(body)
    if (json.uuid !== uuid) throw new Error('Asset identity mismatch ' + path)
    registered.add(uuid)
    files.set(path,body)
    assets.push({ uuid, module:json.module, path, sha256:assetDigest(body), kind:json.fragment ? 'fragment' : 'endpoint' })
    visit(json.blocks)
  }
  const manifest:ApplicationRelease = { schemaVersion:1, application:'lark', status:'published',
    releaseId:'messenger-group-development', http, internal, assets }
  files.set('manifest.json',JSON.stringify(manifest))
  return { manifest, readAsset:async(path:string) => {
    if (!files.has(path)) throw new Error('Unregistered asset ' + path)
    return files.get(path)!
  } }
}

import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { assetDigest, type ApplicationRelease } from 'mokelay-server-core/utils/application-release'
import { messengerM1ErrorMap, messengerM1Ids } from './messenger-m1-release'

const operations = {
  messageHide: ['34ca088d-b50f-5ad9-b467-69b81fc2e96b', 'PUT', 'messages/{message_id}/hidden'],
  reactionPut: ['398de917-4dda-58b2-b281-cb1045b14ae9', 'PUT', 'messages/{message_id}/reactions/{emoji}'],
  reactionDelete: ['90ea3d91-9d8e-518d-b0ff-11554ee0b5ef', 'DELETE', 'messages/{message_id}/reactions/{emoji}'],
  threadFollow: ['4cb35d73-ffcf-5a66-aeb5-6df1fa9f440c', 'PUT', 'messages/{message_id}/follow'],
  pinList: ['e2fe433b-1517-52d2-80dd-a5211bd811a0', 'GET', 'groups/{conversation_id}/pins'],
  pinPut: ['89ed216b-be6e-5fe3-8b60-f48b0fcbc7a1', 'PUT', 'messages/{message_id}/pin'],
  pinDelete: ['cc4bf486-0047-57ad-a845-4669d0964061', 'DELETE', 'messages/{message_id}/pin'],
  personalStateUpdate: ['eb1e394d-e8f8-5b6a-841a-337e59e2800a', 'PATCH', 'conversations/{conversation_id}/personal-state'],
  markPut: ['000c0852-4901-5f28-b164-40d2e8b8cbb0', 'PUT', 'messages/{message_id}/mark'],
  markDelete: ['2c68a64a-4e33-52c9-8011-607d9ee334aa', 'DELETE', 'messages/{message_id}/mark'],
  labelList: ['9fa49c5a-70ad-5181-8dce-835a6513ecc4', 'GET', 'labels'],
  labelCreate: ['91836303-5fa9-5d01-bae8-39a3a52f4301', 'POST', 'labels'],
  labelAssign: ['7dd02659-9ec9-5bb6-bfe3-ac6219785095', 'PUT', 'labels/{label_id}/conversations/{conversation_id}'],
  labelDelete: ['b7fea5e2-998b-5146-aa6a-8f278d49edd6', 'DELETE', 'labels/{label_id}'],
  groupCreate: [messengerM1Ids.groupCreate, 'POST', 'groups'],
} as const
export type M4Operation = keyof typeof operations
export const endpoint = (operation: M4Operation) => '/api/lark/' + operations[operation][0]

/** The web host applies normal authorization and preflight to every root. */
export async function messengerM4Release() {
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
  const http = (Object.keys(operations) as M4Operation[]).map((operationId): ApplicationRelease['http'][number] => {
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
    releaseId:'messenger-m4-development', http, internal, assets }
  files.set('manifest.json',JSON.stringify(manifest))
  return { manifest, readAsset:async(path:string) => {
    if (!files.has(path)) throw new Error('Unregistered asset ' + path)
    return files.get(path)!
  } }
}

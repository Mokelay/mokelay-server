import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { assetDigest, type ApplicationRelease } from 'mokelay-server-core/utils/application-release'
import { messengerM1ErrorMap, messengerM1Ids } from './messenger-m1-release'

const operations = {
  messageHide: ['messenger_message_hide', 'PUT', 'messages/{message_id}/hidden'],
  reactionPut: ['messenger_reaction_put', 'PUT', 'messages/{message_id}/reactions/{emoji}'],
  reactionDelete: ['messenger_reaction_delete', 'DELETE', 'messages/{message_id}/reactions/{emoji}'],
  threadFollow: ['messenger_thread_follow', 'PUT', 'messages/{message_id}/follow'],
  pinList: ['messenger_pin_list', 'GET', 'groups/{conversation_id}/pins'],
  pinPut: ['messenger_pin_put', 'PUT', 'messages/{message_id}/pin'],
  pinDelete: ['messenger_pin_delete', 'DELETE', 'messages/{message_id}/pin'],
  personalStateUpdate: ['messenger_personal_state_update', 'PATCH', 'conversations/{conversation_id}/personal-state'],
  markPut: ['messenger_mark_put', 'PUT', 'messages/{message_id}/mark'],
  markDelete: ['messenger_mark_delete', 'DELETE', 'messages/{message_id}/mark'],
  labelList: ['messenger_label_list', 'GET', 'labels'],
  labelCreate: ['messenger_label_create', 'POST', 'labels'],
  labelAssign: ['messenger_label_assign', 'PUT', 'labels/{label_id}/conversations/{conversation_id}'],
  labelDelete: ['messenger_label_delete', 'DELETE', 'labels/{label_id}'],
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

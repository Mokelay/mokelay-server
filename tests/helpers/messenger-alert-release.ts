import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { assetDigest, type ApplicationRelease } from 'mokelay-server-core/utils/application-release'
import { messengerM2Ids } from './messenger-m2-release'
import { messengerM1ErrorMap, messengerM1Ids } from './messenger-m1-release'

const operations = {
  mentionList: ['b80b6c9e-d990-5c64-86d1-88f45dc7507d', 'GET', 'mentions'],
  notificationList: ['0af188c2-7171-5b38-9007-dc60cdea6ada', 'GET', 'notifications'],
  urgentCreate: ['04837857-5146-59c5-920b-ff286b3427d2', 'POST', 'messages/{message_id}/urgent'],
  urgentAck: ['38d25a9c-52de-5694-b519-d3cb623d1024', 'PUT', 'urgent/{urgent_id}/ack'],
  messageSend: [messengerM2Ids.messageSend,'POST','conversations/{conversation_id}/messages'],
  groupCreate: [messengerM1Ids.groupCreate, 'POST', 'groups'],
} as const
export type AlertOperation = keyof typeof operations
export const endpoint = (operation: AlertOperation) => '/api/lark/' + operations[operation][0]

/** The web host applies normal authorization and preflight to every root. */
export async function messengerAlertRelease() {
  const root = resolve('server/assets/lark')
  const read = (path:string) => readFile(process.env.LARK_ALERT_CANDIDATE && path.endsWith('/messenger__message_insert.json')
    ? resolve(process.env.LARK_ALERT_CANDIDATE,'messenger__message_insert.json') : resolve(root, path), 'utf8')
  const active: ApplicationRelease = JSON.parse(await read('manifest.json'))
  if (process.env.LARK_MESSENGER_RELEASE) {
    if (active.releaseId !== process.env.LARK_MESSENGER_RELEASE || process.env.LARK_ALERT_CANDIDATE) {
      throw new Error('Expected the exact published Messenger release without a candidate override')
    }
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
  add('messenger__alert_project')
  for (const [kind,path] of [['job','jobs/messenger.notification.json'],['contract','contracts/messenger/notification.job.json']] as const) {
    const body = await read(path)
    files.set(path, body)
    assets.push({ kind, module:'messenger', path, sha256:assetDigest(body) })
  }
  const http = (Object.keys(operations) as AlertOperation[]).map((operationId): ApplicationRelease['http'][number] => {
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
    releaseId:'messenger-alert-development', http, internal, assets }
  files.set('manifest.json',JSON.stringify(manifest))
  return { manifest, readAsset:async(path:string) => {
    if (!files.has(path)) throw new Error('Unregistered asset ' + path)
    return files.get(path)!
  } }
}

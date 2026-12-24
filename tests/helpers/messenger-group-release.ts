import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { assetDigest, type ApplicationRelease } from 'mokelay-server-core/utils/application-release'
import { messengerM1ErrorMap, messengerM1Ids } from './messenger-m1-release'

const operations = {
  inviteCreate: ['messenger_invite_create', 'POST', 'groups/{conversation_id}/invites'],
  inviteRevoke: ['messenger_invite_revoke', 'DELETE', 'invites/{invite_id}'],
  joinApply: ['messenger_join_apply', 'POST', 'joins'],
  joinDecide: ['messenger_join_decide', 'POST', 'joins/{join_id}/decision'],
  groupSettingsGet: ['messenger_group_settings_get', 'GET', 'groups/{conversation_id}/settings'],
  groupSettingsUpdate: ['messenger_group_settings_update', 'PUT', 'groups/{conversation_id}/settings'],
  groupUpdate: ['messenger_group_update', 'PATCH', 'groups/{conversation_id}'],
  memberRemove: ['messenger_member_remove', 'DELETE', 'groups/{conversation_id}/members/{participant_id}'],
  memberList: ['messenger_member_list', 'GET', 'groups/{conversation_id}/members'],
  memberRoleUpdate: ['messenger_member_role_update', 'PATCH', 'groups/{conversation_id}/members/{participant_id}/role'],
  groupDissolve: ['messenger_group_dissolve', 'POST', 'groups/{conversation_id}/dissolve'],
  groupLeave: ['messenger_group_leave', 'POST', 'groups/{conversation_id}/leave'],
  ownerTransfer: ['messenger_owner_transfer', 'POST', 'groups/{conversation_id}/owner'],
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

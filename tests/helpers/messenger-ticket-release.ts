import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { assetDigest, type ApplicationRelease } from 'mokelay-server-core/utils/application-release'
import { messengerM1ErrorMap } from './messenger-m1-release'
import { realtimeTicketUuid } from '../../server/utils/lark/messenger-m3-entry'

/** A dependency-closed authentication release. Tests do not publish business
 * commands or count traffic on this subset as complete protocol acceptance. */
export async function messengerTicketRelease(business=false,discovery=false) {
  const root = resolve('server/assets/lark')
  const read = (path: string) => readFile(resolve(root, path), 'utf8')
  const active = JSON.parse(await read('manifest.json')) as ApplicationRelease
  const internal = active.internal!.filter(({ name }) => ['auth.browser.identity','auth.session.route','auth.session.identity','auth.native.route','auth.native.identity'].includes(name))
  internal.push({ name:'messenger.realtime.route', module:'messenger', fragmentUuid:'messenger__realtime_ticket_route' },
    { name:'messenger.realtime.guard', module:'auth', fragmentUuid:'auth__realtime_revalidate' })
  if (discovery) internal.push({name:'messenger.realtime.discovery.open',module:'messenger',fragmentUuid:'messenger__realtime_discovery_open'},
    {name:'messenger.realtime.discovery.pull',module:'messenger',fragmentUuid:'messenger__realtime_discovery_pull'})
  const http: ApplicationRelease['http'] = [{ uuid:realtimeTicketUuid, module:'messenger', method:'POST',
    path:'/api/lark/'+realtimeTicketUuid, transport:'json', auth:'session', credentialKinds:['cookie','bearer'],
    errorMap:messengerM1ErrorMap,origin:{ operationId:'realtimeTicket', method:'POST', path:'/api/messenger/v1/realtime/tickets' } }]
  const files = new Map<string, string>()
  const assets: ApplicationRelease['assets'] = []
  function add(path:string, text:string, kind:ApplicationRelease['assets'][number]['kind'], module:string, uuid?:string) {
    files.set(path,text)
    assets.push({path,kind,module,...(uuid ? {uuid}:{}),sha256:assetDigest(text)})
  }
  const ws = JSON.parse(await read('ws/messenger.json'))
  if (!business) ws.frames = ws.frames.filter((f:{type:string}) => ['authenticate','session.ready','error','sync.required','ping','pong'].includes(f.type))
  add('ws/messenger.json',JSON.stringify(ws),'websocket','messenger')
  for(const frame of ws.frames) add(frame.contract,await read(frame.contract),'contract','messenger')
  for(const name of ['realtime_principal','realtime_ticket.request','realtime_ticket.response']) {
    const path = 'contracts/messenger/'+name+'.json'
    add(path,await read(path),'contract','messenger')
  }
  const endpoints = new Map([[realtimeTicketUuid, 'apis/messenger_realtime_ticket.json']])
  if (discovery) {
    const snapshot=active.http.find(e=>e.module==='messenger' && e.origin.operationId==='syncSnapshot')
    if (!snapshot) throw new Error('Unregistered syncSnapshot')
    http.push(snapshot)
    endpoints.set(snapshot.uuid,'apis/messenger_sync_snapshot.json')
  }
  if (business) {
    for (const [file,method,path] of [
      ['group_create','POST','/groups'],['message_send','POST','/conversations/{conversation_id}/messages'],
      ['read_update','PUT','/conversations/{conversation_id}/read'],['delivery_ack','PUT','/delivery-acks'],
      ['sync_batch','POST','/sync/batch'],
    ] as const) {
      const filePath='apis/messenger_'+file+'.json'
      const {uuid,alias}=JSON.parse(await read(filePath))
      endpoints.set(uuid,filePath)
      http.push({uuid,module:'messenger',method:'POST',path:'/api/lark/'+uuid,transport:'json',auth:'session',
        credentialKinds:['cookie','bearer'],errorMap:{...messengerM1ErrorMap,FILE_UNAVAILABLE:'NOT_FOUND'},
        origin:{operationId:alias,method,path:'/api/messenger/v1'+path}})
    }
  }
  const pending = [...internal.map(e => e.fragmentUuid),...endpoints.keys(),
    ...ws.frames.flatMap((f:{fragmentUuid?:string})=>f.fragmentUuid?[f.fragmentUuid]:[])]
  function dependencies(value:unknown) {
    if (value && typeof value === 'object') for (const [key,v] of Object.entries(value)) {
      if (key === 'fragmentUuid' && typeof v === 'string') pending.push(v)
      else dependencies(v)
    }
  }
  while (pending.length) {
    const uuid = pending.pop()!
    const path = endpoints.get(uuid) ?? 'apis/fragment/'+uuid+'.json'
    if (files.has(path)) continue
    const text = await read(path), def = JSON.parse(text)
    if (def.uuid !== uuid) throw new Error('Unmatched realtime dependency')
    add(path,text,def.fragment?'fragment':'endpoint',def.module,uuid)
    dependencies(def)
  }
  const manifest: ApplicationRelease = { schemaVersion:1,application:'lark',releaseId:business?'messenger-ws-development':'messenger-ticket-development',
    status:'published',http,internal,assets }
  return {manifest,readAsset:async(path:string)=>{
    if(path==='manifest.json') return JSON.stringify(manifest)
    if (!files.has(path)) throw new Error('Unregistered realtime path '+path)
    return files.get(path)!
  }}
}

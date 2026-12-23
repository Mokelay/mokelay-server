import type {Hooks,Peer} from 'crossws'
import {createDocsRealtimeHooks,docsFrameBytes,docsPath} from './docs-socket'
import {createMessengerRealtimeHooks} from './messenger-m3-socket'
import type {MessengerHost} from './messenger-ws-commands'

export function createLarkRealtimeHooks(host:MessengerHost,ready:()=>boolean,pollMs?:number){
 const messenger=createMessengerRealtimeHooks(host,ready,pollMs)
 const docs=createDocsRealtimeHooks(host,ready,pollMs)
 const choose=(peer:Peer)=>peer.context?.docs?docs.hooks:messenger.hooks
 const hooks:Partial<Hooks>={
   upgrade:(request)=>(new URL(request.url).pathname===docsPath?docs:messenger).hooks.upgrade!(request),
   open:(peer)=>choose(peer).open!(peer),
   close:(peer,details)=>choose(peer).close!(peer,details),
   error:(peer,err)=>choose(peer).error!(peer,err),
 }
 // crossws shares one transport reassembly cap. Individual listeners also
 // enforce each protocol's own (possibly lower) limit before parsing JSON.
 return {hooks,serverOptions:{maxPayload:Math.max(docsFrameBytes,messenger.serverOptions.maxPayload),perMessageDeflate:false},
   stop(){docs.stop();messenger.stop()}}
}

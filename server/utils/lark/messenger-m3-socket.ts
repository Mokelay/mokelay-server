import { messengerContentError } from './messenger-content-error'
import type { Hooks, Peer } from 'crossws'
import { randomUUID } from 'node:crypto'
import { toMokelayErrorResponse } from 'mokelay-server-core/utils/mokelay-error'
import { onMessengerCommit, wakeMessenger } from './messenger-wakeup'
import { larkPublicOrigins } from './application'
import { enforceFrame, frameBytes, MessengerConnection, messengerProtocol, messengerSocketPath,
  queueBytes, realtimeDefinition, type Frame, type MessengerHost } from './messenger-ws-commands'

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i
const unauthorized = new Set(['UNAUTHENTICATED','SESSION_REVOKED','SESSION_EXPIRED','TICKET_EXPIRED',
  'TICKET_ALREADY_CONSUMED','DEVICE_MISMATCH','DEVICE_BLOCKED','ACCOUNT_RESTRICTED'])
const invalid = new Set(['PROCESSOR_VALIDATION_FAILED','FRAGMENT_PARAMETER_MISSING','REQUEST_INVALID_BODY','INVALID_ARGUMENT'])
const denied = new Set(['FORBIDDEN','TENANT_FROZEN','PERMISSION_DENIED','MEMBERSHIP_REVOKED'])
function failure(error:unknown, request_id:string, authenticated:boolean): {frame:Frame,close?:number} {
  if (!uuid.test(request_id)) request_id=randomUUID()
  const result=messengerContentError(toMokelayErrorResponse(error).error, 'ws')
  const code=invalid.has(result.code)?'VALIDATION_FAILED':result.code
  if (code==='APPLICATION_RELEASE_INVALID'||code==='BACKPRESSURE') {
    return {frame:{type:'sync.required',request_id,payload:{code:'SYNC_REQUIRED',
      reason:code==='BACKPRESSURE'?'backpressure':'server_restart'}},close:code==='BACKPRESSURE'?4429:1012}
  }
  const internal=/^(?:INTERNAL_ERROR|RUNTIME_|BLOCK_|API_JSON_|PROCESSOR_|FRAGMENT_|CONTROLLER_)/.test(code)
  const close=internal?1011:denied.has(code)?4403:!authenticated||unauthorized.has(code)?4401:undefined
  return {frame:{type:'error',request_id,payload:{request_id,code:internal?'INTERNAL_ERROR':code,
    message:internal?'服务暂时不可用。':code==='VALIDATION_FAILED'?'实时消息格式无效。':result.message,
    retryable:internal||code==='IN_PROGRESS'}},close}
}

// Public Node crossws peer websocket API retains the text/binary distinction
// that the adapter's normalized Message.rawData erases for Node Buffers.
type Socket = { on(event:'message', listener:(data:Buffer,isBinary:boolean)=>void):void }
export function createMessengerRealtimeHooks(host:MessengerHost, ready:()=>boolean, pollMs=2000) {
  const sockets = new Map<Peer,()=>void>()
  const reservations = new Set<symbol>()
  let stopped=false, preparing=0
  const hooks:Partial<Hooks> = {
    async upgrade(request) {
      const url=new URL(request.url),headers=request.headers
      if(url.pathname!==messengerSocketPath || url.search || url.hash || url.username || url.password
        || headers.has('authorization') || headers.has('x-account-context')
        || headers.get('sec-websocket-protocol')!==messengerProtocol) return new Response(null,{status:400})
      if(stopped||!ready()) return new Response(null,{status:503})
      if(sockets.size+reservations.size+preparing>=1024 || preparing>=64) return new Response(null,{status:429})
      const origin=headers.get('origin')
      if ((origin!==null && !larkPublicOrigins().includes(origin)) || (!origin && headers.has('cookie'))) return new Response(null,{status:403})
      preparing++
      let timeout:NodeJS.Timeout | undefined
      try {
        const pending=host.snapshot().finally(()=>{preparing--})
        const release=await Promise.race([pending,new Promise<never>((_,reject)=>{timeout=setTimeout(()=>reject(new Error('timeout')),5000)})])
        realtimeDefinition(release)
        if(stopped||!ready()) return new Response(null,{status:503})
        const reservation=Symbol()
        reservations.add(reservation)
        request.context.messenger={release,reservation}
        setTimeout(()=>reservations.delete(reservation),5000).unref()
      } catch { return new Response(null,{status:503}) }
      finally { clearTimeout(timeout) }
    },
    open(peer) {
      const prepared=peer.context?.messenger as {release:Awaited<ReturnType<MessengerHost['snapshot']>>,reservation:symbol}|undefined
      if(stopped || !ready() || !prepared || !reservations.delete(prepared.reservation)) return peer.terminate()
      const cancel=new AbortController(), session=new MessengerConnection(host,prepared.release,cancel.signal)
      const opened=Date.now(), queue:string[]=[]
      let lastInput=opened, buffered=0, busy=false, closed=false, wake=false, nextPoll=opened+pollMs
      let kill:NodeJS.Timeout|undefined
      const cleanup=()=>{
        closed=true
        clearInterval(timer)
        cancel.abort()
        queue.length=0
      }
      const close=(code:number)=>{
        if(closed)return
        cleanup()
        kill=setTimeout(()=>peer.terminate(),1000)
        kill.unref()
        peer.close(code)
      }
      function write(frame:Frame) {
        if(closed)return
        enforceFrame(session.release,session.bindings,'out',frame)
        const body=JSON.stringify(frame), size=Buffer.byteLength(body)
        if(size>frameBytes || size+(peer.websocket.bufferedAmount??0)>queueBytes) return overflow()
        peer.send(body,{compress:false})
      }
      function overflow() {
        if(closed)return
        const notice=JSON.stringify({type:'sync.required',request_id:randomUUID(),payload:{code:'SYNC_REQUIRED',reason:'backpressure'}})
        if(session.authenticated && (peer.websocket.bufferedAmount??0)+Buffer.byteLength(notice)<=queueBytes) peer.send(notice)
        close(4429)
      }
      let lastWasPull=false, fetching=false
      const pump=async()=>{
        if(busy||closed)return
        busy=true
        try {
          while(!closed && (wake||queue.length)) {
            const pull=wake && (!queue.length||!lastWasPull)
            lastWasPull=pull
            if(pull)wake=false
            const text=pull?undefined:queue.shift()!
            if(text!==undefined) buffered-=Buffer.byteLength(text)
            const deadline=session.authenticated?Date.now()+30000:opened+5000
            const guard=setTimeout(()=>close(session.authenticated?1011:4401),Math.max(0,deadline-Date.now()))
            let frame:Frame|undefined
            try {
              if(text!==undefined) {
                try { frame=JSON.parse(text) as Frame } catch { close(1007);return }
              }
              // A resume already polls the durable log. Do not enqueue a
              // second *timer* poll just because a read took longer than the
              // idle period. Explicit commit hints and backlog stay independent.
              fetching=pull||frame?.type==='session.resume'
              const responses=pull?await session.poll(deadline):await session.receive(frame!,deadline)
              await session.current(deadline)
              if(closed)return
              for(const response of responses) {
                write(response)
                if(response.type==='message.persisted') wakeMessenger(host.runtime,response.payload)
              }
              if(session.hasMore) wake=true
            } catch(error) {
              if(closed)return
              const result=failure(error,frame?.request_id??randomUUID(),session.authenticated)
              write(result.frame)
              if(result.close)close(result.close)
            } finally {
              if(fetching)nextPoll=Date.now()+pollMs
              fetching=false
              clearTimeout(guard)
            }
          }
        } catch {close(1011)}
        finally {busy=false}
      }
      // Multiple commits during a pull collapse into one further pull. Never
      // advance the delivery cursor here or skip the periodic loss recovery.
      onMessengerCommit(host.runtime,cancel.signal,conversation=>{
        if (closed || !session.follows(conversation) || wake) return
        wake=true
        void pump()
      })
      const timer=setInterval(()=>{
        if(!ready()||stopped)return close(1012)
        const now=Date.now()
        if(!session.authenticated) { if(now>=opened+5000)close(4401);return }
        if(now-lastInput>=60000)return close(4401)
        if(!fetching&&now>=nextPoll) {wake=true;nextPoll=now+pollMs;void pump()}
      },Math.min(200,pollMs))
      timer.unref()
      sockets.set(peer,()=>{cleanup();clearTimeout(kill)})
      const socket=peer.websocket as unknown as Socket
      socket.on('message',(raw,binary)=>{
        if(closed)return
        if(binary)return close(1003)
        if(raw.byteLength>frameBytes)return close(1009)
        if(buffered+raw.byteLength>queueBytes||queue.length>=256)return overflow()
        lastInput=Date.now()
        buffered+=raw.byteLength
        queue.push(raw.toString('utf8'))
        void pump()
      })
    },
    close(peer) {sockets.get(peer)?.();sockets.delete(peer)},
    error(peer) {peer.terminate()},
  }
  return {
    hooks, serverOptions:{maxPayload:frameBytes,perMessageDeflate:false},
    stop() { stopped=true;reservations.clear();for(const [peer,cleanup] of sockets){cleanup();peer.terminate()}sockets.clear() },
  }
}

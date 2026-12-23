import {randomUUID} from 'node:crypto'
import type {Hooks,Peer} from 'crossws'
import {assertExecutionActive,createExecutionContext,type CapabilityPolicy,type Principal} from 'mokelay-server-core/utils/execution-context'
import type {ApplicationSnapshot} from 'mokelay-server-core/utils/application-release'
import {toMokelayErrorResponse} from 'mokelay-server-core/utils/mokelay-error'
import {executeFragmentCommand} from 'mokelay-server-core/utils/orchestration'
import {checkJsonContract} from 'mokelay-server-core/utils/json-contract'
import type {MessengerHost} from './messenger-ws-commands'
import {larkPublicOrigins} from './application'

export const docsPath='/api/docs/v1/realtime'
export const docsProtocol='docs.realtime.v1'
export const docsFrameBytes=352256
const maxQueue=1048576
const bindings={
  hello:'docs__socket_authenticate',update:'docs__doc_update_append',sync:'docs__doc_updates_get',
  ping:'docs__socket_guard',pong:'docs__socket_guard',presence:'docs__socket_guard',
  ack:undefined,content:undefined,reset:undefined,revoked:undefined,
}
const route='docs__socket_route'
type Frame={type:keyof typeof bindings; [name:string]:unknown}
type Event={epoch:number;head_seq:number}
type Browser={id:string;publicId:string}
type Result={seq:number;update_id:string;epoch:number;actor_id:string;payload:string}
type Handshake={claims:[string,string,string,string,string];tenantId:string;memberId:string;resource_id:string;hash:string}

export function docsRealtimeDefinition(snapshot:ApplicationSnapshot){
  const ws=snapshot.websocketDefinitions().find(w=>w.path===docsPath)
  if(!ws||ws.protocol!==docsProtocol||ws.module!=='docs'||ws.authenticateFragment!==bindings.hello||
     ws.frames.length!==Object.keys(bindings).length||ws.limits.authenticationTimeoutMs!==5000||
     ws.limits.maxFrameBytes!==docsFrameBytes||ws.limits.maxBufferedBytes!==maxQueue||
     !snapshot.manifest.internal?.some(x=>x.name==='docs.realtime.route'&&x.module==='docs'&&x.fragmentUuid===route))
    throw new Error('Invalid Docs realtime release')
  for(const frame of ws.frames){
    const type=frame.type as keyof typeof bindings
    const direction=['hello','update'].includes(type)?'in':bindings[type]?'both':'out'
    if(!Object.hasOwn(bindings,type)||frame.direction!==direction||frame.fragmentUuid!==bindings[type]||
       frame.contract!=='contracts/docs/realtime/'+type+'.json'||frame.persistent!==['content','ack','update'].includes(type))
      throw new Error('Invalid Docs frame contract')
  }
  return ws.frames
}

type Prepared={release:ApplicationSnapshot;frames:ReturnType<typeof docsRealtimeDefinition>;reservation:symbol}
type Socket={on(event:'message',handler:(raw:Buffer,binary:boolean)=>void):void}
type Presence={member_id:string;epoch:number;cursor:string|null}
type Subscriber={
  resource:()=>string|undefined
  wake:(hint?:Event)=>void
  notify:(value:Presence)=>void
  cleanup:()=>void
}
function rate(counter:Map<string,{until:number;count:number}>,key:string,max:number,window:number){
  const prior=counter.get(key)
  if(!prior||prior.until<=Date.now()){
    if(counter.size>=2048){
      for(const [k,v] of counter)if(v.until<=Date.now())counter.delete(k)
      if(counter.size>=2048)return false
    }
    counter.set(key,{until:Date.now()+window,count:1})
    return true
  }
  return ++prior.count<=max
}

export function createDocsRealtimeHooks(host:MessengerHost,ready:()=>boolean,pollMs=800){
  const sockets=new Map<Peer,Subscriber>(),reservations=new Set<symbol>()
  const attempts=new Map<string,{until:number;count:number}>(),documentRates=new Map<string,{until:number;count:number}>()
  let stopped=false
  const hooks:Partial<Hooks>={
    async upgrade(request){
      const url=new URL(request.url),h=request.headers
      if(url.pathname!==docsPath||url.search||url.hash||url.username||url.password||
           h.get('sec-websocket-protocol')!==docsProtocol||h.has('authorization')||h.has('x-account-context'))
        return new Response(null,{status:400})
      if(!larkPublicOrigins().includes(h.get('origin')??''))return new Response(null,{status:403})
      if(stopped||!ready())return new Response(null,{status:503})
      if(reservations.size>=64||sockets.size+reservations.size>=1024)return new Response(null,{status:429})
      const reservation=Symbol()
      reservations.add(reservation)
      setTimeout(()=>reservations.delete(reservation),5000).unref()
      try{
        const release=await host.snapshot()
        request.context.docs={release,reservation,frames:docsRealtimeDefinition(release)}
      }catch{reservations.delete(reservation);return new Response(null,{status:503})}
    },
    open(peer){
      const prepared=peer.context?.docs as Prepared|undefined
      if(!prepared||!reservations.delete(prepared.reservation)||stopped||!ready())return peer.terminate()
      if(!rate(attempts,peer.remoteAddress??'unknown',120,5000))return peer.close(4429)
      const {release,frames}=prepared
      const signal=new AbortController(),queue:string[]=[],notices=new Map<string,Presence>()
      const opened=Date.now()
      let principal:Principal|undefined,browser:Browser|undefined,resource:string|undefined
      let epoch=0,seq=0,buffered=0,closed=false,busy=false
      let hintedHead=0,more=false,checkPending=false,poll:NodeJS.Timeout|undefined
      let lastInput=opened,lastPing=opened,lastPong=opened,nextPoll=opened+pollMs
      let presence:Presence|undefined,expires=0,heartbeat:string|undefined
      const incoming=new Map<string,{until:number;count:number}>()
      function cleanup(){
        if(closed)return
        closed=true
        clearInterval(timer);clearTimeout(poll);signal.abort();sockets.delete(peer);queue.length=0;notices.clear()
        if(presence)broadcast({...presence,cursor:null})
      }
      function close(code:number){
        if(closed)return
        cleanup();peer.close(code)
        setTimeout(()=>peer.terminate(),1000).unref()
      }
      function frame(packet:Frame,way:'in'|'out'){
        const binding=frames.find(v=>v.type===packet?.type)
        if(!binding||(binding.direction!==way&&binding.direction!=='both'))throw new Error('Invalid frame')
        checkJsonContract(packet,release.readContract(binding.contract),'frame')
      }
      function send(packet:Frame){
        if(closed)return
        frame(packet,'out')
        const body=JSON.stringify(packet),bytes=Buffer.byteLength(body)
        if(bytes>docsFrameBytes||bytes+(peer.websocket.bufferedAmount??0)>maxQueue)return close(4413)
        peer.send(body,{compress:false})
      }
      async function run<T>(fragmentUuid:string,params:Record<string,unknown>):Promise<T>{
        if((await host.snapshot()).digest!==release.digest){close(1012);throw new Error('Superseded release')}
        const context=createExecutionContext({entrypoint:'websocket',signal:signal.signal,releaseId:release.releaseId,
          principal,browser,...(fragmentUuid===route?{databaseScope:{authFlow:'pre_auth' as const}}:{}),deadline:resource?Date.now()+10000:opened+5000})
        const result=await executeFragmentCommand({fragmentUuid,params},{
          ...host.runtime,context,loadApiJson:release.loadApiJson,
          ...(fragmentUuid===route?{resolveCapabilities:(module:string):CapabilityPolicy=>module==='docs'
            ?{modules:['docs'],blocks:['assert','secretCrypto','callDbFunction'],
              errors:{TICKET_INVALID:{statusCode:401,message:'单次票据无效。'}},
              datasources:{Lark:{read:[],write:[],functions:['feishu_admin.read_docs_ticket_target']}}}
            :{modules:[],blocks:[],datasources:{}}}:{}),
        })
        // Resolution includes the outer transaction commit. No candidate state
        // or optimistic acknowledgment is retained in the Web process.
        assertExecutionActive(context)
        return result.data as T
      }
      function broadcast(value:Presence|Event){
        for(const [other,item] of sockets){
          if(item.resource()!==resource||!resource)continue
          if('cursor' in value){if(peer!==other)item.notify(value)}
          else item.wake(value)
        }
      }
      function reset(current:number){
        send({type:'reset',epoch:current,reason:'restore'})
        close(4409)
      }
      function sync(reset_required=false){
        send({type:'sync',epoch,after_seq:seq,reset_required})
      }
      async function guard(){
        // During concurrent writes the initial ACL read can predate the space
        // lock. Discard the entire candidate and repeat all authorization checks.
        for(let attempt=0;;attempt++){
          try{return await run<Event>(bindings.ping,{resource_id:resource})}
          catch(error){if(attempt>=2||toMokelayErrorResponse(error).error.code!=='VERSION_CONFLICT')throw error}
        }
      }
      // Keep one timer per subscriber. An authorized read replaces a poll,
      // measured from its start, never from completion. A slow read can leave
      // one overdue check, but cannot build up a queue of timer callbacks.
      function schedulePoll(){
        if(poll||closed)return
        poll=setTimeout(()=>{
          poll=undefined
          if(closed)return
          if(stopped||!ready())return close(1012)
          if(Date.now()<nextPoll)return schedulePoll()
          wake()
        },Math.max(0,nextPoll-Date.now()))
        poll.unref()
      }
      function startRead(){
        checkPending=false
        nextPoll=Date.now()+pollMs
        schedulePoll()
      }
      async function refresh(){
        // Don't deliver presence received after this authorization began.
        const batch=[...notices.values()]
        if(batch.length||(!more&&hintedHead<=seq)){
          startRead()
          const mark=await guard()
          if(mark.epoch!==epoch)return reset(mark.epoch)
          hintedHead=Math.max(hintedHead,mark.head_seq)
        }
        if(more||hintedHead>seq){
          // A committed high water mark is only a wake-up. docUpdatesGet runs
          // this recipient's session and locked ACL checks, then checks epoch
          // and retention under the content lock. Only its results go on wire.
          startRead()
          hintedHead=0
          const page=await run<{items:Result[],has_more:boolean}>(bindings.sync,
            {body:{resource_id:resource,epoch,after_seq:seq,limit:8}})
          for(const item of page.items){
            if(item.epoch!==epoch||item.seq!==seq+1){sync(true);return close(4409)}
            send({type:'content',...item});seq=item.seq
          }
          more=page.has_more
        }
        for(const value of batch){
          if(notices.get(value.member_id)!==value)continue
          notices.delete(value.member_id)
          if(value.epoch===epoch)send({type:'presence',...value})
        }
        if(Date.now()-lastPing>=20000){
          lastPing=Date.now();heartbeat=randomUUID();send({type:'ping',nonce:heartbeat})
        }
      }
      async function consume(input:Frame){
        frame(input,'in')
        if(!resource){
          if(input.type!=='hello')return close(4401)
          const proof=await run<Handshake>(route,{ticket:input.ticket})
          const [sessionId,sessionGeneration,authVersion,id,publicId]=proof.claims
          browser={id,publicId}
          principal={tenantId:proof.tenantId,memberId:proof.memberId,sessionId,sessionGeneration,authVersion,credentialKind:'cookie',clientKind:'web'}
          const actor=await run<Principal>('auth__require_cookie_session',{})
          if(!actor.memberPublicId||actor.memberId!==proof.memberId||actor.tenantId!==proof.tenantId)return close(4401)
          principal={...actor,credentialKind:'cookie',clientKind:'web'}
          const verified=await run<{principal:Principal;watermark:Event}>(bindings.hello,{resource_id:proof.resource_id,hash:proof.hash})
          principal={...verified.principal,credentialKind:'cookie',clientKind:'web'}
          if(!principal.memberPublicId||principal.memberId!==proof.memberId||principal.tenantId!==proof.tenantId)return close(4401)
          resource=proof.resource_id;epoch=verified.watermark.epoch;seq=verified.watermark.head_seq
          schedulePoll()
          return sync()
        }
        if(input.type==='hello')return close(4401)
        if(!rate(documentRates,resource,200,1000))return close(4429)
        if(input.type==='update'){
          if(input.epoch!==epoch)return reset(epoch)
          const ack=await run<{epoch:number;seq:number;persisted:true}>(bindings.update,{key:input.update_id,body:{
             resource_id:resource,epoch:input.epoch,update_id:input.update_id,payload:input.payload}})
          send({type:'ack',...ack})
          if(ack.persisted&&Number.isSafeInteger(ack.seq))broadcast({epoch:ack.epoch,head_seq:ack.seq})
          return
        }
        const mark=await guard()
        if(mark.epoch!==epoch)return reset(mark.epoch)
        if(input.type==='sync'){
          if(input.epoch!==epoch)return reset(epoch)
          if(input.after_seq!==undefined){
            if(Number(input.after_seq)>mark.head_seq)return sync(true)
            seq=Number(input.after_seq)
          }
          sync()
          more=false
          hintedHead=Math.max(hintedHead,mark.head_seq)
        }else if(input.type==='presence'){
          if(input.epoch!==epoch)return reset(epoch)
          if(!rate(incoming,'presence',10,1000))return close(4429)
          presence={epoch,member_id:principal!.memberPublicId!,cursor:typeof input.cursor==='string'?input.cursor:null}
          expires=Date.now()+30000
          broadcast(presence)
        }else if(input.type==='ping')send({type:'pong',nonce:input.nonce})
        else if(input.type==='pong'&&input.nonce===heartbeat){lastPong=Date.now();heartbeat=undefined}
      }
      async function pump(){
        if(closed||busy)return
        busy=true
        try{
          while(!closed&&(checkPending||more||hintedHead>seq||notices.size||queue.length)){
            const next=queue.shift()
            if(next!==undefined){buffered-=Buffer.byteLength(next);await consume(JSON.parse(next))}
            else if(resource)await refresh()
            else break
          }
        }catch(error){
          if(closed)return
          const code=toMokelayErrorResponse(error).error.code
          if(!resource||['UNAUTHENTICATED','SESSION_EXPIRED','SESSION_REVOKED','TICKET_INVALID'].includes(code))return close(4401)
          if(['FORBIDDEN','RESOURCE_UNAVAILABLE','TENANT_FROZEN','FILE_UNAVAILABLE'].includes(code)){
            send({type:'revoked',code:'FORBIDDEN'});return close(4403)
          }
          if(code==='EPOCH_MISMATCH'){
            try{return reset((await guard()).epoch)}catch{return close(4403)}
          }
          if(code==='SYNC_REQUIRED'){sync(true);return close(4409)}
          if(code==='RUNTIME_LIMIT_EXCEEDED'||code==='CONTENT_TOO_LARGE')return close(4413)
          close(['PROCESSOR_VALIDATION_FAILED','CONTENT_INVALID','IDEMPOTENCY_CONFLICT'].includes(code)?1008:1011)
        }finally{busy=false}
      }
      function wake(hint?:Event){
        if(hint&&hint.epoch===epoch)hintedHead=Math.max(hintedHead,hint.head_seq)
        else checkPending=true
        void pump()
      }
      const timer=setInterval(()=>{
        if(stopped||!ready())return close(1012)
        const now=Date.now()
        if(!resource){if(now>=opened+5000)close(4401);return}
        if(now-lastPong>60000||now-lastInput>60000)return close(4401)
        if(presence&&now>=expires){broadcast({...presence,cursor:null});presence=undefined}
      },Math.min(150,pollMs))
      timer.unref()
      sockets.set(peer,{resource:()=>resource,wake,cleanup,notify:value=>{
        if(notices.size>=128&&!notices.has(value.member_id))return close(4429)
        notices.set(value.member_id,value);wake()
      }})
      ;(peer.websocket as unknown as Socket).on('message',(raw,binary)=>{
        if(closed)return
        if(binary)return close(1003)
        if(raw.byteLength>docsFrameBytes)return close(4413)
        if(buffered+raw.byteLength>maxQueue||queue.length>=128||!rate(incoming,'frames',40,1000))return close(4429)
        lastInput=Date.now();buffered+=raw.byteLength
        queue.push(raw.toString('utf8'));void pump()
      })
    },
    close(peer){sockets.get(peer)?.cleanup()},
    error(peer){sockets.get(peer)?.cleanup();peer.terminate()},
  }
  return {hooks,stop(){stopped=true;reservations.clear();for(const [peer,state] of sockets){state.cleanup();peer.terminate()}}}
}

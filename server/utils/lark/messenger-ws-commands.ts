import { randomUUID } from 'node:crypto'
import type { ApplicationSnapshot } from 'mokelay-server-core/utils/application-release'
import { createExecutionContext, assertExecutionActive, type Principal } from 'mokelay-server-core/utils/execution-context'
import { checkJsonContract } from 'mokelay-server-core/utils/json-contract'
import { moduleError, mokelayError, toMokelayErrorResponse } from 'mokelay-server-core/utils/mokelay-error'
import { executeFragmentCommand } from 'mokelay-server-core/utils/orchestration'
import type { OrchestrationHandlerOptions } from 'mokelay-server-core/utils/orchestration-schema'
import { restrictMessengerBootstrap } from './messenger-m3-capabilities'

export const messengerProtocol = 'mokelay.messenger.v1.json'
export const messengerSocketPath = '/api/messenger/v1/realtime'
export const frameBytes = 196608, queueBytes = 1048576
export type MessengerHost = { snapshot():Promise<ApplicationSnapshot>,runtime:OrchestrationHandlerOptions }
export type Frame = { type:string, request_id:string, payload:Record<string,unknown> }
type Target = { conversation_id:string, membership_version:string, after_event_seq:string }
type SyncEvent = { conversation_id:string, event_seq:string, event_id:string } & Record<string,unknown>
type SyncResult = { conversation_id:string, state:'ok'|'unavailable'|'sync_required', events:SyncEvent[], scanned_through_seq?:string, has_more:boolean }
const inputs = new Map([
  ['authenticate','messenger__realtime_authenticate'], ['ping','messenger__realtime_ping'],
  ['message.send','messenger__message_send'], ['read.update','messenger__read_update'],
  ['delivery.ack','messenger__delivery_ack'], ['session.resume','messenger__sync_batch'],
])
const outputs = new Set(['session.ready','error','pong','message.persisted','read.state','event','conversation.changed','sync.required'])
const discoveryOpen = 'messenger__realtime_discovery_open'
const discoveryPull = 'messenger__realtime_discovery_pull'
function hasDiscovery(release:ApplicationSnapshot) {
  const definitions = release.manifest.internal ?? []
  const open = definitions.find(i=>i.name==='messenger.realtime.discovery.open')
  const pull = definitions.find(i=>i.name==='messenger.realtime.discovery.pull')
  if (!open && !pull) return false
  if (open?.module!=='messenger' || open.fragmentUuid!==discoveryOpen || pull?.module!=='messenger' || pull.fragmentUuid!==discoveryPull) invalid()
  return true
}
function invalid():never { throw mokelayError('APPLICATION_RELEASE_INVALID','实时发布无效。',503) }
function badFrame():never { throw mokelayError('PROCESSOR_VALIDATION_FAILED','无效的实时消息。',400) }

export function realtimeDefinition(release:ApplicationSnapshot) {
  const ws = release.websocketDefinitions().find(w => w.module === 'messenger' && w.path === messengerSocketPath)
  if (!ws || ws.protocol !== messengerProtocol || ws.authenticateFragment !== inputs.get('authenticate')
    || ws.limits.authenticationTimeoutMs !== 5000 || ws.limits.maxFrameBytes !== frameBytes || ws.limits.maxBufferedBytes !== queueBytes) invalid()
  const manifest = release.manifest
  if (!manifest.assets.some(a=>a.kind==='contract' && a.module==='messenger' && a.path==='contracts/messenger/realtime_principal.json')) invalid()
  if (!manifest.internal?.some(i=>i.name==='messenger.realtime.route' && i.fragmentUuid==='messenger__realtime_ticket_route' && i.module==='messenger')
    || !manifest.internal?.some(i=>i.name==='messenger.realtime.guard' && i.fragmentUuid==='auth__realtime_revalidate' && i.module==='auth')) invalid()
  const bindings = new Map(ws.frames.map(frame=>[frame.type,frame]))
  if (hasDiscovery(release) && ['session.resume','conversation.changed'].some(type=>!bindings.has(type))) invalid()
  for (const frame of ws.frames) {
    const persistent = ['event','message.send','delivery.ack','message.persisted','read.update','read.state'].includes(frame.type)
    if (frame.contract !== 'contracts/messenger/realtime/'+frame.type+'.json' || frame.persistent !== persistent
      || (inputs.has(frame.type) ? frame.direction !== 'in' || frame.fragmentUuid !== inputs.get(frame.type)
          : !outputs.has(frame.type) || frame.direction !== 'out')) invalid()
  }
  if (['authenticate','session.ready','error','sync.required','ping','pong'].some(type=>!bindings.has(type))) invalid()
  return bindings
}

export function enforceFrame(release:ApplicationSnapshot, bindings:ReturnType<typeof realtimeDefinition>, direction:'in'|'out', frame:Frame) {
  const binding = bindings.get(frame?.type)
  if (!binding || binding.direction !== direction) badFrame()
  checkJsonContract(frame,release.readContract(binding.contract),'frame')
}

export class MessengerConnection {
  readonly bindings:ReturnType<typeof realtimeDefinition>
  private principal?:Principal
  private targets = new Map<string,Target>()
  private active = new Set<string>()
  private pending = new Map<string,{conversation:string,epoch:string,seq:bigint}>()
  private offset = 0
  private backlog = false
  private discoveryAfter?:string
  constructor(private host:MessengerHost, readonly release:ApplicationSnapshot, private signal:AbortSignal) {
    this.bindings = realtimeDefinition(release)
  }
  follows(conversation:string) { return !!this.principal && this.targets.has(conversation) }
  get authenticated() { return !!this.principal }
  get hasMore() { return this.backlog && this.pending.size < 256 }
  private resync(request_id:string):Frame[] {
    this.discoveryAfter=undefined
    this.targets.clear()
    this.active.clear()
    this.backlog=false
    // A resnapshot does not acknowledge any already offered persistent event.
    return [{type:'sync.required',request_id,payload:{code:'SYNC_REQUIRED',reason:'expired'}}]
  }
  async current(deadline:number) {
    if (this.signal.aborted || Date.now() >= deadline) throw mokelayError('RUNTIME_CANCELLED','实时命令已超时。',408)
    if ((await this.host.snapshot()).digest !== this.release.digest) invalid()
    if (this.signal.aborted || Date.now() >= deadline) throw mokelayError('RUNTIME_CANCELLED','实时命令已超时。',408)
  }
  private async invoke(fragmentUuid:string, params:Record<string,unknown>, deadline:number, principal=this.principal) {
    await this.current(deadline)
    const context = createExecutionContext({entrypoint:'websocket',principal,releaseId:this.release.releaseId,signal:this.signal,deadline})
    const resolve = this.host.runtime.resolveCapabilities
    if (!resolve) invalid()
    const result = await executeFragmentCommand({fragmentUuid,params},{...this.host.runtime,context,loadApiJson:this.release.loadApiJson,
      resolveCapabilities:this.principal ? resolve : (module,execution) =>
        restrictMessengerBootstrap(module,resolve(module,execution),!!principal),
    })
    // executeFragmentCommand resolves only after the outermost database commit.
    assertExecutionActive(context)
    await this.current(deadline)
    return result.data as Record<string,unknown>
  }
  async receive(frame:Frame, deadline:number):Promise<Frame[]> {
    enforceFrame(this.release,this.bindings,'in',frame)
    const { type, request_id, payload } = frame
    const root = this.bindings.get(type)!.fragmentUuid!
    if (!this.principal) {
      if (type !== 'authenticate') badFrame()
      const route = await this.invoke('messenger__realtime_ticket_route',{ticket:payload.ticket},deadline)
      const { tenantId, ticket_hash, family } = route
      if (typeof tenantId !== 'string' || !/^[1-9]\d{0,18}$/.test(tenantId) || BigInt(tenantId)>9223372036854775807n) invalid()
      const command = await this.release.loadApiJson(root)
      if (!command.fragment || command.transaction?.mode !== 'root' || command.transaction.retries !== 0 || command.transaction.rls === false
        || command.transaction.isolationLevel !== 'read committed' || command.transaction.datasource !== 'Lark') invalid()
      const actor = await this.invoke(root,{ticket_hash,family,device_id:payload.device_id},deadline,{tenantId})
      checkJsonContract(actor,this.release.readContract('contracts/messenger/realtime_principal.json'),'principal')
      if (actor.tenantId !== tenantId || actor.devicePublicId !== payload.device_id || actor.sessionFamilyId !== family
        || actor.realtimeProtocol !== messengerProtocol || actor.credentialKind !== 'realtime') invalid()
      this.principal = createExecutionContext({entrypoint:'websocket',principal:actor as Principal}).principal
      return [{type:'session.ready',request_id,payload:{connection_id:randomUUID(),heartbeat_seconds:20,protocol:messengerProtocol}}]
    }
    if (type === 'authenticate') badFrame()
    if (type === 'ping') return [{type:'pong',request_id,payload:await this.invoke(root,payload,deadline)}]
    if (type === 'session.resume') {
      const targets = payload.targets as Target[], active = payload.active_conversations as string[]
      if (new Set(targets.map(t=>t.conversation_id)).size !== targets.length || new Set(active).size !== active.length
        || active.some(id=>!targets.some(t=>t.conversation_id===id))) badFrame()
      let after:string|undefined
      if (payload.discovery_cursor !== undefined) {
        if (!payload.discovery_cursor || !hasDiscovery(this.release)) return this.resync(request_id)
        try {
          const opened=await this.invoke(discoveryOpen,{cursor:payload.discovery_cursor},deadline)
          if (typeof opened.after!=='string' || !/^(0|[1-9]\d{0,18})$/.test(opened.after)) invalid()
          after=opened.after
        } catch (error) {
          if (toMokelayErrorResponse(error).error.code==='SYNC_REQUIRED') return this.resync(request_id)
          throw error
        }
      }
      this.discoveryAfter=after
      this.targets = new Map(targets.map(t=>[t.conversation_id,t]))
      this.active = new Set(active)
      this.offset = 0
      return this.poll(deadline,request_id)
    }
    const command = type === 'delivery.ack' ? payload : { ...payload.command as object, conversation_id:payload.conversation_id }
    const value = await this.invoke(root,{command,idempotency_key:request_id},deadline)
    if (type === 'read.update') return [{type:'read.state',request_id,payload:value}]
    if (type === 'message.send') return [{type:'message.persisted',request_id,payload:{
      client_message_id:(payload.command as Record<string, unknown>).client_message_id,
      message_id:value.id,conversation_id:value.conversation_id,seq:value.seq,event_seq:value.event_seq,version:value.version,status:'persisted',
    }}]
    if (type !== 'delivery.ack') invalid()
    // Only a successful, device/epoch-checked durable ACK frees the window.
    const seq = BigInt(String(payload.delivered_event_seq))
    for (const [id,event] of this.pending) if (event.conversation === payload.conversation_id
      && event.epoch === payload.membership_version && event.seq <= seq) this.pending.delete(id)
    return []
  }
  async poll(deadline:number, request_id:string=randomUUID()):Promise<Frame[]> {
    if (!this.principal) badFrame()
    this.backlog = false
    const frames:Frame[]=[]
    if (this.discoveryAfter === undefined) await this.invoke('auth__realtime_revalidate',{},deadline)
    else {
      // The DSL checks current membership and session state on every pull,
      // including an empty target set or missing wakeup. It returns hints only.
      try {
        const page=await this.invoke(discoveryPull,{after:this.discoveryAfter},deadline)
        if (typeof page.after!=='string' || !Array.isArray(page.hints) || page.hints.length>16 ||
          BigInt(page.after)!==BigInt(this.discoveryAfter)+BigInt(page.hints.length)) invalid()
        for (const hint of page.hints) {
          if (!this.targets.has(hint.conversation_id)) frames.push({type:'conversation.changed',request_id,payload:hint})
        }
        this.discoveryAfter=page.after
        this.backlog=page.more===true
      } catch (error) {
        if (toMokelayErrorResponse(error).error.code==='SYNC_REQUIRED') return this.resync(request_id)
        throw error
      }
    }
    const targets = [...this.targets.values()]
    if (!targets.length) return frames
    const batch = this.bindings.get('session.resume')
    if (!batch?.fragmentUuid) invalid()
    // Bound each projection. Rotate independently of live delivery hints so a
    // chatty conversation cannot starve other subscriptions on this socket.
    const capacity = 256 - this.pending.size
    if (!capacity) throw moduleError('BACKPRESSURE',{statusCode:429,message:'需要重新同步。'})
    const slice = Array.from({length:Math.min(targets.length,5,capacity)},(_,i)=>targets[(this.offset+i)%targets.length]!)
    this.offset = (this.offset+slice.length)%targets.length
    const limit = Math.min(8,Math.floor(capacity/slice.length))
    const { results } = await this.invoke(batch.fragmentUuid,{targets:slice,limit_per_conversation:limit},deadline)
    for (const result of results as SyncResult[]) {
      const target = this.targets.get(result.conversation_id)
      if (!target) invalid()
      if (result.state !== 'ok') {
        this.targets.delete(result.conversation_id)
        if (result.state==='sync_required') frames.push({type:'sync.required',request_id,payload:{code:'SYNC_REQUIRED',reason:'expired'}})
        else throw moduleError('FORBIDDEN',{statusCode:403,message:'会话访问权限已变化。'})
        continue
      }
      if (result.scanned_through_seq===undefined || BigInt(result.scanned_through_seq)<BigInt(target.after_event_seq)) invalid()
      if (result.has_more) this.backlog = true
      if (this.active.has(result.conversation_id)) {
        for (const event of result.events) {
          if (event.conversation_id!==target.conversation_id || BigInt(event.event_seq)>BigInt(result.scanned_through_seq)) invalid()
          this.pending.set(event.event_id,{conversation:event.conversation_id,epoch:target.membership_version,seq:BigInt(event.event_seq)})
          if (this.pending.size>256) throw moduleError('BACKPRESSURE',{statusCode:429,message:'需要重新同步。'})
          frames.push({type:'event',request_id,payload:event})
        }
      } else if (result.events.length) {
        frames.push({type:'conversation.changed',request_id,payload:{conversation_id:target.conversation_id,
          membership_version:target.membership_version,event_seq:result.scanned_through_seq}})
      }
      this.targets.set(target.conversation_id,{...target,after_event_seq:result.scanned_through_seq})
    }
    return frames
  }
}

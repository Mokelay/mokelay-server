import { randomUUID } from 'node:crypto'
import type { Actor, Fixture, Group } from './fixture'

export interface Attempt {
  phase: 'warmup' | 'load'
  group: Group
  sender: Actor
  key: string
  clientId: string
  scheduled: number
  sent?: number
  error?: string
  ack?: { ms: number; id: string; seq: string; eventSeq: string }
  event?: { id: string; resource: string; seq: string; eventSeq: string }
  seen: Map<number,number>
}
export const text = (id: string) => id.padEnd(2048, 'x')
export function command(id: string) {
  return { client_message_id: id, type: 'text', content: { schema_version: 1,
    blocks: [{ node_id: 'p', type: 'paragraph', children: [{ node_id: 's', type: 'text', text: text(id) }] }] } }
}

export class Ledger {
  readonly attempts = new Map<string,Attempt>()
  readonly byRequest = new Map<string,Attempt>()
  readonly errors: Record<string,number> = {}
  readonly received: Record<string,number> = {}
  readonly sent: Record<string,number> = {}
  readonly pingMs: number[] = []
  acked = 0
  visible = 0
  peakBufferedBytes = 0
  cutoff = Infinity
  error(code: string) {
    this.errors[code] = (this.errors[code] ?? 0) + 1
  }
  count(direction: 'sent' | 'received', type: string) {
    this[direction][type] = (this[direction][type] ?? 0) + 1
  }
}

type Pending = { resolve: () => void; reject: (e: Error) => void; expect: string }
type Target = { conversation_id: string; membership_version: string; after_event_seq: string }
type Frame = { type: string; request_id: string; payload: Record<string,any> }

export class Device {
  private ws?: WebSocket
  private timer?: NodeJS.Timeout
  private flushing?: NodeJS.Timeout
  private stop = false
  private pending = new Map<string,Pending>()
  private pingStarts = new Map<string,number>()
  private targets = new Map<string,Target>()
  private delivery = new Map<string,string>()

  constructor(readonly actor: Actor, private fixture: Fixture, private ledger: Ledger) {}
  get online() { return this.ws?.readyState === WebSocket.OPEN && !this.stop }

  async prepare(groups: Group[]) {
    const { post } = this.fixture
    const targets = groups.filter(g => g.epoch.has(this.actor.index)).map(g => ({
      conversation_id: g.id, membership_version: g.epoch.get(this.actor.index)!, after_event_seq: '0',
    }))
    const sync = await post(this.actor, 'syncBatch', { targets })
    for (const target of targets) {
      const result = sync.results.find((r: Target) => r.conversation_id === target.conversation_id)
      const start = groups.find(g => g.id === target.conversation_id)!.startEvent
      if (result?.state !== 'ok' || result.has_more || result.scanned_through_seq !== start)
        throw Error('syncBatch did not match the MySQL snapshot')
      target.after_event_seq = start
      this.targets.set(target.conversation_id, target)
    }
  }

  async connect() {
    const { post, web, release } = this.fixture
    const targets = [...this.targets.values()]
    const {ticket} = await post(this.actor, 'realtimeTicket', {device_id: this.actor.browser})
    const ws = this.ws = new WebSocket(web.base.replace(/^https:/, 'wss:') + release.path,
      {protocols: [release.protocol], headers: {origin: web.base}} as unknown as string[])
    ws.onmessage = e => {
      const at = performance.now()
      try { this.receive(JSON.parse(String(e.data)), at) } catch { this.ledger.error('invalid_frame') }
    }
    ws.onclose = e => {
      if (!this.stop) this.ledger.error('closed_' + e.code)
      this.shutdown()
    }
    await new Promise<void>((done, fail) => {
      const timer = setTimeout(() => fail(Error('WSS upgrade timed out')), 10000)
      ws.onopen = () => { clearTimeout(timer); done() }
      ws.onerror = () => { clearTimeout(timer); this.ledger.error('ws_transport'); fail(Error('WSS upgrade failed')) }
    })
    if (ws.protocol !== release.protocol) throw Error('Invalid subprotocol')
    await this.request('authenticate', { ticket, device_id: this.actor.browser }, 'session.ready')
    if (!this.send('session.resume', { targets, active_conversations: targets.map(t => t.conversation_id) }))
      throw Error('WSS resume failed')
    await this.barrier()
    this.timer = setInterval(() => {
      if (!this.online) return
      const key = randomUUID()
      if (this.send('ping', {nonce: key}, key)) this.pingStarts.set(key, performance.now())
    }, 15000 + this.actor.index * 41)
  }

  private request(type: string, payload: object, expect: string) {
    return new Promise<void>((resolve, reject) => {
      const key = randomUUID()
      const timer = setTimeout(() => { this.pending.delete(key); reject(Error('Timeout waiting for ' + expect)) }, 35000)
      this.pending.set(key, { expect, resolve: () => { clearTimeout(timer); resolve() },
        reject: e => { clearTimeout(timer); reject(e) } })
      if (!this.send(type, payload, key)) {
        this.pending.delete(key)
        clearTimeout(timer)
        reject(Error('WSS unavailable'))
      }
    })
  }

  private send(type: string, payload: object, request_id: string = randomUUID()) {
    if (!this.online) return false
    try {
      this.ws!.send(JSON.stringify({type, payload, request_id}))
      this.ledger.count('sent',type)
      this.ledger.peakBufferedBytes = Math.max(this.ledger.peakBufferedBytes, this.ws!.bufferedAmount)
      return true
    } catch { this.ledger.error('send_failed'); return false }
  }

  publish(phase: Attempt['phase'], group: Group, scheduled: number) {
    const key = randomUUID(), clientId = randomUUID()
    const item: Attempt = { phase, sender: this.actor, group, scheduled, key, clientId, seen: new Map() }
    const body = { conversation_id: group.id, command: command(clientId) }
    this.ledger.attempts.set(clientId, item)
    this.ledger.byRequest.set(key, item)
    const at = performance.now()
    if (this.send('message.send', body, key)) item.sent = at
    else { item.error = 'offline'; this.ledger.error('send_offline') }
  }

  private receive({type, request_id, payload}: Frame, at: number) {
    if (this.stop) return
    const ledger = this.ledger
    ledger.count('received',type)
    const pending = this.pending.get(request_id)
    if (pending) {
      this.pending.delete(request_id)
      if (pending.expect === type) pending.resolve()
      else pending.reject(Error('Expected ' + pending.expect + ', received ' + type))
    }
    if (type === 'session.ready') return
    if (type === 'pong') {
      const started = this.pingStarts.get(request_id)
      if (started !== undefined) {
        ledger.pingMs.push(at - started)
        this.pingStarts.delete(request_id)
      }
      if (payload.nonce !== (pending ? 'barrier' : request_id)) ledger.error('invalid_pong')
      return
    }
    if (type === 'error' || type === 'sync.required') {
      const code = type + '_' + String(payload.reason ?? payload.code).replace(/[^\w]/g, '').slice(0, 48)
      ledger.error(code)
      const item = ledger.byRequest.get(request_id)
      if (item) item.error = code
      return
    }
    if (at > ledger.cutoff) return ledger.error('late_frame')
    if (type === 'message.persisted') {
      const item = ledger.attempts.get(payload.client_message_id)
      if (!item?.sent || item.sender !== this.actor || item.key !== request_id || item.group.id !== payload.conversation_id ||
          item.ack || payload.version !== 1 || payload.status !== 'persisted') return ledger.error('invalid_or_duplicate_ack')
      item.ack = {ms: at - item.sent, id: payload.message_id, seq: payload.seq, eventSeq: payload.event_seq}
      ledger.acked++
      return
    }
    if (type !== 'event' || payload.type !== 'message.created') return ledger.error('unexpected_event')
    const target = this.targets.get(payload.conversation_id)
    if (!target) return ledger.error('outside_membership')
    if (BigInt(payload.event_seq) <= BigInt(target.after_event_seq)) return ledger.error('out_of_order_or_duplicate')
    const m = payload.message
    const body = m?.content?.blocks?.[0]?.children?.[0]?.text
    const item = typeof body === 'string' ? ledger.attempts.get(body.slice(0,36)) : undefined
    if (!item?.sent || body !== text(item.clientId) || item.group.id !== payload.conversation_id ||
        m.id !== payload.resource_id || m.conversation_id !== item.group.id || m.sender?.member_id !== item.sender.identity.member_id ||
        m.status !== 'active' || m.version !== 1 || payload.resource_version !== 1 || m.type !== 'text')
      return ledger.error('unexpected_body_or_sender')
    const event = { id: payload.event_id, resource: m.id, seq: m.seq, eventSeq: payload.event_seq }
    if (item.event && (event.id !== item.event.id || event.resource !== item.event.resource ||
      event.seq !== item.event.seq || event.eventSeq !== item.event.eventSeq)) return ledger.error('event_inconsistent')
    item.event ??= event
    if (item.seen.has(this.actor.index)) return ledger.error('duplicate_visible')
    item.seen.set(this.actor.index, at - item.sent)
    if (this.actor !== item.sender) ledger.visible++
    target.after_event_seq = payload.event_seq
    this.delivery.set(target.conversation_id, payload.event_seq)
    this.flushing ??= setTimeout(() => this.flush(), 250)
  }

  private flush() {
    clearTimeout(this.flushing)
    this.flushing = undefined
    for (const [conversation_id, delivered_event_seq] of this.delivery) {
      const membership_version = this.targets.get(conversation_id)!.membership_version
      if (!this.send('delivery.ack', {conversation_id, membership_version, delivered_event_seq, device_id:this.actor.browser}))
        this.ledger.error('delivery_ack_offline')
    }
    this.delivery.clear()
  }
  // A pong runs after the queued delivery commands on this connection.
  async barrier(final = false) {
    if (final) clearInterval(this.timer)
    this.flush()
    await this.request('ping', {nonce: 'barrier'}, 'pong')
    if (this.pingStarts.size) this.ledger.error('missing_pong')
  }
  shutdown() {
    this.stop = true
    clearInterval(this.timer)
    clearTimeout(this.flushing)
    for (const item of this.pending.values()) item.reject(Error('Connection closed'))
    this.pending.clear()
    if (this.ws && this.ws.readyState < WebSocket.CLOSING) this.ws.close()
  }
}


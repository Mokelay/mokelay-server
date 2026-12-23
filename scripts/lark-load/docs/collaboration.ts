import * as Y from 'yjs'
import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { digest, Distribution, now, until } from './probes'
import type { login } from '../../../tests/helpers/messenger-m2-login'

export type Actor=Awaited<ReturnType<typeof login>> & {memberId:string}
const PeerState={online:1,offline:2,received:3,resuming:4,resumed:5} as const
type Commit={id:string;actor:string;memberId:string;hash:string;slot:number;ack?:{seq:number;requestId:string};seen:Uint8Array;sent:number;contentSeq?:number}
type Reader={actor:Actor;replica:Y.Doc;index:number;last:number;socket?:WebSocket;ready:boolean;faulted:boolean;closing:boolean}
export type Issue=(actor:Actor)=>Promise<{ticket:string;websocket_url:string;epoch:number}>

export function appendLocal(doc:Y.Doc,change:()=>void) {
  let bytes:Uint8Array|undefined
  const capture=(update:Uint8Array)=>{bytes=update}
  doc.on('update',capture)
  try{doc.transact(change)}finally{doc.off('update',capture)}
  if(!bytes)throw new Error('empty_delta')
  return bytes
}

/** Distinct paragraph per editor. Each send adds one UTF-8 byte to its
 * Y.Text without creating 24,000 root blocks or resending the snapshot. */
export async function seedContent(editors:number,bytes:number,write:(payload:string)=>Promise<number>){
  const local=new Y.Doc(),list=local.getArray('blocks')
  let seq=0
  async function submit(change:()=>void) {
    const update=appendLocal(local,change)
    if(update.byteLength>256*1024)throw new Error('oversize_initial_delta')
    if(await write(Buffer.from(update).toString('base64'))!==++seq)throw new Error('unexpected_initial_sequence')
  }
  try{
    await submit(()=>{
      for(let index=0;index<editors;index++){
        const item=new Y.Map()
        list.push([item])
        item.set('id',randomUUID());item.set('type','paragraph');item.set('text',new Y.Text('e'))
      }
    })
    for(let left=bytes;left>0;left-=128*1024){
      const fill='x'.repeat(Math.min(left,128*1024))
      await submit(()=>list.push([{id:randomUUID(),type:'paragraph',text:fill}]))
    }
    return {seq,state:Y.encodeStateAsUpdate(local)}
  }finally{local.destroy()}
}

export class Collaboration {
  readonly acks=new Distribution()
  readonly visible=new Distribution()
  readonly uninterrupted=new Distribution()
  readonly recovery=new Distribution()
  readonly replayOverlap=new Distribution()
  readonly preexistingOnline=new Distribution()
  readonly preexistingRecovery=new Distribution()
  private offlineExpected=0
  private overlapExpected=0
  readonly posted=new Map<string,Commit>()
  readonly readers:Reader[]
  readonly closed:Record<string,number>={}
  fault={attempted:false,interrupted:false,restored:false,lastSeq:0,missed:0,replayed:0,elapsedMs:0}
  private expected=0
  private pingProbe?:{nonce:string;resolve:()=>void}
  /** Diagnostics only. The application-level pong is emitted after socket_guard. */
  async ping(){
    const first=this.readers[0]!,ws=first.socket
    if(!first.ready||ws?.readyState!==1||this.pingProbe)throw new Error('no_probe_socket')
    const nonce=randomUUID()
    return new Promise<void>((resolve,reject)=>{
      const timeout=setTimeout(()=>{this.pingProbe=undefined;reject(new Error('ping_timeout'))},12_000)
      this.pingProbe={nonce,resolve:()=>{clearTimeout(timeout);this.pingProbe=undefined;resolve()}}
      try{ws.send(JSON.stringify({type:'ping',nonce}))}
      catch{clearTimeout(timeout);this.pingProbe=undefined;reject(new Error('ping_failed'))}
    })
  }
  private observed=0
  private ended=false
  constructor(readonly actors:Actor[],readonly base:string,readonly issue:Issue,readonly state:Uint8Array,readonly baseline:number,
              readonly fail:(reason:string)=>void){
    this.readers=actors.map((actor,index)=>{
      const replica=new Y.Doc()
      Y.applyUpdate(replica,state)
      return {actor,index,replica,last:baseline,ready:false,faulted:false,closing:false}
    })
  }
  get connected(){return this.readers.filter(c=>c.ready&&c.socket?.readyState===1).length}
  get seen(){return {expected:this.expected,observed:this.observed}}
  get deliveries(){
    return {online:this.seen,offline:{expected:this.offlineExpected,observed:this.recovery.count},
      duringReplay:{expected:this.overlapExpected,observed:this.replayOverlap.count}}
  }
  get allDelivered(){
    return this.expected===this.observed&&this.offlineExpected===this.recovery.count&&
      this.overlapExpected===this.replayOverlap.count&&this.expected+this.offlineExpected===this.posted.size*(this.readers.length-1)
  }
  latency(){
    return {persistedAck:this.acks.summary(),onlineVisibility:this.visible.summary(),
      uninterruptedPeers:this.uninterrupted.summary(),reconnectDelivery:this.recovery.summary(),
      onlineDuringReplay:this.replayOverlap.summary(),priorOnlineVisibility:this.preexistingOnline.summary(),
      priorReconnectDelivery:this.preexistingRecovery.summary()}
  }
  get caughtUp(){return this.readers.every(c=>c.last===this.baseline+this.posted.size)&&this.acks.count===this.posted.size}
  private content(c:Reader,frame:any){
    if(frame.epoch!==1||!Number.isSafeInteger(frame.seq))return this.fail('content_version')
    const operation=this.posted.get(frame.update_id)
    if(!operation||frame.actor_id!==operation.memberId)return this.fail('content_identity')
    const update=Buffer.from(frame.payload,'base64')
    if(digest(update)!==operation.hash||operation.contentSeq!==undefined&&operation.contentSeq!==frame.seq||
       operation.ack&&operation.ack.seq!==frame.seq)return this.fail('content_mismatch')
    operation.contentSeq=frame.seq
    if(frame.seq<=c.last)return // replay following a resumed sync
    if(frame.seq!==c.last+1)return this.fail('content_gap')
    Y.applyUpdate(c.replica, update)
    if(c.replica.store.pendingDs||c.replica.store.pendingStructs)return this.fail('dependency_missing')
    c.last=frame.seq
    const elapsed=now()-operation.sent
    // The reconnect watermark also includes in-flight commits sent before
    // the TCP cut. Count that exact sequence range independently of the
    // online/offline latency buckets chosen at send time.
    if(c.faulted&&frame.seq>this.fault.lastSeq&&frame.seq<=this.fault.lastSeq+this.fault.missed)this.fault.replayed++
    if(c.index===operation.slot)return
    const state=operation.seen[c.index]
    if(state===PeerState.online)this.preexistingOnline.add(elapsed)
    else this.preexistingRecovery.add(elapsed)
    if(state===PeerState.offline)this.recovery.add(elapsed)
    else{
      this.visible.add(elapsed);this.observed++
      if(state===PeerState.resuming)this.replayOverlap.add(elapsed)
      if(c.index!==this.readers.length-1)this.uninterrupted.add(elapsed)
    }
    operation.seen[c.index]=PeerState.received
  }
  private ack(c:Reader,frame:any,received:number){
    const op=this.posted.get(frame.update_id)
    if(!op||op.slot!==c.index||op.ack||!frame.persisted||frame.epoch!==1||!Number.isSafeInteger(frame.seq)||
       frame.seq<=this.baseline||!frame.request_id||op.contentSeq!==undefined&&frame.seq!==op.contentSeq)return this.fail('ack_mismatch')
    op.ack={seq:frame.seq,requestId:frame.request_id}
    this.acks.add(received-op.sent)
  }
  async open(c:Reader,relayPort?:number,resume=false){
    const ticket=await this.issue(c.actor)
    const url=new URL(ticket.websocket_url)
    if(ticket.epoch!==1||url.origin!==this.base.replace(/^http:/,'ws:')||url.search||url.hash||url.pathname!=='/api/docs/v1/realtime')
      throw new Error('invalid_local_ticket')
    if(relayPort)url.port=String(relayPort)
    if(this.ended)throw new Error('closed_during_open')
    const ws=new WebSocket(url,{protocols:['docs.realtime.v1'],headers:{origin:this.base}} as unknown as string[])
    c.socket=ws;c.closing=false
    let handshake=false,closed=false
    ws.onopen=()=>ws.send(JSON.stringify({type:'hello',ticket:ticket.ticket}))
    ws.onerror=()=>{if(!c.closing&&!this.ended)this.fail('socket_error')}
    ws.onclose=e=>{
      closed=true
      if(ws!==c.socket)return
      c.ready=false
      if(!this.ended&&!c.closing){
        const code=String(e.code);this.closed[code]=(this.closed[code]??0)+1
        this.fail('socket_closed_'+code)
      }
    }
    ws.onmessage=e=>{
      if(ws!==c.socket||this.ended||c.closing)return
      try{
        const received=now(),frame=JSON.parse(String(e.data))
        switch(frame.type){
          case 'ping':ws.send(JSON.stringify({type:'pong',nonce:frame.nonce}));return
          case 'pong':
            if(c.index===0&&this.pingProbe&&frame.nonce===this.pingProbe.nonce)this.pingProbe.resolve()
            else this.fail('unexpected_pong')
            return
          case 'sync':
            if(frame.reset_required||frame.epoch!==1||!Number.isSafeInteger(frame.after_seq))return this.fail('unexpected_reset')
            if(resume&&!handshake){
              if(frame.after_seq<c.last)return this.fail('resume_head_regressed')
              handshake=true
              this.fault.missed=frame.after_seq-c.last
              ws.send(JSON.stringify({type:'sync',epoch:1,after_seq:c.last}))
              return
            }
            if(frame.after_seq!==c.last)return this.fail('sync_watermark_mismatch')
            c.ready=true;return
          case 'ack':return this.ack(c,frame,received)
          case 'content':
            // The initial hello starts at the server head. Ignore speculative
            // pushes until the server acknowledges our older resume cursor.
            if(resume&&!c.ready)return
            return this.content(c,frame)
          default:return this.fail('unexpected_frame')
        }
      }catch{this.fail('frame_decode')}
    }
    await until(()=>closed||c.ready,15_000,'socket_sync_timeout')
    if(closed||!c.ready)throw new Error('socket_handshake_closed')
  }
  async disconnect(c:Reader,cut:()=>void,holdMs:number){
    const start=now()
    this.fault.attempted=true;this.fault.lastSeq=c.last
    c.faulted=true;c.closing=true
    cut()
    await until(()=>!c.ready,5_000,'fault_not_observed')
    this.fault.interrupted=true
    await sleep(holdMs)
    await until(()=>this.baseline+this.acks.count>this.fault.lastSeq,15_000,'no_commit_during_fault')
    await this.open(c,undefined,true)
    const watermark=this.fault.lastSeq+this.fault.missed
    await until(()=>c.last>=watermark,30_000,'fault_not_recovered')
    c.faulted=false
    this.fault.restored=this.fault.missed>0&&this.fault.replayed===this.fault.missed
    this.fault.elapsedMs=Math.ceil(now()-start)
  }
  send(slot:number){
    const sender=this.readers[slot]!
    if(!sender.ready||sender.socket?.readyState!==1)return this.fail('editor_not_connected')
    const text=sender.replica.getArray<Y.Map<Y.Text>>('blocks').get(slot).get('text')!
    const update=appendLocal(sender.replica,()=>text.insert(text.length,'x'))
    const id=randomUUID(),hash=digest(update),seen=new Uint8Array(this.readers.length)
    for(const peer of this.readers){
      if(peer.index===slot)continue
      // The reader is offline between the TCP cut and the acknowledgement
      // of its resumed cursor. Subsequent sends are online even when older
      // updates are still being replayed. A close outside this fault fails.
      if(peer.faulted&&(peer.closing||!peer.ready||peer.socket?.readyState!==1)){
        seen[peer.index]=PeerState.offline;this.offlineExpected++
      }else{
        const catchingUp=peer.faulted&&peer.last<this.fault.lastSeq+this.fault.missed
        seen[peer.index]=catchingUp?PeerState.resuming:peer.faulted?PeerState.resumed:PeerState.online
        if(catchingUp)this.overlapExpected++
        this.expected++
      }
    }
    const payload=JSON.stringify({type:'update',epoch:1,update_id:id,payload:Buffer.from(update).toString('base64')})
    const sent=now()
    this.posted.set(id,{id,slot,actor:sender.actor.m,memberId:sender.actor.memberId,hash,seen,sent})
    sender.socket.send(payload)
    return sent
  }
  checkConvergence(vector:Buffer){
    return this.readers.filter(c=>Buffer.from(Y.encodeStateVector(c.replica)).equals(vector)).length
  }
  close(){
    this.ended=true
    for(const c of this.readers){c.closing=true;c.socket?.close();c.replica.destroy()}
  }
}


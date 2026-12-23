// Local deterministic tests for the driver only. Never counted as service evidence.
import {test} from 'node:test'
import assert from 'node:assert/strict'
import * as Y from 'yjs'
import {seedContent,Collaboration} from './collaboration.ts'
import {difference} from './diagnostics.ts'
import {Distribution,failureSite,Preparation,SendRate} from './probes.ts'

test('counter rates use the observed duration, preserve missing instruments and detect resets',()=>{
  const sample=(at,statements)=>({at,accounts:{web:{statements}},tables:null,global:null})
  const result=difference(sample(500,100),sample(3000,115))
  assert.deepEqual(result.accounts,{web:{statements:15,statementsPerSecond:6}})
  assert.equal(result.tables,null)
  assert.equal(difference(sample(500,110),sample(3000,109)).accounts,null)
})

test('latency quantiles round conservatively',()=>{
  const sample=new Distribution()
  assert.equal(sample.summary().p95,null)
  for(let i=0;i<18;i++)sample.add(299.9)
  sample.add(300.001);sample.add(700)
  assert.equal(sample.summary().p95,300.1)
  assert.equal(sample.summary().max,700)
})

test('full editor layout fits the update size and projected document budgets',async()=>{
  let n=0
  const doc=new Y.Doc()
  try{
    const seed=await seedContent(20,1984*1024,async payload=>{
      const update=Buffer.from(payload,'base64')
      assert.ok(update.length<=256*1024)
      Y.applyUpdate(doc,update)
      return ++n
    })
    assert.equal(seed.seq,17)
    assert.deepEqual(Y.encodeStateAsUpdate(doc),seed.state)
    const body=doc.getArray('blocks').toJSON()
    assert.equal(body.length,36)
    assert.ok(Buffer.byteLength(JSON.stringify({schema_version:1,blocks:body}))+24_000<2*1024*1024)
  }finally{doc.destroy()}
})

test('resumed cursor includes pre-cut in-flight commits without changing the original visibility bucket',async t=>{
  const errors=[],frames=[],base='http://127.0.0.1:1'
  let replaying=false
  const saved=Object.getOwnPropertyDescriptor(globalThis,'WebSocket')
  const emit=(ws,frame)=>queueMicrotask(()=>ws.onmessage({data:JSON.stringify(frame)}))
  class LocalPeer{
    readyState=1
    constructor(){queueMicrotask(()=>this.onopen())}
    send(raw){
      const packet=JSON.parse(raw)
      if(packet.type==='hello')emit(this,{type:'sync',epoch:1,after_seq:1+frames.length})
      if(packet.type==='ping')emit(this,{type:'pong',nonce:packet.nonce})
      if(packet.type==='sync'){
        emit(this,packet)
        // Simulate a new update after the authenticated sync response, before
        // the older deltas arrive. This must count as a live delivery.
        queueMicrotask(()=>{replaying=true;room.send(0)})
        for(const frame of frames)emit(this,frame)
      }
      if(packet.type==='update'){
        const seq=2+frames.length
        frames.push({...packet,type:'content',seq,actor_id:'editor'})
        if(replaying)emit(room.readers[1].socket,frames.at(-1))
        emit(this,{type:'ack',persisted:true,update_id:packet.update_id,epoch:1,seq,request_id:'ack_'+seq})
      }
    }
    close(){this.readyState=3;this.onclose({code:1006})}
  }
  Object.defineProperty(globalThis,'WebSocket',{value:LocalPeer,configurable:true})
  t.after(()=>saved?Object.defineProperty(globalThis,'WebSocket',saved):delete globalThis.WebSocket)
  const seed=await seedContent(1,0,async()=>1)
  const room=new Collaboration([{m:'1',memberId:'editor'},{m:'2',memberId:'viewer'}],base,
    async()=>({ticket:'offline',websocket_url:'ws://127.0.0.1:1/api/docs/v1/realtime',epoch:1}),seed.state,1,e=>errors.push(e))
  try{
    const [editor,observer]=room.readers
    await room.open(editor);await room.open(observer)
    await room.ping()
    room.send(0)
    const resume=room.disconnect(observer,()=>observer.socket.close(),0)
    room.send(0);room.send(0)
    await resume
    assert.equal(room.fault.missed,3)
    assert.equal(room.fault.replayed,3)
    assert.equal(room.fault.restored,true)
    assert.equal(room.visible.count,2)
    assert.equal(room.uninterrupted.count,0)
    assert.equal(room.recovery.count,2)
    assert.equal(room.allDelivered,true)
    assert.deepEqual(room.deliveries,{online:{expected:2,observed:2},offline:{expected:2,observed:2},duringReplay:{expected:1,observed:1}})
    assert.equal(room.latency().priorOnlineVisibility.samples,1)
    assert.equal(room.latency().priorReconnectDelivery.samples,3)
    assert.equal(room.latency().onlineDuringReplay.samples,1)
    assert.deepEqual(errors,[])
  }finally{room.close()}
})

test('driver error locations contain neither raw messages nor machine-specific paths',()=>{
  const e=new TypeError('opaque credentials must stay private')
  e.stack='TypeError: sensitive input\n    at /Users/example/workspace/scripts/lark-load/docs/docs.workload.ts:169:17\n    at /sensitive/input.ts:2:8\n'
  assert.deepEqual(failureSite(e),{type:'TypeError',frames:[{source:'docs.workload.ts',line:169,column:17}]})
})

test('start-aligned 20 Hz rate rejects a catch-up burst even when total writes match',()=>{
  const exact=new SendRate(20,2),burst=new SendRate(20,2),outside=new SendRate(20,2)
  for(let i=0;i<40;i++){
    exact.sent(i*50+0.1,i)
    burst.sent(i===19?1000.1:i*50+0.2,i)
    outside.sent(i===39?2000:i*50,i)
  }
  assert.equal(exact.summary().compliant,true)
  assert.deepEqual(exact.summary().actualPerSecond,[20,20])
  assert.equal(burst.summary().compliant,false)
  assert.deepEqual(burst.summary().actualPerSecond,[19,21])
  assert.equal(burst.summary().lateSlots,1)
  assert.equal(outside.summary().compliant,false)
  assert.equal(outside.summary().outside,1)
  assert.deepEqual(outside.summary().actualPerSecond,[20,19])
  assert.throws(()=>exact.sent(200,6),/non_monotonic_send/)
})

test('setup counts all actors and grants, identifies a lost peer before the measurement window',async()=>{
  async function fixture(){
    const readiness=new Preparation()
    for(const key of ['password_login','password_login','document_grants','seed_updates']){
      await readiness.attempt(key,async()=>true)
    }
    await readiness.attempt('connect',async()=>true,()=>1)
    return readiness
  }
  const ready=await fixture()
  await ready.attempt('connect',async()=>true,()=>2)
  assert.equal(ready.ready(2,1),true)
  assert.equal(ready.ready(2,2),false)
  const lost=await fixture()
  await lost.attempt('connect',async()=>true,()=>1)
  assert.equal(lost.ready(2,1),false)
  const rejected=await fixture()
  await assert.rejects(rejected.attempt('connect',async()=>{throw new Error('private contents')},()=>1))
  assert.equal(rejected.ready(2,1),false)
  const data=rejected.summary()
  assert.equal(data.connect.completed,1)
  assert.equal(data.connect.attempts[1].ordinal,2)
  assert.equal(data.connect.attempts[1].ok,false)
  assert.equal(data.connect.attempts[1].connections,1)
  assert.equal(JSON.stringify(data).includes('private contents'),false)
})


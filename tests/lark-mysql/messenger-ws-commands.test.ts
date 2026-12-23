import { randomUUID } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import { assertLarkApiData, auditedFetch, recordLarkEvidence } from '../helpers/lark-evidence'
import { realtimeFixture, type RealtimeTestActor } from '../helpers/messenger-realtime-fixture'

const fixture = realtimeFixture(true)
const { actor, authenticate, minted, faults } = fixture
const test = (name:string,action:()=>Promise<void>) => it(name,action,30000)
async function http(user:RealtimeTestActor,operation:string,body:object,key:string=randomUUID()) {
  const entry=fixture.release.manifest.http.find(e=>e.origin.operationId===operation)!
  const response=await auditedFetch(fixture.base+entry.path,{method:'POST',headers:{
    ...user.cookie,'Content-Type':'application/json','Idempotency-Key':key,
  },body:JSON.stringify(body)})
  expect(response.status).toBe(200)
  const value=await response.json()
  expect(value).toMatchObject({ok:true})
  return value.data
}
async function group() {
  const owner=await actor(),reader=await actor(owner.t)
  const sql=fixture.database.admin
  const [identity]=await sql`SELECT t.public_id AS tenant_id,m.public_id AS member_id FROM feishu_admin.tenant t JOIN feishu_admin.member m ON m.tenant_id=t.id WHERE t.id=${owner.t} AND m.id=${reader.m}`
  const {id}=await http(owner,'groupCreate',{name:'Realtime',member_ids:[identity]})
  const [row]=await sql`SELECT c.id,c.next_event_seq,c.next_seq,p.id AS pid,p.membership_version FROM feishu_admin.msg_conversation c JOIN feishu_admin.msg_participant p ON p.conversation_id=c.id WHERE c.public_id=${id} AND p.member_id=${reader.m}`
  const cid=String(row!.id),pid=String(row!.pid)
  const target={conversation_id:id,membership_version:String(row!.membership_version),after_event_seq:(BigInt(String(row!.next_event_seq))-1n).toString()}
  const message=(text='Realtime 🚀')=>({client_message_id:randomUUID(),type:'text',content:{schema_version:1,blocks:[{node_id:'p',type:'paragraph',children:[{node_id:'t',type:'text',text}]}]}})
  const state=async()=>{
    const rows={
      messages:await sql`SELECT public_id,seq,created_event_seq,client_message_id,body_json,row_version FROM feishu_admin.msg_message WHERE conversation_id=${cid} ORDER BY seq`,
      events:await sql`SELECT public_id,event_seq,event_type,payload FROM feishu_admin.msg_event WHERE conversation_id=${cid} ORDER BY event_seq`,
      cursor:await sql`SELECT device_id,membership_version,offered_event_seq,delivered_event_seq FROM feishu_admin.msg_device_cursor WHERE participant_id=${pid}`,
      ranges:await sql`SELECT start_seq,end_seq FROM feishu_admin.msg_read_range WHERE participant_id=${pid} ORDER BY start_seq`,
      receipts:await sql`SELECT operation_id,member_id,target_key,idempotency_key,state FROM feishu_admin.msg_idempotency WHERE identity_tenant_id=${owner.t} AND operation_id!='realtimeTicket' ORDER BY id`,
    }
    recordLarkEvidence('database',rows)
    return rows
  }
  return {owner,reader,id,cid,pid,target,message,state,sql}
}

test('TC-MSG-REALTIME-PERSISTED: commit barrier, HTTP replay and WS duplicate agree on one message and one durable event',async()=>{
  const {owner,id,cid,message,state,sql}=await group(), command=message()
  const client=await authenticate(await minted(owner),owner.browser)
  expect(client.frame.type).toBe('session.ready')
  const before=await state()
  let unblock!:()=>void,paused=false
  const wait=new Promise<void>(resolve=>{unblock=resolve})
  faults.beforeMessageCommit=async()=>{paused=true;await wait}
  const request_id=client.send('message.send',{conversation_id:id,command})
  try {
    await vi.waitFor(()=>expect({paused,received:client.frames.slice(1)}).toEqual({paused:true,received:[]}),{timeout:4200})
    expect(await state()).toEqual(before)
  } finally {unblock()}
  const frame=await client.receive(1)
  expect(frame).toMatchObject({type:'message.persisted',request_id,payload:{
    client_message_id:command.client_message_id,conversation_id:id,seq:'1',version:1,status:'persisted',
  }})
  const db=await state()
  expect(db.messages).toEqual([{public_id:frame.payload.message_id,seq:frame.payload.seq,created_event_seq:frame.payload.event_seq,
    client_message_id:command.client_message_id,body_json:command.content,row_version:'1'}])
  expect(db.events.slice(before.events.length)).toEqual([expect.objectContaining({event_seq:frame.payload.event_seq,event_type:'message.created'})])
  const replay=await http(owner,'messageSend',{...command,conversation_id:id},request_id)
  assertLarkApiData('messageSend','HTTP replay agrees with committed WS and SQL message', {
    id:replay.id,seq:replay.seq,content:replay.content,event_seq:replay.event_seq,
  },{id:frame.payload.message_id,seq:'1',content:command.content,event_seq:frame.payload.event_seq})
  client.send('message.send',{conversation_id:id,command},request_id)
  expect(await client.receive(2)).toEqual(frame)
  expect(await state()).toEqual(db)

  const sequences=()=>sql`SELECT next_seq,next_event_seq FROM feishu_admin.msg_conversation WHERE id=${cid}`
  const committed=await sequences()
  expect(committed).toHaveLength(1)
  const rejected=client.send('message.send',{conversation_id:id,command:{
    client_message_id:randomUUID(),type:'rich',content:{schema_version:1,blocks:[{
      node_id:'p',type:'paragraph',children:[{node_id:'u',type:'link',label:'Unsafe',url:'javascript:void(0)'}],
    }]},
  }})
  expect(await client.receive(3)).toMatchObject({type:'error',request_id:rejected,payload:{
    request_id:rejected,code:'CONTENT_INVALID',retryable:false,
  }})
  expect(await state()).toEqual(db)
  expect(await sequences()).toEqual(committed)
  recordLarkEvidence('database',{assertion:'WS rejects unsafe rich links without changing messages, events or sequences',sequences:committed})
})

test('TC-MSG-REALTIME-ROLLBACK: an error before commit leaves no message, event, receipt or persisted ACK',async()=>{
  const {owner,id,message,state}=await group()
  const client=await authenticate(await minted(owner),owner.browser)
  const before=await state()
  faults.beforeMessageCommit=async()=>{throw new Error('WS rollback probe')}
  client.send('message.send',{conversation_id:id,command:message()})
  expect(await client.receive(1)).toMatchObject({type:'error',payload:{code:'INTERNAL_ERROR'}})
  expect(await state()).toEqual(before)
  expect(client.frames.some(f=>f.type==='message.persisted')).toBe(false)
})

test('TC-MSG-REALTIME-READ: WS read state and idempotent HTTP replay preserve an exact reading hole',async()=>{
  const {owner,reader,id,message,state}=await group()
  for (let i=0;i<3;i++) await http(owner,'messageSend',{conversation_id:id,...message(String(i))})
  const client=await authenticate(await minted(reader,true),reader.device)
  const command={membership_version:'1',ranges:[{start_seq:'1',end_seq:'1'},{start_seq:'3',end_seq:'3'}]}
  const request_id=client.send('read.update',{conversation_id:id,command})
  const read=await client.receive(1)
  expect(read).toMatchObject({type:'read.state',request_id,payload:{conversation_id:id,last_read_seq:'1',ranges:command.ranges,unread_count:1}})
  const after=await state()
  expect(after.ranges).toEqual(command.ranges)
  expect(after.cursor).toEqual([])
  const replay=await http(reader,'readUpdate',{conversation_id:id,...command},request_id)
  assertLarkApiData('readUpdate','WS committed intervals and stage match HTTP replay',replay,read.payload)
  expect(await state()).toEqual(after)
})

test('TC-MSG-REALTIME-RESUME: SQL log recovers missed wakeups, ACK advances this device only and reconnect replays a stable event ID',async()=>{
  const {owner,reader,id,message,state,target}=await group()
  const client=await authenticate(await minted(reader),reader.browser)
  const snap=await http(reader,'syncBatch',{targets:[{...target,after_event_seq:'0'}]})
  expect(snap.results[0]).toMatchObject({state:'ok',scanned_through_seq:target.after_event_seq})
  const resume={targets:[target],active_conversations:[id]}
  client.send('session.resume',resume)
  const sent=await http(owner,'messageSend',{conversation_id:id,...message('no wakeup')})
  const event=await client.receive(1)
  expect(event).toMatchObject({type:'event',payload:{event_seq:sent.event_seq,resource_id:sent.id,conversation_id:id,type:'message.created'}})
  const stored=await state()
  expect(stored.events.at(-1)).toMatchObject({public_id:event.payload.event_id,event_seq:event.payload.event_seq})
  assertLarkApiData('syncBatch','Authorized log watermark was offered to this exact device',stored.cursor,
    [{device_id:reader.browser,membership_version:'1',offered_event_seq:sent.event_seq,delivered_event_seq:'0'}])
  client.ws.close()
  const next=await authenticate(await minted(reader),reader.browser)
  next.send('session.resume',resume)
  expect((await next.receive(1)).payload).toEqual(event.payload)
  const ack={conversation_id:id,membership_version:'1',device_id:reader.browser,delivered_event_seq:sent.event_seq}
  const key=next.send('delivery.ack',ack)
  next.send('ping',{nonce:'after-ack'})
  expect((await next.receive(2)).type).toBe('pong')
  const after=await state()
  expect(after.cursor).toEqual([{...stored.cursor[0],delivered_event_seq:sent.event_seq}])
  expect(after.ranges).toEqual([])
  const replay=await http(reader,'deliveryAck',ack,key)
  expect(replay.id).toBe(id)
  assertLarkApiData('deliveryAck','HTTP duplicate after WS acknowledgement leaves exact sequence and read state unchanged',await state(),after)
})

test('TC-MSG-REALTIME-HINT: inactive conversation emits only a change hint and never a private peer read event',async()=>{
  const {owner,reader,id,message,state,target}=await group()
  const client=await authenticate(await minted(reader),reader.browser)
  await http(reader,'syncBatch',{targets:[{...target,after_event_seq:'0'}]})
  const sent=await http(owner,'messageSend',{conversation_id:id,...message('private preview')})
  client.send('session.resume',{targets:[target],active_conversations:[]})
  expect(await client.receive(1)).toMatchObject({type:'conversation.changed',payload:{
    conversation_id:id,membership_version:'1',event_seq:sent.event_seq,
  }})
  expect(JSON.stringify(client.frames)).not.toContain('private preview')
  await http(owner,'readUpdate',{conversation_id:id,membership_version:'1',mark_all_up_to_seq:'1'})
  const last=(await state()).events.at(-1)!
  expect(last.event_type).toBe('read.updated')
  await vi.waitFor(async()=>expect((await state()).cursor[0]?.offered_event_seq).toBe(last.event_seq),{timeout:4200,interval:200})
  client.send('ping',{nonce:'checked'})
  expect((await client.receive(2)).type).toBe('pong')
  expect(client.frames.filter((f:any)=>f.type==='conversation.changed')).toHaveLength(1)
})

test('TC-MSG-REALTIME-GAP: a forged future resume position cannot authorize a delivery cursor',async()=>{
  const {reader,target,id,state}=await group()
  const client=await authenticate(await minted(reader),reader.browser)
  client.send('session.resume',{targets:[{...target,after_event_seq:'9223372036854775807'}],active_conversations:[id]})
  expect(await client.receive(1)).toMatchObject({type:'sync.required',payload:{code:'SYNC_REQUIRED',reason:'expired'}})
  expect((await state()).cursor).toEqual([])
})

it('TC-MSG-REALTIME-BACKPRESSURE: cap the unacknowledged window before offering the 257th event',async()=>{
  const {reader,id,cid,target,sql}=await group()
  const start=BigInt(target.after_event_seq)
  await http(reader,'syncBatch',{targets:[{...target,after_event_seq:'0'}]})
  const ids=Array.from({length:257},()=>randomUUID())
  await sql.begin(async tx=>{
    await tx.unsafe('INSERT INTO feishu_admin.msg_event(public_id,conversation_id,event_seq,event_type,resource_version,payload,expires_at,attempts) VALUES '
      +ids.map(()=>"(?,?,?,'member.changed',1,'{}',NOW(6)+INTERVAL 7 DAY,0)").join(','),
      ids.flatMap((event,index)=>[event,cid,(start+BigInt(index+1)).toString()]))
    await tx.unsafe('UPDATE feishu_admin.msg_conversation SET next_event_seq=? WHERE id=?',[(start+258n).toString(),cid])
  })
  const client=await authenticate(await minted(reader),reader.browser)
  client.send('session.resume',{targets:[target],active_conversations:[id]})
  // 32 independent short transactions can exceed 24s under concurrent MySQL
  // test load. Keep this budget below the actual socket idle timeout of 60s.
  await vi.waitFor(()=>expect(client.closed()).toBe(4429),{timeout:50000,interval:100})
  const delivered=client.frames.filter(f=>f.type==='event').map(f=>f.payload.event_id)
  expect(delivered).toEqual(ids.slice(0,256))
  expect(client.frames.at(-1)).toMatchObject({type:'sync.required',payload:{code:'SYNC_REQUIRED',reason:'backpressure'}})
  const rows=await sql`SELECT delivered_event_seq,offered_event_seq FROM feishu_admin.msg_device_cursor WHERE conversation_id=${cid} AND device_id=${reader.browser}`
  expect(rows).toEqual([{delivered_event_seq:'0',offered_event_seq:(start+256n).toString()}])
  recordLarkEvidence('database',{rows,window:delivered.length,unofferedEvent:ids.at(-1)})
},60000)

test('TC-MSG-REALTIME-REVOKED: connection loses access immediately after membership closes and cannot receive later payloads',async()=>{
  const {reader,id,pid,cid,target,sql}=await group()
  const client=await authenticate(await minted(reader),reader.browser)
  await sql.begin(async tx=>{
    await tx.unsafe("UPDATE feishu_admin.msg_membership_epoch SET left_at=NOW(6),valid_to_version=(SELECT member_set_version+1 FROM feishu_admin.msg_conversation WHERE id=?) WHERE participant_id=? AND left_at IS NULL",[cid,pid])
    await tx.unsafe("UPDATE feishu_admin.msg_participant SET state='left',left_at=NOW(6) WHERE id=?",[pid])
    await tx.unsafe("UPDATE feishu_admin.msg_conversation SET active_member_count=active_member_count-1,member_set_version=member_set_version+1 WHERE id=?",[cid])
  })
  client.send('session.resume',{targets:[{...target,after_event_seq:'0'}],active_conversations:[id]})
  expect(await client.receive(1)).toMatchObject({type:'error',payload:{code:'FORBIDDEN'}})
  await vi.waitFor(()=>expect(client.closed()).toBe(4403))
  expect(client.frames).toHaveLength(2)
  expect(await sql`SELECT * FROM feishu_admin.msg_device_cursor WHERE participant_id=${pid}`).toEqual([])
})

import { randomUUID } from 'node:crypto'
import { expect, it } from 'vitest'
import { assertLarkApiData } from '../helpers/lark-evidence'
import { db, request, group, ok, denied, span } from '../helpers/messenger-read-fixture'

it('TC-MSG-RECOVERY-ACL: independently authorize targets, scan through filtered events and fence device delivery',async()=>{
  const {reader,owner,command,cid,pid,state,start}=await group()
  const other=await group()
  const target={...command,after_event_seq:'0'}
  const [hidden]=await db.admin`SELECT id FROM feishu_admin.msg_message WHERE conversation_id=${cid} AND seq=2`
  await db.admin`INSERT INTO feishu_admin.msg_hidden(public_id,conversation_id,message_id,participant_id) VALUES(${randomUUID()},${cid},${hidden!.id},${pid})`
  ok(await request(owner,'readUpdate',{...command,mark_all_up_to_seq:'3'}))
  const before=await state()
  const batch=ok(await request(reader,'syncBatch',{targets:[target,{...other.command,after_event_seq:'0'},{...target,membership_version:'2'}],limit_per_conversation:start+1}))
  const [page,foreign,stale]=batch.results
  expect(foreign).toEqual({conversation_id:other.id,state:'unavailable',events:[],has_more:false})
  expect(stale).toEqual({conversation_id:target.conversation_id,state:'unavailable',events:[],has_more:false})
  expect(page).toMatchObject({state:'ok',has_more:true,scanned_through_seq:String(start+1)})
  const events=await db.admin`SELECT e.public_id,e.event_seq,m.public_id AS message_id,m.seq,m.plain_text FROM feishu_admin.msg_event e JOIN feishu_admin.msg_message m ON m.id=e.message_id WHERE e.conversation_id=${cid} AND m.seq<>2 ORDER BY e.event_seq`
  const continuation={targets:[{...target,after_event_seq:page.scanned_through_seq}]}
  const [next]=ok(await request(reader,'syncBatch',continuation)).results
  expect(next).toMatchObject({state:'ok',has_more:false,scanned_through_seq:String(start+12)})
  const views=[...page.events,...next.events]
  expect(views.some(event=>event.type==='read.updated')).toBe(false)
  expect(JSON.stringify(views)).not.toContain('identity_tenant_id')
  assertLarkApiData('syncBatch','durable IDs and message views match visible MySQL messages in event order',
    views.filter(event=>event.type==='message.created').map(e=>[e.event_id,e.event_seq,e.message.id,e.message.seq,e.message.content.blocks[0].children[0].text]),
    events.map(e=>[e.public_id,e.event_seq,e.message_id,e.seq,e.plain_text]))
  const after=await state()
  assertLarkApiData('syncBatch','device was offered only committed scanned events, no read or delivery was inferred',
    [after.devices.map(d=>[d.device_id,d.delivered_event_seq,d.offered_event_seq]),after.personal,after.ranges],
    [[[reader.webDevice,'0',String(start+12)]],before.personal,before.ranges])
  const replay=ok(await request(reader,'syncBatch',continuation))
  expect(replay.results[0]).toEqual(next)
  expect(await state()).toEqual(after)
  const ack={...command,device_id:reader.webDevice,delivered_event_seq:next.scanned_through_seq}
  ok(await request(reader,'deliveryAck',ack))
  assertLarkApiData('deliveryAck','device can durably confirm the scanned-through boundary only after sync',
    (await state()).devices[0]!.delivered_event_seq,next.scanned_through_seq)
  denied(await request(reader,'deliveryAck',{...ack,delivered_event_seq:String(start+13)}),'ACK_OUT_OF_RANGE')
},45000)

it('TC-MSG-RECOVERY-EXPIRED: expired and missing events force compensation, cursor claims cannot promote delivery',async()=>{
  const {reader,command,cid,state,start}=await group()
  const target={...command,after_event_seq:'0'}
  const before=await state()
  const stale={conversation_id:target.conversation_id,state:'sync_required',events:[],has_more:false}
  await db.admin`UPDATE feishu_admin.msg_event SET expires_at=now()-interval '1 second' WHERE conversation_id=${cid} AND event_seq=${start}`
  expect(ok(await request(reader,'syncBatch',{targets:[target]})).results).toEqual([stale])
  assertLarkApiData('syncBatch','expired gap returns no content or cursor update',await state(),before)
  await db.admin`DELETE FROM feishu_admin.msg_event WHERE conversation_id=${cid} AND event_seq=${start}`
  expect(ok(await request(reader,'syncBatch',{targets:[target]})).results).toEqual([stale])
  const forged={...target,after_event_seq:String(start+11)}
  expect(ok(await request(reader,'syncBatch',{targets:[forged]})).results).toEqual([stale])
  assertLarkApiData('syncBatch','forged gaps cannot allocate a new device cursor',(await state()).devices,before.devices)
  denied(await request(reader,'deliveryAck',{...command,device_id:reader.webDevice,delivered_event_seq:String(start+11)}),'ACK_OUT_OF_RANGE')
  const after=await state()
  expect(after.devices.every(d=>d.offered_event_seq==='0'&&d.delivered_event_seq==='0')).toBe(true)
  assertLarkApiData('syncBatch','no inferred read from invalid resume',[after.personal,after.receipts],[before.personal,before.receipts])
},30000)

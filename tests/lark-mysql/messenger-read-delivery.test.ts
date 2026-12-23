import { randomUUID } from 'node:crypto'
import { it, expect } from 'vitest'
import { assertLarkApiData } from '../helpers/lark-evidence'
import { db, request, ok, denied, group, person, span, failBeforeReadCommit, hasPendingFault } from '../helpers/messenger-read-fixture'

it('TC-MSG-DELIVERY-MERGE: two devices merge disjoint reads, bridge exactly, preserve manual unread and replay current facts',async()=>{
 const {reader,pid,command,state,start}=await group()
 await db.admin`UPDATE feishu_admin.msg_personal_state SET manual_unread=true WHERE participant_id=${pid}`
 const key=randomUUID(), input={...command,ranges:[span(10,12)]}
 const pair=await Promise.all([request(reader,'readUpdate',input,false,key),request(reader,'readUpdate',{...command,ranges:[span(4,5),span(2,4)]},true)])
 pair.forEach(ok)
 const rows=await state()
 const read=ok(await request(reader,'readStateGet',{conversation_id:command.conversation_id}))
 assertLarkApiData('readUpdate','two committed non-overlapping ranges and exact unread projection',
   [rows.ranges.map(({start_seq,end_seq})=>({start_seq,end_seq})),rows.personal[0]!.last_read_seq,rows.personal[0]!.unread_count,rows.events.length,rows.receipts.length],
   [[span(2,5),span(10,12)],'0','5',2,2])
 assertLarkApiData('readStateGet','authoritative positions, holes and personal reminder match locked MySQL rows',read,
   {...command,ranges:[span(2,5),span(10,12)],last_read_seq:'0',unread_count:5,manual_unread:true,as_of_event_seq:String(start+13)})
 expect(rows.events.map(r=>r.event_seq)).toEqual([String(start+12),String(start+13)])
 for(const event of rows.events)expect(event.payload).toEqual({schema_version:1,audience:'member',identity_tenant_id:reader.tenant,member_id:reader.member,membership_version:'1',resource_id:command.conversation_id})
 const bridged=ok(await request(reader,'readUpdate',{...command,ranges:[span(6,9),span(1,1)]}))
 expect(bridged).toMatchObject({ranges:[span(1,12)],last_read_seq:'12',unread_count:0,manual_unread:true})
 const after=await state()
 expect(ok(await request(reader,'readUpdate',input,false,key))).toEqual(bridged)
 denied(await request(reader,'readUpdate',{...command,mark_all_up_to_seq:'12'},false,key),'IDEMPOTENCY_CONFLICT')
 assertLarkApiData('readUpdate','replay and conflict create no new events, receipts, intervals or cursor writes',await state(),after)
},30000)


it('TC-MSG-DELIVERY-COUNT: a cursor is scoped to the session and state version, and may not survive another read',async()=>{
 const {reader,owner,id,command,state}=await group()
 ok(await request(reader,'readUpdate',{...command,ranges:[span(1,1),span(3,4),span(8,8)]}))
 const before=await state()
 const first=ok(await request(reader,'readStateGet',{conversation_id:id,limit:1}))
 const query={conversation_id:id,limit:1,cursor:first.next_cursor}
 expect(first.next_cursor).toBeTypeOf('string')
 const second=ok(await request(reader,'readStateGet',query))
 const last=ok(await request(reader,'readStateGet',{...query,cursor:second.next_cursor}))
 expect(last).not.toHaveProperty('next_cursor')
 assertLarkApiData('readStateGet','ordered pages match every exact interval with no overlap or omissions',
    [first,second,last].flatMap(page=>page.ranges),before.ranges.map(({start_seq,end_seq})=>({start_seq,end_seq})))
 for(const result of [await request(owner,'readStateGet',query),await request(reader,'readStateGet',query,true),await request(reader,'readStateGet',{...query,limit:2})])denied(result,'CURSOR_INVALID')
 expect(await state()).toEqual(before)
 const all=ok(await request(reader,'readUpdate',{...command,mark_all_up_to_seq:'9'}))
 expect(all).toMatchObject({ranges:[span(1,9)],last_read_seq:'9',unread_count:3})
 denied(await request(reader,'readStateGet',query),'CURSOR_INVALID')
 const after=await state()
 assertLarkApiData('readUpdate','explicit mark-all coalesces only the covered prefix',after.ranges.map(r=>[r.start_seq,r.end_seq]),[['1','9']])
},30000)

it('TC-MSG-DELIVERY-REJOIN: invalid ranges, stale membership, out-of-window reads and hidden messages leave no effects',async()=>{
 const {reader,owner,id,command,pid,cid,state}=await group()
 await db.admin`UPDATE feishu_admin.msg_message SET status='recalled',body_json=NULL,plain_text=NULL,recalled_at=now() WHERE conversation_id=${cid} AND seq=6`
 const [hidden]=await db.admin`SELECT id FROM feishu_admin.msg_message WHERE conversation_id=${cid} AND seq=5`
 await db.admin`INSERT INTO feishu_admin.msg_hidden(public_id,conversation_id,message_id,participant_id) VALUES(${randomUUID()},${cid},${hidden!.id},${pid})`
 const before=await state()
 for(const invalid of [{ranges:[span(8,7)]},{ranges:[span(1,1),span(4,5)]},{ranges:[span(6,6)]},{ranges:[span(13,13)]},{mark_all_up_to_seq:'13'},{ranges:[span(1,1)],mark_all_up_to_seq:'3'},{}]){
   denied(await request(reader,'readUpdate',{...command,...invalid}),'VALIDATION_FAILED')
 }
 denied(await request(reader,'readUpdate',{...command,membership_version:'2',ranges:[span(2,3)]}),'VERSION_CONFLICT')
 const outsider=await person(owner.tenant)
 denied(await request(outsider,'readStateGet',{conversation_id:id}),'NOT_FOUND')
 denied(await request(outsider,'readUpdate',{...command,mark_all_up_to_seq:'2'}),'NOT_FOUND')
 const current=ok(await request(reader,'readStateGet',{conversation_id:id}))
 assertLarkApiData('readStateGet','hidden and recalled rows are excluded from unread count',current.unread_count,10)
 assertLarkApiData('readUpdate','all invalid requests including failed second range roll back',await state(),before)
},30000)

it('TC-MSG-DELIVERY-ROLLBACK: fault after the result but before commit rolls back the private event, ranges and receipt',async()=>{
 const {reader,command,state}=await group()
 const before=await state(),key=randomUUID()
 failBeforeReadCommit()
 const response=await request(reader,'readUpdate',{...command,ranges:[span(1,2)]},false,key)
 expect(response.ok).toBe(false)
 expect(hasPendingFault()).toBe(false)
 assertLarkApiData('readUpdate','transaction abort restores all related tables',await state(),before)
 expect(ok(await request(reader,'readUpdate',{...command,ranges:[span(1,2)]},false,key))).toMatchObject({last_read_seq:'2',unread_count:10})
},30000)

it('TC-MSG-DELIVERY-ACK: device-bound monotonic acknowledgements leave read state unchanged',async()=>{
 const {reader,command,pid,cid,state}=await group()
 const ack={...command,device_id:reader.webDevice,delivered_event_seq:'4'}
 denied(await request(reader,'deliveryAck',ack),'ACK_OUT_OF_RANGE')
 await db.admin`INSERT INTO feishu_admin.msg_device_cursor(public_id,conversation_id,participant_id,membership_version,device_id,delivered_event_seq,offered_event_seq) VALUES(${randomUUID()},${cid},${pid},1,${reader.webDevice},0,6)`
 const before=await state(), key=randomUUID()
 denied(await request(reader,'deliveryAck',ack,true),'DEVICE_MISMATCH')
 denied(await request(reader,'deliveryAck',{...ack,delivered_event_seq:'7'}),'ACK_OUT_OF_RANGE')
 denied(await request(reader,'deliveryAck',{...ack,membership_version:'2'}),'VERSION_CONFLICT')
 expect(await state()).toEqual(before)
 const result=ok(await request(reader,'deliveryAck',ack,false,key))
 expect(result).toEqual({id:command.conversation_id,version:2})
 expect(ok(await request(reader,'deliveryAck',{...ack,delivered_event_seq:'3'}))).toEqual(result)
 const after=await state()
 assertLarkApiData('deliveryAck','only this device advanced, no reading side effects',after,
   {...before,devices:[{device_id:reader.webDevice,delivered_event_seq:'4',offered_event_seq:'6',row_version:'2'}],receipts:after.receipts})
 expect(after.receipts).toHaveLength(2)
 expect(ok(await request(reader,'deliveryAck',ack,false,key))).toEqual(result)
 denied(await request(reader,'deliveryAck',{...ack,delivered_event_seq:'5'},false,key),'IDEMPOTENCY_CONFLICT')
 assertLarkApiData('deliveryAck','replay and same-key conflict do not change delivery or read facts',await state(),after)
},30000)

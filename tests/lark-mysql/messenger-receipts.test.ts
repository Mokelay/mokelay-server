import { it,expect } from 'vitest'
import { assertLarkApiData } from '../helpers/lark-evidence'
import { db,request,group,ok,denied,span,person } from '../helpers/messenger-read-fixture'

it('TC-MSG-RECEIPTS: exact intervals, delivery by multiple devices, actor privacy and departed membership',async()=>{
 const {reader,owner,command,cid,pid,state}=await group()
 const source=await db.admin`SELECT public_id,seq,member_set_version,recipient_count FROM feishu_admin.msg_message WHERE conversation_id=${cid} ORDER BY seq`
 const target=(n:number)=>({message_id:source[n-1]!.public_id})
 const read=async(n:number)=>ok(await request(owner,'receiptsGet',target(n)))
 denied(await request(reader,'receiptsGet',target(3)),'FORBIDDEN')
 denied(await request(await person(),'receiptsGet',target(3)),'NOT_FOUND')
 ok(await request(reader,'readUpdate',{...command,ranges:[span(3,5),span(8,9)]}))
 const before=await state()
 const seen=await read(3)
 const hole=await read(7)
 const facts=await db.admin`SELECT r.start_seq,r.end_seq,m.display_name,m.public_id,t.public_id AS tenant_id
   FROM feishu_admin.msg_read_range r JOIN feishu_admin.msg_participant p ON p.id=r.participant_id
   JOIN feishu_admin.member m ON p.member_id=m.id JOIN feishu_admin.tenant t ON t.id=m.tenant_id
   WHERE p.id=${pid} AND r.start_seq<=3 AND r.end_seq>=3`
 expect(facts).toHaveLength(1)
 const identity={tenant_id:facts[0]!.tenant_id,member_id:facts[0]!.public_id,display_name:facts[0]!.display_name}
 assertLarkApiData('receiptsGet','retained epoch and interval yield exactly one named reader and no delivered devices',seen,
   {message_id:source[2]!.public_id,recipient_count:Number(source[2]!.recipient_count),read_count:1,readers:[identity],delivered_count:0,next_cursor:null,
    as_of_event_seq:String(BigInt(String(before.sequence[0]!.next_event_seq))-1n)})
 expect(hole).toMatchObject({recipient_count:1,read_count:0,readers:[],delivered_count:0})
 expect(await state()).toEqual(before)
 for (const native of [false,true]) {
   const target={...command,after_event_seq:'0'}
   const [batch]=ok(await request(reader,'syncBatch',{targets:[target]},native)).results
   ok(await request(reader,'deliveryAck',{...command,device_id:native?reader.nativeDevice:reader.webDevice,delivered_event_seq:batch.scanned_through_seq},native))
 }
 const delivered=await state()
 expect(delivered.devices).toHaveLength(2)
 assertLarkApiData('receiptsGet','same epoch on two independently acknowledged devices contributes one delivery',
   [(await read(3)).delivered_count,(await read(7)).read_count],[1,0])
 ok(await request(reader,'groupLeave',{conversation_id:command.conversation_id}))
 const left=await state()
 const closed=await read(3)
 assertLarkApiData('receiptsGet','departure retains original denominator and facts, current reader identity is no longer exposed',
    [closed.recipient_count,closed.delivered_count,closed.read_count,closed.readers],[1,1,1,[]])
 expect(await state()).toEqual(left)
},60000)

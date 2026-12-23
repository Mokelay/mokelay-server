import { randomUUID } from 'node:crypto'
import { it,expect } from 'vitest'
import { db,request,group,person,ok,denied } from '../helpers/messenger-read-fixture'
import { assertLarkApiData } from '../helpers/lark-evidence'

async function fixture(){
  const actor=await group()
  const {cid,pid}=actor
  const source=await db.admin`SELECT id,public_id,seq,plain_text FROM feishu_admin.msg_message WHERE conversation_id=${cid} ORDER BY seq`
  const row=(n:number)=>source[n-1]!
  const target=(n:number)=>({message_id:String(row(n).public_id)})
  async function hide(n:number){
    await db.admin`INSERT INTO feishu_admin.msg_hidden(public_id,conversation_id,message_id,participant_id) VALUES(${randomUUID()},${cid},${row(n).id},${pid})`
  }
  return {...actor,source,row,target,hide}
}

it('TC-MSG-CONTEXT: original sequence order, bounded radius, private holes, tombstones and no implicit reads',async()=>{
  const {id,cid,pid,reader,state,row,target,hide}=await fixture()
  await hide(3)
  await db.admin`UPDATE feishu_admin.msg_message SET expires_at=now()-interval '1 second' WHERE id=${row(5).id}`
  const before=await state()
  const view=ok(await request(reader,'messageContext',{...target(4),radius:2}))
  assertLarkApiData('messageContext','authorized SQL range without hidden seq 3 and expired body',
    view.items.map((x:{id:string,seq:string,status:string,fallback_text?:string})=>[x.id,x.seq,x.status,x.fallback_text??null]),
    [2,4,5,6].map(n=>[row(n).public_id,row(n).seq,n===5?'expired':'active',n===5?null:row(n).plain_text]))
  expect(view.items[2]).not.toHaveProperty('content')
  const hidden=ok(await request(reader,'messageContext',{...target(3),radius:1},true))
  expect(hidden.items[1]).toEqual({id:row(3).public_id,conversation_id:id,seq:'3',status:'hidden'})
  denied(await request(reader,'messageContext',{...target(3),radius:51}),'VALIDATION_FAILED')
  denied(await request(await person(),'messageContext',target(4)),'NOT_FOUND')
  await db.admin`UPDATE feishu_admin.msg_membership_epoch SET history_from_seq=5,unread_from_seq=5 WHERE conversation_id=${cid} AND participant_id=${pid}`
  denied(await request(reader,'messageContext',target(4)),'NOT_FOUND')
  assertLarkApiData('messageContext','reading context never creates read, receipt, delivery or event side effects',await state(),before)
},45000)

it('TC-MSG-THREAD: root keyset stays on the same thread and current session, no cross-root, cross-device or revoked cursor',async()=>{
  const {cid,pid,reader,state,row,target,hide}=await fixture()
  await db.admin`UPDATE feishu_admin.msg_message SET root_message_id=${row(1).id} WHERE conversation_id=${cid} AND seq IN (3,5,7,8,9)`
  await hide(5)
  const before=await state()
  const page=(cursor?:string,native=false,root=1)=>request(reader,'threadList',{...target(root),limit:2,...(cursor?{cursor}:{})},native)
  const first=ok(await page())
  expect(first.next_cursor).toBeTruthy()
  denied(await page(first.next_cursor,true),'CURSOR_INVALID')
  denied(await page(first.next_cursor,false,2),'CURSOR_INVALID')
  denied(await page(undefined,false,3),'NOT_FOUND')
  const second=ok(await page(first.next_cursor))
  const end=ok(await page(second.next_cursor))
  expect(end.next_cursor).toBeNull()
  const visible=await db.admin`SELECT m.public_id,m.seq FROM feishu_admin.msg_message m WHERE m.conversation_id=${cid} AND m.root_message_id=${row(1).id} AND NOT EXISTS(SELECT 1 FROM feishu_admin.msg_hidden h WHERE h.message_id=m.id AND h.participant_id=${pid}) ORDER BY m.seq`
  assertLarkApiData('threadList','three pages match every visible MySQL reply exactly once in sequence order',
    [...first.items,...second.items,...end.items].map(item=>({public_id:item.id,seq:item.seq})),visible)
  expect(ok(await page(undefined,false,2))).toEqual({items:[],next_cursor:null})
  await hide(1)
  denied(await page(first.next_cursor),'NOT_FOUND')
  await db.admin`UPDATE feishu_admin.msg_participant SET state='left',left_at=now() WHERE id=${pid}`
  denied(await page(second.next_cursor),'NOT_FOUND')
  assertLarkApiData('threadList','navigation preserves exact manual unread, range, devices and receipts',await state(),before)
},45000)

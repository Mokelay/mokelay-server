import { randomUUID } from 'node:crypto'
import { expect,it } from 'vitest'
import { db,request,group,ok,denied } from '../helpers/messenger-read-fixture'
import { assertLarkApiData } from '../helpers/lark-evidence'

it('TC-MSG-SEARCH: cursor and sender binding, escaped literals, visibility and retention are rechecked for every projection',async()=>{
 const {owner,reader,cid,pid,id,state}=await group()
 const other=await group()
 const q='Notes %_'
 await db.admin`UPDATE feishu_admin.msg_message SET plain_text=concat(${q},seq) WHERE conversation_id IN (${cid},${other.cid})`
 await db.admin`UPDATE feishu_admin.msg_message SET plain_text='Notes 12345' WHERE conversation_id=${cid} AND seq=1`
 await db.admin`UPDATE feishu_admin.msg_message SET expires_at=now()-interval '1 second' WHERE conversation_id=${cid} AND seq=4`
 const source=await db.admin`SELECT id,seq,public_id FROM feishu_admin.msg_message WHERE conversation_id=${cid} ORDER BY seq DESC`
 await db.admin`INSERT INTO feishu_admin.msg_hidden(public_id,conversation_id,message_id,participant_id) VALUES(${randomUUID()},${cid},${source[1]!.id},${pid})`
 const before=await state()
 const params={q,limit:4,conversation_id:id,sender_member_id:owner.memberPublic}
 const first=ok(await request(reader,'messageSearch',params))
 expect(first.next_cursor).toBeTruthy()
 const next={...params,cursor:first.next_cursor}
 denied(await request(reader,'messageSearch',{...next,q:'Notes'}),'CURSOR_INVALID')
 denied(await request(reader,'messageSearch',next,true),'CURSOR_INVALID')
 denied(await request(reader,'messageSearch',{...next,sender_member_id:reader.memberPublic}),'CURSOR_INVALID')
 const second=ok(await request(reader,'messageSearch',next))
 const last=ok(await request(reader,'messageSearch',{...next,cursor:second.next_cursor}))
 expect(last.next_cursor).toBeNull()
 const expected=source.filter(x=>!['11','4','1'].includes(String(x.seq))).map(x=>x.public_id)
 assertLarkApiData('messageSearch','authorized keyset equals exact SQL order, percent and underscore remain literal, private holes omitted',
   [...first.items,...second.items,...last.items].map(x=>x.id),expected)
 const all=ok(await request(reader,'messageSearch',{q}))
 assertLarkApiData('messageSearch','tenant-wide query cannot reveal the identical text in an unrelated tenant',all.items.map((x:{id:string})=>x.id),expected)
 expect(ok(await request(reader,'messageSearch',{q,sender_member_id:reader.memberPublic})).items).toEqual([])
 denied(await request(reader,'messageSearch',{q:'  '}),'VALIDATION_FAILED')
 await db.admin`UPDATE feishu_admin.msg_participant SET state='left',left_at=now() WHERE id=${pid}`
 denied(await request(reader,'messageSearch',next),'NOT_FOUND')
 expect(ok(await request(reader,'messageSearch',{q}))).toEqual({items:[],next_cursor:null})
 assertLarkApiData('messageSearch','search and denial do not advance read or delivery state',await state(),before)
},60000)

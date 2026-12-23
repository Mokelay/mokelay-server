import { expect,it } from 'vitest'
import { randomUUID } from 'node:crypto'
import { assertLarkApiData } from '../helpers/lark-evidence'
import { docsFixture } from '../helpers/docs-fixture'
import { grantMessengerAdmin } from '../helpers/messenger-admin'
const ok=(r:any)=>{expect(r,JSON.stringify(r)).toMatchObject({ok:true});return r.data}
const fails=(v:any,code:string)=>expect(v,JSON.stringify(v)).toMatchObject({ok:false,error:{code}})
const match=(n:number,key=randomUUID())=>({ifMatch:'"'+n+'"',key})
const f=docsFixture(['docThreadList','docThreadState','docThreadCreate','docCommentReply','docCommentDelete'],{jobs:['jobs/docs.search.json','jobs/docs.notify.json']})
it('DOC-COMMENT · epoch and mention authorization, atomic rollback, paging, resolved replies, CAS and tombstones',async()=>{
 const s=await f.seed(),{owner,editor,viewer,outsider,resource_id}=s,sql=f.database.admin
 const recipient=(await f.identity(viewer)).member_id,bad=(await f.identity(outsider)).member_id
 const create={resource_id,body:'你好🌱',epoch:1,mentions:[recipient]},key=randomUUID()
 const start=(params:object={},id=randomUUID())=>f.request(editor,'docThreadCreate',{...create,...params},{key:id})
 fails(await start({epoch:2}),'EPOCH_MISMATCH')
 fails(await start({mentions:[recipient,bad]}),'FORBIDDEN')
 expect(await sql`SELECT id FROM feishu_admin.doc_comment_thread WHERE resource_id=${s.id}`).toEqual([])
 const first=ok(await start({},key))
 expect(first).toMatchObject({state:'open',version:1,anchor_state:'document',comments:[{body:create.body,author_id:(await f.identity(editor)).member_id,deleted:false}]})
 expect(ok(await start({},key))).toEqual(first)
 assertLarkApiData('docThreadCreate','One thread, initial comment and authorized mention despite replay and failed earlier write',await sql`SELECT t.public_id,c.body,m.member_id FROM feishu_admin.doc_comment_thread t JOIN feishu_admin.doc_comment c ON t.id=c.thread_id JOIN feishu_admin.doc_mention m ON m.comment_id=c.id WHERE t.resource_id=${s.id}`,[{public_id:first.id,body:create.body,member_id:viewer.m}])
 const thread_id=first.id,body={resource_id,thread_id,state:'resolved'}
 const changed=ok(await f.request(editor,'docThreadState',body,match(1)))
 expect(changed).toMatchObject({state:'resolved',version:2})
 fails(await f.request(editor,'docThreadState',{...body,state:'open'},match(1)),'VERSION_CONFLICT')
 assertLarkApiData('docThreadState','Resolving advances thread version once despite stale writer',await sql`SELECT state,row_version FROM feishu_admin.doc_comment_thread WHERE public_id=${thread_id}`,[{state:changed.state,row_version:'2'}])
 const answer=ok(await f.request(owner,'docCommentReply',{resource_id,thread_id,body:'收到'}))
 assertLarkApiData('docCommentReply','Reply preserves resolved state and binds author and parent',await sql`SELECT t.state,c.body,c.author_member_id FROM feishu_admin.doc_comment c JOIN feishu_admin.doc_comment_thread t ON c.thread_id=t.id WHERE c.public_id=${answer.id}`,[{state:'resolved',body:answer.body,author_member_id:owner.m}])
 const page=(query:object={})=>f.request(viewer,'docThreadList',{resource_id,limit:1,...query})
 fails(await f.request(outsider,'docThreadList',{resource_id}),'RESOURCE_UNAVAILABLE')
 const a=ok(await page({thread_id})),b=ok(await page({thread_id,cursor:a.next_cursor}))
 expect(a.has_more).toBe(true);expect(b.has_more).toBe(false)
 assertLarkApiData('docThreadList','Thread replies across two cursor pages exactly match committed comment order',await sql`SELECT c.public_id FROM feishu_admin.doc_comment c JOIN feishu_admin.doc_comment_thread t ON c.thread_id=t.id WHERE t.public_id=${thread_id} ORDER BY c.id`,[a,b].map(x=>({public_id:x.items[0].comments[0].id})))
 const extra=ok(await start({block_id:randomUUID()}))
 expect(extra.anchor_state).toBe('orphaned')
 expect(ok(await page({state:'open'})).items.map((v:any)=>v.id)).toEqual([extra.id])
 const all=ok(await page())
 expect(all.has_more).toBe(true)
 expect(ok(await page({cursor:all.next_cursor})).items[0].id).toBe(extra.id)
 const deletion={resource_id,comment_id:answer.id}
 fails(await f.request(editor,'docCommentDelete',deletion,match(1)),'FORBIDDEN')
 expect(ok(await f.request(owner,'docCommentDelete',deletion,match(1)))).toEqual({ok:true,version:2})
 const after=ok(await page({state:'resolved'}))
 expect(after.items[0].comments[1]).toMatchObject({deleted:true,body:'',version:2})
 assertLarkApiData('docCommentDelete','Tombstone clears only the selected reply and leaves the thread intact',await sql`SELECT c.body,c.row_version FROM feishu_admin.doc_comment c JOIN feishu_admin.doc_comment_thread t ON c.thread_id=t.id WHERE t.public_id=${thread_id} AND c.deleted_at IS NOT NULL`,[{body:'',row_version:'2'}])
},60000)

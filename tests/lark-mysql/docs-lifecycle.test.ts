import {randomUUID} from 'node:crypto'
import {expect,it} from 'vitest'
import {docsFixture} from '../helpers/docs-fixture'
import {assertLarkApiData} from '../helpers/lark-evidence'

const operations=['docMovePreview','docMoveCommit','docRestore','docTrash','docTrashList','docGet']
const f=docsFixture(operations),request=f.request
const ok=(v:any)=>{expect(v,JSON.stringify(v)).toMatchObject({ok:true});return v.data}
const denied=(v:any,code:string)=>expect(v,JSON.stringify(v)).toMatchObject({ok:false,error:{code}})
const match=(version:number,key=randomUUID())=>({key,ifMatch:'"'+version+'"'})

it('AC-DOC-TRASH: manager-only visibility, atomic subtree, independent deletion batches and receipt replay',async()=>{
 const root=await f.seed({kind:'folder'}),{space_id,owner,editor,viewer}=root,sql=f.database.admin
 const child=await f.resource(owner,{spaceId:root.spaceId,parent:root.id,title:'Child'})
 const old=await f.resource(owner,{spaceId:root.spaceId,parent:root.id,title:'Independent'})
 const trash=(resource_id:string)=>({resource_id,confirm:true}),req=match(1)
 denied(await request(editor,'docTrash',trash(root.publicId),match(1)),'FORBIDDEN')
 denied(await request(owner,'docTrash',trash(root.publicId),match(2)),'VERSION_CONFLICT')
 const first=ok(await request(owner,'docTrash',trash(old.publicId),match(1)))
 const removed=ok(await request(owner,'docTrash',trash(root.publicId),req))
 expect(removed).toMatchObject({id:root.publicId,state:'trashed',version:2})
 expect(first.state).toBe('trashed')
 expect(ok(await request(owner,'docTrash',trash(root.publicId),req))).toEqual(removed)
 const rows=await sql`SELECT r.public_id,r.state,r.row_version,r.trash_batch,r.original_parent_id,
 TIMESTAMPDIFF(DAY,r.trashed_at,r.purge_after) AS retention,m.status FROM feishu_admin.doc_resource r
 JOIN feishu_admin.managed_resource m ON m.id=r.managed_resource_id WHERE r.space_id=${root.spaceId} ORDER BY r.id`
 assertLarkApiData('docTrash','Whole subtree marked, managed files retained for exactly 30 days',
 rows.map(r=>[r.public_id,r.state,r.row_version,r.status,r.original_parent_id,Number(r.retention)]),
 [[root.publicId,'trashed','2','trashed',null,30],[child.publicId,'trashed','2','trashed',root.id,30],[old.publicId,'trashed','2','trashed',root.id,30]])
 expect(rows[0].trash_batch).toBe(rows[1].trash_batch)
 expect(rows[0].trash_batch).not.toBe(rows[2].trash_batch)
 const contents=ok(await request(owner,'docTrashList',{space_id}))
 assertLarkApiData('docTrashList','Owner sees exactly all trashed resources, no inaccessible entries',
 contents.items.map((i:any)=>i.id).sort(),rows.map(r=>r.public_id).sort())
 expect(ok(await request(viewer,'docTrashList',{space_id})).items).toEqual([])
 denied(await request(owner,'docGet',{resource_id:child.publicId}),'RESOURCE_UNAVAILABLE')
 denied(await request(owner,'docRestore',{resource_id:old.publicId},match(2)),'RESTORE_TARGET_REQUIRED')
 const restored=ok(await request(owner,'docRestore',{resource_id:root.publicId},match(2)))
 expect(restored).toMatchObject({version:3,state:'active'})
 const live=await sql`SELECT r.public_id,r.state,r.row_version,r.trash_batch,r.trashed_at,r.purge_after,m.status
 FROM feishu_admin.doc_resource r JOIN feishu_admin.managed_resource m ON m.id=r.managed_resource_id WHERE r.space_id=${root.spaceId} ORDER BY r.id`
 assertLarkApiData('docRestore','Only the requested batch became active and all deadlines were cleared',
 live.map(r=>[r.public_id,r.state,r.row_version,r.status,r.trash_batch,r.trashed_at,r.purge_after]),
 [[root.publicId,'active','3','active',null,null,null],[child.publicId,'active','3','active',null,null,null],
 [old.publicId,'trashed','2','trashed',rows[2].trash_batch,live[2].trashed_at,live[2].purge_after]])
 expect(live[2].purge_after).toBeTruthy()
 expect(live[2].trashed_at).toBeTruthy()
},60000)

it('AC-DOC-MOVE: manager-only move, cycles, tampering, stale branches and multi-resource commit',async()=>{
 const root=await f.seed({kind:'folder'}),{owner,editor,spaceId,space_id}=root,sql=f.database.admin
 const first=await f.resource(owner,{spaceId,title:'First'}),second=await f.resource(owner,{spaceId,title:'Second'})
 const child=await f.resource(owner,{spaceId,parent:root.id,title:'Nested'})
 const target_parent_id=root.publicId,body={resource_ids:[first.publicId,second.publicId],target_space_id:space_id,target_parent_id}
 denied(await request(editor,'docMovePreview',body),'RESOURCE_UNAVAILABLE')
 denied(await request(owner,'docMovePreview',{...body,resource_ids:[root.publicId]}),'TREE_CYCLE')
 denied(await request(owner,'docMovePreview',{...body,target_parent_id:child.publicId,resource_ids:[root.publicId]}),'TREE_CYCLE')
 const preview=ok(await request(owner,'docMovePreview',body))
 expect(preview.changes.map((r:any)=>[r.resource_id,r.from_parent_id,r.to_parent_id])).toEqual(body.resource_ids.map(id=>[id,null,target_parent_id]))
 const before=await sql`SELECT tree_version,(SELECT COUNT(*) FROM feishu_admin.doc_resource r WHERE r.parent_id=${root.id}) n FROM feishu_admin.doc_space WHERE id=${spaceId}`
 assertLarkApiData('docMovePreview','Preview leaves tree version and parent links intact',before.map(r=>[Number(r.tree_version),Number(r.n)]),[[preview.tree_version,1]])
 const commit=(preview_token:string,key=randomUUID())=>request(owner,'docMoveCommit',{preview_token},{key})
 denied(await commit(preview.preview_token.slice(0,-4)+'aaaa'),'PREVIEW_STALE')
 denied(await request(editor,'docMoveCommit',{preview_token:preview.preview_token}),'PREVIEW_STALE')
 await sql`UPDATE feishu_admin.doc_resource SET row_version=row_version+1 WHERE id=${second.id}`
 denied(await commit(preview.preview_token),'PREVIEW_STALE')
 const token=ok(await request(owner,'docMovePreview',body)).preview_token,key=randomUUID()
 const saved=ok(await commit(token,key))
 expect(saved).toEqual({moved_ids:body.resource_ids,tree_version:preview.tree_version+1})
 expect(ok(await commit(token,key))).toEqual(saved)
 denied(await commit(token),'PREVIEW_STALE')
 const rows=await sql`SELECT s.tree_version,r.public_id,r.row_version,r.parent_id,m.parent_resource_id
 FROM feishu_admin.doc_resource r JOIN feishu_admin.doc_space s ON s.id=r.space_id
 JOIN feishu_admin.managed_resource m ON m.id=r.managed_resource_id WHERE r.id IN (${first.id},${second.id}) ORDER BY r.id`
 assertLarkApiData('docMoveCommit','Exactly two source roots and their Files parents changed in one tree revision',
 rows.map(r=>[r.public_id,r.parent_id,r.parent_resource_id,Number(r.tree_version),Number(r.row_version)]),
 body.resource_ids.map((id,i)=>[id,root.id,root.managedId,saved.tree_version,2+i]))
},60000)


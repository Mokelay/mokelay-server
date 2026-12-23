import {randomUUID} from 'node:crypto'
import {expect,it} from 'vitest'
import {docsFixture,type DocsActor} from '../helpers/docs-fixture'
import {assertLarkApiData} from '../helpers/lark-evidence'
import {grantMessengerAdmin} from '../helpers/messenger-admin'

const operations=['docTree','docList','docWatchSet','docFavoriteSet','docVisit','docCreate','docGet','docCopy','docRename','docShortcutCreate','docSpaceList','docSpaceCreate','docSpaceUpdate']
const f=docsFixture(operations),request=f.request
const ok=(v:any)=>{expect(v,JSON.stringify(v)).toMatchObject({ok:true});return v.data}
const denied=(v:any,code:string)=>expect(v,JSON.stringify(v)).toMatchObject({ok:false,error:{code}})
const match=(version:number,key=randomUUID())=>({key,ifMatch:'"'+version+'"'})
async function personal(a:DocsActor){return ok(await request(a,'docSpaceCreate',{name:'Personal',kind:'personal'}))}
it('AC-DOC-SPACE: shared and personal creation, tenant role, visibility, CAS and receipt replay',async()=>{
 const a=await grantMessengerAdmin(f,await f.actor(),'docs.space.create'),b=await f.actor(a.t),other=await f.actor(),sql=f.database.admin
 const first=await personal(a),attrs={name:'Knowledge base',kind:'wiki'},key=randomUUID()
 denied(await request(a,'docSpaceCreate',{name:'Second',kind:'personal'}),'VALIDATION')
 denied(await request(b,'docSpaceCreate',attrs),'FORBIDDEN')
 const second=ok(await request(a,'docSpaceCreate',attrs,{key}))
 expect(ok(await request(a,'docSpaceCreate',attrs,{key}))).toEqual(second)
 denied(await request(a,'docSpaceCreate',{...attrs,name:'Other'},{key}),'IDEMPOTENCY_CONFLICT')
 const spaces=await sql`SELECT s.public_id AS id,s.kind,s.owner_member_id,m.role,m.member_id FROM feishu_admin.doc_space s
 JOIN feishu_admin.doc_space_member m ON m.space_id=s.id WHERE s.tenant_id=${a.t} ORDER BY s.id`
 assertLarkApiData('docSpaceCreate','Personal uniqueness and one owner-manager membership per newly created space',
    spaces.map(x=>[x.id,x.kind,x.owner_member_id,x.role,x.member_id]),[[first.id,'personal',a.m,'manager',a.m],[second.id,'wiki',a.m,'manager',a.m]])
 const target={space_id:second.id,name:'Renamed',visibility:'tenant',create_role:'manager'}
 denied(await request(b,'docSpaceUpdate',target,match(1)),'FORBIDDEN')
 const updated=ok(await request(a,'docSpaceUpdate',target,match(1)))
 expect(updated).toMatchObject({name:'Renamed',kind:'wiki',visibility:'tenant',create_role:'manager',tree_version:2,version:2})
 denied(await request(a,'docSpaceUpdate',target,match(1)),'VERSION_CONFLICT')
 const changes=await sql`SELECT name,tree_version,row_version FROM feishu_admin.doc_space WHERE public_id=${second.id}`
 assertLarkApiData('docSpaceUpdate','Manager CAS, exactly one tree revision',changes,[{name:'Renamed',tree_version:'2',row_version:'2'}])
 const view=ok(await request(b,'docSpaceList'))
 expect(view).toEqual({items:[updated],has_more:false,next_cursor:null})
 expect(ok(await request(other,'docSpaceList')).items).toEqual([])
 const list=ok(await request(a,'docSpaceList',{limit:1})),more=ok(await request(a,'docSpaceList',{limit:1,cursor:list.next_cursor}))
 expect(more).toEqual({items:[updated],has_more:false,next_cursor:null})
 assertLarkApiData('docSpaceList','Visible cycle through signed cursor over live membership',list.items.concat(more.items).map((s:any)=>s.id),spaces.map(r=>r.id))
})

it('AC-DOC-RESOURCE: title normalization, ancestry, initial Yjs update, copy, shortcut and blocked readers',async()=>{
 const a=await f.actor(),b=await f.actor(a.t),sql=f.database.admin
 const space=await personal(a),space_id=space.id
 const folder=ok(await request(a,'docCreate',{space_id,kind:'folder',title:'  中文目录  '}))
 expect(folder).toMatchObject({title:'中文目录',kind:'folder',parent_id:null,permission:{role:'owner'}})
 const input={space_id,parent_id:folder.id,kind:'document',title:'Test document'},key=randomUUID()
 denied(await request(b,'docCreate',input),'RESOURCE_UNAVAILABLE')
 const doc=ok(await request(a,'docCreate',input,{key}))
 expect(ok(await request(a,'docCreate',input,{key}))).toEqual(doc)
 const content=await sql`SELECT HEX(c.state_data) AS data_hex,HEX(c.state_vector) AS vector_hex,c.body_bytes,c.block_count,c.epoch,c.head_seq,
  r.public_id AS id,p.public_id AS parent FROM feishu_admin.doc_content c JOIN feishu_admin.doc_resource r ON c.resource_id=r.id
  JOIN feishu_admin.doc_resource p ON p.id=r.parent_id WHERE c.tenant_id=${a.t}`
 assertLarkApiData('docCreate','One initial Yjs v1 state and vector with parent relationship and starting epoch',
   content.map(r=>[r.data_hex,r.vector_hex,Number(r.body_bytes),Number(r.block_count),r.epoch,r.head_seq,r.id,r.parent]),[['0000','00',Buffer.byteLength(JSON.stringify({schema_version:1,blocks:[]})),0,'1','0',doc.id,folder.id]])
 const target={resource_id:doc.id}
 denied(await request(b,'docGet',target),'RESOURCE_UNAVAILABLE')
 const seen=ok(await request(a,'docGet',target))
 expect(seen).toMatchObject({...input,id:doc.id,version:1,permission:{role:'owner'}})
 const owner=await f.identity(a)
 assertLarkApiData('docGet','Owner and public parent resolved from live membership and tree',[seen.owner_id,seen.parent_id],[owner.member_id,content[0]!.parent])
 denied(await request(a,'docRename',{...target,title:'bad'},match(3)),'VERSION_CONFLICT')
 const title='📌'.repeat(200)
 const renamed=ok(await request(a,'docRename',{...target,title},match(1)))
 expect(renamed).toMatchObject({id:doc.id,title,version:2})
 const live=await sql`SELECT r.title,m.title AS managed,r.row_version FROM feishu_admin.doc_resource r JOIN feishu_admin.managed_resource m
  ON m.id=r.managed_resource_id WHERE r.public_id=${doc.id}`
 assertLarkApiData('docRename','CAS changes resource and Files metadata together, exact Unicode title preserved',live,[{title,managed:title,row_version:'2'}])
 const copy=ok(await request(a,'docCopy',{...target,space_id,title:'Duplicate'}))
 expect(copy.id).not.toEqual(doc.id)
 const clone=await sql`SELECT r.title,r.owner_member_id AS owner,HEX(c.state_data) AS content FROM feishu_admin.doc_resource r
   JOIN feishu_admin.doc_content c ON c.resource_id=r.id WHERE r.public_id=${copy.id}`
 assertLarkApiData('docCopy','Independent copy with a fresh owner, empty state retained',clone,[{title:'Duplicate',owner:a.m,content:'0000'}])
 const shortcut=ok(await request(a,'docShortcutCreate',{...target,space_id,parent_id:null}))
 expect(shortcut).toMatchObject({kind:'shortcut',title})
 denied(await request(a,'docShortcutCreate',{resource_id:shortcut.id,space_id,parent_id:null}),'VALIDATION')
 const links=await sql`SELECT l.public_id AS id,r.public_id AS target FROM feishu_admin.doc_resource l
  JOIN feishu_admin.doc_resource r ON l.shortcut_target_id=r.id WHERE l.tenant_id=${a.t}`
 assertLarkApiData('docShortcutCreate','Shortcut target is a single real resource, never a shortcut chain',links,[{id:shortcut.id,target:doc.id}])
},30000)

it('AC-DOC-HOME: owner and shared discovery, signed keyset, visit and cleanup following revocation',async()=>{
 const s=await f.seed(),actor=s.viewer,sql=f.database.admin,id=s.publicId,target={resource_id:id}
 const other=await f.resource(s.owner,{spaceId:s.spaceId,title:'A first title'})
 await f.grant(other,actor)
 const query={view:'shared',sort:'title_asc',limit:1}
 const head=ok(await request(actor,'docList',query))
 expect(head).toMatchObject({items:[{id:other.publicId}],has_more:true})
 const last=ok(await request(actor,'docList',{...query,cursor:head.next_cursor}))
 expect(last).toMatchObject({items:[{id}],has_more:false,next_cursor:null})
 denied(await request(actor,'docList',{...query,sort:'visited_desc',cursor:head.next_cursor}),'CURSOR_STALE')
 expect(ok(await request(s.outsider,'docList',{view:'shared'})).items).toEqual([])
 const live=await sql`SELECT r.public_id AS id FROM feishu_admin.doc_resource r JOIN feishu_admin.doc_acl a ON r.id=a.resource_id
 JOIN feishu_admin.member m ON m.public_id=a.principal_public_id WHERE m.id=${actor.m} ORDER BY r.title`
 assertLarkApiData('docList','Actor-bound query returns matching grants in stable title and UUID order',
    head.items.concat(last.items).map((r:any)=>({id:r.id})),live)
 const visited=ok(await request(actor,'docVisit',target))
 expect(visited).toEqual({ok:true,version:1})
 expect(ok(await request(actor,'docList',{view:'recent',sort:'visited_desc'})).items).toMatchObject([{id}])
 const current=async()=>(await sql`SELECT member_id,last_visited_at,favorite,watching,row_version FROM feishu_admin.doc_personal
   WHERE member_id=${actor.m} AND resource_id=${s.id}`).map(r=>[r.member_id,!!r.last_visited_at,Number(r.favorite),Number(r.watching),Number(r.row_version)])
 assertLarkApiData('docVisit','Explicit visit scoped to current member only',await current(),[[actor.m,true,0,0,1]])
 const key=randomUUID(),fav={...target,favorite:true}
 expect(ok(await request(actor,'docFavoriteSet',fav,{key}))).toMatchObject({version:2})
 expect(ok(await request(actor,'docFavoriteSet',fav,{key}))).toMatchObject({version:2})
 expect(ok(await request(actor,'docList',{view:'favorites'})).items).toMatchObject([{id}])
 assertLarkApiData('docFavoriteSet','Replay has no additional write',await current(),[[actor.m,true,1,0,2]])
 expect(ok(await request(actor,'docWatchSet',{...target,watching:true}))).toMatchObject({version:3})
 assertLarkApiData('docWatchSet','Watch independent of visit and favorite',await current(),[[actor.m,true,1,1,3]])
 await sql`DELETE FROM feishu_admin.doc_acl WHERE id=${s.viewerGrant.id}`
 expect(ok(await request(actor,'docList',{view:'favorites'})).items).toEqual([])
 denied(await request(actor,'docFavoriteSet',fav,{key}),'RESOURCE_UNAVAILABLE')
 ok(await request(actor,'docFavoriteSet',{...target,favorite:false}))
 ok(await request(actor,'docWatchSet',{...target,watching:false}))
 assertLarkApiData('docWatchSet','Only stale own flags can be removed after ACL revocation',await current(),[[actor.m,true,0,0,5]])
},30000)

it('AC-DOC-TREE: authorized descendants contribute only the minimum redacted ancestor path',async()=>{
 const folder=await f.seed({kind:'folder'}),owner=folder.owner,viewer=folder.outsider,sql=f.database.admin
 const space_id=folder.space_id,child=await f.resource(owner,{parent:folder.id,spaceId:folder.spaceId,title:'Shared'})
 await f.resource(owner,{parent:folder.id,spaceId:folder.spaceId,title:'Hidden sibling'})
 await f.grant(child,viewer)
 const root=ok(await request(viewer,'docTree',{space_id})),kids=ok(await request(viewer,'docTree',{space_id,parent_id:folder.publicId}))
 expect(root.items).toEqual([{resource_id:folder.publicId,parent_id:null,title:null,placeholder:true,kind:'folder'}])
 expect(kids.items).toEqual([{resource_id:child.publicId,parent_id:folder.publicId,title:'Shared',placeholder:false,kind:'document'}])
 const own=ok(await request(owner,'docTree',{space_id}))
 expect(own.items).toEqual([{resource_id:folder.publicId,parent_id:null,title:folder.title,placeholder:false,kind:'folder'}])
 const relation=await sql`SELECT r.public_id AS id,p.public_id AS parent FROM feishu_admin.doc_resource r JOIN feishu_admin.doc_resource p
 ON p.id=r.parent_id JOIN feishu_admin.doc_acl a ON r.id=a.resource_id WHERE r.space_id=${folder.spaceId}`
 assertLarkApiData('docTree','The public edge has exactly the authorized child and its redacted ancestor',
    kids.items.map((r:any)=>({id:r.resource_id,parent:r.parent_id})),relation)
},30000)

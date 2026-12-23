import { expect,it } from 'vitest'
import { randomUUID } from 'node:crypto'
import { assertLarkApiData } from '../helpers/lark-evidence'
import { docsFixture } from '../helpers/docs-fixture'
import { grantMessengerAdmin } from '../helpers/messenger-admin'
const ok=(r:any)=>{expect(r,JSON.stringify(r)).toMatchObject({ok:true});return r.data}
const fails=(v:any,code:string)=>expect(v,JSON.stringify(v)).toMatchObject({ok:false,error:{code}})
const match=(n:number,key=randomUUID())=>({ifMatch:'"'+n+'"',key})

const f=docsFixture(['docPermissionGet','docPolicyUpdate','docGrantDelete'],{jobs:['jobs/docs.search.json','jobs/docs.notify.json']})
it('DOC-ACL · grantee masking, cursor, ancestor thresholds despite broken inheritance and revoke',async()=>{
 const s=await f.seed({kind:'folder'}),{owner,editor,viewer,outsider,resource_id}=s,sql=f.database.admin
 const read=(actor:typeof owner,params:object={})=>f.request(actor,'docPermissionGet',{resource_id,...params})
 const page=ok(await read(owner,{limit:1}))
 expect(page.effective).toMatchObject({role:'owner',can_comment:true,can_copy:true,can_download:true})
 expect(page.next_cursor).toBeTruthy()
 const next=ok(await read(owner,{limit:1,cursor:page.next_cursor}))
 const own=ok(await read(viewer))
 expect(own).toMatchObject({grants:[],effective:{role:'viewer'},next_cursor:null})
 fails(await read(outsider),'RESOURCE_UNAVAILABLE')
 assertLarkApiData('docPermissionGet','Only manager sees active grant rows across cursor pages',await sql`SELECT public_id,principal_public_id,role
  FROM feishu_admin.doc_acl WHERE resource_id=${s.id} ORDER BY id`,[...page.grants,...next.grants].map((g:any)=>({public_id:g.id,principal_public_id:g.principal_id,role:g.role})))
 const patch={resource_id,copy_role:'manager',comment_role:'editor'},opts=match(1)
 fails(await f.request(editor,'docPolicyUpdate',patch,opts),'FORBIDDEN')
 const changed=ok(await f.request(owner,'docPolicyUpdate',patch,opts))
 expect(changed).toMatchObject({version:2,copy_role:'manager',comment_role:'editor'})
 expect(ok(await f.request(owner,'docPolicyUpdate',patch,opts))).toEqual(changed)
 fails(await f.request(owner,'docPolicyUpdate',patch,match(1)),'VERSION_CONFLICT')
 const child=await f.resource(owner,{spaceId:s.spaceId,parent:s.id})
 const childPermissions=async(actor:typeof owner)=>ok(await read(actor,{resource_id:child.resource_id})).effective
 const principal=await f.identity(outsider),reader=await f.identity(viewer)
 await f.grant(child,outsider,'manager')
 await sql`INSERT INTO feishu_admin.doc_acl(tenant_id,resource_id,principal_kind,principal_tenant_id,principal_public_id,role)
   VALUES(${owner.t},${child.id},'tenant',${owner.t},${principal.tenant_id},'viewer')`
 // A different member's direct manager grant must neither promote the
 // editor nor change the source of the editor's inherited access.
 expect(await childPermissions(editor)).toMatchObject({role:'editor',inherited:true,sources:['inherited']})
 expect(await childPermissions(outsider)).toMatchObject({role:'manager',inherited:false,sources:['direct']})
 await f.grant(child,viewer)
 await sql`UPDATE feishu_admin.doc_resource SET break_inheritance=true WHERE id=${child.id}`
 expect(ok(await f.request(viewer,'docPermissionGet',{resource_id:child.resource_id})).effective).toMatchObject({role:'viewer',can_comment:false,can_copy:false})
 expect(await childPermissions(editor)).toMatchObject({role:'viewer',inherited:false,sources:['direct'],can_comment:false,can_copy:false})
 assertLarkApiData('docPermissionGet','After cutting inheritance only the tenant grant applies to the former editor',
   await sql`SELECT principal_kind,principal_public_id,role FROM feishu_admin.doc_acl
     WHERE tenant_id=${owner.t} AND resource_id=${child.id} ORDER BY id`,[
     {principal_kind:'member',principal_public_id:principal.member_id,role:'manager'},
     {principal_kind:'tenant',principal_public_id:principal.tenant_id,role:'viewer'},
     {principal_kind:'member',principal_public_id:reader.member_id,role:'viewer'}])
 assertLarkApiData('docPolicyUpdate','Only one accepted policy update and one tree change',await sql`SELECT r.copy_role,r.comment_role,r.row_version,s.tree_version
  FROM feishu_admin.doc_resource r JOIN feishu_admin.doc_space s ON s.id=r.space_id WHERE r.id=${s.id}`,
  [{copy_role:'manager',comment_role:'editor',row_version:'2',tree_version:'2'}])
 const revoke={resource_id,grant_id:s.viewerGrant.publicId},k=match(2)
 fails(await f.request(owner,'docGrantDelete',{...revoke,resource_id:child.resource_id},match(2)),'RESOURCE_UNAVAILABLE')
 expect(ok(await f.request(owner,'docGrantDelete',revoke,k))).toEqual({ok:true,version:3})
 expect(ok(await f.request(owner,'docGrantDelete',revoke,k))).toEqual({ok:true,version:3})
 fails(await read(viewer),'RESOURCE_UNAVAILABLE')
 expect(ok(await read(editor)).effective.role).toBe('editor')
 assertLarkApiData('docGrantDelete','Only the selected resource grant was deleted',
   await sql`SELECT public_id FROM feishu_admin.doc_acl WHERE resource_id=${s.id}`,[{public_id:s.editorGrant.publicId}])
},60000)

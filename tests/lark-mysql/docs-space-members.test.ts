import {randomUUID} from 'node:crypto'
import {expect,it} from 'vitest'
import {docsFixture} from '../helpers/docs-fixture'
import {mysqlRole} from '../helpers/lark-mysql-role'
import {assertLarkApiData} from '../helpers/lark-evidence'
const f=docsFixture(['docSpaceMemberUpsert','docSpaceMemberDelete','docGet','docSpaceList'])
const request=f.request
const ok=(v:any)=>{expect(v,JSON.stringify(v)).toMatchObject({ok:true});return v.data}
const denied=(v:any,code:string)=>expect(v,JSON.stringify(v)).toMatchObject({ok:false,error:{code}})
const match=(version:number,key=randomUUID())=>({key,ifMatch:'"'+version+'"'})

it('AC-DOC-SPACE-MEMBER: owner protection, local assignment, CAS and preserving direct grants',async()=>{
 const seed=await f.seed(),{owner,editor,viewer,space_id,resource_id}=seed,sql=f.database.admin
 const me=await f.identity(owner),peer=await f.identity(viewer),upsert='docSpaceMemberUpsert',remove='docSpaceMemberDelete'
 const command={space_id,member_id:peer.member_id,role:'editor'},key=randomUUID()
 denied(await request(editor,upsert,command),'FORBIDDEN')
 denied(await request(owner,upsert,{...command,member_id:me.member_id}),'FORBIDDEN')
 const added=ok(await request(owner,upsert,command,{key}))
 expect(added).toEqual({ok:true,version:1})
 expect(ok(await request(owner,upsert,command,{key}))).toEqual(added)
 const promoted=ok(await request(owner,upsert,{...command,role:'manager'}))
 expect(promoted.version).toBe(2)
 const rows=await sql`SELECT s.tree_version,m.role,m.member_id,m.row_version,m.source_pair_id FROM feishu_admin.doc_space s
 JOIN feishu_admin.doc_space_member m ON m.space_id=s.id WHERE s.id=${seed.spaceId}`
 assertLarkApiData(upsert,'One active local manager and two committed space revisions with no contact provenance',
 rows.map(r=>[r.tree_version,r.role,r.member_id,r.row_version,r.source_pair_id]),[['3','manager',viewer.m,'2',null]])
 const target={space_id,member_id:peer.member_id}
 denied(await request(owner,remove,target,match(1)),'VERSION_CONFLICT')
 const options=match(2),revoked=ok(await request(owner,remove,target,options))
 expect(revoked).toEqual({ok:true,version:3})
 expect(ok(await request(owner,remove,target,options))).toEqual(revoked)
 const left=await sql`SELECT s.tree_version,(SELECT COUNT(*) FROM feishu_admin.doc_space_member m WHERE m.space_id=s.id) grants_left,
 (SELECT COUNT(*) FROM feishu_admin.doc_acl a WHERE a.resource_id=${seed.id} AND a.principal_public_id=${peer.member_id}) direct
 FROM feishu_admin.doc_space s WHERE s.id=${seed.spaceId}`
 assertLarkApiData(remove,'One grant removed, separate ACL still active',left.map(r=>[r.tree_version,Number(r.grants_left),Number(r.direct)]),[['4',0,1]])
 expect(ok(await request(viewer,'docGet',{resource_id})).id).toBe(resource_id)
},30000)
it('AC-DOC-EXTERNAL-SPACE: exact contact-source generation and manager deletion independent from a disconnected source',async()=>{
 const seed=await f.seed(),{owner,outsider,space_id,resource_id}=seed,sql=f.database.admin
 const outside=await f.actor(),peer=await f.identity(outside),manager=await f.identity(outsider)
 const upsert='docSpaceMemberUpsert',remove='docSpaceMemberDelete'
 const external={space_id,member_id:peer.member_id,member_tenant_id:peer.tenant_id},viewer={...external,role:'viewer'}
 await sql`UPDATE feishu_admin.doc_policy SET external_collab_allowed=1 WHERE tenant_id=${owner.t}`
 denied(await request(owner,upsert,{...external,role:'manager'}),'EXTERNAL_ROLE_FORBIDDEN')
 denied(await request(owner,upsert,viewer),'FORBIDDEN')
 const edge=async(source:string)=>{
  const [pair]=await sql`INSERT INTO feishu_admin.ct_pair(public_id,left_tenant_id,left_member_id,right_tenant_id,right_member_id,state,connected_at)
   VALUES(${randomUUID()},${owner.t},${source},${outside.t},${outside.m},'connected',now()) RETURNING id`
  return String(pair!.id)
 }
 const targeted=await edge(owner.m)
 await edge(seed.editor.m)
 const granted=ok(await request(owner,upsert,viewer))
 const grants=()=>sql`SELECT source_pair_id,source_pair_version,role FROM feishu_admin.doc_space_member
 WHERE space_id=${seed.spaceId} AND member_id=${outside.m}`
 assertLarkApiData(upsert,'Only the grantor contact is the authority for external view access',await grants(),
   [{source_pair_id:targeted,source_pair_version:'1',role:'viewer'}])
 expect(ok(await request(outside,'docGet',{resource_id})).id).toBe(resource_id)
 const sqlRole=await mysqlRole()
 try{
   const lookup=()=>sqlRole.call('read_docs_space_member',[space_id,peer.tenant_id,peer.member_id])
   await sqlRole.query('SET @mokelay_app_tenant_id=?,@mokelay_app_member_id=?',[owner.t,outsider.m])
   expect(await lookup()).toEqual([])
   await sqlRole.query('SET @mokelay_app_tenant_id=?,@mokelay_app_member_id=?',[outside.t,outside.m])
   expect(await lookup()).toEqual([])
   ok(await request(owner,upsert,{space_id,member_id:manager.member_id,role:'manager'}))
   await sqlRole.query('SET @mokelay_app_tenant_id=?,@mokelay_app_member_id=?',[owner.t,outsider.m])
   expect(await lookup()).toEqual([{member_id:outside.m,member_tenant_id:outside.t}])
 }finally{await sqlRole.close()}
 await sql`UPDATE feishu_admin.ct_pair SET state='removed',removed_at=now(),row_version=row_version+1 WHERE id=${targeted}`
 denied(await request(outside,'docGet',{resource_id}),'RESOURCE_UNAVAILABLE')
 expect(ok(await request(outside,'docSpaceList')).items).toEqual([])
 await sql`UPDATE feishu_admin.ct_pair SET state='connected',removed_at=NULL,connected_at=now(),row_version=row_version+1 WHERE id=${targeted}`
 denied(await request(outside,'docGet',{resource_id}),'RESOURCE_UNAVAILABLE')
 expect(ok(await request(outside,'docSpaceList')).items).toEqual([])
 const key=match(granted.version)
 ok(await request(outsider,remove,external,key))
 assertLarkApiData(remove,'A current manager can remove a stale source even without that personal contact',await grants(),[])
 const again=ok(await request(owner,upsert,viewer))
 expect(again.version).toBe(1)
 expect(await grants()).toEqual([{source_pair_id:targeted,source_pair_version:'3',role:'viewer'}])
 expect(ok(await request(outside,'docGet',{resource_id})).id).toBe(resource_id)
},45000)


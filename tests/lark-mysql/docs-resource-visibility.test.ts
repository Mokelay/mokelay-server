import {randomUUID,createHash} from 'node:crypto'
import {expect,it} from 'vitest'
import {docsFixture} from '../helpers/docs-fixture'
import {mysqlRole} from '../helpers/lark-mysql-role'

const f=docsFixture([])
it('AC-DOC-SQL-ROUTING: no profile projection, candidate inheritance, revocation, hash consumption and connection reuse',async()=>{
 const s=await f.seed({kind:'folder'}),sql=s.db.admin
 const child=await f.resource(s.owner,{parent:s.id,spaceId:s.spaceId})
 const client=await mysqlRole()
 try{
    await client.assertRestricted('web')
    const login=async (x:typeof s.owner)=>{await client.query('SET @mokelay_app_tenant_id=?,@mokelay_app_member_id=?',[x.t,x.m])}
    const resources=()=>client.call('read_docs_visible_resources',['active',s.space_id,'all','0'])
    const spaces=()=>client.call('read_docs_visible_spaces',['0'])
    await login(s.owner)
    const aware=[{resource_id:s.id,resource_public_id:s.publicId},{resource_id:child.id,resource_public_id:child.publicId}]
    expect(await resources()).toEqual(aware)
    expect(await spaces()).toEqual([{space_id:s.spaceId,space_public_id:s.space_id}])
    expect(await client.call('read_docs_space_route',[s.space_id])).toMatchObject([{tenant_id:s.owner.t,owner_member_id:s.owner.m}])
    await login(s.outsider)
    expect(await resources()).toEqual([])
    expect(await spaces()).toEqual([])
    await login(s.viewer)
    expect(await resources()).toEqual(aware)
    await sql`UPDATE feishu_admin.doc_resource SET break_inheritance=true,row_version=row_version+1 WHERE id=${child.id}`
    expect(await resources()).toEqual(aware.slice(0,1))
    await sql`DELETE FROM feishu_admin.doc_acl WHERE id=${s.viewerGrant.id}`
    expect(await resources()).toEqual([])
    const ticket=randomUUID(),hash=createHash('sha256').update(randomUUID()).digest('hex')
    const other=await f.actor()
    await sql`INSERT INTO feishu_admin.doc_ticket(public_id,tenant_id,resource_id,member_id,ticket_hash,epoch,expires_at)
       VALUES(${ticket},${s.owner.t},${child.id},${other.m},${hash},1,now()+interval '1 minute')`
    await client.query('SET @mokelay_app_tenant_id=NULL,@mokelay_app_member_id=NULL')
    expect(await client.call('read_docs_ticket_target',['x'.repeat(64)])).toEqual([])
    expect(await client.call('read_docs_ticket_target',[hash])).toEqual([{tenant_id:s.owner.t,resource_public_id:child.publicId,
       member_id:other.m,member_tenant_id:other.t,epoch:'1',ticket_public_id:ticket}])
    await sql`UPDATE feishu_admin.doc_ticket SET used_at=now(),row_version=row_version+1 WHERE public_id=${ticket}`
    expect(await client.call('read_docs_ticket_target',[hash])).toEqual([])
 }finally{await client.close()}
})

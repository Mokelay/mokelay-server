import { expect,it } from 'vitest'
import { randomUUID } from 'node:crypto'
import { assertLarkApiData } from '../helpers/lark-evidence'
import { docsFixture } from '../helpers/docs-fixture'
import { grantMessengerAdmin } from '../helpers/messenger-admin'
const ok=(r:any)=>{expect(r,JSON.stringify(r)).toMatchObject({ok:true});return r.data}
const fails=(v:any,code:string)=>expect(v,JSON.stringify(v)).toMatchObject({ok:false,error:{code}})
const match=(n:number,key=randomUUID())=>({ifMatch:'"'+n+'"',key})
const f=docsFixture(['docPermissionGet','docGrantUpsert'],{jobs:['jobs/docs.search.json','jobs/docs.notify.json']})
it('DOC-ACL-SOURCE · grant is revoked on removal and cannot follow a different or reconnected contact',async()=>{
 const s=await f.seed({kind:'folder'}),{resource_id,owner,editor}=s,sql=f.database.admin
 const actor=await f.actor(),identity=await f.identity(actor)
 const pair=async(a:typeof owner)=>{
  const [row]=await sql`INSERT INTO feishu_admin.ct_pair(public_id,left_tenant_id,left_member_id,right_tenant_id,right_member_id,state,connected_at)
    VALUES(${randomUUID()},${a.t},${a.m},${actor.t},${actor.m},'connected',now()) RETURNING id`
  return row!.id
 }
 const main=await pair(owner),unrelated=await pair(editor)
 const input={resource_id,principal_kind:'member',principal_id:identity.member_id,principal_tenant_id:identity.tenant_id,role:'editor'}
 const grant=(actor:typeof owner,body:Record<string,unknown>=input,key=randomUUID())=>f.request(actor,'docGrantUpsert',body,{key})
 const read=()=>f.request(actor,'docPermissionGet',{resource_id})
 fails(await grant(editor),'FORBIDDEN')
 fails(await grant(owner,{...input,role:'manager'}),'EXTERNAL_ROLE_FORBIDDEN')
 fails(await grant(owner,{...input,source_pair_id:unrelated}),'VALIDATION')
 const key=randomUUID(),value=ok(await grant(owner,input,key))
 expect(value).toMatchObject({...identityGrant(identity),version:1,expires_at:null})
 expect(ok(await grant(owner,input,key))).toEqual(value)
 expect(ok(await read()).effective.role).toBe('editor')
 const proof=()=>sql`SELECT source_pair_id,source_pair_version,role FROM feishu_admin.doc_acl WHERE resource_id=${s.id} AND public_id=${value.id}`
 assertLarkApiData('docGrantUpsert','Grant pins the acting manager and current relationship generation',await proof(),[{source_pair_id:main,source_pair_version:'1',role:'editor'}])
 await sql`UPDATE feishu_admin.ct_pair SET state='removed',row_version=row_version+1 WHERE id=${main}`
 fails(await read(),'RESOURCE_UNAVAILABLE')
 await sql`UPDATE feishu_admin.ct_pair SET state='connected',row_version=row_version+1 WHERE id=${main}`
 fails(await read(),'RESOURCE_UNAVAILABLE')
 expect(ok(await grant(owner,{...input,role:'viewer'}))).toMatchObject({id:value.id,version:2})
 expect(ok(await read()).effective.role).toBe('viewer')
 assertLarkApiData('docGrantUpsert','Explicit regrant updates the same ACL to the new relationship generation',await proof(),[{source_pair_id:main,source_pair_version:'3',role:'viewer'}])
 const local=await f.identity(s.outsider)
 const command={resource_id,principal_kind:'member',principal_id:local.member_id,role:'viewer'}
 fails(await grant(owner,{...command,expires_at:'2001-01-01T00:00:00Z'}),'VALIDATION')
 expect(ok(await grant(owner,command))).toMatchObject({principal_id:local.member_id,principal_tenant_id:local.tenant_id})
 expect(ok(await f.request(s.outsider,'docPermissionGet',{resource_id})).effective.role).toBe('viewer')
},60000)
function identityGrant(identity:{member_id:string,tenant_id:string}){return {principal_id:identity.member_id,principal_tenant_id:identity.tenant_id,role:'editor'}}

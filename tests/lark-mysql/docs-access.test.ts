import { expect,it } from 'vitest'
import { randomUUID } from 'node:crypto'
import { assertLarkApiData } from '../helpers/lark-evidence'
import { docsFixture } from '../helpers/docs-fixture'
import { grantMessengerAdmin } from '../helpers/messenger-admin'
const ok=(r:any)=>{expect(r,JSON.stringify(r)).toMatchObject({ok:true});return r.data}
const fails=(v:any,code:string)=>expect(v,JSON.stringify(v)).toMatchObject({ok:false,error:{code}})
const match=(n:number,key=randomUUID())=>({ifMatch:'"'+n+'"',key})
const f=docsFixture(['docAccessList','docAccessDecide','docAccessRequest','docPermissionGet'],{jobs:['jobs/docs.search.json','jobs/docs.notify.json']})
it('DOC-REQUEST · opaque receipt, pending refresh, manager approval, stale decision and atomic ACL',async()=>{
 const s=await f.seed({kind:'folder'}),{owner,editor,viewer,outsider,resource_id}=s,sql=f.database.admin
 const remote=await f.actor(),identity=await f.identity(outsider)
 const requests=()=>sql`SELECT public_id,requested_role,reason,state,row_version FROM feishu_admin.doc_access_request WHERE resource_id=${s.id}`
 const body={resource_id,role:'viewer',reason:'review'}
 const submit=(actor:typeof owner,input:Record<string,unknown>=body,key=randomUUID())=>f.request(actor,'docAccessRequest',input,{key})
 expect(ok(await submit(remote))).toMatchObject({accepted:true})
 expect(ok(await submit(outsider,{...body,resource_id:randomUUID()}))).toMatchObject({accepted:true})
 expect(await requests()).toEqual([])
 const key=randomUUID(),receipt=ok(await submit(outsider,body,key))
 expect(receipt).toMatchObject({accepted:true})
 expect(ok(await submit(outsider,body,key))).toEqual(receipt)
 fails(await submit(outsider,{...body,role:'editor'},key),'IDEMPOTENCY_CONFLICT')
 ok(await submit(outsider,{...body,role:'editor'}))
 const list=()=>f.request(owner,'docAccessList',{resource_id})
 fails(await f.request(editor,'docAccessList',{resource_id}),'FORBIDDEN')
 const {items:[request],has_more}=ok(await list())
 expect(has_more).toBe(false)
 expect(request).toMatchObject({resource_id,requester_id:identity.member_id,role:'editor',state:'pending',version:2})
 expect(request.id).not.toBe(receipt.receipt_id)
 assertLarkApiData('docAccessRequest','Only the current tenant stores a pending request, re-submission edits one record',await requests(),[
   {public_id:request.id,requested_role:'editor',reason:'review',state:'pending',row_version:'2'}])
 assertLarkApiData('docAccessList','Only manager sees this requester and pending version',await sql`SELECT m.public_id,r.row_version FROM feishu_admin.doc_access_request r JOIN feishu_admin.member m ON m.id=r.requester_member_id WHERE r.resource_id=${s.id}`,[{public_id:request.requester_id,row_version:String(request.version)}])
 const decide={request_id:request.id,resource_id,decision:'approve'},opts=match(2)
 fails(await f.request(owner,'docAccessDecide',decide,match(1)),'VERSION_CONFLICT')
 const result=ok(await f.request(owner,'docAccessDecide',decide,opts))
 expect(result).toMatchObject({state:'approved',version:3})
 expect(ok(await f.request(owner,'docAccessDecide',decide,opts))).toEqual(result)
 expect(ok(await list()).items).toEqual([])
 expect(ok(await f.request(outsider,'docPermissionGet',{resource_id})).effective.role).toBe('editor')
 assertLarkApiData('docAccessDecide','Decision, principal, grant role and decider are committed together',await sql`SELECT r.state,r.decider_member_id,a.role FROM feishu_admin.doc_access_request r JOIN feishu_admin.doc_acl a ON r.resource_id=a.resource_id
   WHERE a.principal_public_id=${identity.member_id} AND r.public_id=${request.id}`,[{state:'approved',decider_member_id:owner.m,role:'editor'}])
 ok(await submit(viewer,{...body,role:'editor'}))
 const other=ok(await list()).items[0]
 expect(ok(await f.request(owner,'docAccessDecide',{...decide,request_id:other.id,decision:'reject'},match(1))).state).toBe('rejected')
 expect(ok(await f.request(viewer,'docPermissionGet',{resource_id})).effective.role).toBe('viewer')
 ok(await submit(viewer))
 await sql`UPDATE feishu_admin.doc_access_request SET expires_at=now()-interval '1 hour' WHERE resource_id=${s.id} AND state='pending'`
 const expired=ok(await list()).items[0]
 expect(expired.state).toBe('expired')
 fails(await f.request(owner,'docAccessDecide',{...decide,request_id:expired.id},match(expired.version)),'REQUEST_STALE')
},60000)

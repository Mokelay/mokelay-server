import {randomUUID} from 'node:crypto'
import {expect,it} from 'vitest'
import {docsFixture} from '../helpers/docs-fixture'
import {grantMessengerAdmin} from '../helpers/messenger-admin'
import {assertLarkApiData} from '../helpers/lark-evidence'

const f=docsFixture(['docAuditList','docCapabilities','docGet','docCreate']),request=f.request
const ok=(v:any)=>{expect(v,JSON.stringify(v)).toMatchObject({ok:true});return v.data}
const denied=(v:any,code:string)=>expect(v,JSON.stringify(v)).toMatchObject({ok:false,error:{code}})
it('AC-DOC-AUDIT: tenant auditor sees only redacted metadata and has no implicit permission to open documents',async()=>{
 const seed=await f.seed(),{owner,outsider,resource_id}=seed,sql=f.database.admin
 const who=await f.identity(owner),auditor=await grantMessengerAdmin(f,outsider,'docs.audit.read')
 const peer=await f.actor(),action='docRestore',secret='must not be projected '+randomUUID()
 const insert=async(tenant:string,object_type:string,object_key:string,actor:string|null,outcome:string,op=action)=>{
   const id=randomUUID()
   await sql`INSERT INTO feishu_admin.audit_event(tenant_id,public_id,actor_member_id,action,object_type,object_key,outcome,request_id,changes)
    VALUES(${tenant},${id},${actor},${op},${object_type},${object_key},${outcome},${randomUUID()},${JSON.stringify({secret})})`
   return id
 }
 const first=await insert(owner.t,'doc',resource_id,owner.m,'success')
 const next=await insert(owner.t,'docs',resource_id,null,'failure')
 await insert(owner.t,'doc',randomUUID(),owner.m,'denied')
 await insert(owner.t,'tenant',resource_id,owner.m,'denied')
 await insert(owner.t,'docs',resource_id,owner.m,'success','docMoveCommit')
 await insert(peer.t,'doc',resource_id,peer.m,'success')
 denied(await request(owner,'docAuditList'),'MFA_REQUIRED')
 denied(await request(auditor,'docGet',{resource_id}),'RESOURCE_UNAVAILABLE')
 const filters={resource_id,action,from_time:'2025-01-01T00:00:00Z',to_time:'2099-01-01T00:00:00Z',limit:1}
 const page=ok(await request(auditor,'docAuditList',filters))
 expect(page).toMatchObject({items:[{id:next,actor_id:'external_or_system',resource_id,result:'failed',action}],has_more:true})
 expect(JSON.stringify(page)).not.toContain(secret)
 const last=ok(await request(auditor,'docAuditList',{...filters,cursor:page.next_cursor}))
 expect(last).toMatchObject({items:[{id:first,actor_id:who.member_id,result:'success'}],has_more:false,next_cursor:null})
 const actual=[...page.items,...last.items]
 expect(actual.every(x=>Object.keys(x).sort().join(',')==='action,actor_id,id,occurred_at,resource_id,result')).toBe(true)
 const audit=await sql`SELECT public_id,object_key,action FROM feishu_admin.audit_event WHERE tenant_id=${owner.t}
  AND object_type IN ('doc','docs') AND object_key=${resource_id} AND action=${action} ORDER BY id DESC`
 assertLarkApiData('docAuditList','Filtered metadata pages exactly match tenant audit records without changes or IP addresses',
  actual.map(r=>[r.id,r.resource_id,r.action]),audit.map(r=>[r.public_id,r.object_key,r.action]))
 denied(await request(auditor,'docAuditList',{...filters,action:'docRename',cursor:page.next_cursor}),'CURSOR_STALE')
 denied(await request(auditor,'docAuditList',{...filters,to_time:filters.from_time}),'VALIDATION')
 const none=ok(await request(auditor,'docAuditList',{resource_id:randomUUID()}))
 expect(none.items).toEqual([])
},45000)
it('AC-DOC-TYPES: release capabilities and tenant file limits; no fallback from uninstalled editors',async()=>{
 const s=await f.seed(),{owner,space_id}=s,sql=f.database.admin
 const list=ok(await request(owner,'docCapabilities'))
 const enabled=list.items.filter((c:any)=>c.enabled).map((c:any)=>c.type).sort()
 const future=list.items.filter((c:any)=>!c.enabled)
 expect(enabled).toEqual(['document','file','folder','shortcut','wiki'])
 expect(future.map((c:any)=>c.type).sort()).toEqual(['base','form','minutes','sheet','slides','whiteboard'])
 expect(future.every((v:any)=>v.phase==='P1')).toBe(true)
 denied(await request(owner,'docCreate',{space_id,kind:'sheet',title:'Uninstalled'}),'VALIDATION')
 const [actual]=await sql`SELECT file_bytes_max,(SELECT COUNT(*) FROM feishu_admin.doc_resource
   WHERE tenant_id=${owner.t}) n FROM feishu_admin.doc_policy WHERE tenant_id=${owner.t}`
 const file=list.items.find((c:any)=>c.type==='file')
 assertLarkApiData('docCapabilities','Tenant policy limit projected; no unsupported resource created',
   [file.description.includes(String(actual!.file_bytes_max)),Number(actual!.n)],[true,1])
},30000)


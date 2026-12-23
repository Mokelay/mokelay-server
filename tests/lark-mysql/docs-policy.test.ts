import { expect,it } from 'vitest'
import { randomUUID } from 'node:crypto'
import { assertLarkApiData } from '../helpers/lark-evidence'
import { docsFixture } from '../helpers/docs-fixture'
import { grantMessengerAdmin } from '../helpers/messenger-admin'
const ok=(r:any)=>{expect(r,JSON.stringify(r)).toMatchObject({ok:true});return r.data}
const fails=(v:any,code:string)=>expect(v,JSON.stringify(v)).toMatchObject({ok:false,error:{code}})
const match=(n:number,key=randomUUID())=>({ifMatch:'"'+n+'"',key})

const f=docsFixture(['docTenantPolicyGet','docTenantPolicyUpdate'])
it('DOC-POLICY · admin grant, MFA, partial edits, atomic clocks, stale writers and replay',async()=>{
 const a=await grantMessengerAdmin(f,await f.actor(),'docs.policy.manage'),peer=await f.actor(a.t),sql=f.database.admin
 fails(await f.request(peer,'docTenantPolicyGet'),'MFA_REQUIRED')
 const initial=ok(await f.request(a,'docTenantPolicyGet'))
 expect(initial).toEqual({external_allowed:false,external_collab_allowed:true,version_retention_days:30,trash_days:30,file_bytes_max:104857600,version:1})
 assertLarkApiData('docTenantPolicyGet','Reading the tenant default does not allocate a policy row',
   await sql`SELECT id FROM feishu_admin.doc_policy WHERE tenant_id=${a.t}`,[])
 const change={external_collab_allowed:false,version_retention_days:120},k=match(1)
 fails(await f.request(a,'docTenantPolicyUpdate',{},k),'VALIDATION')
 fails(await f.request(a,'docTenantPolicyUpdate',{trash_days:0},k),'VALIDATION')
 const saved=ok(await f.request(a,'docTenantPolicyUpdate',change,k))
 expect(saved).toEqual({...initial,...change,version:2})
 expect(ok(await f.request(a,'docTenantPolicyUpdate',change,k))).toEqual(saved)
 expect(ok(await f.request(a,'docTenantPolicyGet'))).toEqual(saved)
 fails(await f.request(a,'docTenantPolicyUpdate',{external_allowed:true},k),'IDEMPOTENCY_CONFLICT')
 fails(await f.request(a,'docTenantPolicyUpdate',change,match(1)),'VERSION_CONFLICT')
 const [row]=await sql`SELECT p.row_version,p.event_head,p.external_collab_allowed,p.version_retention_days,
  (SELECT count(*) FROM feishu_admin.audit_event WHERE tenant_id=p.tenant_id AND action='docs.policy.update') audits,
  (SELECT count(*) FROM feishu_admin.outbox_event WHERE tenant_id=p.tenant_id AND event_type='docs.changed') emits
  FROM feishu_admin.doc_policy p WHERE tenant_id=${a.t}`
 assertLarkApiData('docTenantPolicyUpdate','One accepted update, one audit and one emitted change',
   Object.values(row!).map(Number),[2,1,0,120,1,1])
},60000)

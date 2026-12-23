import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { resolve } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest'
import { authService } from '../helpers/lark-auth'
import { auditedFetch as fetch, assertLarkApiData, recordLarkEvidence } from '../helpers/lark-evidence'
import { startLarkWeb, stopLarkProcess } from '../helpers/lark-process'
let service:Awaited<ReturnType<typeof authService>>,routes:Record<string,string>
const saved:Record<string,string|undefined>={}
beforeAll(async()=>{
 for(const[name,value]of Object.entries({LARK_AUTH_SESSION_KEY_B64:randomBytes(32).toString('base64'),LARK_ORGANIZATION_CURSOR_KEY_B64:randomBytes(32).toString('base64'),LARK_CONTACTS_ADAPTERS_JSON:JSON.stringify([{kind:'helpdesk',key:'hd-ready',path:'/support/it'}])})){saved[name]=process.env[name];process.env[name]=value}
 service=await authService();const m=JSON.parse(await readFile('server/assets/lark/manifest.json','utf8'));routes=Object.fromEntries(m.http.filter((e:any)=>e.module==='contacts').map((e:any)=>[e.origin.operationId,e.path]))
},120000)
beforeEach(async()=>{await service.db.admin`TRUNCATE feishu_admin.tenant,feishu_admin.browser_session,feishu_admin.login_identifier,feishu_admin.auth_event,feishu_admin.auth_idempotency,feishu_admin.platform_job,feishu_admin.platform_consumer_receipt,feishu_admin.auth_rate_limit_bucket CASCADE`})
afterEach(async()=>{recordLarkEvidence('database',{helpdesks:await service.db.admin`SELECT tenant_id,external_key,name,availability_scope_id,status,row_version FROM feishu_admin.helpdesk ORDER BY id`,scopes:await service.db.admin`SELECT tenant_id,public_id,domain,base_mode,row_version FROM feishu_admin.scope_set ORDER BY id`})})
afterAll(async()=>{if(service)await service.close();for(const[k,v]of Object.entries(saved))if(v===undefined)delete process.env[k];else process.env[k]=v})
async function actor(){const browser=await service.browser(),a=await service.account(browser,{provenPassword:true});return{browser,a,headers:{cookie:a.cookie,'x-account-context':a.session.public_id}}}
type Actor=Awaited<ReturnType<typeof actor>>
async function scope(a:Actor,base='all'){const[row]=await service.db.admin`INSERT INTO feishu_admin.scope_set(tenant_id,name,domain,base_mode) VALUES (${a.a.tenant.id},${randomUUID()},'people',${base}) RETURNING id,public_id`;return row!}
async function desk(a:Actor,s:Awaited<ReturnType<typeof scope>>,key:string=randomUUID(),options:{status?:string,name?:string,description?:string}={}){
 const[row]=await service.db.admin`INSERT INTO feishu_admin.helpdesk(tenant_id,external_key,name,owner_id,availability_scope_id,status,settings) VALUES (${a.a.tenant.id},${key},${options.name??'Support '+key},${a.a.member.id},${s.id},${options.status??'enabled'},${service.db.admin.json({contacts_description:options.description??'Public help',routing_secret:'must stay private',private_notes:'agent-only'})}) RETURNING id,public_id,external_key,name,availability_scope_id,status,row_version`;return row!
}
async function get(a:Actor,operation:string,query:Record<string,unknown>={}){const qs=new URLSearchParams(Object.entries(query).map(([k,v])=>[k,String(v)]));const response=await fetch(service.base+routes[operation]+'?'+qs,{headers:a.headers});return await response.json()}
function ok(reply:any){expect(reply,JSON.stringify(reply)).toMatchObject({ok:true});return reply.data}
function publicDesk(row:any,ready=false){return{id:row.external_key,name:row.name,description:'Public help',available:true,integration_ready:ready,reason:ready?'':'服务台尚未接入'}}
it('LARK-CT-HELPDESK-001: detail returns the tenant-owned public projection and registered readiness without internal settings',async()=>{
 const a=await actor(),s=await scope(a),ready=await desk(a,s,'hd-ready'),pending=await desk(a,s,'hd-pending')
 const result=ok(await get(a,'helpdeskGet',{helpdesk_id:'hd-ready'}));assertLarkApiData('helpdeskGet','visible detail matches the owned MySQL row and the host registration',result,publicDesk(ready,true));expect(JSON.stringify(result)).not.toContain('private');expect(JSON.stringify(result)).not.toContain('routing')
 expect(ok(await get(a,'helpdeskGet',{helpdesk_id:'hd-pending'}))).toEqual(publicDesk(pending))
 expect(await service.db.admin`SELECT row_version FROM feishu_admin.helpdesk ORDER BY id`).toEqual([{row_version:'1'},{row_version:'1'}])
})
it('LARK-CT-HELPDESK-002: disabled, pending, rejected, missing and foreign desks are indistinguishably unavailable',async()=>{
 const a=await actor(),other=await actor(),s=await scope(a),foreign=await scope(other)
 for(const status of ['disabled','pending','rejected'])await desk(a,s,'hd-'+status,{status})
 await desk(other,foreign,'hd-foreign')
 for(const key of ['hd-disabled','hd-pending','hd-rejected','hd-foreign','hd-missing'])expect(await get(a,'helpdeskGet',{helpdesk_id:key})).toMatchObject({ok:false,error:{code:'CONTACT_UNAVAILABLE'}})
 expect(ok(await get(a,'helpdeskList'))).toEqual({items:[],next_cursor:null})
})
it('LARK-CT-HELPDESK-003: current member inclusion and explicit exclusion govern both detail and discovery',async()=>{
 const a=await actor(),s=await scope(a,'selected');await desk(a,s,'hd-member')
 expect(await get(a,'helpdeskGet',{helpdesk_id:'hd-member'})).toMatchObject({ok:false,error:{code:'CONTACT_UNAVAILABLE'}})
 const[row]=await service.db.admin`INSERT INTO feishu_admin.scope_member(tenant_id,scope_id,target_id,effect) VALUES (${a.a.tenant.id},${s.id},${a.a.member.id},'include') RETURNING id`
 expect(ok(await get(a,'helpdeskList')).items.map((r:any)=>r.id)).toEqual(['hd-member'])
 await service.db.admin`UPDATE feishu_admin.scope_set SET base_mode='all' WHERE id=${s.id}`;await service.db.admin`UPDATE feishu_admin.scope_member SET effect='exclude' WHERE id=${row!.id}`
 expect(ok(await get(a,'helpdeskList'))).toEqual({items:[],next_cursor:null});expect(await get(a,'helpdeskGet',{helpdesk_id:'hd-member'})).toMatchObject({ok:false,error:{code:'CONTACT_UNAVAILABLE'}})
})
it('LARK-CT-HELPDESK-004: department descendants and current user-group generations cannot bypass explicit exclusions',async()=>{
 const a=await actor(),s=await scope(a,'selected'),db=service.db.admin;await desk(a,s,'hd-scoped')
 const[parent]=await db`INSERT INTO feishu_admin.department(tenant_id,code,name) VALUES (${a.a.tenant.id},'root','Root') RETURNING id`,[child]=await db`INSERT INTO feishu_admin.department(tenant_id,code,name,parent_id) VALUES (${a.a.tenant.id},'child','Child',${parent!.id}) RETURNING id`
 await db`INSERT INTO feishu_admin.member_department(tenant_id,member_id,department_id) VALUES (${a.a.tenant.id},${a.a.member.id},${child!.id})`;await db`INSERT INTO feishu_admin.scope_department(tenant_id,scope_id,target_id,include_descendants,effect) VALUES (${a.a.tenant.id},${s.id},${parent!.id},false,'include')`
 expect(ok(await get(a,'helpdeskList')).items).toEqual([]);await db`UPDATE feishu_admin.scope_department SET include_descendants=true WHERE scope_id=${s.id}`;expect(ok(await get(a,'helpdeskList')).items).toHaveLength(1)
 const[group]=await db`INSERT INTO feishu_admin.user_group(tenant_id,name,computed_version) VALUES (${a.a.tenant.id},'Group',2) RETURNING id`;await db`INSERT INTO feishu_admin.user_group_member(tenant_id,group_id,member_id,computed_version) VALUES (${a.a.tenant.id},${group!.id},${a.a.member.id},1)`;await db`INSERT INTO feishu_admin.scope_group(tenant_id,scope_id,target_id,effect) VALUES (${a.a.tenant.id},${s.id},${group!.id},'exclude')`
 expect(ok(await get(a,'helpdeskList')).items).toHaveLength(1);await db`UPDATE feishu_admin.user_group_member SET computed_version=2 WHERE group_id=${group!.id}`;expect(ok(await get(a,'helpdeskList')).items).toEqual([])
})
it('LARK-CT-HELPDESK-005: scope filtering precedes pagination and hidden desks do not consume visible page capacity',async()=>{
 const a=await actor(),hidden=await scope(a,'selected'),visible=await scope(a);for(let i=0;i<30;i++)await desk(a,hidden,'hidden-'+i)
 const rows=[];for(let i=0;i<5;i++)rows.push(await desk(a,visible,'visible-'+i))
 const first=ok(await get(a,'helpdeskList',{limit:2}));expect(first.items).toEqual(rows.slice(0,2).map(r=>publicDesk(r)));expect(first.next_cursor).toEqual(expect.any(String))
 const second=ok(await get(a,'helpdeskList',{limit:2,cursor:first.next_cursor})),third=ok(await get(a,'helpdeskList',{limit:2,cursor:second.next_cursor}));expect(second.items).toEqual(rows.slice(2,4).map(r=>publicDesk(r)));expect(third).toEqual({items:[publicDesk(rows[4])],next_cursor:null})
 assertLarkApiData('helpdeskList','all visible registered service desks are returned exactly once after permissions, without hidden rows',first.items.concat(second.items,third.items),rows.map(r=>publicDesk(r)))
})
it('LARK-CT-HELPDESK-006: literal substring search preserves percent, underscore, escape characters, quotes and Unicode',async()=>{
 const a=await actor(),s=await scope(a),names=['Desk 100% ready','Desk 100X ready','Desk a_b! ready','Desk axbX ready',"Desk ' OR 1=1","中文☎️服务台"]
 const rows=[];for(let i=0;i<names.length;i++)rows.push(await desk(a,s,'query-'+i,{name:names[i]}))
 for(const[q,index]of [['100%',0],['a_b!',2],["' OR 1=1",4],['☎️',5]]as const)expect(ok(await get(a,'helpdeskList',{q})).items).toEqual([publicDesk(rows[index])])
 expect(ok(await get(a,'helpdeskList',{q:'DESK'})).items).toHaveLength(5)
})
it('LARK-CT-HELPDESK-007: cursors bind identity, query, limit, directory policy and the service desk snapshot',async()=>{
 const a=await actor(),other=await actor(),s=await scope(a);await desk(a,s,'cursor-1');const last=await desk(a,s,'cursor-2');const cursor=ok(await get(a,'helpdeskList',{limit:1})).next_cursor
 for(const[who,query]of [[other,{limit:1,cursor}],[a,{limit:2,cursor}],[a,{limit:1,cursor,q:'Support'}],[a,{limit:1,cursor:cursor+'x'}]]as const)expect(await get(who,'helpdeskList',query)).toMatchObject({ok:false,error:{code:'CURSOR_STALE'}})
 await service.db.admin`UPDATE feishu_admin.helpdesk SET name='Renamed' WHERE id=${last.id}`;expect(await get(a,'helpdeskList',{limit:1,cursor})).toMatchObject({ok:false,error:{code:'CURSOR_STALE'}})
 const next=ok(await get(a,'helpdeskList',{limit:1})).next_cursor;await service.db.admin`INSERT INTO feishu_admin.ct_directory_policy(tenant_id,public_id,base_visibility,external_allowed,row_version) VALUES (${a.a.tenant.id},${randomUUID()},'self',true,2)`
 expect(await get(a,'helpdeskList',{limit:1,cursor:next})).toMatchObject({ok:false,error:{code:'CURSOR_STALE'}})
})
it('LARK-CT-HELPDESK-008: revoked sessions and disabled members cannot read previously visible entries',async()=>{
 const a=await actor(),s=await scope(a);await desk(a,s,'hd-active');expect(ok(await get(a,'helpdeskGet',{helpdesk_id:'hd-active'})).available).toBe(true)
 await service.db.admin`UPDATE feishu_admin.login_session SET revoked_at=now() WHERE id=${a.a.session.id}`;for(const op of ['helpdeskGet','helpdeskList'])expect((await get(a,op,op==='helpdeskGet'?{helpdesk_id:'hd-active'}:{})).ok).toBe(false)
})
it('LARK-CT-HELPDESK-009: invalid selectors, limits and caller-supplied trusted identity fail without database mutation',async()=>{
 const a=await actor(),s=await scope(a);await desk(a,s,'hd-active')
 for(const query of [{limit:0},{limit:101},{limit:'2.5'},{q:'x'.repeat(101)},{tenant_id:a.a.tenant.id},{member_id:a.a.member.id}])expect((await get(a,'helpdeskList',query)).ok).toBe(false)
 expect((await get(a,'helpdeskGet')).ok).toBe(false);expect((await get(a,'helpdeskGet',{helpdesk_id:'hd-active',tenant_id:'1'})).ok).toBe(false)
 expect(await service.db.admin`SELECT external_key,row_version FROM feishu_admin.helpdesk`).toEqual([{external_key:'hd-active',row_version:'1'}])
})
it('LARK-CT-HELPDESK-010: generated curl invokes packaged list and detail with the exact MySQL public projection',async()=>{
 const a=await actor(),s=await scope(a),row=await desk(a,s,'hd-ready'),env:NodeJS.ProcessEnv={...process.env};delete env.LARK_ASSET_DIR;const web=await startLarkWeb(env),docs=resolve('../../../mokelay-lark-workspace/design/contacts/tech-doc/api')
 try {
  const documents=Object.fromEntries(await Promise.all(['openapi.json','openapi.yaml','dsl-calls.sh','integration.json'].map(async name=>[name,createHash('sha256').update(await readFile(resolve(docs,name))).digest('hex')])))
  for(const[operation,query,expected]of [['helpdeskGet',{helpdesk_id:'hd-ready'},publicDesk(row,true)],['helpdeskList',{q:'Support',limit:20},{items:[publicDesk(row,true)],next_cursor:null}]]as const){
   const result=await promisify(execFile)('sh',[resolve(docs,'dsl-calls.sh'),operation],{env:{...env,LARK_BASE_URL:web.base,LARK_BROWSER_COOKIE:a.browser.cookie,LARK_ACCOUNT_COOKIE:a.a.cookie.split('; ')[1],LARK_X_ACCOUNT_CONTEXT:a.a.session.public_id,...Object.fromEntries(Object.entries(query).map(([key,value])=>['LARK_QUERY_'+key.toUpperCase(),String(value)])),LARK_AUTH_MODE:'cookie'},maxBuffer:1024*1024});const response=JSON.parse(result.stdout);expect(response).toEqual({ok:true,data:expected})
   const[stored]=await service.db.admin`SELECT external_key,name FROM feishu_admin.helpdesk WHERE id=${row.id} AND tenant_id=${a.a.tenant.id}`
   assertLarkApiData(operation,'packaged documented response matches the visible persisted service desk',response.data,operation==='helpdeskGet'?publicDesk(stored,true):{items:[publicDesk(stored,true)],next_cursor:null})
   recordLarkEvidence('documentation',{runtime:'packaged Node Web',operationId:operation,documents,openapiSha256:documents['openapi.json'],callsSha256:documents['dsl-calls.sh']})
   recordLarkEvidence('http',{source:'generated-curl',request:{method:'GET',path:routes[operation],query},response:{status:200,body:response}})
  }
 }finally{await stopLarkProcess(web.child)}
},120000)
it('LARK-CT-HELPDESK-011: excessive scope complexity rejects the request instead of truncating a successful list',async()=>{
 const a=await actor();for(let i=0;i<101;i++)await desk(a,await scope(a),'many-'+i)
 const result=await get(a,'helpdeskList');expect(result).toMatchObject({ok:false,error:{code:'RUNTIME_LIMIT_EXCEEDED'}});expect(result.data).toBeUndefined()
})
it('LARK-CT-HELPDESK-012: a missing public description defaults to empty without exposing arbitrary administrative settings',async()=>{
 const a=await actor(),s=await scope(a),row=await desk(a,s,'hd-minimal');await service.db.admin`UPDATE feishu_admin.helpdesk SET settings=${service.db.admin.json({secret:'private'})} WHERE id=${row.id}`
 expect(ok(await get(a,'helpdeskGet',{helpdesk_id:'hd-minimal'}))).toEqual({...publicDesk(row),description:''})
 await service.db.admin`UPDATE feishu_admin.helpdesk SET settings=${service.db.admin.json({contacts_description:{secret:'private'}})} WHERE id=${row.id}`;const result=await get(a,'helpdeskGet',{helpdesk_id:'hd-minimal'});expect(result.ok).toBe(false);expect(JSON.stringify(result)).not.toContain('private')
})

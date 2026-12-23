import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { resolve } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest'
import type { SQL } from 'drizzle-orm'
import { MySqlDialect } from 'drizzle-orm/mysql-core'
import { executeDatasourceTransaction } from 'mokelay-server-core/utils/db'
import { authService } from '../helpers/lark-auth'
import { auditedFetch as fetch, assertLarkApiData, recordLarkEvidence } from '../helpers/lark-evidence'
import { mysqlRole } from '../helpers/lark-mysql-role'
import { startLarkWeb, stopLarkProcess } from '../helpers/lark-process'
let service:Awaited<ReturnType<typeof authService>>,route:string,afterCandidate:(()=>Promise<void>)|undefined
const saved:Record<string,string|undefined>={}
beforeAll(async()=>{
 for(const key of ['LARK_AUTH_SESSION_KEY_B64','LARK_ORGANIZATION_CURSOR_KEY_B64']){saved[key]=process.env[key];process.env[key]=randomBytes(32).toString('base64')}
 service=await authService({executeTransaction:async(ds,run,options)=>await executeDatasourceTransaction(ds,execute=>run(async <T extends Record<string,unknown>>(query:SQL)=>{const result=await execute<T>(query),sql=new MySqlDialect().sqlToQuery(query).sql;if(afterCandidate&&sql.startsWith('SELECT')&&sql.includes('AS `conversation_public_id`')){const hook=afterCandidate;afterCandidate=undefined;await hook()}return result}),options)})
 const m=JSON.parse(await readFile('server/assets/lark/manifest.json','utf8'));route=m.http.find((e:any)=>e.module==='contacts'&&e.origin.operationId==='myGroupList').path
},120000)
beforeEach(async()=>{afterCandidate=undefined;await service.db.admin`TRUNCATE feishu_admin.tenant,feishu_admin.browser_session,feishu_admin.login_identifier,feishu_admin.auth_event,feishu_admin.auth_idempotency,feishu_admin.platform_job,feishu_admin.platform_consumer_receipt,feishu_admin.auth_rate_limit_bucket CASCADE`})
afterEach(async()=>{afterCandidate=undefined;recordLarkEvidence('database',{groups:await service.db.admin`SELECT id,public_id,owner_tenant_id,owner_member_id,name,status,row_version FROM feishu_admin.msg_conversation ORDER BY id`,origins:await service.db.admin`SELECT conversation_id,creator_tenant_id,creator_member_id FROM feishu_admin.msg_group_origin ORDER BY id`,participants:await service.db.admin`SELECT conversation_id,identity_tenant_id,member_id,role,state,membership_version FROM feishu_admin.msg_participant ORDER BY id`})})
afterAll(async()=>{if(service)await service.close();for(const[k,v]of Object.entries(saved))if(v===undefined)delete process.env[k];else process.env[k]=v})
async function actor(){const browser=await service.browser(),a=await service.account(browser,{provenPassword:true});return{browser,a,headers:{cookie:a.cookie,'x-account-context':a.session.public_id}}}
type Actor=Awaited<ReturnType<typeof actor>>
async function participate(row:any,a:Actor,state='joined',role='member'){const db=service.db.admin,[p]=await db`INSERT INTO feishu_admin.msg_participant(public_id,conversation_id,identity_tenant_id,member_id,role,state,history_from_seq,joined_at,left_at,membership_version) VALUES (${randomUUID()},${row.id},${a.a.tenant.id},${a.a.member.id},${role},${state},1,now(),${state==='joined'?null:new Date().toISOString().slice(0,23).replace('T',' ')},1) RETURNING id,public_id`;return p!}
async function group(owner:Actor,name:string,creator:Actor|null=owner,kind='group',external=false){const db=service.db.admin,[r]=await db`INSERT INTO feishu_admin.msg_conversation(public_id,owner_tenant_id,owner_member_id,kind,governance_kind,name,next_seq,member_limit,settings) VALUES (${randomUUID()},${owner.a.tenant.id},${owner.a.member.id},${kind},${external?'external':'normal'},${name},1,5000,'{}') RETURNING id,public_id,name`;await participate(r,owner,'joined','owner');if(creator)await db`INSERT INTO feishu_admin.msg_group_origin(public_id,conversation_id,creator_tenant_id,creator_member_id) VALUES (${randomUUID()},${r!.id},${creator.a.tenant.id},${creator.a.member.id})`;return r!}
async function get(a:Actor,query:Record<string,unknown>={}){const response=await fetch(service.base+route+'?'+new URLSearchParams(Object.entries(query).map(([k,v])=>[k,String(v)])),{headers:a.headers});return await response.json()}
function ok(reply:any){expect(reply,JSON.stringify(reply)).toMatchObject({ok:true});return reply.data}
function item(row:any,category='created',member_count=1,external=false,creator_known=true){return{id:row.public_id,name:row.name,category,member_count,external,creator_known}}
it('LARK-CT-GROUPS-001: group classification uses immutable creator records even after the owner changes',async()=>{
 const a=await actor(),db=service.db.admin,g=await group(a,'Created by me'),[successor]=await db`INSERT INTO feishu_admin.member(tenant_id,public_id,display_name,account_status) VALUES (${a.a.tenant.id},${randomUUID()},'Successor','active') RETURNING id,public_id`
 await db`UPDATE feishu_admin.msg_participant SET role='member' WHERE conversation_id=${g.id}`;await db`UPDATE feishu_admin.msg_conversation SET owner_member_id=${successor!.id} WHERE id=${g.id}`;await participate(g,{...a,a:{...a.a,member:successor!}},'joined','owner')
 const result=ok(await get(a,{category:'created'}));assertLarkApiData('myGroupList','current group owner does not rewrite the persisted immutable creator',result,{items:[item(g,'created',2)],next_cursor:null});expect(ok(await get(a,{category:'joined'}))).toEqual({items:[],next_cursor:null})
 expect(await db`SELECT creator_member_id FROM feishu_admin.msg_group_origin WHERE conversation_id=${g.id}`).toEqual([{creator_member_id:a.a.member.id}])
})
it('LARK-CT-GROUPS-002: unknown historical origins remain joined and never infer the creator from ownership',async()=>{
 const a=await actor(),g=await group(a,'Unknown legacy creator',null);expect(ok(await get(a,{category:'created'})).items).toEqual([]);expect(ok(await get(a,{category:'joined'})).items).toEqual([item(g,'joined',1,false,false)])
})
it('LARK-CT-GROUPS-003: only current joined active groups are listed and counting excludes left or removed members',async()=>{
 const a=await actor(),b=await actor(),g=await group(a,'Visible'),direct=await group(a,'Direct',null,'direct'),self=await group(a,'Self',null,'self'),dissolved=await group(a,'Dissolved'),left=await group(a,'Left'),removed=await group(a,'Removed')
 await participate(g,b,'left');await service.db.admin`UPDATE feishu_admin.msg_conversation SET status='dissolved',dissolved_at=now() WHERE id=${dissolved.id}`
 for(const[row,state]of[[left,'left'],[removed,'removed']]as const)await service.db.admin`UPDATE feishu_admin.msg_participant SET state=${state},left_at=now() WHERE conversation_id=${row.id}`
 expect(ok(await get(a))).toEqual({items:[item(g)],next_cursor:null});expect(direct.public_id).not.toBe(self.public_id)
})
it('LARK-CT-GROUPS-004: cross-tenant groups require their own joined membership without requiring a personal Contacts pair',async()=>{
 const viewer=await actor(),owner=await actor(),other=await actor(),g=await group(owner,'External group',owner,'group',true);await participate(g,viewer)
 const result=ok(await get(viewer));assertLarkApiData('myGroupList','current cross-tenant membership authorizes only its group and joined count',result,{items:[item(g,'joined',2,true)],next_cursor:null});expect(ok(await get(other))).toEqual({items:[],next_cursor:null});expect(await service.db.admin`SELECT id FROM feishu_admin.ct_pair`).toHaveLength(0)
 await service.db.admin`UPDATE feishu_admin.msg_participant SET state='removed',left_at=now() WHERE member_id=${viewer.a.member.id}`;expect(ok(await get(viewer))).toEqual({items:[],next_cursor:null})
})
it('LARK-CT-GROUPS-005: authorization and category filtering happen before pagination with no duplicate or hidden rows',async()=>{
 const a=await actor(),other=await actor(),rows=[];for(let i=0;i<5;i++)rows.push(await group(a,'Visible '+i));for(let i=0;i<12;i++){const g=await group(a,'Hidden '+i);await service.db.admin`UPDATE feishu_admin.msg_participant SET state='left',left_at=now() WHERE conversation_id=${g.id}`};await group(other,'Other account')
 const all=[];let cursor:string|null=null;do{const result=ok(await get(a,{limit:2,category:'created',...(cursor?{cursor}:{})}));all.push(...result.items);cursor=result.next_cursor}while(cursor)
 assertLarkApiData('myGroupList','every visible persisted group appears exactly once over three pages',all,rows.reverse().map(r=>item(r)))
})
it('LARK-CT-GROUPS-006: name search is a literal Unicode substring rather than an SQL wildcard expression',async()=>{
 const a=await actor(),percent=await group(a,'Group 100%'),underscore=await group(a,'中文_a!'),quote=await group(a,"' OR 1=1");await group(a,'Group 100X');await group(a,'中文XaX')
 for(const[q,row]of[['100%',percent],['_a!',underscore],["' OR 1=1",quote]]as const)expect(ok(await get(a,{q})).items).toEqual([item(row)])
})
it('LARK-CT-GROUPS-007: cursors bind member, filter, category, limit, membership generation and directory version',async()=>{
 const a=await actor(),b=await actor();await group(a,'One');await group(a,'Two');let cursor=ok(await get(a,{limit:1})).next_cursor
 for(const[who,query]of[[b,{cursor,limit:1}],[a,{cursor,limit:2}],[a,{cursor,limit:1,q:'One'}],[a,{cursor,limit:1,category:'joined'}],[a,{cursor:cursor+'x',limit:1}]]as const)expect(await get(who,query)).toMatchObject({ok:false,error:{code:'CURSOR_STALE'}})
 await service.db.admin`UPDATE feishu_admin.msg_participant SET membership_version=membership_version+1,row_version=row_version+1 WHERE member_id=${a.a.member.id}`;expect(await get(a,{cursor,limit:1})).toMatchObject({ok:false,error:{code:'CURSOR_STALE'}})
 cursor=ok(await get(a,{limit:1})).next_cursor;await service.db.admin`INSERT INTO feishu_admin.ct_directory_policy(tenant_id,public_id,base_visibility,external_allowed,row_version) VALUES (${a.a.tenant.id},${randomUUID()},'self',true,2)`;expect(await get(a,{cursor,limit:1})).toMatchObject({ok:false,error:{code:'CURSOR_STALE'}})
})
it('LARK-CT-GROUPS-008: invalid query or spoofed identity is rejected and revoked sessions cannot read groups',async()=>{
 const a=await actor();await group(a,'Visible');for(const q of [{category:'owner'},{q:'x'.repeat(101)},{limit:0},{limit:101},{limit:'2.5'},{tenant_id:a.a.tenant.id},{member_id:a.a.member.id}])expect((await get(a,q)).ok).toBe(false)
 await service.db.admin`UPDATE feishu_admin.login_session SET revoked_at=now() WHERE id=${a.a.session.id}`;expect(await get(a)).toMatchObject({ok:false,error:{code:'SESSION_REVOKED'}});expect(await service.db.admin`SELECT name,row_version FROM feishu_admin.msg_conversation`).toEqual([{name:'Visible',row_version:'1'}])
})
it('LARK-CT-GROUPS-009: membership revoked between candidate read and ordered locks cannot leak the candidate page',async()=>{
 const a=await actor(),owner=await actor(),g=await group(owner,'Private group',owner,'group',true);await participate(g,a)
 afterCandidate=async()=>{await service.db.admin`UPDATE feishu_admin.msg_participant SET state='removed',left_at=now() WHERE conversation_id=${g.id} AND member_id=${a.a.member.id}`}
 const result=await get(a);expect(afterCandidate).toBeUndefined();expect(result).toMatchObject({ok:false,error:{code:'CONTACT_UNAVAILABLE'}});expect(result.data).toBeUndefined();expect(JSON.stringify(result)).not.toContain('Private group')
})
it('LARK-CT-GROUPS-010: changed local candidate metadata fails revalidation rather than returning a mixed snapshot',async()=>{
 const a=await actor(),g=await group(a,'Original');afterCandidate=async()=>{await service.db.admin`UPDATE feishu_admin.msg_conversation SET name='Updated' WHERE id=${g.id}`};expect(await get(a)).toMatchObject({ok:false,error:{code:'CURSOR_STALE'}});expect(afterCandidate).toBeUndefined();expect(ok(await get(a)).items[0].name).toBe('Updated')
})
it('LARK-CT-GROUPS-011: lock proof exposes only the authorized tenant key and Worker cannot invoke the Web routine',async()=>{
 const a=await actor(),owner=await actor(),other=await actor(),g=await group(owner,'External',owner,'group',true);await participate(g,a);const web=await mysqlRole(),worker=await mysqlRole(service.db.workerUrl)
 try{await web.assertRestricted('web');await web.query('SET @mokelay_app_tenant_id=?,@mokelay_app_member_id=?',[a.a.tenant.id,a.a.member.id]);await web.query('BEGIN');expect(await web.call('lock_messenger_directory_tenant',[owner.a.tenant.id])).toEqual([{tenant_id:owner.a.tenant.id}]);await web.query('ROLLBACK');expect(await web.call('lock_messenger_directory_tenant',[other.a.tenant.id])).toEqual([]);expect(await web.query('SELECT id FROM tenant WHERE id=?',[owner.a.tenant.id])).toEqual([]);await expect(worker.call('lock_messenger_directory_tenant',[a.a.tenant.id])).rejects.toMatchObject({code:'ER_PROCACCESS_DENIED_ERROR'});await web.query('SET @mokelay_app_member_id=NULL');expect(await web.call('lock_messenger_directory_tenant',[a.a.tenant.id])).toEqual([])}finally{await web.close();await worker.close()}
})
it('LARK-CT-GROUPS-012: generated curl reads packaged group discovery and matches persisted creation and membership facts',async()=>{
 const a=await actor(),g=await group(a,'Documented group'),env={...process.env};delete env.LARK_ASSET_DIR;const web=await startLarkWeb(env),docs=resolve('../../../mokelay-lark-workspace/design/contacts/tech-doc/api')
 try{const{stdout}=await promisify(execFile)('sh',[resolve(docs,'dsl-calls.sh'),'myGroupList'],{env:{...env,LARK_BASE_URL:web.base,LARK_AUTH_MODE:'cookie',LARK_BROWSER_COOKIE:a.browser.cookie,LARK_ACCOUNT_COOKIE:a.a.cookie.split('; ').slice(1).join('; '),LARK_X_ACCOUNT_CONTEXT:a.a.session.public_id,LARK_QUERY_CATEGORY:'created',LARK_QUERY_LIMIT:'20'},timeout:20000});const result=JSON.parse(stdout);expect(result.ok).toBe(true)
 const[row]=await service.db.admin`SELECT public_id,name FROM feishu_admin.msg_conversation WHERE id=${g.id}`;assertLarkApiData('myGroupList','documented packaged response equals the actual visible group row',result.data,{items:[item(row)],next_cursor:null});const sha=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');recordLarkEvidence('documentation',{runtime:'packaged Node Web',operationId:'myGroupList',openapiSha256:sha(await readFile(resolve(docs,'openapi.json'))),callsSha256:sha(await readFile(resolve(docs,'dsl-calls.sh')))});recordLarkEvidence('http',{source:'generated-curl',request:{method:'GET',path:route,query:{category:'created',limit:'20'}},response:{status:200,body:result}})
 }finally{await stopLarkProcess(web.child)}
},60000)

import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { createApp, eventHandler, toNodeListener, setResponseStatus } from 'h3'
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest'
import { createExecutionContext } from 'mokelay-server-core/utils/execution-context'
import { MySqlDialect } from 'drizzle-orm/mysql-core'
import { executeDatasourceTransaction } from 'mokelay-server-core/utils/db'
import { executeFragmentCommand } from 'mokelay-server-core/utils/orchestration'
import { executeApiJson } from 'mokelay-server-core/utils/orchestration'
import { createLarkMysqlTestDatabase } from '../helpers/lark-mysql'
import { recordLarkEvidence } from '../helpers/lark-evidence'
import { candidateCapabilities, loadApiJson, limits } from '../helpers/files-docs-authorization'
let db:Awaited<ReturnType<typeof createLarkMysqlTestDatabase>>,server:Server,url:string
const actors=new Map<string,Person>(),overrides=new Map<string,any>()
const wrapper={schemaVersion:2,module:'docs',uuid:'docs__files_http_test',method:'GET',request:{header:[],query:['target_id'],body:[]},blocks:[{uuid:'starter',nextBlock:'cookie'},{uuid:'cookie',functionName:'executeFragment',inputs:{fragmentUuid:'docs__files_link_credential',params:{}},outputs:['result'],nextBlock:'command'},{uuid:'command',functionName:'executeFragment',inputs:{fragmentUuid:'docs__files_upload_authorize',params:{target_id:{template:'{{query.target_id}}'},purpose:'docs',link_session_hash:{template:'{{blocks.cookie.outputs.result.hash}}'}}},outputs:['result'],nextBlock:null}],response:{template:'{{blocks.command.outputs.result}}'}}
beforeAll(async()=>{db=await createLarkMysqlTestDatabase();const app=createApp();app.use(eventHandler(async event=>{event.context.params={apiJsonUuid:wrapper.uuid};const actor=actors.get(String(event.node.req.headers['x-test-actor']))!;try{return await executeApiJson(event,wrapper,{context:actor.context,resolveCapabilities:candidateCapabilities,loadApiJson,limits,...overrides.get(actor.session)})}catch(e:any){setResponseStatus(event,e.statusCode??500);return {ok:false,error:{code:e.data?.code,message:e.message,details:e.data,stack:e.stack}}}}));server=createServer(toNodeListener(app));await new Promise<void>(done=>server.listen(0,'127.0.0.1',done));url='http://127.0.0.1:'+((server.address() as any).port)},120000)
afterAll(async()=>{if(server)await new Promise<void>(done=>server.close(()=>done()));await db?.close()})
async function snapshot(){return {resources:await db.admin`SELECT id,tenant_id,owner_member_id,parent_id,state,break_inheritance,row_version FROM feishu_admin.doc_resource ORDER BY id`,acls:await db.admin`SELECT id,resource_id,principal_kind,principal_tenant_id,principal_public_id,role,expires_at,row_version FROM feishu_admin.doc_acl ORDER BY id`,spaces:await db.admin`SELECT id,owner_member_id,state,tree_version,row_version FROM feishu_admin.doc_space ORDER BY id`,links:await db.admin`SELECT id,resource_id,scope,role,revoked_at,row_version FROM feishu_admin.doc_share_link ORDER BY id`,linkSessions:await db.admin`SELECT id,link_id,member_id,expires_at,row_version FROM feishu_admin.doc_link_session ORDER BY id`,uploads:await db.admin`SELECT id FROM feishu_admin.file_upload ORDER BY id`,objects:await db.admin`SELECT id FROM feishu_admin.stored_object ORDER BY id`}}
afterEach(async()=>recordLarkEvidence('database',{scope:'Docs Files target authorization, real HTTP adapter + restricted MySQL; not public Files API acceptance',...await snapshot()}))
async function person(tenant?: string){
 if(!tenant){const[t]=await db.admin`INSERT INTO feishu_admin.tenant(code,name) VALUES(${randomUUID()},'Messenger upload candidate') RETURNING id`;tenant=t!.id as string}
 const[m]=await db.admin`INSERT INTO feishu_admin.member(tenant_id,public_id,display_name,account_status) VALUES(${tenant},${randomUUID()},'Synthetic member','active') RETURNING id,public_id`
 const[a]=await db.admin`INSERT INTO feishu_admin.tenant_account(tenant_id,member_id,status) VALUES(${tenant},${m!.id},'active') RETURNING id,public_id`
 await db.admin`INSERT INTO feishu_admin.tenant_account_credential(tenant_id,tenant_account_id,kind,credential_key,status,verifier,enabled_at) VALUES(${tenant},${a!.id},'password',${randomUUID()},'enabled','synthetic-proven-password',now())`
 const[b]=await db.admin`INSERT INTO feishu_admin.browser_session(binding_hash,display_name,expires_at) VALUES(${randomBytes(32).toString('hex')},'Synthetic browser',now()+interval '1 hour') RETURNING id,public_id`
 const[s]=await db.admin`INSERT INTO feishu_admin.login_session(tenant_id,member_id,tenant_account_id,browser_session_id,token_hash,auth_method,expires_at,token_family_id,auth_version,auth_level,auth_time,absolute_expires_at,idle_expires_at) VALUES(${tenant},${m!.id},${a!.id},${b!.id},${randomBytes(32).toString('hex')},'password',now()+interval '1 hour',${randomUUID()},1,'single',now(),now()+interval '1 day',now()+interval '1 hour') RETURNING id,public_id`
 const context=createExecutionContext({entrypoint:'http',principal:{tenantId:tenant,memberId:m!.id as string,memberPublicId:m!.public_id as string,accountId:a!.id as string,sessionId:s!.id as string,authVersion:'1',sessionGeneration:'1',authLevel:'single'},browser:{id:b!.id as string,publicId:b!.public_id as string}})
 return {tenant,member:m!.id as string,publicId:m!.public_id as string,account:a!.id as string,session:s!.id as string,context}
}
type Person=Awaited<ReturnType<typeof person>>

async function target(owner:Person,options:{spaceId?:string,parent?:string,kind?:string}={}){
 await db.admin`INSERT INTO feishu_admin.doc_policy(tenant_id) VALUES(${owner.tenant}) ON CONFLICT(tenant_id) DO NOTHING`
 let spaceId=options.spaceId
 if(!spaceId){const[s]=await db.admin`INSERT INTO feishu_admin.doc_space(tenant_id,kind,name,owner_member_id) VALUES(${owner.tenant},'shared','Docs test',${owner.member}) RETURNING id`;spaceId=String(s!.id)}
 const publicId=randomUUID(),[m]=await db.admin`INSERT INTO feishu_admin.managed_resource(tenant_id,kind,external_key,title,owner_member_id) VALUES(${owner.tenant},'doc',${'docs:'+publicId},'Docs synthetic',${owner.member}) RETURNING id`
 const[r]=await db.admin`INSERT INTO feishu_admin.doc_resource(public_id,tenant_id,managed_resource_id,space_id,parent_id,kind,title,owner_member_id) VALUES(${publicId},${owner.tenant},${m!.id},${spaceId},${options.parent??null},${options.kind??'document'},'Docs synthetic',${owner.member}) RETURNING id`
 return {id:String(r!.id),publicId,spaceId,managedId:String(m!.id),owner}
}
type Target=Awaited<ReturnType<typeof target>>
async function run(actor:Person,t:Target,cookie?:string,extra:any={}){actors.set(actor.session,actor);overrides.set(actor.session,extra);const response=await fetch(url+'?target_id='+t.publicId,{headers:{'x-test-actor':actor.session,...(cookie?{cookie}:{})}});const body:any=await response.json();recordLarkEvidence('http',{scope:'Internal Docs resolver test adapter',method:'GET',status:response.status,response:body});return {status:response.status,...body}}
async function allowed(actor:Person,t:Target,cookie?:string){const before=await snapshot(),result=await run(actor,t,cookie);expect(result,JSON.stringify(result)).toMatchObject({status:200,ok:true,data:{ownerTenantId:t.owner.tenant,ownerMemberId:t.owner.member,resourceId:t.id,managedResourceId:t.managedId,spaceId:t.spaceId,fileBytesMax:'104857600'}});expect(await snapshot()).toEqual(before);return result.data}
async function denied(actor:Person,t:Target,code='FILE_UNAVAILABLE',cookie?:string){const before=await snapshot(),result=await run(actor,t,cookie);expect(result,JSON.stringify(result)).toMatchObject({ok:false,error:{code}});expect(await snapshot()).toEqual(before)}
async function acl(t:Target,actor:Person,role='editor',kind='member',publicId=actor.publicId,principalTenant=actor.tenant){const[a]=await db.admin`INSERT INTO feishu_admin.doc_acl(tenant_id,resource_id,principal_kind,principal_tenant_id,principal_public_id,role) VALUES(${t.owner.tenant},${t.id},${kind},${principalTenant},${publicId},${role}) RETURNING id`;return String(a!.id)}
it('DOCS-FILES-001: real current Auth session, authoritative owner and exact unchanged data; no ACL means no edit',async()=>{const owner=await person(),outsider=await person(owner.tenant),t=await target(owner);expect((await allowed(owner,t)).rank).toBe(4);await denied(outsider,t);await db.admin`UPDATE feishu_admin.login_session SET revoked_at=now(),revoked_reason='test' WHERE id=${owner.session}`;await denied(owner,t,'UNAUTHENTICATED')})
it('DOCS-FILES-002: same-tenant direct editor works; viewer/expired/revoked source never grants editing',async()=>{const owner=await person(),editor=await person(owner.tenant),t=await target(owner),a=await acl(t,editor,'viewer');await denied(editor,t);await db.admin`UPDATE feishu_admin.doc_acl SET role='editor',row_version=2 WHERE id=${a}`;const r=await allowed(editor,t);expect(r.aclFacts).toEqual([{rank:2,aclId:a,aclVersion:'2',principalFacts:null}]);await db.admin`UPDATE feishu_admin.doc_acl SET expires_at=now()-interval '1 second' WHERE id=${a}`;await denied(editor,t)})
it('DOCS-FILES-003: nearest break stops parent/space grants; all ancestors active even for target owner',async()=>{const owner=await person(),editor=await person(owner.tenant),parent=await target(owner,{kind:'folder'}),t=await target(owner,{spaceId:parent.spaceId,parent:parent.id});await acl(parent,editor);expect((await allowed(editor,t)).ancestors.length).toBe(2);await db.admin`UPDATE feishu_admin.doc_resource SET break_inheritance=true WHERE id=${t.id}`;await denied(editor,t);await acl(t,editor);await allowed(editor,t);await db.admin`UPDATE feishu_admin.doc_resource SET state='purging' WHERE id=${parent.id}`;await denied(editor,t);await denied(owner,t)})
it('DOCS-FILES-004: inherited space editor and tenant ACL work; space manager and tenant visibility cannot bypass a break',async()=>{
 const owner=await person(),editor=await person(owner.tenant),t=await target(owner)
 const[s]=await db.admin`INSERT INTO feishu_admin.doc_space_member(tenant_id,space_id,member_tenant_id,member_id,role) VALUES(${owner.tenant},${t.spaceId},${editor.tenant},${editor.member},'manager') RETURNING id`
 expect((await allowed(editor,t)).rank).toBe(3)
 await db.admin`UPDATE feishu_admin.doc_resource SET break_inheritance=true WHERE id=${t.id}`;await denied(editor,t)
 const[tenant]=await db.admin`SELECT public_id FROM feishu_admin.tenant WHERE id=${owner.tenant}`;await acl(t,editor,'editor','tenant',String(tenant!.public_id),owner.tenant);expect((await allowed(editor,t)).rank).toBe(2)
 await db.admin`DELETE FROM feishu_admin.doc_acl WHERE resource_id=${t.id}`;await db.admin`DELETE FROM feishu_admin.doc_space_member WHERE id=${s!.id}`;await db.admin`UPDATE feishu_admin.doc_space SET visibility='tenant' WHERE id=${t.spaceId}`;await db.admin`UPDATE feishu_admin.doc_resource SET break_inheritance=false WHERE id=${t.id}`;await denied(editor,t)
})
it('DOCS-FILES-005: inherited department and current user-group membership contribute only their exact current source',async()=>{
 const owner=await person(),editor=await person(owner.tenant),t=await target(owner)
 const[parent]=await db.admin`INSERT INTO feishu_admin.department(tenant_id,code,name) VALUES(${owner.tenant},${randomUUID()},'Parent') RETURNING id,public_id`
 const[child]=await db.admin`INSERT INTO feishu_admin.department(tenant_id,parent_id,code,name) VALUES(${owner.tenant},${parent!.id},${randomUUID()},'Child') RETURNING id`
 await db.admin`INSERT INTO feishu_admin.member_department(tenant_id,member_id,department_id,is_primary) VALUES(${owner.tenant},${editor.member},${child!.id},true)`;await acl(t,editor,'editor','department',String(parent!.public_id));await allowed(editor,t)
 await db.admin`DELETE FROM feishu_admin.member_department WHERE member_id=${editor.member}`;await denied(editor,t)
 const[group]=await db.admin`INSERT INTO feishu_admin.user_group(tenant_id,name) VALUES(${owner.tenant},'Current group') RETURNING id,public_id`
 await db.admin`INSERT INTO feishu_admin.user_group_member(tenant_id,group_id,member_id) VALUES(${owner.tenant},${group!.id},${editor.member})`;await acl(t,editor,'editor','user_group',String(group!.public_id));await allowed(editor,t)
 await db.admin`UPDATE feishu_admin.user_group SET computed_version=1 WHERE id=${group!.id}`;await denied(editor,t)
 await db.admin`UPDATE feishu_admin.user_group_member SET computed_version=1 WHERE group_id=${group!.id}`;await allowed(editor,t)
 await db.admin`UPDATE feishu_admin.user_group SET status='disabled' WHERE id=${group!.id}`;await denied(editor,t)
})
async function link(t:Target,actor:Person,role='editor',scope='tenant'){
 const[tenant]=await db.admin`SELECT public_id FROM feishu_admin.tenant WHERE id=${t.owner.tenant}`,raw=String(tenant!.public_id)+'.'+randomBytes(32).toString('base64url')
 const[l]=await db.admin`INSERT INTO feishu_admin.doc_share_link(tenant_id,resource_id,token_hash,scope,role,expires_at,creator_member_id) VALUES(${t.owner.tenant},${t.id},${randomBytes(32).toString('hex')},${scope},${role},now()+interval '1 day',${t.owner.member}) RETURNING id`
 const[s]=await db.admin`INSERT INTO feishu_admin.doc_link_session(tenant_id,link_id,session_hash,member_id,expires_at) VALUES(${t.owner.tenant},${l!.id},${createHash('sha256').update(raw).digest('hex')},${scope==='tenant'?actor.member:null},now()+interval '4 minutes') RETURNING id`
 return {id:String(l!.id),session:String(s!.id),cookie:'__Host-doc_link='+raw}
}
it('DOCS-FILES-006: tenant editor link session is exact resource/member and revocable; anonymous/viewer/duplicate cookies do not grant upload',async()=>{
 const owner=await person(),editor=await person(owner.tenant),other=await person(owner.tenant),t=await target(owner),another=await target(owner),l=await link(t,editor)
 const r=await allowed(editor,t,l.cookie);expect(r.linkFacts).toEqual({rank:2,sessionId:l.session,sessionVersion:'1',linkId:l.id,linkVersion:'1'})
 await denied(other,t,'FILE_UNAVAILABLE',l.cookie);await denied(editor,another,'FILE_UNAVAILABLE',l.cookie);await denied(editor,t,'FILE_UNAVAILABLE',l.cookie+'; '+l.cookie)
 await db.admin`UPDATE feishu_admin.doc_share_link SET revoked_at=now(),row_version=2 WHERE id=${l.id}`;await denied(editor,t,'FILE_UNAVAILABLE',l.cookie)
 const viewer=await link(t,editor,'viewer'),anon=await link(t,editor,'viewer','anonymous');await denied(editor,t,'FILE_UNAVAILABLE',viewer.cookie);await denied(editor,t,'FILE_UNAVAILABLE',anon.cookie)
 await acl(t,editor);await allowed(editor,t,'__Host-doc_link=invalid')
})
const groupSettings={edit_info:'all',invite:'all',speak:'owner',mention_all:'all',urgent:'all',pin:'all',announcement:'all',join_approval:false,history_visible:true,searchable:false,mode:'dialogue',version:1}
async function group(owner:Person,actor:Person){const[c]=await db.admin`INSERT INTO feishu_admin.msg_conversation(public_id,owner_tenant_id,owner_member_id,kind,name,next_seq,member_limit,settings,active_member_count) VALUES(${randomUUID()},${owner.tenant},${owner.member},'group','Docs shared group',1,5000,${JSON.stringify(groupSettings)},2) RETURNING id,public_id`;const ids=[];for(const p of [owner,actor]){const[r]=await db.admin`INSERT INTO feishu_admin.msg_participant(public_id,conversation_id,identity_tenant_id,member_id,role,history_from_seq,joined_at,membership_version) VALUES(${randomUUID()},${c!.id},${p.tenant},${p.member},${p===owner?'owner':'member'},1,now(),1) RETURNING id`;ids.push(r!.id)}return {id:String(c!.id),publicId:String(c!.public_id),actor:String(ids[1])}}
it('DOCS-FILES-007: third-party group owner freeze/left membership removes only group source, without requiring speak permission',async()=>{
 const go=await person(),owner=await person(),editor=await person(owner.tenant),t=await target(owner),g=await group(go,editor);await acl(t,editor,'editor','chat_group',g.publicId,go.tenant)
 const r=await allowed(editor,t);expect(r.aclFacts[0].principalFacts).toMatchObject({allowed:true,owner_tenant_id:go.tenant,conversation_id:g.id,participant_id:g.actor})
 await db.admin`UPDATE feishu_admin.tenant SET status='suspended' WHERE id=${go.tenant}`;await denied(editor,t);const direct=await acl(t,editor);await allowed(editor,t)
 await db.admin`DELETE FROM feishu_admin.doc_acl WHERE id=${direct}`;await db.admin`UPDATE feishu_admin.tenant SET status='active' WHERE id=${go.tenant}`;await allowed(editor,t)
 await db.admin`UPDATE feishu_admin.msg_participant SET state='left',left_at=now(),membership_version=2 WHERE id=${g.actor}`;await denied(editor,t)
})
it('DOCS-FILES-008: authenticated external group uses collaboration policy, not anonymous-link flags; direct foreign member stays unavailable pending pair contract',async()=>{
 const owner=await person(),actor=await person(),t=await target(owner),g=await group(owner,actor);await acl(t,actor,'editor','chat_group',g.publicId,owner.tenant)
 expect((await allowed(actor,t)).ownerMemberId).toBe(owner.member)
 expect(await db.admin`SELECT external_allowed,external_collab_allowed FROM feishu_admin.doc_policy WHERE tenant_id=${owner.tenant}`).toEqual([{external_allowed:false,external_collab_allowed:true}])
 await db.admin`UPDATE feishu_admin.doc_policy SET external_collab_allowed=false WHERE tenant_id=${owner.tenant}`;await denied(actor,t,'EXTERNAL_DISABLED');await db.admin`UPDATE feishu_admin.doc_policy SET external_collab_allowed=true WHERE tenant_id=${owner.tenant}`
 await db.admin`DELETE FROM feishu_admin.doc_acl WHERE resource_id=${t.id}`;await acl(t,actor);await denied(actor,t)
 // Subject scope restoration must leave the original tenant RLS in force.
 const uuid='organization__docs_scope_probe',api={schemaVersion:2,module:'organization',uuid,fragment:true,params:[],transaction:{datasource:'Lark'},blocks:[{uuid:'starter',nextBlock:'members'},{uuid:'members',functionName:'list',inputs:{datasource:'Lark',table:'feishu_admin.member',fields:['tenant_id','id'],conditions:[],limit:100},outputs:['datas'],nextBlock:null}],response:{rows:{template:'{{blocks.members.outputs.datas}}'}}}
 const r=await executeFragmentCommand({fragmentUuid:uuid,params:{}},{context:actor.context,resolveCapabilities:candidateCapabilities,loadApiJson:async id=>id===uuid?api:loadApiJson(id),limits});expect(r.data.rows).toEqual([{tenant_id:actor.tenant,id:actor.member}]);expect(actor.context.principal!.tenantId).toBe(actor.tenant)
})
async function waitForLock(){let waits=0;const until=Date.now()+3000;do{const[r]=await db.admin`SELECT COUNT(*) AS count FROM performance_schema.data_lock_waits`;waits=Number(r!.count);if(waits)break;await new Promise(done=>setTimeout(done,20))}while(Date.now()<until);expect(waits).toBeGreaterThan(0)}
it('DOCS-FILES-009: all candidate owner tenants lock numerically before space/root-to-leaf/group rows; third-tenant freeze waits for commit',async()=>{
 const go=await person(),owner=await person(),actor=await person(owner.tenant),parent=await target(owner,{kind:'folder'}),t=await target(owner,{spaceId:parent.spaceId,parent:parent.id}),g=await group(go,actor);await acl(t,actor,'editor','chat_group',g.publicId,go.tenant)
 const trace:{table:string,id:string}[]=[];let release!:()=>void,held!:()=>void;const releaseGate=new Promise<void>(done=>{release=done}),heldGate=new Promise<void>(done=>{held=done})
 const extra={executeTransaction:async(datasource:string,callback:any,options:any)=>executeDatasourceTransaction(datasource,async execute=>{const result=await callback(async(q:any)=>{const raw=new MySqlDialect().sqlToQuery(q),match=raw.sql.match(/FROM\s+`feishu_admin`\.`(tenant|doc_space|doc_resource|msg_conversation|msg_participant)`/i);if(match&&/FOR (SHARE|UPDATE)/i.test(raw.sql))trace.push({table:match[1]!,id:String(raw.params[0])});return execute(q)});held();await releaseGate;return result},options)}
 const pending=run(actor,t,undefined,extra);await Promise.race([heldGate,pending.then(r=>{throw new Error('Unexpected early result '+JSON.stringify(r))})]);const freeze=db.admin.begin(async tx=>{await tx`UPDATE feishu_admin.tenant SET status='suspended',row_version=row_version+1 WHERE id=${go.tenant}`})
 try{await waitForLock()}finally{release();expect(await pending).toMatchObject({ok:true});await freeze}
 const tenantOrder=[...new Set(trace.filter(x=>x.table==='tenant').map(x=>x.id))];expect(tenantOrder).toEqual([go.tenant,owner.tenant].sort((a,b)=>BigInt(a)<BigInt(b)?-1:1));const spaceIndex=trace.findIndex(x=>x.table==='doc_space');for(const id of tenantOrder)expect(trace.findIndex(x=>x.table==='tenant'&&x.id===id)).toBeLessThan(spaceIndex)
 const nodeOrder=trace.filter(x=>x.table==='doc_resource').map(x=>x.id);expect(nodeOrder).toEqual([parent.id,t.id]);expect(trace.findIndex(x=>x.table==='msg_conversation')).toBeGreaterThan(trace.findIndex(x=>x.table==='doc_resource'&&x.id===t.id));recordLarkEvidence('database',{check:'tenant/space/ancestor/group lock sequence',trace});await denied(actor,t)
},15000)
it('DOCS-FILES-010: space authorization barrier blocks ACL revocation until commit and next request observes removal',async()=>{
 const owner=await person(),actor=await person(owner.tenant),t=await target(owner),grant=await acl(t,actor);let release!:()=>void,held!:()=>void;const releaseGate=new Promise<void>(done=>{release=done}),heldGate=new Promise<void>(done=>{held=done})
 const pending=run(actor,t,undefined,{executeTransaction:async(datasource:string,callback:any,options:any)=>executeDatasourceTransaction(datasource,async execute=>{const r=await callback(execute);held();await releaseGate;return r},options)})
 await Promise.race([heldGate,pending.then(r=>{throw new Error('Unexpected early result '+JSON.stringify(r))})]);const revoke=db.admin.begin(async tx=>{await tx`SELECT id FROM feishu_admin.doc_space WHERE id=${t.spaceId} FOR UPDATE`;await tx`DELETE FROM feishu_admin.doc_acl WHERE id=${grant}`;await tx`UPDATE feishu_admin.doc_space SET tree_version=tree_version+1,row_version=row_version+1 WHERE id=${t.spaceId}`})
 try{await waitForLock()}finally{release();expect(await pending).toMatchObject({ok:true});await revoke}
 await denied(actor,t);expect(await db.admin`SELECT id FROM feishu_admin.doc_acl WHERE id=${grant}`).toEqual([]);expect(await db.admin`SELECT tree_version,row_version FROM feishu_admin.doc_space WHERE id=${t.spaceId}`).toEqual([{tree_version:'2',row_version:'2'}])
},15000)
it('DOCS-FILES-011: a tenant-owned manager group caps an external actor at editor while retaining same-tenant manager grants',async()=>{
 const owner=await person(),external=await person(),local=await person(owner.tenant),t=await target(owner),g=await group(owner,external);await acl(t,external,'manager','chat_group',g.publicId,owner.tenant)
 await db.admin`INSERT INTO feishu_admin.msg_participant(public_id,conversation_id,identity_tenant_id,member_id,role,history_from_seq,joined_at,membership_version) VALUES(${randomUUID()},${g.id},${local.tenant},${local.member},'member',1,now(),1)`
 expect((await allowed(external,t)).rank).toBe(2);expect((await allowed(external,t)).aclFacts[0].rank).toBe(2);expect((await allowed(local,t)).rank).toBe(3)
})

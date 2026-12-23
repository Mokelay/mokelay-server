import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { MySqlDialect } from 'drizzle-orm/mysql-core'
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest'
import { executeDatasourceTransaction } from 'mokelay-server-core/utils/db'
import { createExecutionContext } from 'mokelay-server-core/utils/execution-context'
import { executeFragmentCommand } from 'mokelay-server-core/utils/orchestration'
import { createLarkMysqlTestDatabase } from '../helpers/lark-mysql'
import { recordLarkEvidence } from '../helpers/lark-evidence'
import { candidateCapabilities, loadApiJson, limits } from '../helpers/files-bound-read-authorization'
let db:Awaited<ReturnType<typeof createLarkMysqlTestDatabase>>
beforeAll(async()=>{db=await createLarkMysqlTestDatabase()},120000)
afterAll(async()=>{await db?.close()})
afterEach(async()=>recordLarkEvidence('database',{scope:'Tasks/Calendar Files upload authorization candidate, internal Fragment only',...await snapshot()}))
async function snapshot(){return {assignments:await db.admin`SELECT id,task_id,assignee_tenant_id,assignee_member_id,revoked_at,completed_at,row_version FROM feishu_admin.task_assignment ORDER BY id`,links:await db.admin`SELECT id,list_id,task_id,row_version FROM feishu_admin.task_list_item ORDER BY id`,calGrants:await db.admin`SELECT id,calendar_id,subject_tenant_id,subject_member_id,role,revoked_at,row_version FROM feishu_admin.cal_grant ORDER BY id`,calendars:await db.admin`SELECT id,owner_member_id,archived_at,row_version,acl_version FROM feishu_admin.cal_calendar ORDER BY id`,attendees:await db.admin`SELECT id,event_id,attendee_tenant_id,attendee_member_id,response,left_at,row_version FROM feishu_admin.cal_attendee ORDER BY id`,participants:await db.admin`SELECT id,conversation_id,identity_tenant_id,member_id,state,membership_version FROM feishu_admin.msg_participant ORDER BY id`,tasks:await db.admin`SELECT id,tenant_id,creator_tenant_id,creator_member_id,deleted_at,row_version FROM feishu_admin.task_item ORDER BY id`, lists:await db.admin`SELECT id,tenant_id,owner_member_id,deleted_at,archived_at,acl_version,row_version FROM feishu_admin.task_list ORDER BY id`,grants:await db.admin`SELECT id,task_id,list_id,subject_kind,subject_tenant_id,subject_member_id,conversation_id,role,revoked_at,row_version FROM feishu_admin.task_grant ORDER BY id`,events:await db.admin`SELECT id,calendar_id,organizer_member_id,state,cancelled_at,attendee_edit,row_version FROM feishu_admin.cal_event ORDER BY id`,uploads:await db.admin`SELECT id FROM feishu_admin.file_upload ORDER BY id`,objects:await db.admin`SELECT id FROM feishu_admin.stored_object ORDER BY id`}}
async function person(tenant?: string){
 if(!tenant){const[t]=await db.admin`INSERT INTO feishu_admin.tenant(code,name) VALUES(${randomUUID()},'Messenger upload candidate') RETURNING id`;tenant=t!.id as string}
 const[m]=await db.admin`INSERT INTO feishu_admin.member(tenant_id,public_id,display_name,account_status) VALUES(${tenant},${randomUUID()},'Synthetic member','active') RETURNING id,public_id`
 const[a]=await db.admin`INSERT INTO feishu_admin.tenant_account(tenant_id,member_id,status) VALUES(${tenant},${m!.id},'active') RETURNING id,public_id`
 await db.admin`INSERT INTO feishu_admin.tenant_account_credential(tenant_id,tenant_account_id,kind,credential_key,status,verifier,enabled_at) VALUES(${tenant},${a!.id},'password',${randomUUID()},'enabled','synthetic-proven-password',now())`
 const[b]=await db.admin`INSERT INTO feishu_admin.browser_session(binding_hash,display_name,expires_at) VALUES(${randomBytes(32).toString('hex')},'Synthetic browser',now()+interval '1 hour') RETURNING id,public_id`
 const[s]=await db.admin`INSERT INTO feishu_admin.login_session(tenant_id,member_id,tenant_account_id,browser_session_id,token_hash,auth_method,expires_at,token_family_id,auth_version,auth_level,auth_time,absolute_expires_at,idle_expires_at) VALUES(${tenant},${m!.id},${a!.id},${b!.id},${randomBytes(32).toString('hex')},'password',now()+interval '1 hour',${randomUUID()},1,'single',now(),now()+interval '1 day',now()+interval '1 hour') RETURNING id,public_id`
 const context=createExecutionContext({entrypoint:'internal',principal:{tenantId:tenant,memberId:m!.id as string,memberPublicId:m!.public_id as string,accountId:a!.id as string,sessionId:s!.id as string,authVersion:'1',sessionGeneration:'1',authLevel:'single'},browser:{id:b!.id as string,publicId:b!.public_id as string}})
 return {tenant,member:m!.id as string,account:a!.id as string,session:s!.id as string,context}
}
type Person=Awaited<ReturnType<typeof person>>
async function task(owner:Person){const[t]=await db.admin`INSERT INTO feishu_admin.task_item(public_id,tenant_id,creator_tenant_id,creator_member_id,title,description_ast) VALUES(${randomUUID()},${owner.tenant},${owner.tenant},${owner.member},'Synthetic task','{}') RETURNING id,public_id`;return {id:t!.id as string,publicId:t!.public_id as string,owner}}
type Target=Awaited<ReturnType<typeof task>>
async function list(owner:Person,t:Target){const[l]=await db.admin`INSERT INTO feishu_admin.task_list(public_id,tenant_id,owner_tenant_id,owner_member_id,name) VALUES(${randomUUID()},${t.owner.tenant},${owner.tenant},${owner.member},'Synthetic list') RETURNING id`;await db.admin`INSERT INTO feishu_admin.task_list_item(public_id,tenant_id,list_id,task_id) VALUES(${randomUUID()},${t.owner.tenant},${l!.id},${t.id})`;return l!.id as string}
async function grant(t:Target,actor:Person,role='editor',listId:string|null=null,groupId:string|null=null){const[g]=await db.admin`INSERT INTO feishu_admin.task_grant(public_id,tenant_id,task_id,list_id,subject_kind,subject_tenant_id,subject_member_id,conversation_id,role,grantor_tenant_id,grantor_member_id) VALUES(${randomUUID()},${t.owner.tenant},${listId?null:t.id},${listId},${groupId?'group':'member'},${groupId?null:actor.tenant},${groupId?null:actor.member},${groupId},${role},${t.owner.tenant},${t.owner.member}) RETURNING id`;return g!.id as string}
function run(actor:Person,t:Target,module='tasks',extra:any={}){return executeFragmentCommand({fragmentUuid:module+'__files_upload_authorize',params:{target_id:t.publicId,purpose:module==='tasks'?'task':'calendar'}},{context:actor.context,resolveCapabilities:candidateCapabilities,loadApiJson,limits,...extra})}
async function denied(actor:Person,t:Target,code='FILE_UNAVAILABLE',module='tasks'){const before=await snapshot();await expect(run(actor,t,module)).rejects.toMatchObject({data:{code}});expect(await snapshot()).toEqual(before)}

async function assign(t:Target,actor:Person){const[a]=await db.admin`INSERT INTO feishu_admin.task_assignment(public_id,tenant_id,task_id,assignee_tenant_id,assignee_member_id) VALUES(${randomUUID()},${t.owner.tenant},${t.id},${actor.tenant},${actor.member}) RETURNING id`;return a!.id as string}
async function contactPolicy(tenant:string,allowed:boolean){await db.admin`INSERT INTO feishu_admin.ct_directory_policy(public_id,tenant_id,base_visibility,external_allowed) VALUES(${randomUUID()},${tenant},'all',${allowed}) ON CONFLICT(tenant_id) DO UPDATE SET external_allowed=${allowed}`}
async function taskPolicy(tenant:string,allowed:boolean){await db.admin`INSERT INTO feishu_admin.task_policy(public_id,tenant_id,external_allowed) VALUES(${randomUUID()},${tenant},${allowed}) ON CONFLICT(tenant_id) DO UPDATE SET external_allowed=${allowed}`}
async function calendarPolicy(tenant:string,allowed:boolean){await db.admin`INSERT INTO feishu_admin.cal_policy(public_id,tenant_id,external_allowed) VALUES(${randomUUID()},${tenant},${allowed}) ON CONFLICT(tenant_id) DO UPDATE SET external_allowed=${allowed}`}



const groupSettings={edit_info:'all',invite:'all',speak:'all',mention_all:'all',urgent:'all',pin:'all',announcement:'all',join_approval:false,history_visible:true,searchable:false,mode:'dialogue',version:1}
async function group(owner:Person,actor:Person){const[c]=await db.admin`INSERT INTO feishu_admin.msg_conversation(public_id,owner_tenant_id,owner_member_id,kind,name,next_seq,member_limit,settings,active_member_count) VALUES(${randomUUID()},${owner.tenant},${owner.member},'group','Task shared group',1,5000,${JSON.stringify(groupSettings)},2) RETURNING id`;const ids=[];for(const p of [owner,actor]){const[r]=await db.admin`INSERT INTO feishu_admin.msg_participant(public_id,conversation_id,identity_tenant_id,member_id,role,history_from_seq,joined_at,membership_version) VALUES(${randomUUID()},${c!.id},${p.tenant},${p.member},${p===owner?'owner':'member'},1,now(),1) RETURNING id`;ids.push(r!.id)}return {id:c!.id as string,actor:ids[1] as string}}


async function calendar(owner:Person){const[c]=await db.admin`INSERT INTO feishu_admin.cal_calendar(public_id,tenant_id,owner_tenant_id,owner_member_id,kind,name,timezone) VALUES(${randomUUID()},${owner.tenant},${owner.tenant},${owner.member},'shared','Synthetic calendar','UTC') RETURNING id`;return c!.id as string}
async function event(owner:Person,calendarId?:string){const c=calendarId??await calendar(owner);const[e]=await db.admin`INSERT INTO feishu_admin.cal_event(public_id,tenant_id,calendar_id,organizer_tenant_id,organizer_member_id,title,description_ast,time_kind,timezone,start_at,end_at) VALUES(${randomUUID()},${owner.tenant},${c},${owner.tenant},${owner.member},'Synthetic event','{}','timed','UTC',now(),now()+interval '1 hour') RETURNING id,public_id`;return {id:e!.id as string,publicId:e!.public_id as string,owner,calendarId:c}}
async function calGrant(e:Awaited<ReturnType<typeof event>>,actor:Person,role='editor'){const[g]=await db.admin`INSERT INTO feishu_admin.cal_grant(public_id,tenant_id,calendar_id,subject_tenant_id,subject_member_id,role,grantor_tenant_id,grantor_member_id) VALUES(${randomUUID()},${e.owner.tenant},${e.calendarId},${actor.tenant},${actor.member},${role},${e.owner.tenant},${e.owner.member}) RETURNING id`;return g!.id as string}
async function attendee(e:Awaited<ReturnType<typeof event>>,actor:Person){const[a]=await db.admin`INSERT INTO feishu_admin.cal_attendee(public_id,tenant_id,event_id,attendee_tenant_id,attendee_member_id) VALUES(${randomUUID()},${e.owner.tenant},${e.id},${actor.tenant},${actor.member}) RETURNING id`;return a!.id as string}




async function waitForLock(){let waits=0;const until=Date.now()+3000;do{const[r]=await db.admin`SELECT COUNT(*) AS count FROM performance_schema.data_lock_waits`;waits=Number(r!.count);if(waits)break;await new Promise(done=>setTimeout(done,20))}while(Date.now()<until);expect(waits).toBeGreaterThan(0)}







async function readSnapshot(){return {base:await snapshot(),objects:await db.admin`SELECT id,public_id,resource_id,object_state,scan_state,row_version,scan_version FROM feishu_admin.stored_object ORDER BY id`,resources:await db.admin`SELECT id,owner_member_id,status,row_version FROM feishu_admin.managed_resource ORDER BY id`,references:await db.admin`SELECT id,stored_object_id,resource_kind,resource_public_id,binding_public_id,removed_at,row_version FROM feishu_admin.file_reference ORDER BY id`,taskBindings:await db.admin`SELECT id,public_id,task_id,stored_object_id,removed_at,row_version FROM feishu_admin.task_attachment ORDER BY id`,calendarBindings:await db.admin`SELECT id,public_id,event_id,stored_object_id,removed_at,row_version FROM feishu_admin.cal_attachment ORDER BY id`}}
afterEach(async()=>recordLarkEvidence('database',{scope:'Tasks/Calendar exact bound-file read authorization',...await readSnapshot()}))
async function bind(t:Target,module='tasks'){
 const[r]=await db.admin`INSERT INTO feishu_admin.managed_resource(tenant_id,kind,external_key,title,owner_member_id,status) VALUES(${t.owner.tenant},'file',${randomUUID()},'Synthetic bound object',${t.owner.member},'active') RETURNING id`
 const[o]=await db.admin`INSERT INTO feishu_admin.stored_object(tenant_id,public_id,resource_id,provider,bucket,object_key,content_type,size_bytes,object_state,scan_state,expires_at) VALUES(${t.owner.tenant},${randomUUID()},${r!.id},'s3','test-only',${randomUUID()},'text/plain',12,'ready','clean',now()-interval '1 day') RETURNING id,public_id`
 const bindingPublic=randomUUID();let binding:string
 if(module==='tasks'){const[b]=await db.admin`INSERT INTO feishu_admin.task_attachment(public_id,tenant_id,task_id,stored_object_id,display_name) VALUES(${bindingPublic},${t.owner.tenant},${t.id},${o!.id},'synthetic.txt') RETURNING id`;binding=b!.id as string}
 else{const[b]=await db.admin`INSERT INTO feishu_admin.cal_attachment(public_id,tenant_id,event_id,stored_object_id,display_name) VALUES(${bindingPublic},${t.owner.tenant},${t.id},${o!.id},'synthetic.txt') RETURNING id`;binding=b!.id as string}
 const[ref]=await db.admin`INSERT INTO feishu_admin.file_reference(tenant_id,stored_object_id,resource_kind,resource_public_id,binding_public_id) VALUES(${t.owner.tenant},${o!.id},${module==='tasks'?'task':'calendar'},${t.publicId},${bindingPublic}) RETURNING id`
 return {id:o!.id as string,publicId:o!.public_id as string,resource:r!.id as string,binding,bindingPublic,reference:ref!.id as string}
}
type Bound=Awaited<ReturnType<typeof bind>>
function readRun(actor:Person,t:Target,f:Bound,module='tasks',extra:any={}){return executeFragmentCommand({fragmentUuid:module+'__files_read_authorize',params:{object_id:f.publicId,resource_kind:module==='tasks'?'task':'calendar',resource_id:t.publicId}},{context:actor.context,resolveCapabilities:candidateCapabilities,loadApiJson,limits,...extra})}
async function readDeny(actor:Person,t:Target,f:Bound,module='tasks',code='FILE_UNAVAILABLE'){const before=await readSnapshot();await expect(readRun(actor,t,f,module)).rejects.toMatchObject({data:{code}});expect(await readSnapshot()).toEqual(before)}
it('TASK-FILES-READ-001: current follower and direct viewer can read exact binding without upload editing permission; bound expired GC timestamp does not revoke',async()=>{
 const o=await person(),a=await person(),t=await task(o),f=await bind(t);const[fol]=await db.admin`INSERT INTO feishu_admin.task_follower(public_id,tenant_id,task_id,follower_tenant_id,follower_member_id) VALUES(${randomUUID()},${o.tenant},${t.id},${a.tenant},${a.member}) RETURNING id`;const before=await readSnapshot()
 expect((await readRun(a,t,f)).data).toMatchObject({access:{ownerTenantId:o.tenant,ownerMemberId:o.member,taskId:t.id},binding:{objectId:f.id,objectPublicId:f.publicId,bindingPublicId:f.bindingPublic,referenceId:f.reference,referenceVersion:'1'}});expect(await readSnapshot()).toEqual(before)
 await db.admin`UPDATE feishu_admin.task_follower SET revoked_at=now() WHERE id=${fol!.id}`;await readDeny(a,t,f);await grant(t,a,'viewer');expect((await readRun(a,t,f)).data.binding).toMatchObject({objectId:f.id})
})
it('CAL-FILES-READ-001: reader and internal-reader see ordinary historical details, archived/cancelled does not imply unreadable',async()=>{
 const o=await person(),a=await person(),local=await person(o.tenant),e=await event(o),f=await bind(e,'calendar');await calGrant(e,a,'reader');const before=await readSnapshot();expect((await readRun(a,e,f,'calendar')).data.binding).toMatchObject({objectId:f.id});expect(await readSnapshot()).toEqual(before)
 await db.admin`UPDATE feishu_admin.cal_calendar SET internal_visibility='reader',archived_at=now() WHERE id=${e.calendarId}`;await db.admin`UPDATE feishu_admin.cal_event SET state='cancelled',cancelled_at=now() WHERE id=${e.id}`
 for(const actor of [o,a,local])expect((await readRun(actor,e,f,'calendar')).data.binding).toMatchObject({referenceId:f.reference})
})
it('TASK-FILES-READ-002: cross-tenant list viewer and group viewer remain read-only, third group tenant freeze removes only that source',async()=>{
 const go=await person(),o=await person(),a=await person(),t=await task(o),f=await bind(t),l=await list(o,t),lg=await grant(t,a,'viewer',l)
 expect((await readRun(a,t,f)).data.binding).toMatchObject({bindingPublicId:f.bindingPublic});await expect(run(a,t)).rejects.toMatchObject({data:{code:'FILE_UNAVAILABLE'}})
 await db.admin`UPDATE feishu_admin.task_grant SET revoked_at=now() WHERE id=${lg}`;await readDeny(a,t,f)
 const g=await group(go,a);await grant(t,a,'viewer',l,g.id);expect((await readRun(a,t,f)).data.binding).toMatchObject({objectId:f.id})
 await db.admin`UPDATE feishu_admin.tenant SET status='suspended' WHERE id=${go.tenant}`;await readDeny(a,t,f);await grant(t,a,'viewer');expect((await readRun(a,t,f)).data.binding).toMatchObject({objectId:f.id})
})
it('CAL-FILES-READ-002: private detail excludes plain reader/free-busy but current attendee/organizer/editor can read without attendee_edit',async()=>{
 const o=await person(),reader=await person(),busy=await person(),a=await person(),editor=await person(),local=await person(o.tenant),e=await event(o),f=await bind(e,'calendar')
 await calGrant(e,reader,'reader');await calGrant(e,busy,'free_busy');await calGrant(e,editor,'editor');const at=await attendee(e,a)
 await db.admin`UPDATE feishu_admin.cal_calendar SET internal_visibility='reader' WHERE id=${e.calendarId}`;await db.admin`UPDATE feishu_admin.cal_event SET visibility='private' WHERE id=${e.id}`
 for(const p of [reader,busy,local])await readDeny(p,e,f,'calendar')
 for(const p of [o,a,editor])expect((await readRun(p,e,f,'calendar')).data.binding).toMatchObject({referenceId:f.reference})
 await expect(run(a,e,'calendar')).rejects.toMatchObject({data:{code:'FILE_UNAVAILABLE'}})
 await db.admin`UPDATE feishu_admin.cal_attendee SET response='declined',responded_at=now() WHERE id=${at}`;expect((await readRun(a,e,f,'calendar')).data.binding).toMatchObject({objectId:f.id})
 await db.admin`UPDATE feishu_admin.cal_attendee SET left_at=now() WHERE id=${at}`;await readDeny(a,e,f,'calendar')
})
for(const module of ['tasks','calendar'])it(module+'-FILES-READ-BINDING: exact object/target/kind/binding and both active reference records are mandatory',async()=>{
 const o=await person(),a=await person(),t=module==='tasks'?await task(o):await event(o),other=module==='tasks'?await task(o):await event(o),f=await bind(t,module),foreign=await bind(other,module)
 if(module==='tasks'){await grant(t,a,'viewer');await grant(other,a,'viewer')}else{await calGrant(t as any,a,'reader');await calGrant(other as any,a,'reader')}
 await readDeny(a,other,f,module);await readDeny(a,t,foreign,module)
 const mutate=async(column:string,value:any,restore:any)=>{await db.admin.unsafe('UPDATE feishu_admin.file_reference SET '+column+'=? WHERE id=?',[value,f.reference]);await readDeny(a,t,f,module);await db.admin.unsafe('UPDATE feishu_admin.file_reference SET '+column+'=? WHERE id=?',[restore,f.reference])}
 await mutate('resource_public_id',other.publicId,t.publicId);await mutate('binding_public_id',randomUUID(),f.bindingPublic);await mutate('resource_kind',module==='tasks'?'calendar':'task',module==='tasks'?'task':'calendar');await mutate('removed_at',new Date(),null)
 const table=module==='tasks'?'task_attachment':'cal_attachment';await db.admin.unsafe('UPDATE feishu_admin.'+table+' SET removed_at=now() WHERE id=?',[f.binding]);await readDeny(a,t,f,module);await db.admin.unsafe('UPDATE feishu_admin.'+table+' SET removed_at=NULL WHERE id=?',[f.binding]);const before=await readSnapshot();expect((await readRun(a,t,f,module)).data.binding).toMatchObject({objectId:f.id,referenceId:f.reference,bindingPublicId:f.bindingPublic});expect(await readSnapshot()).toEqual(before)
})
it('FILES-READ-LIFECYCLE: ready/clean and managed resource lifecycle gate bytes; object owner transfer does not overwrite business identity',async()=>{
 const o=await person(),a=await person(),successor=await person(o.tenant),t=await task(o),f=await bind(t);await grant(t,a,'viewer')
 await db.admin`UPDATE feishu_admin.stored_object SET object_state='rejected',scan_state='rejected' WHERE id=${f.id}`;await readDeny(a,t,f);await db.admin`UPDATE feishu_admin.stored_object SET object_state='ready',scan_state='clean' WHERE id=${f.id}`
 await db.admin`UPDATE feishu_admin.managed_resource SET status='trashed',trashed_at=now() WHERE id=${f.resource}`;await readDeny(a,t,f);await db.admin`UPDATE feishu_admin.managed_resource SET status='active',trashed_at=NULL,owner_member_id=${successor.member},row_version=3 WHERE id=${f.resource}`
 expect((await readRun(a,t,f)).data).toMatchObject({access:{ownerMemberId:o.member},binding:{objectOwnerMemberId:successor.member,objectResourceVersion:'3'}})
 await db.admin`UPDATE feishu_admin.task_item SET creator_member_id=${successor.member},row_version=2 WHERE id=${t.id}`;await db.admin`UPDATE feishu_admin.member SET employment_status='departed',account_status='frozen' WHERE id=${o.member}`
 expect((await readRun(a,t,f)).data).toMatchObject({access:{ownerMemberId:successor.member,taskVersion:'2'},binding:{objectOwnerMemberId:successor.member}})
})
it('CAL-FILES-READ-OWNER: organizer handoff and independent Files owner transfer retain legitimate reader access',async()=>{
 const o=await person(),a=await person(),successor=await person(o.tenant),e=await event(o),f=await bind(e,'calendar');await calGrant(e,a,'reader')
 await db.admin`UPDATE feishu_admin.cal_event SET organizer_member_id=${successor.member},row_version=2 WHERE id=${e.id}`;await db.admin`UPDATE feishu_admin.managed_resource SET owner_member_id=${successor.member},row_version=2 WHERE id=${f.resource}`;await db.admin`UPDATE feishu_admin.member SET employment_status='departed',account_status='frozen' WHERE id=${o.member}`
 expect((await readRun(a,e,f,'calendar')).data).toMatchObject({access:{ownerMemberId:successor.member,eventVersion:'2'},binding:{objectOwnerMemberId:successor.member}})
})
it('FILES-READ-REVOCATION: current session and either tenant policy override an otherwise valid bound reader',async()=>{
 const o=await person(),a=await person(),t=await task(o),f=await bind(t);await grant(t,a,'viewer');await readRun(a,t,f)
 for(const tenant of [o.tenant,a.tenant])for(const policy of [contactPolicy,taskPolicy]){await policy(tenant,false);await readDeny(a,t,f,'tasks','EXTERNAL_DISABLED');await policy(tenant,true)}
 await db.admin`UPDATE feishu_admin.login_session SET revoked_at=now(),revoked_reason='test' WHERE id=${a.session}`;await readDeny(a,t,f,'tasks','UNAUTHENTICATED')
})
it('FILES-READ-LOCK: active binding locks hold through outer commit; unlink waits then next read fails with exact data change',async()=>{
 const o=await person(),a=await person(),t=await task(o),f=await bind(t);await grant(t,a,'viewer');const before=await readSnapshot();let release!:()=>void,held!:()=>void
 const releaseGate=new Promise<void>(done=>{release=done}),heldGate=new Promise<void>(done=>{held=done})
 const pending=readRun(a,t,f,'tasks',{executeTransaction:async(datasource:string,callback:any,options:any)=>executeDatasourceTransaction(datasource,async execute=>{const r=await callback(execute);held();await releaseGate;return r},options)})
 await Promise.race([heldGate,pending.then(()=>{throw new Error('unexpected early completion')})])
 const unlink=db.admin.begin(async tx=>{await tx`SELECT id FROM feishu_admin.stored_object WHERE id=${f.id} FOR UPDATE`;await tx`UPDATE feishu_admin.task_attachment SET removed_at=now(),row_version=2 WHERE id=${f.binding}`;await tx`UPDATE feishu_admin.file_reference SET removed_at=now(),row_version=2 WHERE id=${f.reference}`})
 try{await waitForLock()}finally{release();await pending;await unlink}
 await readDeny(a,t,f);const after=await readSnapshot();expect(after.objects).toEqual(before.objects);expect(after.resources).toEqual(before.resources);expect(after.base.tasks).toEqual(before.base.tasks);expect(after.taskBindings.find(x=>x.id===f.binding)).toMatchObject({row_version:'2'});expect(after.references.find(x=>x.id===f.reference)).toMatchObject({row_version:'2'});expect(after.taskBindings.find(x=>x.id===f.binding)!.removed_at).not.toBeNull();expect(after.references.find(x=>x.id===f.reference)!.removed_at).not.toBeNull()
},15000)

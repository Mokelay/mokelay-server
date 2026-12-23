import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { MySqlDialect } from 'drizzle-orm/mysql-core'
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest'
import { executeDatasourceTransaction } from 'mokelay-server-core/utils/db'
import { createExecutionContext } from 'mokelay-server-core/utils/execution-context'
import { executeFragmentCommand } from 'mokelay-server-core/utils/orchestration'
import { createLarkMysqlTestDatabase } from '../helpers/lark-mysql'
import { recordLarkEvidence } from '../helpers/lark-evidence'
import { candidateCapabilities, loadApiJson, limits } from '../helpers/files-target-authorization'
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
it('TASK-FILES-001: actual creator derives authoritative owner/version with exact business data unchanged',async()=>{const o=await person(),t=await task(o),before=await snapshot();expect((await run(o,t)).data).toEqual({ownerTenantId:o.tenant,ownerMemberId:o.member,taskId:t.id,taskVersion:'1',scheduleVersion:'1'});expect(await snapshot()).toEqual(before)})
async function assign(t:Target,actor:Person){const[a]=await db.admin`INSERT INTO feishu_admin.task_assignment(public_id,tenant_id,task_id,assignee_tenant_id,assignee_member_id) VALUES(${randomUUID()},${t.owner.tenant},${t.id},${actor.tenant},${actor.member}) RETURNING id`;return a!.id as string}
async function contactPolicy(tenant:string,allowed:boolean){await db.admin`INSERT INTO feishu_admin.ct_directory_policy(public_id,tenant_id,base_visibility,external_allowed) VALUES(${randomUUID()},${tenant},'all',${allowed}) ON CONFLICT(tenant_id) DO UPDATE SET external_allowed=${allowed}`}
async function taskPolicy(tenant:string,allowed:boolean){await db.admin`INSERT INTO feishu_admin.task_policy(public_id,tenant_id,external_allowed) VALUES(${randomUUID()},${tenant},${allowed}) ON CONFLICT(tenant_id) DO UPDATE SET external_allowed=${allowed}`}
async function calendarPolicy(tenant:string,allowed:boolean){await db.admin`INSERT INTO feishu_admin.cal_policy(public_id,tenant_id,external_allowed) VALUES(${randomUUID()},${tenant},${allowed}) ON CONFLICT(tenant_id) DO UPDATE SET external_allowed=${allowed}`}
it('TASK-FILES-002: same-tenant outsider/follower/viewer has no edit authority; effective assignment grants and revocation removes it',async()=>{
 const o=await person(),a=await person(o.tenant),t=await task(o);await denied(a,t)
 await db.admin`INSERT INTO feishu_admin.task_follower(public_id,tenant_id,task_id,follower_tenant_id,follower_member_id) VALUES(${randomUUID()},${o.tenant},${t.id},${a.tenant},${a.member})`;await denied(a,t)
 await grant(t,a,'viewer');await denied(a,t);const id=await assign(t,a),before=await snapshot()
 expect((await run(a,t)).data.ownerMemberId).toBe(o.member);expect(await snapshot()).toEqual(before)
 await db.admin`UPDATE feishu_admin.task_assignment SET completed_at=now() WHERE id=${id}`;expect((await run(a,t)).data.taskId).toBe(t.id)
 await db.admin`UPDATE feishu_admin.task_assignment SET revoked_at=now() WHERE id=${id}`;await denied(a,t)
})
it('TASK-FILES-003: independent cross-tenant editor survives removed contacts but either tenant policy and current identity revocations deny',async()=>{
 const o=await person(),a=await person(),t=await task(o),id=await grant(t,a),before=await snapshot()
 expect((await run(a,t)).data).toMatchObject({ownerTenantId:o.tenant,ownerMemberId:o.member});expect(await snapshot()).toEqual(before)
 const left=BigInt(o.tenant)<BigInt(a.tenant)?o:a,right=left===o?a:o
 await db.admin`INSERT INTO feishu_admin.ct_pair(public_id,left_tenant_id,left_member_id,right_tenant_id,right_member_id,state,connected_at,removed_at) VALUES(${randomUUID()},${left.tenant},${left.member},${right.tenant},${right.member},'removed',now(),now())`
 await db.admin`INSERT INTO feishu_admin.ct_preferences(public_id,tenant_id,member_id,allow_requests) VALUES(${randomUUID()},${a.tenant},${a.member},false)`
 expect((await run(a,t)).data.taskId).toBe(t.id)
 for(const tenant of [o.tenant,a.tenant])for(const policy of [contactPolicy,taskPolicy]){await policy(tenant,false);await denied(a,t,'EXTERNAL_DISABLED');await policy(tenant,true)}
 await db.admin`UPDATE feishu_admin.login_session SET revoked_at=now(),revoked_reason='test' WHERE id=${a.session}`;await denied(a,t,'UNAUTHENTICATED');await db.admin`UPDATE feishu_admin.login_session SET revoked_at=NULL,revoked_reason=NULL WHERE id=${a.session}`
 await db.admin`UPDATE feishu_admin.member SET account_status='frozen' WHERE id=${a.member}`;await denied(a,t,'UNAUTHENTICATED');await db.admin`UPDATE feishu_admin.member SET account_status='active' WHERE id=${a.member}`
 await db.admin`UPDATE feishu_admin.task_grant SET revoked_at=now() WHERE id=${id}`;await denied(a,t)
})
it('TASK-FILES-004: valid cross-tenant list editor and actual list owner; archived list remains editable, deletion/association removal revoke only that source',async()=>{
 const o=await person(),lo=await person(o.tenant),a=await person(),t=await task(o),l=await list(lo,t),g=await grant(t,a,'editor',l)
 expect((await run(lo,t)).data.ownerMemberId).toBe(o.member);expect((await run(a,t)).data.taskId).toBe(t.id)
 await db.admin`UPDATE feishu_admin.task_list SET archived_at=now() WHERE id=${l}`;expect((await run(a,t)).data.taskId).toBe(t.id)
 await db.admin`UPDATE feishu_admin.task_list SET deleted_at=now() WHERE id=${l}`;await denied(a,t);await denied(lo,t)
 await db.admin`UPDATE feishu_admin.task_list SET deleted_at=NULL WHERE id=${l}`;expect((await run(a,t)).data.taskId).toBe(t.id)
 await db.admin`UPDATE feishu_admin.task_grant SET revoked_at=now() WHERE id=${g}`;await denied(a,t);await grant(t,a);expect((await run(a,t)).data.taskId).toBe(t.id)
 await db.admin`DELETE FROM feishu_admin.task_list_item WHERE list_id=${l} AND task_id=${t.id}`;expect((await run(a,t)).data.taskId).toBe(t.id);await denied(lo,t)
})
const groupSettings={edit_info:'all',invite:'all',speak:'all',mention_all:'all',urgent:'all',pin:'all',announcement:'all',join_approval:false,history_visible:true,searchable:false,mode:'dialogue',version:1}
async function group(owner:Person,actor:Person){const[c]=await db.admin`INSERT INTO feishu_admin.msg_conversation(public_id,owner_tenant_id,owner_member_id,kind,name,next_seq,member_limit,settings,active_member_count) VALUES(${randomUUID()},${owner.tenant},${owner.member},'group','Task shared group',1,5000,${JSON.stringify(groupSettings)},2) RETURNING id`;const ids=[];for(const p of [owner,actor]){const[r]=await db.admin`INSERT INTO feishu_admin.msg_participant(public_id,conversation_id,identity_tenant_id,member_id,role,history_from_seq,joined_at,membership_version) VALUES(${randomUUID()},${c!.id},${p.tenant},${p.member},${p===owner?'owner':'member'},1,now(),1) RETURNING id`;ids.push(r!.id)}return {id:c!.id as string,actor:ids[1] as string}}
it('TASK-FILES-005: independent direct/list group editor requires current joined membership; viewer/left/dissolved never inherit editing',async()=>{
 const o=await person(),a=await person(),unrelated=await person(a.tenant),t=await task(o),g=await group(o,a),d=await grant(t,a,'viewer',null,g.id);await denied(a,t)
 await db.admin`UPDATE feishu_admin.task_grant SET role='editor' WHERE id=${d}`;expect((await run(a,t)).data.taskId).toBe(t.id);await denied(unrelated,t)
 await db.admin`UPDATE feishu_admin.msg_participant SET state='left',left_at=now() WHERE id=${g.actor}`;await denied(a,t);await db.admin`UPDATE feishu_admin.msg_participant SET state='joined',left_at=NULL WHERE id=${g.actor}`
 await db.admin`UPDATE feishu_admin.task_grant SET revoked_at=now() WHERE id=${d}`;await denied(a,t);const l=await list(o,t);await grant(t,a,'editor',l,g.id);expect((await run(a,t)).data.taskId).toBe(t.id)
 await db.admin`UPDATE feishu_admin.msg_conversation SET status='dissolved',dissolved_at=now() WHERE id=${g.id}`;await denied(a,t)
})
it('TASK-FILES-006: parent grants never cascade, deletion and invalid cross-tenant creator ownership fail closed',async()=>{
 const o=await person(),a=await person(),t=await task(o),child=await task(o);await grant(t,a);await db.admin`UPDATE feishu_admin.task_item SET parent_id=${t.id} WHERE id=${child.id}`;await denied(a,child)
 await db.admin`UPDATE feishu_admin.task_item SET deleted_at=now() WHERE id=${t.id}`;await denied(o,t);await denied(a,t)
 const invalid=await task(o);await db.admin`UPDATE feishu_admin.task_item SET creator_tenant_id=${a.tenant},creator_member_id=${a.member} WHERE id=${invalid.id}`;await denied(o,invalid);await denied(a,invalid)
})
async function calendar(owner:Person){const[c]=await db.admin`INSERT INTO feishu_admin.cal_calendar(public_id,tenant_id,owner_tenant_id,owner_member_id,kind,name,timezone) VALUES(${randomUUID()},${owner.tenant},${owner.tenant},${owner.member},'shared','Synthetic calendar','UTC') RETURNING id`;return c!.id as string}
async function event(owner:Person,calendarId?:string){const c=calendarId??await calendar(owner);const[e]=await db.admin`INSERT INTO feishu_admin.cal_event(public_id,tenant_id,calendar_id,organizer_tenant_id,organizer_member_id,title,description_ast,time_kind,timezone,start_at,end_at) VALUES(${randomUUID()},${owner.tenant},${c},${owner.tenant},${owner.member},'Synthetic event','{}','timed','UTC',now(),now()+interval '1 hour') RETURNING id,public_id`;return {id:e!.id as string,publicId:e!.public_id as string,owner,calendarId:c}}
async function calGrant(e:Awaited<ReturnType<typeof event>>,actor:Person,role='editor'){const[g]=await db.admin`INSERT INTO feishu_admin.cal_grant(public_id,tenant_id,calendar_id,subject_tenant_id,subject_member_id,role,grantor_tenant_id,grantor_member_id) VALUES(${randomUUID()},${e.owner.tenant},${e.calendarId},${actor.tenant},${actor.member},${role},${e.owner.tenant},${e.owner.member}) RETURNING id`;return g!.id as string}
async function attendee(e:Awaited<ReturnType<typeof event>>,actor:Person){const[a]=await db.admin`INSERT INTO feishu_admin.cal_attendee(public_id,tenant_id,event_id,attendee_tenant_id,attendee_member_id) VALUES(${randomUUID()},${e.owner.tenant},${e.id},${actor.tenant},${actor.member}) RETURNING id`;return a!.id as string}
it('CAL-FILES-001: organizer, calendar owner and explicit editor/manager resolve exact event ownership and locked versions',async()=>{
 const o=await person(),co=await person(o.tenant),editor=await person(o.tenant),manager=await person(o.tenant),c=await calendar(co),e=await event(o,c);await calGrant(e,editor);await calGrant(e,manager,'manager');const before=await snapshot()
 for(const actor of [o,co,editor,manager])expect((await run(actor,e,'calendar')).data).toEqual({ownerTenantId:o.tenant,ownerMemberId:o.member,eventId:e.id,eventVersion:'1',scheduleVersion:'1',calendarId:c,calendarVersion:'1',calendarAclVersion:'1'})
 expect(await snapshot()).toEqual(before)
})
it('CAL-FILES-002: attendee-only cross-tenant actor can edit only when enabled; declined differs from left and reader is insufficient',async()=>{
 const o=await person(),a=await person(),reader=await person(),e=await event(o),at=await attendee(e,a);await calGrant(e,reader,'reader');await denied(reader,e,'FILE_UNAVAILABLE','calendar');await denied(a,e,'FILE_UNAVAILABLE','calendar')
 await db.admin`UPDATE feishu_admin.cal_event SET attendee_edit=true WHERE id=${e.id}`;expect((await run(a,e,'calendar')).data.ownerMemberId).toBe(o.member)
 await db.admin`UPDATE feishu_admin.cal_attendee SET response='declined',responded_at=now() WHERE id=${at}`;expect((await run(a,e,'calendar')).data.eventId).toBe(e.id)
 await db.admin`UPDATE feishu_admin.cal_attendee SET left_at=now() WHERE id=${at}`;await denied(a,e,'FILE_UNAVAILABLE','calendar')
})
it('CAL-FILES-003: archived calendar and cancelled event are read-only even for organizer and manager',async()=>{
 const o=await person(),a=await person(o.tenant),e=await event(o);await calGrant(e,a,'manager');await db.admin`UPDATE feishu_admin.cal_calendar SET archived_at=now() WHERE id=${e.calendarId}`;await denied(o,e,'FILE_UNAVAILABLE','calendar');await denied(a,e,'FILE_UNAVAILABLE','calendar')
 await db.admin`UPDATE feishu_admin.cal_calendar SET archived_at=NULL WHERE id=${e.calendarId}`;await db.admin`UPDATE feishu_admin.cal_event SET state='cancelled',cancelled_at=now() WHERE id=${e.id}`;await denied(o,e,'FILE_UNAVAILABLE','calendar');await denied(a,e,'FILE_UNAVAILABLE','calendar')
})
it('CAL-FILES-004: cross-tenant grant retains independence, both policies/current session apply and revoked source does not erase valid attendee edit',async()=>{
 const o=await person(),a=await person(),e=await event(o),g=await calGrant(e,a);expect((await run(a,e,'calendar')).data.eventId).toBe(e.id)
 for(const tenant of [o.tenant,a.tenant])for(const policy of [contactPolicy,calendarPolicy]){await policy(tenant,false);await denied(a,e,'EXTERNAL_DISABLED','calendar');await policy(tenant,true)}
 await db.admin`UPDATE feishu_admin.tenant_account SET auth_version=2 WHERE id=${a.account}`;await denied(a,e,'UNAUTHENTICATED','calendar');await db.admin`UPDATE feishu_admin.tenant_account SET auth_version=1 WHERE id=${a.account}`
 await db.admin`UPDATE feishu_admin.cal_grant SET revoked_at=now() WHERE id=${g}`;await denied(a,e,'FILE_UNAVAILABLE','calendar');await attendee(e,a);await db.admin`UPDATE feishu_admin.cal_event SET attendee_edit=true WHERE id=${e.id}`;expect((await run(a,e,'calendar')).data.eventId).toBe(e.id)
})
async function waitForLock(){let waits=0;const until=Date.now()+3000;do{const[r]=await db.admin`SELECT COUNT(*) AS count FROM performance_schema.data_lock_waits`;waits=Number(r!.count);if(waits)break;await new Promise(done=>setTimeout(done,20))}while(Date.now()<until);expect(waits).toBeGreaterThan(0)}
it('TASK-FILES-007: tenant/list/task locks persist through outer commit; list revocation blocks then next request denies',async()=>{
 const o=await person(),a=await person(),t=await task(o),l=await list(o,t),g=await grant(t,a,'editor',l),before=await snapshot();let release!:()=>void,held!:()=>void
 const releaseGate=new Promise<void>(done=>{release=done}),heldGate=new Promise<void>(done=>{held=done})
 const pending=run(a,t,'tasks',{executeTransaction:async(datasource:string,callback:any,options:any)=>executeDatasourceTransaction(datasource,async execute=>{const r=await callback(execute);held();await releaseGate;return r},options)})
 await Promise.race([heldGate,pending.then(()=>{throw new Error('unexpected early completion')})])
 const revoke=db.admin.begin(async tx=>{await tx`SELECT id FROM feishu_admin.task_list WHERE id=${l} FOR UPDATE`;await tx`UPDATE feishu_admin.task_grant SET revoked_at=now(),row_version=row_version+1 WHERE id=${g}`})
 try{await waitForLock();const locks=await db.admin`SELECT DISTINCT OBJECT_NAME FROM performance_schema.data_locks WHERE LOCK_TYPE='RECORD' AND LOCK_STATUS='GRANTED'`;for(const name of ['tenant','task_list','task_item'])expect(locks.map(x=>x.OBJECT_NAME)).toContain(name)}finally{release();await pending;await revoke}
 await denied(a,t);const after=await snapshot();expect(after.tasks).toEqual(before.tasks);expect(after.lists).toEqual(before.lists);expect(after.uploads).toEqual(before.uploads);expect(after.objects).toEqual(before.objects);expect(after.grants.find(x=>x.id===g)).toMatchObject({row_version:'2'});expect(after.grants.find(x=>x.id===g)!.revoked_at).not.toBeNull()
},15000)
it('CAL-FILES-005: calendar/event lock guards attendee editing, revoked attendee after commit cannot reuse authority',async()=>{
 const o=await person(),a=await person(),e=await event(o),at=await attendee(e,a);await db.admin`UPDATE feishu_admin.cal_event SET attendee_edit=true WHERE id=${e.id}`;const before=await snapshot();let release!:()=>void,held!:()=>void
 const releaseGate=new Promise<void>(done=>{release=done}),heldGate=new Promise<void>(done=>{held=done})
 const pending=run(a,e,'calendar',{executeTransaction:async(datasource:string,callback:any,options:any)=>executeDatasourceTransaction(datasource,async execute=>{const r=await callback(execute);held();await releaseGate;return r},options)})
 await Promise.race([heldGate,pending.then(()=>{throw new Error('unexpected early completion')})])
 const revoke=db.admin.begin(async tx=>{await tx`SELECT id FROM feishu_admin.cal_event WHERE id=${e.id} FOR UPDATE`;await tx`UPDATE feishu_admin.cal_attendee SET left_at=now(),row_version=row_version+1 WHERE id=${at}`})
 try{await waitForLock();const locks=await db.admin`SELECT DISTINCT OBJECT_NAME FROM performance_schema.data_locks WHERE LOCK_TYPE='RECORD' AND LOCK_STATUS='GRANTED'`;for(const name of ['tenant','cal_calendar','cal_event'])expect(locks.map(x=>x.OBJECT_NAME)).toContain(name)}finally{release();await pending;await revoke}
 await denied(a,e,'FILE_UNAVAILABLE','calendar');const after=await snapshot();expect({...after,attendees:before.attendees}).toEqual(before);expect(after.attendees.filter(x=>x.id!==at)).toEqual(before.attendees.filter(x=>x.id!==at));expect(await db.admin`SELECT row_version,left_at IS NOT NULL AS revoked FROM feishu_admin.cal_attendee WHERE id=${at}`).toEqual([{row_version:'2',revoked:true}])
},15000)
it('TARGET-FILES-RESTORE: scoped owner reads never replace actual actor and pooled connection returns to current tenant',async()=>{
 const o=await person(),a=await person(),t=await task(o);await grant(t,a);await run(a,t)
 const uuid='organization__candidate_scope_check',api={schemaVersion:2,module:'organization',uuid,fragment:true,params:[],transaction:{datasource:'Lark'},blocks:[{uuid:'starter',nextBlock:'members'},{uuid:'members',functionName:'list',inputs:{datasource:'Lark',table:'feishu_admin.member',fields:['tenant_id','id'],conditions:[],limit:100},outputs:['datas'],nextBlock:null}],response:{rows:{template:'{{blocks.members.outputs.datas}}'}}}
 expect(a.context.principal!.tenantId).toBe(a.tenant)
 const result=await executeFragmentCommand({fragmentUuid:uuid,params:{}},{context:a.context,resolveCapabilities:candidateCapabilities,loadApiJson:async name=>name===uuid?api:loadApiJson(name),limits})
 expect(result.data.rows).toEqual([{tenant_id:a.tenant,id:a.member}])
})
it('FILES-GROUP-FACTS-001: generic public identity returns exact versions only for current member; speak restrictions are irrelevant',async()=>{
 const owner=await person(),actor=await person(),outsider=await person(),g=await group(owner,actor);const[c]=await db.admin`SELECT public_id FROM feishu_admin.msg_conversation WHERE id=${g.id}`
 await db.admin`UPDATE feishu_admin.msg_conversation SET settings=${JSON.stringify({...groupSettings,speak:'owner'})},row_version=7,member_set_version=9 WHERE id=${g.id}`
 const invoke=(person:Person,tenant=owner.tenant)=>executeFragmentCommand({fragmentUuid:'messenger__files_group_facts',params:{public_id:c!.public_id,owner_tenant_id:tenant}},{context:person.context,resolveCapabilities:candidateCapabilities,loadApiJson,limits})
 const before=await snapshot();expect((await invoke(actor)).data).toEqual({allowed:true,conversation_id:g.id,row_version:'7',member_set_version:'9',participant_id:g.actor,membership_version:'1'})
 const no={allowed:false,conversation_id:null,row_version:null,member_set_version:null,participant_id:null,membership_version:null};expect((await invoke(outsider)).data).toEqual(no);expect((await invoke(actor,actor.tenant)).data).toEqual(no);expect(await snapshot()).toEqual(before)
})
it('TASK-FILES-008: group membership/conversation locks fence a simultaneous departure without requiring send permission',async()=>{
 const o=await person(),a=await person(),t=await task(o),g=await group(o,a);await grant(t,a,'editor',null,g.id);let release!:()=>void,held!:()=>void
 const releaseGate=new Promise<void>(done=>{release=done}),heldGate=new Promise<void>(done=>{held=done})
 const pending=run(a,t,'tasks',{executeTransaction:async(datasource:string,callback:any,options:any)=>executeDatasourceTransaction(datasource,async execute=>{const r=await callback(execute);held();await releaseGate;return r},options)})
 await Promise.race([heldGate,pending.then(()=>{throw new Error('unexpected early completion')})])
 const revoke=db.admin.begin(async tx=>{await tx`SELECT id FROM feishu_admin.msg_conversation WHERE id=${g.id} FOR UPDATE`;await tx`UPDATE feishu_admin.msg_participant SET state='left',left_at=now(),membership_version=membership_version+1 WHERE id=${g.actor}`})
 try{await waitForLock()}finally{release();await pending;await revoke}
 await denied(a,t);expect(await db.admin`SELECT state,membership_version FROM feishu_admin.msg_participant WHERE id=${g.actor}`).toEqual([{state:'left',membership_version:'2'}])
},15000)
it('TASK-FILES-009: third-party group owner tenant is locked in global numeric order before target, freeze invalidates only that source',async()=>{
 const go=await person(),o=await person(),a=await person(),t=await task(o),g=await group(go,a);await grant(t,a,'editor',null,g.id);const trace:{table:string,id:string}[]=[]
 const record={executeTransaction:async(datasource:string,callback:any,options:any)=>executeDatasourceTransaction(datasource,async execute=>callback(async(q:any)=>{const raw=new MySqlDialect().sqlToQuery(q);const match=raw.sql.match(/FROM\s+`feishu_admin`\.`(tenant|task_item|task_list|msg_conversation|msg_participant)`/i);if(match&&/FOR (SHARE|UPDATE)/i.test(raw.sql))trace.push({table:match[1]!,id:String(raw.params[0])});return execute(q)}),options)}
 expect((await run(a,t,'tasks',record)).data.taskId).toBe(t.id)
 const tenantOrder=[...new Set(trace.filter(r=>r.table==='tenant').map(r=>r.id))];expect(tenantOrder).toEqual([go.tenant,o.tenant,a.tenant].sort((x,y)=>BigInt(x)<BigInt(y)?-1:1))
 const firstTarget=trace.findIndex(r=>r.table==='task_item');expect(firstTarget).toBeGreaterThanOrEqual(3);for(const tenant of tenantOrder)expect(trace.findIndex(r=>r.table==='tenant'&&r.id===tenant)).toBeLessThan(firstTarget)
 expect(trace.findIndex(r=>r.table==='msg_conversation')).toBeGreaterThan(firstTarget);recordLarkEvidence('database',{check:'all owner tenants locked before task; group locks after task',trace})
 await db.admin`UPDATE feishu_admin.tenant SET status='suspended' WHERE id=${go.tenant}`;await denied(a,t)
 const direct=await grant(t,a);expect((await run(a,t)).data.taskId).toBe(t.id)
 await db.admin`UPDATE feishu_admin.task_grant SET revoked_at=now() WHERE id=${direct}`;await denied(a,t)
 await db.admin`UPDATE feishu_admin.tenant SET status='active' WHERE id=${go.tenant}`;expect((await run(a,t)).data.taskId).toBe(t.id)
})
it('TASK-FILES-010: third-tenant freeze waits for shared authorization lock and next call observes freeze',async()=>{
 const go=await person(),o=await person(),a=await person(),t=await task(o),g=await group(go,a);await grant(t,a,'editor',null,g.id);let release!:()=>void,held!:()=>void
 const releaseGate=new Promise<void>(done=>{release=done}),heldGate=new Promise<void>(done=>{held=done})
 const pending=run(a,t,'tasks',{executeTransaction:async(datasource:string,callback:any,options:any)=>executeDatasourceTransaction(datasource,async execute=>{const r=await callback(execute);held();await releaseGate;return r},options)})
 await Promise.race([heldGate,pending.then(()=>{throw new Error('unexpected early completion')})])
 const revoke=db.admin.begin(async tx=>{await tx`UPDATE feishu_admin.tenant SET status='suspended',row_version=row_version+1 WHERE id=${go.tenant}`})
 try{await waitForLock()}finally{release();await pending;await revoke}
 await denied(a,t);expect(await db.admin`SELECT status FROM feishu_admin.tenant WHERE id=${go.tenant}`).toEqual([{status:'suspended'}])
},15000)

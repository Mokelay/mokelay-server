import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest'
import { createLarkMysqlTestDatabase } from '../helpers/lark-mysql'
import { roleProbe } from '../helpers/lark-role-probe'
import { recordLarkEvidence } from '../helpers/lark-evidence'
import { createLarkApplication } from '../../server/utils/lark/application'
import { DslWorker, openWorkerDatabase, type WorkerDatabase } from '../../server/utils/lark/worker'
let db:Awaited<ReturnType<typeof createLarkMysqlTestDatabase>>,sql:WorkerDatabase,application:ReturnType<typeof createLarkApplication>
let queryHook:((text:string)=>Promise<void>)|undefined
const directory=resolve(process.env.LARK_TEST_ASSET_DIR??'server/assets/lark'),events:any[]=[]
beforeAll(async()=>{db=await createLarkMysqlTestDatabase();sql=await openWorkerDatabase(db.workerUrl,2);const database=sql as any,transaction=database.transaction.bind(database);database.transaction=(run:any,isolation:any)=>transaction(async(tx:any)=>{const query=tx.query.bind(tx);tx.query=async(text:string,...args:any[])=>{const result=await query(text,...args);await queryHook?.(text);return result};return run(tx)},isolation);application=createLarkApplication({readAsset:path=>readFile(resolve(directory,path))});await application.snapshot()},120000)
afterAll(async()=>{await sql?.end();await db?.close()})
afterEach(async()=>{queryHook=undefined;await db.admin`UPDATE feishu_admin.platform_job SET state='cancelled' WHERE state='pending' AND kind='organization.offboarding_peer'`})
async function insert(table:string,fields:Record<string,unknown>){if(!/^[a-z_]+$/.test(table)||Object.keys(fields).some(k=>!/^\w+$/.test(k)))throw new Error('Invalid fixture identifier');return(await db.admin.unsafe('INSERT INTO feishu_admin.'+table+'('+Object.keys(fields).join(',')+') VALUES('+Object.keys(fields).map(()=>'?').join(',')+') RETURNING *',Object.values(fields) as never[]))[0]!}
async function rows(table:string,id:string){return await db.admin.unsafe('SELECT * FROM feishu_admin.'+table+' WHERE id=?',[id])}
async function fixture(local=false){
 const owner=await insert('tenant',{code:randomUUID(),name:'Resource tenant'}),source=local?owner:await insert('tenant',{code:randomUUID(),name:'Source tenant'});
 const ownerMember=await insert('member',{tenant_id:owner.id,public_id:randomUUID(),display_name:'Owner',account_status:'active'}),sourceMember=await insert('member',{tenant_id:source.id,public_id:randomUUID(),display_name:'Departed participant',account_status:'disabled',employment_status:'departed',departed_at:'2026-12-01 00:00:00'}),actor=await insert('member',{tenant_id:source.id,public_id:randomUUID(),display_name:'Original administrator',account_status:'active'}),receiver=await insert('member',{tenant_id:source.id,public_id:randomUUID(),display_name:'Receiver',account_status:'active'});
 await insert('tenant_account',{tenant_id:owner.id,member_id:ownerMember.id,status:'active'});
 const task=await insert('task_item',{tenant_id:owner.id,public_id:randomUUID(),creator_tenant_id:owner.id,creator_member_id:ownerMember.id,title:'Keep task history',description_ast:'{}',completion_mode:'all'}),list=await insert('task_list',{tenant_id:owner.id,public_id:randomUUID(),owner_tenant_id:owner.id,owner_member_id:ownerMember.id,name:'Keep list'});
 const calendar=await insert('cal_calendar',{tenant_id:owner.id,public_id:randomUUID(),owner_tenant_id:owner.id,owner_member_id:ownerMember.id,kind:'shared',name:'Keep calendar',timezone:'UTC'}),event=await insert('cal_event',{tenant_id:owner.id,public_id:randomUUID(),calendar_id:calendar.id,organizer_tenant_id:owner.id,organizer_member_id:ownerMember.id,title:'Keep event',description_ast:'{}',time_kind:'timed',timezone:'UTC',start_at:'2030-01-01 10:00:00',end_at:'2030-01-01 11:00:00'}),occurrence=await insert('cal_occurrence',{tenant_id:owner.id,public_id:randomUUID(),event_id:event.id,original_key:'2030-01-01T10:00:00',time_kind:'timed',timezone:'UTC',start_at:'2030-01-01 10:00:00',end_at:'2030-01-01 11:00:00',snapshot_title:'Keep event',materialized_at:'2026-12-01 00:00:00'});
 const space=await insert('doc_space',{tenant_id:owner.id,kind:'shared',name:'Keep space',owner_member_id:ownerMember.id}),projection=await insert('managed_resource',{tenant_id:owner.id,kind:'doc',external_key:randomUUID(),title:'Keep doc',owner_member_id:ownerMember.id}),doc=await insert('doc_resource',{tenant_id:owner.id,managed_resource_id:projection.id,space_id:space.id,kind:'document',title:'Keep doc',owner_member_id:ownerMember.id});
 await insert('doc_policy',{tenant_id:owner.id,event_head:'9007199254740993'});
 return{owner,source,ownerMember,sourceMember,actor,receiver,task,list,calendar,event,occurrence,space,doc,projection}
}
type Fixture=Awaited<ReturnType<typeof fixture>>
async function relation(f:Fixture,table:string,participant=f.sourceMember,tenant=f.source.id){
 const base={tenant_id:f.owner.id,public_id:randomUUID()},source={tenant,member:participant.id},future='2030-01-01 00:00:00';let fields:Record<string,unknown>={}
 switch(table){
  case'task_assignment':fields={task_id:f.task.id,assignee_tenant_id:source.tenant,assignee_member_id:source.member};break
  case'task_follower':fields={task_id:f.task.id,follower_tenant_id:source.tenant,follower_member_id:source.member};break
  case'task_grant':fields={list_id:f.list.id,subject_kind:'member',subject_tenant_id:source.tenant,subject_member_id:source.member,role:'editor',grantor_tenant_id:f.owner.id,grantor_member_id:f.ownerMember.id};break
  case'task_access_request':fields={list_id:f.list.id,requester_tenant_id:source.tenant,requester_member_id:source.member,requested_role:'editor'};break
  case'task_reminder':fields={task_id:f.task.id,recipient_tenant_id:source.tenant,recipient_member_id:source.member,fire_at:future,schedule_version:1};break
  case'task_notification':fields={task_id:f.task.id,recipient_tenant_id:source.tenant,recipient_member_id:source.member,event_key:randomUUID(),kind:'assignment'};break
  case'task_subscription':{const c=await insert('msg_conversation',{public_id:randomUUID(),owner_tenant_id:f.owner.id,owner_member_id:f.ownerMember.id,kind:'group',name:'Keep conversation',next_seq:1,member_limit:20,settings:'{}'});fields={list_id:f.list.id,conversation_id:c.id,subscriber_tenant_id:source.tenant,subscriber_member_id:source.member,frequency:'daily',local_time:'09:00',timezone:'UTC'};break}
  case'cal_attendee':fields={event_id:f.event.id,attendee_tenant_id:source.tenant,attendee_member_id:source.member};break
  case'cal_grant':fields={calendar_id:f.calendar.id,subject_tenant_id:source.tenant,subject_member_id:source.member,role:'reader',grantor_tenant_id:f.owner.id,grantor_member_id:f.ownerMember.id};break
  case'cal_subscription':fields={calendar_id:f.calendar.id,subscriber_tenant_id:source.tenant,subscriber_member_id:source.member};break
  case'cal_notification':fields={event_id:f.event.id,recipient_tenant_id:source.tenant,recipient_member_id:source.member,event_key:randomUUID(),kind:'invitation'};break
  case'cal_reminder':fields={occurrence_id:f.occurrence.id,recipient_tenant_id:source.tenant,recipient_member_id:source.member,reminder_key:'at_start',fire_at:future,schedule_version:1};break
  case'doc_acl':fields={resource_id:f.doc.id,principal_kind:'member',principal_tenant_id:source.tenant,principal_public_id:participant.public_id,role:'viewer'};break
  case'doc_space_member':fields={space_id:f.space.id,member_tenant_id:source.tenant,member_id:source.member,role:'viewer'};break
  case'doc_ticket':fields={resource_id:f.doc.id,member_id:source.member,ticket_hash:randomUUID().replaceAll('-','').padEnd(64,'0'),epoch:1,expires_at:new Date(Date.now()+55000)};break
  case'doc_personal':fields={resource_id:f.doc.id,member_id:source.member,favorite:true,watching:true};break
  case'doc_notification':{const e=await insert('doc_event',{tenant_id:f.owner.id,seq:participant.id,resource_id:f.doc.id,event_type:'test',resource_version:1,payload:'{}'});fields={resource_id:f.doc.id,event_id:e.id,recipient_member_id:source.member,channel:'inbox'};break}
  case'doc_transfer':fields={resource_id:f.doc.id,from_member_id:f.ownerMember.id,to_member_id:source.member,resource_version:1,expires_at:future,state:participant.id===f.sourceMember.id?'pending':'rejected'};break
  case'doc_access_request':fields={resource_id:f.doc.id,requester_member_id:source.member,requested_role:'viewer',expires_at:future};break
  case'doc_link_session':{const link=await insert('doc_share_link',{tenant_id:f.owner.id,resource_id:f.doc.id,token_hash:randomUUID().replaceAll('-','').padEnd(64,'0'),scope:'anonymous',role:'viewer',expires_at:new Date(Date.now()+86400000),creator_member_id:f.ownerMember.id});fields={link_id:link.id,member_id:source.member,session_hash:randomUUID().replaceAll('-','').padEnd(64,'0'),expires_at:new Date(Date.now()+60000)};break}
  default:throw new Error('Unknown relation')
 }
 return insert(table,{...base,...fields})
}
async function queue(f:Fixture,table:string,row:any){
 const module=table.startsWith('task_')?'tasks':table.startsWith('cal_')?'calendar':'docs',child=randomUUID();
 const parent=await insert('admin_job',{tenant_id:f.source.id,kind:'transfer',requested_by_id:f.actor.id,idempotency_key:randomUUID(),status:'running',parameters:JSON.stringify({peer_tenant_id:f.owner.id,current_module:module,cursor:{phase:'external_wait',kind:table,row_id:row.id,tenant_id:f.owner.id,job_id:child},sequence:1})});
 const offboarding=await insert('org_offboarding',{tenant_id:f.source.id,member_id:f.sourceMember.id,receiver_member_id:f.receiver.id,initiated_by_id:f.actor.id,job_id:parent.id,state:'running'});
 const job=await insert('platform_job',{public_id:child,tenant_id:f.source.id,kind:'organization.offboarding_peer',source_event_id:parent.public_id,dedupe_key:child,payload:JSON.stringify({offboarding_id:offboarding.public_id,generation:parent.public_id,module})});
 return{parent,offboarding,job}
}
// The active release may run a due scheduled Job before this peer command.
// Preserve every event and require unrelated Jobs to succeed; match this exact
// durable job instead of assuming one scheduler tick always selects it.
async function runUntilJob(worker:DslWorker,jobId:string,max=100){
 const start=events.length;
 for(let i=0;i<max;i++){
  expect(await worker.runOnce()).toBe(true);
  const observed=events.slice(start),unrelated=observed.filter(e=>e.jobId!==jobId&&e.event!=='completed');
  expect(unrelated,JSON.stringify(unrelated)).toEqual([]);
  const target=observed.filter(e=>e.jobId===jobId);
  if(target.length)return target;
 }
 throw new Error('Worker did not execute target job: '+jobId);
}
const cases=[['task_assignment','revoked_at'],['task_follower','revoked_at'],['task_grant','revoked_at'],['task_access_request','state','rejected'],['task_reminder','state','cancelled'],['task_notification','state','cancelled'],['task_subscription','state','paused'],['cal_attendee','left_at'],['cal_grant','revoked_at'],['cal_subscription','unsubscribed_at'],['cal_notification','state','cancelled'],['cal_reminder','state','cancelled'],['doc_acl','deleted'],['doc_space_member','deleted'],['doc_ticket','expired'],['doc_personal','watching',false],['doc_notification','state','suppressed'],['doc_transfer','state','expired'],['doc_access_request','state','expired'],['doc_link_session','expired']] as const
for(const [table,field,expected]of cases)it('LARK-OFFBOARD-PEER-'+table+': removes only the authorized relation in its owning tenant and fences the source receipt',async()=>{
 const f=await fixture(['doc_transfer','doc_access_request','doc_link_session'].includes(table)),row=await relation(f,table),other=await relation(f,table,f.receiver,f.source.id),q=await queue(f,table,row);events.length=0;
 const worker=new DslWorker(sql,'peer-relation-test',application.snapshot,application.runtime,e=>{events.push(e);recordLarkEvidence('worker',e)})
 expect(await runUntilJob(worker,q.job.public_id)).toEqual([expect.objectContaining({event:'completed',jobId:q.job.public_id})]);
 const actual=(await rows(table,row.id))[0];if(field==='deleted')expect(actual).toBeUndefined();else if(field==='expired')expect(new Date(actual!.expires_at).getTime()).toBeLessThanOrEqual(Date.now());else if(expected===undefined)expect(actual![field]).not.toBeNull();else expect(actual![field]).toBe(expected)
 expect(await rows(table,other.id)).toEqual([other]);expect((await rows('task_item',f.task.id))[0]!.creator_member_id).toBe(f.ownerMember.id);expect((await rows('doc_resource',f.doc.id))[0]!.owner_member_id).toBe(f.ownerMember.id);expect((await rows('cal_event',f.event.id))[0]!.organizer_member_id).toBe(f.ownerMember.id)
 expect((await rows('platform_job',q.job.id))[0]).toMatchObject({tenant_id:f.source.id,state:'succeeded'});expect(await db.admin`SELECT id FROM feishu_admin.platform_consumer_receipt WHERE consumer='organization.offboarding_peer' AND source_event_id LIKE ${q.job.public_id+':%'}`).toHaveLength(1)
 expect(await db.admin`SELECT actor_member_id FROM feishu_admin.audit_event WHERE object_key=${row.public_id}`).toEqual([{actor_member_id:null}]);recordLarkEvidence('database',{table,id:row.public_id,actual,unrelated:other,job:await rows('platform_job',q.job.id)});
},60000)
it('LARK-OFFBOARD-PEER-FACTS: approved facts are limited to assigned members of the current owning tenant and unavailable to Web',async()=>{
 const f=await fixture();await relation(f,'task_assignment');await relation(f,'task_assignment',f.receiver,f.source.id);const role=await roleProbe(db.workerUrl),web=await roleProbe();
 try{await role.context('tenant_id',f.owner.id);await role.context('worker_scope','1');const facts=await role.call('read_task_assignment_facts',[f.task.id]);expect(facts).toHaveLength(2);expect(facts.map(row=>row.assignee_member_id)).toEqual([f.sourceMember.id,f.receiver.id]);expect(Object.keys(facts[0]!)).not.toEqual(expect.arrayContaining(['display_name','password_hash','email','phone']));expect(facts[0]).toMatchObject({member_account_status:'disabled',employment_status:'departed',contacts_member_external:null,tasks_member_external:null});await role.context('tenant_id',f.source.id);expect(await role.call('read_task_assignment_facts',[f.task.id])).toEqual([]);await web.context('tenant_id',f.owner.id);await web.context('worker_scope','1');await expect(web.call('read_task_assignment_facts',[f.task.id])).rejects.toMatchObject({code:'ER_PROCACCESS_DENIED_ERROR'})}finally{await role.close();await web.close()}
})
for(const externalAllowed of [true,false])it('LARK-OFFBOARD-PEER-COMPLETION-'+externalAllowed+': completion includes currently effective external assignees and both tenant policies',async()=>{
 const f=await fixture();await insert('tenant_account',{tenant_id:f.source.id,member_id:f.receiver.id,status:'active'});
 for(const tenant of [f.owner.id,f.source.id]){await insert('ct_directory_policy',{tenant_id:tenant,public_id:randomUUID(),external_allowed:tenant===f.source.id?externalAllowed:true});await insert('task_policy',{tenant_id:tenant,public_id:randomUUID(),external_allowed:true})}
 const row=await relation(f,'task_assignment');await relation(f,'task_assignment',f.receiver,f.source.id);await insert('task_assignment',{tenant_id:f.owner.id,public_id:randomUUID(),task_id:f.task.id,assignee_tenant_id:f.owner.id,assignee_member_id:f.ownerMember.id,completed_at:'2026-12-01 00:00:00'});const q=await queue(f,'task_assignment',row);events.length=0;
 const worker=new DslWorker(sql,'peer-completion-test',application.snapshot,application.runtime,e=>events.push(e));expect(await worker.runOnce()).toBe(true);expect(events).toEqual([expect.objectContaining({event:'completed',jobId:q.job.public_id})]);expect((await rows('task_item',f.task.id))[0]!.state).toBe(externalAllowed?'open':'completed');recordLarkEvidence('database',{externalAllowed,task:await rows('task_item',f.task.id),assignments:await db.admin`SELECT assignee_member_id,completed_at,revoked_at FROM feishu_admin.task_assignment WHERE task_id=${f.task.id}`})
},60000)

for(const blocked of ['none','contacts_owner','contacts_member','tasks_owner','tasks_member'])it('LARK-OFFBOARD-PEER-POLICY-'+blocked+': missing policies use declared defaults and each explicit false veto remains effective',async()=>{
 const f=await fixture();await insert('tenant_account',{tenant_id:f.source.id,member_id:f.receiver.id,status:'active'});
 if(blocked!=='none'){
  const [module,side]=blocked.split('_'),tenant=side==='owner'?f.owner.id:f.source.id;
  await insert(module==='contacts'?'ct_directory_policy':'task_policy',{tenant_id:tenant,public_id:randomUUID(),external_allowed:false});
 }
 const row=await relation(f,'task_assignment');await relation(f,'task_assignment',f.receiver,f.source.id);
 await insert('task_assignment',{tenant_id:f.owner.id,public_id:randomUUID(),task_id:f.task.id,assignee_tenant_id:f.owner.id,assignee_member_id:f.ownerMember.id,completed_at:'2026-12-01 00:00:00'});
 const q=await queue(f,'task_assignment',row);events.length=0;
 const worker=new DslWorker(sql,'peer-policy-default-test',application.snapshot,application.runtime,e=>events.push(e));expect(await worker.runOnce()).toBe(true);expect(events).toEqual([expect.objectContaining({event:'completed',jobId:q.job.public_id})]);
 expect((await rows('task_item',f.task.id))[0]!.state).toBe(blocked==='none'?'open':'completed');expect((await rows('task_assignment',row.id))[0]!.revoked_at).not.toBeNull();
 recordLarkEvidence('database',{blocked,task:await rows('task_item',f.task.id),assignments:await db.admin`SELECT assignee_member_id,completed_at,revoked_at FROM feishu_admin.task_assignment WHERE task_id=${f.task.id}`});
},60000)

for (const order of ['before', 'after'] as const) for (const change of ['policy', 'member'] as const) it('LARK-OFFBOARD-PEER-LOCK-'+order+'-'+change+': waits for every assignee tenant before evaluating completion',async()=>{
 const early=order==='before'?await insert('tenant',{code:randomUUID(),name:'Third tenant before owner'}):undefined;
 const f=await fixture(),third=early??await insert('tenant',{code:randomUUID(),name:'Third tenant after source'});
 const assignee=await insert('member',{tenant_id:third.id,public_id:randomUUID(),display_name:'Remaining assignee',account_status:'active'});
 await insert('tenant_account',{tenant_id:third.id,member_id:assignee.id,status:'active'});
 for(const tenant of [f.owner.id,third.id]){await insert('ct_directory_policy',{tenant_id:tenant,public_id:randomUUID(),external_allowed:true});await insert('task_policy',{tenant_id:tenant,public_id:randomUUID(),external_allowed:true})}
 const row=await relation(f,'task_assignment');await relation(f,'task_assignment',assignee,third.id);
 await insert('task_assignment',{tenant_id:f.owner.id,public_id:randomUUID(),task_id:f.task.id,assignee_tenant_id:f.owner.id,assignee_member_id:f.ownerMember.id,completed_at:'2026-12-01 00:00:00'});
 const q=await queue(f,'task_assignment',row),mutator=await roleProbe();events.length=0;
 let planned=false,factsRead=false,settled=false;
 queryHook=async text=>{if(text.includes('read_offboarding_peer_lock_tenants'))planned=true;if(text.includes('read_task_assignment_facts'))factsRead=true};
 let running:Promise<boolean>|undefined;
 try{
  await mutator.context('tenant_id',third.id);await mutator.read('START TRANSACTION');await mutator.read('SELECT id FROM feishu_admin.tenant WHERE id=? FOR UPDATE',[third.id]);
  const worker=new DslWorker(sql,'peer-lock-test',application.snapshot,application.runtime,e=>events.push(e));running=worker.runOnce().finally(()=>{settled=true});
  await expect.poll(()=>planned,{timeout:10000}).toBe(true);await new Promise(resolve=>setTimeout(resolve,150));expect(settled).toBe(false);expect(factsRead).toBe(false);
  if(change==='policy')await mutator.read('UPDATE feishu_admin.ct_directory_policy SET external_allowed=false WHERE tenant_id=?',[third.id]);
  else await mutator.read("UPDATE feishu_admin.member SET account_status='disabled' WHERE id=?",[assignee.id]);
  await mutator.read('COMMIT');expect(await running).toBe(true);expect(events).toEqual([expect.objectContaining({event:'completed',jobId:q.job.public_id})]);expect(factsRead).toBe(true);
  expect((await rows('task_item',f.task.id))[0]!.state).toBe('completed');expect((await rows('task_assignment',row.id))[0]!.revoked_at).not.toBeNull();
  recordLarkEvidence('database',{order,change,tenantIds:[f.owner.id,f.source.id,third.id],task:await rows('task_item',f.task.id),assignment:await rows('task_assignment',row.id)});
 }finally{await mutator.read('ROLLBACK');await mutator.close();await running}
},60000)

it('LARK-OFFBOARD-PEER-LOCK-RACE: a changed planned tenant set rolls back and is recomputed on retry',async()=>{
 const f=await fixture(),third=await insert('tenant',{code:randomUUID(),name:'New assignment tenant'}),assignee=await insert('member',{tenant_id:third.id,public_id:randomUUID(),display_name:'New assignee',account_status:'active'});
 await insert('tenant_account',{tenant_id:third.id,member_id:assignee.id,status:'active'});
 for(const tenant of [f.owner.id,third.id]){await insert('ct_directory_policy',{tenant_id:tenant,public_id:randomUUID(),external_allowed:true});await insert('task_policy',{tenant_id:tenant,public_id:randomUUID(),external_allowed:true})}
 const row=await relation(f,'task_assignment'),q=await queue(f,'task_assignment',row);events.length=0;let changed=false;
 queryHook=async text=>{if(!changed&&text.includes('read_offboarding_peer_lock_tenants')){changed=true;await relation(f,'task_assignment',assignee,third.id)}};
 const worker=new DslWorker(sql,'peer-lock-race-test',application.snapshot,application.runtime,e=>events.push(e));expect(await worker.runOnce()).toBe(true);queryHook=undefined;expect(changed).toBe(true);
 expect(events[0]).toMatchObject({event:'failed',code:'VERSION_CONFLICT'});expect(await rows('task_assignment',row.id)).toEqual([row]);expect(await rows('task_item',f.task.id)).toEqual([f.task]);
 await db.admin`UPDATE feishu_admin.platform_job SET available_at=now() WHERE id=${q.job.id}`;events.length=0;expect(await worker.runOnce()).toBe(true);expect(events[0]).toMatchObject({event:'completed'});
 expect((await rows('task_assignment',row.id))[0]!.revoked_at).not.toBeNull();expect((await rows('task_item',f.task.id))[0]!.state).toBe('open');recordLarkEvidence('database',{raceRejected:true,assignment:await rows('task_assignment',row.id),task:await rows('task_item',f.task.id),job:await rows('platform_job',q.job.id)});
},60000)
for(const stale of ['generation','child','member'])it('LARK-OFFBOARD-PEER-PROOF-'+stale+': obsolete durable authorization cannot delete a foreign ACL',async()=>{
 const f=await fixture(),row=await relation(f,'doc_acl'),q=await queue(f,'doc_acl',row);events.length=0;
 if(stale==='generation')await db.admin`UPDATE feishu_admin.admin_job SET public_id=${randomUUID()} WHERE id=${q.parent.id}`;
 if(stale==='child')await db.admin`UPDATE feishu_admin.admin_job SET parameters=${db.admin.json({...q.parent.parameters,cursor:{...q.parent.parameters.cursor,job_id:randomUUID()}})} WHERE id=${q.parent.id}`;
 if(stale==='member')await db.admin`UPDATE feishu_admin.member SET employment_status='active' WHERE id=${f.sourceMember.id}`;
 const worker=new DslWorker(sql,'peer-proof-test',application.snapshot,application.runtime,e=>{events.push(e);recordLarkEvidence('worker',e)});expect(await worker.runOnce()).toBe(true);expect(events[0]).toMatchObject(stale==='member'?{event:'failed',code:'MEMBER_INACTIVE'}:{event:'completed'});expect(await rows('doc_acl',row.id)).toEqual([row]);expect(await db.admin`SELECT id FROM feishu_admin.audit_event WHERE object_key=${row.public_id}`).toEqual([]);recordLarkEvidence('database',{stale,unchanged:await rows('doc_acl',row.id),job:await rows('platform_job',q.job.id)})
})
it('LARK-OFFBOARD-PEER-LEASE: a replaced source claim rolls back foreign relation, resource revision, event and audit; recovery commits once',async()=>{
 const f=await fixture(),row=await relation(f,'doc_acl'),q=await queue(f,'doc_acl',row);events.length=0;let replaced=false;
 queryHook=async text=>{if(!replaced&&text.startsWith('DELETE')&&text.includes('doc_acl')){replaced=true;await db.admin`UPDATE feishu_admin.platform_job SET lease_token=${randomUUID()},lease_owner='replacement',lease_until=now()+interval '1 minute' WHERE id=${q.job.id}`}};
 const worker=new DslWorker(sql,'peer-lease-test',application.snapshot,application.runtime,e=>{events.push(e);recordLarkEvidence('worker',e)});expect(await worker.runOnce()).toBe(true);queryHook=undefined;expect(replaced).toBe(true);expect(events[0]).toMatchObject({event:'lease_lost'});expect(await rows('doc_acl',row.id)).toEqual([row]);expect(await rows('doc_resource',f.doc.id)).toEqual([f.doc]);expect(await rows('doc_space',f.space.id)).toEqual([f.space]);expect(await db.admin`SELECT id FROM feishu_admin.audit_event WHERE object_key=${row.public_id}`).toEqual([]);expect(await db.admin`SELECT id FROM feishu_admin.doc_event WHERE tenant_id=${f.owner.id}`).toEqual([]);
 await db.admin`UPDATE feishu_admin.platform_job SET lease_until=now()-interval '1 second' WHERE id=${q.job.id}`;expect(await worker.runOnce()).toBe(true);expect(events.at(-1)).toMatchObject({event:'completed'});expect(await rows('doc_acl',row.id)).toEqual([]);expect(await db.admin`SELECT id FROM feishu_admin.audit_event WHERE object_key=${row.public_id}`).toHaveLength(1);expect(await db.admin`SELECT id FROM feishu_admin.doc_event WHERE tenant_id=${f.owner.id}`).toHaveLength(1);recordLarkEvidence('database',{removed:row.public_id,job:await rows('platform_job',q.job.id),resource:await rows('doc_resource',f.doc.id)})
})

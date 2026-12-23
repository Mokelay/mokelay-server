import { readFile, readdir } from 'node:fs/promises'
import { expect, it } from 'vitest'
import { compileExecution } from 'mokelay-server-core/utils/orchestration-compiler'
import { parseApiJson } from 'mokelay-server-core/utils/orchestration-schema'
import { blockDefinitions } from 'mokelay-server-core/utils/blocks/index'
import { processorExecutors } from 'mokelay-server-core/utils/processors/index'
import { larkCapabilities } from '../../server/utils/lark/application'
const base = new URL('../../server/assets/lark/apis/fragment/', import.meta.url).pathname
export const definitions=new Map<string,any>()
for(const dir of [base])for(const name of await readdir(dir)){if(name.endsWith('.json')){const d=JSON.parse(await readFile(dir+'/'+name,'utf8'));definitions.set(d.uuid,d)}}
export const context={traceId:'calendar-offboarding-internal',entrypoint:'worker' as const,principal:{tenantId:'1'},databaseScope:{worker:true},job:{kind:'organization.offboarding',publicId:'00000000-0000-4000-8000-000000000001',owner:'test-worker',token:'test-lease',attempt:1,phase:'commit' as const}}
export const options={limits:{maxItems:512,maxSteps:100000,maxDepth:24},resolveCapabilities:larkCapabilities,publicConfig:{runtimeTzdbVersion:process.versions.tz},loadApiJson:async(uuid:string)=>{if(!definitions.has(uuid))throw new Error('Missing '+uuid);return definitions.get(uuid)},context}
it('Calendar internal handler compiles its complete graph using actual host grants and contracts',async()=>{
 for(const [uuid, definition] of definitions) if(uuid.startsWith('calendar__')) parseApiJson(uuid,definition)
 const compiled=await compileExecution(parseApiJson('calendar__offboarding_batch',definitions.get('calendar__offboarding_batch')),options.loadApiJson,blockDefinitions,new Set(Object.keys(processorExecutors)),options,context)
 expect(compiled.apis.size).toBeGreaterThan(20)
})
import { randomUUID } from 'node:crypto'
import { beforeAll,afterAll } from 'vitest'
import { createLarkMysqlTestDatabase } from '../helpers/lark-mysql'
import { closeDatasourceConnection } from 'mokelay-server-core/utils/db'
import { executeFragmentCommand } from 'mokelay-server-core/utils/orchestration'
import { createExecutionContext } from 'mokelay-server-core/utils/execution-context'
let db:Awaited<ReturnType<typeof createLarkMysqlTestDatabase>>
beforeAll(async()=>{db=await createLarkMysqlTestDatabase();await closeDatasourceConnection('Lark');process.env.Lark_DATABASE_URL=db.workerUrl},120000)
afterAll(async()=>{await db?.close()})
const T=(path:string)=>({template:'{{'+path+'}}'})
const wrapper={schemaVersion:2,module:'organization',uuid:'organization__test_calendar_offboarding',fragment:true,params:['parties','cursor'],transaction:{datasource:'Lark',isolationLevel:'read committed',retries:0},blocks:[{uuid:'starter',nextBlock:'lock'},{uuid:'lock',functionName:'executeFragment',inputs:{fragmentUuid:'organization__lock_security_change',params:{tenant_id:T('identity.tenantId')}},outputs:['result'],nextBlock:'batch'},{uuid:'batch',functionName:'executeFragment',inputs:{fragmentUuid:'calendar__offboarding_batch',params:{parties:T('params.parties'),cursor:T('params.cursor')}},outputs:['result'],nextBlock:null}],response:T('blocks.batch.outputs.result')};definitions.set(wrapper.uuid,wrapper)
async function run(uuid:string,tenant:string,params:any){return (await executeFragmentCommand({fragmentUuid:uuid,params},{...options,context:createExecutionContext({...context,principal:{tenantId:tenant}})})).data as any}
async function fixture(){
 const[t]=await db.admin`INSERT INTO feishu_admin.tenant(code,name) VALUES(${randomUUID()},'Calendar offboarding') RETURNING id`;const ids=[] as string[];
 for(const name of ['source','receiver','initiator']){const[m]=await db.admin`INSERT INTO feishu_admin.member(tenant_id,public_id,display_name,account_status,employment_status) VALUES(${t!.id},${randomUUID()},${name},'active','active') RETURNING id`;ids.push(m!.id as string)}
 const[cal]=await db.admin`INSERT INTO feishu_admin.cal_calendar(tenant_id,public_id,owner_tenant_id,owner_member_id,kind,name,timezone) VALUES(${t!.id},${randomUUID()},${t!.id},${ids[0]},'primary','Source calendar','America/New_York') RETURNING id,public_id`;
 const[other]=await db.admin`INSERT INTO feishu_admin.cal_calendar(tenant_id,public_id,owner_tenant_id,owner_member_id,kind,name,timezone) VALUES(${t!.id},${randomUUID()},${t!.id},${ids[1]},'primary','Receiver calendar','UTC') RETURNING id,public_id`;
 return{tenant:String(t!.id),source:ids[0]!,receiver:ids[1]!,actor:ids[2]!,calendar:cal!,receiverCalendar:other!,parties:{offboarding_id:randomUUID(),transfer_id:'1',from_member_id:ids[0],to_member_id:ids[1],actor_member_id:ids[2]}}
}
type F=Awaited<ReturnType<typeof fixture>>
async function event(f:F,start='2030-01-01T10:00:00Z',end='2030-01-01T11:00:00Z',title='Future meeting'){
 const[e]=await db.admin`INSERT INTO feishu_admin.cal_event(tenant_id,public_id,calendar_id,organizer_tenant_id,organizer_member_id,title,description_ast,time_kind,timezone,start_at,end_at) VALUES(${f.tenant},${randomUUID()},${f.calendar.id},${f.tenant},${f.source},${title},${db.admin.json({})},'timed','America/New_York',${new Date(start)},${new Date(end)}) RETURNING *`;
 for(const member of [f.source,f.receiver])await db.admin`INSERT INTO feishu_admin.cal_attendee(tenant_id,public_id,event_id,attendee_tenant_id,attendee_member_id,response) VALUES(${f.tenant},${randomUUID()},${e!.id},${f.tenant},${member},'accepted')`;
 return e!
}
async function series(f:F,e:any,anchor:string,count:number|null=null,by:any={}){await db.admin`INSERT INTO feishu_admin.cal_recurrence(tenant_id,public_id,event_id,frequency,anchor_local,timezone,tzdb_version,by_rule,occurrence_count,duration_seconds) VALUES(${f.tenant},${randomUUID()},${e.id},'daily',${anchor},'America/New_York',${process.versions.tz!},${by},${count},3600)`}
async function exception(f:F,e:any,key:string,patch:any){
 const time=patch.time??e;
 await db.admin`INSERT INTO feishu_admin.cal_occurrence(tenant_id,public_id,event_id,original_key,time_kind,timezone,start_at,end_at,state,snapshot_title,materialized_at) VALUES(${f.tenant},${randomUUID()},${e.id},${key},'timed',${time.timezone},${new Date(time.start_at)},${new Date(time.end_at)},${patch.state??'active'},${e.title},${new Date()})`;
 await db.admin`INSERT INTO feishu_admin.cal_exception(tenant_id,public_id,event_id,original_key,patch) VALUES(${f.tenant},${randomUUID()},${e.id},${key},${patch})`;
}
async function complete(f:F,max=100){let cursor:any={phase:'calendars'},result:any;const cursors=[];for(let n=0;n<max;n++){result=await run(wrapper.uuid,f.tenant,{parties:f.parties,cursor});cursors.push(result.cursor);if(result.done)return cursors;cursor=result.cursor}throw new Error('Calendar did not converge '+JSON.stringify(cursor))}
it('MYSQL-OFFBOARD-CAL-001: restricted Worker switches future organizers, preserves historical rows and receiver primary calendar',async()=>{
 const f=await fixture(),foreign=await fixture(),future=await event(f),past=await event(f,'2000-01-01T10:00:00Z','2000-01-01T11:00:00Z','History'),other=await event(foreign);const before=await db.admin`SELECT * FROM feishu_admin.cal_event WHERE id=${past.id}`;
 await complete(f);
 expect(await db.admin`SELECT owner_member_id,kind,acl_version FROM feishu_admin.cal_calendar WHERE id=${f.calendar.id}`).toEqual([{owner_member_id:f.receiver,kind:'shared',acl_version:'2'}]);expect(await db.admin`SELECT owner_member_id,kind FROM feishu_admin.cal_calendar WHERE id=${f.receiverCalendar.id}`).toEqual([{owner_member_id:f.receiver,kind:'primary'}]);
 expect(await db.admin`SELECT organizer_member_id,row_version FROM feishu_admin.cal_event WHERE id=${future.id}`).toEqual([{organizer_member_id:f.receiver,row_version:'2'}]);expect(await db.admin`SELECT * FROM feishu_admin.cal_event WHERE id=${past.id}`).toEqual(before);expect(await db.admin`SELECT organizer_member_id,row_version FROM feishu_admin.cal_event WHERE id=${other.id}`).toEqual([{organizer_member_id:foreign.source,row_version:'1'}]);
 const attendees=await db.admin`SELECT attendee_member_id,response,left_at FROM feishu_admin.cal_attendee WHERE event_id=${future.id} ORDER BY attendee_member_id`;expect(attendees).toHaveLength(2);expect(attendees[0]).toMatchObject({attendee_member_id:f.source,response:'left'});expect(attendees[0]!.left_at).not.toBeNull();expect(attendees[1]).toEqual({attendee_member_id:f.receiver,response:'accepted',left_at:null});expect(await db.admin`SELECT kind,state,recipient_member_id FROM feishu_admin.cal_notification WHERE tenant_id=${f.tenant}`).toEqual([{kind:'change',state:'pending',recipient_member_id:f.receiver}]);
 const activities=await db.admin`SELECT actor_member_id,action,changes FROM feishu_admin.cal_activity WHERE tenant_id=${f.tenant} ORDER BY id`;expect(activities.map(x=>x.action)).toEqual(['calendar.owner.transferred','event.organizer.transferred']);expect(activities.every(x=>x.actor_member_id===f.actor&&x.changes.executed_by==='worker')).toBe(true);expect(await db.admin`SELECT id FROM feishu_admin.outbox_event WHERE tenant_id=${f.tenant}`).toHaveLength(2)
})
it('MYSQL-OFFBOARD-CAL-002: future series and moved past exceptions transfer; exhausted/cancelled series retain owners',async()=>{
 const f=await fixture(),ongoing=await event(f,'2026-01-01T07:30:00Z','2026-01-01T08:30:00Z','Ongoing');await series(f,ongoing,'2026-01-01T02:30');
 const exhausted=await event(f,'2000-01-01T07:30:00Z','2000-01-01T08:30:00Z','Exhausted');await series(f,exhausted,'2000-01-01T02:30',2);
 const moved=await event(f,'2000-01-01T07:30:00Z','2000-01-01T08:30:00Z','Moved exception');await series(f,moved,'2000-01-01T02:30',2);await exception(f,moved,'2000-01-01T02:30',{time:{kind:'timed',timezone:'America/New_York',start_at:'2030-01-01T10:00:00Z',end_at:'2030-01-01T11:00:00Z'}});
 const cancelled=await event(f,'2030-01-01T07:30:00Z','2030-01-01T08:30:00Z','Cancelled instances');await series(f,cancelled,'2030-01-01T02:30',2);for(const key of ['2030-01-01T02:30','2030-01-02T02:30'])await exception(f,cancelled,key,{state:'cancelled'});
 const historical=await db.admin`SELECT * FROM feishu_admin.cal_occurrence WHERE tenant_id=${f.tenant} ORDER BY id`;const cursors=await complete(f);expect(cursors.some(c=>c.probe?.recurrence?.period>=256)).toBe(true);expect(await db.admin`SELECT title,organizer_member_id FROM feishu_admin.cal_event WHERE tenant_id=${f.tenant} ORDER BY id`).toEqual([{title:'Ongoing',organizer_member_id:f.receiver},{title:'Exhausted',organizer_member_id:f.source},{title:'Moved exception',organizer_member_id:f.receiver},{title:'Cancelled instances',organizer_member_id:f.source}]);expect(await db.admin`SELECT * FROM feishu_admin.cal_occurrence WHERE tenant_id=${f.tenant} ORDER BY id`).toEqual(historical);expect(await db.admin`SELECT id FROM feishu_admin.cal_exception WHERE tenant_id=${f.tenant}`).toHaveLength(3)
})
import { sql } from 'drizzle-orm'
import { executeDatasourceTransaction } from 'mokelay-server-core/utils/db'
async function room(f:F){const[r]=await db.admin`INSERT INTO feishu_admin.cal_room(tenant_id,public_id,code,name,building,floor,capacity,equipment,timezone,opening_hours,allowed_members) VALUES(${f.tenant},${randomUUID()},${randomUUID()},'Room','A','1',10,${db.admin.json([])},'America/New_York',${db.admin.json({})},${db.admin.json([])}) RETURNING *`;return r!}
async function booking(f:F,e:any,r:any,start:string,state='confirmed'){
 const at=new Date(start),end=new Date(at.getTime()+3600000),key=start.slice(0,16);const[o]=await db.admin`INSERT INTO feishu_admin.cal_occurrence(tenant_id,public_id,event_id,original_key,time_kind,timezone,start_at,end_at,snapshot_title,materialized_at) VALUES(${f.tenant},${randomUUID()},${e.id},${key},'timed','America/New_York',${at},${end},${e.title},${new Date()}) RETURNING *`;
 const[b]=await db.admin`INSERT INTO feishu_admin.cal_booking(tenant_id,public_id,room_id,occurrence_id,start_at,end_at,state,schedule_version,attempt_key,decided_at) VALUES(${f.tenant},${randomUUID()},${r.id},${o!.id},${at},${end},${state},1,${randomUUID()},${new Date()}) RETURNING *`;return{occurrence:o!,booking:b!}
}
it('MYSQL-OFFBOARD-CAL-003: release only future confirmed/pending bookings under room locks and stop renewals',async()=>{
 const f=await fixture(),e=await event(f),r=await room(f),future=await booking(f,e,r,'2030-01-01T10:00:00Z'),pending=await booking(f,e,r,'2030-01-02T10:00:00Z','pending_approval'),history=await booking(f,e,r,'2000-01-01T10:00:00Z'),rejected=await booking(f,e,r,'2030-01-03T10:00:00Z','rejected');
 await db.admin`INSERT INTO feishu_admin.cal_room_request(tenant_id,public_id,event_id,room_id) VALUES(${f.tenant},${randomUUID()},${e.id},${r.id})`;
 const rowsBefore=await db.admin`SELECT * FROM feishu_admin.cal_booking WHERE id IN (${history.booking.id},${rejected.booking.id}) ORDER BY id`,occurrencesBefore=await db.admin`SELECT * FROM feishu_admin.cal_occurrence WHERE tenant_id=${f.tenant} ORDER BY id`;
 await complete(f);
 expect(await db.admin`SELECT state,failure_code,row_version FROM feishu_admin.cal_booking WHERE id IN (${future.booking.id},${pending.booking.id}) ORDER BY id`).toEqual([{state:'released',failure_code:'OFFBOARDING_RELEASED',row_version:'2'},{state:'released',failure_code:'OFFBOARDING_RELEASED',row_version:'2'}]);expect(await db.admin`SELECT * FROM feishu_admin.cal_booking WHERE id IN (${history.booking.id},${rejected.booking.id}) ORDER BY id`).toEqual(rowsBefore);expect(await db.admin`SELECT * FROM feishu_admin.cal_occurrence WHERE tenant_id=${f.tenant} ORDER BY id`).toEqual(occurrencesBefore);expect(await db.admin`SELECT * FROM feishu_admin.cal_room WHERE id=${r.id}`).toEqual([r]);
 const[request]=await db.admin`SELECT stopped_at,row_version FROM feishu_admin.cal_room_request WHERE event_id=${e.id}`;expect(request!.stopped_at).not.toBeNull();expect(request!.row_version).toBe('2');expect(await db.admin`SELECT id FROM feishu_admin.cal_activity WHERE tenant_id=${f.tenant} AND action='booking.offboarding.released'`).toHaveLength(2)
})
it('MYSQL-OFFBOARD-CAL-004: actual Worker grants permit row locks but reject room mutation, policy edits and credential secret reads',async()=>{
 const f=await fixture(),r=await room(f),ctx=createExecutionContext({...context,principal:{tenantId:f.tenant}}),opts={context:ctx,rls:true};
 const locked=await executeDatasourceTransaction('Lark',q=>q(sql`SELECT id FROM cal_room WHERE id=${r.id} FOR UPDATE`),opts);expect(locked.rows).toEqual([{id:r.id}]);
 await expect(executeDatasourceTransaction('Lark',q=>q(sql`UPDATE cal_room SET id=id WHERE id=${r.id}`),opts)).rejects.toMatchObject({code:'ER_SIGNAL_EXCEPTION'});
 await expect(executeDatasourceTransaction('Lark',q=>q(sql`UPDATE cal_calendar SET internal_visibility='reader' WHERE id=${f.calendar.id}`),opts)).rejects.toMatchObject({code:'ER_COLUMNACCESS_DENIED_ERROR'});
 await expect(executeDatasourceTransaction('Lark',q=>q(sql`SELECT verifier FROM tenant_account_credential LIMIT 1`),opts)).rejects.toMatchObject({code:'ER_COLUMNACCESS_DENIED_ERROR'});
 expect(await db.admin`SELECT * FROM feishu_admin.cal_room WHERE id=${r.id}`).toEqual([r])
})
it('MYSQL-OFFBOARD-CAL-005: MySQL civil dates keep local-day boundaries and timezone revision mismatch fails without effects',async()=>{
 const f=await fixture();const[e]=await db.admin`INSERT INTO feishu_admin.cal_event(tenant_id,public_id,calendar_id,organizer_tenant_id,organizer_member_id,title,description_ast,time_kind,timezone,start_date,end_date) VALUES(${f.tenant},${randomUUID()},${f.calendar.id},${f.tenant},${f.source},'Local-day boundary',${db.admin.json({})},'all_day','America/Los_Angeles','2026-12-02','2026-12-03') RETURNING *`;
 const row=(await executeDatasourceTransaction('Lark',q=>q(sql`SELECT * FROM cal_event WHERE id=${e!.id}`),{context:createExecutionContext({...context,principal:{tenantId:f.tenant}}),rls:true})).rows[0]!;expect(row.start_date).toBe('2026-12-02');expect(row.end_date).toBe('2026-12-03');
 expect(await run('calendar__offboarding_event_probe',f.tenant,{event:row,at:'2026-12-03T00:30:00Z',cursor:{phase:'exceptions'}})).toMatchObject({future:true,finished:true});expect(await run('calendar__offboarding_event_probe',f.tenant,{event:row,at:'2026-12-03T08:00:00Z',cursor:{phase:'exceptions'}})).toMatchObject({future:false,finished:true});
 const timed=await event(f);await series(f,timed,'2030-01-01T02:30',2);await db.admin`UPDATE feishu_admin.cal_recurrence SET tzdb_version='unavailable-version' WHERE event_id=${timed.id}`;const before=await db.admin`SELECT * FROM feishu_admin.cal_event WHERE id=${timed.id}`;
 const runtimeRow=(await executeDatasourceTransaction('Lark',q=>q(sql`SELECT * FROM cal_event WHERE id=${timed.id}`),{context:createExecutionContext({...context,principal:{tenantId:f.tenant}}),rls:true})).rows[0]!;
 await expect(run('calendar__offboarding_event_probe',f.tenant,{event:runtimeRow,at:'2026-12-03T08:00:00Z',cursor:{phase:'recurrence',recurrence:null}})).rejects.toMatchObject({data:{code:'TIMEZONE_DATA_UNAVAILABLE'}});expect(await db.admin`SELECT * FROM feishu_admin.cal_event WHERE id=${timed.id}`).toEqual(before);expect(await db.admin`SELECT id FROM feishu_admin.cal_activity WHERE tenant_id=${f.tenant}`).toHaveLength(0)
})
it('MYSQL-OFFBOARD-CAL-006: more than one batch converges and revokes exactly source grants/subscriptions/pending notices',async()=>{
 const f=await fixture();let calendarIds=[f.calendar.id];for(let i=0;i<104;i++){const[c]=await db.admin`INSERT INTO feishu_admin.cal_calendar(tenant_id,public_id,owner_tenant_id,owner_member_id,kind,name,timezone) VALUES(${f.tenant},${randomUUID()},${f.tenant},${f.source},'shared',${'Calendar '+i},'UTC') RETURNING id`;calendarIds.push(c!.id)}
 for(const id of calendarIds){await db.admin`INSERT INTO feishu_admin.cal_grant(tenant_id,public_id,calendar_id,subject_tenant_id,subject_member_id,role,grantor_tenant_id,grantor_member_id) VALUES(${f.tenant},${randomUUID()},${id},${f.tenant},${f.source},'reader',${f.tenant},${f.actor})`;await db.admin`INSERT INTO feishu_admin.cal_subscription(tenant_id,public_id,calendar_id,subscriber_tenant_id,subscriber_member_id) VALUES(${f.tenant},${randomUUID()},${id},${f.tenant},${f.source})`;await db.admin`INSERT INTO feishu_admin.cal_notification(tenant_id,public_id,recipient_tenant_id,recipient_member_id,event_key,kind,calendar_id) VALUES(${f.tenant},${randomUUID()},${f.tenant},${f.source},${randomUUID()},'sharing',${id})`}
 const[sent]=await db.admin`INSERT INTO feishu_admin.cal_notification(tenant_id,public_id,recipient_tenant_id,recipient_member_id,event_key,kind,calendar_id,state) VALUES(${f.tenant},${randomUUID()},${f.tenant},${f.source},${randomUUID()},'sharing',${f.calendar.id},'sent') RETURNING *`;
 const cursors=await complete(f);expect(cursors.filter(c=>c.phase==='calendars')).toHaveLength(1);expect(cursors.filter(c=>c.phase==='grants')).toHaveLength(2);expect(cursors.filter(c=>c.phase==='subscriptions')).toHaveLength(2);
 const grants=await db.admin`SELECT revoked_at,row_version FROM feishu_admin.cal_grant WHERE tenant_id=${f.tenant}`;expect(grants).toHaveLength(105);expect(grants.every(x=>x.revoked_at!==null&&x.row_version==='2')).toBe(true);
 const subs=await db.admin`SELECT subscriber_member_id,unsubscribed_at,row_version FROM feishu_admin.cal_subscription WHERE tenant_id=${f.tenant}`;expect(subs.filter(x=>x.subscriber_member_id===f.source&&x.unsubscribed_at!==null&&x.row_version==='2')).toHaveLength(105);expect(subs.filter(x=>x.subscriber_member_id===f.receiver&&x.unsubscribed_at===null&&x.row_version==='1')).toHaveLength(105);
 expect(await db.admin`SELECT id FROM feishu_admin.cal_notification WHERE tenant_id=${f.tenant} AND state='cancelled' AND row_version=2`).toHaveLength(105);expect(await db.admin`SELECT * FROM feishu_admin.cal_notification WHERE id=${sent!.id}`).toEqual([sent]);expect(await db.admin`SELECT id FROM feishu_admin.cal_calendar WHERE tenant_id=${f.tenant} AND owner_member_id=${f.source}`).toHaveLength(0)
},60000)
it('MYSQL-OFFBOARD-CAL-007: failed activity insertion rolls back organizer, attendee and outbox effects together',async()=>{
 const f=await fixture(),e=await event(f),before=await db.admin`SELECT * FROM feishu_admin.cal_event WHERE id=${e.id}`,people=await db.admin`SELECT * FROM feishu_admin.cal_attendee WHERE event_id=${e.id} ORDER BY id`;
 await db.admin.unsafe("CREATE FUNCTION feishu_admin.qa_calendar_activity_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.action='event.organizer.transferred' THEN RAISE EXCEPTION 'TEST_CALENDAR_ACTIVITY_FAILURE'; END IF; RETURN NEW; END $$; CREATE TRIGGER qa_calendar_activity_failure BEFORE INSERT ON feishu_admin.cal_activity FOR EACH ROW EXECUTE FUNCTION feishu_admin.qa_calendar_activity_failure()");
 try{await expect(run(wrapper.uuid,f.tenant,{parties:f.parties,cursor:{phase:'events',after_id:null}})).rejects.toBeDefined()}finally{await db.admin.unsafe('DROP TRIGGER qa_calendar_activity_failure ON feishu_admin.cal_activity; DROP FUNCTION feishu_admin.qa_calendar_activity_failure()')}
 expect(await db.admin`SELECT * FROM feishu_admin.cal_event WHERE id=${e.id}`).toEqual(before);expect(await db.admin`SELECT * FROM feishu_admin.cal_attendee WHERE event_id=${e.id} ORDER BY id`).toEqual(people);expect(await db.admin`SELECT id FROM feishu_admin.cal_activity WHERE tenant_id=${f.tenant}`).toHaveLength(0);expect(await db.admin`SELECT id FROM feishu_admin.outbox_event WHERE tenant_id=${f.tenant}`).toHaveLength(0);
 const result=await run(wrapper.uuid,f.tenant,{parties:f.parties,cursor:{phase:'events',after_id:null}});expect(result.cursor.phase).toBe('bookings');expect(await db.admin`SELECT organizer_member_id,row_version FROM feishu_admin.cal_event WHERE id=${e.id}`).toEqual([{organizer_member_id:f.receiver,row_version:'2'}]);expect(await db.admin`SELECT id FROM feishu_admin.cal_activity WHERE tenant_id=${f.tenant}`).toHaveLength(1);expect(await db.admin`SELECT id FROM feishu_admin.outbox_event WHERE tenant_id=${f.tenant}`).toHaveLength(1)
})
it('MYSQL-OFFBOARD-CAL-008: changed event revisions discard an obsolete recurrence cursor before continuing',async()=>{
 const f=await fixture(),e=await event(f,'1900-01-01T07:30:00Z','1900-01-01T08:30:00Z','Long series');await series(f,e,'1900-01-01T02:30');
 let result=await run(wrapper.uuid,f.tenant,{parties:f.parties,cursor:{phase:'events',after_id:null}});result=await run(wrapper.uuid,f.tenant,{parties:f.parties,cursor:result.cursor});expect(result.cursor.probe.recurrence.period).toBe(256);
 await db.admin`UPDATE feishu_admin.cal_event SET row_version=row_version+1,title='Changed during handoff' WHERE id=${e.id}`;
 const changed=await run(wrapper.uuid,f.tenant,{parties:f.parties,cursor:result.cursor});expect(changed.cursor).toMatchObject({phase:'events',event_id:e.id,version:'2',probe:{phase:'recurrence',recurrence:null}});expect(await db.admin`SELECT organizer_member_id,row_version FROM feishu_admin.cal_event WHERE id=${e.id}`).toEqual([{organizer_member_id:f.source,row_version:'2'}])
})
it('MYSQL-OFFBOARD-CAL-009: canonical Docs and Organization triggers advance exact versions and stale CAS writes affect no rows',async()=>{
 const f=await fixture(),ctx=createExecutionContext({...context,principal:{tenantId:f.tenant}}),opts={context:ctx,rls:true};
 const[space]=await db.admin`INSERT INTO feishu_admin.doc_space(tenant_id,public_id,kind,name,owner_member_id,row_version,updated_at) VALUES(${f.tenant},${randomUUID()},'shared','Handoff versions',${f.source},${'9007199254740992'},${new Date('2000-01-01T00:00:00Z')}) RETURNING *`;
 await executeDatasourceTransaction('Lark',q=>q(sql`UPDATE doc_space SET owner_member_id=${f.receiver} WHERE id=${space!.id} AND row_version=${'9007199254740992'}`),opts);
 const[result]=await db.admin`SELECT owner_member_id,row_version,updated_at FROM feishu_admin.doc_space WHERE id=${space!.id}`;expect(result).toMatchObject({owner_member_id:f.receiver,row_version:'9007199254740993'});expect(new Date(result!.updated_at as string).getUTCFullYear()).toBeGreaterThan(2000);
 const[offboard]=await db.admin`INSERT INTO feishu_admin.org_offboarding(tenant_id,public_id,member_id,receiver_member_id,initiated_by_id) VALUES(${f.tenant},${randomUUID()},${f.source},${f.receiver},${f.actor}) RETURNING id`;
 await executeDatasourceTransaction('Lark',q=>q(sql`UPDATE org_offboarding SET docs_state='completed' WHERE id=${offboard!.id} AND row_version=1`),opts);const stale=await executeDatasourceTransaction('Lark',q=>q(sql`UPDATE org_offboarding SET docs_state='failed' WHERE id=${offboard!.id} AND row_version=1`),opts);expect(stale.affectedRows).toBe(0);expect(await db.admin`SELECT docs_state,row_version FROM feishu_admin.org_offboarding WHERE id=${offboard!.id}`).toEqual([{docs_state:'completed',row_version:'2'}]);
 const before=await db.admin`SELECT * FROM feishu_admin.doc_space WHERE id=${space!.id}`;await expect(executeDatasourceTransaction('Lark',async q=>{await q(sql`UPDATE doc_space SET owner_member_id=${f.source} WHERE id=${space!.id}`);throw new Error('Rollback candidate')},opts)).rejects.toThrow('Rollback candidate');expect(await db.admin`SELECT * FROM feishu_admin.doc_space WHERE id=${space!.id}`).toEqual(before)
})
it('MYSQL-OFFBOARD-CAL-010: Worker may advance Docs event head but cannot modify sharing policies',async()=>{
 const f=await fixture(),ctx=createExecutionContext({...context,principal:{tenantId:f.tenant}}),opts={context:ctx,rls:true};await db.admin`INSERT INTO feishu_admin.doc_policy(tenant_id,public_id,event_head) VALUES(${f.tenant},${randomUUID()},${'9007199254740992'})`;
 await executeDatasourceTransaction('Lark',q=>q(sql`UPDATE doc_policy SET event_head=event_head+1 WHERE tenant_id=${f.tenant}`),opts);expect(await db.admin`SELECT event_head,row_version FROM feishu_admin.doc_policy WHERE tenant_id=${f.tenant}`).toEqual([{event_head:'9007199254740993',row_version:'2'}]);
 const before=await db.admin`SELECT * FROM feishu_admin.doc_policy WHERE tenant_id=${f.tenant}`;await expect(executeDatasourceTransaction('Lark',q=>q(sql`UPDATE doc_policy SET external_allowed=false WHERE tenant_id=${f.tenant}`),opts)).rejects.toMatchObject({code:'ER_COLUMNACCESS_DENIED_ERROR'});expect(await db.admin`SELECT * FROM feishu_admin.doc_policy WHERE tenant_id=${f.tenant}`).toEqual(before)
})
it('MYSQL-OFFBOARD-CAL-011: a changed organizer between batches prevents releasing another owner’s bookings', async () => {
  const f = await fixture(), e = await event(f), r = await room(f)
  const reserved = await booking(f, e, r, '2030-01-01T10:00:00Z')
  await db.admin`UPDATE feishu_admin.cal_event SET organizer_member_id=${f.actor},row_version=row_version+1 WHERE id=${e.id}`
  const before = await db.admin`SELECT * FROM feishu_admin.cal_booking WHERE id=${reserved.booking.id}`
  await expect(run(wrapper.uuid, f.tenant, {
    parties: f.parties, cursor: { phase: 'bookings', event_id: e.id },
  })).rejects.toMatchObject({ data: { code: 'VERSION_CONFLICT' } })
  expect(await db.admin`SELECT * FROM feishu_admin.cal_booking WHERE id=${reserved.booking.id}`).toEqual(before)
  expect(await db.admin`SELECT id FROM feishu_admin.cal_activity WHERE tenant_id=${f.tenant}`).toHaveLength(0)
})

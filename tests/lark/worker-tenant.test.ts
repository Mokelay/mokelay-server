import { randomUUID } from 'node:crypto'
import { beforeAll, afterAll, afterEach, expect, it } from 'vitest'
import { assetDigest, loadApplicationRelease } from 'mokelay-server-core/utils/application-release'
import type { OrchestrationHandlerOptions } from 'mokelay-server-core/utils/orchestration-schema'
import { createLarkTestDatabase } from '../helpers/lark-postgres'
import { recordLarkEvidence } from '../helpers/lark-evidence'
import { DslWorker, openWorkerDatabase, type WorkerDatabase } from '../../server/utils/lark/worker'
let db:Awaited<ReturnType<typeof createLarkTestDatabase>>,sql:WorkerDatabase,queryHook:((text:string)=>Promise<void>)|undefined
beforeAll(async()=>{db=await createLarkTestDatabase();sql=await openWorkerDatabase(db.workerUrl,1);if(db.dialect==='mysql'){const database=sql as any,transaction=database.transaction.bind(database);database.transaction=(run:any,isolation:any)=>transaction(async(tx:any)=>{const query=tx.query.bind(tx);tx.query=async(text:string,...args:any[])=>{const result=await query(text,...args);await queryHook?.(text);return result};return run(tx)},isolation)}},120000)
afterAll(async()=>{if(sql)await sql.end();if(db)await db.close()})
afterEach(async()=>{queryHook=undefined;recordLarkEvidence('database',{effects:await db.admin`SELECT tenant_id,actor_member_id,object_key,changes FROM feishu_admin.audit_event WHERE action='test.worker.tenant' ORDER BY id`,jobs:await db.admin`SELECT tenant_id,public_id,state,attempts,last_error_code FROM feishu_admin.platform_job ORDER BY id`,receipts:await db.admin`SELECT consumer,source_event_id FROM feishu_admin.platform_consumer_receipt ORDER BY id`})})
const e=(path:string)=>({template:'{{'+path+'}}'}),eq=(fieldName:string,fieldValue:unknown)=>({group:false,fieldName,fieldValue,conditionType:'EQ'})
async function fixture(options:{extra?:Record<string,unknown>,inactive?:boolean}={}){
 const key=randomUUID(),jobId=randomUUID(),kind='test.'+key;
 const [source]=await db.admin`INSERT INTO feishu_admin.tenant(code,name) VALUES(${randomUUID()},'Source tenant') RETURNING id`;
 const [owner]=await db.admin`INSERT INTO feishu_admin.tenant(code,name) VALUES(${randomUUID()},'Resource owner tenant') RETURNING id`;
 const [actor]=await db.admin`INSERT INTO feishu_admin.member(tenant_id,public_id,display_name) VALUES(${source!.id},${randomUUID()},'Requester') RETURNING id`;
 const [parent]=await db.admin`INSERT INTO feishu_admin.admin_job(tenant_id,kind,requested_by_id,idempotency_key,parameters) VALUES(${source!.id},'transfer',${actor!.id},${key},${db.admin.json({tenantId:String(owner!.id),childId:jobId,key})}) RETURNING public_id`;
 const transaction={datasource:'Lark',isolationLevel:'read committed',retries:0};
 const route={schemaVersion:2,uuid:'organization__test_tenant_route',module:'organization',fragment:true,params:['payload'],transaction,blocks:[
  {uuid:'starter',nextBlock:'parent'},
  {uuid:'parent',functionName:'read',inputs:{datasource:'Lark',table:'feishu_admin.admin_job',fields:['parameters'],conditions:[eq('public_id',e('params.payload.parent_id')),eq('tenant_id',e('identity.tenantId'))]},outputs:['data'],nextBlock:'claim'},
  {uuid:'claim',functionName:'assert',inputs:{condition:{...e('blocks.parent.outputs.data.parameters.childId'),processors:[{processor:'compare',param:{operator:'eq',value:e('job.publicId')}}]},code:'RUNTIME_CAPABILITY_DENIED',message:'The child job does not match its durable authorization.',statusCode:403},nextBlock:null},
 ],response:{tenantId:options.inactive?null:e('blocks.parent.outputs.data.parameters.tenantId'),scope:{key:e('blocks.parent.outputs.data.parameters.key'),injectedMemberId:'999999'},...options.extra}};
 const commit={schemaVersion:2,uuid:'organization__test_tenant_commit',module:'organization',fragment:true,params:['payload','scope'],transaction,blocks:[
  {uuid:'starter',nextBlock:'owner'},
  {uuid:'owner',functionName:'read',inputs:{datasource:'Lark',table:'feishu_admin.tenant',fields:['id'],conditions:[eq('id',e('identity.tenantId'))]},outputs:['data'],nextBlock:'source'},
  {uuid:'source',functionName:'read',inputs:{datasource:'Lark',table:'feishu_admin.admin_job',fields:['id'],conditions:[eq('public_id',e('params.payload.parent_id'))]},outputs:['data'],nextBlock:'observe'},
  {uuid:'observe',functionName:'inspectIdentity',inputs:{owner:e('blocks.owner.outputs.data.id'),source:e('blocks.source.outputs.data')},nextBlock:'write'},
  {uuid:'write',functionName:'create',inputs:{datasource:'Lark',table:'feishu_admin.audit_event',idField:'id',fields:{public_id:e('params.scope.key'),tenant_id:e('identity.tenantId'),actor_member_id:null,action:'test.worker.tenant',object_type:'job',object_key:e('params.scope.key'),request_id:e('traceId'),outcome:'success',changes:{executed:true}}},nextBlock:null},
 ],response:{job:{state:'success'}}};
 let observed=0;
 const runtime:OrchestrationHandlerOptions={workerTenantPolicies:{'test.peer':{module:'organization',kind,fragmentUuid:route.uuid,commandFragmentUuid:commit.uuid}},resolveCapabilities:()=>({blocks:['read','assert','create','inspectIdentity'],modules:['organization'],datasources:{Lark:{read:['feishu_admin.admin_job','feishu_admin.tenant'],write:['feishu_admin.audit_event']}}}),blockDefinitions:{inspectIdentity:{effect:'pure',allowedOutputs:[],executor:async input=>{observed++;expect(input.execution?.principal).toEqual({tenantId:String(owner!.id)});expect(input.execution?.job?.phase).toBe('commit');expect(input.inputs.source).toBeNull();expect(input.inputs.owner).toBe(String(owner!.id));return{}}}}};
 const job={schemaVersion:1,module:'organization',kind,fragmentUuid:commit.uuid,tenantRouting:{policy:'test.peer',fragmentUuid:route.uuid},inputContract:'contracts/job.json',outcomeField:'job',trigger:'command',retry:{maxAttempts:3},lease:{seconds:60,renewSeconds:20}};
 const assets=[...[route,commit].map(value=>({path:'apis/fragment/'+value.uuid+'.json',kind:'fragment',uuid:value.uuid,value})),{path:'contracts/job.json',kind:'contract',value:{type:'object',properties:{parent_id:{type:'string',format:'uuid'},tenantId:{type:'string'}},required:['parent_id'],additionalProperties:false}},{path:'jobs/peer.json',kind:'job',value:job}] as {path:string,kind:string,uuid?:string,value:unknown}[];
 const files=Object.fromEntries(assets.map(a=>[a.path,JSON.stringify(a.value)]));
 const release=await loadApplicationRelease({schemaVersion:1,application:'routing_test',releaseId:'routing-test',status:'published',http:[],assets:assets.map(({path,kind,uuid})=>({path,kind,uuid,module:'organization',sha256:assetDigest(files[path]!)}))},async path=>files[path]!,runtime);
 const [queued]=await db.admin`INSERT INTO feishu_admin.platform_job(public_id,tenant_id,kind,source_event_id,dedupe_key,payload) VALUES(${jobId},${source!.id},${kind},${key},${key},${db.admin.json({parent_id:parent!.public_id,tenantId:'999999999'})}) RETURNING public_id`;
 const events:any[]=[],worker=new DslWorker(sql,'tenant-routing-worker',async()=>release,runtime,event=>{events.push(event);recordLarkEvidence('worker',event)});
 return{source:source!,owner:owner!,key,kind,id:queued!.public_id,worker,runtime,events,observed:()=>observed,effect:async()=>db.admin`SELECT tenant_id,actor_member_id FROM feishu_admin.audit_event WHERE object_key=${key}`}
}
it('LARK-JOB-TENANT-001: durable resolver selects the resource tenant, payload cannot replace it, and the source lease commits with the effect',async()=>{
 const f=await fixture();await f.worker.runOnce();expect(f.events).toEqual([expect.objectContaining({event:'completed'})]);expect(f.observed()).toBe(1);expect(await f.effect()).toEqual([{tenant_id:f.owner.id,actor_member_id:null}]);expect(await db.admin`SELECT tenant_id,state FROM feishu_admin.platform_job WHERE public_id=${f.id}`).toEqual([{tenant_id:f.source.id,state:'succeeded'}]);expect(await db.admin`SELECT id FROM feishu_admin.platform_consumer_receipt WHERE consumer=${f.kind}`).toHaveLength(1);expect(await f.worker.runOnce()).toBe(false);
})
it('LARK-JOB-TENANT-002: sequential routing on a reused single connection does not expose source jobs or retain the previous resource tenant',async()=>{
 const a=await fixture(),b=await fixture();await a.worker.runOnce();await b.worker.runOnce();expect(a.observed()).toBe(1);expect(b.observed()).toBe(1);expect(await a.effect()).toEqual([{tenant_id:a.owner.id,actor_member_id:null}]);expect(await b.effect()).toEqual([{tenant_id:b.owner.id,actor_member_id:null}]);expect(a.events[0].event).toBe('completed');expect(b.events[0].event).toBe('completed');
})
it('LARK-JOB-TENANT-003: expired source claim rolls back a completed candidate in the resource tenant',async()=>{
 const f=await fixture();let changed=false;
 queryHook=async text=>{if(!changed&&text.startsWith('INSERT')&&text.includes('audit_event')){changed=true;await db.admin`UPDATE feishu_admin.platform_job SET lease_token=${randomUUID()},lease_owner='replacement',lease_until=now()+interval '1 minute' WHERE public_id=${f.id}`}};
 await f.worker.runOnce();queryHook=undefined;expect(changed).toBe(true);expect(f.events[0]).toMatchObject({event:'lease_lost'});expect(await f.effect()).toEqual([]);expect(await db.admin`SELECT id FROM feishu_admin.platform_consumer_receipt WHERE consumer=${f.kind}`).toHaveLength(0);
 await db.admin`UPDATE feishu_admin.platform_job SET lease_until=now()-interval '1 second' WHERE public_id=${f.id}`;await f.worker.runOnce();expect(f.events.at(-1).event).toBe('completed');expect(await f.effect()).toEqual([{tenant_id:f.owner.id,actor_member_id:null}]);
})
it('LARK-JOB-TENANT-004: revoked host routing authorization denies execution after release loading',async()=>{
 const f=await fixture();f.runtime.workerTenantPolicies={};await f.worker.runOnce();expect(f.events[0]).toMatchObject({event:'failed',code:'RUNTIME_CAPABILITY_DENIED'});expect(f.observed()).toBe(0);expect(await f.effect()).toEqual([]);
})
it('LARK-JOB-TENANT-005: routing cannot mint member, browser, service or MFA identity',async()=>{
 const f=await fixture({extra:{principal:{tenantId:'9',memberId:'1',authLevel:'admin_mfa'}}});await f.worker.runOnce();expect(f.events[0].event).toBe('failed');expect(f.observed()).toBe(0);expect(await f.effect()).toEqual([]);
})
it('LARK-JOB-TENANT-006: a resolver-confirmed obsolete generation acknowledges its original claim without entering the business fragment',async()=>{
 const f=await fixture({inactive:true});await f.worker.runOnce();expect(f.events[0].event).toBe('completed');expect(f.observed()).toBe(0);expect(await f.effect()).toEqual([]);expect(await db.admin`SELECT tenant_id,state FROM feishu_admin.platform_job WHERE public_id=${f.id}`).toEqual([{tenant_id:f.source.id,state:'succeeded'}]);
})

import { randomUUID } from 'node:crypto'
import { afterAll,afterEach,beforeAll,beforeEach,expect,it } from 'vitest'
import { createLarkMysqlTestDatabase } from '../helpers/lark-mysql'
import { candidateSweepRelease,sweepCapabilities } from '../helpers/files-candidate-sweep'
import { DslWorker,openWorkerDatabase } from '../../server/utils/lark/worker'
import { MysqlWorkerDatabase } from '../../server/utils/lark/mysql-worker-database'
import { recordLarkEvidence } from '../helpers/lark-evidence'
import { createExecutionContext } from 'mokelay-server-core/utils/execution-context'
let db:Awaited<ReturnType<typeof createLarkMysqlTestDatabase>>,sql:MysqlWorkerDatabase,definition:Awaited<ReturnType<typeof candidateSweepRelease>>
const kind='files.candidate_sweep',events:any[]=[]
beforeAll(async()=>{db=await createLarkMysqlTestDatabase();const opened=await openWorkerDatabase(db.workerUrl);if(!(opened instanceof MysqlWorkerDatabase))throw Error('MySQL required');sql=opened;definition=await candidateSweepRelease()},120000)
// Only queue data created by this isolated suite is reset; the complete model,
// users, restricted roles and database process are reused between cases.
beforeEach(async()=>{await db.admin`DELETE FROM feishu_admin.platform_consumer_receipt`;await db.admin`DELETE FROM feishu_admin.platform_job`;events.length=0})
afterAll(async()=>{await sql?.end();await db?.close()})
async function rows(){return await db.admin`SELECT id,public_id,tenant_id,kind,source_event_id,dedupe_key,payload,state,attempts,max_attempts,available_at,lease_owner,lease_token,last_error_code,row_version FROM feishu_admin.platform_job ORDER BY id`}
afterEach(async()=>{const queue=await rows(),receipts=await db.admin`SELECT id,consumer,source_event_id,result_hash FROM feishu_admin.platform_consumer_receipt ORDER BY id`;recordLarkEvidence('worker',{scope:'Actual global queue-only candidate sweep Worker; not GC provider cleanup',events,queueById:Object.fromEntries(queue.map(row=>[String(row.id),row])),receiptsById:Object.fromEntries(receipts.map(row=>[String(row.id),row]))})})
const worker=()=>new DslWorker(sql,'candidate-sweep-worker',async()=>definition.release,definition.runtime,event=>events.push(event))
async function tenant(){const[t]=await db.admin`INSERT INTO feishu_admin.tenant(code,name) VALUES(${randomUUID()},'Sweep test') RETURNING id`;return String(t!.id)}
async function original(tenant_id:string|null,overrides:Record<string,unknown>={},future=false){
 const public_id=randomUUID(),payload={object_id:randomUUID(),scan_version:'9007199254740993',candidate_key:randomUUID(),upload_id:randomUUID(),object_version:'9007199254740993',upload_version:'1',...overrides},key='candidate:'+payload.candidate_key
 const[r]=await db.admin`INSERT INTO feishu_admin.platform_job(public_id,tenant_id,kind,source_event_id,dedupe_key,payload,state,max_attempts,available_at) VALUES(${public_id},${tenant_id},'files.gc',${key},${key},${db.admin.json(payload)},'pending',20,${future?new Date(Date.now()+3600000):new Date(Date.now()-1000)}) RETURNING id`
 return{id:String(r!.id),public_id,tenant_id,payload,key}
}
async function root(){const[{bucket}]=await db.admin`SELECT CONCAT('scan:3600:',FLOOR(UNIX_TIMESTAMP(CURRENT_TIMESTAMP(6))/3600)) AS bucket`;const id=randomUUID();await db.admin`INSERT INTO feishu_admin.platform_job(public_id,kind,source_event_id,dedupe_key,payload,max_attempts) VALUES(${id},${kind},${bucket},${bucket},${db.admin.json({})},100)`;return id}
const originals=(queue:Awaited<ReturnType<typeof rows>>)=>queue.filter(row=>String(row.source_event_id).startsWith('candidate:'))
const rechecks=(queue:Awaited<ReturnType<typeof rows>>)=>queue.filter(row=>String(row.source_event_id).startsWith('candidate-recheck:'))
it('FILES-CANDIDATE-SWEEP-001: actual global Worker derives exact tenant and immutable payload, preserving original records',async()=>{
 const a=await tenant(),b=await tenant(),one=await original(a),two=await original(b),later=await original(a,{},true),before=originals(await rows()),w=worker()
 expect(await w.runOnce()).toBe(true);const queue=await rows(),checks=rechecks(queue),sweep=queue.find(row=>row.kind===kind)!;expect(sweep).toMatchObject({tenant_id:null,state:'succeeded',attempts:1,payload:{}});expect(checks).toHaveLength(2)
 for(const source of [one,two]){const copy=checks.find(row=>row.dedupe_key===`candidate-recheck:${sweep.public_id}:${source.public_id}`)!;expect(copy).toMatchObject({tenant_id:source.tenant_id,kind:'files.gc',payload:source.payload,state:'pending',max_attempts:100,row_version:'1'});expect(copy.source_event_id).toBe(copy.dedupe_key)}
 expect(checks.some(row=>row.payload.object_id===later.payload.object_id)).toBe(false);expect(originals(queue)).toEqual(before);expect(events).toEqual([expect.objectContaining({event:'completed',kind})]);expect(await w.runOnce()).toBe(false)
 expect(await db.admin`SELECT consumer,resource_version FROM feishu_admin.platform_consumer_receipt`).toEqual([{consumer:kind,resource_version:null}])
})
it('FILES-CANDIDATE-SWEEP-002: keyset continuation processes at most 100 sources per transaction and fixes each cycle upper bound',async()=>{
 const a=await tenant(),b=await tenant();for(let i=0;i<205;i++)await original(i%2?a:b)
 const before=originals(await rows()),w=worker();await w.runOnce();let queue=await rows();expect(rechecks(queue)).toHaveLength(100);let sweeps=queue.filter(row=>row.kind===kind),first=sweeps.find(row=>Object.keys(row.payload).length===0)!
 expect(sweeps).toHaveLength(2);expect(sweeps.every(row=>row.tenant_id===null)).toBe(true);expect(sweeps.find(row=>row.state==='pending')!.payload).toEqual({run_id:first.public_id,cursor:before[99]!.id})
 const afterRoot=await original(a);await w.runOnce();queue=await rows();expect(rechecks(queue)).toHaveLength(200);await w.runOnce();queue=await rows();expect(rechecks(queue)).toHaveLength(205);expect(await w.runOnce()).toBe(false)
 expect(new Set(rechecks(queue).map(row=>row.payload.candidate_key)).size).toBe(205);expect(rechecks(queue).some(row=>row.payload.object_id===afterRoot.payload.object_id)).toBe(false)
 expect(originals(queue).slice(0,205)).toEqual(before);expect(queue.filter(row=>row.kind===kind).map(row=>row.state)).toEqual(['succeeded','succeeded','succeeded']);expect(events.filter(e=>e.event==='completed')).toHaveLength(3)
},60000)
it('FILES-CANDIDATE-SWEEP-003: replayed root does not change recheck identities, versions, attempts or payloads',async()=>{
 const p=await tenant();await original(p);const w=worker();await w.runOnce();const before=await rows(),job=before.find(row=>row.kind===kind)!,copies=rechecks(before)
 await db.admin`UPDATE feishu_admin.platform_job SET state='pending',finished_at=NULL WHERE public_id=${job.public_id}`;expect(await w.runOnce()).toBe(true);const after=await rows();expect(rechecks(after)).toEqual(copies);expect(originals(after)).toEqual(originals(before));expect(after.find(row=>row.public_id===job.public_id)).toMatchObject({state:'succeeded',attempts:2});expect(await db.admin`SELECT id FROM feishu_admin.platform_consumer_receipt`).toHaveLength(2)
})
it.each(['tenant','root'])('FILES-CANDIDATE-SWEEP-004: forged %s scope cannot drive global enumeration or inject a GC tenant',async(mode)=>{
 const p=await tenant(),source=await original(p),bad=randomUUID(),payload=mode==='root'?{run_id:source.public_id,cursor:source.id}:{},key=mode==='root'?`candidate-sweep:${source.public_id}:${source.id}`:'scan:3600:1'
 await db.admin`INSERT INTO feishu_admin.platform_job(public_id,tenant_id,kind,source_event_id,dedupe_key,payload,max_attempts) VALUES(${bad},${mode==='tenant'?p:null},${kind},${key},${key},${db.admin.json(payload)},100)`
 const before=originals(await rows());await worker().runOnce();const queue=await rows();expect(rechecks(queue)).toEqual([]);expect(originals(queue)).toEqual(before);expect(queue.find(row=>row.public_id===bad)).toMatchObject({state:'pending',attempts:1});expect(events[0]).toMatchObject({event:'failed'});expect(await db.admin`SELECT id FROM feishu_admin.platform_consumer_receipt`).toEqual([])
})
it('FILES-CANDIDATE-SWEEP-005: a malformed original or a conflicting recheck rolls back the entire page without rewriting source history',async()=>{
 const p=await tenant(),other=await tenant(),a=await original(p),b=await original(p);const rootId=await root(),key=`candidate-recheck:${rootId}:${b.public_id}`
 await db.admin`INSERT INTO feishu_admin.platform_job(tenant_id,kind,source_event_id,dedupe_key,payload,max_attempts) VALUES(${other},'files.gc',${key},${key},${db.admin.json(b.payload)},100)`
 const before=await rows();await worker().runOnce();let after=await rows();expect(originals(after)).toEqual(originals(before));expect(rechecks(after)).toEqual(rechecks(before));expect(after.find(row=>row.public_id===rootId)).toMatchObject({state:'pending',last_error_code:'FILE_CANDIDATE_SWEEP_INVALID'});expect(events[0]).toMatchObject({event:'failed'});expect(await db.admin`SELECT id FROM feishu_admin.platform_consumer_receipt`).toEqual([])
 // Separate poisoned source path; the valid first item must also roll back.
 await db.admin`DELETE FROM feishu_admin.platform_job WHERE source_event_id LIKE 'candidate-recheck:%'`;await db.admin`UPDATE feishu_admin.platform_job SET available_at=now() WHERE public_id=${rootId}`;await db.admin`UPDATE feishu_admin.platform_job SET payload=${db.admin.json({...b.payload,tenant_id:other})} WHERE public_id=${b.public_id}`;const poisoned=originals(await rows());await worker().runOnce();after=await rows();expect(originals(after)).toEqual(poisoned);expect(rechecks(after)).toEqual([]);expect(after.find(row=>row.public_id===rootId)!.state).toBe('pending');expect(after.some(row=>row.kind==='files.gc'&&row.source_event_id===`candidate-recheck:${rootId}:${a.public_id}`)).toBe(false)
})
it('FILES-CANDIDATE-SWEEP-006: strict worker policy cannot access object/quota/user tables or run under a client principal',()=>{
 const context=createExecutionContext({entrypoint:'worker',databaseScope:{worker:true},job:{publicId:randomUUID(),kind,owner:'sweep',token:randomUUID(),attempt:1,workerRole:'default',phase:'commit'}}),policy=sweepCapabilities('platformjobs',context)
 expect(policy.datasources.Lark!.read).toEqual(['feishu_admin.platform_job']);expect(policy.datasources.Lark!.write).toEqual(['feishu_admin.platform_job']);expect(policy.blocks).not.toContain('delete');expect(sweepCapabilities('platformjobs',createExecutionContext({...context,principal:{tenantId:'1'}})).blocks).toEqual([]);expect(sweepCapabilities('files',context).blocks).toEqual([])
})

it('FILES-CANDIDATE-SWEEP-007: media candidates preserve their strict three-field payload and tenant without a fictitious upload',async()=>{
 const p=await tenant(),candidate=randomUUID(),payload={object_id:candidate,scan_version:'1',candidate_key:candidate},id=randomUUID(),key='candidate:'+candidate
 await db.admin`INSERT INTO feishu_admin.platform_job(public_id,tenant_id,kind,source_event_id,dedupe_key,payload,state,max_attempts,available_at) VALUES(${id},${p},'files.gc',${key},${key},${db.admin.json(payload)},'succeeded',100,clock_timestamp()-interval '1 second')`
 const before=originals(await rows());expect(await worker().runOnce()).toBe(true);const checks=rechecks(await rows());expect(checks,JSON.stringify(events)).toHaveLength(1);expect(checks[0]).toMatchObject({tenant_id:p,kind:'files.gc',payload,state:'pending'});expect(originals(await rows())).toEqual(before)
})
it.each(['different_key','wrong_generation','partial_upload','extra'])('FILES-CANDIDATE-SWEEP-008: malformed media %s rolls back all rechecks and never trusts incomplete upload metadata',async(mode)=>{
 const p=await tenant();await original(p);const id=randomUUID(),candidate=randomUUID(),payload:any={object_id:candidate,scan_version:'1',candidate_key:candidate};if(mode==='different_key')payload.object_id=randomUUID();if(mode==='wrong_generation')payload.scan_version='2';if(mode==='partial_upload')payload.upload_id=randomUUID();if(mode==='extra')payload.tenant_id=p;const key='candidate:'+candidate
 await db.admin`INSERT INTO feishu_admin.platform_job(public_id,tenant_id,kind,source_event_id,dedupe_key,payload,max_attempts) VALUES(${id},${p},'files.gc',${key},${key},${db.admin.json(payload)},100)`
 const before=originals(await rows());await worker().runOnce();expect(rechecks(await rows())).toEqual([]);expect(originals(await rows())).toEqual(before);expect(events).toContainEqual(expect.objectContaining({event:'failed'}));expect(await db.admin`SELECT id FROM feishu_admin.platform_consumer_receipt`).toEqual([])
})

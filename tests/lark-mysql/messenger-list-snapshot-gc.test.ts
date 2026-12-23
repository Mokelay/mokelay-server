import { createHash,randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { beforeAll,beforeEach,afterAll,afterEach,it,expect } from 'vitest'
import { assetDigest,loadApplicationRelease } from 'mokelay-server-core/utils/application-release'
import { executeFragmentCommand } from 'mokelay-server-core/utils/orchestration'
import { createExecutionContext,type ExecutionContext } from 'mokelay-server-core/utils/execution-context'
import { initializeTransactionContext } from 'mokelay-server-core/utils/db'
import type { OrchestrationHandlerOptions } from 'mokelay-server-core/utils/orchestration-schema'
import { MysqlWorkerDatabase,type MysqlWorkerTransaction } from '../../server/utils/lark/mysql-worker-database'
import { MysqlPersistentJobStore } from '../../server/utils/lark/mysql-job-store'
import { DslWorker } from '../../server/utils/lark/worker'
import { resolveMessengerListSnapshotCapabilities } from '../../server/utils/lark/messenger-list-snapshot-capabilities'
import { createLarkMysqlTestDatabase } from '../helpers/lark-mysql'
import { recordLarkEvidence } from '../helpers/lark-evidence'
const kind='messenger.list_snapshot_gc',owner='messenger-snapshot-gc-test',root=resolve(process.env.LARK_M1_CANDIDATE_ROOT??'server/assets/lark')
const asset=(path:string)=>readFile(resolve(root,path),'utf8'),load=async(id:string)=>JSON.parse(await asset('apis/fragment/'+id+'.json'))
let db:Awaited<ReturnType<typeof createLarkMysqlTestDatabase>>,worker:MysqlWorkerDatabase,store:MysqlPersistentJobStore
const deny={blocks:[],modules:[],datasources:{}}
function runtime(context=createExecutionContext({entrypoint:'internal'}),tx?:MysqlWorkerTransaction):OrchestrationHandlerOptions&{context:ExecutionContext}{return{context,loadApiJson:load,limits:{maxSteps:10000,maxItems:1000},resolveCapabilities:(module,execution)=>resolveMessengerListSnapshotCapabilities(module,execution)??deny,executeSql:async()=>{throw Error('SQL requires the fenced transaction')},executeTransaction:async(_ds,run,options)=>{const perform=async(t:MysqlWorkerTransaction)=>{t.context=options?.context??context;await initializeTransactionContext(t.execute,{...options,rls:true,context:t.context},'Lark');return run(t.execute)};return tx?perform(tx):worker.transaction(perform)}}}
async function release(){const files:Record<string,string>={},assets:any[]=[];async function visit(id:string){const path='apis/fragment/'+id+'.json';if(files[path])return;files[path]=await asset(path);const value=JSON.parse(files[path]);assets.push({path,uuid:id,module:value.module,kind:'fragment',sha256:assetDigest(files[path]!)});for(const node of value.blocks)if(['executeFragment','for_each_controller'].includes(node.functionName))await visit(node.inputs.fragmentUuid)}await visit('messenger__list_snapshot_expired_cleanup');for(const path of ['jobs/'+kind+'.json','contracts/messenger/list-snapshot-gc.job.json']){files[path]=await asset(path);assets.push({path,kind:path.startsWith('jobs/')?'job':'contract',module:'messenger',sha256:assetDigest(files[path]!)})}return loadApplicationRelease({schemaVersion:1,application:'lark',releaseId:'messenger-snapshot-gc-candidate',status:'published',http:[],assets},async path=>files[path]!,runtime())}
beforeAll(async()=>{db=await createLarkMysqlTestDatabase();worker=await MysqlWorkerDatabase.open(db.workerUrl);store=new MysqlPersistentJobStore(worker,owner)},120000)
beforeEach(async()=>{await db.admin`UPDATE feishu_admin.platform_job SET state='cancelled',lease_owner=NULL,lease_token=NULL,lease_until=NULL WHERE kind=${kind} AND state IN ('pending','running')`})
afterAll(async()=>{await worker?.end();await db?.close()})
afterEach(async()=>{await recordLarkEvidence('database',{scope:'Messenger technical snapshot cleanup only',headers:await db.admin`SELECT id,identity_tenant_id,member_id,account_id,session_id,candidate_count,item_count,expires_at FROM feishu_admin.msg_list_snapshot ORDER BY id`,itemCounts:await db.admin`SELECT snapshot_id,COUNT(*) AS count FROM feishu_admin.msg_list_snapshot_item GROUP BY snapshot_id ORDER BY snapshot_id`,receipts:await db.admin`SELECT consumer,source_event_id,result_hash FROM feishu_admin.platform_consumer_receipt WHERE consumer=${kind} ORDER BY id`})})
async function snapshot(expired:boolean,count:number){const publicId=randomUUID(),own=String(10000+Math.floor(Math.random()*1000000));const[h]=await db.admin`INSERT INTO feishu_admin.msg_list_snapshot(public_id,identity_tenant_id,member_id,account_id,session_id,context_id,auth_version,filter_hash,page_size,snapshot_at,expires_at,candidate_count,item_count,discovery_seq) VALUES(${publicId},${own},1,2,3,${randomUUID()},1,${'a'.repeat(64)},20,'2000-01-01 00:00:00',${expired?'2000-01-01 00:15:00':'2099-01-01 00:00:00'},${count},${count},0) RETURNING id`
 for(let offset=0;offset<count;offset+=1000){const n=Math.min(1000,count-offset);await db.admin.unsafe('INSERT INTO feishu_admin.msg_list_snapshot_item(public_id,identity_tenant_id,member_id,account_id,session_id,snapshot_id,ordinal,conversation_id,conversation_public_id,participant_id,membership_version,pinned,pin_order,event_seq) VALUES '+Array.from({length:n},()=>'(?,?,1,2,3,?,?,?,?,?,1,0,0,0)').join(','),Array.from({length:n},(_,i)=>[randomUUID(),own,h!.id,String(offset+i+1),String(offset+i+1),randomUUID(),String(offset+i+1)]).flat())}
 return{id:String(h!.id),publicId}
}
async function drain(){const events:any[]=[],r=await release(),w=new DslWorker(worker,owner,async()=>r,runtime(),e=>events.push(e));let n=0;while(await w.runOnce()){if(++n>20)throw Error('Snapshot cleanup did not terminate')}expect(events.filter(e=>e.event!=='completed'),JSON.stringify(events)).toEqual([]);await recordLarkEvidence('worker',{kind,events});return n}
const ctx=(lease:any)=>createExecutionContext({entrypoint:'worker',releaseId:'snapshot-gc-test',databaseScope:{worker:true},job:{kind,publicId:lease.public_id,owner,token:lease.lease_token,attempt:1,phase:'commit',workerRole:'default'}})
type CleanupPayload=Record<string,never>|{run_id:string,cursor:string,page:string}
async function lease(payload:CleanupPayload={}){const id=randomUUID(),token=randomUUID();await db.admin`INSERT INTO feishu_admin.platform_job(public_id,tenant_id,kind,source_event_id,dedupe_key,payload,state,attempts,max_attempts,lease_owner,lease_token,lease_until) VALUES(${id},NULL,${kind},${id},${id},${db.admin.json(payload)},'running',1,100,${owner},${token},now()+interval '1 minute')`;return(await db.admin`SELECT * FROM feishu_admin.platform_job WHERE public_id=${id}`)[0]as any}
async function complete(l:any,payload=l.payload,tail?:(tx:MysqlWorkerTransaction)=>Promise<void>){return store.complete(l,createHash('sha256').update(JSON.stringify(payload)).digest('hex'),async tx=>{const result=await executeFragmentCommand({fragmentUuid:'messenger__list_snapshot_expired_cleanup',params:{payload}},runtime(ctx(l),tx));await tail?.(tx);return result.data})}
it('MSG-M1-GC-001: actual scheduled restricted Worker deletes 1002 expired entries across two durable pages and preserves every unexpired owner/session field',async()=>{
 const a=await snapshot(true,1001),b=await snapshot(true,1),live=await snapshot(false,3),before=await db.admin`SELECT * FROM feishu_admin.msg_list_snapshot WHERE id=${live.id}`,items=await db.admin`SELECT * FROM feishu_admin.msg_list_snapshot_item WHERE snapshot_id=${live.id} ORDER BY id`
 expect(await drain()).toBe(2);expect(await db.admin`SELECT id FROM feishu_admin.msg_list_snapshot WHERE id IN (${a.id},${b.id})`).toEqual([]);expect(await db.admin`SELECT id FROM feishu_admin.msg_list_snapshot_item WHERE snapshot_id IN (${a.id},${b.id})`).toEqual([])
 expect(await db.admin`SELECT * FROM feishu_admin.msg_list_snapshot WHERE id=${live.id}`).toEqual(before);expect(await db.admin`SELECT * FROM feishu_admin.msg_list_snapshot_item WHERE snapshot_id=${live.id} ORDER BY id`).toEqual(items)
 const jobs=await db.admin`SELECT kind,state,payload,attempts FROM feishu_admin.platform_job WHERE kind=${kind} ORDER BY id`;expect(jobs).toHaveLength(2);expect(jobs.every(j=>j.state==='succeeded'&&j.attempts===1)).toBe(true);expect(await db.admin`SELECT id FROM feishu_admin.platform_consumer_receipt WHERE consumer=${kind}`).toHaveLength(2)
})
it('MSG-M1-GC-002: header-only pagination cleans 101 empty snapshots with persisted continuation without touching chats or unexpired technical rows',async()=>{
 const ids:string[]=[];for(let i=0;i<101;i++)ids.push((await snapshot(true,0)).id)
 const id=randomUUID();await db.admin`INSERT INTO feishu_admin.platform_job(public_id,tenant_id,kind,source_event_id,dedupe_key,payload,state,max_attempts) VALUES(${id},NULL,${kind},${id},${id},'{}','pending',100)`
 const before=await db.admin`SELECT id,row_version,next_seq,next_event_seq FROM feishu_admin.msg_conversation ORDER BY id`;expect(await drain()).toBe(2)
 expect(await db.admin.unsafe('SELECT id FROM feishu_admin.msg_list_snapshot WHERE id IN ('+ids.map(()=>'?').join(',')+')',ids)).toEqual([]);expect(await db.admin`SELECT id,row_version,next_seq,next_event_seq FROM feishu_admin.msg_conversation ORDER BY id`).toEqual(before)
})
it('MSG-M1-GC-003: expired, replaced and not-yet-due claims and a forged payload delete nothing; final lease loss rolls all technical deletions back',async()=>{
 const expired=await snapshot(true,2),l=await lease(),before=await db.admin`SELECT * FROM feishu_admin.msg_list_snapshot_item WHERE snapshot_id=${expired.id} ORDER BY id`
 await expect(complete(l,{run_id:randomUUID(),cursor:'0',page:'1'})).rejects.toMatchObject({data:{code:'LIST_SNAPSHOT_GC_INVALID'}})
 const orphan=await lease({run_id:randomUUID(),cursor:'0',page:'1'});await expect(complete(orphan)).rejects.toMatchObject({data:{code:'LIST_SNAPSHOT_GC_INVALID'}})
 const uncommittedRoot=await lease(),premature=await lease({run_id:uncommittedRoot.public_id,cursor:'0',page:'1'});await expect(complete(premature)).rejects.toMatchObject({data:{code:'LIST_SNAPSHOT_GC_INVALID'}})
 await db.admin`UPDATE feishu_admin.platform_job SET lease_until=now()-interval '1 second' WHERE public_id=${l.public_id}`;await expect(complete(l)).rejects.toMatchObject({data:{code:'LIST_SNAPSHOT_GC_INVALID'}})
 const replaced=await lease();await db.admin`UPDATE feishu_admin.platform_job SET lease_token=${randomUUID()} WHERE public_id=${replaced.public_id}`;await expect(complete(replaced)).rejects.toMatchObject({data:{code:'LIST_SNAPSHOT_GC_INVALID'}})
 const later=await lease();await db.admin`UPDATE feishu_admin.platform_job SET available_at='2099-01-01 00:00:00' WHERE public_id=${later.public_id}`;await expect(complete(later)).rejects.toMatchObject({data:{code:'LIST_SNAPSHOT_GC_INVALID'}})
 expect(await db.admin`SELECT * FROM feishu_admin.msg_list_snapshot_item WHERE snapshot_id=${expired.id} ORDER BY id`).toEqual(before)
 const race=await lease();await db.admin`UPDATE feishu_admin.platform_job SET lease_until=now()+interval '1 second' WHERE public_id=${race.public_id}`
 await expect(complete(race,race.payload,async()=>{await new Promise(done=>setTimeout(done,1100))})).rejects.toMatchObject({code:'JOB_LEASE_LOST'})
 expect(await db.admin`SELECT * FROM feishu_admin.msg_list_snapshot_item WHERE snapshot_id=${expired.id} ORDER BY id`).toEqual(before);expect(await db.admin`SELECT id FROM feishu_admin.msg_list_snapshot WHERE id=${expired.id}`).toEqual([{id:expired.id}]);expect(await db.admin`SELECT id FROM feishu_admin.platform_consumer_receipt WHERE consumer=${kind} AND source_event_id=${race.public_id+':'+race.lease_token}`).toEqual([])
})
it('MSG-M1-GC-004: same completed cleanup receipt replays without effects while a changed result digest conflicts',async()=>{
 const item=await snapshot(true,1),l=await lease();expect(await complete(l)).toMatchObject({replayed:false,state:'succeeded'});expect(await db.admin`SELECT id FROM feishu_admin.msg_list_snapshot WHERE id=${item.id}`).toEqual([])
 const before=await db.admin`SELECT public_id,state,payload FROM feishu_admin.platform_job WHERE kind=${kind} ORDER BY id`,receipts=await db.admin`SELECT consumer,source_event_id,result_hash FROM feishu_admin.platform_consumer_receipt WHERE consumer=${kind} ORDER BY id`
 expect(await complete(l)).toEqual({replayed:true});await expect(complete(l,{run_id:randomUUID(),cursor:'0',page:'1'})).rejects.toMatchObject({code:'JOB_RECEIPT_CONFLICT'})
 expect(await db.admin`SELECT public_id,state,payload FROM feishu_admin.platform_job WHERE kind=${kind} ORDER BY id`).toEqual(before);expect(await db.admin`SELECT consumer,source_event_id,result_hash FROM feishu_admin.platform_consumer_receipt WHERE consumer=${kind} ORDER BY id`).toEqual(receipts)
})
it('MSG-M1-GC-005: conflicting persisted continuation rolls back all 1000 tentative deletions and emits no receipt',async()=>{
 const h=await snapshot(true,1001),l=await lease(),child=randomUUID(),dedupe='messenger-snapshot-gc:'+l.public_id+':1',wrong={run_id:l.public_id,cursor:'0',page:'1'}
 await db.admin`INSERT INTO feishu_admin.platform_job(public_id,tenant_id,kind,source_event_id,dedupe_key,payload,state,max_attempts,available_at) VALUES(${child},NULL,${kind},${dedupe},${dedupe},${db.admin.json(wrong)},'pending',100,'2099-01-01 00:00:00')`
 const before=await db.admin`SELECT * FROM feishu_admin.msg_list_snapshot_item WHERE snapshot_id=${h.id} ORDER BY id`,jobBefore=await db.admin`SELECT * FROM feishu_admin.platform_job WHERE public_id=${child}`
 await expect(complete(l)).rejects.toMatchObject({data:{code:'LIST_SNAPSHOT_GC_INVALID'}})
 expect(await db.admin`SELECT * FROM feishu_admin.msg_list_snapshot_item WHERE snapshot_id=${h.id} ORDER BY id`).toEqual(before);expect(await db.admin`SELECT * FROM feishu_admin.platform_job WHERE public_id=${child}`).toEqual(jobBefore);expect(await db.admin`SELECT id FROM feishu_admin.platform_consumer_receipt WHERE consumer=${kind} AND source_event_id=${l.public_id+':'+l.lease_token}`).toEqual([])
})
it('MSG-M1-GC-006: two actual restricted Workers converge on expired rows and preserve unexpired records with unique completed receipts',async()=>{
 const h=await snapshot(true,1001),live=await snapshot(false,1),liveBefore=await db.admin`SELECT * FROM feishu_admin.msg_list_snapshot_item WHERE snapshot_id=${live.id}`,roots=[randomUUID(),randomUUID()]
 for(const id of roots)await db.admin`INSERT INTO feishu_admin.platform_job(public_id,tenant_id,kind,source_event_id,dedupe_key,payload,state,max_attempts) VALUES(${id},NULL,${kind},${id},${id},'{}','pending',100)`
 const events:any[]=[],r=await release(),one=new DslWorker(worker,owner+'-one',async()=>r,runtime(),e=>events.push({...e,worker:1})),two=new DslWorker(worker,owner+'-two',async()=>r,runtime(),e=>events.push({...e,worker:2}));let iterations=0
 while(true){const results=await Promise.all([one.runOnce(),two.runOnce()]);if(results.every(v=>!v))break;if(++iterations>20)throw Error('Concurrent cleanup did not drain')}
 expect(events.filter(e=>e.event!=='completed'),JSON.stringify(events)).toEqual([]);expect(new Set(events.map(e=>e.worker)).size).toBe(2)
 expect(await db.admin`SELECT id FROM feishu_admin.msg_list_snapshot WHERE id=${h.id}`).toEqual([]);expect(await db.admin`SELECT id FROM feishu_admin.msg_list_snapshot_item WHERE snapshot_id=${h.id}`).toEqual([]);expect(await db.admin`SELECT * FROM feishu_admin.msg_list_snapshot_item WHERE snapshot_id=${live.id}`).toEqual(liveBefore)
 expect(await db.admin`SELECT state FROM feishu_admin.platform_job WHERE public_id IN (${roots[0]},${roots[1]})`).toEqual([{state:'succeeded'},{state:'succeeded'}])
 const receipts=await db.admin`SELECT source_event_id FROM feishu_admin.platform_consumer_receipt WHERE consumer=${kind}`;expect(new Set(receipts.map(v=>v.source_event_id)).size).toBe(receipts.length);await recordLarkEvidence('worker',{kind,assertion:'two actual DslWorkers, exact expired deletion with immutable live references and unique receipts',events})
},60000)

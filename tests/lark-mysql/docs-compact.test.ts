import {randomUUID} from 'node:crypto'
import {expect,it} from 'vitest'
import * as Y from 'yjs'
import {docsFixture} from '../helpers/docs-fixture'
import {recordLarkEvidence} from '../helpers/lark-evidence'
import {DslWorker} from '../../server/utils/lark/worker'
import {MysqlWorkerDatabase} from '../../server/utils/lark/mysql-worker-database'
const f=docsFixture(['docUpdateAppend','docVersionList','docUpdatesGet'],{jobs:['jobs/docs.compact.json']})
const success=(v:any)=>{expect(v,JSON.stringify(v)).toMatchObject({ok:true});return v.data}

it('docs.compact / transactionally coalesced snapshots, durable receipt and seven-day GC retain current state',async()=>{
 const {db,owner,id,resource_id}=await f.seed(),sql=db.admin
 const scheduled=new Set<number>()
 const append=async(text:string)=>{
   const y=new Y.Doc()
   y.getArray('blocks').push([{type:'paragraph',id:randomUUID(),text}])
   const payload=Buffer.from(Y.encodeStateAsUpdate(y)).toString('base64')
   success(await f.request(owner,'docUpdateAppend',{resource_id,epoch:1,payload,update_id:randomUUID()}))
   // Derive both buckets from the exact DB instant persisted by this edit.
   // The two calls may straddle a five-minute or midnight UTC boundary.
   const [row]=await sql`SELECT FLOOR(UNIX_TIMESTAMP(updated_at)) AS stamp FROM feishu_admin.doc_content WHERE resource_id=${id}`
   const at=Number(row!.stamp)
   scheduled.add(Math.floor(at/300)*300+300)
   scheduled.add(Math.floor(at/86400)*86400+8*86400)
 }
 await append('first')
 await append('second')
 const queued=await sql`SELECT public_id,dedupe_key,UNIX_TIMESTAMP(available_at) AS due FROM feishu_admin.platform_job WHERE tenant_id=${owner.t}
   AND kind='docs.compact' ORDER BY available_at`
 expect(queued.map(q=>Number(q.due))).toEqual([...scheduled].sort((a,b)=>a-b))
 const runtime=await MysqlWorkerDatabase.open(db.workerUrl),events:any[]=[]
 const worker=new DslWorker(runtime,'docs-compact-test',()=>f.app.snapshot(),f.app.runtime,e=>{events.push(e);recordLarkEvidence('worker',e)})
 async function run(publicId:unknown){
   await sql`UPDATE feishu_admin.platform_job SET available_at=NOW(6) WHERE public_id=${String(publicId)}`
   let done=false
   for(let i=0;i<24;i++){
     if(!await worker.runOnce())break
     if(events.at(-1)?.kind!=='docs.compact'||events.at(-1)?.jobId!==String(publicId))continue
     expect(events.at(-1),JSON.stringify(events.at(-1))).toMatchObject({event:'completed'})
     done=true;break
   }
   expect(done).toBe(true)
 }
 try{
   await run(queued[0]!.public_id)
   const saved=await sql`SELECT v.epoch,v.seq,v.reason,v.actor_member_id,
    (c.state_data=v.state_data) AS exact_state FROM feishu_admin.doc_version v
    JOIN feishu_admin.doc_content c ON c.resource_id=v.resource_id WHERE v.resource_id=${id}`
   expect(saved.map(o=>({...o,exact_state:Number(o.exact_state)}))).toEqual([{epoch:'1',seq:'2',reason:'auto',actor_member_id:owner.m,exact_state:1}])
   await sql`UPDATE feishu_admin.doc_update SET created_at=DATE_SUB(NOW(6),INTERVAL 8 DAY) WHERE resource_id=${id} AND seq=1`
   for(const queuedJob of queued.slice(1))await run(queuedJob.public_id)
   const receipts=await sql`SELECT j.public_id,j.state FROM feishu_admin.platform_job j JOIN feishu_admin.platform_consumer_receipt r
      ON r.consumer=j.kind AND r.source_event_id LIKE CONCAT(j.public_id,':%') WHERE j.kind='docs.compact' AND j.tenant_id=${owner.t} ORDER BY j.public_id`
   expect(receipts).toEqual(queued.map(({public_id})=>({public_id,state:'succeeded'})).sort((a,b)=>String(a.public_id).localeCompare(String(b.public_id))))
   const preserved=await sql`SELECT c.head_seq,u.seq FROM feishu_admin.doc_content c JOIN feishu_admin.doc_update u ON c.resource_id=u.resource_id
     WHERE c.resource_id=${id}`
   recordLarkEvidence('database',{saved,preserved,receipts})
   expect(preserved).toEqual([{head_seq:'2',seq:'2'}])
   expect(success(await f.request(owner,'docVersionList',{resource_id})).items).toHaveLength(1)
   expect(await f.request(owner,'docUpdatesGet',{resource_id,epoch:1,after_seq:0})).toMatchObject({ok:false,error:{code:'SYNC_REQUIRED'}})
 } finally {await worker.stop();await runtime.end()}
},60000)

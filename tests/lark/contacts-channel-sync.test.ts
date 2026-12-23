import { initializeTransactionContext } from 'mokelay-server-core/utils/db'
import { MysqlPersistentJobStore } from '../../server/utils/lark/mysql-job-store'
import { MysqlWorkerDatabase } from '../../server/utils/lark/mysql-worker-database'
import { executeOperatorCommand, openOperatorDatabase } from '../../server/utils/lark/operator'
import { createExecutionContext } from 'mokelay-server-core/utils/execution-context'
import { executeFragmentCommand } from 'mokelay-server-core/utils/orchestration'
import { DslWorker, openWorkerDatabase } from '../../server/utils/lark/worker'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { resolve } from 'node:path'
import { readFile } from 'node:fs/promises'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest'
import { authService } from '../helpers/lark-auth'
import { auditedFetch as fetch, assertLarkApiData, recordLarkEvidence } from '../helpers/lark-evidence'
import { mysqlRole } from '../helpers/lark-mysql-role'
import { startLarkWeb, startLarkWorker, stopLarkProcess } from '../helpers/lark-process'
let service: Awaited<ReturnType<typeof authService>>, routes: Record<string,string>
const saved: Record<string,string|undefined>={}
beforeAll(async()=>{
 for(const name of ['LARK_AUTH_SESSION_KEY_B64','LARK_CONTACTS_RECEIPT_KEY_B64']){saved[name]=process.env[name];process.env[name]=randomBytes(32).toString('base64')}
 service=await authService()
 const manifest=JSON.parse(await readFile('server/assets/lark/manifest.json','utf8'))
 routes=Object.fromEntries(manifest.http.filter((entry:any)=>entry.module==='contacts').map((entry:any)=>[entry.origin.operationId,entry.path]))
},120000)
beforeEach(async()=>{await service.db.admin`TRUNCATE feishu_admin.tenant,feishu_admin.browser_session,feishu_admin.login_identifier,feishu_admin.auth_event,feishu_admin.auth_idempotency,feishu_admin.platform_job,feishu_admin.platform_consumer_receipt,feishu_admin.auth_rate_limit_bucket CASCADE`})
afterEach(async()=>{recordLarkEvidence('database',{
 preferences:await service.db.admin`SELECT public_id,tenant_id,member_id,discover_phone,discover_email,allow_requests,starred_notifications,row_version FROM feishu_admin.ct_preferences ORDER BY id`,
 indexes:await service.db.admin`SELECT tenant_id,member_id,kind,lookup_hmac,verified_at,revoked_at,row_version FROM feishu_admin.ct_verified_channel ORDER BY id`,
 jobs:await service.db.admin`SELECT public_id,kind,state,attempts,last_error_code FROM feishu_admin.platform_job ORDER BY id`,
 requests:await service.db.admin`SELECT public_id,pair_id,state,decided_at,row_version FROM feishu_admin.ct_request ORDER BY id`,
 receipts:await service.db.admin`SELECT public_id,tenant_id,member_id,operation_id,response_kind,response_key_ref,result_ref FROM feishu_admin.ct_idempotency ORDER BY id`,
 audit:await service.db.admin`SELECT action,object_key,changes FROM feishu_admin.audit_event WHERE action LIKE 'contacts.%' ORDER BY id`,
 events:await service.db.admin`SELECT event_type,payload FROM feishu_admin.outbox_event WHERE event_type LIKE 'contacts.%' ORDER BY id`,
})})
afterAll(async()=>{if(service)await service.close();for(const[name,value]of Object.entries(saved))if(value===undefined)delete process.env[name];else process.env[name]=value})
async function actor(){const browser=await service.browser(),account=await service.account(browser,{provenPassword:true});return{browser,account,headers:{cookie:account.cookie,'x-account-context':account.session.public_id}}}
type Actor=Awaited<ReturnType<typeof actor>>
async function request(actor:Actor,operation:string,body?:unknown,key=randomUUID()){
 const response=await fetch(service.base+routes[operation],{method:body===undefined?'GET':'POST',headers:{...actor.headers,...(body===undefined?{}:{'content-type':'application/json',origin:service.base,'x-csrf-token':actor.browser.csrf,'idempotency-key':key})},...(body===undefined?{}:{body:JSON.stringify(body)})})
 return{status:response.status,body:await response.json()}
}
function success(result:any){expect(result.body,JSON.stringify(result.body)).toMatchObject({ok:true});return result.body.data}
async function stored(actor:Actor){return await service.db.admin`SELECT discover_phone,discover_email,allow_requests,starred_notifications,row_version FROM feishu_admin.ct_preferences WHERE tenant_id=${actor.account.tenant.id} AND member_id=${actor.account.member.id}`}

async function channel(a:Actor,kind='email',options:{index?:boolean,hash?:string,verified?:Date}={}){
 const db=service.db.admin,hash=options.hash??randomBytes(32).toString('base64url'),at=options.verified??new Date(Date.now()-60000)
 const[f]=await db`INSERT INTO feishu_admin.auth_flow(public_id,browser_session_id,intent,return_path,expires_at) VALUES (${randomUUID()},${a.browser.id},'login','/',now()+interval '1 hour') RETURNING id`
 const[i]=await db`INSERT INTO feishu_admin.login_identifier(kind,issuer,normalized_hmac,ciphertext,key_ref) VALUES (${kind},${kind==='email'?'email:exact-local':'phone:e164'},${hash},${Buffer.from('controlled-test-cipher')},'lark.auth.identifier') RETURNING id`
 const[b]=await db`INSERT INTO feishu_admin.tenant_account_identifier(tenant_id,tenant_account_id,identifier_id,verified_at,bound_at,verification_flow_id) VALUES (${a.account.tenant.id},${a.account.account.id},${i!.id},${at},${at},${f!.id}) RETURNING id`
 if(options.index!==false)await db`INSERT INTO feishu_admin.ct_verified_channel(tenant_id,member_id,public_id,kind,lookup_hmac,verified_at) VALUES (${a.account.tenant.id},${a.account.member.id},${randomUUID()},${kind},${Buffer.from(hash,'base64url').toString('hex')},${at})`
 return{identifier:i!,binding:b!,at,hash}
}

async function enqueue(a:Actor,accountId=a.account.account.id as string){
 const release=await service.application.snapshot(),result=await executeFragmentCommand({fragmentUuid:'platformjobs__enqueue_contact_channel',params:{tenant_id:a.account.tenant.id,account_id:accountId}},{...service.application.runtime,loadApiJson:release.loadApiJson,context:createExecutionContext({entrypoint:'internal',principal:{tenantId:a.account.tenant.id as string}})})
 return result.data.job_id as string
}
async function work(){const sql=await openWorkerDatabase(service.db.workerUrl,2);try{const worker=new DslWorker(sql,'contacts-index-test',service.application.snapshot,service.application.runtime,e=>recordLarkEvidence('worker',e));return await worker.runOnce()}finally{await sql.end()}}
async function index(a:Actor){return service.db.admin`SELECT kind,lookup_hmac,verified_at,revoked_at,row_version FROM feishu_admin.ct_verified_channel WHERE tenant_id=${a.account.tenant.id} AND member_id=${a.account.member.id} ORDER BY kind`}
it('LARK-CT-CHANNEL-001: a leased Job copies only current verified Auth digests and commits its receipt with the index',async()=>{
 const a=await actor(),email=await channel(a,'email',{index:false}),phone=await channel(a,'phone',{index:false}),id=await enqueue(a)
 expect(await work()).toBe(true);const rows=await index(a);expect(rows).toHaveLength(2)
 expect(rows.map(r=>({kind:r.kind,hash:r.lookup_hmac,revoked:r.revoked_at,version:r.row_version}))).toEqual([{kind:'email',hash:Buffer.from(email.hash,'base64url').toString('hex'),revoked:null,version:'1'},{kind:'phone',hash:Buffer.from(phone.hash,'base64url').toString('hex'),revoked:null,version:'1'}])
 expect((await service.db.admin`SELECT state FROM feishu_admin.platform_job WHERE public_id=${id}`)[0]!.state).toBe('succeeded')
 expect(await service.db.admin`SELECT consumer FROM feishu_admin.platform_consumer_receipt WHERE consumer='contacts.channel_sync'`).toEqual([{consumer:'contacts.channel_sync'}])
 const response=success(await request(a,'preferencesUpdate',{discover_phone:true,discover_email:true,allow_requests:true,expected_version:0}));expect(response).toMatchObject({discover_phone:true,discover_email:true,version:1})
 assertLarkApiData('preferencesUpdate','Job-created trusted discovery facts enable privacy opt-in without any browser index write',await stored(a),[{discover_phone:true,discover_email:true,allow_requests:true,starred_notifications:true,row_version:'1'}])
})
it('LARK-CT-CHANNEL-002: Web cannot read Worker proof or write indexes and Worker has only bounded proof and index columns',async()=>{
 const a=await actor(),other=await actor();await channel(a,'email',{index:false});await channel(other,'phone',{index:false});const web=await mysqlRole(),worker=await mysqlRole(service.db.workerUrl)
 try{
  await web.query('SET @mokelay_app_tenant_id=?,@mokelay_app_member_id=?',[a.account.tenant.id,a.account.member.id])
  await expect(web.query('CALL read_contact_account_channels(?)',[a.account.account.id])).rejects.toBeDefined()
  await worker.query('SET @mokelay_app_tenant_id=?,@mokelay_app_worker_scope=?',[a.account.tenant.id,'1'])
  const own:any=await worker.query('CALL read_contact_account_channels(?)',[a.account.account.id]);expect(JSON.stringify(own)).toContain('email');expect(JSON.stringify(own)).not.toContain('ciphertext')
  const foreign:any=await worker.query('CALL read_contact_account_channels(?)',[other.account.account.id]);expect(foreign[0]).toEqual([])
  await expect(worker.query('SELECT ciphertext FROM login_identifier')).rejects.toBeDefined()
  await expect(worker.query('UPDATE ct_verified_channel SET member_id=?',[other.account.member.id])).rejects.toBeDefined()
  await expect(worker.query('DELETE FROM ct_verified_channel')).rejects.toBeDefined()
 }finally{await web.close();await worker.close()}
})
it('LARK-CT-CHANNEL-003: repeated jobs for identical current facts preserve index versions and add only their own execution receipts',async()=>{
 const a=await actor();await channel(a,'email',{index:false});await enqueue(a);await work();await enqueue(a);await work()
 expect((await index(a))[0]!.row_version).toBe('1');expect(await service.db.admin`SELECT consumer FROM feishu_admin.platform_consumer_receipt WHERE consumer='contacts.channel_sync'`).toHaveLength(2)
})
it('LARK-CT-CHANNEL-004: delayed old events read the latest binding and can never restore an earlier identifier',async()=>{
 const a=await actor(),db=service.db.admin,old=await channel(a,'email',{index:false}),oldJob=await enqueue(a)
 await db`UPDATE feishu_admin.tenant_account_identifier SET revoked_at=now() WHERE id=${old.binding.id}`
 const next=await channel(a,'email',{index:false});const newest=await enqueue(a)
 await db`UPDATE feishu_admin.platform_job SET available_at=now()+interval '1 hour' WHERE public_id=${oldJob}`
 await work();expect((await index(a))[0]!.lookup_hmac).toBe(Buffer.from(next.hash,'base64url').toString('hex'))
 await db`UPDATE feishu_admin.platform_job SET available_at=now()-interval '1 second' WHERE public_id=${oldJob}`
 await work();expect((await index(a))[0]!.row_version).toBe('1');expect((await db`SELECT state FROM feishu_admin.platform_job WHERE public_id IN (${oldJob},${newest})`).every(r=>r.state==='succeeded')).toBe(true)
})
it('LARK-CT-CHANNEL-005: revoked Auth proof denies immediate opt-in before cleanup and the next job durably revokes the stale index',async()=>{
 const a=await actor(),db=service.db.admin,proof=await channel(a,'email',{index:false});await enqueue(a);await work()
 await db`UPDATE feishu_admin.tenant_account_identifier SET revoked_at=now() WHERE id=${proof.binding.id}`
 expect((await request(a,'preferencesUpdate',{discover_phone:false,discover_email:true,allow_requests:true,expected_version:0})).body).toMatchObject({ok:false,error:{code:'CHANNEL_NOT_VERIFIED'}})
 await enqueue(a);await work();const row=(await index(a))[0]!;expect(row.revoked_at).not.toBeNull();expect(row.row_version).toBe('2')
 await enqueue(a);await work();expect((await index(a))[0]!.row_version).toBe('2')
})
it('LARK-CT-CHANNEL-006: receipt failure rolls back all index changes and retries the same persisted Job successfully',async()=>{
 const a=await actor(),db=service.db.admin;await channel(a,'email',{index:false});const id=await enqueue(a)
 await db.unsafe("CREATE FUNCTION feishu_admin.fail_contact_index_receipt() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.consumer='contacts.channel_sync' THEN RAISE EXCEPTION 'controlled index receipt failure'; END IF; RETURN NEW; END $$")
 await db.unsafe('CREATE TRIGGER fail_contact_index_receipt BEFORE INSERT ON feishu_admin.platform_consumer_receipt FOR EACH ROW EXECUTE FUNCTION feishu_admin.fail_contact_index_receipt()')
 try{await work();expect(await index(a)).toEqual([]);expect(await db`SELECT consumer FROM feishu_admin.platform_consumer_receipt WHERE consumer='contacts.channel_sync'`).toHaveLength(0);expect((await db`SELECT state FROM feishu_admin.platform_job WHERE public_id=${id}`)[0]!.state).toBe('pending')}finally{await db.unsafe('DROP TRIGGER fail_contact_index_receipt ON feishu_admin.platform_consumer_receipt');await db.unsafe('DROP FUNCTION feishu_admin.fail_contact_index_receipt()')}
 await db`UPDATE feishu_admin.platform_job SET available_at=now()-interval '1 second' WHERE public_id=${id}`;await work();expect(await index(a)).toHaveLength(1);expect(await db`SELECT state,attempts FROM feishu_admin.platform_job WHERE public_id=${id}`).toEqual([{state:'succeeded',attempts:2}])
})
it('LARK-CT-CHANNEL-007: a foreign account ID cannot cross the lease tenant and an invalid payload reaches its configured dead-letter limit without business writes',async()=>{
 const a=await actor(),other=await actor(),db=service.db.admin;await channel(other,'email',{index:false});await enqueue(a,other.account.account.id as string);await work();expect(await index(other)).toEqual([])
 const id=randomUUID();await db`INSERT INTO feishu_admin.platform_job(public_id,kind,tenant_id,source_event_id,dedupe_key,payload,max_attempts) VALUES (${id},'contacts.channel_sync',${a.account.tenant.id},${id},${id},'{}',1)`;await work();expect((await db`SELECT state FROM feishu_admin.platform_job WHERE public_id=${id}`)[0]!.state).toBe('dead');expect(await index(a)).toEqual([])
})
it('LARK-CT-CHANNEL-008: ambiguous Auth bindings fail closed and leave neither a partial index nor success receipt',async()=>{
 const a=await actor(),db=service.db.admin;await channel(a,'email',{index:false});await channel(a,'email',{index:false});const id=await enqueue(a);await work();expect(await index(a)).toEqual([]);expect(await db`SELECT consumer FROM feishu_admin.platform_consumer_receipt WHERE consumer='contacts.channel_sync'`).toHaveLength(0);expect((await db`SELECT state FROM feishu_admin.platform_job WHERE public_id=${id}`)[0]!.state).toBe('pending')
})
it('LARK-CT-CHANNEL-009: closed accounts revoke indexed channels without disclosing their credentials',async()=>{
 const a=await actor(),db=service.db.admin;await channel(a,'email',{index:false});await enqueue(a);await work();await db`UPDATE feishu_admin.tenant_account SET status='closed',closed_at=now() WHERE id=${a.account.account.id}`;await enqueue(a);await work();expect((await index(a))[0]!.revoked_at).not.toBeNull();expect((await index(a))[0]!.row_version).toBe('2')
})

it('LARK-CT-CHANNEL-010: independent operator recovers a dead Job with CAS, exact replay and a fresh retry budget after source repair',async()=>{
 const a=await actor(),db=service.db.admin;await channel(a,'email',{index:false});const duplicate=await channel(a,'email',{index:false}),id=await enqueue(a)
 await db`UPDATE feishu_admin.platform_job SET max_attempts=1 WHERE public_id=${id}`;await work();const[row]=await db`SELECT state,row_version FROM feishu_admin.platform_job WHERE public_id=${id}`;expect(row!.state).toBe('dead')
 await db`UPDATE feishu_admin.tenant_account_identifier SET revoked_at=now() WHERE id=${duplicate.binding.id}`
 if(!('operatorUrl' in service.db))throw new Error('Contacts channel maintenance acceptance requires isolated MySQL operator credentials')
 const sql=await openOperatorDatabase(service.db.operatorUrl),params={job_id:id,expected_version:row!.row_version,key:randomUUID(),reason:'Source duplicate corrected'}
 try{
  const first=await executeOperatorCommand(sql,{command:'platform.jobs.retry',params},await service.application.snapshot(),service.application.runtime);expect(first).toMatchObject({ok:true,data:{accepted:true}})
  expect(await executeOperatorCommand(sql,{command:'platform.jobs.retry',params},await service.application.snapshot(),service.application.runtime)).toEqual(first)
  await expect(executeOperatorCommand(sql,{command:'platform.jobs.retry',params:{...params,reason:'Different reason'}},await service.application.snapshot(),service.application.runtime)).rejects.toBeDefined()
 }finally{await sql.end()}
 await work();expect(await index(a)).toHaveLength(1)
 expect(await db`SELECT state,attempts,manual_retry_generation,retry_base_attempts FROM feishu_admin.platform_job WHERE public_id=${id}`).toEqual([{state:'succeeded',attempts:2,manual_retry_generation:1,retry_base_attempts:1}])
})
it('LARK-CT-CHANNEL-011: HTTP and unleased internal calls cannot execute the index maintenance Fragment',async()=>{
 const a=await actor(),release=await service.application.snapshot();await channel(a,'email',{index:false})
 await expect(executeFragmentCommand({fragmentUuid:'contacts__channel_sync_commit',params:{payload:{account_id:a.account.account.id}}},{...service.application.runtime,loadApiJson:release.loadApiJson,context:createExecutionContext({entrypoint:'internal',principal:{tenantId:a.account.tenant.id as string,memberId:a.account.member.id as string}})})).rejects.toBeDefined()
 const response=await fetch(service.base+'/api/lark/contacts__channel_sync_commit',{method:'POST',headers:{...a.headers,'content-type':'application/json'},body:JSON.stringify({account_id:a.account.account.id})});expect((await response.json()).ok).not.toBe(true);expect(await index(a)).toEqual([])
})
it('LARK-CT-CHANNEL-012: two Workers racing the same job commit exactly one index generation and receipt',async()=>{
 const a=await actor(),db=service.db.admin;await channel(a,'email',{index:false});const id=await enqueue(a);await Promise.all([work(),work()]);expect((await index(a))[0]!.row_version).toBe('1');expect(await db`SELECT consumer FROM feishu_admin.platform_consumer_receipt WHERE consumer='contacts.channel_sync'`).toHaveLength(1);expect((await db`SELECT state FROM feishu_admin.platform_job WHERE public_id=${id}`)[0]!.state).toBe('succeeded')
})

it('LARK-CT-CHANNEL-013: packaged Worker process death during receipt insertion rolls back index writes and a new claimant recovers',async()=>{
 const a=await actor(),db=service.db.admin;await channel(a,'email',{index:false});const env:NodeJS.ProcessEnv={...process.env,LARK_WORKER_DATABASE_URL:service.db.workerUrl};delete env.LARK_ASSET_DIR
 await db.unsafe("CREATE FUNCTION public.pause_contact_index_receipt() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.consumer='contacts.channel_sync' THEN PERFORM pg_sleep(8); END IF; RETURN NEW; END $$")
 await db.unsafe('CREATE TRIGGER pause_contact_index_receipt BEFORE INSERT ON feishu_admin.platform_consumer_receipt FOR EACH ROW EXECUTE FUNCTION public.pause_contact_index_receipt()')
 let first:Awaited<ReturnType<typeof startLarkWorker>>|undefined,second:Awaited<ReturnType<typeof startLarkWorker>>|undefined
 try {
  first=await startLarkWorker(env);const id=await enqueue(a);let paused=false
  for(let i=0;i<100;i++){paused=(await db`SELECT count(*)::int AS n FROM performance_schema.threads WHERE PROCESSLIST_USER=${decodeURIComponent(new URL(service.db.workerUrl).username)} AND PROCESSLIST_STATE='User sleep'`)[0]?.n===1;if(paused)break;await new Promise(done=>setTimeout(done,100))}
  expect(paused).toBe(true);const exited=new Promise<void>(done=>first!.child.once('exit',()=>done()));first.child.kill('SIGKILL');await exited
  await db.unsafe('DROP TRIGGER pause_contact_index_receipt ON feishu_admin.platform_consumer_receipt');await db.unsafe('DROP FUNCTION public.pause_contact_index_receipt()')
  expect(await index(a)).toEqual([]);expect(await db`SELECT consumer FROM feishu_admin.platform_consumer_receipt WHERE consumer='contacts.channel_sync'`).toHaveLength(0)
  await db`UPDATE feishu_admin.platform_job SET lease_until=clock_timestamp()-interval '1 second' WHERE public_id=${id}`
  second=await startLarkWorker(env);let row:any
  for(let i=0;i<100;i++){[row]=await db`SELECT state,attempts FROM feishu_admin.platform_job WHERE public_id=${id}`;if(row.state==='succeeded'||row.state==='dead')break;await new Promise(done=>setTimeout(done,100))}
  expect(row).toEqual({state:'succeeded',attempts:2});expect((await index(a))[0]!.row_version).toBe('1');expect(await db`SELECT consumer FROM feishu_admin.platform_consumer_receipt WHERE consumer='contacts.channel_sync'`).toHaveLength(1)
  recordLarkEvidence('worker',{runtime:'packaged Node Worker',kind:'contacts.channel_sync',jobId:id,crashRecovered:true,job:row,indexes:await index(a),receipts:await db`SELECT consumer,result_hash FROM feishu_admin.platform_consumer_receipt WHERE consumer='contacts.channel_sync'`})
 }finally{if(first)await stopLarkProcess(first.child);if(second)await stopLarkProcess(second.child);await db.unsafe('DROP TRIGGER IF EXISTS pause_contact_index_receipt ON feishu_admin.platform_consumer_receipt');await db.unsafe('DROP FUNCTION IF EXISTS public.pause_contact_index_receipt()')}
},120000)
it('LARK-CT-CHANNEL-014: an old claimant cannot commit candidate indexes after a newer lease generation',async()=>{
 const a=await actor(),db=service.db.admin;await channel(a,'email',{index:false});const id=await enqueue(a),sql=await openWorkerDatabase(service.db.workerUrl,2)
 if(!(sql instanceof MysqlWorkerDatabase)){await sql.end();throw new Error('This acceptance requires the MySQL lease store')}
 try {
  const oldStore=new MysqlPersistentJobStore(sql,'old-contact-worker'),newStore=new MysqlPersistentJobStore(sql,'new-contact-worker'),oldLease=(await oldStore.claim('contacts.channel_sync',60,10))!
  await db`UPDATE feishu_admin.platform_job SET lease_until=clock_timestamp()-interval '1 second' WHERE public_id=${id}`
  const newLease=(await newStore.claim('contacts.channel_sync',60,10))!;expect(newLease.lease_token).not.toBe(oldLease.lease_token)
  const release=await service.application.snapshot()
  const complete=(store:MysqlPersistentJobStore,lease:typeof oldLease)=>store.complete(lease,'a'.repeat(64),async tx=>{
   const context=createExecutionContext({entrypoint:'worker',releaseId:release.releaseId,principal:{tenantId:String(lease.tenant_id)},databaseScope:{worker:true},job:{publicId:lease.public_id,kind:lease.kind,owner:lease.lease_owner,token:lease.lease_token,attempt:lease.attempts,workerRole:'default',phase:'commit'}})
   tx.context=context
   return(await executeFragmentCommand({fragmentUuid:'contacts__channel_sync_commit',params:{payload:lease.payload}},{...service.application.runtime,context,loadApiJson:release.loadApiJson,
    executeTransaction:async(datasource,run,options)=>{expect(datasource).toBe('Lark');await initializeTransactionContext(tx.execute,{...options,rls:true,context},'Lark');return run(tx.execute)},
    executeSql:async()=>{throw new Error('Writes must use the leased transaction')}
   })).data
  })
  expect(await oldStore.renew(oldLease)).toBe(false)
  await expect(complete(oldStore,oldLease)).rejects.toMatchObject({code:'JOB_LEASE_LOST'})
  expect(await index(a)).toEqual([]);expect(await db`SELECT consumer FROM feishu_admin.platform_consumer_receipt WHERE consumer='contacts.channel_sync'`).toHaveLength(0)
  expect((await db`SELECT state,lease_token FROM feishu_admin.platform_job WHERE public_id=${id}`)[0]).toEqual({state:'running',lease_token:newLease.lease_token})
  expect(await complete(newStore,newLease)).toMatchObject({replayed:false,state:'succeeded'});expect((await index(a))[0]!.row_version).toBe('1')
  expect(await db`SELECT consumer FROM feishu_admin.platform_consumer_receipt WHERE consumer='contacts.channel_sync'`).toHaveLength(1)
  expect(await complete(newStore,newLease)).toEqual({replayed:true});expect((await index(a))[0]!.row_version).toBe('1')
  recordLarkEvidence('worker',{kind:'contacts.channel_sync',oldGenerationRejected:true,receiptReplayed:true,indexes:await index(a)})
 }finally{await sql.end()}
})

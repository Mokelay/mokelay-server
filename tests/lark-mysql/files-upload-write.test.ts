import { randomBytes,randomUUID } from 'node:crypto'
import { afterAll,afterEach,beforeAll,expect,it } from 'vitest'
import type { SQL } from 'drizzle-orm'
import { MySqlDialect } from 'drizzle-orm/mysql-core'
import { executeDatasourceTransaction } from 'mokelay-server-core/utils/db'
import type { OrchestrationHandlerOptions } from 'mokelay-server-core/utils/orchestration-schema'
import { executeFragmentCommand } from 'mokelay-server-core/utils/orchestration'
import { createExecutionContext } from 'mokelay-server-core/utils/execution-context'
import { createLarkMysqlTestDatabase } from '../helpers/lark-mysql'
import { recordLarkEvidence } from '../helpers/lark-evidence'
import {candidateCapabilities,loadApiJson,limits} from '../helpers/files-upload-write-authorization'
let db:Awaited<ReturnType<typeof createLarkMysqlTestDatabase>>
beforeAll(async()=>{db=await createLarkMysqlTestDatabase()},120000)
afterAll(async()=>{await db?.close()})
const hash='a'.repeat(64),T=(name:string)=>({template:'{{'+name+'}}'})
async function person(){
 const[t]=await db.admin`INSERT INTO feishu_admin.tenant(code,name) VALUES(${randomUUID()},'Files PUT') RETURNING id`
 const tenant=String(t!.id)
 const[m]=await db.admin`INSERT INTO feishu_admin.member(tenant_id,public_id,display_name,account_status) VALUES(${tenant},${randomUUID()},'PUT actor','active') RETURNING id,public_id`
 const[a]=await db.admin`INSERT INTO feishu_admin.tenant_account(tenant_id,member_id,status) VALUES(${tenant},${m!.id},'active') RETURNING id`
 await db.admin`INSERT INTO feishu_admin.tenant_account_credential(tenant_id,tenant_account_id,kind,credential_key,status,verifier,enabled_at) VALUES(${tenant},${a!.id},'password',${randomUUID()},'enabled','synthetic-password',now())`
 const[b]=await db.admin`INSERT INTO feishu_admin.browser_session(binding_hash,display_name,expires_at) VALUES(${randomBytes(32).toString('hex')},'PUT browser',now()+interval '1 hour') RETURNING id,public_id`
 const[s]=await db.admin`INSERT INTO feishu_admin.login_session(tenant_id,member_id,tenant_account_id,browser_session_id,token_hash,auth_method,expires_at,token_family_id,auth_version,auth_level,auth_time,absolute_expires_at,idle_expires_at) VALUES(${tenant},${m!.id},${a!.id},${b!.id},${randomBytes(32).toString('hex')},'password',now()+interval '1 hour',${randomUUID()},1,'single',now(),now()+interval '1 day',now()+interval '1 hour') RETURNING id`
 const context=createExecutionContext({entrypoint:'internal',releaseId:'files-put-candidate',principal:{tenantId:tenant,memberId:String(m!.id),memberPublicId:String(m!.public_id),accountId:String(a!.id),sessionId:String(s!.id),authVersion:'1',sessionGeneration:'1',authLevel:'single'},browser:{id:String(b!.id),publicId:String(b!.public_id)}})
 return{tenant,member:String(m!.id),session:String(s!.id),context}
}
type Person=Awaited<ReturnType<typeof person>>
async function quota(p:Person,limit='100',period='total',code='storage.bytes'){
 const[s]=await db.admin`INSERT INTO feishu_admin.scope_set(tenant_id,name,base_mode) VALUES(${p.tenant},'PUT shared pool','all') RETURNING id`
 const[r]=await db.admin`INSERT INTO feishu_admin.quota_rule(tenant_id,scope_id,quota_code,period,limit_value,priority,enforcement) VALUES(${p.tenant},${s!.id},${code},${period},${limit},100,'block') RETURNING id`;return String(r!.id)
}
async function run(p:Person,id:string,params:any,root?:any,extra:Partial<OrchestrationHandlerOptions>={}){const r=await executeFragmentCommand({fragmentUuid:id,params},{context:p.context,resolveCapabilities:candidateCapabilities,loadApiJson:async name=>name===root?.uuid?root:loadApiJson(name),limits,...extra});return r.data as any}
async function create(p:Person,bytes=40,purpose='task',target_id:string|null=null){return run(p,'files__upload_create',{input:{purpose,target_id,name:'bytes.txt',bytes,mime_type:'text/plain',sha256:hash},key:randomUUID(),bucket:'private-files',link_session_hash:null})}
function operation(p:Person,leaf:string,params:any,failAfter=false,extra:Partial<OrchestrationHandlerOptions>={}){
 const proof={fragmentUuid:'files__upload_subject',params:{upload_id:params.upload_id}},call=(uuid:string,id:string,args:any,next:string|null,scope?:any)=>({uuid,functionName:'executeFragment',inputs:{fragmentUuid:id,params:args,...scope},outputs:['result'],nextBlock:next})
 const same=(field:string)=>({uuid:'same_'+field,functionName:'assert',inputs:{condition:{...T('blocks.authorize.outputs.result.'+field),processors:[{processor:'compare',param:{operator:'eq',type:'strict',value:T('blocks.context.outputs.result.'+field)}}]},code:'FILE_UNAVAILABLE'},outputs:[],nextBlock:field==='ownerTenantId'?'same_ownerMemberId':'command'})
 const root={schemaVersion:2,module:'files',uuid:'files__put_test',fragment:true,params:[],transaction:{datasource:'Lark',isolationLevel:'read committed',retries:0},blocks:[{uuid:'starter',nextBlock:'context'},call('context','files__upload_write_context',{upload_id:params.upload_id},'authorize',{readScope:proof}),call('authorize','files__target_authorize',{purpose:T('blocks.context.outputs.result.purpose'),target_id:T('blocks.context.outputs.result.target_id'),link_session_hash:null},'same_ownerTenantId'),same('ownerTenantId'),same('ownerMemberId'),call('command',leaf,leaf==='platformadministration__file_quota_cancel'?{tenant_id:params.tenant_id,object_id:params.object_id,at:params.at}:params,failAfter?'fail':null,{writeScope:proof}),...(failAfter?[{uuid:'fail',functionName:'assert',inputs:{condition:false,code:'FILE_UNAVAILABLE'},outputs:[],nextBlock:null}]:[])],response:T('blocks.command.outputs.result')}
 return run(p,root.uuid,{},root,extra)
}
const reserve=(p:Person,upload_id:string)=>operation(p,'files__upload_write_reserve',{upload_id})
const commit=(p:Person,c:any,extra:any={},fail=false,runtime:Partial<OrchestrationHandlerOptions>={})=>operation(p,'files__upload_write_commit',{upload_id:c.upload_id,candidate_id:c.candidate_id,actual_bytes:c.expected_bytes,actual_sha256:c.expected_sha256,version_key:'provider-version',...extra},fail,runtime)
async function snapshot(){return{
 objects:await db.admin`SELECT id,public_id,tenant_id,resource_id,size_bytes,sha256,object_key,version_key,bytes_committed_at,object_state,scan_state,scan_version,row_version FROM feishu_admin.stored_object ORDER BY id`,
 uploads:await db.admin`SELECT id,public_id,stored_object_id,expected_bytes,expected_sha256,state,completed_at,row_version FROM feishu_admin.file_upload ORDER BY id`,
 resources:await db.admin`SELECT id,tenant_id,size_bytes,status,row_version FROM feishu_admin.managed_resource ORDER BY id`,
 quota:await db.admin`SELECT id,quota_rule_id,stored_object_id,window_start,quota_code_snapshot,period_snapshot,quantity,status,row_version FROM feishu_admin.quota_reservation ORDER BY id`,
 jobs:await db.admin`SELECT id,public_id,tenant_id,kind,payload,state,available_at,row_version FROM feishu_admin.platform_job ORDER BY id`,
 messenger:await db.admin`SELECT id,public_id,storage_key,size_bytes,sha256,state,row_version FROM feishu_admin.msg_upload ORDER BY id`,
}}
afterEach(async()=>recordLarkEvidence('database',{scope:'Internal Files PUT JSON primitives, full target/session reauthorization + restricted MySQL; not public API/physical provider acceptance',...await snapshot()}))
it('FILES-PUT-001: DB candidate job precedes I/O; exact bytes, immutable time, resource and quota commit atomically',async()=>{
 const p=await person();await quota(p);const u=await create(p),before=await snapshot(),c=await reserve(p,u.upload_id),reserved=await snapshot()
 expect(c.object_key).toBe(`lark/${p.tenant}/objects/${c.candidate_key}`);expect(c.candidate_key).toMatch(/^[a-f0-9-]{36}$/);expect(reserved.objects).toEqual(before.objects);expect(reserved.uploads).toEqual(before.uploads)
 const[remaining]=await db.admin`SELECT TIMESTAMPDIFF(SECOND,UTC_TIMESTAMP(6),available_at) AS seconds FROM feishu_admin.platform_job WHERE public_id=${c.candidate_id}`;expect(Number(remaining!.seconds)).toBeGreaterThanOrEqual(290);expect(Number(remaining!.seconds)).toBeLessThanOrEqual(300);const j=reserved.jobs.at(-1)!;expect(j).toMatchObject({public_id:c.candidate_id,tenant_id:p.tenant,kind:'files.gc',state:'pending',payload:{object_id:u.object.object_id,upload_id:u.upload_id,candidate_key:c.candidate_key,object_version:'1',upload_version:'1',scan_version:'1'}})
 const r=await commit(p,c),saved=await snapshot();expect(r).toMatchObject({committed:true,object_version:'2',candidate_key:c.candidate_key});expect(saved.objects.at(-1)).toMatchObject({size_bytes:'40',sha256:hash,object_key:c.object_key,version_key:'provider-version',object_state:'uploading',scan_state:'pending',scan_version:'1',row_version:'2'});expect(saved.objects.at(-1)!.bytes_committed_at).not.toBeNull();expect(saved.uploads.at(-1)).toMatchObject({state:'uploaded',completed_at:null,row_version:'2'});expect(saved.resources.at(-1)).toMatchObject({size_bytes:'40'});expect(saved.quota.at(-1)).toMatchObject({quantity:'40.000000',status:'committed'});expect(saved.jobs).toEqual(reserved.jobs)
 await expect(commit(p,c)).rejects.toMatchObject({data:{code:'VERSION_CONFLICT'}});expect(await snapshot()).toEqual(saved)
})
it('FILES-PUT-002: two persisted candidates race, exactly one canonical key wins and losing GC survives',async()=>{
 const p=await person();await quota(p);const u=await create(p),a=await reserve(p,u.upload_id),b=await reserve(p,u.upload_id),results=await Promise.allSettled([commit(p,a),commit(p,b)]),saved=await snapshot()
 expect(results.filter(r=>r.status==='fulfilled')).toHaveLength(1);expect(results.find(r=>r.status==='rejected')).toMatchObject({reason:{data:{code:'VERSION_CONFLICT'}}});const winner=results[0]!.status==='fulfilled'?a:b;expect(saved.objects.at(-1)!.object_key).toBe(winner.object_key);expect(saved.quota.filter(q=>q.stored_object_id===saved.objects.at(-1)!.id)).toHaveLength(1);expect(saved.jobs.filter(j=>[a.candidate_id,b.candidate_id].includes(j.public_id))).toHaveLength(2)
})
it('FILES-PUT-003: byte/hash mismatch, forged candidate and post-write parent failure leave exact prior DB state',async()=>{
 const p=await person();await quota(p);const u=await create(p),c=await reserve(p,u.upload_id),before=await snapshot()
 await expect(commit(p,c,{actual_bytes:39})).rejects.toThrow();expect(await snapshot()).toEqual(before)
 await expect(commit(p,c,{actual_sha256:'b'.repeat(64)})).rejects.toThrow();expect(await snapshot()).toEqual(before)
 await expect(commit(p,c,{candidate_id:randomUUID()})).rejects.toThrow();expect(await snapshot()).toEqual(before)
 await expect(commit(p,c,{},true)).rejects.toMatchObject({data:{code:'FILE_UNAVAILABLE'}});expect(await snapshot()).toEqual(before)
})
it('FILES-PUT-004: cancelled upload and expired/claimed candidate cannot revive or commit bytes',async()=>{
 const p=await person();const u=await create(p),c=await reserve(p,u.upload_id);await db.admin`UPDATE feishu_admin.file_upload SET state='cancelled' WHERE public_id=${u.upload_id}`;let before=await snapshot();await expect(commit(p,c)).rejects.toMatchObject({data:{code:'VERSION_CONFLICT'}});expect(await snapshot()).toEqual(before)
 const v=await create(p),d=await reserve(p,v.upload_id);await db.admin`UPDATE feishu_admin.platform_job SET available_at=now()-interval '1 second' WHERE public_id=${d.candidate_id}`;before=await snapshot();await expect(commit(p,d)).rejects.toMatchObject({data:{code:'UPLOAD_EXPIRED'}});expect(await snapshot()).toEqual(before)
 await db.admin`UPDATE feishu_admin.platform_job SET state='running',lease_owner='put-race-worker',lease_token=${randomUUID()},lease_until=now()+interval '1 minute',available_at=now()+interval '5 minutes' WHERE public_id=${d.candidate_id}`;before=await snapshot();await expect(commit(p,d)).rejects.toMatchObject({data:{code:'VERSION_CONFLICT'}});expect(await snapshot()).toEqual(before)
})
it('FILES-PUT-005: new/lowered rules after reservation are rechecked; rejection rolls back bytes and all reservations',async()=>{
 const p=await person(),u=await create(p),c=await reserve(p,u.upload_id),rule=await quota(p,'39');let before=await snapshot();await expect(commit(p,c)).rejects.toMatchObject({data:{code:'QUOTA_EXCEEDED'}});expect(await snapshot()).toEqual(before)
 await db.admin`UPDATE feishu_admin.quota_rule SET limit_value=100 WHERE id=${rule}`;await commit(p,c)
 const q=await person(),r=await quota(q,'100'),v=await create(q),d=await reserve(q,v.upload_id);await db.admin`UPDATE feishu_admin.quota_rule SET limit_value=39 WHERE id=${r}`;before=await snapshot();await expect(commit(q,d)).rejects.toMatchObject({data:{code:'QUOTA_EXCEEDED'}});expect(await snapshot()).toEqual(before)
})
it('FILES-PUT-006: successful DB-window commitment releases old unused period hold and charges current period once',async()=>{
 const p=await person();await quota(p,'100','day');const u=await create(p),c=await reserve(p,u.upload_id)
 await db.admin`UPDATE feishu_admin.quota_reservation SET window_start=date_sub(window_start,interval 1 day),idempotency_key=concat('previous:',idempotency_key) WHERE tenant_id=${p.tenant}`
 await commit(p,c);const rows=await db.admin`SELECT status,quantity,window_start FROM feishu_admin.quota_reservation WHERE tenant_id=${p.tenant} ORDER BY id`;expect(rows).toHaveLength(2);expect(rows.map(x=>[x.status,x.quantity])).toEqual([['released','40.000000'],['committed','40.000000']]);expect(new Date(String(rows[1]!.window_start)).getTime()-new Date(String(rows[0]!.window_start)).getTime()).toBe(86400000)
})
it('FILES-PUT-007: revoked real session and another actor cannot reserve or commit an existing candidate',async()=>{
 const p=await person(),other=await person(),u=await create(p),c=await reserve(p,u.upload_id);let before=await snapshot();await expect(reserve(other,u.upload_id)).rejects.toThrow();await expect(commit(other,c)).rejects.toThrow();expect(await snapshot()).toEqual(before)
 await db.admin`UPDATE feishu_admin.login_session SET revoked_at=now(),revoked_reason='test' WHERE id=${p.session}`;before=await snapshot();await expect(commit(p,c)).rejects.toMatchObject({data:{code:'UNAUTHENTICATED'}});expect(await snapshot()).toEqual(before)
})
it('FILES-PUT-008: zero bytes commits physical timestamp without positive allocation and cancellation only releases held',async()=>{
 const p=await person();await quota(p);const u=await create(p,0),c=await reserve(p,u.upload_id);await commit(p,c,{version_key:null});expect((await snapshot()).objects.at(-1)).toMatchObject({size_bytes:'0',version_key:null,sha256:hash});expect((await snapshot()).objects.at(-1)!.bytes_committed_at).not.toBeNull()
 const v=await create(p),d=await reserve(p,v.upload_id);await db.admin`UPDATE feishu_admin.stored_object SET object_state='deleting' WHERE public_id=${d.object_id}`
 await operation(p,'platformadministration__file_quota_cancel',{upload_id:v.upload_id,tenant_id:p.tenant,object_id:d.object_id,at:new Date().toISOString()});const rows=await db.admin`SELECT status,quantity FROM feishu_admin.quota_reservation WHERE tenant_id=${p.tenant} ORDER BY id`;expect(rows).toEqual([{status:'committed',quantity:'0.000000'},{status:'released',quantity:'40.000000'}])
})
async function group(p:Person){
 const settings={edit_info:'all',invite:'all',speak:'all',mention_all:'all',urgent:'all',pin:'all',announcement:'all',join_approval:false,history_visible:true,searchable:false,mode:'dialogue',version:1}
 const[c]=await db.admin`INSERT INTO feishu_admin.msg_conversation(public_id,owner_tenant_id,owner_member_id,kind,name,next_seq,member_limit,settings,active_member_count) VALUES(${randomUUID()},${p.tenant},${p.member},'group','PUT group',1,5000,${JSON.stringify(settings)},1) RETURNING id,public_id`
 const[participant]=await db.admin`INSERT INTO feishu_admin.msg_participant(public_id,conversation_id,identity_tenant_id,member_id,role,history_from_seq,joined_at,membership_version) VALUES(${randomUUID()},${c!.id},${p.tenant},${p.member},'owner',1,now(),1) RETURNING id`
 await db.admin`INSERT INTO feishu_admin.msg_membership_epoch(public_id,conversation_id,participant_id,membership_version,valid_from_version,history_from_seq,unread_from_seq,joined_at) VALUES(${randomUUID()},${c!.id},${participant!.id},1,1,1,1,now())`
 return String(c!.public_id)
}
it('FILES-PUT-009: Messenger bytes projection stays uploading; failed projection rolls back canonical object and quota',async()=>{
 const p=await person();await quota(p);const target=await group(p),u=await create(p,40,'messenger',target),c=await reserve(p,u.upload_id);await commit(p,c)
 expect((await snapshot()).messenger.at(-1)).toMatchObject({public_id:u.upload_id,storage_key:c.object_key,size_bytes:'40',sha256:hash,state:'uploading',row_version:'2'})
 const v=await create(p,40,'messenger',target),d=await reserve(p,v.upload_id);await db.admin`DELETE FROM feishu_admin.msg_upload WHERE public_id=${v.upload_id}`;const before=await snapshot();await expect(commit(p,d)).rejects.toMatchObject({data:{code:'FILE_SCAN_OBSOLETE'}});expect(await snapshot()).toEqual(before)
})
it('FILES-PUT-010: Docs storage and docs metrics commit once together; failing second metric leaves both unconsumed',async()=>{
 const p=await person();await quota(p);await quota(p,'100','total','docs.bytes')
 await db.admin`INSERT INTO feishu_admin.doc_policy(tenant_id) VALUES(${p.tenant})`
 const[s]=await db.admin`INSERT INTO feishu_admin.doc_space(tenant_id,kind,name,owner_member_id) VALUES(${p.tenant},'shared','PUT Docs',${p.member}) RETURNING id`
 const target=randomUUID(),[m]=await db.admin`INSERT INTO feishu_admin.managed_resource(tenant_id,kind,external_key,title,owner_member_id) VALUES(${p.tenant},'doc',${'docs:'+target},'PUT Docs',${p.member}) RETURNING id`
 await db.admin`INSERT INTO feishu_admin.doc_resource(public_id,tenant_id,managed_resource_id,space_id,kind,title,owner_member_id) VALUES(${target},${p.tenant},${m!.id},${s!.id},'document','PUT Docs',${p.member})`
 const u=await create(p,40,'docs',target),c=await reserve(p,u.upload_id);await commit(p,c);let q=await db.admin`SELECT quota_code_snapshot,status,quantity FROM feishu_admin.quota_reservation WHERE tenant_id=${p.tenant} ORDER BY id`;expect(q).toEqual([{quota_code_snapshot:'storage.bytes',status:'committed',quantity:'40.000000'},{quota_code_snapshot:'docs.bytes',status:'committed',quantity:'40.000000'}])
 const v=await create(p,40,'docs',target),d=await reserve(p,v.upload_id);await db.admin`UPDATE feishu_admin.quota_rule SET limit_value=60 WHERE tenant_id=${p.tenant} AND quota_code='docs.bytes'`;const before=await snapshot();await expect(commit(p,d)).rejects.toMatchObject({data:{code:'QUOTA_EXCEEDED'}});expect(await snapshot()).toEqual(before)
})
it('FILES-PUT-011: DB BIGINT snapshots above 2^53 remain exact in candidate payload and CAS increments',async()=>{
 const p=await person(),objectId=randomUUID(),uploadId=randomUUID(),huge='9007199254740993'
 const[r]=await db.admin`INSERT INTO feishu_admin.managed_resource(tenant_id,kind,external_key,title,owner_member_id) VALUES(${p.tenant},'file',${'files:'+objectId},'Exact version',${p.member}) RETURNING id`
 const[o]=await db.admin`INSERT INTO feishu_admin.stored_object(public_id,tenant_id,resource_id,provider,bucket,object_key,content_type,size_bytes,original_name,scan_state,object_state,scan_version,row_version,expires_at) VALUES(${objectId},${p.tenant},${r!.id},'s3','private-files',${'lark/'+p.tenant+'/objects/'+objectId},'text/plain',0,'Exact version','pending','uploading',${huge},${huge},now()+interval '1 day') RETURNING id`
 await db.admin`INSERT INTO feishu_admin.file_upload(public_id,tenant_id,stored_object_id,uploader_tenant_id,uploader_member_id,purpose,expected_sha256,expected_bytes,state,idempotency_key,request_hash,row_version,expires_at) VALUES(${uploadId},${p.tenant},${o!.id},${p.tenant},${p.member},'task',${hash},40,'issued',${randomUUID()},${hash},${huge},now()+interval '1 day')`
 const c=await reserve(p,uploadId);expect(c).toMatchObject({upload_version:huge,object_version:huge,scan_version:huge});const out=await commit(p,c);expect(out.object_version).toBe('9007199254740994');const saved=await snapshot();expect(saved.objects.at(-1)).toMatchObject({row_version:'9007199254740994',scan_version:huge});expect(saved.uploads.at(-1)!.row_version).toBe('9007199254740994');expect(saved.jobs.at(-1)!.payload).toMatchObject({upload_version:huge,object_version:huge,scan_version:huge})
})
it('FILES-PUT-012: DB-window guard rejects crossing midnight without modifying reservation or object history',async()=>{
 const p=await person(),[clock]=await db.admin`SELECT UTC_TIMESTAMP(6) AS at,DATE_ADD(UTC_TIMESTAMP(6),INTERVAL 1 DAY) AS tomorrow`,before=await snapshot()
 const at=new Date(String(clock!.at)).toISOString(),tomorrow=new Date(String(clock!.tomorrow)).toISOString()
 expect(await run(p,'files__upload_write_clock_guard',{at,latest:at})).toEqual({current:true})
 await expect(run(p,'files__upload_write_clock_guard',{at,latest:tomorrow})).rejects.toMatchObject({data:{code:'VERSION_CONFLICT'}});expect(await snapshot()).toEqual(before)
})
const deferred=()=>{let resolve!:()=>void;const promise=new Promise<void>(done=>{resolve=done});return{promise,resolve}}
function lockRuntime(onLock:(table:string,mode:string)=>Promise<void>):Partial<OrchestrationHandlerOptions>{return{executeTransaction:async(datasource,callback,options)=>executeDatasourceTransaction(datasource,async execute=>callback(async <R extends Record<string,unknown>>(query:SQL)=>{
 const compiled=new MySqlDialect().sqlToQuery(query),result=await execute<R>(query),table=compiled.sql.match(/FROM\s+`feishu_admin`\.`(msg_conversation|msg_upload|stored_object)`/i),mode=compiled.sql.match(/FOR (SHARE|UPDATE)/i)
 if(table&&mode)await onLock(table[1]!,mode[1]!.toLowerCase());return result
 }),options)}}
it('FILES-PUT-013: concurrent Messenger PUTs respect target authorization lock and serialize upload before object without reverse locks',async()=>{
 const p=await person();await quota(p);const target=await group(p),u=await create(p,40,'messenger',target),a=await reserve(p,u.upload_id),b=await reserve(p,u.upload_id),held=deferred(),resume=deferred(),trace:string[][]=[[],[]];let first=true
 const hooks=(index:number)=>lockRuntime(async(table,mode)=>{trace[index]!.push(table+':'+mode);if(index===0&&first&&table==='msg_conversation'&&mode==='update'){first=false;held.resolve();await resume.promise}})
 const one=commit(p,a,{},false,hooks(0));await Promise.race([held.promise,one.then(()=>{throw Error('First target lock was not reached')})]);const two=commit(p,b,{},false,hooks(1)),settled=Promise.allSettled([one,two]);let waits=0
 try{const until=Date.now()+3000;do{const[row]=await db.admin`SELECT COUNT(*) AS count FROM performance_schema.data_lock_waits`;waits=Number(row!.count);if(waits)break;await new Promise(done=>setTimeout(done,20))}while(Date.now()<until);expect(waits).toBeGreaterThan(0)}finally{resume.resolve()}
 const results=await settled;expect(results.map(r=>r.status)).toEqual(['fulfilled','rejected']);expect(results[1]).toMatchObject({reason:{data:{code:'VERSION_CONFLICT'}}})
 for(const locks of trace){expect(locks[0]).toBe('msg_conversation:update');expect(locks).toContain('msg_conversation:share');expect(locks.filter(v=>v==='msg_conversation:update')).toHaveLength(1);expect(locks.indexOf('msg_upload:update')).toBeLessThan(locks.indexOf('stored_object:update'))}
 const saved=await snapshot();expect(saved.objects.at(-1)).toMatchObject({object_key:a.object_key,size_bytes:'40',row_version:'2'});expect(saved.uploads.at(-1)).toMatchObject({state:'uploaded',row_version:'2'});expect(saved.messenger.at(-1)).toMatchObject({storage_key:a.object_key,state:'uploading',row_version:'2'});expect(saved.quota.at(-1)).toMatchObject({status:'committed',quantity:'40.000000'});expect(saved.jobs.filter(j=>[a.candidate_id,b.candidate_id].includes(j.public_id))).toHaveLength(2);recordLarkEvidence('database',{check:'existing target UPDATE authorization serializes PUT commands; downstream scan lock is SHARE and upload precedes object',waits,trace})
},15000)
it('FILES-PUT-014: Messenger PUT and cancel wait in the same upload/object order; both commit and physical quota remains until GC',async()=>{
 const p=await person();await quota(p);const target=await group(p),u=await create(p,40,'messenger',target),c=await reserve(p,u.upload_id),held=deferred(),resume=deferred(),trace:string[]=[];let first=true
 const put=commit(p,c,{},false,lockRuntime(async(table,mode)=>{trace.push(table+':'+mode);if(first&&mode==='update'&&['msg_upload','stored_object'].includes(table)){first=false;held.resolve();await resume.promise}}))
 await Promise.race([held.promise,put.then(()=>{throw Error('PUT did not hold its first write lock')})]);const cancelled=run(p,'files__upload_cancel',{upload_id:u.upload_id}),settled=Promise.allSettled([put,cancelled]);let waits=0
 try{const until=Date.now()+3000;do{const[row]=await db.admin`SELECT COUNT(*) AS count FROM performance_schema.data_lock_waits`;waits=Number(row!.count);if(waits)break;await new Promise(done=>setTimeout(done,20))}while(Date.now()<until);expect(waits).toBeGreaterThan(0)}finally{resume.resolve()}
 const results=await settled;expect(results.map(r=>r.status)).toEqual(['fulfilled','fulfilled']);expect(trace.indexOf('msg_upload:update')).toBeLessThan(trace.indexOf('stored_object:update'))
 const saved=await snapshot();expect(saved.objects.at(-1)).toMatchObject({object_key:c.object_key,size_bytes:'40',sha256:hash,object_state:'deleting',row_version:'3',scan_version:'2'});expect(saved.uploads.at(-1)).toMatchObject({state:'cancelled',row_version:'3'});expect(saved.messenger.at(-1)).toMatchObject({storage_key:c.object_key,state:'cancelled',row_version:'3'});expect(saved.quota.at(-1)).toMatchObject({status:'committed',quantity:'40.000000'});expect(saved.jobs.find(j=>j.public_id===c.candidate_id)).toMatchObject({state:'pending'});recordLarkEvidence('database',{check:'PUT/cancel blocked on the same first lock before canonical byte and quota decisions',waits,trace})
},15000)
it('FILES-PUT-015: unrelated organization quotas never enter the file lock set or receive file charges', async () => {
  const p = await person()
  const unrelated = await quota(p, '1', 'month', 'web.reports')
  const storage = await quota(p, '40')
  const upload = await create(p, 40)
  const candidate = await reserve(p, upload.upload_id)
  expect(await commit(p, candidate)).toMatchObject({ committed: true, object_version: '2' })
  const rows = await db.admin`SELECT quota_rule_id,quota_code_snapshot,status,quantity
    FROM feishu_admin.quota_reservation WHERE tenant_id=${p.tenant} ORDER BY id`
  expect(rows).toHaveLength(1)
  expect(rows[0]).toEqual({
    quota_rule_id: storage, quota_code_snapshot: 'storage.bytes', status: 'committed', quantity: '40.000000',
  })
  const unchanged = await db.admin`SELECT row_version FROM feishu_admin.quota_rule WHERE id=${unrelated}`
  expect(unchanged).toEqual([{ row_version: '1' }])
  await expect(create(p, 1)).rejects.toMatchObject({ data: { code: 'QUOTA_EXCEEDED' } })
})

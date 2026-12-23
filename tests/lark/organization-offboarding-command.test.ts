import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { resolve } from 'node:path'
import { startLarkWeb, startLarkWorker, stopLarkProcess } from '../helpers/lark-process'
import { createCipheriv, createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest'
import { hashPassword } from 'mokelay-server-core/utils/password'
import { authService } from '../helpers/lark-auth'
import { auditedFetch as fetch, recordLarkEvidence, assertLarkApiData } from '../helpers/lark-evidence'
import { DslWorker, openWorkerDatabase, type WorkerDatabase } from '../../server/utils/lark/worker'
const assetDirectory=resolve(process.env.LARK_TEST_ASSET_DIR??'server/assets/lark')
let workerSql:WorkerDatabase
let workerQueryHook:((text:string)=>Promise<void>)|undefined
const workerEvents:any[]=[]
let service:Awaited<ReturnType<typeof authService>>,routes:Record<string,string>,verifier:string
const lookup=randomBytes(32),recoveryKey=randomBytes(32),identifierKey=randomBytes(32),saved:Record<string,string|undefined>={},password='Administration test password with enough entropy!'
const vault=new Map<string,{tenant:string,secret:Buffer}>()
const provider=createServer(async(req,res)=>{let raw='';for await(const chunk of req)raw+=chunk;const body=JSON.parse(raw),entry=vault.get(body.reference);if(!entry||entry.tenant!==body.tenant_id){res.writeHead(403);res.end('{}');return}res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({reference:body.reference,tenant_id:entry.tenant,secret_base64:entry.secret.toString('base64')}))})
beforeAll(async()=>{
 await new Promise<void>(done=>provider.listen(0,'127.0.0.1',done))
 const nativePath=JSON.parse(await readFile(resolve(assetDirectory,'manifest.json'),'utf8')).http.find((e:any)=>e.origin.operationId==='NATIVE_AUTH_AUTHORIZE').path
 for(const[k,v]of Object.entries({LARK_AUTH_SESSION_KEY_B64:randomBytes(32).toString('base64'),LARK_AUTH_NATIVE_AUTHORIZE_URL:'https://auth.example.test'+nativePath,LARK_AUTH_NATIVE_CLIENTS:JSON.stringify([{client_id:'mokelay.ios',platform:'ios',redirect_uris:['https://app.example.test/org/callback']}]),LARK_ORGANIZATION_CURSOR_KEY_B64:randomBytes(32).toString('base64'),LARK_ORGANIZATION_DOMAIN_KEY_B64:randomBytes(32).toString('base64'),LARK_AUTH_RECOVERY_KEY_B64:recoveryKey.toString('base64'),LARK_AUTH_LOOKUP_KEY_B64:lookup.toString('base64'),LARK_AUTH_IDENTIFIER_KEY_B64:identifierKey.toString('base64'),LARK_AUTH_DELIVERY_KEY_B64:randomBytes(32).toString('base64'),LARK_AUTH_VAULT_RESOLVE_URL:`http://127.0.0.1:${(provider.address() as {port:number}).port}/resolve`,LARK_AUTH_VAULT_API_TOKEN:'administration-test-vault'})){saved[k]=process.env[k];process.env[k]=v}
 service=await authService(undefined,assetDirectory);workerSql=await openWorkerDatabase(service.db.workerUrl,4);
 if(service.db.dialect==='mysql'){const database=workerSql as any,transaction=database.transaction.bind(database);database.transaction=(run:any,isolation:any)=>transaction(async(tx:any)=>{const query=tx.query.bind(tx);tx.query=async(text:string,...args:any[])=>{try{const result=await query(text,...args);if(workerQueryHook)await workerQueryHook(text);return result}catch(error){recordLarkEvidence('database',{workerQueryFailure:{code:(error as any).code,sql:text}});throw error}};return run(tx)},isolation)}
 const m=JSON.parse(await readFile(resolve(assetDirectory,'manifest.json'),'utf8'));routes=Object.fromEntries(m.http.map((e:any)=>[e.origin.operationId,e.path]));verifier=await hashPassword(password,{algorithm:'argon2id',memoryKiB:19456,iterations:2})
},120_000)
beforeEach(async()=>{vault.clear();workerEvents.length=0;workerQueryHook=undefined;await service.db.admin`TRUNCATE feishu_admin.tenant,feishu_admin.browser_session,feishu_admin.login_identifier,feishu_admin.auth_event,feishu_admin.auth_idempotency,feishu_admin.platform_job,feishu_admin.platform_consumer_receipt,feishu_admin.auth_rate_limit_bucket CASCADE`})
afterEach(async()=>{if(service)recordLarkEvidence('database',{offboardings:await service.db.admin`SELECT public_id,member_id,receiver_member_id,state,docs_state,messenger_state,tasks_state,calendar_state,files_state,last_error_code,row_version FROM feishu_admin.org_offboarding ORDER BY id`})})
afterAll(async()=>{if(workerSql)await workerSql.end();if(service)await service.close();provider.closeAllConnections();await new Promise<void>(done=>provider.close(()=>done()));for(const[k,v]of Object.entries(saved))if(v===undefined)delete process.env[k];else process.env[k]=v})
type Browser=Awaited<ReturnType<typeof service.browser>>
async function post(b:Browser,operation:string,body:unknown,headers:Record<string,string>={},key=randomUUID()){const response=await fetch(service.base+routes[operation],{method:'POST',headers:{'content-type':'application/json',origin:service.base,cookie:b.cookie,'x-csrf-token':b.csrf,'idempotency-key':key,...headers},body:JSON.stringify(body)});return{response,body:await response.json()}}
async function get(f:{headers:Record<string,string>},operation:string,query:Record<string,string>={}){const response=await fetch(service.base+routes[operation]+'?'+new URLSearchParams(query),{headers:f.headers});return{response,body:await response.json()}}
async function allow(a:any,permission='organization.tenant.manage',base='all',memberId=a.member.id){const db=service.db.admin,[scope]=await db`INSERT INTO feishu_admin.scope_set(tenant_id,name,base_mode) VALUES (${a.tenant.id},'Administration scope',${base}) RETURNING id`,[role]=await db`INSERT INTO feishu_admin.admin_role(tenant_id,code,name) VALUES (${a.tenant.id},${randomUUID()},'Security administrator') RETURNING id`;await db`INSERT INTO feishu_admin.admin_role_grant(tenant_id,role_id,permission_id,scope_id) SELECT ${a.tenant.id},${role!.id},id,${scope!.id} FROM feishu_admin.permission WHERE code=${permission}`;const[assignment]=await db`INSERT INTO feishu_admin.admin_assignment(tenant_id,role_id,member_id) VALUES (${a.tenant.id},${role!.id},${memberId}) RETURNING id`;return{scope:scope!,role:role!,assignment:assignment!}}
function totp(secret:Buffer,offset=0){const bytes=Buffer.alloc(8);bytes.writeBigUInt64BE(BigInt(Math.floor(Date.now()/30000)+offset));const h=createHmac('sha1',secret).update(bytes).digest(),i=h[19]!&15;return((h.readUInt32BE(i)&0x7fffffff)%1000000).toString().padStart(6,'0')}
async function credentials(a:any){const db=service.db.admin,secret=randomBytes(20),ref='vault://lark/auth/totp/'+randomUUID();vault.set(ref,{tenant:a.tenant.id,secret});await db`INSERT INTO feishu_admin.tenant_account_credential(tenant_id,tenant_account_id,kind,credential_key,status,verifier,enabled_at) VALUES (${a.tenant.id},${a.account.id},'password',${randomUUID()},'enabled',${verifier},now()-interval '1 minute')`;await db`INSERT INTO feishu_admin.tenant_account_credential(tenant_id,tenant_account_id,kind,credential_key,status,secret_ref,enabled_at) VALUES (${a.tenant.id},${a.account.id},'totp',${randomUUID()},'enabled',${ref},now()-interval '1 minute')`;await db`UPDATE feishu_admin.tenant_account SET mfa_enabled=true WHERE id=${a.account.id}`;return secret}
async function fixture(permission='organization.tenant.manage',base='all',existing?:any,recovery=false){
 const b=await service.browser(),a=existing??await service.account(b),db=service.db.admin,grant=await allow(a,permission,base),secret=await credentials(a),email=randomUUID()+'@example.test'
 if(a.session)await db`UPDATE feishu_admin.login_session SET revoked_at=now(),revoked_reason='fixture_previous_login' WHERE id=${a.session.id}`
 const flow=await post(b,'AUTH_FLOW_CREATE',{intent:'admin',return_path:'/admin'});expect(flow.body,JSON.stringify(flow.body)).toMatchObject({ok:true});const flowId=flow.body.data.flow_id
 const digest=createHmac('sha256',lookup).update('auth.identifier.v1:email:email:exact-local:'+email).digest('base64url'),nonce=randomBytes(12),cipher=createCipheriv('aes-256-gcm',identifierKey,nonce);cipher.setAAD(Buffer.from('auth.identifier.v1:'+digest));const encrypted=Buffer.concat([cipher.update(email),cipher.final()]),data=Buffer.from('v1.'+Buffer.concat([nonce,cipher.getAuthTag(),encrypted]).toString('base64url'))
 const[i]=await db`INSERT INTO feishu_admin.login_identifier(kind,issuer,normalized_hmac,ciphertext,key_ref) VALUES ('email','email:exact-local',${digest},${data},'lark.auth.identifier') RETURNING id`;await db`INSERT INTO feishu_admin.tenant_account_identifier(tenant_id,tenant_account_id,identifier_id,verified_at,bound_at,verification_flow_id) SELECT ${a.tenant.id},${a.account.id},${i!.id},now(),now(),id FROM feishu_admin.auth_flow WHERE public_id=${flowId}`
 expect((await post(b,'AUTH_PASSWORD_VERIFY',{flow_id:flowId,identifier:{kind:'email',value:email},password})).body).toMatchObject({ok:true,data:{next_action:'VERIFY_MFA'}})
 if(recovery){const batch=randomUUID(),code='CONTROLLED-ADMIN-RECOVERY-CODE',hash=createHmac('sha256',recoveryKey).update(`auth.recovery.v1:${a.account.public_id}:${batch}:${code}`).digest('base64url');await db`UPDATE feishu_admin.tenant_account SET recovery_batch_id=${batch},recovery_codes_acknowledged_at=now() WHERE id=${a.account.id}`;await db`INSERT INTO feishu_admin.mfa_recovery_code(tenant_id,tenant_account_id,batch_id,code_hash) VALUES (${a.tenant.id},${a.account.id},${batch},${hash})`;expect((await post(b,'AUTH_MFA_VERIFY',{flow_id:flowId,method:'recovery_code',value:code})).body).toMatchObject({ok:true,data:{next_action:'COMPLETE'}})}else expect((await post(b,'AUTH_MFA_VERIFY',{flow_id:flowId,method:'totp',value:totp(secret)})).body).toMatchObject({ok:true,data:{next_action:'COMPLETE'}})
 const completed=await post(b,'AUTH_COMPLETE',{flow_id:flowId});expect(completed.body,JSON.stringify(completed.body)).toMatchObject({ok:true,data:{auth_level:'admin_mfa'}});const headers={cookie:b.cookie+'; '+completed.response.headers.getSetCookie().at(-1)!.split(';')[0],'x-account-context':completed.body.data.context_id}
 await db`INSERT INTO feishu_admin.tenant_owner(tenant_id,member_id) VALUES (${a.tenant.id},${a.member.id}) ON CONFLICT DO NOTHING`;return{b,a,grant,secret,email,flowId,headers}
}
type Fixture=Awaited<ReturnType<typeof fixture>>
function success(r:any){expect(r.body,JSON.stringify(r.body)).toMatchObject({ok:true});return r.body.data}
async function member(f:Fixture){const db=service.db.admin,[m]=await db`INSERT INTO feishu_admin.member(tenant_id,public_id,display_name,account_status) VALUES (${f.a.tenant.id},${randomUUID()},'Appointment target','active') RETURNING id,public_id`,[a]=await db`INSERT INTO feishu_admin.tenant_account(tenant_id,member_id,status) VALUES (${f.a.tenant.id},${m!.id},'active') RETURNING id,public_id`;return{tenant:f.a.tenant,member:m!,account:a!}}
async function grant(f:Fixture,operation:string,parameters:Record<string,unknown>,pathParameters:Record<string,unknown>={}){
 const flow=success(await post(f.b,'AUTH_FLOW_CREATE',{intent:'step_up',return_path:'/admin'},f.headers));success(await post(f.b,'AUTH_PASSWORD_VERIFY',{flow_id:flow.flow_id,identifier:{kind:'email',value:f.email},password},f.headers))
 const[row]=await service.db.admin`SELECT last_used_step FROM feishu_admin.tenant_account_credential WHERE tenant_account_id=${f.a.account.id} AND kind='totp'`,step=Math.max(Math.floor(Date.now()/30000),Number(row!.last_used_step)+1),delay=step*30000-Date.now()-30000;if(delay>0)await new Promise(r=>setTimeout(r,delay+50))
 success(await post(f.b,'AUTH_MFA_VERIFY',{flow_id:flow.flow_id,method:'totp',value:totp(f.secret,step-Math.floor(Date.now()/30000))},f.headers))
 const proof=success(await post(f.b,'AUTH_GRANT_CREATE',{flow_id:flow.flow_id,purpose:'organization_admin',operation_input:{operation_id:operation,path_parameters:pathParameters,parameters}},f.headers));expect(proof.purpose).toBe('organization_admin');return{...proof,token:proof.grant_id+'.'+proof.grant_secret,flowId:flow.flow_id}
}

function worker(){return new DslWorker(workerSql,'offboarding-test',service.application.snapshot,service.application.runtime,event=>{workerEvents.push(event);recordLarkEvidence('worker',event)})}
async function admin(){const f=await fixture('organization.member.lifecycle');await allow(f.a,'organization.member.read');await service.db.admin`UPDATE feishu_admin.platform_job SET state='cancelled' WHERE kind LIKE 'auth.%' AND state='pending'`;return f}
async function durable(id:string){return(await service.db.admin`SELECT * FROM feishu_admin.org_offboarding WHERE public_id=${id}`)[0]!}
async function begin(f:Fixture,target:any,receiver:any,key=randomUUID()){
 const input={member_id:target.member.public_id,receiver_member_id:receiver.member.public_id,reason:'Controlled offboarding'},proof=await grant(f,'offboardingCreate',input);
 const request={...input,step_up_grant:proof.token};return{...await post(f.b,'offboardingCreate',request,f.headers,key),request,proof,key}
}
// A full release may have due scheduled Jobs before the offboarding kind.
// Keep the real scheduler and wait for this invocation's target-kind event.
async function runUntilKind(w:DslWorker,kind:string,max=100){
 const start=workerEvents.length;
 for(let i=0;i<max;i++){
  expect(await w.runOnce()).toBe(true);
  const observed=workerEvents.slice(start);
  const unrelatedErrors=observed.filter(e=>e.kind!==kind&&['failed','dead','lease_lost','runtime_error'].includes(e.event));
  expect(unrelatedErrors,JSON.stringify(unrelatedErrors)).toEqual([]);
  if(observed.some(e=>e.kind===kind))return;
 }
 throw new Error('Worker did not execute target kind: '+kind);
}
async function runUntil(id:string,max=100){const w=worker();for(let i=0;i<max;i++){const row=await durable(id);if(!['pending','running'].includes(row.state))return row;expect(await w.runOnce()).toBe(true);const errors=workerEvents.filter(e=>['failed','dead','lease_lost','runtime_error'].includes(e.event));expect(errors,JSON.stringify(errors)).toEqual([])}throw new Error('Offboarding did not finish')}
it('LARK-ORG-OFFBOARD-COMMAND-001: API commits departure, account revocation and durable jobs atomically; Worker completes all five owned phases',async()=>{
 const f=await admin(),target=await member(f),receiver=await member(f),db=service.db.admin;
 const created=await begin(f,target,receiver),data=success(created);expect(data).toMatchObject({member_id:target.member.public_id,receiver_member_id:receiver.member.public_id,state:'pending',docs_state:'pending',messenger_state:'pending',tasks_state:'pending',calendar_state:'pending',files_state:'pending'});
 expect(await db`SELECT account_status,employment_status,departed_at IS NOT NULL AS departed FROM feishu_admin.member WHERE id=${target.member.id}`).toEqual([{account_status:'disabled',employment_status:'departed',departed:true}]);
 expect(await db`SELECT status,auth_version,closed_at IS NOT NULL AS closed FROM feishu_admin.tenant_account WHERE id=${target.account.id}`).toEqual([{status:'closed',auth_version:'2',closed:true}]);
 expect(await db`SELECT kind,state FROM feishu_admin.platform_job WHERE kind LIKE 'organization.offboarding%' ORDER BY kind`).toEqual([{kind:'organization.offboarding',state:'pending'},{kind:'organization.offboarding_watch',state:'pending'}]);
 assertLarkApiData('offboardingCreate','durable offboarding public identity, target and receiver match response',(await db`SELECT o.public_id AS id,m.public_id AS member_id,r.public_id AS receiver_member_id FROM feishu_admin.org_offboarding o JOIN feishu_admin.member m ON m.id=o.member_id JOIN feishu_admin.member r ON r.id=o.receiver_member_id WHERE o.public_id=${data.id}`)[0],{id:data.id,member_id:data.member_id,receiver_member_id:data.receiver_member_id});
 const result=await runUntil(data.id);expect(result).toMatchObject({state:'completed',docs_state:'completed',messenger_state:'completed',tasks_state:'completed',calendar_state:'completed',files_state:'completed',last_error_code:null});
 expect(await db`SELECT status,progress_total,progress_done FROM feishu_admin.admin_job WHERE id=${result.job_id}`).toEqual([{status:'succeeded',progress_total:'5',progress_done:'5'}]);
 expect(await db`SELECT status FROM feishu_admin.resource_transfer WHERE id=${result.transfer_id}`).toEqual([{status:'completed'}]);
 expect(await db`SELECT item_key,status FROM feishu_admin.admin_job_item WHERE job_id=${result.job_id} ORDER BY item_key`).toHaveLength(5);
 const receipt=await db`SELECT id FROM feishu_admin.platform_consumer_receipt WHERE consumer='organization.offboarding'`;expect(receipt.length).toBeGreaterThanOrEqual(5);
 expect(success(await post(f.b,'offboardingCreate',created.request,f.headers,created.key))).toEqual(data);
 expect(await db`SELECT id FROM feishu_admin.org_offboarding`).toHaveLength(1);
},180000)

async function resources(f:Fixture,target:any,receiver:any){
 const db=service.db.admin,tenant=f.a.tenant.id,source=target.member.id;
 await db`INSERT INTO feishu_admin.doc_policy(tenant_id,event_head) VALUES(${tenant},'9007199254740993')`;
 const [space]=await db`INSERT INTO feishu_admin.doc_space(tenant_id,kind,name,owner_member_id) VALUES(${tenant},'personal','Departing workspace',${source}) RETURNING *`;
 const [docProjection]=await db`INSERT INTO feishu_admin.managed_resource(tenant_id,kind,external_key,title,owner_member_id,size_bytes) VALUES(${tenant},'doc',${randomUUID()},'Preserved document',${source},41) RETURNING *`;
 const [doc]=await db`INSERT INTO feishu_admin.doc_resource(tenant_id,managed_resource_id,space_id,kind,title,owner_member_id) VALUES(${tenant},${docProjection!.id},${space!.id},'document','Preserved document',${source}) RETURNING *`;
 const [file]=await db`INSERT INTO feishu_admin.managed_resource(tenant_id,kind,external_key,title,owner_member_id,size_bytes) VALUES(${tenant},'file',${randomUUID()},'Preserved file',${source},123) RETURNING *`;
 const [object]=await db`INSERT INTO feishu_admin.stored_object(tenant_id,resource_id,provider,bucket,object_key,version_key,content_type,size_bytes,sha256,scan_state,object_state) VALUES(${tenant},${file!.id},'test','bucket',${randomUUID()},'v1','text/plain',123,${'a'.repeat(64)},'clean','ready') RETURNING *`;
 const [hold]=await db`INSERT INTO feishu_admin.retention_hold(tenant_id,resource_id,created_by_id,reason) VALUES(${tenant},${file!.id},${f.a.member.id},'Keep original bytes') RETURNING *`;
 const [taskList]=await db`INSERT INTO feishu_admin.task_list(tenant_id,public_id,owner_tenant_id,owner_member_id,name) VALUES(${tenant},${randomUUID()},${tenant},${source},'Handoff list') RETURNING *`;
 const [task]=await db`INSERT INTO feishu_admin.task_item(tenant_id,public_id,creator_tenant_id,creator_member_id,title,description_ast,completion_mode,schedule_kind,timezone) VALUES(${tenant},${randomUUID()},${tenant},${source},'Handoff task',${db.json({type:'doc',content:[]})},'all','none','UTC') RETURNING *`;
 await db`INSERT INTO feishu_admin.task_list_item(tenant_id,public_id,list_id,task_id,position) VALUES(${tenant},${randomUUID()},${taskList!.id},${task!.id},'1000')`;
 const [calendar]=await db`INSERT INTO feishu_admin.cal_calendar(tenant_id,public_id,owner_tenant_id,owner_member_id,kind,name,timezone) VALUES(${tenant},${randomUUID()},${tenant},${source},'primary','Handoff calendar','UTC') RETURNING *`;
 const [event]=await db`INSERT INTO feishu_admin.cal_event(tenant_id,public_id,calendar_id,organizer_tenant_id,organizer_member_id,title,description_ast,time_kind,timezone,start_at,end_at) VALUES(${tenant},${randomUUID()},${calendar!.id},${tenant},${source},'Future meeting',${db.json({})},'timed','UTC','2030-01-01 10:00:00','2030-01-01 11:00:00') RETURNING *`;
 for(const id of [source,receiver.member.id])await db`INSERT INTO feishu_admin.cal_attendee(tenant_id,public_id,event_id,attendee_tenant_id,attendee_member_id,response) VALUES(${tenant},${randomUUID()},${event!.id},${tenant},${id},'accepted')`;
 const [conversation]=await db`INSERT INTO feishu_admin.msg_conversation(public_id,owner_tenant_id,owner_member_id,kind,name,next_seq,member_limit,settings,next_event_seq,member_set_version,active_member_count) VALUES(${randomUUID()},${tenant},${source},'group','Handoff group',7,20,${db.json({history_visible:false})},'9007199254740993',10,2) RETURNING *`;
 for(const [id,role]of [[source,'owner'],[f.a.member.id===source?receiver.member.id:f.a.member.id,'member']]){
  const [participant]=await db`INSERT INTO feishu_admin.msg_participant(public_id,conversation_id,identity_tenant_id,member_id,role,history_from_seq,joined_at,membership_version) VALUES(${randomUUID()},${conversation!.id},${tenant},${id},${role},1,now(),3) RETURNING *`;
  await db`INSERT INTO feishu_admin.msg_membership_epoch(public_id,conversation_id,participant_id,membership_version,valid_from_version,history_from_seq,unread_from_seq,joined_at) VALUES(${randomUUID()},${conversation!.id},${participant!.id},3,1,1,1,now())`;
 }
 return{space:space!,doc:doc!,docProjection:docProjection!,file:file!,object:object!,hold:hold!,taskList:taskList!,task:task!,calendar:calendar!,event:event!,conversation:conversation!}
}
it('LARK-ORG-OFFBOARD-COMMAND-002: a real five-module handoff preserves file bytes and history, updates owners and commits neutral audit events',async()=>{
 const f=await admin(),target=await member(f),receiver=await member(f),db=service.db.admin,r=await resources(f,target,receiver),created=success(await begin(f,target,receiver));
 const done=await runUntil(created.id);expect(done.state).toBe('completed');const owner=receiver.member.id;
 expect(await db`SELECT kind,owner_member_id FROM feishu_admin.doc_space WHERE id=${r.space.id}`).toEqual([{kind:'shared',owner_member_id:owner}]);
 expect(await db`SELECT owner_member_id,title FROM feishu_admin.doc_resource WHERE id=${r.doc.id}`).toEqual([{owner_member_id:owner,title:r.doc.title}]);
 expect(await db`SELECT owner_member_id FROM feishu_admin.managed_resource WHERE id IN (${r.file.id},${r.docProjection.id}) ORDER BY id`).toEqual([{owner_member_id:owner},{owner_member_id:owner}]);
 expect(await db`SELECT * FROM feishu_admin.stored_object WHERE id=${r.object.id}`).toEqual([r.object]);expect(await db`SELECT * FROM feishu_admin.retention_hold WHERE id=${r.hold.id}`).toEqual([r.hold]);
 expect(await db`SELECT owner_member_id FROM feishu_admin.task_list WHERE id=${r.taskList.id}`).toEqual([{owner_member_id:owner}]);expect(await db`SELECT creator_member_id,state,title FROM feishu_admin.task_item WHERE id=${r.task.id}`).toEqual([{creator_member_id:owner,state:'open',title:r.task.title}]);
 expect(await db`SELECT owner_member_id,kind FROM feishu_admin.cal_calendar WHERE id=${r.calendar.id}`).toEqual([{owner_member_id:owner,kind:'shared'}]);expect(await db`SELECT organizer_member_id,title FROM feishu_admin.cal_event WHERE id=${r.event.id}`).toEqual([{organizer_member_id:owner,title:r.event.title}]);
 expect(await db`SELECT owner_member_id,active_member_count,next_seq FROM feishu_admin.msg_conversation WHERE id=${r.conversation.id}`).toEqual([{owner_member_id:owner,active_member_count:'2',next_seq:'7'}]);
 expect(await db`SELECT state,role FROM feishu_admin.msg_participant WHERE conversation_id=${r.conversation.id} AND member_id=${target.member.id}`).toEqual([{state:'removed',role:'member'}]);expect(await db`SELECT state,role,history_from_seq FROM feishu_admin.msg_participant WHERE conversation_id=${r.conversation.id} AND member_id=${owner}`).toEqual([{state:'joined',role:'owner',history_from_seq:'7'}]);
 expect(await db`SELECT domain_module,status FROM feishu_admin.resource_transfer_item WHERE transfer_id=${done.transfer_id} ORDER BY domain_module`).toEqual([{domain_module:'docs',status:'done'},{domain_module:'files',status:'done'}]);
 expect(await db`SELECT actor_member_id FROM feishu_admin.audit_event WHERE action='organization.offboarding.worker'`).toEqual(expect.arrayContaining([{actor_member_id:null}]));
 assertLarkApiData('offboardingCreate','five module states all match the completed durable offboarding',Object.fromEntries(['docs','messenger','tasks','calendar','files'].map(module=>[module,done[module+'_state']])),{docs:'completed',messenger:'completed',tasks:'completed',calendar:'completed',files:'completed'});
},180000)
it('LARK-ORG-OFFBOARD-COMMAND-003: missing or mismatched step-up, owner and same-member targets leave all business rows unchanged',async()=>{
 const f=await admin(),target=await member(f),receiver=await member(f),db=service.db.admin,input={member_id:target.member.public_id,receiver_member_id:receiver.member.public_id,reason:'Controlled offboarding'};
 expect((await post(f.b,'offboardingCreate',input,f.headers)).body).toMatchObject({ok:false,error:{code:'VALIDATION_FAILED'}});
 const proof=await grant(f,'offboardingCreate',input),wrong=await post(f.b,'offboardingCreate',{...input,reason:'Altered reason',step_up_grant:proof.token},f.headers);expect(wrong.body).toMatchObject({ok:false,error:{code:'PURPOSE_MISMATCH'}});
 expect((await post(f.b,'offboardingCreate',{...input,receiver_member_id:target.member.public_id,step_up_grant:proof.token},f.headers)).body.ok).toBe(false);
 expect((await post(f.b,'offboardingCreate',{...input,member_id:f.a.member.public_id,step_up_grant:proof.token},f.headers)).body.ok).toBe(false);
 expect(await db`SELECT status,auth_version FROM feishu_admin.tenant_account WHERE id=${target.account.id}`).toEqual([{status:'active',auth_version:'1'}]);expect(await db`SELECT employment_status,departed_at FROM feishu_admin.member WHERE id=${target.member.id}`).toEqual([{employment_status:'active',departed_at:null}]);
 for(const table of ['org_offboarding','resource_transfer','admin_job'])expect(await db.unsafe('SELECT id FROM feishu_admin.'+table)).toHaveLength(0);
 expect(await db`SELECT consumed_at FROM feishu_admin.auth_grant WHERE public_id=${proof.grant_id}`).toEqual([{consumed_at:null}]);
},90000)
it('LARK-ORG-OFFBOARD-COMMAND-004: partial failure preserves completed Docs; CAS retry changes only failed modules and rejects stale generations',async()=>{
 const f=await admin(),target=await member(f),receiver=await member(f),replacement=await member(f),db=service.db.admin,r=await resources(f,target,receiver),created=success(await begin(f,target,receiver)),w=worker();
 for(let n=0;n<10&&(await durable(created.id)).docs_state!=='completed';n++)await w.runOnce();expect((await durable(created.id)).docs_state).toBe('completed');
 const [oldCommand]=await db`SELECT payload FROM feishu_admin.platform_job WHERE kind='organization.offboarding' AND state='pending' ORDER BY id LIMIT 1`;
 await db`UPDATE feishu_admin.member SET account_status='disabled' WHERE id=${receiver.member.id}`;
 const failed=await runUntil(created.id);expect(failed).toMatchObject({state:'partial_failed',docs_state:'completed',messenger_state:'failed',tasks_state:'failed',calendar_state:'failed',files_state:'failed',last_error_code:'MEMBER_INACTIVE'});
 const input={offboarding_id:created.id,receiver_member_id:replacement.member.public_id},headers={...f.headers,'if-match':'\"'+failed.row_version+'\"'},key=randomUUID();
 expect((await post(f.b,'offboardingRetry',input,{...f.headers,'if-match':'\"1\"'})).body).toMatchObject({ok:false,error:{code:'VERSION_CONFLICT'}});
 const retried=success(await post(f.b,'offboardingRetry',input,headers,key));expect(retried).toMatchObject({state:'running',docs_state:'completed',messenger_state:'pending',receiver_member_id:replacement.member.public_id});
 assertLarkApiData('offboardingRetry','new persisted receiver matches actual retry response',(await db`SELECT m.public_id AS receiver_member_id FROM feishu_admin.org_offboarding o JOIN feishu_admin.member m ON m.id=o.receiver_member_id WHERE o.public_id=${created.id}`)[0],{receiver_member_id:retried.receiver_member_id});
 await db`INSERT INTO feishu_admin.platform_job(tenant_id,kind,source_event_id,dedupe_key,payload,available_at,max_attempts) VALUES(${f.a.tenant.id},'organization.offboarding',${randomUUID()},${randomUUID()},${db.json(oldCommand!.payload)},now()-interval '1 hour',10)`;
 const before=await durable(created.id);await w.runOnce();expect(await durable(created.id)).toEqual(before);
 expect((await runUntil(created.id)).state).toBe('completed');expect(await db`SELECT owner_member_id FROM feishu_admin.doc_resource WHERE id=${r.doc.id}`).toEqual([{owner_member_id:receiver.member.id}]);expect(await db`SELECT owner_member_id FROM feishu_admin.managed_resource WHERE id=${r.file.id}`).toEqual([{owner_member_id:replacement.member.id}]);
 expect(success(await post(f.b,'offboardingRetry',input,headers,key))).toEqual(retried);expect(await db`SELECT id FROM feishu_admin.admin_job WHERE kind='transfer'`).toHaveLength(2);
},180000)

async function native(f:Fixture){const proof=randomBytes(32).toString('base64url'),redirect='https://app.example.test/org/callback';async function command(op:string,body:unknown){const r=await fetch(service.base+routes[op],{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});return success({body:await r.json()})}const n=await command('NATIVE_AUTH_START',{client_id:'mokelay.ios',platform:'ios',device_id:randomUUID(),redirect_uri:redirect,code_challenge:createHash('sha256').update(proof).digest('base64url'),code_challenge_method:'S256',state:randomUUID()});success(await get(f,'NATIVE_AUTH_AUTHORIZE',{request_id:n.request_id}));const approved=success(await post(f.b,'NATIVE_AUTH_APPROVE',{request_id:n.request_id,confirmed:true},f.headers)),code=new URL(approved.redirect_uri).searchParams.get('code'),tokens=await command('NATIVE_TOKEN',{grant_type:'authorization_code',client_id:'mokelay.ios',code,code_verifier:proof,redirect_uri:redirect});return{authorization:'Bearer '+tokens.access_token}}
it('LARK-ORG-OFFBOARD-COMMAND-005: an obsolete Worker claim rolls back owner, event head, cursor, enqueued successors and receipt',async()=>{
 const f=await admin(),target=await member(f),receiver=await member(f),db=service.db.admin,r=await resources(f,target,receiver),created=success(await begin(f,target,receiver)),before=await durable(created.id),w=worker();let injected=false;
 workerQueryHook=async text=>{if(!injected&&text.startsWith('UPDATE')&&text.includes('doc_space')){injected=true;await db`UPDATE feishu_admin.platform_job SET lease_token=${randomUUID()},lease_owner='new-worker',lease_until=now()+interval '60 seconds' WHERE kind='organization.offboarding' AND state='running'`}};
 await runUntilKind(w,'organization.offboarding');workerQueryHook=undefined;expect(injected).toBe(true);expect(workerEvents).toContainEqual(expect.objectContaining({event:'lease_lost',kind:'organization.offboarding'}));expect(await durable(created.id)).toEqual(before);
 expect(await db`SELECT * FROM feishu_admin.doc_space WHERE id=${r.space.id}`).toEqual([r.space]);expect(await db`SELECT event_head FROM feishu_admin.doc_policy WHERE tenant_id=${f.a.tenant.id}`).toEqual([{event_head:'9007199254740993'}]);expect(await db`SELECT id FROM feishu_admin.doc_event WHERE tenant_id=${f.a.tenant.id}`).toHaveLength(0);expect(await db`SELECT id FROM feishu_admin.platform_consumer_receipt WHERE consumer='organization.offboarding'`).toHaveLength(0);
 expect(await db`SELECT id FROM feishu_admin.platform_job WHERE kind='organization.offboarding'`).toHaveLength(1);
 workerEvents.length=0;await db`UPDATE feishu_admin.platform_job SET lease_until=now()-interval '1 second' WHERE kind='organization.offboarding' AND state='running'`;expect((await runUntil(created.id)).state).toBe('completed');
 expect(await db`SELECT owner_member_id,row_version FROM feishu_admin.doc_space WHERE id=${r.space.id}`).toEqual([{owner_member_id:receiver.member.id,row_version:'3'}]);
},180000)
it('LARK-ORG-OFFBOARD-COMMAND-006: a missing command is closed by the durable watcher and old sequence watchers cannot fail the next batch',async()=>{
 const f=await admin(),target=await member(f),receiver=await member(f),db=service.db.admin,created=success(await begin(f,target,receiver)),w=worker();
 await db`DELETE FROM feishu_admin.platform_job WHERE kind='organization.offboarding'`;
 await db`UPDATE feishu_admin.platform_job SET available_at=now()-interval '1 second' WHERE kind='organization.offboarding_watch'`;
 await runUntilKind(w,'organization.offboarding_watch');const row=await durable(created.id);expect(row).toMatchObject({state:'running',docs_state:'failed',messenger_state:'pending',last_error_code:'OFFBOARDING_RETRIES_EXHAUSTED'});
 expect(await db`SELECT item_key,status,error_code FROM feishu_admin.admin_job_item WHERE job_id=${row.job_id}`).toEqual([{item_key:'docs',status:'failed',error_code:'OFFBOARDING_RETRIES_EXHAUSTED'}]);
 // Force the old watcher ahead of the new command. It must acknowledge only its
 // obsolete sequence, without advancing or marking the current module failed.
 await db`UPDATE feishu_admin.platform_job SET available_at=now()+interval '1 hour' WHERE kind='organization.offboarding'`;
 await db`UPDATE feishu_admin.platform_job SET available_at=now()-interval '1 hour' WHERE kind='organization.offboarding_watch' AND attempts>0`;
 await runUntilKind(w,'organization.offboarding_watch');expect(await durable(created.id)).toEqual(row);
 expect(await db`SELECT state FROM feishu_admin.platform_job WHERE kind='organization.offboarding_watch' AND attempts>1`).toEqual([{state:'succeeded'}]);
 await db`UPDATE feishu_admin.platform_job SET available_at=now()-interval '1 second' WHERE kind='organization.offboarding' AND state='pending'`;
 expect(await runUntil(created.id)).toMatchObject({state:'partial_failed',docs_state:'failed',messenger_state:'completed',tasks_state:'completed',calendar_state:'completed',files_state:'completed'});
},180000)
it('LARK-ORG-OFFBOARD-COMMAND-007: departure rejects live cookie and native credentials immediately, before any resource Worker runs',async()=>{
 const f=await admin(),target=await member(f),receiver=await member(f),actor=await fixture('organization.member.read','all',target),bearer=await native(actor),db=service.db.admin;
 expect((await get(actor,'orgContextGet')).body.ok).toBe(true);expect((await get({headers:bearer},'orgContextGet')).body.ok).toBe(true);
 // Use the published module binding, since other modules also own contextGet.
 const publication=JSON.parse(await readFile(resolve(assetDirectory,'manifest.json'),'utf8'));
 const contextEntry=publication.http.find((e:any)=>e.module==='messenger'&&e.origin.operationId==='contextGet');
 expect(contextEntry).toMatchObject({uuid:'25e9ae27-2f3c-50e8-b4fe-b97b9cc4146f',method:'GET',auth:'session',transport:'json'});
 const readContext=async(headers:Record<string,string>)=>{const response=await fetch(service.base+contextEntry.path,{headers});expect(response.status).toBe(200);return await response.json()};
 const expectContext=async(headers:Record<string,string>,identity:any)=>{
  const body=await readContext(headers);expect(body,JSON.stringify(body)).toMatchObject({ok:true});
  const [row]=await db`SELECT t.public_id AS tenant_id,m.public_id AS member_id,m.display_name,a.auth_version FROM feishu_admin.tenant t JOIN feishu_admin.member m ON m.tenant_id=t.id JOIN feishu_admin.tenant_account a ON a.member_id=m.id AND a.tenant_id=t.id WHERE t.id=${identity.tenant.id} AND m.id=${identity.member.id} AND a.id=${identity.account.id}`;
  expect(row).toBeDefined();expect(body.data.identity).toEqual({tenant_id:row!.tenant_id,member_id:row!.member_id,display_name:row!.display_name});expect(body.data.auth_version).toBe(Number(row!.auth_version));
  const sessions=await db`SELECT public_id FROM feishu_admin.login_session WHERE tenant_id=${identity.tenant.id} AND member_id=${identity.member.id} AND tenant_account_id=${identity.account.id} AND revoked_at IS NULL`;
  expect(sessions.map(s=>s.public_id)).toContain(body.data.context_id);
  assertLarkApiData('contextGet','offboarding integration context equals the authenticated member/account/session',{identity:body.data.identity,auth_version:body.data.auth_version,sessionExists:sessions.some(s=>s.public_id===body.data.context_id)},{identity:{tenant_id:row!.tenant_id,member_id:row!.member_id,display_name:row!.display_name},auth_version:Number(row!.auth_version),sessionExists:true});return body.data;
 };
 const cookieBefore=await expectContext(actor.headers,target),nativeBefore=await expectContext(bearer,target),otherBefore=await expectContext(f.headers,f.a);
 expect(cookieBefore.context_id).not.toBe(nativeBefore.context_id);
 const messengerBefore=await db`SELECT public_id,member_set_version,next_event_seq FROM feishu_admin.msg_conversation ORDER BY id`;
 const command=await begin(f,target,receiver),created=success(command);expect(created.state).toBe('pending');
 expect((await get(actor,'orgContextGet')).body).toMatchObject({ok:false,error:{code:'SESSION_REVOKED'}});expect((await get({headers:bearer},'orgContextGet')).body.ok).toBe(false);
 expect(await db`SELECT id FROM feishu_admin.login_session WHERE tenant_account_id=${target.account.id} AND revoked_at IS NULL`).toHaveLength(0);
 expect(await db`SELECT id FROM feishu_admin.platform_consumer_receipt WHERE consumer='organization.offboarding'`).toHaveLength(0);
 for(const headers of [actor.headers,bearer]){const denied=await readContext(headers);expect(denied).toMatchObject({ok:false,error:{code:'SESSION_REVOKED'}});expect(denied).not.toHaveProperty('data');expect(denied.error).not.toHaveProperty('identity');expect(denied.error).not.toHaveProperty('context_id');}
 expect(await expectContext(f.headers,f.a)).toEqual(otherBefore);
 expect(await db`SELECT account_status,employment_status,departed_at IS NOT NULL AS departed FROM feishu_admin.member WHERE id=${target.member.id}`).toEqual([{account_status:'disabled',employment_status:'departed',departed:true}]);
 expect(await db`SELECT status,auth_version,closed_at IS NOT NULL AS closed FROM feishu_admin.tenant_account WHERE id=${target.account.id}`).toEqual([{status:'closed',auth_version:'2',closed:true}]);
 expect(await db`SELECT account_status,employment_status,departed_at FROM feishu_admin.member WHERE id=${f.a.member.id}`).toEqual([{account_status:'active',employment_status:'active',departed_at:null}]);
 expect(await db`SELECT status,auth_version,closed_at FROM feishu_admin.tenant_account WHERE id=${f.a.account.id}`).toEqual([{status:'active',auth_version:'1',closed_at:null}]);
 expect(await db`SELECT public_id,member_set_version,next_event_seq FROM feishu_admin.msg_conversation ORDER BY id`).toEqual(messengerBefore);
 expect(await db`SELECT id FROM feishu_admin.msg_event`).toEqual([]);expect(await db`SELECT id FROM feishu_admin.msg_idempotency`).toEqual([]);

 const before=await db`SELECT id FROM feishu_admin.org_offboarding`;await db`UPDATE feishu_admin.admin_assignment SET revoked_at=now() WHERE id=${f.grant.assignment.id}`;
 expect((await post(f.b,'offboardingCreate',command.request,f.headers,command.key)).body).toMatchObject({ok:false,error:{code:'ADMIN_PERMISSION_REQUIRED'}});expect(await db`SELECT id FROM feishu_admin.org_offboarding`).toEqual(before);
},120000)
it('LARK-ORG-OFFBOARD-COMMAND-008: an audit insertion fault rolls back step-up consumption, member/account revocation and every queue record',async()=>{
 const f=await admin(),target=await member(f),receiver=await member(f),db=service.db.admin,input={member_id:target.member.public_id,receiver_member_id:receiver.member.public_id,reason:'Controlled offboarding'},proof=await grant(f,'offboardingCreate',input),beforeMember=await db`SELECT * FROM feishu_admin.member WHERE id=${target.member.id}`,beforeAccount=await db`SELECT * FROM feishu_admin.tenant_account WHERE id=${target.account.id}`;
 await db.unsafe("CREATE FUNCTION feishu_admin.qa_offboarding_audit_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.action='organization.member.offboarding_requested' THEN RAISE EXCEPTION 'TEST_OFFBOARDING_AUDIT_FAILURE'; END IF; RETURN NEW; END $$; CREATE TRIGGER qa_offboarding_audit_failure BEFORE INSERT ON feishu_admin.audit_event FOR EACH ROW EXECUTE FUNCTION feishu_admin.qa_offboarding_audit_failure()");
 try{expect((await post(f.b,'offboardingCreate',{...input,step_up_grant:proof.token},f.headers)).body.ok).toBe(false)}finally{await db.unsafe('DROP TRIGGER qa_offboarding_audit_failure ON feishu_admin.audit_event; DROP FUNCTION feishu_admin.qa_offboarding_audit_failure()')}
 expect(await db`SELECT * FROM feishu_admin.member WHERE id=${target.member.id}`).toEqual(beforeMember);expect(await db`SELECT * FROM feishu_admin.tenant_account WHERE id=${target.account.id}`).toEqual(beforeAccount);expect(await db`SELECT consumed_at FROM feishu_admin.auth_grant WHERE public_id=${proof.grant_id}`).toEqual([{consumed_at:null}]);
 for(const table of ['org_offboarding','resource_transfer','admin_job'])expect(await db.unsafe('SELECT id FROM feishu_admin.'+table)).toHaveLength(0);expect(await db`SELECT id FROM feishu_admin.platform_job WHERE kind LIKE 'organization.offboarding%'`).toHaveLength(0);
 expect(success(await post(f.b,'offboardingCreate',{...input,step_up_grant:proof.token},f.headers))).toMatchObject({state:'pending'});
},120000)
it('LARK-ORG-OFFBOARD-COMMAND-009: concurrent duplicate API requests and two Workers produce one offboarding and one set of owned effects',async()=>{
 const f=await admin(),target=await member(f),receiver=await member(f),db=service.db.admin,r=await resources(f,target,receiver),input={member_id:target.member.public_id,receiver_member_id:receiver.member.public_id,reason:'Concurrent handoff'},proof=await grant(f,'offboardingCreate',input),key=randomUUID(),body={...input,step_up_grant:proof.token};
 const responses=await Promise.all([post(f.b,'offboardingCreate',body,f.headers,key),post(f.b,'offboardingCreate',body,f.headers,key)]),created=success(responses[0]);expect(success(responses[1])).toEqual(created);expect(await db`SELECT id FROM feishu_admin.org_offboarding`).toHaveLength(1);
 const workers=[new DslWorker(workerSql,'offboarding-concurrent-a',service.application.snapshot,service.application.runtime,event=>{workerEvents.push(event);recordLarkEvidence('worker',event)}),new DslWorker(workerSql,'offboarding-concurrent-b',service.application.snapshot,service.application.runtime,event=>{workerEvents.push(event);recordLarkEvidence('worker',event)})];
 for(let n=0;n<80&&['pending','running'].includes((await durable(created.id)).state);n++)await Promise.all(workers.map(w=>w.runOnce()));
 expect(workerEvents.filter(e=>['failed','dead','lease_lost','runtime_error'].includes(e.event))).toEqual([]);expect((await durable(created.id)).state).toBe('completed');expect(await db`SELECT id FROM feishu_admin.doc_event WHERE tenant_id=${f.a.tenant.id}`).toHaveLength(2);expect(await db`SELECT id FROM feishu_admin.resource_transfer_item`).toHaveLength(2);
 expect(await db`SELECT id FROM feishu_admin.msg_participant WHERE conversation_id=${r.conversation.id} AND member_id=${receiver.member.id}`).toHaveLength(1);
 const receipts=await db`SELECT source_event_id FROM feishu_admin.platform_consumer_receipt WHERE consumer='organization.offboarding'`,jobs=await db`SELECT public_id FROM feishu_admin.platform_job WHERE kind='organization.offboarding' AND state='succeeded'`;expect(receipts).toHaveLength(jobs.length);expect(new Set(receipts.map(x=>String(x.source_event_id).split(':')[0])).size).toBe(jobs.length);
 expect((await post(f.b,'offboardingCreate',{...body,reason:'Changed request'},f.headers,key)).body).toMatchObject({ok:false,error:{code:'IDEMPOTENCY_CONFLICT'}});
},180000)
it('LARK-ORG-OFFBOARD-COMMAND-010: foreign targets and receivers cannot cross the current tenant or administrator scope',async()=>{
 const f=await admin(),foreign=await admin(),target=await member(f),receiver=await member(f),peer=await member(foreign),db=service.db.admin,dummy=randomUUID()+'.'+randomBytes(32).toString('base64url'),body={member_id:target.member.public_id,receiver_member_id:receiver.member.public_id,reason:'Denied handoff',step_up_grant:dummy};
 expect((await post(f.b,'offboardingCreate',{...body,member_id:peer.member.public_id},f.headers)).body).toMatchObject({ok:false,error:{code:'RESOURCE_NOT_FOUND'}});expect((await post(f.b,'offboardingCreate',{...body,receiver_member_id:peer.member.public_id},f.headers)).body).toMatchObject({ok:false,error:{code:'RESOURCE_NOT_FOUND'}});
 await db`UPDATE feishu_admin.scope_set SET base_mode='selected' WHERE id=${f.grant.scope.id}`;expect((await post(f.b,'offboardingCreate',body,f.headers)).body).toMatchObject({ok:false,error:{code:'SCOPE_FORBIDDEN'}});
 expect(await db`SELECT id FROM feishu_admin.org_offboarding`).toHaveLength(0);expect(await db`SELECT status FROM feishu_admin.tenant_account WHERE id IN (${target.account.id},${peer.account.id}) ORDER BY id`).toEqual([{status:'active'},{status:'active'}]);
},120000)
it('LARK-ORG-OFFBOARD-COMMAND-011: retry revalidates receiver and authority; omitted receiver and explicit null replay the same command',async()=>{
 const f=await admin(),target=await member(f),receiver=await member(f),db=service.db.admin,created=success(await begin(f,target,receiver));
 await db`UPDATE feishu_admin.member SET account_status='disabled' WHERE id=${receiver.member.id}`;const failed=await runUntil(created.id);expect(failed.state).toBe('partial_failed');
 const input={offboarding_id:created.id},headers={...f.headers,'if-match':'"'+failed.row_version+'"'},key=randomUUID();
 expect((await post(f.b,'offboardingRetry',input,headers,key)).body).toMatchObject({ok:false,error:{code:'MEMBER_INACTIVE'}});expect(await db`SELECT id FROM feishu_admin.admin_job WHERE kind='transfer'`).toHaveLength(1);
 await db`UPDATE feishu_admin.member SET account_status='active' WHERE id=${receiver.member.id}`;const retried=success(await post(f.b,'offboardingRetry',input,headers,key));expect(retried.receiver_member_id).toBe(receiver.member.public_id);expect(success(await post(f.b,'offboardingRetry',{...input,receiver_member_id:null},headers,key))).toEqual(retried);
 await db`UPDATE feishu_admin.admin_assignment SET revoked_at=now() WHERE id=${f.grant.assignment.id}`;expect((await post(f.b,'offboardingRetry',input,headers,key)).body).toMatchObject({ok:false,error:{code:'ADMIN_PERMISSION_REQUIRED'}});
 // A previously authorized durable command uses the neutral Worker identity.
 // Later requester revocation does not leave its departed target half processed.
 expect((await runUntil(created.id)).state).toBe('completed');expect(await db`SELECT id FROM feishu_admin.admin_job WHERE kind='transfer'`).toHaveLength(2);
},180000)
it('LARK-ORG-OFFBOARD-COMMAND-012: exhausted command attempts become dead and a live watcher persists a visible module failure',async()=>{
 const f=await admin(),target=await member(f),receiver=await member(f),db=service.db.admin,created=success(await begin(f,target,receiver)),w=worker();
 await db`UPDATE feishu_admin.platform_job SET attempts=10,available_at=now()-interval '1 second' WHERE kind='organization.offboarding'`;await db`UPDATE feishu_admin.platform_job SET available_at=now()-interval '1 second' WHERE kind='organization.offboarding_watch'`;
 await runUntilKind(w,'organization.offboarding_watch');expect(await db`SELECT state,last_error_code FROM feishu_admin.platform_job WHERE kind='organization.offboarding' AND attempts=10`).toEqual([{state:'dead',last_error_code:'JOB_RETRIES_EXHAUSTED'}]);expect(await durable(created.id)).toMatchObject({docs_state:'failed',last_error_code:'OFFBOARDING_RETRIES_EXHAUSTED'});
 expect(await runUntil(created.id)).toMatchObject({state:'partial_failed',docs_state:'failed',files_state:'completed'});expect(await db`SELECT error_code,status FROM feishu_admin.admin_job_item WHERE item_key='docs'`).toEqual([{error_code:'OFFBOARDING_RETRIES_EXHAUSTED',status:'failed'}]);
},180000)
it('LARK-ORG-OFFBOARD-COMMAND-013: API waits for a durable owner-tenant cleanup, preserves foreign ownership and completes after the child receipt',async()=>{
 const peerBrowser=await service.browser(),peer=await service.account(peerBrowser),peerFixture={a:peer} as Fixture,peerReceiver=await member(peerFixture),r=await resources(peerFixture,peer,peerReceiver);
 const f=await admin(),target=await member(f),receiver=await member(f),db=service.db.admin;
 const [acl]=await db`INSERT INTO feishu_admin.doc_acl(tenant_id,resource_id,principal_kind,principal_tenant_id,principal_public_id,role) VALUES(${peer.tenant.id},${r.doc.id},'member',${f.a.tenant.id},${target.member.public_id},'editor') RETURNING *`;
 const [kept]=await db`INSERT INTO feishu_admin.doc_acl(tenant_id,resource_id,principal_kind,principal_tenant_id,principal_public_id,role) VALUES(${peer.tenant.id},${r.doc.id},'member',${f.a.tenant.id},${receiver.member.public_id},'viewer') RETURNING *`;
 const created=success(await begin(f,target,receiver)),w=worker();let child:any;
 for(let i=0;i<5&&!child;i++){expect(await w.runOnce()).toBe(true);child=(await db`SELECT * FROM feishu_admin.platform_job WHERE kind='organization.offboarding_peer'`)[0]}
 expect(child).toBeDefined();expect(child.tenant_id).toBe(f.a.tenant.id);expect((await durable(created.id)).docs_state).toBe('pending');
 await db`UPDATE feishu_admin.platform_job SET available_at=now()+interval '1 minute' WHERE id=${child.id}`;
 expect(await w.runOnce()).toBe(true);expect(workerEvents.at(-1)).toMatchObject({event:'retry_scheduled',kind:'organization.offboarding'});expect((await durable(created.id)).docs_state).toBe('pending');expect(await db`SELECT * FROM feishu_admin.doc_acl WHERE id=${acl!.id}`).toEqual([acl]);
 await db`UPDATE feishu_admin.platform_job SET available_at=now()-interval '1 second' WHERE id=${child.id}`;expect(await w.runOnce()).toBe(true);expect(workerEvents.at(-1)).toMatchObject({event:'completed',kind:'organization.offboarding_peer'});
 await db`UPDATE feishu_admin.platform_job SET available_at=now()-interval '1 second' WHERE kind='organization.offboarding' AND state='pending'`;
 const done=await runUntil(created.id);expect(done.state).toBe('completed');expect(await db`SELECT id FROM feishu_admin.doc_acl WHERE id=${acl!.id}`).toEqual([]);expect(await db`SELECT * FROM feishu_admin.doc_acl WHERE id=${kept!.id}`).toEqual([kept]);expect(await db`SELECT owner_member_id,title FROM feishu_admin.doc_resource WHERE id=${r.doc.id}`).toEqual([{owner_member_id:peer.member.id,title:r.doc.title}]);
 expect(await db`SELECT tenant_id,actor_member_id FROM feishu_admin.audit_event WHERE object_key=${acl!.public_id}`).toEqual([{tenant_id:peer.tenant.id,actor_member_id:null}]);
 assertLarkApiData('offboardingCreate','external ACL removed only after source-lease receipt; owner and unrelated ACL preserved',{state:done.state,child:(await db`SELECT state FROM feishu_admin.platform_job WHERE id=${child.id}`)[0]!.state,remaining:(await db`SELECT id FROM feishu_admin.doc_acl WHERE resource_id=${r.doc.id}`).map(x=>x.id)},{state:'completed',child:'succeeded',remaining:[kept!.id]});
},180000)
it('LARK-ORG-OFFBOARD-COMMAND-014: generated create/retry curl and packaged Web plus Worker finish all owned and peer jobs with database evidence',async()=>{
 const peerBrowser=await service.browser(),peer=await service.account(peerBrowser),peerFixture={a:peer} as Fixture,peerReceiver=await member(peerFixture),r=await resources(peerFixture,peer,peerReceiver);
 const f=await admin(),target=await member(f),receiver=await member(f),db=service.db.admin,input={member_id:target.member.public_id,receiver_member_id:receiver.member.public_id,reason:'Documented packaged handoff'},proof=await grant(f,'offboardingCreate',input);
 const [acl]=await db`INSERT INTO feishu_admin.doc_acl(tenant_id,resource_id,principal_kind,principal_tenant_id,principal_public_id,role) VALUES(${peer.tenant.id},${r.doc.id},'member',${f.a.tenant.id},${target.member.public_id},'viewer') RETURNING *`;
 const env={...process.env};delete env.LARK_ASSET_DIR;const web=await startLarkWeb(env),directory=resolve(process.env.LARK_SPEC_ROOT??'../../../mokelay-lark-workspace','design/organization/tech-doc/api'),spec=JSON.parse(await readFile(resolve(directory,'openapi.json'),'utf8')),calls=await readFile(resolve(directory,'dsl-calls.sh')),[browserCookie,accountCookie]=f.headers.cookie.split('; ');let background:Awaited<ReturnType<typeof startLarkWorker>>|undefined;
 async function documented(operation:string,body:unknown,version?:string){expect(spec.paths[routes[operation]!]?.post?.operationId).toBe(operation);const result=await promisify(execFile)('sh',[resolve(directory,'dsl-calls.sh'),operation],{env:{...env,LARK_BASE_URL:web.base,LARK_AUTH_MODE:'cookie',LARK_ORIGIN:web.base,LARK_BROWSER_COOKIE:browserCookie,LARK_ACCOUNT_COOKIE:accountCookie,LARK_CSRF_TOKEN:f.b.csrf,LARK_X_ACCOUNT_CONTEXT:f.headers['x-account-context'],LARK_IDEMPOTENCY_KEY:randomUUID(),LARK_REQUEST_JSON:JSON.stringify(body),...(version?{LARK_IF_MATCH:'"'+version+'"'}:{})},timeout:20000,maxBuffer:2*1024*1024}),response=JSON.parse(result.stdout);recordLarkEvidence('http',{source:'generated-curl',operationId:operation,request:{method:'POST',path:routes[operation],body},response:{status:200,body:response}});recordLarkEvidence('documentation',{operationId:operation,openapiSha256:createHash('sha256').update(await readFile(resolve(directory,'openapi.json'))).digest('hex'),callsSha256:createHash('sha256').update(calls).digest('hex')});return success({body:response})}
 async function waitState(id:string,state:string){const end=Date.now()+60000;while(Date.now()<end){expect(background!.child.exitCode).toBeNull();const row=await durable(id);if(row.state===state)return row;await new Promise(done=>setTimeout(done,100))}expect((await durable(id)).state).toBe(state);throw new Error('Handoff did not reach its terminal state')}
 try{
  const created=await documented('offboardingCreate',{...input,step_up_grant:proof.token}),queued=await durable(created.id);
  assertLarkApiData('offboardingCreate','documented create returns the actual queued case and revoked member',{id:queued.public_id,member:(await db`SELECT employment_status FROM feishu_admin.member WHERE id=${target.member.id}`)[0]!.employment_status},{id:created.id,member:'departed'});
  await db`UPDATE feishu_admin.member SET account_status='disabled' WHERE id=${receiver.member.id}`;
  background=await startLarkWorker({...env,LARK_WORKER_DATABASE_URL:service.db.workerUrl});const failed=await waitState(created.id,'partial_failed');
  await db`UPDATE feishu_admin.member SET account_status='active' WHERE id=${receiver.member.id}`;const retried=await documented('offboardingRetry',{offboarding_id:created.id},String(failed.row_version));expect(retried.id).toBe(created.id);
  const done=await waitState(created.id,'completed');expect(await db`SELECT id FROM feishu_admin.doc_acl WHERE id=${acl!.id}`).toEqual([]);expect(await db`SELECT owner_member_id FROM feishu_admin.doc_resource WHERE id=${r.doc.id}`).toEqual([{owner_member_id:peer.member.id}]);
  assertLarkApiData('offboardingRetry','documented retry changes generation and completes five durable states',{id:done.public_id,generationChanged:done.job_id!==failed.job_id,...Object.fromEntries(['docs','messenger','tasks','calendar','files'].map(m=>[m,done[m+'_state']]))},{id:created.id,generationChanged:true,docs:'completed',messenger:'completed',tasks:'completed',calendar:'completed',files:'completed'});
  // A disabled receiver stops the original generation before peer cleanup.
  // Use an independent successful create to prove create and retry each enqueue a real peer child.
  const control = await member(f)
  const [controlAcl] = await db`INSERT INTO feishu_admin.doc_acl(tenant_id,resource_id,principal_kind,principal_tenant_id,principal_public_id,role) VALUES(${peer.tenant.id},${r.doc.id},'member',${f.a.tenant.id},${control.member.public_id},'viewer') RETURNING id`
  const controlInput = {...input, member_id:control.member.public_id}
  const grantForControl = await grant(f, 'offboardingCreate', controlInput)
  const direct = await documented('offboardingCreate', {...controlInput,step_up_grant:grantForControl.token})
  const controlDone = await waitState(direct.id,'completed')
  expect(direct.id).not.toBe(created.id)
  expect(new Set([created.job_id,retried.job_id,direct.job_id]).size).toBe(3)
  expect(await db`SELECT id FROM feishu_admin.doc_acl WHERE id=${controlAcl!.id}`).toEqual([])
  expect(await db`SELECT owner_member_id FROM feishu_admin.doc_resource WHERE id=${r.doc.id}`).toEqual([{owner_member_id:peer.member.id}])
  await db`UPDATE feishu_admin.platform_job SET available_at=now()-interval '1 second' WHERE kind='organization.offboarding_watch' AND state='pending'`;
  const deadline=Date.now()+10000;while(Date.now()<deadline&&(await db`SELECT id FROM feishu_admin.platform_job WHERE kind='organization.offboarding_watch' AND state IN ('pending','running')`).length)await new Promise(done=>setTimeout(done,100));
  const generations = [
   {producer:'offboardingCreate', response:created, row:failed, hasPeer:false},
   {producer:'offboardingRetry', response:retried, row:done, hasPeer:true},
   {producer:'offboardingCreate', response:direct, row:controlDone, hasPeer:true},
  ]
  const release = await service.application.snapshot()
  for (const {producer,response,row,hasPeer} of generations) {
   const generation = response.job_id
   const [adminJob] = await db`SELECT public_id FROM feishu_admin.admin_job WHERE id=${row.job_id} AND tenant_id=${f.a.tenant.id} AND kind='transfer'`
   assertLarkApiData(producer,'HTTP job_id identifies this durable offboarding generation',
    {id:row.public_id,job_id:adminJob!.public_id},{id:response.id,job_id:generation})
   for (const kind of ['organization.offboarding','organization.offboarding_peer','organization.offboarding_watch']) {
    const rows = await db`SELECT public_id,kind,source_event_id,state,payload,attempts FROM feishu_admin.platform_job
     WHERE tenant_id=${f.a.tenant.id} AND kind=${kind} AND source_event_id=${generation} ORDER BY id`
    if (kind === 'organization.offboarding_peer' && !hasPeer) {
     expect(rows).toHaveLength(0)
     continue
    }
    expect(rows.length).toBeGreaterThan(0)
    const jobs = rows.map(job => {
     expect(job).toMatchObject({kind,source_event_id:generation,state:'succeeded',payload:{generation,offboarding_id:response.id}})
     return {public_id:job.public_id,source_event_id:job.source_event_id,state:job.state,attempts:job.attempts}
    })
    const receipts = await db`SELECT r.consumer,r.source_event_id,r.result_hash,r.resource_version,j.public_id AS job_id
     FROM feishu_admin.platform_consumer_receipt r JOIN feishu_admin.platform_job j
     ON r.consumer=j.kind AND r.source_event_id LIKE j.public_id::text||':%'
     WHERE j.tenant_id=${f.a.tenant.id} AND j.kind=${kind} AND j.source_event_id=${generation} ORDER BY r.id`
    expect(receipts.length).toBeGreaterThan(0)
    expect(new Set(receipts.map(r=>r.source_event_id)).size).toBe(receipts.length)
    for (const job of jobs) {
     const committed = receipts.filter(receipt => receipt.job_id === job.public_id)
     expect(committed.length).toBeGreaterThan(0)
     expect(committed).toHaveLength(Number(job.attempts))
     for (const receipt of committed) {
      expect(receipt.consumer).toBe(kind)
      expect(String(receipt.source_event_id).split(':')[0]).toBe(job.public_id)
      expect(receipt.result_hash).toMatch(/^[0-9a-f]{64}$/)
     }
     recordLarkEvidence('worker',{kind,runtime:'packaged Web + Worker',producer,state:job.state,jobId:job.public_id,
      generation,source_event_id:job.source_event_id,offboarding_id:response.id,receipt:committed.at(-1),
      releaseId:release.releaseId,startupMs:background.startupMs,webStartupMs:web.startupMs,workerStartupMs:background.startupMs})
    }
    recordLarkEvidence('database',{producer,jobKind:kind,generation,offboarding_id:response.id,jobs,receipts})
   }
  }
 }finally{if(background)await stopLarkProcess(background.child);await stopLarkProcess(web.child)}
},240000)

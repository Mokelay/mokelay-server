import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest'
import { executeDatasourceTransaction } from 'mokelay-server-core/utils/db'
import { createExecutionContext } from 'mokelay-server-core/utils/execution-context'
import { executeFragmentCommand } from 'mokelay-server-core/utils/orchestration'
import { createLarkMysqlTestDatabase } from '../helpers/lark-mysql'
import { recordLarkEvidence } from '../helpers/lark-evidence'
import { candidateCapabilities, loadApiJson, limits } from '../helpers/files-messenger-read-authorization'
let db:Awaited<ReturnType<typeof createLarkMysqlTestDatabase>>
beforeAll(async()=>{db=await createLarkMysqlTestDatabase()},120000)
afterAll(async()=>{await db?.close()})
afterEach(async()=>recordLarkEvidence('database',{scope:'Messenger Files upload authorization candidate, internal Fragment only',...await snapshot()}))
async function snapshot(){return {conversations:await db.admin`SELECT public_id,owner_tenant_id,owner_member_id,status,member_set_version,row_version,next_seq FROM feishu_admin.msg_conversation ORDER BY id`,participants:await db.admin`SELECT conversation_id,identity_tenant_id,member_id,role,state,membership_version,history_from_seq FROM feishu_admin.msg_participant ORDER BY id`,epochs:await db.admin`SELECT conversation_id,participant_id,membership_version,valid_from_version,valid_to_version,history_from_seq FROM feishu_admin.msg_membership_epoch ORDER BY id`,uploads:await db.admin`SELECT id FROM feishu_admin.file_upload ORDER BY id`,objects:await db.admin`SELECT id FROM feishu_admin.stored_object ORDER BY id`}}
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
const settings={edit_info:'all',invite:'all',speak:'all',mention_all:'all',urgent:'all',pin:'all',announcement:'all',join_approval:false,history_visible:true,searchable:false,mode:'dialogue',version:1}
async function conversation(owner:Person,others:Person[]=[],kind='group'){
 const[c]=await db.admin`INSERT INTO feishu_admin.msg_conversation(public_id,owner_tenant_id,owner_member_id,kind,name,next_seq,member_limit,settings,active_member_count,member_set_version) VALUES(${randomUUID()},${owner.tenant},${owner.member},${kind},'Synthetic target',50,5000,${JSON.stringify(settings)},${others.length+1},5) RETURNING id,public_id`
 const participants:any[]=[]
 for(const p of [owner,...others]){
  const[r]=await db.admin`INSERT INTO feishu_admin.msg_participant(public_id,conversation_id,identity_tenant_id,member_id,role,history_from_seq,joined_at,membership_version) VALUES(${randomUUID()},${c!.id},${p.tenant},${p.member},${p===owner?'owner':'member'},25,now(),3) RETURNING id`
  await db.admin`INSERT INTO feishu_admin.msg_membership_epoch(public_id,conversation_id,participant_id,membership_version,valid_from_version,history_from_seq,unread_from_seq,joined_at) VALUES(${randomUUID()},${c!.id},${r!.id},3,4,25,25,now())`
  participants.push({id:r!.id,person:p})
 }
 return {id:c!.id as string,publicId:c!.public_id as string,owner,participants}
}
function run(actor:Person,c:Awaited<ReturnType<typeof conversation>>,extra:any={}){return executeFragmentCommand({fragmentUuid:'messenger__files_upload_authorize',params:{target_id:c.publicId,purpose:'messenger'}},{context:actor.context,resolveCapabilities:candidateCapabilities,loadApiJson,limits,...extra})}


async function denied(actor:Person,c:Awaited<ReturnType<typeof conversation>>,code:string){const before=await snapshot();await expect(run(actor,c)).rejects.toMatchObject({data:{code}});expect(await snapshot()).toEqual(before)}
async function setSpeak(c:Awaited<ReturnType<typeof conversation>>,speak:string){await db.admin`UPDATE feishu_admin.msg_conversation SET settings=${JSON.stringify({...settings,speak})} WHERE id=${c.id}`}
async function contactPolicy(tenant:string,allowed:boolean){await db.admin`INSERT INTO feishu_admin.ct_directory_policy(public_id,tenant_id,base_visibility,external_allowed) VALUES(${randomUUID()},${tenant},'all',${allowed}) ON CONFLICT(tenant_id) DO UPDATE SET external_allowed=${allowed}`}
async function messagePolicy(tenant:string,allowed:boolean){await db.admin`INSERT INTO feishu_admin.msg_policy(public_id,tenant_id,edit_window_seconds,recall_window_seconds,group_limit,external_allowed) VALUES(${randomUUID()},${tenant},86400,86400,5000,${allowed}) ON CONFLICT(tenant_id) DO UPDATE SET external_allowed=${allowed}`}
async function pair(a:Person,b:Person,state='connected'){const left=BigInt(a.tenant)<BigInt(b.tenant)?a:b,right=left===a?b:a;const[p]=await db.admin`INSERT INTO feishu_admin.ct_pair(public_id,left_tenant_id,left_member_id,right_tenant_id,right_member_id,state,connected_at,removed_at) VALUES(${randomUUID()},${left.tenant},${left.member},${right.tenant},${right.member},${state},now(),${state==='removed'?new Date():null}) RETURNING id`;return p!.id as string}










type Conversation=Awaited<ReturnType<typeof conversation>>
async function message(c:Conversation,seq=30,sentAt=new Date(Date.now()-3600000)){
 const[current]=await db.admin`SELECT member_set_version FROM feishu_admin.msg_conversation WHERE id=${c.id}`
 const[m]=await db.admin`INSERT INTO feishu_admin.msg_message(public_id,conversation_id,sender_participant_id,client_message_id,request_hash,seq,message_type,body_json,plain_text,sent_at,member_set_version,recipient_count,created_event_seq) VALUES(${randomUUID()},${c.id},${c.participants[0].id},${randomUUID()},${'a'.repeat(64)},${seq},'file','{"schema_version":1,"blocks":[]}','Synthetic file',${sentAt},${current!.member_set_version},${c.participants.length-1},${seq}) RETURNING id,public_id`;return {id:m!.id as string,publicId:m!.public_id as string,c}
}
type Message=Awaited<ReturnType<typeof message>>
async function bind(m:Message,ordinal=0,existing?:{id:string,publicId:string,resource:string}){
 let object=existing
 if(!object){const[r]=await db.admin`INSERT INTO feishu_admin.managed_resource(tenant_id,kind,external_key,title,owner_member_id,status) VALUES(${m.c.owner.tenant},'file',${randomUUID()},'Synthetic message file',${m.c.owner.member},'active') RETURNING id`;const[o]=await db.admin`INSERT INTO feishu_admin.stored_object(tenant_id,public_id,resource_id,provider,bucket,object_key,content_type,size_bytes,object_state,scan_state) VALUES(${m.c.owner.tenant},${randomUUID()},${r!.id},'s3','test-only',${randomUUID()},'text/plain',12,'ready','clean') RETURNING id,public_id`;object={id:o!.id as string,publicId:o!.public_id as string,resource:r!.id as string}}
 const[u]=await db.admin`INSERT INTO feishu_admin.msg_upload(public_id,owner_tenant_id,conversation_id,uploader_participant_id,file_name,mime_type,size_bytes,sha256,storage_key,expires_at,state,media_kind) VALUES(${randomUUID()},${m.c.owner.tenant},${m.c.id},${m.c.participants[0].id},'synthetic.txt','text/plain',12,${'a'.repeat(64)},'synthetic-only',now()+interval '1 day','attached','file') RETURNING id`
 const[b]=await db.admin`INSERT INTO feishu_admin.msg_attachment(public_id,owner_tenant_id,conversation_id,message_id,upload_id,stored_object_id,ordinal,state) VALUES(${randomUUID()},${m.c.owner.tenant},${m.c.id},${m.id},${u!.id},${object.id},${ordinal},'available') RETURNING id,public_id`
 const[r]=await db.admin`INSERT INTO feishu_admin.file_reference(tenant_id,stored_object_id,resource_kind,resource_public_id,binding_public_id) VALUES(${m.c.owner.tenant},${object.id},'message',${m.publicId},${b!.public_id}) RETURNING id`
 return {...object,upload:u!.id as string,binding:b!.id as string,bindingPublic:b!.public_id as string,reference:r!.id as string}
}
type Bound=Awaited<ReturnType<typeof bind>>
async function readSnapshot(){return {base:await snapshot(),messages:await db.admin`SELECT id,public_id,conversation_id,seq,status,recalled_at,expires_at,row_version FROM feishu_admin.msg_message ORDER BY id`,attachments:await db.admin`SELECT id,message_id,upload_id,stored_object_id,state,row_version FROM feishu_admin.msg_attachment ORDER BY id`,uploads:await db.admin`SELECT id,conversation_id,state,row_version FROM feishu_admin.msg_upload ORDER BY id`,hidden:await db.admin`SELECT message_id,participant_id FROM feishu_admin.msg_hidden ORDER BY id`,references:await db.admin`SELECT id,stored_object_id,resource_kind,resource_public_id,binding_public_id,removed_at,row_version FROM feishu_admin.file_reference ORDER BY id`,objects:await db.admin`SELECT id,resource_id,object_state,scan_state,row_version FROM feishu_admin.stored_object ORDER BY id`}}
afterEach(async()=>recordLarkEvidence('database',{scope:'Messenger bound-file reading, exact source/epoch/reference',...await readSnapshot()}))
function readRun(a:Person,m:Message,f:Bound,extra:any={}){return executeFragmentCommand({fragmentUuid:'messenger__files_read_authorize',params:{object_id:f.publicId,resource_kind:'message',resource_id:m.publicId}},{context:a.context,resolveCapabilities:candidateCapabilities,loadApiJson,limits,...extra})}
async function readDeny(a:Person,m:Message,f:Bound,code='FILE_UNAVAILABLE'){const before=await readSnapshot();await expect(readRun(a,m,f)).rejects.toMatchObject({data:{code}});expect(await readSnapshot()).toEqual(before)}
it('MSG-FILES-READ-001: member reads exact message UUID binding despite speak restriction, with authoritative current epoch and no mutations',async()=>{
 const o=await person(),a=await person(),c=await conversation(o,[a]),m=await message(c),f=await bind(m);await setSpeak(c,'owner');const before=await readSnapshot()
 expect((await readRun(a,m,f)).data).toMatchObject({access:{ownerTenantId:o.tenant,ownerMemberId:o.member,conversationId:c.id,messageId:m.id,seq:'30',historyFromSeq:'25',membershipVersion:'3'},binding:{objectId:f.id,bindingPublicId:f.bindingPublic,referenceId:f.reference}});expect(await readSnapshot()).toEqual(before)
 await readDeny(a,{...m,publicId:c.publicId},f)
})
it('MSG-FILES-READ-002: history cutoff applies to admin and closed/stale epochs; leaving then rejoining cannot regain older attachments',async()=>{
 const o=await person(),a=await person(),c=await conversation(o,[a]),old=await message(c,24),fo=await bind(old),m=await message(c,30),f=await bind(m)
 await readDeny(a,old,fo);await db.admin`UPDATE feishu_admin.msg_participant SET role='admin' WHERE id=${c.participants[1].id}`;await readDeny(a,old,fo)
 await db.admin`UPDATE feishu_admin.msg_membership_epoch SET history_from_seq=26,unread_from_seq=26 WHERE participant_id=${c.participants[1].id}`;await readDeny(a,m,f);await db.admin`UPDATE feishu_admin.msg_membership_epoch SET history_from_seq=25,unread_from_seq=25,valid_to_version=6,left_at=now() WHERE participant_id=${c.participants[1].id}`;await readDeny(a,m,f)
 await db.admin`UPDATE feishu_admin.msg_participant SET state='left',left_at=now() WHERE id=${c.participants[1].id}`;await readDeny(a,m,f)
 await db.admin`UPDATE feishu_admin.msg_conversation SET member_set_version=7 WHERE id=${c.id}`;await db.admin`UPDATE feishu_admin.msg_participant SET state='joined',left_at=NULL,membership_version=4,history_from_seq=40,joined_at=now() WHERE id=${c.participants[1].id}`
 await db.admin`INSERT INTO feishu_admin.msg_membership_epoch(public_id,conversation_id,participant_id,membership_version,valid_from_version,history_from_seq,unread_from_seq,joined_at) VALUES(${randomUUID()},${c.id},${c.participants[1].id},4,7,40,40,now())`
 await readDeny(a,m,f);const newer=await message(c,42),fn=await bind(newer);expect((await readRun(a,newer,fn)).data.access).toMatchObject({historyFromSeq:'40',membershipVersion:'4',seq:'42'})
})
it('MSG-FILES-READ-003: external policy closure and dissolved read-only conversation preserve existing history; outsider and frozen caller/tenant still denied',async()=>{
 const o=await person(),a=await person(),outsider=await person(o.tenant),c=await conversation(o,[a],'direct'),m=await message(c),f=await bind(m);await pair(o,a,'removed')
 for(const tenant of [o.tenant,a.tenant]){await contactPolicy(tenant,false);await messagePolicy(tenant,false)}
 expect((await readRun(a,m,f)).data.binding).toMatchObject({objectId:f.id});await db.admin`UPDATE feishu_admin.msg_conversation SET status='dissolved',dissolved_at=now() WHERE id=${c.id}`;expect((await readRun(a,m,f)).data.access).toMatchObject({messageId:m.id});await readDeny(outsider,m,f)
 await db.admin`UPDATE feishu_admin.member SET account_status='frozen' WHERE id=${a.member}`;await readDeny(a,m,f,'UNAUTHENTICATED');await db.admin`UPDATE feishu_admin.member SET account_status='active' WHERE id=${a.member}`
 for(const tenant of [o.tenant,a.tenant]){await db.admin`UPDATE feishu_admin.tenant SET status='suspended' WHERE id=${tenant}`;await readDeny(a,m,f);await db.admin`UPDATE feishu_admin.tenant SET status='active' WHERE id=${tenant}`}
})
it('MSG-FILES-READ-004: personal hide, recall and expiry deny only the relevant source, preserving another message binding to the same bytes',async()=>{
 const o=await person(),a=await person(),c=await conversation(o,[a]),m=await message(c),f=await bind(m),copy=await message(c,31),copyFile=await bind(copy,0,f)
 const[h]=await db.admin`INSERT INTO feishu_admin.msg_hidden(public_id,conversation_id,message_id,participant_id) VALUES(${randomUUID()},${c.id},${m.id},${c.participants[1].id}) RETURNING id`;await readDeny(a,m,f);expect((await readRun(o,m,f)).data.binding).toMatchObject({objectId:f.id});await db.admin`DELETE FROM feishu_admin.msg_hidden WHERE id=${h!.id}`
 for(const state of ['recalled','expired','purged']){await db.admin`UPDATE feishu_admin.msg_message SET status=${state},body_json=NULL,plain_text=NULL,recalled_at=${state==='recalled'?new Date():null} WHERE id=${m.id}`;await readDeny(a,m,f);expect((await readRun(a,copy,copyFile)).data.binding).toMatchObject({referenceId:copyFile.reference})}
})
it('MSG-FILES-READ-005: current retention policy overrides stale cached expiry and shortening hides attachments before asynchronous cleanup',async()=>{
 const o=await person(),a=await person(),c=await conversation(o,[a]),m=await message(c,30,new Date(Date.now()-2*86400000)),f=await bind(m)
 await db.admin`UPDATE feishu_admin.msg_message SET expires_at=now()-interval '1 day' WHERE id=${m.id}`;expect((await readRun(a,m,f)).data.binding).toMatchObject({objectId:f.id})
 await messagePolicy(o.tenant,true);await db.admin`UPDATE feishu_admin.msg_policy SET retention_days=3 WHERE tenant_id=${o.tenant}`;expect((await readRun(a,m,f)).data.binding).toMatchObject({objectId:f.id})
 await db.admin`UPDATE feishu_admin.msg_message SET expires_at=now()+interval '1 day' WHERE id=${m.id}`;await db.admin`UPDATE feishu_admin.msg_policy SET retention_days=1 WHERE tenant_id=${o.tenant}`;await readDeny(a,m,f)
 expect(await db.admin`SELECT status FROM feishu_admin.msg_message WHERE id=${m.id}`).toEqual([{status:'active'}])
})
it('MSG-FILES-READ-006: exact message/object/shared reference and attached upload are required; a later valid duplicate binding remains usable',async()=>{
 const o=await person(),a=await person(),c=await conversation(o,[a]),m=await message(c),f=await bind(m),other=await message(c,31),fo=await bind(other)
 await readDeny(a,m,fo);await readDeny(a,other,f)
 await db.admin`UPDATE feishu_admin.msg_upload SET state='ready' WHERE id=${f.upload}`;await readDeny(a,m,f);await db.admin`UPDATE feishu_admin.msg_upload SET state='attached' WHERE id=${f.upload}`
 await db.admin`UPDATE feishu_admin.msg_attachment SET state='unavailable' WHERE id=${f.binding}`;await readDeny(a,m,f);await db.admin`UPDATE feishu_admin.msg_attachment SET state='available' WHERE id=${f.binding}`
 for(const[column,value,restore]of [['resource_kind','task','message'],['resource_public_id',other.publicId,m.publicId],['binding_public_id',randomUUID(),f.bindingPublic]] as const){await db.admin.unsafe('UPDATE feishu_admin.file_reference SET '+column+'=? WHERE id=?',[value,f.reference]);await readDeny(a,m,f);await db.admin.unsafe('UPDATE feishu_admin.file_reference SET '+column+'=? WHERE id=?',[restore,f.reference])}
 await db.admin`UPDATE feishu_admin.file_reference SET removed_at=now() WHERE id=${f.reference}`;await readDeny(a,m,f);const second=await bind(m,1,f);expect((await readRun(a,m,f)).data.binding).toMatchObject({bindingPublicId:second.bindingPublic,referenceId:second.reference})
})
it('MSG-FILES-READ-007: actual session revocation rejects reuse and owner scope restores the pooled caller tenant',async()=>{
 const o=await person(),a=await person(),c=await conversation(o,[a]),m=await message(c),f=await bind(m);await readRun(a,m,f)
 const uuid='organization__read_pool_proof',api={schemaVersion:2,module:'organization',uuid,fragment:true,params:[],transaction:{datasource:'Lark'},blocks:[{uuid:'starter',nextBlock:'rows'},{uuid:'rows',functionName:'list',inputs:{datasource:'Lark',table:'feishu_admin.member',fields:['tenant_id','id'],conditions:[],limit:100},outputs:['datas'],nextBlock:null}],response:{rows:{template:'{{blocks.rows.outputs.datas}}'}}}
 const result=await executeFragmentCommand({fragmentUuid:uuid,params:{}},{context:a.context,resolveCapabilities:candidateCapabilities,loadApiJson:async name=>name===uuid?api:loadApiJson(name),limits});expect(result.data.rows).toEqual([{tenant_id:a.tenant,id:a.member}]);expect(a.context.principal!.tenantId).toBe(a.tenant)
 await db.admin`UPDATE feishu_admin.login_session SET revoked_at=now(),revoked_reason='test' WHERE id=${a.session}`;await readDeny(a,m,f,'UNAUTHENTICATED')
})
it('MSG-FILES-READ-008: held conversation/message/epoch/object locks fence recall until commit, and the next read rejects',async()=>{
 const o=await person(),a=await person(),c=await conversation(o,[a]),m=await message(c),f=await bind(m),before=await readSnapshot();let release!:()=>void,held!:()=>void
 const releaseGate=new Promise<void>(done=>{release=done}),heldGate=new Promise<void>(done=>{held=done})
 const pending=readRun(a,m,f,{executeTransaction:async(datasource:string,callback:any,options:any)=>executeDatasourceTransaction(datasource,async execute=>{const r=await callback(execute);held();await releaseGate;return r},options)})
 await Promise.race([heldGate,pending.then(()=>{throw new Error('unexpected early completion')})])
 const recall=db.admin.begin(async tx=>{await tx`SELECT id FROM feishu_admin.msg_conversation WHERE id=${c.id} FOR UPDATE`;await tx`UPDATE feishu_admin.msg_message SET status='recalled',body_json=NULL,plain_text=NULL,recalled_at=now(),row_version=row_version+1 WHERE id=${m.id}`})
 try{let waits=0;const until=Date.now()+3000;do{const[r]=await db.admin`SELECT COUNT(*) AS count FROM performance_schema.data_lock_waits`;waits=Number(r!.count);if(waits)break;await new Promise(done=>setTimeout(done,20))}while(Date.now()<until);expect(waits).toBeGreaterThan(0)}finally{release();await pending;await recall}
 await readDeny(a,m,f);const after=await readSnapshot();expect(after.attachments).toEqual(before.attachments);expect(after.references).toEqual(before.references);expect(after.objects).toEqual(before.objects);expect(after.messages.find(x=>x.id===m.id)).toMatchObject({status:'recalled',row_version:'2'})
},15000)

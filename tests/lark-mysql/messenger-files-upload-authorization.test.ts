import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest'
import { executeDatasourceTransaction } from 'mokelay-server-core/utils/db'
import { createExecutionContext } from 'mokelay-server-core/utils/execution-context'
import { executeFragmentCommand } from 'mokelay-server-core/utils/orchestration'
import { createLarkMysqlTestDatabase } from '../helpers/lark-mysql'
import { recordLarkEvidence } from '../helpers/lark-evidence'
import { candidateCapabilities, loadApiJson, messengerLimits as limits } from '../helpers/files-target-authorization'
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
it('MSG-FILES-ACCESS-001: owner and ordinary same-tenant member derive real owner/current epoch without writing upload state',async()=>{
 const owner=await person(),member=await person(owner.tenant),c=await conversation(owner,[member]),before=await snapshot()
 for(const actor of [owner,member])expect((await run(actor,c)).data).toEqual({ownerTenantId:owner.tenant,ownerMemberId:owner.member,conversationId:c.id,conversationPublicId:c.publicId,participantId:c.participants.find(x=>x.person===actor)!.id,membershipVersion:'3',historyFromSeq:'25',conversationVersion:'1',memberSetVersion:'5'})
 expect(await snapshot()).toEqual(before)
})
it('MSG-FILES-ACCESS-002: no membership, removed member and closed/stale epoch deny with exact unchanged business rows',async()=>{
 const owner=await person(),member=await person(owner.tenant),outsider=await person(owner.tenant),c=await conversation(owner,[member])
 const deny=async(actor:Person)=>{const before=await snapshot();await expect(run(actor,c)).rejects.toMatchObject({data:{code:'FILE_UNAVAILABLE'}});expect(await snapshot()).toEqual(before)}
 await deny(outsider)
 await db.admin`UPDATE feishu_admin.msg_participant SET state='removed',left_at=now() WHERE id=${c.participants[1].id}`;await deny(member)
 await db.admin`UPDATE feishu_admin.msg_participant SET state='joined',left_at=NULL WHERE id=${c.participants[1].id}`
 await db.admin`UPDATE feishu_admin.msg_membership_epoch SET valid_to_version=6,left_at=now() WHERE participant_id=${c.participants[1].id}`;await deny(member)
 await db.admin`UPDATE feishu_admin.msg_membership_epoch SET valid_to_version=NULL,left_at=NULL,membership_version=2 WHERE participant_id=${c.participants[1].id}`;await deny(member)
})
async function denied(actor:Person,c:Awaited<ReturnType<typeof conversation>>,code:string){const before=await snapshot();await expect(run(actor,c)).rejects.toMatchObject({data:{code}});expect(await snapshot()).toEqual(before)}
async function setSpeak(c:Awaited<ReturnType<typeof conversation>>,speak:string){await db.admin`UPDATE feishu_admin.msg_conversation SET settings=${JSON.stringify({...settings,speak})} WHERE id=${c.id}`}
async function contactPolicy(tenant:string,allowed:boolean){await db.admin`INSERT INTO feishu_admin.ct_directory_policy(public_id,tenant_id,base_visibility,external_allowed) VALUES(${randomUUID()},${tenant},'all',${allowed}) ON CONFLICT(tenant_id) DO UPDATE SET external_allowed=${allowed}`}
async function messagePolicy(tenant:string,allowed:boolean){await db.admin`INSERT INTO feishu_admin.msg_policy(public_id,tenant_id,edit_window_seconds,recall_window_seconds,group_limit,external_allowed) VALUES(${randomUUID()},${tenant},86400,86400,5000,${allowed}) ON CONFLICT(tenant_id) DO UPDATE SET external_allowed=${allowed}`}
async function pair(a:Person,b:Person,state='connected'){const left=BigInt(a.tenant)<BigInt(b.tenant)?a:b,right=left===a?b:a;const[p]=await db.admin`INSERT INTO feishu_admin.ct_pair(public_id,left_tenant_id,left_member_id,right_tenant_id,right_member_id,state,connected_at,removed_at) VALUES(${randomUUID()},${left.tenant},${left.member},${right.tenant},${right.member},${state},now(),${state==='removed'?new Date():null}) RETURNING id`;return p!.id as string}
it('MSG-FILES-ACCESS-003: current group speak policy respects admin and authoritative owner; forged participant owner does not grant ownership',async()=>{
 const owner=await person(),member=await person(owner.tenant),c=await conversation(owner,[member]);await setSpeak(c,'managers');await denied(member,c,'SPEAK_FORBIDDEN')
 await db.admin`UPDATE feishu_admin.msg_participant SET role='admin' WHERE id=${c.participants[1].id}`;expect((await run(member,c)).data.participantId).toBe(c.participants[1].id)
 await setSpeak(c,'owner');await denied(member,c,'SPEAK_FORBIDDEN');expect((await run(owner,c)).data.ownerMemberId).toBe(owner.member)
 await db.admin`UPDATE feishu_admin.msg_participant SET role='member' WHERE id=${c.participants[0].id}`;await db.admin`UPDATE feishu_admin.msg_participant SET role='owner' WHERE id=${c.participants[1].id}`;await denied(member,c,'FILE_UNAVAILABLE')
})
it('MSG-FILES-ACCESS-004: revoked session, stale auth version, frozen member and dissolved conversation cannot reuse an earlier upload authorization',async()=>{
 const owner=await person(),member=await person(owner.tenant),c=await conversation(owner,[member]);await run(member,c)
 await db.admin`UPDATE feishu_admin.login_session SET revoked_at=now(),revoked_reason='fixture' WHERE id=${member.session}`;await denied(member,c,'UNAUTHENTICATED');await db.admin`UPDATE feishu_admin.login_session SET revoked_at=NULL,revoked_reason=NULL WHERE id=${member.session}`
 await db.admin`UPDATE feishu_admin.tenant_account SET auth_version=2 WHERE id=${member.account}`;await denied(member,c,'UNAUTHENTICATED');await db.admin`UPDATE feishu_admin.tenant_account SET auth_version=1 WHERE id=${member.account}`
 await db.admin`UPDATE feishu_admin.member SET account_status='frozen' WHERE id=${member.member}`;await denied(member,c,'UNAUTHENTICATED');await db.admin`UPDATE feishu_admin.member SET account_status='active' WHERE id=${member.member}`
 await db.admin`UPDATE feishu_admin.msg_conversation SET status='dissolved',dissolved_at=now() WHERE id=${c.id}`;await denied(member,c,'FILE_UNAVAILABLE')
})
it('MSG-FILES-ACCESS-005: independent external group membership survives absent/removed contact pair and personal request opt-out',async()=>{
 const owner=await person(),member=await person(),c=await conversation(owner,[member]),before=await snapshot()
 expect((await run(member,c)).data).toMatchObject({ownerTenantId:owner.tenant,ownerMemberId:owner.member,participantId:c.participants[1].id})
 const relationship=await pair(owner,member);await db.admin`UPDATE feishu_admin.ct_pair SET state='removed',removed_at=now() WHERE id=${relationship}`
 for(const actor of [owner,member])await db.admin`INSERT INTO feishu_admin.ct_preferences(public_id,tenant_id,member_id,allow_requests) VALUES(${randomUUID()},${actor.tenant},${actor.member},false)`
 expect((await run(member,c)).data.participantId).toBe(c.participants[1].id);expect((await run(owner,c)).data.participantId).toBe(c.participants[0].id)
 expect(await snapshot()).toEqual(before)
})
it('MSG-FILES-ACCESS-006: either tenant Contacts/Messenger policy revokes external upload, including owner send into a multi-tenant group',async()=>{
 const owner=await person(),member=await person(),third=await person(),c=await conversation(owner,[member,third]);await run(owner,c)
 for(const tenant of [owner.tenant,member.tenant,third.tenant])for(const policy of [contactPolicy,messagePolicy]){
  await policy(tenant,false);await denied(owner,c,'EXTERNAL_DISABLED');await denied(member,c,'EXTERNAL_DISABLED');await policy(tenant,true)
 }
 expect((await run(member,c)).data.ownerTenantId).toBe(owner.tenant)
})
it('MSG-FILES-ACCESS-007: external direct requires exact connected pair and both personal request policies; owner cannot bypass the counterpart',async()=>{
 const owner=await person(),member=await person(),unrelated=await person(),c=await conversation(owner,[member],'direct')
 await pair(owner,unrelated);await denied(owner,c,'EXTERNAL_RELATION_REQUIRED');const relation=await pair(owner,member)
 expect((await run(owner,c)).data.ownerTenantId).toBe(owner.tenant);expect((await run(member,c)).data.participantId).toBe(c.participants[1].id)
 for(const actor of [owner,member]){
  await db.admin`INSERT INTO feishu_admin.ct_preferences(public_id,tenant_id,member_id,allow_requests) VALUES(${randomUUID()},${actor.tenant},${actor.member},false) ON CONFLICT(tenant_id,member_id) DO UPDATE SET allow_requests=false`
  await denied(owner,c,'EXTERNAL_DISABLED');await denied(member,c,'EXTERNAL_DISABLED');await db.admin`UPDATE feishu_admin.ct_preferences SET allow_requests=true WHERE member_id=${actor.member}`
 }
 await db.admin`UPDATE feishu_admin.ct_pair SET state='removed',removed_at=now() WHERE id=${relation}`;await denied(owner,c,'EXTERNAL_RELATION_REQUIRED')
})
it('MSG-FILES-ACCESS-008: same-tenant direct and self are supported; frozen direct counterpart denies and self cardinality cannot be spoofed',async()=>{
 const owner=await person(),member=await person(owner.tenant),direct=await conversation(owner,[member],'direct'),self=await conversation(owner,[],'self')
 expect((await run(owner,direct)).data.conversationId).toBe(direct.id);expect((await run(owner,self)).data.conversationId).toBe(self.id)
 await db.admin`UPDATE feishu_admin.tenant_account SET status='locked' WHERE id=${member.account}`;await denied(owner,direct,'FILE_UNAVAILABLE')
 const invalid=await conversation(owner,[await person(owner.tenant)],'self');await denied(owner,invalid,'FILE_UNAVAILABLE')
})
it('MSG-FILES-ACCESS-009: history epoch mismatch/future start and owner tenant freeze fail closed without changing data',async()=>{
 const owner=await person(),member=await person(),c=await conversation(owner,[member])
 await db.admin`UPDATE feishu_admin.msg_membership_epoch SET history_from_seq=24 WHERE participant_id=${c.participants[1].id}`;await denied(member,c,'FILE_UNAVAILABLE');await db.admin`UPDATE feishu_admin.msg_membership_epoch SET history_from_seq=25,valid_from_version=6 WHERE participant_id=${c.participants[1].id}`;await denied(member,c,'FILE_UNAVAILABLE')
 await db.admin`UPDATE feishu_admin.msg_membership_epoch SET valid_from_version=4 WHERE participant_id=${c.participants[1].id}`;await db.admin`UPDATE feishu_admin.tenant SET status='suspended' WHERE id=${owner.tenant}`;await denied(member,c,'FILE_UNAVAILABLE')
})
it('MSG-FILES-ACCESS-010: subject routing rejects an unrelated participant and a later pooled actor still receives only its own tenant',async()=>{
 const owner=await person(),member=await person(),c=await conversation(owner,[member]),other=await person(),unrelated=await conversation(other)
 const before=await snapshot();await expect(executeFragmentCommand({fragmentUuid:'messenger__files_subject',params:{target_id:c.publicId,participant_id:unrelated.participants[0].id}},{context:member.context,resolveCapabilities:candidateCapabilities,loadApiJson,limits})).rejects.toMatchObject({data:{code:'FILE_UNAVAILABLE'}})
 expect(await snapshot()).toEqual(before);expect((await run(member,c)).data.ownerTenantId).toBe(owner.tenant)
 const uuid='organization__candidate_scope_check',api={schemaVersion:2,module:'organization',uuid,fragment:true,params:[],transaction:{datasource:'Lark'},blocks:[{uuid:'starter',nextBlock:'members'},{uuid:'members',functionName:'list',inputs:{datasource:'Lark',table:'feishu_admin.member',fields:['tenant_id','id'],conditions:[],limit:100},outputs:['datas'],nextBlock:null}],response:{rows:{template:'{{blocks.members.outputs.datas}}'}}}
 const result=await executeFragmentCommand({fragmentUuid:uuid,params:{}},{context:member.context,resolveCapabilities:candidateCapabilities,loadApiJson:async name=>name===uuid?api:loadApiJson(name),limits})
 expect(result.data.rows).toEqual([{tenant_id:member.tenant,id:member.member}])
})
it('MSG-FILES-ACCESS-011: committed Contacts scope deny blocks group collaboration without consulting personal pair or request preference',async()=>{
 const owner=await person(),member=await person(),c=await conversation(owner,[member]);await run(member,c)
 const[scope]=await db.admin`INSERT INTO feishu_admin.scope_set(tenant_id,name,base_mode,domain) VALUES(${member.tenant},'Synthetic external deny','all','people') RETURNING id`
 const[rule]=await db.admin`INSERT INTO feishu_admin.ct_visibility_rule(public_id,tenant_id,viewer_scope_id,kind,effect) VALUES(${randomUUID()},${member.tenant},${scope!.id},'external','deny') RETURNING id`
 await denied(member,c,'EXTERNAL_DISABLED');await denied(owner,c,'EXTERNAL_DISABLED')
 await db.admin`DELETE FROM feishu_admin.ct_visibility_rule WHERE id=${rule!.id}`
 expect((await run(member,c)).data.participantId).toBe(c.participants[1].id)
})
it('MSG-FILES-ACCESS-012: shared tenant authorization locks delay revocation until commit and the next request sees the committed deny',async()=>{
 const owner=await person(),member=await person(),c=await conversation(owner,[member]);await messagePolicy(owner.tenant,true)
 const before=await snapshot();let release!:()=>void,held!:()=>void
 const releaseGate=new Promise<void>(done=>{release=done}),heldGate=new Promise<void>(done=>{held=done})
 const pending=run(member,c,{executeTransaction:async(datasource:string,callback:any,options:any)=>executeDatasourceTransaction(datasource,async execute=>{const result=await callback(execute);held();await releaseGate;return result},options)})
 await heldGate
 const revocation=db.admin.begin(async tx=>{await tx`SELECT id FROM feishu_admin.tenant WHERE id=${owner.tenant} FOR UPDATE`;await tx`UPDATE feishu_admin.msg_policy SET external_allowed=false WHERE tenant_id=${owner.tenant}`})
 try{
  let waits=0;const until=Date.now()+2000
  do{const[row]=await db.admin`SELECT COUNT(*) AS count FROM performance_schema.data_lock_waits`;waits=Number(row!.count);if(waits)break;await new Promise(done=>setTimeout(done,20))}while(Date.now()<until)
  expect(waits).toBeGreaterThan(0)
 }finally{release();await pending;await revocation}
 await denied(member,c,'EXTERNAL_DISABLED');expect(await snapshot()).toEqual(before)
 expect(await db.admin`SELECT external_allowed FROM feishu_admin.msg_policy WHERE tenant_id=${owner.tenant}`).toEqual([{external_allowed:false}])
},10000)

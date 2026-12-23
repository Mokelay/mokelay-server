import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { beforeAll,afterAll,it,expect } from 'vitest'
import { executeFragmentCommand } from 'mokelay-server-core/utils/orchestration'
import type { SQL } from 'drizzle-orm'
import { MySqlDialect } from 'drizzle-orm/mysql-core'
import { executeDatasourceTransaction } from 'mokelay-server-core/utils/db'
import { createExecutionContext } from 'mokelay-server-core/utils/execution-context'
import { larkCapabilities } from '../../server/utils/lark/application'
import { createLarkMysqlTestDatabase } from '../helpers/lark-mysql'
import { recordLarkEvidence,recordTestRelease } from '../helpers/lark-evidence'
let db:Awaited<ReturnType<typeof createLarkMysqlTestDatabase>>
const pending=process.env.LARK_M1_CANDIDATE_ROOT
const published=new Map<string,string>()
beforeAll(async()=>{
 if(process.env.LARK_MESSENGER_RELEASE){
  if(pending)throw new Error('Cannot combine a candidate with a published release')
  const bytes=await readFile('server/assets/lark/manifest.json','utf8'),manifest=JSON.parse(bytes)
  expect(manifest.releaseId).toBe(process.env.LARK_MESSENGER_RELEASE)
  for(const asset of manifest.assets)published.set(asset.path,asset.sha256)
  recordTestRelease(manifest.releaseId,createHash('sha256').update(bytes).digest('hex'))
 }
 db=await createLarkMysqlTestDatabase()
},120000)
afterAll(async()=>{await db?.close()})
const loadApiJson=async(id:string)=>{
 const path='apis/fragment/'+id+'.json'
 if(pending&&['messenger__initial_projection_local','messenger__initial_projection_row','messenger__initial_projection_seed'].includes(id))
   return JSON.parse(await readFile(resolve(pending,path),'utf8'))
 const bytes=await readFile(resolve('server/assets/lark',path),'utf8')
 if(process.env.LARK_MESSENGER_RELEASE)expect(createHash('sha256').update(bytes).digest('hex')).toEqual(published.get(path))
 return JSON.parse(bytes)
}
async function person(tenant?:string){
 if(!tenant){const[t]=await db.admin`INSERT INTO feishu_admin.tenant(code,name) VALUES(${randomUUID()},'Discovery boundary') RETURNING id`;tenant=String(t!.id)}
 const[m]=await db.admin`INSERT INTO feishu_admin.member(tenant_id,public_id,display_name,account_status) VALUES(${tenant},${randomUUID()},'Boundary member','active') RETURNING id,public_id`
 const[a]=await db.admin`INSERT INTO feishu_admin.tenant_account(tenant_id,member_id,status) VALUES(${tenant},${m!.id},'active') RETURNING id`
 const[b]=await db.admin`INSERT INTO feishu_admin.browser_session(binding_hash,display_name,expires_at) VALUES(${randomBytes(32).toString('hex')},'Boundary browser',now()+interval '1 hour') RETURNING id,public_id`
 const[s]=await db.admin`INSERT INTO feishu_admin.login_session(tenant_id,member_id,tenant_account_id,browser_session_id,token_hash,auth_method,expires_at,token_family_id,auth_version,auth_level,auth_time,absolute_expires_at,idle_expires_at) VALUES(${tenant},${m!.id},${a!.id},${b!.id},${randomBytes(32).toString('hex')},'password',now()+interval '1 hour',${randomUUID()},1,'single',now(),now()+interval '1 day',now()+interval '1 hour') RETURNING id,public_id`
 return{tenant,member:String(m!.id),context:createExecutionContext({entrypoint:'internal',principal:{tenantId:tenant,memberId:String(m!.id),memberPublicId:String(m!.public_id),accountId:String(a!.id),sessionId:String(s!.id),sessionPublicId:String(s!.public_id),credentialKind:'cookie',authVersion:'1',sessionGeneration:'1',authLevel:'single'},browser:{id:String(b!.id),publicId:String(b!.public_id)}})}
}
type Person=Awaited<ReturnType<typeof person>>
type Projection={participant:Record<string,unknown>,event:{id:string,seq:string}}
async function fixture(prior?:{owner:Person,peer:Person,outsider:Person}){
 const owner=prior?.owner??await person(),peer=prior?.peer??await person(owner.tenant),outsider=prior?.outsider??await person(owner.tenant)
 const[c]=await db.admin`INSERT INTO feishu_admin.msg_conversation(public_id,owner_tenant_id,owner_member_id,kind,name,next_seq,next_event_seq,member_limit,settings,active_member_count,member_set_version) VALUES(${randomUUID()},${owner.tenant},${owner.member},'group','Initial discovery',1,3,500,'{}',2,2) RETURNING id,public_id`
 const projections:Projection[]=[]
 for(const[p,i]of [[owner,0],[peer,1]] as const){const[m]=await db.admin`INSERT INTO feishu_admin.msg_participant(public_id,conversation_id,identity_tenant_id,member_id,role,history_from_seq,joined_at,membership_version) VALUES(${randomUUID()},${c!.id},${p.tenant},${p.member},${i===0?'owner':'member'},1,now(),1) RETURNING id`;const[row]=await db.admin`SELECT id,public_id,conversation_id,identity_tenant_id,member_id,role,state,history_from_seq,membership_version,row_version FROM feishu_admin.msg_participant WHERE id=${m!.id}`;const event={id:randomUUID(),seq:String(i+1)};await db.admin`INSERT INTO feishu_admin.msg_event(public_id,conversation_id,event_type,event_seq,resource_version,payload,attempts,expires_at) VALUES(${event.id},${c!.id},'member.changed',${event.seq},1,${JSON.stringify({participant_id:row!.public_id,membership_version:'1',state:'joined',reason:'conversation.created'})},0,now()+interval '7 days')`;projections.push({participant:row!,event})}
 return{owner,peer,outsider,conversation:{id:String(c!.id),public_id:String(c!.public_id)},projections}
}
async function snapshot(){return{sync:await db.admin`SELECT identity_tenant_id,member_id,next_discovery_seq,row_version FROM feishu_admin.msg_account_sync_state ORDER BY id`,events:await db.admin`SELECT identity_tenant_id,member_id,discovery_seq,source_event_id,conversation_public_id,membership_version,kind FROM feishu_admin.msg_account_event ORDER BY id`,projection:await db.admin`SELECT identity_tenant_id,member_id,conversation_public_id,membership_version,last_member_event_seq,state,row_version FROM feishu_admin.msg_account_conversation ORDER BY id`}}
const run=(actor:Person,value:{conversation:Record<string,unknown>,projections:Projection[]})=>executeFragmentCommand({fragmentUuid:'messenger__initial_projection_batch',params:{conversation:value.conversation,projections:value.projections}},{context:actor.context,resolveCapabilities:larkCapabilities,loadApiJson,limits:{maxSteps:300000,maxItems:5000,maxDepth:48}})
it('MSG-M1-PROJECTION-001: one own-tenant scope publishes only the exact current participants and durable source events, preserving original identity',async()=>{
 const f=await fixture(),original=structuredClone(f.owner.context);expect((await run(f.owner,f)).data).toEqual({projected:true});expect(f.owner.context).toEqual(original)
 expect(await db.admin`SELECT member_id,next_discovery_seq FROM feishu_admin.msg_account_sync_state WHERE identity_tenant_id=${f.owner.tenant} ORDER BY member_id`).toEqual([{member_id:f.owner.member,next_discovery_seq:'2'},{member_id:f.peer.member,next_discovery_seq:'2'}])
 expect(await db.admin`SELECT member_id,discovery_seq,source_event_id,conversation_public_id,membership_version,kind FROM feishu_admin.msg_account_event WHERE identity_tenant_id=${f.owner.tenant} ORDER BY member_id`).toEqual(f.projections.map(p=>({member_id:p.participant.member_id,discovery_seq:'1',source_event_id:p.event.id,conversation_public_id:f.conversation.public_id,membership_version:'1',kind:'joined'})))
 expect(await db.admin`SELECT member_id,conversation_public_id,membership_version,last_member_event_seq,state FROM feishu_admin.msg_account_conversation WHERE identity_tenant_id=${f.owner.tenant} ORDER BY member_id`).toEqual(f.projections.map(p=>({member_id:p.participant.member_id,conversation_public_id:f.conversation.public_id,membership_version:'1',last_member_event_seq:p.event.seq,state:'joined'})))
 await recordLarkEvidence('database',{scope:'Internal capability boundary; not a new HTTP operation',assertion:'Exact fixture member/event/sequence tuples and original principal match',passed:true})
})
for(const kind of ['forged member','duplicate extra member','epoch mismatch','event mismatch','swapped source events','wrong owner','cross-tenant target'] as const)it('MSG-M1-PROJECTION-002 '+kind+': reject the entire batch without changing any account sequence, event or projection',async()=>{
 const f=await fixture(),value={conversation:structuredClone(f.conversation),projections:structuredClone(f.projections)};let actor=f.owner,code='SCOPE_FORBIDDEN'
 if(kind==='forged member')value.projections[1]!.participant.member_id=f.outsider.member
 if(kind==='duplicate extra member')value.projections.push(structuredClone(value.projections[0]!))
 if(kind==='epoch mismatch')value.projections[1]!.participant.membership_version='2'
 if(kind==='event mismatch'){value.projections[1]!.event.id=randomUUID();code='VERSION_CONFLICT'}
 if(kind==='swapped source events'){[value.projections[0]!.event,value.projections[1]!.event]=[value.projections[1]!.event,value.projections[0]!.event];code='VERSION_CONFLICT'}
 if(kind==='wrong owner')actor=f.outsider
 if(kind==='cross-tenant target'){actor=await person();code='RESOURCE_NOT_FOUND'}
 const before=await snapshot();await expect(run(actor,value)).rejects.toMatchObject({data:{code}});expect(await snapshot()).toEqual(before)
 await recordLarkEvidence('database',{scope:'Internal capability boundary',kind,errorCode:code,unchanged:true,rows:before})
})
it('MSG-M1-PROJECTION-003: an existing projection conflict after sequence advancement rolls back all batch writes, then another pooled principal remains isolated',async()=>{
 const f=await fixture();await run(f.owner,f);const before=await snapshot();await expect(run(f.owner,f)).rejects.toMatchObject({data:{code:'BLOCK_DUPLICATE_RECORD'}});expect(await snapshot()).toEqual(before)
 const other=await person();await expect(run(other,f)).rejects.toMatchObject({data:{code:'RESOURCE_NOT_FOUND'}});expect(await snapshot()).toEqual(before)
 await recordLarkEvidence('database',{scope:'Internal capability rollback',assertion:'All sequence/event/projection rows unchanged after mid-write conflict and reused-connection denial',rows:before})
})

for(const mode of ['mixed','existing'] as const)it('MSG-M1-PROJECTION-004 '+mode+' / exact int64 counters and event ownership independent of input order',async()=>{
 const f=await fixture(),t=f.owner.tenant
 const existing=[f.peer,...(mode==='existing'?[f.owner]:[])]
 const high=9007199254741001n
 for(const [idx,actor]of existing.entries()){
   await db.admin`INSERT INTO feishu_admin.msg_account_sync_state(public_id,identity_tenant_id,member_id,next_discovery_seq,row_version)
     VALUES(${randomUUID()},${t},${actor.member},${String(high+BigInt(idx))},21)`
 }
 const result=await run(f.owner,{...f,projections:f.projections.slice().reverse()})
 expect(result.data).toEqual({projected:true})
 const rows=await db.admin`SELECT s.member_id,s.next_discovery_seq,s.row_version,e.discovery_seq,e.source_event_id,a.last_member_event_seq
  FROM feishu_admin.msg_account_sync_state s JOIN feishu_admin.msg_account_event e USING(identity_tenant_id,member_id)
   JOIN feishu_admin.msg_account_conversation a USING(identity_tenant_id,member_id,conversation_public_id)
  WHERE s.identity_tenant_id=${t} ORDER BY s.member_id`
 expect(rows).toEqual([f.owner,f.peer].map((actor,i)=>{
   const previous=existing.indexOf(actor),seq=previous<0?1n:high+BigInt(previous)
   return {member_id:actor.member,next_discovery_seq:String(seq+1n),row_version:previous<0?'2':'22',
           discovery_seq:String(seq),source_event_id:f.projections[i]!.event.id,last_member_event_seq:f.projections[i]!.event.seq}
 }))
 recordLarkEvidence('database',{scope:'Initial discovery sequence and owner',mode,rows})
})


it('MSG-M1-PROJECTION-005 / two conversations race to initialize the same actors, losing reservation keeps the independent committed sequence',async()=>{
 const first=await fixture(),second=await fixture(first),t=first.owner.tenant
 let raced=false,recovered=false
 const result=await executeFragmentCommand({
   fragmentUuid:'messenger__initial_projection_batch',
   params:{conversation:first.conversation,projections:first.projections},
 },{
   context:first.owner.context,resolveCapabilities:larkCapabilities,loadApiJson,limits:{maxSteps:300000,maxItems:5000,maxDepth:48},
   executeTransaction:(ds,fn,options)=>executeDatasourceTransaction(ds,execute=>fn(async <R extends Record<string,unknown>>(query:SQL)=>{
     const sql=new MySqlDialect().sqlToQuery(query).sql
     const result=await execute<R>(query)
     if(/^ROLLBACK TO SAVEPOINT/i.test(sql))recovered=true
     if(!raced && /^SELECT .*msg_account_sync_state.* IN /i.test(sql)){
       raced=true
       expect((await run(second.owner,second)).data).toEqual({projected:true})
     }
     return result
   }),options)
 })
 expect(result.data).toEqual({projected:true})
 expect({raced,recovered}).toEqual({raced:true,recovered:true})
 const rows=await db.admin`SELECT e.member_id,s.next_discovery_seq,s.row_version,e.discovery_seq,e.conversation_public_id,e.source_event_id
   FROM feishu_admin.msg_account_event e JOIN feishu_admin.msg_account_sync_state s USING(identity_tenant_id,member_id)
   JOIN feishu_admin.msg_account_conversation a USING(identity_tenant_id,member_id,conversation_public_id)
   WHERE s.identity_tenant_id=${t} ORDER BY e.member_id,e.discovery_seq`
 expect(rows).toEqual([first.owner,first.peer].flatMap((actor,i)=>[second,first].map((f,j)=>({
   member_id:actor.member,next_discovery_seq:'3',row_version:'3',discovery_seq:String(j+1),
   conversation_public_id:f.conversation.public_id,source_event_id:f.projections[i]!.event.id,
 }))))
 recordLarkEvidence('database',{scope:'Overlapping account initialization',raced,recovered,rows})
},30000)


import {createHash,randomBytes,randomUUID} from 'node:crypto'
import {readFileSync} from 'node:fs'
import {beforeAll,expect,it,vi} from 'vitest'
import {enrollDocumentActor} from '../helpers/docs-step-up'
import type {ApplicationRelease} from 'mokelay-server-core/utils/application-release'
import {startLarkWorker,stopLarkProcess} from '../helpers/lark-process'
import {DslWorker} from '../../server/utils/lark/worker'
import {MysqlWorkerDatabase} from '../../server/utils/lark/mysql-worker-database'
import {assertLarkApiData,auditedFetch,recordLarkEvidence} from '../helpers/lark-evidence'
import {docsFixture,type DocsActor} from '../helpers/docs-fixture'
const active=JSON.parse(readFileSync('server/assets/lark/manifest.json','utf8')) as ApplicationRelease
const identifiers=randomBytes(32),password=randomUUID()+'!LowerUpper'
beforeAll(()=>{
 vi.stubEnv('LARK_AUTH_IDENTIFIER_KEY_B64',identifiers.toString('base64'))
 vi.stubEnv('LARK_AUTH_DELIVERY_KEY_B64',randomBytes(32).toString('base64'))
})
const f=docsFixture(['docTransferCreate','docTransferDecide','docPurge','docJobGet','docTrash'],{
 jobs:['jobs/docs.purge.json'],
 entries:active.http.filter(e=>['AUTH_FLOW_CREATE','AUTH_PASSWORD_VERIFY'].includes(e.origin.operationId)),
 internalNames:['auth.flow.route','auth.session.revalidate'],
}),request=f.request
const ok=(v:any)=>{expect(v,JSON.stringify(v)).toMatchObject({ok:true});return v.data}
const denied=(v:any,code:string)=>expect(v,JSON.stringify(v)).toMatchObject({ok:false,error:{code}})
const match=(version:number,key=randomUUID())=>({key,ifMatch:'"'+version+'"'})
const enroll=(a:DocsActor)=>enrollDocumentActor(f,a,password,identifiers)
async function stepUp(a:DocsActor,email:string,resource_id:string,version:number,value:string,operation='docTransferCreate'){
 const digest=createHash('sha256').update(JSON.stringify({operation,resource_id,value,version})).digest('hex')
 async function post(op:string,body:unknown){
  const entry=f.release.manifest.http.find(x=>x.origin.operationId===op)!
  const res=await auditedFetch(new URL(entry.path,f.base),{method:'POST',headers:{...a.cookie,'Idempotency-Key':randomUUID(),
      'content-type':'application/json'},body:JSON.stringify(body)})
  return ok(await res.json())
 }
 const {flow_id}=await post('AUTH_FLOW_CREATE',{intent:'step_up',return_path:'/docs/reauth/'+digest})
 const verified=await post('AUTH_PASSWORD_VERIFY',{flow_id,identifier:{kind:'email',value:email},password})
 expect(verified.next_action).toBe('COMPLETE')
 return flow_id as string
}

it('AC-DOC-TRANSFER: recipient, proof purpose, failed CAS, replay, and owner + ACL + Files atomic handover',async()=>{
 const seed=await f.seed(),{owner,editor,viewer,resource_id}=seed,sql=f.database.admin
 const recipient=await f.identity(editor),alternate=await f.identity(viewer),email=await enroll(owner)
 const reauth_token=await stepUp(owner,email,resource_id,1,recipient.member_id)
 const body={resource_id,to_member_id:recipient.member_id,reauth_token},key=randomUUID()
 denied(await request(owner,'docTransferCreate',{...body,to_member_id:alternate.member_id},match(1)),'FORBIDDEN')
 denied(await request(editor,'docTransferCreate',body,match(1)),'FORBIDDEN')
 denied(await request(owner,'docTransferCreate',body,match(2)),'VERSION_CONFLICT')
 const invite=ok(await request(owner,'docTransferCreate',body,match(1,key)))
 expect(invite).toMatchObject({resource_id,to_member_id:recipient.member_id,state:'pending',version:1})
 expect(ok(await request(owner,'docTransferCreate',body,match(1,key)))).toEqual(invite)
 denied(await request(owner,'docTransferCreate',body,match(1)),'FORBIDDEN')
 const rows=await sql`SELECT r.owner_member_id,tr.public_id,tr.state,tr.to_member_id,tr.resource_version,n.channel,n.recipient_member_id,
 f.state AS proof,TIMESTAMPDIFF(HOUR,tr.created_at,tr.expires_at) AS ttl
 FROM feishu_admin.doc_transfer tr JOIN feishu_admin.doc_resource r ON tr.resource_id=r.id
 JOIN feishu_admin.doc_notification n ON n.resource_id=r.id JOIN feishu_admin.auth_flow f ON f.public_id=${reauth_token}
 WHERE r.id=${seed.id}`
 assertLarkApiData('docTransferCreate','Recipient notified, owner unchanged, proof consumed by one invitation',
 rows.map(r=>[r.owner_member_id,r.public_id,r.state,r.to_member_id,r.resource_version,r.channel,r.recipient_member_id,r.proof]),
 [[owner.m,invite.id,'pending',editor.m,'1','inbox',editor.m,'completed']])
 expect(Number(rows[0]!.ttl)).toBeGreaterThanOrEqual(167)
 const decision={resource_id,transfer_id:invite.id,decision:'accept'}
 denied(await request(viewer,'docTransferDecide',decision),'FORBIDDEN')
 const outcomes=await Promise.all([request(editor,'docTransferDecide',decision),request(editor,'docTransferDecide',decision)])
 expect(outcomes.filter(o=>o.ok)).toHaveLength(1)
 denied(outcomes.find(o=>!o.ok),'TRANSFER_STALE')
 expect(ok(outcomes.find(o=>o.ok))).toMatchObject({state:'accepted',version:2})
 const current=await sql`SELECT r.owner_member_id,r.row_version,m.owner_member_id AS file_owner,tr.state,a.role
 FROM feishu_admin.doc_resource r JOIN feishu_admin.managed_resource m ON m.id=r.managed_resource_id
 JOIN feishu_admin.doc_transfer tr ON tr.resource_id=r.id JOIN feishu_admin.doc_acl a ON a.resource_id=r.id
 JOIN feishu_admin.member u ON u.public_id=a.principal_public_id AND u.id=${owner.m}
 WHERE r.id=${seed.id}`
 assertLarkApiData('docTransferDecide','One concurrent acceptance updates owners and adds former-owner manager ACL',
 current.map(r=>[r.owner_member_id,r.row_version,r.file_owner,r.state,r.role]),[[editor.m,'2',editor.m,'accepted','manager']])
},60000)

it('AC-DOC-PURGE: exact title, holds, atomic proof rollback, fenced cleanup and minimal tombstone',async()=>{
 const seed=await f.seed(),{owner,editor,resource_id,title,managedId,id}=seed,sql=f.database.admin
 const email=await enroll(owner)
 ok(await request(owner,'docTrash',{resource_id,confirm:true},match(1)))
 const reauth_token=await stepUp(owner,email,resource_id,2,title,'docPurge')
 const body={resource_id,reauth_token,confirm_title:title},options=match(2)
 denied(await request(owner,'docPurge',{...body,confirm_title:title+' '},options),'VALIDATION')
 const [hold]=await sql`INSERT INTO feishu_admin.retention_hold(tenant_id,resource_id,created_by_id,reason)
 VALUES (${owner.t},${managedId},${owner.m},'hold') RETURNING id`
 denied(await request(owner,'docPurge',body,options),'RETENTION_HELD')
 const [before]=await sql`SELECT state,completed_at FROM feishu_admin.auth_flow WHERE public_id=${reauth_token}`
 expect(before!.completed_at).toBeNull()
 expect(await sql`SELECT id FROM feishu_admin.doc_job WHERE resource_id=${id}`).toEqual([])
 await sql`UPDATE feishu_admin.retention_hold SET released_at=now() WHERE id=${hold!.id}`
 const accepted=ok(await request(owner,'docPurge',body,options))
 expect(accepted).toMatchObject({state:'pending',kind:'purge',resource_id,format:'original'})
 expect(ok(await request(owner,'docPurge',body,options))).toEqual(accepted)
 const queued=await sql`SELECT p.kind,r.state,r.title,j.public_id,j.state AS status FROM feishu_admin.doc_resource r
 JOIN feishu_admin.doc_job j ON j.resource_id=r.id JOIN feishu_admin.platform_job p ON p.id=j.platform_job_id WHERE r.id=${id}`
 assertLarkApiData('docPurge','Resource inaccessible and paired with one durable pending job',
 queued.map(r=>[r.kind,r.state,r.title,r.public_id,r.status]),[['docs.purge','purging',title,accepted.id,'pending']])
 const packaged=process.env.LARK_DOCS_PACKAGED==='1'
 if(packaged) {
   expect(process.env.LARK_DOCS_RELEASE).toBe(active.releaseId)
   const env:NodeJS.ProcessEnv={...process.env,LARK_WORKER_DATABASE_URL:f.database.workerUrl}
   delete env.LARK_ASSET_DIR
   const worker=await startLarkWorker(env)
   try{
      const read=()=>sql`SELECT j.kind,j.state,j.attempts,r.consumer FROM feishu_admin.platform_job j
          JOIN feishu_admin.platform_consumer_receipt r ON r.consumer=j.kind AND r.source_event_id LIKE CONCAT(j.public_id,':%')
          WHERE j.tenant_id=${owner.t} AND j.kind='docs.purge' AND j.source_event_id=${'docs.purge:'+accepted.id}`
      await vi.waitFor(async()=>expect(await read()).toMatchObject([{state:'succeeded',attempts:1}]),{timeout:60000,interval:300})
      const receipts=await read()
      assertLarkApiData('docPurge','One current-generation Worker receipt after committed permanent deletion',receipts,
         [{kind:'docs.purge',state:'succeeded',attempts:1,consumer:'docs.purge'}])
      recordLarkEvidence('worker',{runtime:'packaged Node Worker',kind:'docs.purge',event:'completed',state:'succeeded',
           releaseId:active.releaseId,workerStartupMs:worker.startupMs,receipt:receipts[0]})
   }finally{await stopLarkProcess(worker.child)}
 }else{
   const events:any[]=[],db=await MysqlWorkerDatabase.open(f.database.workerUrl)
   const worker=new DslWorker(db,'docs-purge',()=>f.app.snapshot(),f.app.runtime,e=>{events.push(e);recordLarkEvidence('worker',e)})
   try{
     for(let i=0;i<60;i++){
       if(!await worker.runOnce()||events.at(-1)?.kind==='docs.purge')break
     }
     expect(events,JSON.stringify(events)).toContainEqual(expect.objectContaining({kind:'docs.purge',event:'completed'}))
   }finally{await worker.stop();await db.end()}
 }
 {
   const rows=await sql`SELECT r.state,r.title,r.trash_batch,m.status,m.title AS stored_title,
      (SELECT COUNT(*) FROM feishu_admin.doc_acl a WHERE a.resource_id=r.id) acl_count,
      (SELECT COUNT(*) FROM feishu_admin.doc_content c WHERE c.resource_id=r.id) content_count,
      j.state AS job_state FROM feishu_admin.doc_resource r JOIN feishu_admin.managed_resource m ON m.id=r.managed_resource_id
      JOIN feishu_admin.doc_job j ON j.resource_id=r.id AND j.kind='purge' WHERE r.id=${id}`
   assertLarkApiData('docPurge','Worker deletes content and ACLs, retaining a title-free tombstone',
      rows.map(r=>[r.state,r.title,r.trash_batch,r.status,r.stored_title,Number(r.acl_count),Number(r.content_count),r.job_state]),
      [['purged','[purged]',null,'purged','[purged]',0,0,'succeeded']])
   const receipts=await sql`SELECT j.state FROM feishu_admin.platform_job j JOIN feishu_admin.platform_consumer_receipt r
     ON r.consumer=j.kind AND r.source_event_id LIKE CONCAT(j.public_id,':%') WHERE j.tenant_id=${owner.t} AND j.kind='docs.purge'`
   expect(receipts).toHaveLength(1)
   const query={job_id:accepted.id},job=ok(await request(owner,'docJobGet',query))
   assertLarkApiData('docJobGet','The purge requester still sees their terminal job with no restored access',job.state,rows[0]!.job_state)
   expect((await request(editor,'docJobGet',query)).ok).toBe(false)
 }
},180000)


it('AC-DOC-STEP-UP: proofs are scoped to one browser session and operation, and one concurrent use',async()=>{
 const first=await f.seed(),{resource_id,owner,editor}=first,sql=f.database.admin
 const email=await enroll(owner),{member_id:to_member_id}=await f.identity(editor)
 const swap=async()=>stepUp(owner,email,resource_id,1,to_member_id)
 const wrong=await stepUp(owner,email,resource_id,1,to_member_id,'docPurge')
 const create=(reauth_token:string,actor=owner)=>request(actor,'docTransferCreate',{resource_id,to_member_id,reauth_token},match(1))
 denied(await create(wrong),'FORBIDDEN')
 const stale=await swap()
 await sql`UPDATE feishu_admin.auth_flow SET first_factor_at=now()-interval '6 minutes' WHERE public_id=${stale}`
 denied(await create(stale),'FORBIDDEN')
 const proof=await swap(),secret=randomBytes(32).toString('base64url'),context=randomUUID()
 const hash=createHash('sha256').update(secret).digest('hex'),otherBrowser=await f.actor()
 await sql`INSERT INTO feishu_admin.login_session(public_id,tenant_id,member_id,tenant_account_id,browser_session_id,token_hash,
 auth_method,expires_at,token_family_id,auth_version,auth_level,auth_time,absolute_expires_at,idle_expires_at)
 VALUES(${context},${owner.t},${owner.m},${owner.a},${otherBrowser.browserId},${hash},'password',now()+interval '1 hour',
 ${randomUUID()},1,'single',now(),now()+interval '1 day',now()+interval '1 hour')`
 const sibling={...owner,cookie:{...otherBrowser.cookie,'x-account-context':context,
   cookie:otherBrowser.cookie.cookie.split(';')[0]+'; __Host-auth_'+context+'='+secret}}
 denied(await create(proof,sibling),'FORBIDDEN')
 const outcomes=await Promise.all([create(proof),create(proof)])
 expect(outcomes.filter(x=>x.ok)).toHaveLength(1)
 denied(outcomes.find(x=>!x.ok),'FORBIDDEN')
 const [invite]=await sql`SELECT public_id FROM feishu_admin.doc_transfer WHERE resource_id=${first.id}`
 const rejected=ok(await request(editor,'docTransferDecide',{resource_id,transfer_id:invite!.public_id,decision:'reject'}))
 expect(rejected.state).toBe('rejected')
 const rows=await sql`SELECT t.state,r.owner_member_id,(SELECT COUNT(*) FROM feishu_admin.auth_flow
 WHERE target_account_id=${owner.a} AND intent='step_up' AND state='completed') AS used FROM feishu_admin.doc_transfer t
 JOIN feishu_admin.doc_resource r ON r.id=t.resource_id WHERE t.resource_id=${first.id}`
 assertLarkApiData('docTransferDecide','Rejected transfer preserved owner with exactly one of three proofs consumed',
   rows.map(r=>[r.state,r.owner_member_id,Number(r.used)]),[['rejected',owner.m,1]])
},60000)


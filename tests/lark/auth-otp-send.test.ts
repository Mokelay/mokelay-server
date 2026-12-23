import { roleProbe } from '../helpers/lark-role-probe'
import { openWorkerDatabase, type WorkerDatabase } from '../../server/utils/lark/worker'
import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import postgres from 'postgres'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { authService } from '../helpers/lark-auth'
import { auditedFetch as fetch, recordLarkEvidence } from '../helpers/lark-evidence'
import { authWorker } from '../helpers/lark-auth-worker'
let service: Awaited<ReturnType<typeof authService>>, provider: ReturnType<typeof createServer>, workerSql: WorkerDatabase
const keys = { LARK_AUTH_IDENTIFIER_KEY_B64:randomBytes(32), LARK_AUTH_LOOKUP_KEY_B64:randomBytes(32), LARK_AUTH_OTP_KEY_B64:randomBytes(32), LARK_AUTH_DELIVERY_KEY_B64:randomBytes(32) }
const previous = Object.fromEntries([...Object.keys(keys),'LARK_AUTH_DELIVERY_URL'].map(k=>[k,process.env[k]]))
let accepted = true, calls: { key: string, message: { channel: string, destination: string, variables: { code: string } } }[] = []
beforeAll(async()=>{
  for(const [name,key] of Object.entries(keys))process.env[name]=key.toString('base64')
  service=await authService();workerSql=await openWorkerDatabase(service.db.workerUrl, 3)
  provider=createServer(async(req,res)=>{const chunks=[];for await(const chunk of req)chunks.push(chunk);const body=JSON.parse(Buffer.concat(chunks).toString());calls.push({key:String(req.headers['idempotency-key']),message:body.message});res.writeHead(accepted?202:503,{'content-type':'application/json'});res.end(JSON.stringify(accepted?{accepted:true,message_id:'accepted-'+body.event_key}:{accepted:false}))})
  await new Promise<void>(done=>provider.listen(0,'127.0.0.1',done));process.env.LARK_AUTH_DELIVERY_URL=`http://127.0.0.1:${(provider.address() as {port:number}).port}/send`
},120_000)
beforeEach(async()=>{calls=[];accepted=true;await service.db.admin`TRUNCATE feishu_admin.browser_session,feishu_admin.login_identifier,feishu_admin.auth_event,feishu_admin.auth_rate_limit_bucket,feishu_admin.auth_idempotency,feishu_admin.platform_job,feishu_admin.platform_consumer_receipt,feishu_admin.agreement_version CASCADE`})
afterEach(async()=>recordLarkEvidence('database',{challenges:await service.db.admin`SELECT public_id,status,attempts,expires_at,resend_after FROM feishu_admin.auth_challenge ORDER BY id`,deliveries:await service.db.admin`SELECT public_id,event_key,status,attempts,(payload_ciphertext IS NULL) AS payload_cleared FROM feishu_admin.auth_delivery ORDER BY id`,jobs:await service.db.admin`SELECT public_id,kind,state,attempts FROM feishu_admin.platform_job ORDER BY id`,buckets:await service.db.admin`SELECT dimension,window_seconds,attempt_count FROM feishu_admin.auth_rate_limit_bucket ORDER BY id`,audit:await service.db.admin`SELECT event_type,outcome FROM feishu_admin.auth_event ORDER BY id`}))
afterAll(async()=>{if(provider){provider.closeAllConnections();await new Promise<void>(done=>provider.close(()=>done()))}if(workerSql)await workerSql.end();if(service)await service.close();for(const [k,v]of Object.entries(previous))if(v===undefined)delete process.env[k];else process.env[k]=v})
async function flow(intent='login'){
  const b=await service.browser();const r=await (await fetch(service.base+'/api/lark/77cd1801-6a37-5b5f-b061-3694d022632f',{method:'POST',headers:{'content-type':'application/json',cookie:b.cookie,origin:service.base,'x-csrf-token':b.csrf,'idempotency-key':randomUUID()},body:JSON.stringify({intent,return_path:'/'})})).json();expect(r).toMatchObject({ok:true});return{b,flowId:r.data.flow_id as string}
}
async function send(f:Awaited<ReturnType<typeof flow>>,body:object={},key=randomUUID(),headers={}){
  const response=await fetch(service.base+'/api/lark/0efd61e6-cc56-5985-a2fe-e227995d2404',{method:'POST',headers:{'content-type':'application/json',cookie:f.b.cookie,origin:service.base,'x-csrf-token':f.b.csrf,'idempotency-key':key,...headers},body:JSON.stringify({flow_id:f.flowId,identifier:{kind:'email',value:'User+Tag@EXAMPLE.TEST'},purpose:'login',...body})});return{response,body:await response.json()}
}
const deliveryWorker = () => authWorker('auth.delivery', workerSql, 'api-otp-test', service.application.snapshot, service.application.runtime)
async function runJob(worker = deliveryWorker()) { expect(await worker.runOnce()).toBe(true) }
describe('Auth OTP request producer, persistent Job and status HTTP chain',()=>{
  it('TC-AUTH-02-002/send-backend: atomically creates pending challenge, encrypted delivery, owned Job and audit, then Worker accepts it',async()=>{
    const f=await flow(),r=await send(f);expect(r.body,JSON.stringify(r.body)).toMatchObject({ok:true,data:{status:'pending',sent_at:null,masked_destination:'U***@example.test',remaining_attempts:5}});expect(calls).toHaveLength(0)
    const [challenge]=await service.db.admin`SELECT public_id,code_digest,key_ref FROM feishu_admin.auth_challenge`;const [job]=await service.db.admin`SELECT payload FROM feishu_admin.platform_job`;const [delivery]=await service.db.admin`SELECT public_id FROM feishu_admin.auth_delivery`;expect(job!.payload).toEqual({delivery_id:delivery!.public_id,dispatch_version:'1'});expect(challenge!.key_ref).toBe('lark.auth.otp')
    await runJob();expect(calls).toHaveLength(1);expect(calls[0]!.message.variables.code).toMatch(/^[0-9]{6}$/);expect(calls[0]!.message.destination).toBe('User+Tag@example.test')
    const digest=createHmac('sha256',keys.LARK_AUTH_OTP_KEY_B64).update(`auth.otp.v1:${challenge!.public_id}:login:${calls[0]!.message.variables.code}`).digest('base64url');expect(challenge!.code_digest).toBe(digest)
    const state=await(await fetch(service.base+'/api/lark/87556647-928f-52fe-a428-acca757618a1?flow_id='+f.flowId+'&challenge_id='+r.body.data.challenge_id,{headers:{cookie:f.b.cookie}})).json();expect(state).toMatchObject({ok:true,data:{status:'sent',sent_at:expect.any(String)}})
    expect(await service.db.admin`SELECT id FROM feishu_admin.auth_event WHERE event_type='otp.requested'`).toHaveLength(1);expect((await service.db.admin`SELECT status,payload_ciphertext,key_ref FROM feishu_admin.auth_delivery`)[0]).toEqual({status:'accepted',payload_ciphertext:null,key_ref:null})
  })
  it('LARK-AUTH-OTP-SEND-002: concurrent identical requests return one resource and normalized input has one stable idempotency scope',async()=>{
    const f=await flow(),key=randomUUID();const result=await Promise.all(Array.from({length:4},()=>send(f,{},key)));for(const r of result)expect(r.body,JSON.stringify(r.body)).toEqual(result[0]!.body);expect(result[0]!.body).toMatchObject({ok:true})
    expect((await send(f,{identifier:{kind:'email',value:'User+Tag@example.test'}},key)).body).toEqual(result[0]!.body)
    expect((await send(f,{identifier:{kind:'email',value:'user+Tag@example.test'}},key)).body).toMatchObject({ok:false,error:{code:'IDEMPOTENCY_CONFLICT'}})
    for(const table of ['auth_challenge','auth_delivery','platform_job'])expect(await service.db.admin.unsafe('SELECT id FROM feishu_admin.'+table)).toHaveLength(1)
  })
  it('TC-AUTH-02-008/send-backend: failed resend leaves the previous sent OTP valid and persists failure plus retry',async()=>{
    const f=await flow(), worker=deliveryWorker();expect((await send(f)).body).toMatchObject({ok:true});await runJob(worker);await service.db.admin`UPDATE feishu_admin.auth_challenge SET resend_after=now()-interval '1 second'`
    const next=await send(f);expect(next.body).toMatchObject({ok:true,data:{status:'pending'}});accepted=false;await runJob(worker)
    expect((await service.db.admin`SELECT status FROM feishu_admin.auth_challenge ORDER BY id`).map(r=>r.status)).toEqual(['sent','failed'])
    const jobs = await service.db.admin`SELECT kind,state,dedupe_key,source_event_id,attempts FROM feishu_admin.platform_job ORDER BY id`
    expect(jobs.filter(row => row.kind === 'auth.delivery').map(row => row.state)).toEqual(['succeeded','pending'])
    const schedules = (await service.application.snapshot()).jobDefinitions().filter(job =>
      job.trigger === 'scan' && job.schedule && (job.workerRole ?? 'default') === 'default')
    const scans = jobs.filter(row => row.kind !== 'auth.delivery')
    expect(new Set(scans.map(row => row.kind))).toEqual(new Set(schedules.map(job => job.kind)))
    for (const row of scans) {
      const definition = schedules.find(job => job.kind === row.kind)!
      expect(row).toMatchObject({ state: 'succeeded', attempts: 1, source_event_id: row.dedupe_key })
      expect(row.dedupe_key).toMatch(new RegExp('^scan:' + definition.schedule!.intervalSeconds + ':[0-9]+$'))
    }
  })
  it('TC-AUTH-02-006/send-backend: locks shared identifiers and enforces resend, hourly and daily budgets with Retry-After',async()=>{
    const f=await flow();expect((await send(f)).body).toMatchObject({ok:true});const early=await send(f);expect(early.body).toMatchObject({ok:false,error:{code:'RESEND_TOO_EARLY'}});expect(Number(early.response.headers.get('retry-after'))).toBeGreaterThan(0)
    await service.db.admin`UPDATE feishu_admin.auth_challenge SET resend_after=now()-interval '1 second'`;await service.db.admin`UPDATE feishu_admin.auth_rate_limit_bucket SET attempt_count=5 WHERE dimension='identifier' AND window_seconds=3600`
    const hourly=await send(await flow());expect(hourly.body).toMatchObject({ok:false,error:{code:'RATE_LIMITED'}});expect(Number(hourly.response.headers.get('retry-after'))).toBeGreaterThan(0)
    await service.db.admin`UPDATE feishu_admin.auth_rate_limit_bucket SET attempt_count=0 WHERE dimension='identifier' AND window_seconds=3600`;await service.db.admin`UPDATE feishu_admin.auth_rate_limit_bucket SET attempt_count=20 WHERE dimension='identifier' AND window_seconds=86400`
    expect((await send(f)).body).toMatchObject({ok:false,error:{code:'RATE_LIMITED'}});expect(await service.db.admin`SELECT id FROM feishu_admin.auth_challenge`).toHaveLength(1)
  })
  it('TC-AUTH-21-008/send-backend: records shared-IP risk without blocking the office and ignores forged forwarding headers',async()=>{
    const f=await flow();expect((await send(f)).body).toMatchObject({ok:true});await service.db.admin`UPDATE feishu_admin.auth_rate_limit_bucket SET attempt_count=100 WHERE dimension='ip'`
    const another=await flow();expect((await send(another,{identifier:{kind:'email',value:'Other@example.test'}},undefined,{'x-forwarded-for':'203.0.113.25','x-real-ip':'203.0.113.26'})).body).toMatchObject({ok:true})
    expect(await service.db.admin`SELECT id FROM feishu_admin.auth_rate_limit_bucket WHERE dimension='ip'`).toHaveLength(1);expect(await service.db.admin`SELECT id FROM feishu_admin.auth_event WHERE event_type='flow.risk.source' AND flow_public_id=${another.flowId}`).toHaveLength(1)
  })
  it('TC-AUTH-02-001/send-backend: registration requires current explicit consent and a configured-region phone',async()=>{
    const f=await flow('register'),identifier={kind:'phone',value:'+8613800000000'};expect((await send(f,{identifier,purpose:'register'})).body).toMatchObject({ok:false,error:{code:'CONSENT_REQUIRED'}})
    const agreementIds=[];for(const code of ['terms','privacy']){const [row]=await service.db.admin`INSERT INTO feishu_admin.agreement_version(code,version,content_url,content_sha256,published_at) VALUES (${code},'1','https://legal.example.test',${'a'.repeat(64)},now()) RETURNING public_id`;agreementIds.push(row!.public_id)}
    const consent=await(await fetch(service.base+'/api/lark/901ffddd-3ef1-5d55-8ebb-422a3029d393',{method:'POST',headers:{'content-type':'application/json',cookie:f.b.cookie,origin:service.base,'x-csrf-token':f.b.csrf,'idempotency-key':randomUUID()},body:JSON.stringify({flow_id:f.flowId,agreement_ids:agreementIds,purpose:'register',accepted:true})})).json();expect(consent).toMatchObject({ok:true})
    expect((await send(f,{identifier:{kind:'email',value:'new@example.test'},purpose:'register',consent_ids:consent.data.consent_ids})).body).toMatchObject({ok:false,error:{code:'UNSUPPORTED_REGION'}})
    expect((await send(f,{identifier:{kind:'phone',value:'+14155550123'},purpose:'register',consent_ids:consent.data.consent_ids})).body).toMatchObject({ok:false,error:{code:'UNSUPPORTED_REGION'}})
    expect((await send(f,{identifier,purpose:'register',consent_ids:consent.data.consent_ids})).body).toMatchObject({ok:true,data:{masked_destination:'+86****0000'}})
    await runJob();expect(calls[0]!.message.channel).toBe('sms')
  })
  it('LARK-AUTH-OTP-SEND-007: rejects mismatched purpose, foreign flow and expired/cancelled flows without creating a Job',async()=>{
    const f=await flow(),other=await flow();for(const [body,code]of [[{purpose:'register'},'PURPOSE_MISMATCH'],[{flow_id:other.flowId},'FLOW_NOT_VISIBLE'],[{tenant_id:'5'},'INVALID_ARGUMENT']] as const)expect((await send(f,body)).body).toMatchObject({ok:false,error:{code}})
    await service.db.admin`UPDATE feishu_admin.auth_flow SET state='cancelled' WHERE public_id=${f.flowId}`;expect((await send(f)).body).toMatchObject({ok:false,error:{code:'INVALID_FLOW_STATE'}})
    await service.db.admin`UPDATE feishu_admin.auth_flow SET expires_at=now()-interval '1 second' WHERE public_id=${other.flowId}`;expect((await send(other)).body).toMatchObject({ok:false,error:{code:'FLOW_EXPIRED'}});expect(await service.db.admin`SELECT id FROM feishu_admin.platform_job`).toHaveLength(0)
  })
  it('LARK-AUTH-OTP-SEND-008: a failure after queue creation rolls back challenge, delivery, counters and audit together',async()=>{
    const f=await flow()
    await service.db.admin.unsafe(`CREATE FUNCTION public.reject_test_otp_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.event_type='otp.requested' THEN RAISE EXCEPTION 'injected audit failure'; END IF; RETURN NEW; END $$`)
    await service.db.admin.unsafe(`CREATE TRIGGER test_otp_audit BEFORE INSERT ON feishu_admin.auth_event FOR EACH ROW EXECUTE FUNCTION public.reject_test_otp_audit()`)
    try{
      expect((await send(f)).body).toMatchObject({ok:false})
      for(const table of ['auth_challenge','auth_delivery','platform_job','login_identifier','auth_rate_limit_bucket','auth_idempotency']){
        // Flow creation already has one idempotency receipt; OTP creates no extra receipt.
        const rows=await service.db.admin.unsafe('SELECT id FROM feishu_admin.'+table)
        expect(rows).toHaveLength(table==='auth_idempotency'?1:0)
      }
      expect(calls).toHaveLength(0)
    }finally{await service.db.admin.unsafe('DROP TRIGGER test_otp_audit ON feishu_admin.auth_event');await service.db.admin.unsafe('DROP FUNCTION public.reject_test_otp_audit()')}
  })
  it('LARK-AUTH-OTP-SEND-009: serializes different browsers sharing one identifier and limits anonymous queue privileges',async()=>{
    const flows=await Promise.all([flow(),flow(),flow()]);const results=await Promise.all(flows.map(f=>send(f)))
    expect(results.filter(r=>r.body.ok)).toHaveLength(1)
    expect(results.filter(r=>!r.body.ok).map(r=>r.body.error.code)).toEqual(['RESEND_TOO_EARLY','RESEND_TOO_EARLY'])
    expect(await service.db.admin`SELECT id FROM feishu_admin.auth_challenge`).toHaveLength(1)
    const web=await roleProbe(),before=await service.db.admin`SELECT public_id FROM feishu_admin.platform_job ORDER BY id`
    try{
      await web.context('auth_flow_scope','pre_auth');await web.context('worker_scope','1')
      const denied=service.db.dialect==='mysql'?{code:'ER_SIGNAL_EXCEPTION',sqlState:'45000',sqlMessage:'ROW_SCOPE_DENIED'}:{code:'42501'}
      await expect(web.read("INSERT INTO feishu_admin.platform_job(kind,source_event_id,dedupe_key,payload) VALUES ('other.module.job',?,?,'{}')",[randomUUID(),randomUUID()])).rejects.toMatchObject(denied)
      await web.context('worker_scope','')
      await expect(web.read("INSERT INTO feishu_admin.platform_job(kind,source_event_id,dedupe_key,payload) VALUES ('auth.delivery',?,?,?)",[randomUUID(),randomUUID(),JSON.stringify({delivery_id:randomUUID()})])).rejects.toMatchObject(denied)
      expect(await service.db.admin`SELECT public_id FROM feishu_admin.platform_job ORDER BY id`).toEqual(before)
    }finally{await web.close()}

  })

})

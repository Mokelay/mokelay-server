import { openWorkerDatabase, workerJobStore, type WorkerDatabase } from '../../server/utils/lark/worker'
import { MysqlWorkerTransaction } from '../../server/utils/lark/mysql-worker-database'
import { MySqlDialect } from 'drizzle-orm/mysql-core'
import { roleProbe, expectRoleDenied } from '../helpers/lark-role-probe'
import { randomUUID } from 'node:crypto'
import postgres from 'postgres'
import { beforeAll, afterAll, beforeEach, afterEach, expect, it } from 'vitest'
import { authService } from '../helpers/lark-auth'
import { recordLarkEvidence } from '../helpers/lark-evidence'
import { DslWorker } from '../../server/utils/lark/worker'
import { authWorker } from '../helpers/lark-auth-worker'
import { PersistentJobStore } from '../../server/utils/lark/job-store'
import { PgDialect } from 'drizzle-orm/pg-core'
import { initializeTransactionContext } from 'mokelay-server-core/utils/db'
import type { SqlExecutor } from 'mokelay-server-core/utils/orchestration-schema'
import { createExecutionContext } from 'mokelay-server-core/utils/execution-context'
import { executeFragmentCommand } from 'mokelay-server-core/utils/orchestration'
import { larkCapabilities, resolveLarkCredential } from '../../server/utils/lark/application'
import { startLarkWorker, stopLarkProcess } from '../helpers/lark-process'
let service: Awaited<ReturnType<typeof authService>>, sql: WorkerDatabase, ordinary: WorkerDatabase, url: string
beforeAll(async () => {
  service = await authService()
  if (service.db.dialect === 'mysql') url = service.db.retentionUrl
  else { await service.db.admin`ALTER ROLE auth_retention LOGIN`; url = service.db.workerUrl.replace('lark_test_worker@', 'auth_retention@') }
  sql = await openWorkerDatabase(url,4,'auth_retention'); ordinary = await openWorkerDatabase(service.db.workerUrl,2)
}, 120_000)
afterAll(async () => { await sql?.end(); await ordinary?.end(); await service?.close() })
beforeEach(async () => {
  await service.db.admin`TRUNCATE feishu_admin.platform_consumer_receipt,feishu_admin.platform_job,feishu_admin.auth_event,feishu_admin.browser_session,feishu_admin.login_identifier CASCADE`
})
afterEach(async () => {
  if (!service) return
  recordLarkEvidence('database', { jobs: await service.db.admin`SELECT public_id,kind,state,attempts,last_error_code FROM feishu_admin.platform_job ORDER BY id`,
    receipts: await service.db.admin`SELECT consumer,source_event_id,result_hash FROM feishu_admin.platform_consumer_receipt ORDER BY id`,
    retained: await service.db.admin`SELECT count(*) AS count FROM feishu_admin.auth_event`,
    payloads: await service.db.admin`SELECT public_id,payload_ciphertext IS NULL AS cleared FROM feishu_admin.auth_delivery ORDER BY id` })
})
function worker(owner: string, runtime = service.application.runtime) {
  const events: { event: string, code?: string }[] = []
  const instance = new DslWorker(sql, owner, service.application.snapshot, runtime, e => { events.push(e); recordLarkEvidence('worker', e) }, 'auth_retention')
  return { instance, events }
}
async function fixtures(expiredEvents = 1) {
  const db = service.db.admin
  for (let i = 0; i < expiredEvents; i++) await db`INSERT INTO feishu_admin.auth_event(event_key,request_id,event_type,intent,outcome,occurred_at,retain_until) VALUES (${randomUUID()},${randomUUID()},'retention.test','test','success',now()-interval '181 days',now()-interval '1 second')`
  const [protectedEvent] = await db`INSERT INTO feishu_admin.auth_event(event_key,request_id,event_type,intent,outcome,occurred_at,retain_until) VALUES (${randomUUID()},${randomUUID()},'retention.legal_hold','test','success',now()-interval '200 days',now()+interval '180 days') RETURNING id`
  const [browser] = await db`INSERT INTO feishu_admin.browser_session(binding_hash,display_name,expires_at) VALUES (${randomUUID()},'Retention fixture',now()+interval '1 day') RETURNING id`
  const [flow] = await db`INSERT INTO feishu_admin.auth_flow(browser_session_id,intent,return_path,expires_at) VALUES (${browser!.id},'recovery','/',now()+interval '1 day') RETURNING id`
  const [identifier] = await db`INSERT INTO feishu_admin.login_identifier(kind,issuer,normalized_hmac,ciphertext,key_ref) VALUES ('email','email:exact-local',${randomUUID()},${Buffer.from('opaque')},'test') RETURNING id`
  const deliveryIds: Record<string,string> = {}
  for (const name of ['expired','old','live']) {
    const [row] = await db`INSERT INTO feishu_admin.auth_delivery(event_key,flow_id,recipient_id,kind,payload_ciphertext,key_ref,provider,available_at,expires_at,created_at)
      VALUES (${randomUUID()},${flow!.id},${identifier!.id},'password_changed',${Buffer.from('opaque')},'test','test',now(),${name === 'expired' ? new Date(Date.now()-1000) : new Date(Date.now()+3600000)},${name === 'old' ? new Date(Date.now()-25*3600000) : new Date()}) RETURNING id`
    deliveryIds[name] = row!.id
  }
  const recoveryIds: Record<string,string> = {}
  for (const name of ['old','live']) {
    const [challenge] = await db`INSERT INTO feishu_admin.auth_challenge(flow_id,identifier_id,purpose,code_digest,key_ref,status,resend_after,expires_at,consumed_at)
      VALUES (${flow!.id},${identifier!.id},'recovery_contact','fixture','test','consumed',now(),now()+interval '5 minutes',now()) RETURNING id`
    const [row] = await db`INSERT INTO feishu_admin.account_recovery_request(flow_id,contact_identifier_id,contact_challenge_id,lookup_token_hash,problem_type,submitted_details_ciphertext,key_ref,expires_at,created_at)
      VALUES (${flow!.id},${identifier!.id},${challenge!.id},${randomUUID()},'other',${Buffer.from('opaque')},'test',now()+interval '7 days',${name==='old' ? new Date(Date.now()-25*3600000) : new Date()}) RETURNING id`
    recoveryIds[name] = row!.id
  }
  return { protectedEvent: protectedEvent!.id, deliveryIds, recoveryIds }
}
it('LARK-AUTH-RETENTION-001: scheduled DSL clears expired payloads and events while preserving live data and extended retention', async () => {
  const f = await fixtures(); const w = worker('retention-one')
  expect(await w.instance.runOnce()).toBe(true); expect(w.events).toEqual([expect.objectContaining({ event:'completed' })])
  expect(await service.db.admin`SELECT id FROM feishu_admin.auth_event`).toEqual([{id:f.protectedEvent}])
  for (const [name,id] of Object.entries(f.deliveryIds)) expect((await service.db.admin`SELECT payload_ciphertext IS NULL AS cleared FROM feishu_admin.auth_delivery WHERE id=${id}`)[0]!.cleared).toBe(name!=='live')
  for (const [name,id] of Object.entries(f.recoveryIds)) expect((await service.db.admin`SELECT submitted_details_ciphertext IS NULL AS cleared FROM feishu_admin.account_recovery_request WHERE id=${id}`)[0]!.cleared).toBe(name==='old')
  expect(await w.instance.runOnce()).toBe(false)
  expect(await service.db.admin`SELECT id FROM feishu_admin.platform_consumer_receipt WHERE consumer='auth.retention'`).toHaveLength(1)
})
it('LARK-AUTH-RETENTION-002: a bounded batch persists progress and resumes with a new fenced receipt', async () => {
  await fixtures(105); const w = worker('retention-batch')
  await w.instance.runOnce(); expect(w.events[0]!.event).toBe('retry_scheduled')
  expect((await service.db.admin`SELECT count(*)::int AS n FROM feishu_admin.auth_event`)[0]!.n).toBe(6)
  await w.instance.runOnce(); expect(w.events[1]!.event).toBe('completed')
  expect((await service.db.admin`SELECT count(*)::int AS n FROM feishu_admin.auth_event`)[0]!.n).toBe(1)
  expect(await service.db.admin`SELECT id FROM feishu_admin.platform_consumer_receipt WHERE consumer='auth.retention'`).toHaveLength(2)
})
it('LARK-AUTH-RETENTION-003: independent schedulers deduplicate and an expired crashed claim is recovered', async () => {
  await fixtures(); const store = workerJobStore(sql,'crashed')
  await Promise.all(Array.from({length:8},(_,i) => workerJobStore(sql,'scheduler-'+i).enqueueScheduled('auth.retention',60,100)))
  expect(await service.db.admin`SELECT dedupe_key FROM feishu_admin.platform_job GROUP BY dedupe_key HAVING count(*)>1`).toHaveLength(0)
  const lease = await store.claim('auth.retention'); expect(lease).toBeTruthy()
  await service.db.admin`UPDATE feishu_admin.platform_job SET lease_until=clock_timestamp()-interval '1 second' WHERE id=${lease!.id}`
  const a=worker('retention-a'), b=worker('retention-b'); await Promise.all([a.instance.runOnce(),b.instance.runOnce()])
  expect((await service.db.admin`SELECT state,attempts FROM feishu_admin.platform_job WHERE id=${lease!.id}`)[0]).toMatchObject({state:'succeeded',attempts:2})
  expect(await store.renew(lease!)).toBe(false)
})
it('LARK-AUTH-RETENTION-004: losing the lease after a delete rolls back cleanup and its receipt', async () => {
  await fixtures(); let injected=false
  const store=workerJobStore(sql,'retention-fenced')
  await store.enqueueScheduled('auth.retention',60,100)
  const lease=(await store.claim('auth.retention'))!,release=await service.application.snapshot()
  const context=createExecutionContext({entrypoint:'worker',databaseScope:{worker:true},job:{publicId:lease.public_id,kind:lease.kind,owner:'retention-fenced',token:lease.lease_token,attempt:lease.attempts,phase:'commit',workerRole:'auth_retention'}})
  await expect(store.complete(lease,'0'.repeat(64),async tx=>{
    const query: SqlExecutor=async statement=>{
      const compiled=(tx instanceof MysqlWorkerTransaction ? new MySqlDialect() : new PgDialect()).sqlToQuery(statement)
      const result=tx instanceof MysqlWorkerTransaction ? await tx.execute(statement) : await (async()=>{const rows=await tx.unsafe(compiled.sql,compiled.params as never);return {databaseType:'postgres' as const,rows:rows as never,affectedRows:rows.count}})()
      if(!injected && compiled.sql.startsWith('DELETE')){injected=true;await service.db.admin`UPDATE feishu_admin.platform_job SET lease_until=clock_timestamp()-interval '1 second' WHERE id=${lease.id}`}
      return { ...result, rows: result.rows as never }
    }
    return (await executeFragmentCommand({fragmentUuid:'auth__retention',params:{payload:{}}},{...service.application.runtime,context,loadApiJson:release.loadApiJson,
      executeTransaction:async(_datasource,run,options)=>{await initializeTransactionContext(query,{...options,rls:true,context},'Lark');return await run(query)}})).data
  })).rejects.toMatchObject({code:'JOB_LEASE_LOST'})
  expect(injected).toBe(true)
  expect((await service.db.admin`SELECT count(*)::int AS n FROM feishu_admin.auth_event`)[0]!.n).toBe(2)
  expect(await service.db.admin`SELECT id FROM feishu_admin.platform_consumer_receipt`).toHaveLength(0)
  await worker('retention-recovered').instance.runOnce()
  expect((await service.db.admin`SELECT count(*)::int AS n FROM feishu_admin.auth_event`)[0]!.n).toBe(1)
})
it('LARK-AUTH-RETENTION-005: database and host roles deny secrets, live payload deletion, unrelated jobs and ordinary Worker retention', async () => {
  const f=await fixtures(); await workerJobStore(sql,'retention-only').enqueueScheduled('auth.retention',60,100)
  const retained=await roleProbe(url), ordinaryProbe=await roleProbe(service.db.workerUrl)
  try {
    await expectRoleDenied(retained.read('SELECT verifier FROM feishu_admin.tenant_account_credential'))
    await expectRoleDenied(retained.read('SELECT event_type FROM feishu_admin.auth_event'))
    await retained.context('auth_flow_scope','pre_auth')
    const deleted:any=await retained.read('DELETE FROM feishu_admin.auth_event WHERE id=?',[f.protectedEvent])
    expect(deleted.affectedRows ?? deleted.count).toBe(0)
    const updated:any=await retained.read('UPDATE feishu_admin.auth_delivery SET payload_ciphertext=NULL,key_ref=NULL,row_version=row_version+1 WHERE id=?',[f.deliveryIds.live])
    expect(updated.affectedRows ?? updated.count).toBe(0)
    expect((await service.db.admin`SELECT payload_ciphertext IS NOT NULL AS retained FROM feishu_admin.auth_delivery WHERE id=${f.deliveryIds.live}`)[0]!.retained).toBe(true)
    await expectRoleDenied(ordinaryProbe.read('DELETE FROM feishu_admin.auth_event'))
    await expect(workerJobStore(sql,'bad-schedule').enqueueScheduled('auth.delivery',60,5)).rejects.toMatchObject({code:service.db.dialect==='mysql'?'ER_SIGNAL_EXCEPTION':'42501'})
    // Even when authorized to clear an expired payload, this identity cannot
    // replace ciphertext or revive the proof. Check the actual row afterwards.
    await retained.context('worker_scope','1')
    await expect(retained.read('UPDATE feishu_admin.auth_delivery SET payload_ciphertext=?,row_version=row_version+1 WHERE id=?',[Buffer.from('replacement'),f.deliveryIds.expired])).rejects.toMatchObject({code:service.db.dialect==='mysql'?'ER_SIGNAL_EXCEPTION':'42501'})
  } finally { await retained.close(); await ordinaryProbe.close() }
  expect(await workerJobStore(ordinary,'ordinary').claim('auth.retention')).toBeNull()
  expect(await authWorker('auth.retention', ordinary,'default',service.application.snapshot,service.application.runtime).runOnce()).toBe(false)
  const context=createExecutionContext({entrypoint:'worker',databaseScope:{worker:true},job:{publicId:randomUUID(),kind:'auth.retention',owner:'test',token:randomUUID(),attempt:1,phase:'commit',workerRole:'auth_retention'}})
  expect(larkCapabilities('organization',context).blocks).toEqual([])
  await expect(resolveLarkCredential('lark.auth.lookup','hmac','auth',context)).rejects.toMatchObject({data:{code:'RUNTIME_CAPABILITY_DENIED'}})
  const release=await service.application.snapshot()
  await expect(executeFragmentCommand({fragmentUuid:'auth__retention',params:{payload:{}}},{...service.application.runtime,context:createExecutionContext(),loadApiJson:release.loadApiJson})).rejects.toThrow()
})
it('LARK-AUTH-RETENTION-PACKAGED-001: packaged dedicated Worker schedules and commits cleanup without provider credentials', async () => {
  await fixtures()
  const run=await startLarkWorker({...process.env,LARK_WORKER_DATABASE_URL:url,LARK_WORKER_PROFILE:'auth_retention',LARK_WORKER_ID:'retention-packaged'})
  try {
    const deadline=Date.now()+15000
    while(Date.now()<deadline){if((await service.db.admin`SELECT id FROM feishu_admin.platform_job WHERE kind='auth.retention' AND state='succeeded'`).length)break;await new Promise(r=>setTimeout(r,100))}
    expect((await service.db.admin`SELECT count(*)::int AS n FROM feishu_admin.auth_event`)[0]!.n).toBe(1)
    expect(await service.db.admin`SELECT id FROM feishu_admin.platform_consumer_receipt WHERE consumer='auth.retention'`).toHaveLength(1)
    recordLarkEvidence('worker',{runtime:'packaged Node Worker',kind:'auth.retention',state:'succeeded',producer:'database clock schedule',workerRole:'auth_retention'})
  } finally {await stopLarkProcess(run.child)}
},60000)

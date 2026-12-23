import { expectRoleDenied, workerQuery } from '../helpers/lark-role-probe'
import { openWorkerDatabase, workerJobStore, type WorkerDatabase } from '../../server/utils/lark/worker'
import { createCipheriv, randomBytes, randomUUID } from 'node:crypto'
import { startLarkWorker, stopLarkProcess } from '../helpers/lark-process'
import { resolve } from 'node:path'
import { createServer } from 'node:http'
import postgres from 'postgres'
import { beforeAll, afterAll, afterEach, describe, expect, it } from 'vitest'
import { authService } from '../helpers/lark-auth'
import { recordLarkEvidence } from '../helpers/lark-evidence'
import { authWorker } from '../helpers/lark-auth-worker'
import { PersistentJobStore } from '../../server/utils/lark/job-store'
import { resolveLarkHttpTarget } from '../../server/utils/lark/application'
import { createExecutionContext } from 'mokelay-server-core/utils/execution-context'
let service: Awaited<ReturnType<typeof authService>>, sql: WorkerDatabase, server: ReturnType<typeof createServer>
const key = randomBytes(32), calls: { key: string, body: unknown }[] = []
let behavior: () => Promise<{ status: number, body: unknown }> = async () => ({ status: 202, body: { accepted: true, message_id: 'accepted-' + calls.at(-1)!.key } })
const saved = { LARK_AUTH_DELIVERY_KEY_B64: process.env.LARK_AUTH_DELIVERY_KEY_B64, LARK_AUTH_DELIVERY_URL: process.env.LARK_AUTH_DELIVERY_URL }
beforeAll(async () => {
  service = await authService(); sql = await openWorkerDatabase(service.db.workerUrl, 4)
  process.env.LARK_AUTH_DELIVERY_KEY_B64 = key.toString('base64')
  server = createServer(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk)
    calls.push({ key: String(req.headers['idempotency-key']), body: JSON.parse(Buffer.concat(chunks).toString()) })
    try { const response = await behavior(); res.writeHead(response.status, { 'content-type': 'application/json' }); res.end(JSON.stringify(response.body)) }
    catch { res.writeHead(500); res.end('{}') }
  })
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
  process.env.LARK_AUTH_DELIVERY_URL = `http://127.0.0.1:${(server.address() as { port: number }).port}/send`
  await service.application.snapshot()
}, 120_000)
afterAll(async () => {
  if (server) { server.closeAllConnections(); await new Promise<void>(done => server.close(() => done())) }
  if (sql) await sql.end(); if (service) await service.close()
  for (const [name, value] of Object.entries(saved)) if (value === undefined) delete process.env[name]; else process.env[name] = value
})
afterEach(async () => {
  recordLarkEvidence('database', { deliveries: await service.db.admin`SELECT public_id,event_key,status,attempts,provider_message_id,last_error_code,(payload_ciphertext IS NULL) AS payload_cleared FROM feishu_admin.auth_delivery ORDER BY id`,
    challenges: await service.db.admin`SELECT public_id,status,sent_at FROM feishu_admin.auth_challenge ORDER BY id`,
    jobs: await service.db.admin`SELECT public_id,kind,state,attempts,last_error_code FROM feishu_admin.platform_job ORDER BY id`,
    receipts: await service.db.admin`SELECT consumer,result_hash FROM feishu_admin.platform_consumer_receipt ORDER BY id` })
  await service.db.admin`UPDATE feishu_admin.platform_job SET state='dead',lease_owner=NULL,lease_token=NULL,lease_until=NULL WHERE state IN ('pending','running')`
  calls.length = 0; behavior = async () => ({ status: 202, body: { accepted: true, message_id: 'accepted-' + calls.at(-1)!.key } })
})
async function fixture() {
  const b = await service.browser(), db = service.db.admin
  const [flow] = await db`INSERT INTO feishu_admin.auth_flow(browser_session_id,intent,state,next_action,return_path,expires_at) VALUES (${b.id},'login','started','ENTER_OTP','/',now()+interval '10 minutes') RETURNING id`
  const [identifier] = await db`INSERT INTO feishu_admin.login_identifier(kind,issuer,normalized_hmac,ciphertext,key_ref) VALUES ('email','email:exact-local',${randomUUID()},${Buffer.from('encrypted-test-recipient')},'test') RETURNING id`
  const [old] = await db`INSERT INTO feishu_admin.auth_challenge(flow_id,identifier_id,purpose,code_digest,key_ref,status,resend_after,expires_at,sent_at) VALUES (${flow!.id},${identifier!.id},'login','old-test-digest','test','sent',now(),now()+interval '5 minutes',now()) RETURNING id`
  const [challenge] = await db`INSERT INTO feishu_admin.auth_challenge(flow_id,identifier_id,purpose,code_digest,key_ref,resend_after,expires_at) VALUES (${flow!.id},${identifier!.id},'login','new-test-digest','test',now(),now()+interval '5 minutes') RETURNING id`
  const event = randomUUID(), nonce = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key, nonce)
  cipher.setAAD(Buffer.from('auth.delivery.v1:' + event))
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify({ channel: 'email', destination: 'recipient@example.test', template: 'otp', variables: { code: '182946' } })), cipher.final()])
  const payload = Buffer.from('v1.' + Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]).toString('base64url'))
  const [delivery] = await db`INSERT INTO feishu_admin.auth_delivery(event_key,flow_id,challenge_id,recipient_id,kind,payload_ciphertext,key_ref,provider,available_at,expires_at) VALUES (${event},${flow!.id},${challenge!.id},${identifier!.id},'otp',${payload},'lark.auth.delivery','controlled-test',now(),now()+interval '5 minutes') RETURNING id,public_id`
  const [job] = await db`INSERT INTO feishu_admin.platform_job(kind,source_event_id,dedupe_key,payload,max_attempts) VALUES ('auth.delivery',${event},${event},${db.json({ delivery_id: delivery!.public_id })},5) RETURNING public_id`
  const events: { event: string, code?: string }[] = []
  const worker = authWorker('auth.delivery', sql, 'auth-delivery-test', service.application.snapshot, service.application.runtime, event => { events.push(event); recordLarkEvidence('worker', event) })
  async function state() { return { delivery: (await db`SELECT * FROM feishu_admin.auth_delivery WHERE id=${delivery!.id}`)[0]!, challenge: (await db`SELECT * FROM feishu_admin.auth_challenge WHERE id=${challenge!.id}`)[0]!, old: (await db`SELECT status FROM feishu_admin.auth_challenge WHERE id=${old!.id}`)[0]!.status, job: (await db`SELECT * FROM feishu_admin.platform_job WHERE public_id=${job!.public_id}`)[0]! } }
  return { worker, events, flow: flow!, challenge: challenge!, delivery: delivery!, job: job!, event, state }
}
describe('auth.delivery registered business Job with controlled HTTP provider', () => {
  it('LARK-AUTH-JOB-001: accepts delivery and activates only the new OTP with the fenced receipt', async () => {
    const f = await fixture()
    behavior = async () => {
      // A provider call must not hold any flow/challenge lock across network I/O.
      await service.db.admin.begin(async tx => { await tx`SET LOCAL lock_timeout='100ms'`; await tx`SELECT id FROM feishu_admin.auth_flow WHERE id=${f.flow.id} FOR UPDATE NOWAIT` })
      return { status: 202, body: { accepted: true, message_id: 'stable-provider-message' } }
    }
    expect(await f.worker.runOnce()).toBe(true)
    expect(f.events).toEqual([expect.objectContaining({ event: 'completed' })])
    expect(calls).toEqual([{ key: f.event, body: { event_key: f.event, message: { channel: 'email', destination: 'recipient@example.test', template: 'otp', variables: { code: '182946' } } } }])
    const state = await f.state()
    expect(state.delivery).toMatchObject({ status: 'accepted', attempts: 1, provider_message_id: 'stable-provider-message', payload_ciphertext: null, key_ref: null })
    expect(state.challenge.status).toBe('sent'); expect(state.old).toBe('superseded'); expect(state.job.state).toBe('succeeded')
    expect(await service.db.admin`SELECT * FROM feishu_admin.platform_consumer_receipt WHERE source_event_id LIKE ${f.job.public_id + ':%'}`).toHaveLength(1)
    expect(await f.worker.runOnce()).toBe(false)
  })
  it('LARK-AUTH-JOB-002: keeps the previous OTP valid after provider failure and retries with the same event key', async () => {
    const f = await fixture(); behavior = async () => ({ status: 503, body: { accepted: false } })
    await f.worker.runOnce(); let state = await f.state()
    expect(f.events[0]?.event).toBe('retry_scheduled')
    expect(state.delivery).toMatchObject({ status: 'failed', attempts: 1, last_error_code: 'DELIVERY_UNAVAILABLE' })
    expect(state.challenge.status).toBe('failed'); expect(state.old).toBe('sent'); expect(state.job.state).toBe('pending')
    expect(await service.db.admin`SELECT * FROM feishu_admin.platform_consumer_receipt WHERE source_event_id LIKE ${f.job.public_id + ':%'}`).toHaveLength(1)
    await service.db.admin`UPDATE feishu_admin.platform_job SET available_at=now() WHERE public_id=${f.job.public_id}`
    behavior = async () => ({ status: 202, body: { accepted: true, message_id: 'retry-accepted' } })
    await f.worker.runOnce(); state = await f.state()
    expect(state.job.state).toBe('succeeded'); expect(state.delivery.attempts).toBe(2); expect(state.old).toBe('superseded')
    expect(calls.map(c => c.key)).toEqual([f.event, f.event])
    expect(await service.db.admin`SELECT * FROM feishu_admin.platform_consumer_receipt WHERE source_event_id LIKE ${f.job.public_id + ':%'}`).toHaveLength(2)
  })
  it('LARK-AUTH-JOB-003: skips cancelled or expired flows and clears sensitive delivery payloads', async () => {
    for (const expired of [false, true]) {
      const f = await fixture()
      if (expired) await service.db.admin`UPDATE feishu_admin.auth_flow SET expires_at=now()-interval '1 second' WHERE id=${f.flow.id}`
      else await service.db.admin`UPDATE feishu_admin.auth_flow SET state='cancelled' WHERE id=${f.flow.id}`
      await f.worker.runOnce(); const state = await f.state()
      expect(state.delivery).toMatchObject({ status: 'expired', payload_ciphertext: null }); expect(state.challenge.status).toBe('pending'); expect(state.old).toBe('sent'); expect(state.job.state).toBe('succeeded')
    }
    expect(calls).toHaveLength(0)
  })
  it('LARK-AUTH-JOB-004: discards an accepted provider candidate after cancellation during I/O', async () => {
    const f = await fixture()
    behavior = async () => { await service.db.admin`UPDATE feishu_admin.auth_flow SET state='cancelled' WHERE id=${f.flow.id}`; return { status: 202, body: { accepted: true, message_id: 'cancelled-candidate' } } }
    await f.worker.runOnce(); const state = await f.state()
    expect(calls).toHaveLength(1); expect(state.delivery).toMatchObject({ status: 'expired', provider_message_id: null }); expect(state.challenge.status).toBe('pending'); expect(state.old).toBe('sent')
  })
  it('LARK-AUTH-JOB-005: rejects old-lease candidate writes after another Worker reclaims the job', async () => {
    const f = await fixture()
    behavior = async () => {
      await service.db.admin`UPDATE feishu_admin.platform_job SET lease_until=clock_timestamp()-interval '1 second' WHERE public_id=${f.job.public_id}`
      expect(await workerJobStore(sql, 'replacement').claim('auth.delivery')).toBeTruthy()
      return { status: 202, body: { accepted: true, message_id: 'stale-candidate' } }
    }
    await f.worker.runOnce(); const state = await f.state()
    expect(f.events[0]?.event).toBe('lease_lost'); expect(state.delivery).toMatchObject({ status: 'sending', attempts: 1, provider_message_id: null }); expect(state.challenge.status).toBe('pending'); expect(state.old).toBe('sent')
    expect(state.delivery.attempt_lease_token).not.toBe(state.job.lease_token) // Only the old pre-I/O reservation remains; its result cannot commit.
    expect(await service.db.admin`SELECT * FROM feishu_admin.platform_consumer_receipt WHERE source_event_id LIKE ${f.job.public_id + ':%'}`).toHaveLength(0)
  })
  it('LARK-AUTH-JOB-006: treats malformed acceptance as failure and reaches dead state at the release retry limit', async () => {
    const f = await fixture(); behavior = async () => ({ status: 202, body: { accepted: true } })
    await service.db.admin`UPDATE feishu_admin.platform_job SET attempts=4 WHERE public_id=${f.job.public_id}`
    await f.worker.runOnce(); const state = await f.state()
    expect(state.delivery).toMatchObject({ status: 'failed', last_error_code: 'DELIVERY_RESPONSE_INVALID' }); expect(state.old).toBe('sent'); expect(state.job.state).toBe('dead'); expect(f.events[0]?.event).toBe('dead')
  })
  it('LARK-AUTH-JOB-008: a late provider response cannot supersede a newer accepted challenge', async () => {
    const f = await fixture(); let newer: string
    behavior = async () => {
      const [row] = await service.db.admin`INSERT INTO feishu_admin.auth_challenge(flow_id,identifier_id,purpose,code_digest,key_ref,status,resend_after,expires_at,sent_at) SELECT flow_id,identifier_id,purpose,'newer-digest',key_ref,'sent',now(),now()+interval '5 minutes',now() FROM feishu_admin.auth_challenge WHERE id=${f.challenge.id} RETURNING id`
      newer = row!.id
      return { status: 202, body: { accepted: true, message_id: 'older-accepted-late' } }
    }
    await f.worker.runOnce(); const state = await f.state()
    expect(state.delivery.status).toBe('expired'); expect(state.challenge.status).toBe('pending')
    expect((await service.db.admin`SELECT status FROM feishu_admin.auth_challenge WHERE id=${newer!}`)[0]?.status).toBe('sent')
    expect(state.job.state).toBe('succeeded')
  })
  it('LARK-AUTH-JOB-009: the packaged Worker executes the registered business Job against the controlled provider', async () => {
    const f = await fixture()
    const { child, startupMs } = await startLarkWorker({ ...process.env, LARK_WORKER_DATABASE_URL: service.db.workerUrl, LARK_ASSET_DIR: resolve('server/assets/lark') })
    recordLarkEvidence('worker', { kind: 'auth.delivery', phase: 'startup', startupMs })
    try {
      let state: Awaited<ReturnType<typeof f.state>> | undefined
      for (let i = 0; i < 150; i++) {
        expect(child.exitCode, 'Worker must remain running').toBeNull()
        state = await f.state(); if (state.job.state === 'succeeded' || state.job.state === 'dead') break
        await new Promise(done => setTimeout(done, 100))
      }
      expect(state!.job.state).toBe('succeeded'); expect(state!.challenge.status).toBe('sent'); expect(calls).toHaveLength(1)
      recordLarkEvidence('worker', { kind: 'auth.delivery', runtime: 'packaged Node Worker', jobId: f.job.public_id, state: state!.job.state })
    } finally {
      await stopLarkProcess(child)
    }
  }, 75000)
  it('LARK-AUTH-JOB-007: authenticates ciphertext and restricts provider targets and Worker credential columns', async () => {
    const f = await fixture(); await service.db.admin`UPDATE feishu_admin.auth_delivery SET payload_ciphertext=${Buffer.from('v1.invalid')} WHERE id=${f.delivery.id}`
    await f.worker.runOnce(); expect(calls).toHaveLength(0); expect(f.events[0]?.code).toBe('DELIVERY_PAYLOAD_INVALID'); expect((await f.state()).old).toBe('sent')
    await expectRoleDenied(workerQuery(sql, 'SELECT code_digest FROM feishu_admin.auth_challenge'))
    await expect(resolveLarkHttpTarget('lark.auth.delivery', 'auth', createExecutionContext({ entrypoint: 'http' }))).rejects.toMatchObject({ data: { code: 'RUNTIME_CAPABILITY_DENIED' } })
  })
  it('LARK-AUTH-JOB-010: physical attempts are durable before I/O and five lost-lease candidates cannot escape the global budget', async () => {
    const f = await fixture()
    behavior = async () => {
      const state = await f.state()
      expect(state.delivery).toMatchObject({ status: 'sending', attempts: calls.length, provider_message_id: null })
      expect(state.delivery.attempt_lease_token).toBe(state.job.lease_token)
      await service.db.admin`UPDATE feishu_admin.platform_job SET lease_until=clock_timestamp()-interval '1 second' WHERE public_id=${f.job.public_id}`
      return { status: 202, body: { accepted: true, message_id: 'lost-after-reservation' } }
    }
    for (let attempt = 1; attempt <= 5; attempt++) {
      expect(await f.worker.runOnce()).toBe(true)
      expect((await f.state()).delivery.attempts).toBe(attempt)
      expect(f.events.at(-1)?.event).toBe('lease_lost')
    }
    expect(await f.worker.runOnce()).toBe(false)
    const state = await f.state()
    expect(state.job.state).toBe('dead'); expect(calls).toHaveLength(5)
    expect(state.delivery).toMatchObject({ attempts: 5, provider_message_id: null })
    expect(state.challenge.status).toBe('pending'); expect(state.old).toBe('sent')
    expect(await service.db.admin`SELECT id FROM feishu_admin.platform_consumer_receipt WHERE source_event_id LIKE ${f.job.public_id + ':%'}`).toHaveLength(0)
  }, 30000)
  it('LARK-AUTH-JOB-011: an old dispatch candidate cannot expire or settle a newer delivery generation', async () => {
    const f = await fixture(); let nextJob: string
    behavior = async () => {
      await service.db.admin.begin(async tx => {
        await tx`UPDATE feishu_admin.auth_delivery SET dispatch_version=2,status='queued',attempt_lease_token=NULL WHERE id=${f.delivery.id}`
        const [next] = await tx`INSERT INTO feishu_admin.platform_job(kind,source_event_id,dedupe_key,payload,max_attempts)
          VALUES ('auth.delivery',${f.event},${f.event + ':2'},${tx.json({ delivery_id: f.delivery.public_id, dispatch_version: '2' })},4) RETURNING public_id`
        nextJob = next!.public_id
      })
      return { status: 202, body: { accepted: true, message_id: 'stale-dispatch-candidate' } }
    }
    await f.worker.runOnce()
    let state = await f.state()
    expect(state.job.state).toBe('succeeded')
    expect(state.delivery).toMatchObject({ status: 'queued', dispatch_version: '2', attempts: 1, provider_message_id: null })
    expect(state.challenge.status).toBe('pending'); expect(state.old).toBe('sent')
    behavior = async () => ({ status: 202, body: { accepted: true, message_id: 'current-dispatch-result' } })
    await f.worker.runOnce(); state = await f.state()
    expect(state.delivery).toMatchObject({ status: 'accepted', dispatch_version: '2', attempts: 2, provider_message_id: 'current-dispatch-result' })
    expect(state.challenge.status).toBe('sent'); expect(state.old).toBe('superseded')
    expect((await service.db.admin`SELECT state FROM feishu_admin.platform_job WHERE public_id=${nextJob!}`)[0]?.state).toBe('succeeded')
    expect(calls.map(call => call.key)).toEqual([f.event, f.event])
  })

})

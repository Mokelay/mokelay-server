import { openWorkerDatabase, workerJobStore, type WorkerDatabase } from '../../server/utils/lark/worker'
import { MysqlWorkerTransaction } from '../../server/utils/lark/mysql-worker-database'
import { roleProbe } from '../helpers/lark-role-probe'
import { randomUUID } from 'node:crypto'
import postgres from 'postgres'
import { beforeAll, afterAll, afterEach, describe, expect, it } from 'vitest'
import { recordLarkEvidence } from '../helpers/lark-evidence'
import { createLarkTestDatabase } from '../helpers/lark-postgres'
import { PersistentJobStore } from '../../server/utils/lark/job-store'

let db: Awaited<ReturnType<typeof createLarkTestDatabase>>, sql: WorkerDatabase
let a: ReturnType<typeof workerJobStore>, b: ReturnType<typeof workerJobStore>
beforeAll(async () => {
  db = await createLarkTestDatabase()
  sql = await openWorkerDatabase(db.workerUrl, 4)
  a = workerJobStore(sql, 'worker-a'); b = workerJobStore(sql, 'worker-b')
  // Infrastructure transaction probe, not a substitute for module acceptance tests.
  if(db.dialect==='mysql') {
    await db.admin.unsafe('CREATE TABLE lark.worker_effect(effect_key VARCHAR(36) PRIMARY KEY,value INT NOT NULL DEFAULT 0) ENGINE=InnoDB')
    await db.admin.unsafe('CREATE SQL SECURITY DEFINER VIEW lark_runtime.worker_effect AS SELECT * FROM lark.worker_effect')
    await db.admin.unsafe("GRANT SELECT,INSERT,UPDATE ON lark_runtime.worker_effect TO 'lark_test_worker'@'127.0.0.1'")
  } else {
    await db.admin`CREATE TABLE feishu_admin.worker_effect(effect_key text PRIMARY KEY,value int NOT NULL DEFAULT 0)`
    await db.admin`GRANT SELECT,INSERT,UPDATE ON feishu_admin.worker_effect TO mokelay_worker`
  }
}, 120_000)
afterAll(async () => { if (sql) await sql.end(); if (db) await db.close() })
afterEach(async () => {
  recordLarkEvidence('database', { jobs: await db.admin`SELECT public_id,kind,state,attempts,max_attempts,(lease_token IS NOT NULL) AS has_active_claim,last_error_code FROM feishu_admin.platform_job ORDER BY id`,
    effects: await db.admin`SELECT * FROM feishu_admin.worker_effect ORDER BY effect_key`,
    receipts: await db.admin`SELECT consumer,result_hash FROM feishu_admin.platform_consumer_receipt ORDER BY id` })
})

async function seed(kind: string, maxAttempts = 5) {
  const id = randomUUID()
  await db.admin`INSERT INTO feishu_admin.platform_job (public_id,kind,source_event_id,dedupe_key,payload,max_attempts)
    VALUES (${id},${kind},${id},${id},'{}'::jsonb,${maxAttempts})`
  return id
}
const effect = (key: string) => async (tx: postgres.TransactionSql | MysqlWorkerTransaction) => {
  if(tx instanceof MysqlWorkerTransaction) await tx.query('INSERT INTO worker_effect(effect_key,value) VALUES(?,1) ON DUPLICATE KEY UPDATE value=value+1',[key])
  else await tx`INSERT INTO feishu_admin.worker_effect (effect_key,value) VALUES (${key},1)
    ON CONFLICT (effect_key) DO UPDATE SET value=worker_effect.value+1`
  return { key }
}
const hash = 'a'.repeat(64)

describe('Database Worker lease and receipt infrastructure', () => {
  it('LARK-JOB-001: two workers claim distinct jobs without waiting on locked rows', async () => {
    await seed('test.claim'); await seed('test.claim')
    const [first, second] = await Promise.all([a.claim('test.claim'), b.claim('test.claim')])
    expect(first?.public_id).toBeTruthy(); expect(second?.public_id).toBeTruthy()
    expect(first?.public_id).not.toBe(second?.public_id)
    expect(first?.attempts).toBe(1); expect(second?.attempts).toBe(1)
    expect(await a.claim('test.claim')).toBeNull()
  })

  it('LARK-JOB-002: expired generations cannot renew or commit domain effects', async () => {
    const id = await seed('test.fencing')
    const stale = (await a.claim('test.fencing'))!
    await db.admin`UPDATE feishu_admin.platform_job SET lease_until=clock_timestamp()-interval '1 second' WHERE public_id=${id}`
    expect(await a.renew(stale)).toBe(false)
    const current = (await b.claim('test.fencing'))!
    expect(current.lease_token).not.toBe(stale.lease_token); expect(current.attempts).toBe(2)
    await expect(a.complete(stale, hash, effect(id))).rejects.toMatchObject({ code: 'JOB_LEASE_LOST' })
    expect(await db.admin`SELECT * FROM feishu_admin.worker_effect WHERE effect_key=${id}`).toHaveLength(0)
    expect(await b.renew(current)).toBe(true)
    expect(await b.complete(current, hash, effect(id))).toMatchObject({ replayed: false })
    expect((await db.admin`SELECT value FROM feishu_admin.worker_effect WHERE effect_key=${id}`)[0]?.value).toBe(1)
    expect((await db.admin`SELECT state,lease_token FROM feishu_admin.platform_job WHERE public_id=${id}`)[0]).toEqual({ state: 'succeeded', lease_token: null })
  })

  it('LARK-JOB-003: completion receipts replay after token clearing and reject changed results', async () => {
    const id = await seed('test.receipt'); const lease = (await a.claim('test.receipt'))!
    await a.complete(lease, hash, effect(id))
    expect(await a.complete(lease, hash, effect(id))).toEqual({ replayed: true })
    await expect(a.complete(lease, 'b'.repeat(64), effect(id))).rejects.toMatchObject({ code: 'JOB_RECEIPT_CONFLICT' })
    expect((await db.admin`SELECT value FROM feishu_admin.worker_effect WHERE effect_key=${id}`)[0]?.value).toBe(1)
  })

  it('LARK-JOB-004: racing callbacks apply the database effect once', async () => {
    const id = await seed('test.race'); const lease = (await a.claim('test.race'))!
    const results = await Promise.all([a.complete(lease, hash, effect(id)), a.complete(lease, hash, effect(id))])
    expect(results.map(r => r.replayed).sort()).toEqual([false, true])
    expect((await db.admin`SELECT value FROM feishu_admin.worker_effect WHERE effect_key=${id}`)[0]?.value).toBe(1)
  })

  it('LARK-JOB-005: effect errors roll back and retry exhaustion enters the dead queue', async () => {
    const id = await seed('test.failure', 2); const lease = (await a.claim('test.failure'))!
    await expect(a.complete(lease, hash, async tx => { await effect(id)(tx); throw new Error('test failure') })).rejects.toThrow('test failure')
    expect(await db.admin`SELECT * FROM feishu_admin.worker_effect WHERE effect_key=${id}`).toHaveLength(0)
    expect(await a.fail(lease, 'PROVIDER_TIMEOUT', 0)).toBe(true)
    const retry = (await b.claim('test.failure'))!
    expect(retry.attempts).toBe(2)
    expect(await b.fail(retry, 'PROVIDER_TIMEOUT', 0)).toBe(true)
    expect((await db.admin`SELECT state,lease_token,last_error_code FROM feishu_admin.platform_job WHERE public_id=${id}`)[0])
      .toEqual({ state: 'dead', lease_token: null, last_error_code: 'PROVIDER_TIMEOUT' })
    expect(await a.claim('test.failure')).toBeNull()
  })

  it('LARK-JOB-006: sweeper handles crashed final attempts and maximum age', async () => {
    const exhausted = await seed('test.sweep', 1), old = await seed('test.age')
    await a.claim('test.sweep')
    await db.admin`UPDATE feishu_admin.platform_job SET lease_until=clock_timestamp()-interval '1 second' WHERE public_id=${exhausted}`
    await db.admin`UPDATE feishu_admin.platform_job SET created_at=clock_timestamp()-interval '2 days' WHERE public_id=${old}`
    expect(await a.expireExhausted('test.sweep')).toBe(1)
    expect(await a.expireExhausted('test.age', 86400)).toBe(1)
    expect((await db.admin`SELECT count(*)::int AS n FROM feishu_admin.platform_job WHERE public_id IN (${old},${exhausted}) AND state='dead'`)[0]?.n).toBe(2)
  })

  it('LARK-JOB-007: setting worker scope does not elevate the Web database role', async () => {
    const web=await roleProbe()
    try {await web.context('worker_scope','1');expect(await web.read('SELECT * FROM feishu_admin.platform_job WHERE tenant_id IS NULL')).toHaveLength(0)}
    finally {await web.close()}
  })
})

it('LARK-JOB-008: a fenced reservation persists without completing the job or creating a completion receipt', async () => {
  const id = await seed('test.reserve'), lease = (await a.claim('test.reserve'))!
  expect(await a.reserve(lease, effect(id))).toEqual({ key: id })
  expect((await db.admin`SELECT value FROM feishu_admin.worker_effect WHERE effect_key=${id}`)[0]?.value).toBe(1)
  expect((await db.admin`SELECT state,lease_token,attempts FROM feishu_admin.platform_job WHERE public_id=${id}`)[0])
    .toEqual({ state: 'running', lease_token: lease.lease_token, attempts: 1 })
  expect(await db.admin`SELECT id FROM feishu_admin.platform_consumer_receipt WHERE source_event_id LIKE ${id + ':%'}`).toHaveLength(0)
  await a.complete(lease, hash, effect(id))
  expect((await db.admin`SELECT value FROM feishu_admin.worker_effect WHERE effect_key=${id}`)[0]?.value).toBe(2)
  await expect(a.reserve(lease, effect(id))).rejects.toMatchObject({ code: 'JOB_LEASE_LOST' })
  expect((await db.admin`SELECT value FROM feishu_admin.worker_effect WHERE effect_key=${id}`)[0]?.value).toBe(2)
})

it('LARK-JOB-009: losing a lease during reservation rolls back its effects before a new generation can reserve', async () => {
  const id = await seed('test.reserve-expiry'), stale = (await a.claim('test.reserve-expiry'))!
  await expect(a.reserve(stale, async tx => {
    await effect(id)(tx)
    // No Job lock is held ahead of business locks; renewal/expiry can progress.
    await db.admin`UPDATE feishu_admin.platform_job SET lease_until=clock_timestamp()-interval '1 second' WHERE public_id=${id}`
    return { key: id }
  })).rejects.toMatchObject({ code: 'JOB_LEASE_LOST' })
  expect(await db.admin`SELECT * FROM feishu_admin.worker_effect WHERE effect_key=${id}`).toHaveLength(0)
  const current = (await b.claim('test.reserve-expiry'))!
  expect(current.lease_token).not.toBe(stale.lease_token)
  await expect(a.reserve(stale, effect(id))).rejects.toMatchObject({ code: 'JOB_LEASE_LOST' })
  expect(await b.reserve(current, effect(id))).toEqual({ key: id })
  expect((await db.admin`SELECT value FROM feishu_admin.worker_effect WHERE effect_key=${id}`)[0]?.value).toBe(1)
})

import { randomUUID } from 'node:crypto'
import { beforeAll, afterAll, afterEach, expect, it, vi } from 'vitest'
import { createLarkMysqlTestDatabase } from '../helpers/lark-mysql'
import { mysqlRole } from '../helpers/lark-mysql-role'
import { recordLarkEvidence } from '../helpers/lark-evidence'
import { MysqlWorkerDatabase, type MysqlWorkerTransaction } from '../../server/utils/lark/mysql-worker-database'
import { MysqlPersistentJobStore } from '../../server/utils/lark/mysql-job-store'
let db: Awaited<ReturnType<typeof createLarkMysqlTestDatabase>>, sql: MysqlWorkerDatabase
let a: MysqlPersistentJobStore, b: MysqlPersistentJobStore
const hash = 'a'.repeat(64)
beforeAll(async () => {
  db = await createLarkMysqlTestDatabase()
  await db.admin.unsafe('CREATE TABLE lark.worker_effect(effect_key VARCHAR(36) PRIMARY KEY,value INT NOT NULL) ENGINE=InnoDB')
  await db.admin.unsafe('CREATE SQL SECURITY DEFINER VIEW lark_runtime.worker_effect AS SELECT * FROM lark.worker_effect')
  await db.admin.unsafe("GRANT SELECT,INSERT,UPDATE ON lark_runtime.worker_effect TO 'lark_test_worker'@'127.0.0.1'")
  sql = await MysqlWorkerDatabase.open(db.workerUrl)
  a = new MysqlPersistentJobStore(sql, 'worker-a'); b = new MysqlPersistentJobStore(sql, 'worker-b')
}, 120_000)
afterAll(async () => { await sql?.end(); await db?.close() })
afterEach(async () => {
  if (db) recordLarkEvidence('database', {
    jobs: await db.admin`SELECT public_id,kind,state,attempts,last_error_code FROM feishu_admin.platform_job ORDER BY id`,
    effects: await db.admin`SELECT * FROM lark.worker_effect ORDER BY effect_key`,
    receipts: await db.admin`SELECT consumer,result_hash FROM feishu_admin.platform_consumer_receipt ORDER BY id`,
  })
})
async function seed(kind: string, attempts = 5) {
  const id = randomUUID()
  await db.admin`INSERT INTO feishu_admin.platform_job(public_id,kind,source_event_id,dedupe_key,payload,max_attempts) VALUES(${id},${kind},${id},${id},'{}',${attempts})`
  return id
}
const effect = (key: string) => async (tx: MysqlWorkerTransaction) => {
  await tx.query('INSERT INTO worker_effect(effect_key,value) VALUES(?,1) ON DUPLICATE KEY UPDATE value=value+1', [key])
  return { key }
}
const effects = (key: string) => db.admin`SELECT value FROM lark.worker_effect WHERE effect_key=${key}`

it('LARK-JOB-001/MySQL: concurrent workers claim distinct durable rows', async () => {
  await seed('test.claim'); await seed('test.claim')
  const [first, second] = await Promise.all([a.claim('test.claim'), b.claim('test.claim')])
  expect(first?.public_id).toBeTruthy(); expect(second?.public_id).toBeTruthy()
  expect(first!.public_id).not.toBe(second!.public_id)
  expect(first!.attempts).toBe(1); expect(second!.attempts).toBe(1)
  expect(await a.claim('test.claim')).toBeNull()
})
it('LARK-JOB-002/MySQL: a stale generation cannot renew or commit effects', async () => {
  const id = await seed('test.fence'), stale = (await a.claim('test.fence'))!
  await db.admin`UPDATE feishu_admin.platform_job SET lease_until=now()-interval '1 second' WHERE public_id=${id}`
  expect(await a.renew(stale)).toBe(false)
  const current = (await b.claim('test.fence'))!
  expect(current.lease_token).not.toBe(stale.lease_token); expect(current.attempts).toBe(2)
  await expect(a.complete(stale, hash, effect(id))).rejects.toMatchObject({ code: 'JOB_LEASE_LOST' })
  expect(await effects(id)).toEqual([])
  expect(await b.renew(current)).toBe(true)
  expect(await b.complete(current, hash, effect(id))).toMatchObject({ replayed: false, state: 'succeeded' })
  expect(await effects(id)).toEqual([{ value: 1 }])
  expect(await db.admin`SELECT state,lease_token FROM feishu_admin.platform_job WHERE public_id=${id}`).toEqual([{ state: 'succeeded', lease_token: null }])
})
it('LARK-JOB-003/MySQL: receipts replay and reject changed result digests', async () => {
  const id = await seed('test.receipt'), lease = (await a.claim('test.receipt'))!
  await a.complete(lease, hash, effect(id))
  expect(await a.complete(lease, hash, effect(id))).toEqual({ replayed: true })
  await expect(a.complete(lease, 'b'.repeat(64), effect(id))).rejects.toMatchObject({ code: 'JOB_RECEIPT_CONFLICT' })
  expect(await effects(id)).toEqual([{ value: 1 }])
})
it('LARK-JOB-004/MySQL: racing completion rolls back the losing effect before replay', async () => {
  const id = await seed('test.race'), lease = (await a.claim('test.race'))!
  const results = await Promise.all([a.complete(lease, hash, effect(id)), a.complete(lease, hash, effect(id))])
  expect(results.map(r => r.replayed).sort()).toEqual([false, true])
  expect(await effects(id)).toEqual([{ value: 1 }])
})
it('LARK-JOB-005/MySQL: effect failure rolls back and exhausted retry enters dead state', async () => {
  const id = await seed('test.fail', 2), lease = (await a.claim('test.fail'))!
  await expect(a.complete(lease, hash, async tx => { await effect(id)(tx); throw new Error('fixture failure') })).rejects.toThrow('fixture failure')
  expect(await effects(id)).toEqual([])
  expect(await a.fail(lease, 'PROVIDER_TIMEOUT', 0)).toBe(true)
  const next = (await b.claim('test.fail'))!
  expect(next.attempts).toBe(2); expect(await b.fail(next, 'PROVIDER_TIMEOUT', 0)).toBe(true)
  expect(await db.admin`SELECT state,lease_token,last_error_code FROM feishu_admin.platform_job WHERE public_id=${id}`).toEqual([{ state: 'dead', lease_token: null, last_error_code: 'PROVIDER_TIMEOUT' }])
  expect(await a.claim('test.fail')).toBeNull()
})
it('LARK-JOB-006/MySQL: sweeper handles crash on last attempt and maximum age', async () => {
  const exhausted = await seed('test.sweep', 1), old = await seed('test.age')
  await a.claim('test.sweep')
  await db.admin`UPDATE feishu_admin.platform_job SET lease_until=now()-interval '1 second' WHERE public_id=${exhausted}`
  await db.admin`UPDATE feishu_admin.platform_job SET created_at=now()-interval '2 days' WHERE public_id=${old}`
  expect(await a.expireExhausted('test.sweep')).toBe(1)
  expect(await a.expireExhausted('test.age', 86400)).toBe(1)
  expect((await db.admin`SELECT count(*)::int AS n FROM feishu_admin.platform_job WHERE public_id IN (${old},${exhausted}) AND state='dead'`)[0]!.n).toBe(2)
})
it('LARK-JOB-007/MySQL: a Web login cannot gain Worker privileges through context', async () => {
  const web = await mysqlRole()
  try {
    await web.query("SET @mokelay_app_worker_scope='1'")
    expect(await web.query('SELECT id FROM platform_job WHERE tenant_id IS NULL')).toEqual([])
    await web.assertRestricted('web')
    await expect(MysqlWorkerDatabase.open(process.env.Lark_DATABASE_URL!)).rejects.toMatchObject({ data: { code: 'RUNTIME_CONTEXT_INVALID' } })
  } finally { await web.close() }
})
it('LARK-JOB-008/MySQL: a fenced reservation does not produce a receipt or complete the job', async () => {
  const id = await seed('test.reserve'), lease = (await a.claim('test.reserve'))!
  expect(await a.reserve(lease, effect(id))).toEqual({ key: id })
  expect(await effects(id)).toEqual([{ value: 1 }])
  expect(await db.admin`SELECT state,lease_token FROM feishu_admin.platform_job WHERE public_id=${id}`).toEqual([{ state: 'running', lease_token: lease.lease_token }])
  expect(await db.admin`SELECT id FROM feishu_admin.platform_consumer_receipt WHERE source_event_id LIKE ${id + ':%'}`).toEqual([])
  await a.complete(lease, hash, effect(id))
  await expect(a.reserve(lease, effect(id))).rejects.toMatchObject({ code: 'JOB_LEASE_LOST' })
  expect(await effects(id)).toEqual([{ value: 2 }])
})
it('LARK-JOB-009/MySQL: reservation loss rolls back before another generation reserves', async () => {
  const id = await seed('test.reserve-expiry'), stale = (await a.claim('test.reserve-expiry'))!
  await expect(a.reserve(stale, async tx => {
    await effect(id)(tx)
    await db.admin`UPDATE feishu_admin.platform_job SET lease_until=now()-interval '1 second' WHERE public_id=${id}`
  })).rejects.toMatchObject({ code: 'JOB_LEASE_LOST' })
  expect(await effects(id)).toEqual([])
  const next = (await b.claim('test.reserve-expiry'))!
  expect(next.lease_token).not.toBe(stale.lease_token)
  await b.reserve(next, effect(id)); expect(await effects(id)).toEqual([{ value: 1 }])
})
it('LARK-JOB-MYSQL-010: a lease expiring during a row lock wait cannot be renewed', async () => {
  const id = await seed('test.wait'), lease = (await a.claim('test.wait'))!
  let request!: Promise<boolean>
  await db.admin.begin(async tx => {
    await tx`UPDATE feishu_admin.platform_job SET lease_until=now()+interval '300 milliseconds' WHERE public_id=${id}`
    request = a.renew(lease)
    await new Promise(done => setTimeout(done, 650))
  })
  expect(await request).toBe(false)
})
it('LARK-JOB-MYSQL-011: scheduled producers coalesce one bucket and completion retries retain receipts', async () => {
  expect((await Promise.all([a.enqueueScheduled('test.schedule', 3600, 2), b.enqueueScheduled('test.schedule', 3600, 2)])).sort()).toEqual([false, true])
  const lease = (await a.claim('test.schedule'))!
  const result = await a.complete(lease, hash, effect(lease.public_id), undefined, { maxAttempts: 2, disposition: () => ({ state: 'retry', code: 'RETRY_LATER', delaySeconds: 0 }) })
  expect(result).toMatchObject({ replayed: false, state: 'pending' })
  const next = (await b.claim('test.schedule'))!
  expect(await b.complete(next, hash, effect(lease.public_id), undefined, { maxAttempts: 2, disposition: () => ({ state: 'retry', code: 'RETRY_LATER', delaySeconds: 0 }) })).toMatchObject({ state: 'dead' })
  expect(await effects(lease.public_id)).toEqual([{ value: 2 }])
  expect(await db.admin`SELECT id FROM feishu_admin.platform_consumer_receipt WHERE consumer='test.schedule'`).toHaveLength(2)
})


// Test-only transaction faults happen after real restricted SQL writes. The
// production store has no fault switch; rollback is the real database boundary.
function failAfterQueueWrite(times: number, code = 1213) {
  const original = sql.transaction.bind(sql)
  let attempts = 0
  const tokens: string[] = []
  async function injected<T>(run: (tx: MysqlWorkerTransaction) => Promise<T>, isolation?: string): Promise<T> {
    return original(async tx => {
      const value = await run(tx)
      attempts++
      if (attempts <= times) {
        const { rows } = await tx.query<{ lease_token: string }>("SELECT lease_token FROM platform_job WHERE kind LIKE 'test.sql-retry%' AND lease_token IS NOT NULL")
        tokens.push(...rows.map(row => row.lease_token))
        await tx.query(`SIGNAL SQLSTATE '40001' SET MYSQL_ERRNO=${code},MESSAGE_TEXT='test-only transaction fault'`)
      }
      return value
    }, isolation)
  }
  const spy = vi.spyOn(sql, 'transaction').mockImplementation(injected)
  return { restore: () => spy.mockRestore(), attempts: () => attempts, tokens }
}
it('LARK-JOB-MYSQL-012: queue deadlocks retry whole rolled-back claims without extra attempts or orphan leases', async () => {
  const id = await seed('test.sql-retry'), fault = failAfterQueueWrite(2)
  try {
    const lease = (await a.claim('test.sql-retry'))!
    expect(fault.attempts()).toBe(3);expect(fault.tokens).toHaveLength(2)
    expect(new Set([...fault.tokens, lease.lease_token]).size).toBe(3)
    expect(lease.public_id).toBe(id);expect(lease.attempts).toBe(1)
    expect(await db.admin`SELECT state,attempts,lease_token FROM feishu_admin.platform_job WHERE public_id=${id}`).toEqual([{state:'running',attempts:1,lease_token:lease.lease_token}])
    expect(await db.admin`SELECT id FROM feishu_admin.platform_consumer_receipt WHERE consumer='test.sql-retry'`).toEqual([])
  } finally { fault.restore() }
})
it('LARK-JOB-MYSQL-013: persistent queue deadlocks stop after bounded retries and leave the original row pending', async () => {
  const id = await seed('test.sql-retry-exhaust'), fault = failAfterQueueWrite(10)
  try {
    await expect(a.claim('test.sql-retry-exhaust')).rejects.toMatchObject({code:'ER_LOCK_DEADLOCK'})
    expect(fault.attempts()).toBe(3)
    expect(await db.admin`SELECT state,attempts,lease_owner,lease_token,lease_until FROM feishu_admin.platform_job WHERE public_id=${id}`).toEqual([{state:'pending',attempts:0,lease_owner:null,lease_token:null,lease_until:null}])
  } finally { fault.restore() }
})
it('LARK-JOB-MYSQL-014: ordinary SQL failures are not retried and roll back a tentative claim', async () => {
  const id=await seed('test.sql-retry-other'),fault=failAfterQueueWrite(10,1064)
  try {
    await expect(a.claim('test.sql-retry-other')).rejects.toMatchObject({code:'ER_PARSE_ERROR'})
    expect(fault.attempts()).toBe(1)
    expect(await db.admin`SELECT state,attempts,lease_token FROM feishu_admin.platform_job WHERE public_id=${id}`).toEqual([{state:'pending',attempts:0,lease_token:null}])
  } finally {fault.restore()}
})
it('LARK-JOB-MYSQL-015: deadlocks in caller effects never cause implicit reserve or completion re-execution', async () => {
  const id=await seed('test.no-effect-retry'),lease=(await a.claim('test.no-effect-retry'))!
  for(const mode of ['reserve','complete'] as const){
    let calls=0
    const fail=async(tx:MysqlWorkerTransaction)=>{calls++;await effect(id)(tx);await tx.query("SIGNAL SQLSTATE '40001' SET MYSQL_ERRNO=1213,MESSAGE_TEXT='test-only effect deadlock'")}
    await expect(mode==='reserve'?a.reserve(lease,fail):a.complete(lease,hash,fail)).rejects.toMatchObject({code:'ER_LOCK_DEADLOCK'})
    expect(calls).toBe(1);expect(await effects(id)).toEqual([])
    expect(await db.admin`SELECT state,attempts,lease_token FROM feishu_admin.platform_job WHERE public_id=${id}`).toEqual([{state:'running',attempts:1,lease_token:lease.lease_token}])
    expect(await db.admin`SELECT id FROM feishu_admin.platform_consumer_receipt WHERE consumer=${lease.kind}`).toEqual([])
  }
})

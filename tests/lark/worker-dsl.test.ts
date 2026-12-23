import { openWorkerDatabase, workerJobStore, type WorkerDatabase } from '../../server/utils/lark/worker'
import { MysqlWorkerTransaction } from '../../server/utils/lark/mysql-worker-database'
import { roleProbe } from '../helpers/lark-role-probe'
import { randomUUID } from 'node:crypto'
import postgres from 'postgres'
import { beforeAll, afterAll, afterEach, describe, expect, it } from 'vitest'
import { recordLarkEvidence } from '../helpers/lark-evidence'
import { assetDigest, loadApplicationRelease } from 'mokelay-server-core/utils/application-release'
import type { OrchestrationHandlerOptions } from 'mokelay-server-core/utils/orchestration-schema'
import { createLarkTestDatabase } from '../helpers/lark-postgres'
import { DslWorker } from '../../server/utils/lark/worker'
import { PersistentJobStore } from '../../server/utils/lark/job-store'

let db: Awaited<ReturnType<typeof createLarkTestDatabase>>, sql: WorkerDatabase
beforeAll(async () => {
  db = await createLarkTestDatabase(); sql = await openWorkerDatabase(db.workerUrl, 4)
  if(db.dialect==='mysql') {
    await db.admin.unsafe('CREATE TABLE lark.worker_dsl_effect(effect_key VARCHAR(36) PRIMARY KEY,value INT NOT NULL DEFAULT 0) ENGINE=InnoDB')
    await db.admin.unsafe('CREATE SQL SECURITY DEFINER VIEW lark_runtime.worker_dsl_effect AS SELECT * FROM lark.worker_dsl_effect')
    await db.admin.unsafe("GRANT SELECT,INSERT,UPDATE ON lark_runtime.worker_dsl_effect TO 'lark_test_worker'@'127.0.0.1'")
  } else {
    await db.admin`CREATE TABLE feishu_admin.worker_dsl_effect(effect_key text PRIMARY KEY,value int NOT NULL DEFAULT 0)`
    await db.admin`GRANT SELECT,INSERT,UPDATE ON feishu_admin.worker_dsl_effect TO mokelay_worker`
  }
}, 120_000)
afterAll(async () => { if (sql) await sql.end(); if (db) await db.close() })
afterEach(async () => {
  recordLarkEvidence('database', { jobs: await db.admin`SELECT public_id,kind,state,attempts,(lease_token IS NOT NULL) AS has_active_claim,last_error_code FROM feishu_admin.platform_job ORDER BY id`,
    effects: await db.admin`SELECT * FROM feishu_admin.worker_dsl_effect ORDER BY effect_key`,
    receipts: await db.admin`SELECT consumer,result_hash FROM feishu_admin.platform_consumer_receipt ORDER BY id` })
})

async function fixture(provider?: () => Promise<number>) {
  const kind = `test.${randomUUID()}`
  const runtime: OrchestrationHandlerOptions = {
    resolveCapabilities: () => ({ blocks: ['create', 'providerProbe'], modules: ['auth'], datasources: { Lark: { read: ['feishu_admin.worker_dsl_effect'], write: ['feishu_admin.worker_dsl_effect'] } } }),
    blockDefinitions: { providerProbe: { effect: 'external', allowedOutputs: ['value'], executor: async input => {
      expect(input.inTransaction).toBe(false)
      expect(input.execution?.entrypoint).toBe('worker')
      expect(input.execution?.job?.kind).toBe(kind)
      return { value: await provider!() }
    } } },
  }
  const expr = (value: string) => ({ template: '{{' + value + '}}' })
  const fragment = { schemaVersion: 2, uuid: 'auth__test_commit', module: 'auth', fragment: true,
    params: ['payload', ...(provider ? ['prepared'] : [])], transaction: { datasource: 'Lark', retries: 0 },
    blocks: [{ uuid: 'starter', nextBlock: 'write' }, { uuid: 'write', functionName: 'create',
      inputs: { datasource: 'Lark', table: 'feishu_admin.worker_dsl_effect', fields: { effect_key: expr('params.payload.key'), value: provider ? expr('params.prepared.value') : 1 }, idField: 'effect_key' }, nextBlock: null }],
    response: { key: expr('params.payload.key') } }
  const assets = [
    { path: 'apis/fragment/commit.json', kind: 'fragment', uuid: fragment.uuid, value: fragment },
    { path: 'contracts/payload.json', kind: 'contract', value: { type: 'object', required: ['key'], additionalProperties: false, properties: { key: { type: 'string', format: 'uuid' } } } },
    { path: 'jobs/test.json', kind: 'job', value: { schemaVersion: 1, module: 'auth', kind, fragmentUuid: fragment.uuid,
      ...(provider ? { prepareFragmentUuid: 'auth__test_prepare' } : {}), inputContract: 'contracts/payload.json', trigger: 'command', retry: { maxAttempts: 2 }, lease: { seconds: 3, renewSeconds: 1 } } },
  ] as { path: string, kind: string, uuid?: string, value: unknown }[]
  if (provider) assets.push({ path: 'apis/fragment/prepare.json', kind: 'fragment', uuid: 'auth__test_prepare', value: {
    schemaVersion: 2, uuid: 'auth__test_prepare', module: 'auth', fragment: true, params: ['payload'],
    blocks: [{ uuid: 'starter', nextBlock: 'provider' }, { uuid: 'provider', functionName: 'providerProbe', inputs: {}, nextBlock: null }],
    response: { value: expr('blocks.provider.outputs.value') },
  } })
  const files = Object.fromEntries(assets.map(asset => [asset.path, JSON.stringify(asset.value)]))
  const release = await loadApplicationRelease({ schemaVersion: 1, application: 'test', releaseId: 'worker-test', status: 'published', http: [],
    assets: assets.map(({ path, kind, uuid }) => ({ path, kind, uuid, module: 'auth', sha256: assetDigest(files[path]!) })) }, async path => files[path]!, runtime)
  const events: { event: string }[] = []
  const worker = new DslWorker(sql, 'test-worker', async () => release, runtime, event => events.push(event))
  const key = randomUUID()
  const enqueue = async (payload: Record<string, string | boolean> = { key }) => {
    const [row] = await db.admin`INSERT INTO feishu_admin.platform_job (kind,source_event_id,dedupe_key,payload,max_attempts)
      VALUES (${kind},${key},${key},${db.admin.json(payload)},5) RETURNING public_id`
    return String(row!.public_id)
  }
  return { worker, events, enqueue, key, kind }
}

describe('actual DSL command execution through a Worker', () => {
  it('LARK-JOB-008: commits DSL writes, receipt and job result together', async () => {
    const f = await fixture(); const id = await f.enqueue()
    expect(await f.worker.runOnce()).toBe(true)
    expect(f.events).toEqual([expect.objectContaining({ event: 'completed' })])
    expect((await db.admin`SELECT value FROM feishu_admin.worker_dsl_effect WHERE effect_key=${f.key}`)[0]?.value).toBe(1)
    expect((await db.admin`SELECT state FROM feishu_admin.platform_job WHERE public_id=${id}`)[0]?.state).toBe('succeeded')
    expect(await db.admin`SELECT * FROM feishu_admin.platform_consumer_receipt WHERE consumer=${f.kind}`).toHaveLength(1)
    expect(await f.worker.runOnce()).toBe(false)
  })

  it('LARK-JOB-009: validates job payload before providers and database writes', async () => {
    let calls = 0; const f = await fixture(async () => { calls++; return 9 })
    await f.enqueue({ key: f.key, injected: true }); await f.worker.runOnce()
    expect(calls).toBe(0); expect(f.events[0]?.event).toBe('failed')
    expect(await db.admin`SELECT * FROM feishu_admin.worker_dsl_effect WHERE effect_key=${f.key}`).toHaveLength(0)
  })

  it('LARK-JOB-010: provider preparation remains outside the business transaction and renews its lease', async () => {
    const f = await fixture(async () => { await new Promise(done => setTimeout(done, 3300)); return 7 })
    const id = await f.enqueue(); await f.worker.runOnce()
    expect(f.events[0]?.event).toBe('completed')
    expect((await db.admin`SELECT value FROM feishu_admin.worker_dsl_effect WHERE effect_key=${f.key}`)[0]?.value).toBe(7)
    expect((await db.admin`SELECT attempts FROM feishu_admin.platform_job WHERE public_id=${id}`)[0]?.attempts).toBe(1)
  })

  it('LARK-JOB-011: a reclaimed job rejects the old prepared candidate and rolls back DSL writes', async () => {
    let id: string
    const f = await fixture(async () => {
      await db.admin`UPDATE feishu_admin.platform_job SET lease_until=clock_timestamp()-interval '1 second' WHERE public_id=${id}`
      expect(await workerJobStore(sql, 'new-worker').claim(f.kind)).toBeTruthy()
      return 8
    })
    id = await f.enqueue(); await f.worker.runOnce()
    expect(f.events[0]?.event).toBe('lease_lost')
    expect(await db.admin`SELECT * FROM feishu_admin.worker_dsl_effect WHERE effect_key=${f.key}`).toHaveLength(0)
    expect(await db.admin`SELECT * FROM feishu_admin.platform_consumer_receipt WHERE consumer=${f.kind}`).toHaveLength(0)
  })
})

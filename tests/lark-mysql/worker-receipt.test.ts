import { createHash, randomUUID } from 'node:crypto'
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest'
import { assetDigest, loadApplicationRelease } from 'mokelay-server-core/utils/application-release'
import { canonicalJson } from 'mokelay-server-core/utils/processors/canonical_json'
import type { OrchestrationHandlerOptions } from 'mokelay-server-core/utils/orchestration-schema'
import { DslWorker, openWorkerDatabase } from '../../server/utils/lark/worker'
import { MysqlWorkerDatabase, MysqlWorkerTransaction } from '../../server/utils/lark/mysql-worker-database'
import { MysqlPersistentJobStore } from '../../server/utils/lark/mysql-job-store'
import type { JobLease } from '../../server/utils/lark/job-store'
import { createLarkMysqlTestDatabase } from '../helpers/lark-mysql'
import { recordLarkEvidence } from '../helpers/lark-evidence'

let database: Awaited<ReturnType<typeof createLarkMysqlTestDatabase>>
let sql: MysqlWorkerDatabase
const table = 'worker_receipt_effect'
const owner = 'receipt-worker'
const digest = (value: unknown) => createHash('sha256').update(canonicalJson(value)).digest('hex')
const expr = (path: string) => ({ template: '{{' + path + '}}' })

beforeAll(async () => {
  database = await createLarkMysqlTestDatabase()
  const opened = await openWorkerDatabase(database.workerUrl)
  if (!(opened instanceof MysqlWorkerDatabase)) throw new Error('Receipt acceptance requires MySQL')
  sql = opened
  await database.admin.unsafe(`CREATE TABLE lark.${table}(effect_key VARCHAR(36) PRIMARY KEY,value INT NOT NULL) ENGINE=InnoDB`)
  await database.admin.unsafe(`CREATE SQL SECURITY DEFINER VIEW lark_runtime.${table} AS SELECT * FROM lark.${table}`)
  await database.admin.unsafe(`GRANT SELECT,INSERT ON lark_runtime.${table} TO 'lark_test_worker'@'127.0.0.1'`)
}, 120_000)
afterAll(async () => { await sql?.end(); await database?.close() })
afterEach(async () => {
  if (!database) return
  recordLarkEvidence('database', {
    jobs: await database.admin`SELECT public_id,kind,state,attempts,last_error_code,(lease_token IS NOT NULL) AS has_active_claim FROM feishu_admin.platform_job ORDER BY id`,
    effects: await database.admin.unsafe(`SELECT * FROM lark.${table} ORDER BY effect_key`),
    receipts: await database.admin`SELECT consumer,result_hash,resource_version FROM feishu_admin.platform_consumer_receipt ORDER BY id`,
  })
})

type Proof = { job_id: string, lease_token: string, object_id: string, scan_version: number, result: 'clean' | 'rejected' }
type Scenario = { legacy?: boolean, invalid?: boolean, version?: string, duringPrepare?: (proof: Proof, lease: JobLease) => Promise<void> }
async function fixture(scenario: Scenario = {}) {
  const kind = 'test.' + randomUUID(), key = randomUUID(), version = scenario.version ?? '7'
  let candidate: Record<string, unknown> | undefined, proof: Proof | undefined
  const runtime: OrchestrationHandlerOptions = {
    resolveCapabilities: () => ({ blocks: ['create','providerProbe'], modules: ['files'],
      datasources: { Lark: { read: ['feishu_admin.' + table], write: ['feishu_admin.' + table] } } }),
    blockDefinitions: { providerProbe: { effect: 'external', allowedOutputs: ['candidate'], executor: async ({ execution, inTransaction }) => {
      expect(inTransaction).toBe(false)
      expect(execution?.job?.phase).toBe('prepare')
      const job = execution!.job!
      proof = { job_id: job.publicId, lease_token: job.token, object_id: key, scan_version: 7, result: 'clean' }
      const [lease] = await database.admin`SELECT * FROM feishu_admin.platform_job WHERE public_id=${job.publicId}`
      await scenario.duringPrepare?.(proof, lease as JobLease)
      candidate = { result: { ...proof, ...(scenario.invalid ? { unregistered: true } : {}) }, diagnostic: 'outside receipt' }
      return { candidate }
    } } },
  }
  const resultContract = { type: 'object', additionalProperties: false, required: ['job_id','lease_token','object_id','scan_version','result'],
    properties: { job_id: { type: 'string', format: 'uuid' }, lease_token: { type: 'string', format: 'uuid' },
      object_id: { type: 'string', format: 'uuid' }, scan_version: { type: 'integer', minimum: 1 }, result: { enum: ['clean','rejected'] } } }
  const payloadContract = { type: 'object', additionalProperties: false, required: ['key','scan_version'],
    properties: { key: { type: 'string', format: 'uuid' }, scan_version: { type: 'string', pattern: '^[1-9][0-9]*$' } } }
  const prepare = { schemaVersion: 2, uuid: 'files__receipt_prepare', module: 'files', fragment: true, params: ['payload'],
    blocks: [{ uuid: 'starter', nextBlock: 'provider' }, { uuid: 'provider', functionName: 'providerProbe', inputs: {}, outputs: ['candidate'], nextBlock: null }],
    response: { result: expr('blocks.provider.outputs.candidate.result'), diagnostic: expr('blocks.provider.outputs.candidate.diagnostic') },
    resultSchema: { type: 'object', required: ['result','diagnostic'], additionalProperties: false, properties: { result: { type: 'object' }, diagnostic: { type: 'string' } } } }
  const commit = { schemaVersion: 2, uuid: 'files__receipt_commit', module: 'files', fragment: true, params: ['payload','prepared'],
    transaction: { datasource: 'Lark', retries: 0 }, blocks: [{ uuid: 'starter', nextBlock: 'effect' }, { uuid: 'effect', functionName: 'create',
      inputs: { datasource: 'Lark', table: 'feishu_admin.' + table, fields: { effect_key: expr('params.payload.key'), value: 7 }, idField: 'effect_key' }, nextBlock: null }],
    response: { key: expr('params.payload.key') } }
  const job = { schemaVersion: 1, module: 'files', kind, fragmentUuid: commit.uuid, prepareFragmentUuid: prepare.uuid,
    inputContract: 'contracts/payload.json', trigger: 'command', retry: { maxAttempts: 2 }, lease: { seconds: 60, renewSeconds: 20 },
    ...(scenario.legacy ? {} : { receipt: { valuePath: 'prepared.result', contract: 'contracts/result.json', resourceVersionPath: 'payload.scan_version' } }) }
  const values = [
    { path: 'apis/fragment/prepare.json', kind: 'fragment', uuid: prepare.uuid, value: prepare },
    { path: 'apis/fragment/commit.json', kind: 'fragment', uuid: commit.uuid, value: commit },
    { path: 'contracts/payload.json', kind: 'contract', value: payloadContract },
    { path: 'contracts/result.json', kind: 'contract', value: resultContract },
    { path: 'jobs/receipt.json', kind: 'job', value: job },
  ]
  const files = Object.fromEntries(values.map(row => [row.path, JSON.stringify(row.value)]))
  const release = await loadApplicationRelease({ schemaVersion: 1, application: 'test', releaseId: 'typed-receipt', status: 'published', http: [],
    assets: values.map(row => ({ path: row.path, kind: row.kind, uuid: row.uuid, module: 'files', sha256: assetDigest(files[row.path]!) })) }, async path => files[path]!, runtime)
  const events: { event: string, code?: string }[] = []
  const worker = new DslWorker(sql, owner, async () => release, runtime, event => events.push(event))
  const payload = { key, scan_version: version }
  const [inserted] = await database.admin`INSERT INTO feishu_admin.platform_job(kind,source_event_id,dedupe_key,payload,max_attempts)
    VALUES(${kind},${key},${key},${database.admin.json(payload)},2) RETURNING public_id`
  const id = String(inserted!.public_id)
  return { kind, key, id, events, worker, payload, proof: () => proof!, prepared: () => candidate!,
    rows: async () => ({
      effects: await database.admin.unsafe(`SELECT * FROM lark.${table} WHERE effect_key=?`, [key]),
      jobs: await database.admin`SELECT public_id,state,attempts,lease_owner,lease_token,last_error_code FROM feishu_admin.platform_job WHERE public_id=${id}`,
      receipts: await database.admin`SELECT source_event_id,result_hash,resource_version FROM feishu_admin.platform_consumer_receipt WHERE consumer=${kind}`,
    }) }
}

it('LARK-JOB-RECEIPT-001: typed result hash, exact version, DSL effects and terminal Job commit together', async () => {
  const f = await fixture({ version: '9223372036854775807' })
  expect(await f.worker.runOnce()).toBe(true)
  expect(f.events).toEqual([expect.objectContaining({ event: 'completed' })])
  const rows = await f.rows()
  expect(rows.effects).toEqual([expect.objectContaining({ effect_key: f.key, value: 7 })])
  expect(rows.jobs).toEqual([expect.objectContaining({ state: 'succeeded', attempts: 1, lease_owner: null, lease_token: null })])
  expect(rows.receipts).toEqual([{ source_event_id: f.id + ':' + f.proof().lease_token, result_hash: digest(f.proof()), resource_version: '9223372036854775807' }])
  expect(await f.worker.runOnce()).toBe(false)
})

it('LARK-JOB-RECEIPT-002: invalid receipt fields fail before any effect or success receipt', async () => {
  const f = await fixture({ invalid: true })
  await f.worker.runOnce()
  expect(f.events).toEqual([expect.objectContaining({ event: 'failed', code: 'PROCESSOR_VALIDATION_FAILED' })])
  const rows = await f.rows()
  expect(rows.effects).toEqual([]); expect(rows.receipts).toEqual([])
  expect(rows.jobs[0]).toMatchObject({ state: 'pending', attempts: 1, lease_owner: null, lease_token: null, last_error_code: 'PROCESSOR_VALIDATION_FAILED' })
})

it('LARK-JOB-RECEIPT-003: an out-of-range receipt version cannot persist business state', async () => {
  const f = await fixture({ version: '9223372036854775808' })
  await f.worker.runOnce()
  const rows = await f.rows()
  expect(f.events).toEqual([expect.objectContaining({ event: 'failed', code: 'RUNTIME_CONTEXT_INVALID' })])
  expect(rows.effects).toEqual([]); expect(rows.receipts).toEqual([])
  expect(rows.jobs[0]).toMatchObject({ state: 'pending', attempts: 1, last_error_code: 'RUNTIME_CONTEXT_INVALID' })
})

it('LARK-JOB-RECEIPT-004: a reclaimed lease rolls back typed result effects and rejects its stale receipt', async () => {
  let replacement: JobLease | null = null
  const f = await fixture({ duringPrepare: async (_proof, lease) => {
    await database.admin`UPDATE feishu_admin.platform_job SET lease_until=clock_timestamp()-interval '1 second' WHERE public_id=${lease.public_id}`
    replacement = await new MysqlPersistentJobStore(sql, 'replacement-worker').claim(lease.kind)
    expect(replacement?.lease_token).not.toBe(lease.lease_token)
  } })
  await f.worker.runOnce()
  const rows = await f.rows()
  expect(f.events).toEqual([expect.objectContaining({ event: 'lease_lost', code: 'JOB_LEASE_LOST' })])
  expect(rows.effects).toEqual([]); expect(rows.receipts).toEqual([])
  expect(rows.jobs[0]).toMatchObject({ state: 'running', attempts: 2, lease_owner: 'replacement-worker', lease_token: replacement!.lease_token })
})

async function callbackCommit(proof: Proof, lease: JobLease, conflict = false) {
  const hash = digest(conflict ? { ...proof, result: 'rejected' } : proof)
  await new MysqlPersistentJobStore(sql, owner).complete(lease, hash, async (tx: MysqlWorkerTransaction) => {
    await tx.query(`INSERT INTO ${table}(effect_key,value) VALUES(?,?)`, [proof.object_id, 11])
  }, '7')
}

it('LARK-JOB-RECEIPT-005: a matching external completion receipt replays without a second DSL effect', async () => {
  const f = await fixture({ duringPrepare: callbackCommit })
  await f.worker.runOnce()
  const rows = await f.rows()
  expect(f.events).toEqual([expect.objectContaining({ event: 'completed' })])
  expect(rows.effects).toEqual([expect.objectContaining({ value: 11 })])
  expect(rows.jobs[0]).toMatchObject({ state: 'succeeded', attempts: 1, lease_token: null })
  expect(rows.receipts).toEqual([{ source_event_id: f.id + ':' + f.proof().lease_token, result_hash: digest(f.proof()), resource_version: '7' }])
})

it('LARK-JOB-RECEIPT-006: a conflicting external completion keeps its original receipt and effects', async () => {
  const f = await fixture({ duringPrepare: (proof, lease) => callbackCommit(proof, lease, true) })
  await f.worker.runOnce()
  const rows = await f.rows()
  expect(f.events).toEqual([expect.objectContaining({ event: 'lease_lost', code: 'JOB_RECEIPT_CONFLICT' })])
  expect(rows.effects).toEqual([expect.objectContaining({ value: 11 })])
  expect(rows.jobs[0]).toMatchObject({ state: 'succeeded', attempts: 1, lease_token: null })
  expect(rows.receipts).toEqual([{ source_event_id: f.id + ':' + f.proof().lease_token, result_hash: digest({ ...f.proof(), result: 'rejected' }), resource_version: '7' }])
})

it('LARK-JOB-RECEIPT-007: existing Jobs keep the default full-candidate digest and null version', async () => {
  const f = await fixture({ legacy: true })
  await f.worker.runOnce()
  const rows = await f.rows()
  expect(rows.effects).toEqual([expect.objectContaining({ value: 7 })])
  expect(rows.jobs[0]).toMatchObject({ state: 'succeeded', lease_token: null })
  expect(rows.receipts).toEqual([{ source_event_id: f.id + ':' + f.proof().lease_token,
    result_hash: digest({ payload: f.payload, prepared: f.prepared() }), resource_version: null }])
})

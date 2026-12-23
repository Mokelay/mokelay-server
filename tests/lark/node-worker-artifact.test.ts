import { spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:net'
import { beforeAll, afterAll, expect, it } from 'vitest'
import { createLarkTestDatabase } from '../helpers/lark-postgres'
import { auditedFetch as fetch, recordLarkEvidence } from '../helpers/lark-evidence'

let db: Awaited<ReturnType<typeof createLarkTestDatabase>>, child: ChildProcess, dir: string, base: string, jobId: string, workerEnv: NodeJS.ProcessEnv
beforeAll(async () => {
  db = await createLarkTestDatabase(); dir = await mkdtemp(join(tmpdir(), 'lark-worker-fixture-'))
  // An explicit infrastructure fixture. This is not published as a business Job.
  const files: Record<string, { kind: string, uuid?: string, value: unknown }> = {
    'apis/fragment/test.json': { kind: 'fragment', uuid: 'auth__worker_probe', value: {
      schemaVersion: 2, module: 'auth', uuid: 'auth__worker_probe', fragment: true, params: ['payload'],
      transaction: { datasource: 'Lark', retries: 0 },
      blocks: [{ uuid: 'starter', nextBlock: null }], response: { probe: { template: '{{params.payload.probe}}' } },
    } },
    'contracts/probe.json': { kind: 'contract', value: { type: 'object', required: ['probe'], additionalProperties: false, properties: { probe: { type: 'boolean', const: true } } } },
    'jobs/probe.json': { kind: 'job', value: { schemaVersion: 1, module: 'auth', kind: 'test.artifact', fragmentUuid: 'auth__worker_probe', inputContract: 'contracts/probe.json', trigger: 'command', retry: { maxAttempts: 2 }, lease: { seconds: 60, renewSeconds: 20 } } },
  }
  const assets = []
  for (const [path, entry] of Object.entries(files)) {
    const bytes = JSON.stringify(entry.value)
    await mkdir(join(dir, path, '..'), { recursive: true }); await writeFile(join(dir, path), bytes)
    assets.push({ path, module: 'auth', kind: entry.kind, uuid: entry.uuid, sha256: createHash('sha256').update(bytes).digest('hex') })
  }
  await writeFile(join(dir, 'manifest.json'), JSON.stringify({ schemaVersion: 1, application: 'lark', releaseId: 'infrastructure-worker-test', status: 'published', assets, http: [] }))
  jobId = randomUUID()
  await db.admin`INSERT INTO feishu_admin.platform_job (public_id,kind,source_event_id,dedupe_key,payload) VALUES (${jobId},'test.artifact',${jobId},${jobId},'{"probe":true}')`
  const listener = createServer()
  await new Promise<void>(done => listener.listen(0, '127.0.0.1', done))
  const port = (listener.address() as { port: number }).port
  await new Promise<void>(done => listener.close(() => done()))
  base = `http://127.0.0.1:${port}`
  workerEnv = { ...process.env, NITRO_HOST: '127.0.0.1', NITRO_PORT: String(port), LARK_RUN_ROLE: 'worker',
    LARK_ASSET_DIR: dir, LARK_WORKER_DATABASE_URL: db.workerUrl }
  child = spawn(process.execPath, ['.output/server/index.mjs'], { env: workerEnv, stdio: 'ignore' })
  for (let i = 0; i < 100; i++) {
    if (child.exitCode !== null) throw new Error('Worker artifact exited before readiness')
    try { if ((await fetch(base + '/health')).ok) return } catch { /* Startup. */ }
    await new Promise(done => setTimeout(done, 100))
  }
  throw new Error('Worker startup timed out')
}, 120_000)
afterAll(async () => {
  if (child && child.exitCode === null) {
    const done = new Promise<void>(resolve => child.once('exit', () => resolve()))
    const timer = setTimeout(() => child.kill('SIGKILL'), 5000)
    child.kill('SIGTERM'); await done; clearTimeout(timer)
  }
  if (db) await db.close(); if (dir) await rm(dir, { recursive: true, force: true })
})

it('LARK-NODE-002: packaged Worker claims a registered fixture, commits its receipt and exposes no business HTTP route', async () => {
  let state: string | undefined
  for (let i = 0; i < 80; i++) {
    state = (await db.admin`SELECT state FROM feishu_admin.platform_job WHERE public_id=${jobId}`)[0]?.state
    if (state === 'succeeded' || state === 'dead') break
    await new Promise(done => setTimeout(done, 100))
  }
  expect(state).toBe('succeeded')
  expect(await db.admin`SELECT * FROM feishu_admin.platform_consumer_receipt WHERE consumer='test.artifact'`).toHaveLength(1)
  recordLarkEvidence('worker', { jobId, state, receipts: await db.admin`SELECT consumer,result_hash,resource_version FROM feishu_admin.platform_consumer_receipt WHERE consumer='test.artifact'` })
  expect((await fetch(base + '/api/lark/5fb67883-9e52-5682-8e2f-3aa275ec8cb1')).status).toBe(503)
})

it('LARK-NODE-003: process death during receipt insertion rolls back, then another process recovers the expired claim', async () => {
  // Only this private test cluster has a pause trigger; no production asset is modified.
  await db.admin.unsafe(`CREATE FUNCTION public.pause_test_receipt() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(5); RETURN NEW; END $$`)
  await db.admin.unsafe(`CREATE TRIGGER test_receipt_pause BEFORE INSERT ON feishu_admin.platform_consumer_receipt FOR EACH ROW EXECUTE FUNCTION public.pause_test_receipt()`)
  const id = randomUUID()
  await db.admin`INSERT INTO feishu_admin.platform_job (public_id,kind,source_event_id,dedupe_key,payload) VALUES (${id},'test.artifact',${id},${id},'{"probe":true}')`
  let paused = false
  for (let i = 0; i < 100; i++) {
    paused = db.dialect === 'mysql'
      // PROCESSLIST.USER temporarily becomes the definer inside a trigger.
      // Performance Schema retains the authenticated connection identity.
      ? (await db.admin`SELECT count(*)::int AS n FROM performance_schema.threads WHERE PROCESSLIST_USER=${decodeURIComponent(new URL(db.workerUrl).username)} AND PROCESSLIST_STATE='User sleep'`)[0]?.n === 1
      : (await db.admin`SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name='mokelay-lark-worker' AND wait_event='PgSleep'`)[0]?.n === 1
    if (paused) break
    await new Promise(done => setTimeout(done, 100))
  }
  const pauseDiagnostic = paused ? undefined : {
    job: await db.admin`SELECT state,last_error_code,attempts FROM feishu_admin.platform_job WHERE public_id=${id}`,
    threads: db.dialect === 'mysql' ? await db.admin`SELECT PROCESSLIST_STATE,PROCESSLIST_COMMAND FROM performance_schema.threads WHERE PROCESSLIST_USER=${decodeURIComponent(new URL(db.workerUrl).username)}` : undefined,
  }
  expect(paused, JSON.stringify(pauseDiagnostic)).toBe(true)
  const exited = new Promise<void>(done => child.once('exit', () => done()))
  child.kill('SIGKILL'); await exited
  await db.admin.unsafe('DROP TRIGGER test_receipt_pause ON feishu_admin.platform_consumer_receipt')
  expect(await db.admin`SELECT public_id FROM feishu_admin.platform_consumer_receipt WHERE source_event_id LIKE ${id + ':%'}`).toHaveLength(0)
  expect((await db.admin`SELECT state,attempts FROM feishu_admin.platform_job WHERE public_id=${id}`)[0]).toEqual({ state: 'running', attempts: 1 })
  await db.admin`UPDATE feishu_admin.platform_job SET lease_until=clock_timestamp()-interval '1 second' WHERE public_id=${id}`
  child = spawn(process.execPath, ['.output/server/index.mjs'], { env: workerEnv, stdio: 'ignore' })
  let recovered: { state?: string, attempts?: number } | undefined
  for (let i = 0; i < 100; i++) {
    recovered = (await db.admin`SELECT state,attempts FROM feishu_admin.platform_job WHERE public_id=${id}`)[0]
    if (recovered?.state === 'succeeded' || child.exitCode !== null) break
    await new Promise(done => setTimeout(done, 100))
  }
  expect(recovered).toEqual({ state: 'succeeded', attempts: 2 })
  const receipts = await db.admin`SELECT consumer,result_hash FROM feishu_admin.platform_consumer_receipt WHERE source_event_id LIKE ${id + ':%'}`
  expect(receipts).toHaveLength(1)
  recordLarkEvidence('worker', { fault: 'SIGKILL during receipt INSERT', id, recovered, receipts })
}, 30000)

it('LARK-NODE-005: invalid packaged releases keep Web and Worker unhealthy and reject requests instead of advertising readiness', async () => {
  const { stopLarkProcess } = await import('../helpers/lark-process')
  for (const role of ['web','worker']) {
    const listener = createServer(); await new Promise<void>(done => listener.listen(0, '127.0.0.1', done)); const port = (listener.address() as { port: number }).port
    await new Promise<void>(done => listener.close(() => done()))
    const invalid = spawn(process.execPath, ['.output/server/index.mjs'], { env: { ...workerEnv, LARK_RUN_ROLE: role, NITRO_PORT: String(port), LARK_ASSET_DIR: join(dir, 'missing-release') }, stdio: 'ignore' })
    try {
      let response: Response | undefined, body: any
      for (let attempt=0; attempt<100; attempt++) {
        expect(invalid.exitCode).toBeNull()
        try { response=await fetch(`http://127.0.0.1:${port}/health`); body=await response.json(); if(body.state==='failed') break } catch { /* Socket startup only. */ }
        await new Promise(done=>setTimeout(done,100))
      }
      expect(response?.status).toBe(503); expect(body).toEqual({ ok: false, service: 'mokelay-server', state: 'failed' })
      expect((await fetch(`http://127.0.0.1:${port}/api/lark/5fb67883-9e52-5682-8e2f-3aa275ec8cb1`)).status).toBe(503)
      recordLarkEvidence('worker', { role, fault: 'missing release', readiness: body.state, httpStatus: response?.status })
    } finally { await stopLarkProcess(invalid) }
  }
},30000)

import { randomUUID } from 'node:crypto'
import { beforeAll, afterAll, afterEach, describe, expect, it } from 'vitest'
import { assetDigest, loadApplicationRelease } from 'mokelay-server-core/utils/application-release'
import type { OrchestrationHandlerOptions } from 'mokelay-server-core/utils/orchestration-schema'
import { createLarkTestDatabase } from '../helpers/lark-postgres'
import { recordLarkEvidence } from '../helpers/lark-evidence'
import { DslWorker, openWorkerDatabase, workerJobStore, type WorkerDatabase } from '../../server/utils/lark/worker'

let db: Awaited<ReturnType<typeof createLarkTestDatabase>>, sql: WorkerDatabase
beforeAll(async () => {
  db = await createLarkTestDatabase(); sql = await openWorkerDatabase(db.workerUrl, 2)
  if (db.dialect === 'mysql') {
    await db.admin.unsafe('CREATE TABLE lark.worker_identity_effect(effect_key VARCHAR(36) PRIMARY KEY,actor_id BIGINT NULL) ENGINE=InnoDB')
    await db.admin.unsafe('CREATE SQL SECURITY DEFINER VIEW lark_runtime.worker_identity_effect AS SELECT * FROM lark.worker_identity_effect')
    await db.admin.unsafe("GRANT SELECT,INSERT ON lark_runtime.worker_identity_effect TO 'lark_test_worker'@'127.0.0.1'")
  } else {
    await db.admin`CREATE TABLE feishu_admin.worker_identity_effect(effect_key text PRIMARY KEY,actor_id bigint)`
    await db.admin`GRANT SELECT,INSERT ON feishu_admin.worker_identity_effect TO mokelay_worker`
  }
}, 120_000)
afterAll(async () => { if (sql) await sql.end(); if (db) await db.close() })
afterEach(async () => { recordLarkEvidence('database', {
  jobs: await db.admin`SELECT public_id,kind,state,attempts,last_error_code FROM feishu_admin.platform_job ORDER BY id`,
  effects: await db.admin`SELECT * FROM feishu_admin.worker_identity_effect ORDER BY effect_key`,
  receipts: await db.admin`SELECT consumer,result_hash FROM feishu_admin.platform_consumer_receipt ORDER BY id`,
}) })
const e = (path: string) => ({ template: '{{' + path + '}}' })
const eq = (fieldName: string, fieldValue: unknown) => ({ group: false, fieldName, fieldValue, conditionType: 'EQ' })
async function fixture(options: { prepare?: () => Promise<void>, extraPrincipal?: Record<string, unknown>, tenantOverride?: string } = {}) {
  const key = randomUUID(), kind = 'test.' + key
  const [tenant] = await db.admin`INSERT INTO feishu_admin.tenant(code,name) VALUES (${key},'Worker actor fixture') RETURNING id`
  const [member] = await db.admin`INSERT INTO feishu_admin.member(tenant_id,public_id,display_name) VALUES (${tenant!.id},${randomUUID()},'Durable requester') RETURNING id`
  const [account] = await db.admin`INSERT INTO feishu_admin.tenant_account(tenant_id,member_id,status) VALUES (${tenant!.id},${member!.id},'active') RETURNING id`
  const [job] = await db.admin`INSERT INTO feishu_admin.admin_job(tenant_id,kind,requested_by_id,idempotency_key) VALUES (${tenant!.id},'import',${member!.id},${key}) RETURNING public_id`
  const tx = { datasource: 'Lark', retries: 0 }
  const principal = { tenantId: options.tenantOverride ?? e('identity.tenantId'), memberId: e('blocks.account.outputs.data.member_id'), accountId: e('blocks.account.outputs.data.id'), authVersion: e('blocks.account.outputs.data.auth_version'), ...options.extraPrincipal }
  const identity = { schemaVersion: 2, uuid: 'auth__job_identity', module: 'auth', fragment: true, params: ['payload'], transaction: tx,
    blocks: [ { uuid: 'starter', nextBlock: 'job' },
      { uuid: 'job', functionName: 'read', inputs: { datasource: 'Lark', table: 'feishu_admin.admin_job', fields: ['requested_by_id'], conditions: [eq('public_id', e('params.payload.job_id')), eq('tenant_id', e('identity.tenantId'))] }, outputs: ['data'], nextBlock: 'account' },
      { uuid: 'account', functionName: 'read', inputs: { datasource: 'Lark', table: 'feishu_admin.tenant_account', fields: ['id','member_id','auth_version'], conditions: [eq('tenant_id', e('identity.tenantId')),eq('member_id', e('blocks.job.outputs.data.requested_by_id')),eq('status','active')] }, outputs: ['data'], nextBlock: 'active' },
      { uuid: 'active', type: 'controller', functionName: 'if_controller', inputs: { value: { ...e('blocks.account.outputs.data'), processors: ['not_null'] } }, nodes: [{uuid: 'yes', value: true, nextBlock: 'valid'}, {uuid: 'no', value: false, nextBlock: 'revoked'}] },
      { uuid: 'valid', functionName: 'executeFragment', inputs: { fragmentUuid: 'auth__principal', params: { principal } }, outputs: ['result'], nextBlock: null },
      { uuid: 'revoked', functionName: 'executeFragment', inputs: { fragmentUuid: 'auth__principal', params: { principal: null } }, outputs: ['result'], nextBlock: null },
    ], responses: { valid: { principal: e('blocks.valid.outputs.result.principal') }, revoked: { principal: null } } }
  const active = { schemaVersion: 2, uuid: 'auth__principal', module: 'auth', fragment: true, params: [{ key: 'principal' }], blocks: [{ uuid: 'starter', nextBlock: null }], response: { principal: e('params.principal') } }
  const commit = { schemaVersion: 2, uuid: 'auth__job_commit', module: 'auth', fragment: true, params: ['payload','prepared'], transaction: tx,
    blocks: [{ uuid: 'starter', nextBlock: 'effect' }, { uuid: 'effect', functionName: 'create', inputs: { datasource: 'Lark', table: 'feishu_admin.worker_identity_effect', idField: 'effect_key', fields: { effect_key: e('params.payload.key'), actor_id: { ...e('identity.memberId'), processors: [{ processor: 'default_value', param: [null,'missing'] }] } } }, nextBlock: null }], response: { complete: true } }
  const prepare = { schemaVersion: 2, uuid: 'auth__job_prepare', module: 'auth', fragment: true, params: ['payload'],
    blocks: [{ uuid: 'starter', nextBlock: 'provider' }, { uuid: 'provider', functionName: 'providerProbe', inputs: {}, outputs: [], nextBlock: null }], response: { candidate: true } }
  let providerCalls = 0
  const phases: string[] = []
  const runtime: OrchestrationHandlerOptions = {
    resolveCapabilities: (_module, context) => {
      if (context.job?.phase) phases.push(context.job.phase)
      return { blocks: ['read','create','executeFragment','providerProbe'], modules: ['auth'], datasources: { Lark: {
        read: ['feishu_admin.admin_job','feishu_admin.tenant_account','feishu_admin.worker_identity_effect'], write: ['feishu_admin.worker_identity_effect'],
      } } }
    },
    blockDefinitions: { providerProbe: { effect: 'external', allowedOutputs: [], executor: async input => {
      providerCalls++; expect(input.inTransaction).toBe(false); expect(input.execution?.principal?.memberId).toBe(String(member!.id))
      expect(input.execution?.principal?.sessionId).toBeUndefined(); expect(input.execution?.principal?.authLevel).toBeUndefined()
      await options.prepare?.(); return {}
    } } },
  }
  const assets = [
    ...[identity, active, commit, prepare].map(value => ({ path: 'apis/fragment/' + value.uuid + '.json', kind: 'fragment', uuid: value.uuid, value })),
    { path: 'contracts/job.json', kind: 'contract', value: { type: 'object', required: ['job_id','key'], additionalProperties: false, properties: { job_id: { type: 'string', format: 'uuid' }, key: { type: 'string', format: 'uuid' }, memberId: { type: 'string' } } } },
    { path: 'jobs/actor.json', kind: 'job', value: { schemaVersion: 1, module: 'auth', kind, fragmentUuid: commit.uuid, identityFragmentUuid: identity.uuid, prepareFragmentUuid: prepare.uuid, inputContract: 'contracts/job.json', trigger: 'command', retry: { maxAttempts: 3 }, lease: { seconds: 60, renewSeconds: 20 } } },
  ] as { path: string, kind: string, uuid?: string, value: unknown }[]
  const files = Object.fromEntries(assets.map(a => [a.path, JSON.stringify(a.value)]))
  const release = await loadApplicationRelease({ schemaVersion: 1, application: 'actor_test', releaseId: 'actor-v1', status: 'published', http: [], assets: assets.map(({ path, kind, uuid }) => ({ path, kind, uuid, module: 'auth', sha256: assetDigest(files[path]!) })) }, async path => files[path]!, runtime)
  const events: { event: string, code?: string }[] = []
  const worker = new DslWorker(sql, 'identity-worker', async () => release, runtime, event => events.push(event))
  const payload = { job_id: job!.public_id, key, memberId: '999999999' }
  const [queued] = await db.admin`INSERT INTO feishu_admin.platform_job(tenant_id,kind,source_event_id,dedupe_key,payload) VALUES (${tenant!.id},${kind},${key},${key},${db.admin.json(payload)}) RETURNING public_id`
  return { worker, events, key, kind, member, account, id: String(queued!.public_id), providerCalls: () => providerCalls, phases,
    effect: async () => await db.admin`SELECT actor_id FROM feishu_admin.worker_identity_effect WHERE effect_key=${key}` }
}

describe('durable Worker actors on the complete database model', () => {
  it('LARK-JOB-ACTOR-001 resolves the stored requester, ignores injected actor fields and commits receipt with effects', async () => {
    const f = await fixture(); expect(await f.worker.runOnce()).toBe(true)
    expect(f.events[0]?.event).toBe('completed'); expect(f.providerCalls()).toBe(1)
    expect((await f.effect())[0]?.actor_id).toBe(String(f.member!.id)); expect(f.phases).toContain('identity')
    expect(await db.admin`SELECT consumer FROM feishu_admin.platform_consumer_receipt WHERE consumer=${f.kind}`).toHaveLength(1)
    expect(await f.worker.runOnce()).toBe(false)
  })
  it('LARK-JOB-ACTOR-002 revokes actor after preparation, preventing an authorized effect while allowing a terminal domain decision', async () => {
    const f = await fixture({ prepare: async () => { await db.admin`UPDATE feishu_admin.tenant_account SET status='locked' WHERE id=${f.account!.id}` } })
    await f.worker.runOnce(); expect(f.events[0]?.event).toBe('completed'); expect(await f.effect()).toEqual([{ actor_id: null }])
    expect((await db.admin`SELECT state FROM feishu_admin.platform_job WHERE public_id=${f.id}`)[0]?.state).toBe('succeeded')
  })
  it('LARK-JOB-ACTOR-003 discards candidates when the valid account version changed', async () => {
    const f = await fixture({ prepare: async () => { await db.admin`UPDATE feishu_admin.tenant_account SET auth_version=auth_version+1 WHERE id=${f.account!.id}` } })
    await f.worker.runOnce(); expect(f.events[0]).toMatchObject({ event: 'failed', code: 'JOB_ACTOR_CHANGED' }); expect(await f.effect()).toEqual([])
    expect(await db.admin`SELECT consumer FROM feishu_admin.platform_consumer_receipt WHERE consumer=${f.kind}`).toEqual([])
  })
  it('LARK-JOB-ACTOR-004 rejects cross-tenant identity before external preparation', async () => {
    const f = await fixture({ tenantOverride: '999999999' }); await f.worker.runOnce()
    expect(f.events[0]).toMatchObject({ event: 'failed', code: 'RUNTIME_CAPABILITY_DENIED' }); expect(f.providerCalls()).toBe(0); expect(await f.effect()).toEqual([])
  })
  it('LARK-JOB-ACTOR-005 cannot mint Web credentials or MFA claims from a job', async () => {
    const f = await fixture({ extraPrincipal: { authLevel: 'admin_mfa', sessionId: '1' } }); await f.worker.runOnce()
    expect(f.events[0]?.event).toBe('failed'); expect(f.providerCalls()).toBe(0); expect(await f.effect()).toEqual([])
  })
  it('LARK-JOB-ACTOR-006 loses all effects when another Worker reclaims the lease', async () => {
    const f = await fixture({ prepare: async () => {
      await db.admin`UPDATE feishu_admin.platform_job SET lease_until=clock_timestamp()-interval '1 second' WHERE public_id=${f.id}`
      expect(await workerJobStore(sql, 'replacement-worker').claim(f.kind)).toBeTruthy()
    } }); await f.worker.runOnce()
    expect(f.events[0]?.event).toBe('lease_lost'); expect(await f.effect()).toEqual([])
    expect(await db.admin`SELECT consumer FROM feishu_admin.platform_consumer_receipt WHERE consumer=${f.kind}`).toEqual([])
  })
})

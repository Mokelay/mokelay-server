import { basename } from 'node:path'
import { afterEach, beforeEach, expect } from 'vitest'
import { DslWorker } from '../../server/utils/lark/worker'
import { MysqlWorkerDatabase } from '../../server/utils/lark/mysql-worker-database'
import type { realtimeFixture } from './messenger-realtime-fixture'
import { recordLarkEvidence } from './lark-evidence'

// Only HTTP fixtures without their own Worker. Rename is exercised by docs-index
// and the packaged pipeline. The compact and conversion suites control leases.
const suites = new Set(['docs-access', 'docs-acl', 'docs-content-http', 'docs-conversation',
  'docs-grants', 'docs-templates'].map(name => name + '.test.ts'))
const types = new Map(Object.entries({
  docAccessRequest: 'access.request', docAccessDecide: 'access.decide', docGrantUpsert: 'grant.upsert',
  docGrantDelete: 'grant.revoke', docPolicyUpdate: 'resource.policy', docThreadCreate: 'thread.create',
  docThreadState: 'thread.state', docCommentReply: 'comment.reply', docCommentDelete: 'comment.delete',
  docUpdateAppend: 'content', docVersionRestore: 'restore', docVersionCreate: 'metadata', docTemplateUse: 'metadata',
}))
const projectionKinds = ['docs.notify', 'docs.search']

/** Match successful requests to their committed resource events. Drain the real
 * restricted Worker only after all of the caller's own assertions have run. */
export function observeDocsProducers(f: ReturnType<typeof realtimeFixture>) {
  if (!process.env.LARK_DOCS_RELEASE || process.env.LARK_DOCS_PRODUCERS !== '1'
      || !suites.has(basename(expect.getState().testPath ?? ''))) return
  const requests = new Map<string, Set<string>>()
  let watermark: string
  beforeEach(async () => {
    requests.clear()
    const [row] = await f.database.admin`SELECT COALESCE(MAX(id),0) AS high FROM feishu_admin.doc_event`
    watermark = String(row!.high)
  })

  afterEach(async () => {
    if (!requests.size) return
    const sql = f.database.admin
    const events = await sql`SELECT e.public_id,e.event_type,e.seq,e.resource_id,r.public_id AS target,
      JSON_UNQUOTE(JSON_EXTRACT(e.payload,'$.action')) AS action
      FROM feishu_admin.doc_event e JOIN feishu_admin.doc_resource r
      ON e.resource_id=r.id AND e.tenant_id=r.tenant_id WHERE e.id>${watermark} ORDER BY e.id`
    const read = () => sql`SELECT j.public_id,j.kind,j.state,j.attempts,j.dedupe_key,j.source_event_id,
      JSON_UNQUOTE(JSON_EXTRACT(j.payload,'$.event_id')) AS payload_event,
      JSON_UNQUOTE(JSON_EXTRACT(j.payload,'$.seq')) AS payload_seq,
      JSON_UNQUOTE(JSON_EXTRACT(j.payload,'$.resource_id')) AS payload_resource,
      receipt.consumer
      FROM feishu_admin.doc_event e JOIN feishu_admin.platform_job j
      ON e.tenant_id=j.tenant_id AND j.source_event_id=e.public_id
      LEFT JOIN feishu_admin.platform_consumer_receipt receipt
      ON receipt.consumer=j.kind AND receipt.source_event_id LIKE CONCAT(j.public_id,':%')
      WHERE e.id>${watermark} AND j.kind IN ('docs.notify','docs.search') ORDER BY e.id,j.kind`
    const queued = await read()
    const jobs = new Map<string, { kind: string, producer: string, source: string }>()
    for (const [producer, targets] of requests) {
      const matched = events.filter(row => targets.has(row.target) && row.event_type === types.get(producer)
        && (row.event_type !== 'metadata' || (row.action === 'docTemplateUse') === (producer === 'docTemplateUse')))
      // Opaque access requests for inaccessible resources deliberately do not
      // create an event. The case also contains a real accepted request.
      expect(matched.length, producer + ' must commit a matching event').toBeGreaterThan(0)
      for (const event of matched) {
        const pair = queued.filter(job => job.source_event_id === event.public_id)
        expect(pair.map(job => job.kind), producer).toEqual(projectionKinds)
        for (const job of pair) {
          expect(job).toMatchObject({ state: 'pending', attempts: 0, consumer: null,
            dedupe_key: [job.kind, event.public_id, event.seq].join(':'),
            payload_event: event.public_id, payload_resource: event.resource_id, payload_seq: event.seq })
          jobs.set(job.public_id, { kind: job.kind, producer, source: event.public_id })
        }
      }
    }

    const db = await MysqlWorkerDatabase.open(f.database.workerUrl)
    const pending = new Set(jobs.keys())
    const worker = new DslWorker(db, 'docs-http-producers', () => f.app.snapshot(), f.app.runtime, event => {
      if (!event.jobId || !pending.has(event.jobId)) return
      recordLarkEvidence('worker', event)
      if (event.event === 'completed' && event.kind === jobs.get(event.jobId)?.kind
          && event.releaseId === process.env.LARK_DOCS_RELEASE) pending.delete(event.jobId)
    })
    try {
      // Full release, including any scheduled jobs selected by the Worker.
      for (let budget = queued.length + 48; pending.size && budget > 0; budget--) {
        if (!await worker.runOnce()) break
      }
      expect(pending.size, 'Pending projection jobs after Worker drain').toBe(0)
    } finally {
      await worker.stop()
      await db.end()
    }

    const finished = await read()
    for (const [id, { kind, producer, source }] of jobs) {
      const rows = finished.filter(row => row.public_id === id)
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({ kind, source_event_id: source, consumer: kind, state: 'succeeded', attempts: 1 })
      recordLarkEvidence('database', { producer, jobKind: kind, jobs: rows })
    }
  }, 90000)

  return (operation: string, input: Record<string, unknown>, data: unknown) => {
    if (!types.has(operation)) return
    const resource = operation === 'docTemplateUse' ? (data as { id: string }).id : input.resource_id
    if (typeof resource !== 'string') throw new Error('Missing source resource for ' + operation)
    if (!requests.has(operation)) requests.set(operation, new Set())
    requests.get(operation)!.add(resource)
  }
}


import { expect } from 'vitest'
import type { createLarkMysqlTestDatabase } from './lark-mysql'
import { assertLarkApiData,recordLarkEvidence } from './lark-evidence'

type Database = Awaited<ReturnType<typeof createLarkMysqlTestDatabase>>
type Kind = 'calendar.card_delivery' | 'tasks.card_delivery' | 'tasks.subscription'

/** Match the exact successful second claim to a committed SQL receipt. A retry
 * endpoint that merely replays a sent delivery cannot satisfy this proof. */
export async function assertDeliveryRetry(db:Database, kind:Kind, sourceId:string, completed:unknown) {
  const jobs=await db.admin`SELECT j.public_id,j.state,j.attempts,r.consumer,r.resource_version,
      JSON_UNQUOTE(JSON_EXTRACT(j.payload,'$.generation')) AS generation
    FROM feishu_admin.platform_job j LEFT JOIN feishu_admin.platform_consumer_receipt r
      ON r.consumer=j.kind AND r.source_event_id LIKE CONCAT(j.public_id,':%')
    WHERE j.kind=${kind} AND j.source_event_id=${sourceId} AND j.state IN ('dead','succeeded') ORDER BY j.id`
  expect(jobs).toHaveLength(6)
  const previous=jobs[0]!, retry=jobs[5]!
  expect(new Set(jobs.slice(0,5).map(row=>row.public_id))).toEqual(new Set([previous.public_id]))
  expect(previous.public_id).not.toEqual(retry.public_id)
  expect(completed).toMatchObject({event:'completed',kind,jobId:retry.public_id})
  expect(previous.generation).toMatch(/^[1-9]\d*$/)
  expect(retry.generation).toMatch(/^[1-9]\d*$/)
  assertLarkApiData('deliveryRetry','Each failed and accepted claim writes a receipt for the appropriate job and resource generation',
    jobs.map(({state,attempts,consumer,resource_version})=>({state,attempts,consumer,resource_version})),
    [...Array(5).fill({state:'dead',attempts:5,consumer:kind,resource_version:previous.generation}),
     {state:'succeeded',attempts:1,consumer:kind,resource_version:retry.generation}])
  recordLarkEvidence('database',{producer:'deliveryRetry',jobKind:kind,jobs})
}

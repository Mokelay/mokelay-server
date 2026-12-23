import type postgres from 'postgres'

export type JobLease = {
  id: string; public_id: string; tenant_id: string | null; kind: string
  source_event_id: string; dedupe_key: string; payload: Record<string, unknown>
  attempts: number; retry_base_attempts: number; max_attempts: number; lease_owner: string; lease_token: string; lease_until: Date | string
}
export class JobLeaseError extends Error {
  constructor(readonly code: 'JOB_LEASE_LOST' | 'JOB_RECEIPT_CONFLICT') { super(code) }
}
export type JobDisposition = { state: 'success' } | { state: 'retry', code: string, delaySeconds: number }
export type JobCompletionPolicy<T> = { disposition: (result: T) => JobDisposition, maxAttempts: number, maxAgeSeconds?: number }

/** Infrastructure only. Domain effects are supplied by the registered DSL command. */
export class PersistentJobStore {
  constructor(private readonly sql: postgres.Sql, private readonly owner: string) {
    if (!owner || owner.length > 100) throw new Error('Worker owner must contain 1–100 characters')
  }

  private async scope(tx: postgres.TransactionSql, tenantId?: string | null) {
    if (tenantId && !/^[1-9]\d*$/.test(tenantId)) throw new Error('Invalid trusted job tenant ID')
    await tx`SELECT set_config('app.worker_scope','1',true), set_config('app.tenant_id',${tenantId ?? ''},true),
      set_config('app.member_id','',true), set_config('app.member_public_id','',true),
      set_config('app.account_id','',true), set_config('app.session_id','',true),
      set_config('app.operator_scope','',true), set_config('app.auth_flow_scope','',true), set_config('app.service_scope','',true), set_config('app.staff_scope','',true)`
  }

  /** Shared database time and the durable unique key elect one producer across
   * processes and restarts. Missed buckets coalesce into the current scan. */
  async enqueueScheduled(kind: string, intervalSeconds: number, maxAttempts: number): Promise<boolean> {
    if (!/^[a-z][a-z0-9_.-]{0,63}$/.test(kind) || !Number.isInteger(intervalSeconds) || intervalSeconds < 1 || intervalSeconds > 86400
      || !Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 100) throw new Error('Invalid scheduled job policy')
    return await this.sql.begin(async tx => {
      await this.scope(tx)
      const rows = await tx`WITH bucket AS (SELECT 'scan:' || ${intervalSeconds}::text || ':' || floor(extract(epoch FROM clock_timestamp())/${intervalSeconds})::bigint::text AS key)
        INSERT INTO feishu_admin.platform_job(kind,source_event_id,dedupe_key,payload,max_attempts)
        SELECT ${kind},key,key,'{}'::jsonb,${maxAttempts} FROM bucket
        ON CONFLICT (kind,dedupe_key) DO NOTHING RETURNING id`
      return rows.length === 1
    })
  }

  async claim(kind: string, leaseSeconds = 60, maxAttempts = 100): Promise<JobLease | null> {
    if (!/^[a-z][a-z0-9_.-]{0,63}$/.test(kind) || !Number.isInteger(leaseSeconds) || leaseSeconds < 1 || leaseSeconds > 3600) throw new Error('Invalid registered job policy')
    if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 100) throw new Error('Invalid attempt limit')
    return await this.sql.begin(async tx => {
      await this.scope(tx)
      const rows = await tx<JobLease[]>`
        WITH candidate AS (
          SELECT id FROM feishu_admin.platform_job
          WHERE kind=${kind} AND (attempts-retry_base_attempts)<LEAST(max_attempts,${maxAttempts})
            AND ((state='pending' AND available_at<=clock_timestamp()) OR (state='running' AND lease_until<clock_timestamp()))
          ORDER BY available_at,id FOR UPDATE SKIP LOCKED LIMIT 1
        ) UPDATE feishu_admin.platform_job j
        SET state='running',lease_owner=${this.owner},lease_token=gen_random_uuid(),
          lease_until=clock_timestamp()+${leaseSeconds}*interval '1 second', attempts=j.attempts+1,
          updated_at=clock_timestamp(),row_version=j.row_version+1
        FROM candidate c WHERE j.id=c.id RETURNING j.*`
      return rows[0] ?? null
    })
  }

  async renew(lease: JobLease, leaseSeconds = 60): Promise<boolean> {
    if (!Number.isInteger(leaseSeconds) || leaseSeconds < 1 || leaseSeconds > 3600) throw new Error('Invalid lease duration')
    return await this.sql.begin(async tx => {
      await this.scope(tx)
      const rows = await tx`UPDATE feishu_admin.platform_job
        SET lease_until=clock_timestamp()+${leaseSeconds}*interval '1 second',updated_at=clock_timestamp(),row_version=row_version+1
        WHERE public_id=${lease.public_id} AND kind=${lease.kind} AND state='running'
          AND lease_owner=${this.owner} AND lease_token=${lease.lease_token} AND lease_until>clock_timestamp()
        RETURNING id`
      return rows.length === 1
    })
  }

  /** Commit only the explicitly registered reservation. Business locks precede
   * the live lease fence; no completion receipt or terminal state is produced. */
  async reserve<T>(lease: JobLease, effect: (tx: postgres.TransactionSql) => Promise<T>): Promise<T> {
    return await this.sql.begin(async tx => {
      await this.scope(tx, lease.tenant_id)
      const result = await effect(tx)
      await this.scope(tx, lease.tenant_id)
      const [active] = await tx`SELECT id FROM feishu_admin.platform_job
        WHERE public_id=${lease.public_id} AND kind=${lease.kind} AND state='running'
          AND lease_owner=${this.owner} AND lease_token=${lease.lease_token} AND lease_until>clock_timestamp()
        FOR UPDATE`
      if (!active) throw new JobLeaseError('JOB_LEASE_LOST')
      // A lock wait must not turn a lease which expired during the wait into a
      // valid reservation. The check is made again after acquiring the lock.
      const [live] = await tx`SELECT id FROM feishu_admin.platform_job
        WHERE id=${active.id} AND lease_until>clock_timestamp()`
      if (!live) throw new JobLeaseError('JOB_LEASE_LOST')
      return result
    }) as T
  }

  /** Business locks are acquired by effect first; job/receipt locks come last. */
  async complete<T>(lease: JobLease, resultHash: string, effect: (tx: postgres.TransactionSql) => Promise<T>, resourceVersion?: string, policy?: JobCompletionPolicy<T>) {
    if (!/^[a-f0-9]{64}$/.test(resultHash)) throw new Error('Completion requires a SHA-256 result hash')
    const receiptId = `${lease.public_id}:${lease.lease_token}`
    try { return await this.sql.begin(async tx => {
      await this.scope(tx, lease.tenant_id)
      // This nonlocking replay read precedes checking the cleared active token.
      const [receipt] = await tx`SELECT result_hash FROM feishu_admin.platform_consumer_receipt
        WHERE consumer=${lease.kind} AND source_event_id=${receiptId}`
      if (receipt) {
        if (receipt.result_hash !== resultHash) throw new JobLeaseError('JOB_RECEIPT_CONFLICT')
        return { replayed: true as const }
      }
      const result = await effect(tx)
      // Routing changes only business execution scope, never lease ownership.
      await this.scope(tx, lease.tenant_id)
      const disposition = policy?.disposition(result) ?? { state: 'success' as const }
      if (!['success', 'retry'].includes(disposition.state) || (disposition.state === 'retry' && (!/^[A-Z][A-Z0-9_]{0,99}$/.test(disposition.code) || !Number.isInteger(disposition.delaySeconds) || disposition.delaySeconds < 0 || disposition.delaySeconds > 3600))) throw new Error('Invalid Job result disposition')
      if (policy && (!Number.isInteger(policy.maxAttempts) || policy.maxAttempts < 1 || policy.maxAttempts > 100 || (policy.maxAgeSeconds !== undefined && (!Number.isInteger(policy.maxAgeSeconds) || policy.maxAgeSeconds < 1)))) throw new Error('Invalid Job completion policy')
      const [active] = await tx`SELECT id FROM feishu_admin.platform_job
        WHERE public_id=${lease.public_id} AND kind=${lease.kind} AND state='running'
          AND lease_owner=${this.owner} AND lease_token=${lease.lease_token} AND lease_until>clock_timestamp()
        FOR UPDATE`
      if (!active) throw new JobLeaseError('JOB_LEASE_LOST')
      await tx`INSERT INTO feishu_admin.platform_consumer_receipt (consumer,source_event_id,result_hash,resource_version)
        VALUES(${lease.kind},${receiptId},${resultHash},${resourceVersion ?? null})`
      const completed = disposition.state === 'retry' ? await tx`UPDATE feishu_admin.platform_job
        SET state=CASE WHEN (attempts-retry_base_attempts)>=LEAST(max_attempts,${policy!.maxAttempts}) OR (${policy!.maxAgeSeconds ?? null}::int IS NOT NULL AND COALESCE(retry_window_started_at,created_at)+${policy!.maxAgeSeconds ?? 0}*interval '1 second'<=clock_timestamp()) THEN 'dead' ELSE 'pending' END,
          available_at=clock_timestamp()+${disposition.delaySeconds}*interval '1 second',
          finished_at=CASE WHEN (attempts-retry_base_attempts)>=LEAST(max_attempts,${policy!.maxAttempts}) OR (${policy!.maxAgeSeconds ?? null}::int IS NOT NULL AND COALESCE(retry_window_started_at,created_at)+${policy!.maxAgeSeconds ?? 0}*interval '1 second'<=clock_timestamp()) THEN clock_timestamp() ELSE NULL END,
          lease_owner=NULL,lease_token=NULL,lease_until=NULL,updated_at=clock_timestamp(),row_version=row_version+1,last_error_code=${disposition.code}
        WHERE id=${active.id} AND lease_token=${lease.lease_token} AND lease_until>clock_timestamp() RETURNING id,state`
        : await tx`UPDATE feishu_admin.platform_job
        SET state='succeeded',finished_at=clock_timestamp(),lease_owner=NULL,lease_token=NULL,lease_until=NULL,
          updated_at=clock_timestamp(),row_version=row_version+1,last_error_code=NULL
        WHERE id=${active.id} AND lease_token=${lease.lease_token} AND lease_until>clock_timestamp() RETURNING id,state`
      if (!completed.length) throw new JobLeaseError('JOB_LEASE_LOST')
      return { replayed: false as const, result, state: completed[0]!.state as string }
    }) } catch (error) {
      if (!(error instanceof JobLeaseError) || error.code !== 'JOB_LEASE_LOST') throw error
      // A concurrent completion may have won after our nonlocking receipt read.
      // The rejected effect has rolled back before looking up the durable receipt.
      const receipt = await this.sql.begin(async tx => {
        await this.scope(tx)
        return (await tx`SELECT result_hash FROM feishu_admin.platform_consumer_receipt
          WHERE consumer=${lease.kind} AND source_event_id=${receiptId}`)[0]
      })
      if (!receipt) throw error
      if (receipt.result_hash !== resultHash) throw new JobLeaseError('JOB_RECEIPT_CONFLICT')
      return { replayed: true as const }
    }
  }

  async fail(lease: JobLease, code: string, delaySeconds: number, maxAgeSeconds?: number, maxAttempts = 100): Promise<boolean> {
    if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 100) throw new Error('Invalid attempt limit')
    if (!/^[A-Z][A-Z0-9_]{0,99}$/.test(code) || !Number.isInteger(delaySeconds) || delaySeconds < 0 || delaySeconds > 86400
      || (maxAgeSeconds !== undefined && (!Number.isInteger(maxAgeSeconds) || maxAgeSeconds < 1))) throw new Error('Invalid retry policy')
    return await this.sql.begin(async tx => {
      await this.scope(tx)
      const rows = await tx`UPDATE feishu_admin.platform_job SET
        state=CASE WHEN (attempts-retry_base_attempts)>=LEAST(max_attempts,${maxAttempts}) OR (${maxAgeSeconds ?? null}::int IS NOT NULL AND COALESCE(retry_window_started_at,created_at)+${maxAgeSeconds ?? null}*interval '1 second'<=clock_timestamp()) THEN 'dead' ELSE 'pending' END,
        available_at=clock_timestamp()+${delaySeconds}*interval '1 second',last_error_code=${code},
        lease_owner=NULL,lease_token=NULL,lease_until=NULL,updated_at=clock_timestamp(),row_version=row_version+1
        WHERE public_id=${lease.public_id} AND kind=${lease.kind} AND state='running'
          AND lease_owner=${this.owner} AND lease_token=${lease.lease_token} AND lease_until>clock_timestamp() RETURNING id`
      return rows.length === 1
    })
  }

  async expireExhausted(kind: string, maxAgeSeconds?: number, maxAttempts = 100): Promise<number> {
    if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 100) throw new Error('Invalid attempt limit')
    if (!/^[a-z][a-z0-9_.-]{0,63}$/.test(kind) || (maxAgeSeconds !== undefined && (!Number.isInteger(maxAgeSeconds) || maxAgeSeconds < 1))) throw new Error('Invalid registered job policy')
    return await this.sql.begin(async tx => {
      await this.scope(tx)
      const rows = await tx`UPDATE feishu_admin.platform_job SET state='dead',last_error_code='JOB_RETRIES_EXHAUSTED',
        lease_owner=NULL,lease_token=NULL,lease_until=NULL,updated_at=clock_timestamp(),row_version=row_version+1
        WHERE kind=${kind} AND (state='pending' OR (state='running' AND lease_until<clock_timestamp()))
          AND ((attempts-retry_base_attempts)>=LEAST(max_attempts,${maxAttempts}) OR (${maxAgeSeconds ?? null}::int IS NOT NULL AND COALESCE(retry_window_started_at,created_at)+${maxAgeSeconds ?? null}*interval '1 second'<=clock_timestamp())) RETURNING id`
      return rows.length
    })
  }
}

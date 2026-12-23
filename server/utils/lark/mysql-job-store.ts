import { randomInt, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { JobLeaseError, type JobLease, type JobCompletionPolicy } from './job-store'
import { MysqlWorkerDatabase, type MysqlWorkerTransaction } from './mysql-worker-database'

/** MySQL lease infrastructure; all domain effects still execute JSON Fragments. */
export class MysqlPersistentJobStore {
  constructor(private readonly db: MysqlWorkerDatabase, private readonly owner: string) {
    if (!owner || owner.length > 100) throw new Error('Worker owner must contain 1–100 characters')
  }
  private async transaction<T>(run: (tx: MysqlWorkerTransaction) => Promise<T>, tenantId?: string | null) {
    if (tenantId && !/^[1-9]\d*$/.test(tenantId)) throw new Error('Invalid trusted job tenant ID')
    return await this.db.transaction(async tx => {
      await tx.query('SET @mokelay_app_worker_scope=\'1\',@mokelay_app_tenant_id=?', [tenantId ?? ''])
      return await run(tx)
    })
  }
  /** Queue bookkeeping contains SQL only. Retry the complete rolled-back
   * transaction, never a caller's reserve/complete effect or provider request. */
  private async queueTransaction<T>(run: (tx: MysqlWorkerTransaction) => Promise<T>) {
    for (let attempt = 0; ; attempt++) {
      try { return await this.transaction(run) }
      catch (error) {
        if ((error as { code?: string }).code !== 'ER_LOCK_DEADLOCK' || attempt >= 2) throw error
        await delay(randomInt(1, 11) * (attempt + 1))
      }
    }
  }
  private policy(kind: string, maxAttempts: number) {
    if (!/^[a-z][a-z0-9_.-]{0,63}$/.test(kind) || !Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 100) throw new Error('Invalid registered job policy')
  }
  private duration(value: number, min: number, max: number) {
    if (!Number.isInteger(value) || value < min || value > max) throw new Error('Invalid Job duration')
  }
  async enqueueScheduled(kind: string, intervalSeconds: number, maxAttempts: number) {
    this.policy(kind, maxAttempts); this.duration(intervalSeconds, 1, 86400)
    return await this.queueTransaction(async tx => {
      const { rows } = await tx.query<{ bucket: string }>("SELECT CONCAT('scan:',?,':',FLOOR(UNIX_TIMESTAMP(CURRENT_TIMESTAMP(6))/?)) AS bucket", [intervalSeconds, intervalSeconds])
      try {
        await tx.query("INSERT INTO platform_job(kind,source_event_id,dedupe_key,payload,max_attempts) VALUES(?,?,?,JSON_OBJECT(),?)", [kind, rows[0]!.bucket, rows[0]!.bucket, maxAttempts])
        return true
      } catch (error) {
        if ((error as { code?: string }).code !== 'ER_DUP_ENTRY') throw error
        // The duplicate insert already holds a shared unique-key lock until
        // commit. This read only verifies the intended conflict target;
        // upgrading every scheduler to an exclusive lock would deadlock them.
        const { rows: existing } = await tx.query('SELECT id FROM platform_job WHERE kind=? AND dedupe_key=?', [kind, rows[0]!.bucket])
        if (!existing.length) throw error
        return false
      }
    })
  }
  async claim(kind: string, leaseSeconds = 60, maxAttempts = 100): Promise<JobLease | null> {
    this.policy(kind, maxAttempts); this.duration(leaseSeconds, 1, 3600)
    return await this.queueTransaction(async tx => {
      const eligible = "kind=? AND (attempts-retry_base_attempts)<LEAST(max_attempts,?) AND ((state='pending' AND available_at<=CURRENT_TIMESTAMP(6)) OR (state='running' AND lease_until<CURRENT_TIMESTAMP(6)))"
      // A filesort over a guarded view can lock every candidate before LIMIT.
      // Read a bounded queue window first, then lock/revalidate each primary key.
      const { rows } = await tx.query('SELECT id FROM platform_job WHERE ' + eligible + ' ORDER BY available_at,id LIMIT 100', [kind, maxAttempts])
      for (const candidate of rows) {
        const { rows: locked } = await tx.query('SELECT id FROM platform_job WHERE id=? AND ' + eligible + ' FOR UPDATE SKIP LOCKED', [candidate.id, kind, maxAttempts])
        if (!locked[0]) continue
        await tx.query("UPDATE platform_job SET state='running',lease_owner=?,lease_token=?,lease_until=CURRENT_TIMESTAMP(6)+INTERVAL ? SECOND,attempts=attempts+1,updated_at=CURRENT_TIMESTAMP(6),row_version=row_version+1 WHERE id=?", [this.owner, randomUUID(), leaseSeconds, candidate.id])
        return (await tx.query<JobLease>('SELECT * FROM platform_job WHERE id=?', [candidate.id])).rows[0]!
      }
      return null
    })
  }
  async renew(lease: JobLease, leaseSeconds = 60) {
    this.duration(leaseSeconds, 1, 3600)
    return await this.transaction(async tx => {
      try { await this.fence(tx, lease) } catch (error) { if (error instanceof JobLeaseError && error.code === 'JOB_LEASE_LOST') return false; throw error }
      const result = await tx.query("UPDATE platform_job SET lease_until=CURRENT_TIMESTAMP(6)+INTERVAL ? SECOND,updated_at=CURRENT_TIMESTAMP(6),row_version=row_version+1 WHERE public_id=? AND kind=? AND state='running' AND lease_owner=? AND lease_token=? AND lease_until>CURRENT_TIMESTAMP(6)", [leaseSeconds, lease.public_id, lease.kind, this.owner, lease.lease_token])
      return result.affectedRows === 1
    })
  }
  private async fence(tx: MysqlWorkerTransaction, lease: JobLease) {
    // A host-approved child Job may execute in an owning tenant. Its lease and
    // receipt still belong to the original queue tenant, restored on this same
    // connection before checking the live token and committing any effects.
    await tx.query("SET @mokelay_app_worker_scope='1',@mokelay_app_tenant_id=?,@mokelay_app_member_id='',@mokelay_app_member_public_id='',@mokelay_app_account_id='',@mokelay_app_session_id=''", [lease.tenant_id ?? ''])
    const { rows } = await tx.query("SELECT id FROM platform_job WHERE public_id=? AND kind=? AND state='running' AND lease_owner=? AND lease_token=? AND lease_until>CURRENT_TIMESTAMP(6) FOR UPDATE", [lease.public_id, lease.kind, this.owner, lease.lease_token])
    if (!rows[0]) throw new JobLeaseError('JOB_LEASE_LOST')
    // CURRENT_TIMESTAMP is statement-scoped: check again after a lock wait.
    const { rows: live } = await tx.query('SELECT id FROM platform_job WHERE id=? AND lease_until>CURRENT_TIMESTAMP(6)', [rows[0].id])
    if (!live[0]) throw new JobLeaseError('JOB_LEASE_LOST')
    return rows[0].id
  }
  async reserve<T>(lease: JobLease, effect: (tx: MysqlWorkerTransaction) => Promise<T>): Promise<T> {
    return await this.transaction(async tx => { const result = await effect(tx); await this.fence(tx, lease); return result }, lease.tenant_id)
  }
  async complete<T>(lease: JobLease, resultHash: string, effect: (tx: MysqlWorkerTransaction) => Promise<T>, resourceVersion?: string, policy?: JobCompletionPolicy<T>) {
    if (!/^[a-f0-9]{64}$/.test(resultHash)) throw new Error('Completion requires a SHA-256 result hash')
    const receiptId = `${lease.public_id}:${lease.lease_token}`
    const receipt = async (tx: MysqlWorkerTransaction) => (await tx.query<{ result_hash: string }>('SELECT result_hash FROM platform_consumer_receipt WHERE consumer=? AND source_event_id=?', [lease.kind, receiptId])).rows[0]
    try { return await this.transaction(async tx => {
      const previous = await receipt(tx)
      if (previous) { if (previous.result_hash !== resultHash) throw new JobLeaseError('JOB_RECEIPT_CONFLICT'); return { replayed: true as const } }
      const result = await effect(tx)
      const disposition = policy?.disposition(result) ?? { state: 'success' as const }
      if (!['success','retry'].includes(disposition.state)) throw new Error('Invalid Job disposition')
      if (policy) { this.policy(lease.kind, policy.maxAttempts); if (policy.maxAgeSeconds !== undefined) this.duration(policy.maxAgeSeconds, 1, Number.MAX_SAFE_INTEGER) }
      if (disposition.state === 'retry') {
        if (!policy || !/^[A-Z][A-Z0-9_]{0,99}$/.test(disposition.code)) throw new Error('Invalid Job retry disposition')
        this.duration(disposition.delaySeconds, 0, 3600)
      }
      const id = await this.fence(tx, lease)
      await tx.query('INSERT INTO platform_consumer_receipt(consumer,source_event_id,result_hash,resource_version) VALUES(?,?,?,?)', [lease.kind, receiptId, resultHash, resourceVersion ?? null])
      let affected: number | undefined
      if (disposition.state === 'retry') {
        const exhausted = '(attempts-retry_base_attempts)>=LEAST(max_attempts,?) OR (? IS NOT NULL AND COALESCE(retry_window_started_at,created_at)+INTERVAL ? SECOND<=CURRENT_TIMESTAMP(6))'
        const limits = [policy!.maxAttempts, policy!.maxAgeSeconds ?? null, policy!.maxAgeSeconds ?? 0]
        const update = await tx.query(`UPDATE platform_job SET state=CASE WHEN ${exhausted} THEN 'dead' ELSE 'pending' END,available_at=CURRENT_TIMESTAMP(6)+INTERVAL ? SECOND,finished_at=CASE WHEN ${exhausted} THEN CURRENT_TIMESTAMP(6) ELSE NULL END,lease_owner=NULL,lease_token=NULL,lease_until=NULL,updated_at=CURRENT_TIMESTAMP(6),row_version=row_version+1,last_error_code=? WHERE id=? AND lease_token=? AND lease_until>CURRENT_TIMESTAMP(6)`, [...limits, disposition.delaySeconds, ...limits, disposition.code, id, lease.lease_token])
        affected = update.affectedRows
      } else {
        affected = (await tx.query("UPDATE platform_job SET state='succeeded',finished_at=CURRENT_TIMESTAMP(6),lease_owner=NULL,lease_token=NULL,lease_until=NULL,updated_at=CURRENT_TIMESTAMP(6),row_version=row_version+1,last_error_code=NULL WHERE id=? AND lease_token=? AND lease_until>CURRENT_TIMESTAMP(6)", [id, lease.lease_token])).affectedRows
      }
      if (affected !== 1) throw new JobLeaseError('JOB_LEASE_LOST')
      const { rows } = await tx.query<{ state: string }>('SELECT state FROM platform_job WHERE id=?', [id])
      return { replayed: false as const, result, state: rows[0]!.state }
    }, lease.tenant_id) } catch (error) {
      if (!(error instanceof JobLeaseError) || error.code !== 'JOB_LEASE_LOST') throw error
      const previous = await this.transaction(receipt)
      if (!previous) throw error
      if (previous.result_hash !== resultHash) throw new JobLeaseError('JOB_RECEIPT_CONFLICT')
      return { replayed: true as const }
    }
  }
  async fail(lease: JobLease, code: string, delaySeconds: number, maxAgeSeconds?: number, maxAttempts = 100) {
    this.policy(lease.kind, maxAttempts); this.duration(delaySeconds, 0, 86400)
    if (!/^[A-Z][A-Z0-9_]{0,99}$/.test(code)) throw new Error('Invalid Job error code')
    if (maxAgeSeconds !== undefined) this.duration(maxAgeSeconds, 1, Number.MAX_SAFE_INTEGER)
    return await this.transaction(async tx => {
      try { await this.fence(tx, lease) } catch (error) { if (error instanceof JobLeaseError && error.code === 'JOB_LEASE_LOST') return false; throw error }
      const { affectedRows } = await tx.query("UPDATE platform_job SET state=CASE WHEN (attempts-retry_base_attempts)>=LEAST(max_attempts,?) OR (? IS NOT NULL AND COALESCE(retry_window_started_at,created_at)+INTERVAL ? SECOND<=CURRENT_TIMESTAMP(6)) THEN 'dead' ELSE 'pending' END,available_at=CURRENT_TIMESTAMP(6)+INTERVAL ? SECOND,last_error_code=?,lease_owner=NULL,lease_token=NULL,lease_until=NULL,updated_at=CURRENT_TIMESTAMP(6),row_version=row_version+1 WHERE public_id=? AND kind=? AND state='running' AND lease_owner=? AND lease_token=? AND lease_until>CURRENT_TIMESTAMP(6)", [maxAttempts,maxAgeSeconds??null,maxAgeSeconds??0,delaySeconds,code,lease.public_id,lease.kind,this.owner,lease.lease_token])
      return affectedRows === 1
    })
  }
  async expireExhausted(kind: string, maxAgeSeconds?: number, maxAttempts = 100) {
    this.policy(kind, maxAttempts)
    if (maxAgeSeconds !== undefined) this.duration(maxAgeSeconds, 1, Number.MAX_SAFE_INTEGER)
    return await this.queueTransaction(async tx => (await tx.query("UPDATE platform_job SET state='dead',last_error_code='JOB_RETRIES_EXHAUSTED',lease_owner=NULL,lease_token=NULL,lease_until=NULL,updated_at=CURRENT_TIMESTAMP(6),row_version=row_version+1 WHERE kind=? AND (state='pending' OR (state='running' AND lease_until<CURRENT_TIMESTAMP(6))) AND ((attempts-retry_base_attempts)>=LEAST(max_attempts,?) OR (? IS NOT NULL AND COALESCE(retry_window_started_at,created_at)+INTERVAL ? SECOND<=CURRENT_TIMESTAMP(6)))", [kind,maxAttempts,maxAgeSeconds??null,maxAgeSeconds??0])).affectedRows ?? 0)
  }
}

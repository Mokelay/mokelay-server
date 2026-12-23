import { expect } from 'vitest'
import type { authService } from './lark-auth'
import { assertLarkApiData } from './lark-evidence'

/** Verify an HTTP producer's durable command and its actual Worker-owned rows. */
export async function assertContactIndexProduction(service: Awaited<ReturnType<typeof authService>>, operationId: string, accountPublicId: string, runWorker: () => Promise<boolean>) {
  const db = service.db.admin
  const [account] = await db`SELECT id,tenant_id,member_id FROM feishu_admin.tenant_account WHERE public_id=${accountPublicId}`
  expect(account).toBeDefined()
  const jobs = (await db`SELECT public_id,tenant_id,payload FROM feishu_admin.platform_job WHERE kind='contacts.channel_sync'`)
    .filter(row => row.payload.account_id === account!.id)
  expect(jobs).toHaveLength(1)
  assertLarkApiData(operationId, 'The committed binding owns one tenant-scoped channel-sync command with no credential material',
    jobs.map(row => ({tenant_id: row.tenant_id, payload: row.payload})), [{tenant_id: account!.tenant_id, payload: {account_id: account!.id}}])
  for (let attempt=0; attempt<20; attempt++) {
    const [job] = await db`SELECT state FROM feishu_admin.platform_job WHERE public_id=${jobs[0]!.public_id}`
    if (job!.state === 'succeeded') break
    expect(job!.state).not.toBe('dead')
    expect(await runWorker()).toBe(true)
  }
  assertLarkApiData(operationId, 'The persisted Job reaches success after the real Worker commits',
    await db`SELECT state FROM feishu_admin.platform_job WHERE public_id=${jobs[0]!.public_id}`, [{state:'succeeded'}])
  const bindings = await db`SELECT i.kind,i.normalized_hmac,b.verified_at FROM feishu_admin.tenant_account_identifier b JOIN feishu_admin.login_identifier i ON i.id=b.identifier_id WHERE b.tenant_id=${account!.tenant_id} AND b.tenant_account_id=${account!.id} AND b.revoked_at IS NULL AND i.status='active' ORDER BY i.kind`
  expect(bindings.length).toBeGreaterThan(0)
  assertLarkApiData(operationId, 'Contact index exactly matches current verified Auth bindings, proof timestamps and owning member',
    await db`SELECT tenant_id,member_id,kind,lookup_hmac,verified_at,revoked_at,row_version FROM feishu_admin.ct_verified_channel WHERE tenant_id=${account!.tenant_id} AND member_id=${account!.member_id} ORDER BY kind`,
    bindings.map(row => ({tenant_id:account!.tenant_id,member_id:account!.member_id,kind:row.kind,lookup_hmac:Buffer.from(row.normalized_hmac,'base64url').toString('hex'),verified_at:row.verified_at,revoked_at:null,row_version:'1'})))
}

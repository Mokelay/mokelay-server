import { assertContactIndexProduction } from '../helpers/lark-contact-index'
import { openWorkerDatabase, workerJobStore, type WorkerDatabase } from '../../server/utils/lark/worker'
import { MysqlWorkerDatabase, MysqlWorkerTransaction } from '../../server/utils/lark/mysql-worker-database'
import { roleProbe, expectRoleDenied } from '../helpers/lark-role-probe'
import { createCipheriv, createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { resolve } from 'node:path'
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import postgres from 'postgres'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest'
import { hashPassword, verifyPassword } from 'mokelay-server-core/utils/password'
import { executeDatasourceTransaction } from 'mokelay-server-core/utils/db'
import { authService } from '../helpers/lark-auth'
import { auditedFetch as fetch, recordLarkEvidence } from '../helpers/lark-evidence'
import { DslWorker } from '../../server/utils/lark/worker'
import { PersistentJobStore } from '../../server/utils/lark/job-store'
import { executeOperatorCommand, openOperatorDatabase } from '../../server/utils/lark/operator'
import { startLarkWeb, startLarkWorker, stopLarkProcess } from '../helpers/lark-process'

let service: Awaited<ReturnType<typeof authService>>, routes: Record<string, string>, verifier: string
const lookup = randomBytes(32), identifierKey = randomBytes(32), otpKey = randomBytes(32), saved: Record<string, string | undefined> = {}
const password = 'Recovery original password with sufficient entropy!'
type Case = { target: string; action: string; reviewers: Set<string>; invalidEvidence: Set<string> }
const cases = new Map<string, Case>(), deliveries: any[] = [], vault = new Map<string, { tenant: string, secret: Buffer }>()
let executionChecks = 0, caseMode = 'normal'
const registrations: { key: string, body: Record<string, unknown> }[] = [], workerEvents: { event: string, kind?: string }[] = []
let registerHook: (() => Promise<void>) | undefined
let packaged = false
let operatorSql: WorkerDatabase, operatorUrl: string
const provider = createServer(async (request, response) => {
  try {
    let raw = ''; for await (const chunk of request) raw += chunk
    const body = JSON.parse(raw), path = request.url
    response.setHeader('content-type', 'application/json')
    const reply = (value: unknown, status = 200) => { response.statusCode = status; response.end(JSON.stringify(value)) }
    if (path === '/delivery') { deliveries.push(body); reply({ accepted: true, message_id: randomUUID() }, 202); return }
    if (path === '/password') { reply({ algorithm: 'sha256', prefix: body.prefix, complete: true, catalog_version: 'controlled-test', suffixes: [] }); return }
    if (path === '/vault') {
      const value = vault.get(body.reference)
      if (!value || value.tenant !== body.tenant_id) { reply({}, 403); return }
      reply({ reference: body.reference, tenant_id: value.tenant, secret_base64: value.secret.toString('base64') }); return
    }
    if (request.headers.authorization !== 'Bearer controlled-recovery-case') { reply({}, 401); return }
    if (path === '/register') {
      registrations.push({ key: String(request.headers['idempotency-key']), body })
      if (registerHook) await registerHook()
      if (caseMode === 'unavailable') { reply({}, 503); return }
      reply({ request_id: caseMode === 'wrong_request' ? randomUUID() : body.request_id, case_ref: 'case://' + body.request_id, status: 'registered' }); return
    }
    if (caseMode === 'unavailable') { reply({}, 503); return }
    if (body.operation === 'list') {
      const ids = [...cases].filter(([, value]) => value.reviewers.has(body.staff.subject)).map(([id]) => id)
      const offset = body.cursor ? Number(body.cursor) : 0, end = offset + body.limit
      reply({ issuer: service.db.workforce.issuer, subject: body.staff.subject, request_ids: ids.slice(offset, end), next_cursor: end < ids.length ? String(end) : null, expires_at: new Date(Date.now() + 20000).toISOString() }); return
    }
    const assigned = cases.get(body.request_id)
    if (!assigned || (path === '/case' && !assigned.reviewers.has(body.staff.subject))) { reply({}, 403); return }
    const [record] = await service.db.admin`SELECT * FROM feishu_admin.account_recovery_request WHERE public_id=${body.request_id}`
    const validIds = (body.reviews ?? []).filter((review: any) => assigned.reviewers.has(review.subject) && !assigned.invalidEvidence.has(review.evidence_ref)).map((review: any) => review.review_id)
    if (path === '/execution') {
      executionChecks++
      if (caseMode === 'revoked') { reply({}, 403); return }
      reply({ request_id: body.request_id, case_ref: 'case://' + body.request_id, target_account_id: assigned.target, allowed_action: assigned.action,
        verification_hash: record!.verification_hash, request_version: Number(record!.row_version), verified: true, valid_review_ids: validIds, expires_at: new Date(Date.now() + 20000).toISOString() }); return
    }
    const verified = body.operation === 'detail' || (typeof body.evidence_ref === 'string' && body.evidence_ref.startsWith('evidence://') && !assigned.invalidEvidence.has(body.evidence_ref))
    reply({ request_id: body.request_id, case_ref: 'case://' + body.request_id, issuer: service.db.workforce.issuer, subject: body.staff.subject,
      allowed: true, verified, target_account_id: assigned.target, allowed_action: assigned.action, evidence_ref: body.evidence_ref,
      request_version: Number(record!.row_version), valid_review_ids: validIds, expires_at: new Date(Date.now() + 20000).toISOString() })
  } catch { response.statusCode = 500; response.end('{}') }
})

beforeAll(async () => {
  await new Promise<void>(done => provider.listen(0, '127.0.0.1', done))
  const base = `http://127.0.0.1:${(provider.address() as { port: number }).port}`
  const env = { LARK_AUTH_LOOKUP_KEY_B64: lookup.toString('base64'), LARK_AUTH_IDENTIFIER_KEY_B64: identifierKey.toString('base64'), LARK_AUTH_OTP_KEY_B64: otpKey.toString('base64'),
    LARK_AUTH_RECOVERY_REQUEST_KEY_B64: randomBytes(32).toString('base64'), LARK_AUTH_CURSOR_KEY_B64: randomBytes(32).toString('base64'), LARK_AUTH_DELIVERY_KEY_B64: randomBytes(32).toString('base64'),
    LARK_AUTH_RECOVERY_CASE_URL: base + '/case', LARK_AUTH_RECOVERY_CASE_REGISTER_URL: base + '/register', LARK_AUTH_RECOVERY_EXECUTION_URL: base + '/execution',
    LARK_AUTH_RECOVERY_CASE_API_TOKEN: 'controlled-recovery-case', LARK_AUTH_DELIVERY_URL: base + '/delivery', LARK_AUTH_PASSWORD_SCREEN_URL: base + '/password',
    LARK_AUTH_VAULT_RESOLVE_URL: base + '/vault', LARK_AUTH_VAULT_API_TOKEN: 'controlled-vault' }
  for (const [key, value] of Object.entries(env)) { saved[key] = process.env[key]; process.env[key] = value }
  service = await authService({ executeTransaction: async (datasource, callback, options) => {
    try { return await executeDatasourceTransaction(datasource, callback, options) }
    catch (error) {
      // Controlled test diagnostics omit SQL, parameter values and identity proof.
      let cause = error as { cause?: unknown }
      for (let depth = 0; depth < 8 && cause?.cause; depth++) cause = cause.cause as typeof cause
      const failure = cause as { code?: string, table_name?: string, column_name?: string, constraint_name?: string, data?: { code?: string } }
      console.error('Recovery transaction failure', { code: failure.code ?? failure.data?.code, table: failure.table_name, column: failure.column_name, constraint: failure.constraint_name })
      throw error
    }
  } })
  if(service.db.dialect==='mysql') operatorUrl=service.db.operatorUrl
  else {
    await service.db.admin`CREATE ROLE lark_test_operator LOGIN PASSWORD 'isolated-operator-test' IN ROLE mokelay_job_operator`
    const address=new URL(service.db.workerUrl);address.username='lark_test_operator';address.password='isolated-operator-test';operatorUrl=address.toString()
  }
  operatorSql = await openOperatorDatabase(operatorUrl)
  const manifest = JSON.parse(await readFile('server/assets/lark/manifest.json', 'utf8'))
  routes = Object.fromEntries(manifest.http.map((entry: any) => [entry.origin.operationId, entry.path]))
  verifier = await hashPassword(password, { algorithm: 'argon2id', memoryKiB: 19456, iterations: 2 })
}, 120_000)

it('LARK-AUTH-RECOVERY-002: workforce proof, live revocation, directory membership and assigned case are independently enforced', async () => {
  const f = await fixture(), detail = { request_id: f.requestId }
  for (const claims of [{ aud: 'another-service' }, { iss: 'https://wrong.example.test' }, { mfa_time: Math.floor(Date.now() / 1000) - 301 }]) {
    const identity = await service.db.workforce.issue(f.reviewers[0]!.subject, claims)
    expect(await staff('SUPPORT_RECOVERY_DETAIL', identity.authorization, detail)).toMatchObject({ ok: false, error: { code: 'INVALID_STAFF_PROOF' } })
  }
  const outsider = await service.db.workforce.issue('unregistered-reviewer')
  expect(await staff('SUPPORT_RECOVERY_DETAIL', outsider.authorization, detail)).toMatchObject({ ok: false, error: { code: 'SUPPORT_ACCESS_DENIED' } })
  const noScope = await service.db.workforce.issue(f.reviewers[0]!.subject, { scope: 'support.other' })
  expect(await staff('SUPPORT_RECOVERY_DETAIL', noScope.authorization, detail)).toMatchObject({ ok: false, error: { code: 'SUPPORT_ACCESS_DENIED' } })
  cases.get(f.requestId)!.reviewers.delete(f.reviewers[1]!.subject)
  expect(await staff('SUPPORT_RECOVERY_DETAIL', f.reviewers[1]!.authorization, detail)).toMatchObject({ ok: false, error: { code: 'TRUSTED_VERIFICATION_REQUIRED' } })
  f.reviewers[0]!.revoke()
  expect(await staff('SUPPORT_RECOVERY_DETAIL', f.reviewers[0]!.authorization, detail)).toMatchObject({ ok: false, error: { code: 'INVALID_STAFF_PROOF' } })
  const token = await service.db.workforce.issue(f.reviewers[1]!.subject)
  await service.db.admin`UPDATE feishu_admin.support_reviewer SET enabled=false WHERE id=${f.reviewers[1]!.id}`
  expect(await staff('SUPPORT_RECOVERY_DETAIL', token.authorization, detail)).toMatchObject({ ok: false, error: { code: 'SUPPORT_ACCESS_DENIED' } })
  expect(await service.db.admin`SELECT id FROM feishu_admin.account_recovery_review`).toHaveLength(0)
})

it('LARK-AUTH-RECOVERY-003: browser authority cannot replace staff proof and public status never returns private evidence', async () => {
  const f = await fixture()
  const url = service.base + routes.SUPPORT_RECOVERY_DETAIL + '?request_id=' + f.requestId
  const invalidHeaders: Record<string, string>[] = [{ cookie: f.account.cookie }, { authorization: f.reviewers[0]!.authorization, cookie: f.browser.cookie }, { authorization: f.reviewers[0]!.authorization, 'x-staff-subject': f.reviewers[1]!.subject }]
  for (const headers of invalidHeaders) {
    const response = await fetch(url, { headers })
    expect(await response.json()).toMatchObject({ ok: false, error: { code: 'INVALID_STAFF_PROOF' } })
  }
  const publicState = await post(f.browser, 'RECOVERY_STATUS', { request_id: f.requestId, lookup_secret: f.lookupSecret })
  expect(publicState).toMatchObject({ ok: true })
  for (const value of [f.oldEmail, f.contactEmail, f.submission.details, f.reviewers[0]!.subject]) expect(JSON.stringify(publicState)).not.toContain(value)
  expect(await post(f.browser, 'RECOVERY_STATUS', { request_id: f.requestId, lookup_secret: randomBytes(32).toString('base64url') })).toMatchObject({ ok: false, error: { code: 'REQUEST_NOT_VISIBLE' } })
  expect(await post(f.browser, 'RECOVERY_STATUS', { request_id: randomUUID(), lookup_secret: f.lookupSecret })).toMatchObject({ ok: false, error: { code: 'REQUEST_NOT_VISIBLE' } })
})

async function administrator(f: Fixture) {
  const db = service.db.admin
  const [role] = await db`INSERT INTO feishu_admin.admin_role(tenant_id,code,name) VALUES (${f.account.tenant.id},${randomUUID()},'Controlled recovery administrator') RETURNING id`
  await db`INSERT INTO feishu_admin.admin_assignment(tenant_id,role_id,member_id) VALUES (${f.account.tenant.id},${role!.id},${f.account.member.id})`
}

async function ssoOnly(f: Fixture) {
  const db = service.db.admin, tenant = f.account.tenant.id
  const [scope] = await db`INSERT INTO feishu_admin.scope_set(tenant_id,name,base_mode) VALUES (${tenant},'SSO test tenant scope','all') RETURNING id`
  const [policy] = await db`INSERT INTO feishu_admin.security_policy(tenant_id,code,name,kind,status) VALUES (${tenant},${randomUUID()},'SSO-only emergency recovery test','login','draft') RETURNING id`
  const rules = { allowed_methods: ['sso'], member_mfa: 'password_totp', web_absolute_seconds: 3600, web_idle_seconds: 600, remember_absolute_seconds: 86400, remember_idle_seconds: 3600, admin_absolute_seconds: 7200, admin_idle_seconds: 600, max_browser_sessions: 3, sso_only: true, identity_provider_id: randomUUID() }
  const [version] = await db`INSERT INTO feishu_admin.security_policy_version(tenant_id,policy_id,version,rules) VALUES (${tenant},${policy!.id},1,${db.json(rules)}) RETURNING id`
  await db`INSERT INTO feishu_admin.policy_binding(tenant_id,policy_version_id,subject_scope_id,auth_subject_kind,effective_from) VALUES (${tenant},${version!.id},${scope!.id},'tenant',now()-interval '1 second')`
  await db`UPDATE feishu_admin.security_policy_version SET published_at=now(),published_by_id=${f.account.member.id},rules_hash='controlled-sso-fixture' WHERE id=${version!.id}`
  await db`UPDATE feishu_admin.security_policy SET status='enabled',active_version_id=${version!.id} WHERE id=${policy!.id}`
}

it('LARK-AUTH-RECOVERY-004: high privilege requires two distinct current reviewers; signatures freeze target and stale versions reject', async () => {
  const f = await fixture(); await administrator(f)
  await prepare(f); const first = await approve(f)
  expect((await f.state()).required_reviews).toBe(2)
  expect(first.data).toMatchObject({ status: 'under_review', accepted_reviews: 1, required_reviews: 2 })
  const request = { request_id: f.requestId, decision: 'approve', evidence_ref: 'evidence://duplicate', expected_version: Number((await f.state()).row_version) }
  expect(await staff('SUPPORT_RECOVERY_DECIDE', f.reviewers[0]!.authorization, request)).toMatchObject({ ok: false, error: { code: 'DUPLICATE_REVIEW' } })
  expect(await staff('SUPPORT_RECOVERY_PREPARE', f.reviewers[0]!.authorization, { request_id: f.requestId, target_account_id: f.account.account.public_id, allowed_action: f.action, evidence_ref: 'evidence://new', expected_version: request.expected_version })).toMatchObject({ ok: false, error: { code: 'REVIEW_ALREADY_STARTED' } })
  expect(await staff('SUPPORT_RECOVERY_DECIDE', f.reviewers[1]!.authorization, { ...request, expected_version: request.expected_version - 1 })).toMatchObject({ ok: false, error: { code: 'VERSION_CONFLICT' } })
  expect((await approve(f, 1)).data).toMatchObject({ status: 'approved', accepted_reviews: 2, required_reviews: 2 })
  expect(await service.db.admin`SELECT id FROM feishu_admin.account_recovery_review`).toHaveLength(2)
})

it('LARK-AUTH-RECOVERY-005: any valid rejection is terminal and approval cannot thaw a disabled target', async () => {
  const f = await fixture(); await administrator(f); await prepare(f); await approve(f)
  const response = await staff('SUPPORT_RECOVERY_DECIDE', f.reviewers[1]!.authorization, { request_id: f.requestId, decision: 'reject', evidence_ref: 'evidence://review-1', expected_version: Number((await f.state()).row_version), public_summary: 'Request could not be verified.' })
  expect(response).toMatchObject({ ok: true, data: { status: 'rejected' } })
  const proof = await contact(f.browser, f.contactEmail)
  expect(await post(f.browser, 'RECOVERY_GRANT', { request_id: f.requestId, lookup_secret: f.lookupSecret, ...{ flow_id: proof.flow_id, contact_challenge_id: proof.contact_challenge_id }, operation_input: { action: 'reset_password', new_password: 'Controlled rejected recovery password!' } })).toMatchObject({ ok: false, error: { code: 'RECOVERY_NOT_APPROVED' } })
  expect(await service.db.admin`SELECT id FROM feishu_admin.auth_grant`).toHaveLength(0)
  const g = await fixture(); await prepare(g)
  await service.db.admin`UPDATE feishu_admin.tenant_account SET status='locked' WHERE id=${g.account.account.id}`
  expect(await staff('SUPPORT_RECOVERY_DECIDE', g.reviewers[0]!.authorization, { request_id: g.requestId, decision: 'approve', evidence_ref: 'evidence://review-0', expected_version: Number((await g.state()).row_version) })).toMatchObject({ ok: false, error: { code: 'ACCOUNT_RESTRICTED' } })
  expect((await g.state()).status).toBe('under_review')
})

it('LARK-AUTH-RECOVERY-006: current approval quorum is rechecked at grant and execution after promotion, evidence revocation and disabled reviewers', async () => {
  const f = await fixture(); await prepare(f); await approve(f)
  const operation = { action: 'reset_password', new_password: 'Fresh approved recovery password phrase!' }, g = await grant(f, operation)
  cases.get(f.requestId)!.invalidEvidence.add('evidence://review-0')
  expect(await post(f.browser, 'RECOVERY_EXECUTE', g.execution)).toMatchObject({ ok: false, error: { code: 'RECOVERY_NOT_APPROVED' } })
  cases.get(f.requestId)!.invalidEvidence.clear()
  await service.db.admin`UPDATE feishu_admin.support_reviewer SET enabled=false WHERE id=${f.reviewers[0]!.id}`
  expect(await post(f.browser, 'RECOVERY_EXECUTE', g.execution)).toMatchObject({ ok: false, error: { code: 'RECOVERY_NOT_APPROVED' } })
  await service.db.admin`UPDATE feishu_admin.support_reviewer SET enabled=true WHERE id=${f.reviewers[0]!.id}`
  await administrator(f)
  expect(await post(f.browser, 'RECOVERY_EXECUTE', g.execution)).toMatchObject({ ok: false, error: { code: 'RECOVERY_NOT_APPROVED' } })
  const proof = await contact(f.browser, f.contactEmail)
  expect(await post(f.browser, 'RECOVERY_GRANT', { ...g.body, flow_id: proof.flow_id, contact_challenge_id: proof.contact_challenge_id })).toMatchObject({ ok: false, error: { code: 'RECOVERY_NOT_APPROVED' } })
  expect(await service.db.admin`SELECT id FROM feishu_admin.account_recovery_execution`).toHaveLength(0)
  expect((await service.db.admin`SELECT consumed_at FROM feishu_admin.auth_grant WHERE public_id=${g.execution.proof.grant_id}`)[0]!.consumed_at).toBeNull()
})

it('LARK-AUTH-RECOVERY-007: grant binds request, browser, fresh contact, complete action and secret without redisplaying lost credentials', async () => {
  const f = await fixture(); await prepare(f); await approve(f)
  const operation = { action: 'reset_password', new_password: 'Full payload bound recovery password!' }
  expect(await post(f.browser, 'RECOVERY_GRANT', { request_id: f.requestId, lookup_secret: f.lookupSecret, flow_id: f.proof.flow_id, contact_challenge_id: f.proof.contact_challenge_id, operation_input: operation })).toMatchObject({ ok: false, error: { code: 'CONTACT_NOT_VERIFIED' } })
  const proof = await contact(f.browser, f.contactEmail), key = randomUUID(), body = { request_id: f.requestId, lookup_secret: f.lookupSecret, flow_id: proof.flow_id, contact_challenge_id: proof.contact_challenge_id, operation_input: operation }
  const issued = await post(f.browser, 'RECOVERY_GRANT', body, key); expect(issued).toMatchObject({ ok: true })
  expect(await post(f.browser, 'RECOVERY_GRANT', body, key)).toMatchObject({ ok: false, error: { code: 'RECOVERY_GRANT_UNAVAILABLE', details: { grant_id: issued.data.grant_id } } })
  expect(await post(f.browser, 'RECOVERY_GRANT', body)).toMatchObject({ ok: false, error: { code: 'CONTACT_NOT_VERIFIED' } })
  const execution = { request_id: f.requestId, flow_id: proof.flow_id, proof: { grant_id: issued.data.grant_id, grant_secret: issued.data.grant_secret }, operation_input: operation }
  for (const changed of [{ request_id: randomUUID() }, { flow_id: f.proof.flow_id }, { proof: { ...execution.proof, grant_secret: randomBytes(32).toString('base64url') } }, { operation_input: { ...operation, new_password: 'Different complete bound recovery password!' } }, { operation_input: { action: 'reset_mfa' } }]) {
    const response = await post(f.browser, 'RECOVERY_EXECUTE', { ...execution, ...changed })
    expect(response.ok, JSON.stringify(response)).toBe(false); expect(['PURPOSE_MISMATCH', 'FLOW_NOT_VISIBLE', 'UNAUTHENTICATED']).toContain(response.error.code)
  }
  const other = await service.browser(); const response = await post(other, 'RECOVERY_EXECUTE', execution)
  expect(response.ok).toBe(false); expect(['PURPOSE_MISMATCH', 'FLOW_NOT_VISIBLE', 'UNAUTHENTICATED']).toContain(response.error.code)
  expect(await post(f.browser, 'RECOVERY_EXECUTE', execution)).toMatchObject({ ok: true })
})

it('LARK-AUTH-RECOVERY-008: audit failure rolls back credentials, epoch, grant, notifications and execution; concurrent retry commits once', async () => {
  const f = await fixture(); await prepare(f); await approve(f)
  const g = await grant(f, { action: 'reset_password', new_password: 'Atomic recovery transaction password!' }), db = service.db.admin, key = randomUUID()
  await db.unsafe(`CREATE FUNCTION feishu_admin.test_recovery_audit_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.event_type='recovery.executed' THEN RAISE EXCEPTION 'controlled recovery audit failure'; END IF; RETURN NEW; END $$`)
  await db.unsafe('CREATE TRIGGER test_recovery_audit BEFORE INSERT ON feishu_admin.auth_event FOR EACH ROW EXECUTE FUNCTION feishu_admin.test_recovery_audit_failure()')
  try {
    expect(await post(f.browser, 'RECOVERY_EXECUTE', g.execution, key)).toMatchObject({ ok: false, error: { code: 'INTERNAL_ERROR' } })
    expect((await db`SELECT auth_version FROM feishu_admin.tenant_account WHERE id=${f.account.account.id}`)[0]!.auth_version).toBe('1')
    expect((await db`SELECT verifier FROM feishu_admin.tenant_account_credential WHERE tenant_account_id=${f.account.account.id} AND status='enabled'`)[0]!.verifier).toBe(verifier)
    expect((await db`SELECT consumed_at FROM feishu_admin.auth_grant WHERE public_id=${g.execution.proof.grant_id}`)[0]!.consumed_at).toBeNull()
    expect(await db`SELECT id FROM feishu_admin.auth_delivery WHERE kind='recovery_executed'`).toHaveLength(0)
    expect(await db`SELECT id FROM feishu_admin.account_recovery_execution`).toHaveLength(0)
  } finally { await db.unsafe('DROP TRIGGER test_recovery_audit ON feishu_admin.auth_event'); await db.unsafe('DROP FUNCTION feishu_admin.test_recovery_audit_failure()') }
  const results = await Promise.all(Array.from({ length: 3 }, () => post(f.browser, 'RECOVERY_EXECUTE', g.execution, key)))
  for (const response of results) expect(response, JSON.stringify(response)).toMatchObject({ ok: true, data: { result: 'completed' } })
  expect(await db`SELECT id FROM feishu_admin.account_recovery_execution`).toHaveLength(1)
  expect(await db`SELECT id FROM feishu_admin.auth_delivery WHERE kind='recovery_executed'`).toHaveLength(1)
})
beforeEach(async () => {
  cases.clear(); deliveries.length = 0; registrations.length = 0; workerEvents.length = 0; registerHook = undefined; vault.clear(); executionChecks = 0; caseMode = 'normal'
  await service.db.admin`TRUNCATE feishu_admin.tenant,feishu_admin.browser_session,feishu_admin.login_identifier,feishu_admin.support_reviewer,feishu_admin.auth_event,feishu_admin.auth_idempotency,feishu_admin.platform_job,feishu_admin.platform_consumer_receipt,feishu_admin.auth_rate_limit_bucket CASCADE`
})
afterEach(async () => { if (service) recordLarkEvidence('database', {
  requests: await service.db.admin`SELECT public_id,status,required_reviews,work_case_status,row_version FROM feishu_admin.account_recovery_request ORDER BY id`,
  reviews: await service.db.admin`SELECT request_id,reviewer_id,decision,verification_hash FROM feishu_admin.account_recovery_review ORDER BY id`,
  executions: await service.db.admin`SELECT request_id,grant_id,result_event_key FROM feishu_admin.account_recovery_execution ORDER BY id`,
  jobs: await service.db.admin`SELECT kind,state,attempts FROM feishu_admin.platform_job ORDER BY id`,
}) })
afterAll(async () => {
  if (operatorSql) await operatorSql.end()
  if (service) await service.close()
  provider.closeAllConnections(); await new Promise<void>(done => provider.close(() => done()))
  for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value }
})
type Browser = Awaited<ReturnType<typeof service.browser>>
async function post(browser: Browser, operation: string, body: unknown, key = randomUUID()) {
  if (packaged && operation.startsWith('RECOVERY_')) return command(operation, body, { LARK_BROWSER_COOKIE: browser.cookie, LARK_CSRF_TOKEN: browser.csrf, LARK_ORIGIN: service.base, LARK_IDEMPOTENCY_KEY: key })
  const response = await fetch(service.base + routes[operation], { method: 'POST', headers: { 'content-type': 'application/json', origin: service.base,
    cookie: browser.cookie, 'x-csrf-token': browser.csrf, 'idempotency-key': key }, body: JSON.stringify(body) })
  return await response.json()
}
async function staff(operation: string, authorization: string, body: Record<string, unknown> = {}, key = randomUUID()) {
  if (packaged) return command(operation, body, { LARK_STAFF_ACCESS_TOKEN: authorization.slice(7), LARK_IDEMPOTENCY_KEY: key })
  const get = ['SUPPORT_RECOVERY_LIST', 'SUPPORT_RECOVERY_DETAIL'].includes(operation)
  const response = await fetch(service.base + routes[operation] + (get ? '?' + new URLSearchParams(body as Record<string, string>) : ''), {
    method: get ? 'GET' : 'POST', headers: { authorization, 'content-type': 'application/json', 'idempotency-key': key }, ...(get ? {} : { body: JSON.stringify(body) }),
  }); return await response.json()
}
async function identifier(kind: string, value: string) {
  const issuer = kind === 'email' ? 'email:exact-local' : 'phone:e164', digest = createHmac('sha256', lookup).update(`auth.identifier.v1:${kind}:${issuer}:${value}`).digest('base64url')
  const nonce = randomBytes(12), cipher = createCipheriv('aes-256-gcm', identifierKey, nonce); cipher.setAAD(Buffer.from('auth.identifier.v1:' + digest))
  const encrypted = Buffer.concat([cipher.update(value), cipher.final()]), ciphertext = Buffer.from('v1.' + Buffer.concat([nonce, cipher.getAuthTag(), encrypted]).toString('base64url'))
  const [row] = await service.db.admin`INSERT INTO feishu_admin.login_identifier(kind,issuer,normalized_hmac,ciphertext,key_ref) VALUES (${kind},${issuer},${digest},${ciphertext},'lark.auth.identifier') ON CONFLICT(kind,issuer,normalized_hmac) DO UPDATE SET status=feishu_admin.login_identifier.status RETURNING id`
  return row!
}
async function runWorker() {
  if (packaged) {
    const deadline = Date.now() + 12000
    while (Date.now() < deadline) {
      if (!(await service.db.admin`SELECT id FROM feishu_admin.platform_job WHERE kind IN ('auth.delivery','auth.recovery_case') AND state IN ('pending','running')`).length) return true
      await new Promise(done => setTimeout(done, 100))
    }
    throw new Error('Packaged Worker did not finish queued Auth Jobs')
  }
  const sql = await openWorkerDatabase(service.db.workerUrl, 2)
  try { return await new DslWorker(sql, 'recovery-test', service.application.snapshot, service.application.runtime, event => { workerEvents.push(event); recordLarkEvidence('worker', event) }).runOnce() }
  finally { await sql.end() }
}
async function contact(browser: Browser, email: string, real = false) {
  const flow = await post(browser, 'AUTH_FLOW_CREATE', { intent: 'recovery', return_path: '/' }); expect(flow, JSON.stringify(flow)).toMatchObject({ ok: true })
  const flowId = flow.data.flow_id, channel = await identifier('email', email)
  let challengeId = randomUUID(), code = '345678'
  if (real) {
    const sent = await post(browser, 'AUTH_OTP_SEND', { flow_id: flowId, identifier: { kind: 'email', value: email }, purpose: 'recovery_contact' })
    expect(sent, JSON.stringify(sent)).toMatchObject({ ok: true }); challengeId = sent.data.challenge_id
    expect(await runWorker()).toBe(true); code = deliveries.at(-1).message.variables.code
  } else {
    const digest = createHmac('sha256', otpKey).update(`auth.otp.v1:${challengeId}:recovery_contact:${code}`).digest('base64url')
    await service.db.admin`INSERT INTO feishu_admin.auth_challenge(public_id,flow_id,identifier_id,purpose,code_digest,key_ref,status,sent_at,resend_after,expires_at)
      SELECT ${challengeId},id,${channel.id},'recovery_contact',${digest},'lark.auth.otp','sent',now(),now(),now()+interval '5 minutes' FROM feishu_admin.auth_flow WHERE public_id=${flowId}`
  }
  const verified = await post(browser, 'AUTH_OTP_VERIFY', { flow_id: flowId, challenge_id: challengeId, code }); expect(verified, JSON.stringify(verified)).toMatchObject({ ok: true })
  return { flow_id: flowId, contact_challenge_id: challengeId, identifierId: channel.id }
}
async function fixture(action = 'reset_password', real = false, processCase = true) {
  const browser = await service.browser(), account = await service.account(browser), oldEmail = randomUUID() + '@example.test', old = await identifier('email', oldEmail)
  const contactEmail = randomUUID() + '@example.test', proof = await contact(browser, contactEmail, real), db = service.db.admin
  await db`INSERT INTO feishu_admin.tenant_account_credential(tenant_id,tenant_account_id,kind,credential_key,status,verifier,enabled_at) VALUES (${account.tenant.id},${account.account.id},'password',${randomUUID()},'enabled',${verifier},now()-interval '1 minute')`
  await db`INSERT INTO feishu_admin.tenant_account_identifier(tenant_id,tenant_account_id,identifier_id,verified_at,bound_at,verification_flow_id) SELECT ${account.tenant.id},${account.account.id},${old.id},now(),now(),id FROM feishu_admin.auth_flow WHERE public_id=${proof.flow_id}`
  const submission = { flow_id: proof.flow_id, contact_challenge_id: proof.contact_challenge_id, problem_type: 'no_channel', original_identifier: { kind: 'email', value: oldEmail }, tenant_hint: null, details: 'Controlled account recovery test: old channel unavailable.' }
  const submissionKey = randomUUID(), submitted = await post(browser, 'RECOVERY_SUBMIT', submission, submissionKey); expect(submitted, JSON.stringify(submitted)).toMatchObject({ ok: true })
  const requestId = submitted.data.request.request_id, lookupSecret = submitted.data.lookup_secret
  for (let attempt = 0; processCase && attempt < 10; attempt++) {
    const [state] = await db`SELECT work_case_status FROM feishu_admin.account_recovery_request WHERE public_id=${requestId}`
    if (state!.work_case_status === 'registered') break
    expect(await runWorker()).toBe(true)
  }
  expect((await db`SELECT work_case_status FROM feishu_admin.account_recovery_request WHERE public_id=${requestId}`)[0]!.work_case_status).toBe(processCase ? 'registered' : 'pending')
  const reviewers = []
  for (let index = 0; index < 2; index++) {
    const identity = await service.db.workforce.issue('reviewer-' + index)
    const [row] = await db`INSERT INTO feishu_admin.support_reviewer(issuer,subject,role) VALUES (${identity.issuer},${identity.subject},'recovery_reviewer') ON CONFLICT(issuer,subject) DO UPDATE SET enabled=true RETURNING id`
    reviewers.push({ ...identity, id: row!.id })
  }
  cases.set(requestId, { target: account.account.public_id, action, reviewers: new Set(reviewers.map(value => value.subject)), invalidEvidence: new Set() })
  const state = async () => (await db`SELECT * FROM feishu_admin.account_recovery_request WHERE public_id=${requestId}`)[0]!
  return { browser, account, oldEmail, old, contactEmail, proof, submission, submissionKey, requestId, lookupSecret, reviewers, state, action }
}
type Fixture = Awaited<ReturnType<typeof fixture>>
async function prepare(f: Fixture) {
  const response = await staff('SUPPORT_RECOVERY_PREPARE', f.reviewers[0]!.authorization, { request_id: f.requestId, target_account_id: f.account.account.public_id, allowed_action: f.action, evidence_ref: 'evidence://base', expected_version: Number((await f.state()).row_version) })
  expect(response, JSON.stringify(response)).toMatchObject({ ok: true }); return response
}
async function approve(f: Fixture, index = 0) {
  const response = await staff('SUPPORT_RECOVERY_DECIDE', f.reviewers[index]!.authorization, { request_id: f.requestId, decision: 'approve', evidence_ref: 'evidence://review-' + index, expected_version: Number((await f.state()).row_version) })
  expect(response, JSON.stringify(response)).toMatchObject({ ok: true }); return response
}
async function grant(f: Fixture, operation: Record<string, unknown>, proof = undefined as Awaited<ReturnType<typeof contact>> | undefined) {
  proof ??= await contact(f.browser, f.contactEmail)
  const body = { request_id: f.requestId, lookup_secret: f.lookupSecret, flow_id: proof.flow_id, contact_challenge_id: proof.contact_challenge_id, operation_input: operation }
  const response = await post(f.browser, 'RECOVERY_GRANT', body); expect(response, JSON.stringify(response)).toMatchObject({ ok: true })
  return { body, execution: { request_id: f.requestId, flow_id: proof.flow_id, proof: { grant_id: response.data.grant_id, grant_secret: response.data.grant_secret }, operation_input: operation } }
}

it('LARK-AUTH-RECOVERY-001: actual contact delivery, case Worker, assigned review and single-use password recovery complete through all eight HTTP routes', async () => {
  const f = await fixture('reset_password', true), db = service.db.admin
  expect(await db`SELECT id FROM feishu_admin.auth_flow_account`).toHaveLength(0)
  expect(await post(f.browser, 'RECOVERY_STATUS', { request_id: f.requestId, lookup_secret: f.lookupSecret })).toMatchObject({ ok: true, data: { status: 'submitted' } })
  const list = await staff('SUPPORT_RECOVERY_LIST', f.reviewers[0]!.authorization); expect(list, JSON.stringify(list)).toMatchObject({ ok: true, data: { items: [{ request_id: f.requestId }] } })
  const detail = await staff('SUPPORT_RECOVERY_DETAIL', f.reviewers[0]!.authorization, { request_id: f.requestId }); expect(detail, JSON.stringify(detail)).toMatchObject({ ok: true, data: { original_identifier: { value: f.oldEmail } } })
  await prepare(f); expect((await approve(f)).data).toMatchObject({ status: 'approved', accepted_reviews: 1, required_reviews: 1 })
  const operation = { action: 'reset_password', new_password: 'Recovered password with sufficient fresh entropy!' }, g = await grant(f, operation), key = randomUUID()
  const result = await post(f.browser, 'RECOVERY_EXECUTE', g.execution, key); expect(result, JSON.stringify(result)).toMatchObject({ ok: true, data: { result: 'completed', resource_id: f.account.account.public_id, next_action: 'ENTER_OTP' } })
  const checked = executionChecks; expect(await post(f.browser, 'RECOVERY_EXECUTE', g.execution, key)).toEqual(result); expect(executionChecks).toBe(checked)
  expect(await post(f.browser, 'RECOVERY_EXECUTE', g.execution)).toMatchObject({ ok: false, error: { code: 'GRANT_CONSUMED' } })
  const [credential] = await db`SELECT verifier FROM feishu_admin.tenant_account_credential WHERE tenant_account_id=${f.account.account.id} AND kind='password' AND status='enabled'`
  expect(await verifyPassword(credential!.verifier, operation.new_password)).toBe(true)
  expect((await f.state()).status).toBe('fulfilled')
  expect((await db`SELECT auth_version FROM feishu_admin.tenant_account WHERE id=${f.account.account.id}`)[0]!.auth_version).toBe('2')
  expect((await db`SELECT revoked_at FROM feishu_admin.login_session WHERE id=${f.account.session.id}`)[0]!.revoked_at).not.toBeNull()
  expect(await db`SELECT id FROM feishu_admin.account_recovery_execution`).toHaveLength(1)
  expect(await db`SELECT id FROM feishu_admin.auth_delivery WHERE kind='recovery_executed'`).toHaveLength(1)
  expect(JSON.stringify(await db`SELECT result_payload FROM feishu_admin.auth_idempotency`)).not.toContain(operation.new_password)
}, 60000)

for (const kind of ['email', 'phone']) it(`LARK-AUTH-RECOVERY-009-${kind}: replacement requires actual same-flow channel OTP, retains old-channel notice and never changes Organization contact data`, async () => {
  const f = await fixture('replace_' + kind); await prepare(f); await approve(f)
  const proof = await contact(f.browser, f.contactEmail), value = kind === 'email' ? randomUUID() + '@example.test' : '+8613800000099'
  const sent = await post(f.browser, 'AUTH_OTP_SEND', { flow_id: proof.flow_id, identifier: { kind, value }, purpose: 'change_binding' })
  expect(sent, JSON.stringify(sent)).toMatchObject({ ok: true })
  for (let attempt = 0; attempt < 10; attempt++) {
    const [challenge] = await service.db.admin`SELECT status FROM feishu_admin.auth_challenge WHERE public_id=${sent.data.challenge_id}`
    if (challenge!.status === 'sent') break
    expect(await runWorker()).toBe(true)
  }
  const otp = deliveries.filter(delivery => delivery.message?.variables?.code).at(-1)!.message.variables.code
  expect(await post(f.browser, 'AUTH_OTP_VERIFY', { flow_id: proof.flow_id, challenge_id: sent.data.challenge_id, code: otp })).toMatchObject({ ok: true })
  expect(await service.db.admin`SELECT id FROM feishu_admin.auth_flow_account`).toHaveLength(0)
  const g = await grant(f, { action: 'replace_' + kind, new_identifier: { kind, value }, verified_challenge_id: sent.data.challenge_id }, proof)
  const result = await post(f.browser, 'RECOVERY_EXECUTE', g.execution); expect(result, JSON.stringify(result)).toMatchObject({ ok: true, data: { result: 'completed' } })
  const channel = await identifier(kind, value), db = service.db.admin
  expect(await db`SELECT id FROM feishu_admin.tenant_account_identifier WHERE tenant_account_id=${f.account.account.id} AND identifier_id=${channel.id} AND revoked_at IS NULL`).toHaveLength(1)
  expect(await db`SELECT id FROM feishu_admin.auth_delivery WHERE kind='recovery_executed' AND recipient_id=${f.old.id}`).toHaveLength(1)
  expect((await db`SELECT phone_ciphertext,phone_hash,work_email,enterprise_email FROM feishu_admin.member WHERE id=${f.account.member.id}`)[0]).toEqual({ phone_ciphertext: null, phone_hash: null, work_email: null, enterprise_email: null })
  expect((await db`SELECT revoked_at FROM feishu_admin.tenant_account_identifier WHERE tenant_account_id=${f.account.account.id} AND identifier_id=${f.old.id}`)[0]!.revoked_at === null).toBe(kind === 'phone')
  await assertContactIndexProduction(service,'RECOVERY_EXECUTE',f.account.account.public_id,runWorker)
})

async function totpCredential(f: Fixture) {
  const db = service.db.admin, secret = randomBytes(20), reference = 'vault://lark/auth/totp/' + randomUUID(), batch = randomUUID()
  vault.set(reference, { tenant: f.account.tenant.id, secret })
  await db`INSERT INTO feishu_admin.tenant_account_credential(tenant_id,tenant_account_id,kind,credential_key,status,secret_ref,enabled_at) VALUES (${f.account.tenant.id},${f.account.account.id},'totp',${randomUUID()},'enabled',${reference},now()-interval '1 minute')`
  await db`UPDATE feishu_admin.tenant_account SET mfa_enabled=true,recovery_batch_id=${batch},recovery_codes_acknowledged_at=now() WHERE id=${f.account.account.id}`
  await db`INSERT INTO feishu_admin.mfa_recovery_code(tenant_id,tenant_account_id,batch_id,code_hash) VALUES (${f.account.tenant.id},${f.account.account.id},${batch},${randomBytes(32).toString('base64url')})`
  return secret
}
function totp(secret: Buffer) { const bytes = Buffer.alloc(8); bytes.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000))); const hash = createHmac('sha1', secret).update(bytes).digest(), index = hash[19]! & 15; return ((hash.readUInt32BE(index) & 0x7fffffff) % 1000000).toString().padStart(6, '0') }

it('LARK-AUTH-RECOVERY-010: reset MFA revokes factors and recovery codes, queues vault cleanup and forces restricted enrollment on actual password login', async () => {
  const f = await fixture('reset_mfa'); await totpCredential(f); await prepare(f); await approve(f)
  const g = await grant(f, { action: 'reset_mfa' }), result = await post(f.browser, 'RECOVERY_EXECUTE', g.execution), db = service.db.admin
  expect(result, JSON.stringify(result)).toMatchObject({ ok: true })
  expect((await db`SELECT mfa_enabled,recovery_codes_acknowledged_at FROM feishu_admin.tenant_account WHERE id=${f.account.account.id}`)[0]).toMatchObject({ mfa_enabled: true, recovery_codes_acknowledged_at: null })
  expect(await db`SELECT id FROM feishu_admin.tenant_account_credential WHERE tenant_account_id=${f.account.account.id} AND kind='totp' AND status='enabled'`).toHaveLength(0)
  expect(await db`SELECT id FROM feishu_admin.mfa_recovery_code WHERE tenant_account_id=${f.account.account.id} AND revoked_at IS NULL`).toHaveLength(0)
  expect(await db`SELECT id FROM feishu_admin.platform_job WHERE kind='auth.vault_cleanup'`).toHaveLength(1)
  const flow = await post(f.browser, 'AUTH_FLOW_CREATE', { intent: 'login', return_path: '/' })
  const login = await post(f.browser, 'AUTH_PASSWORD_VERIFY', { flow_id: flow.data.flow_id, identifier: { kind: 'email', value: f.oldEmail }, password })
  expect(login, JSON.stringify(login)).toMatchObject({ ok: true, data: { next_action: 'ENROLL_MFA' } })
  expect(await post(f.browser, 'AUTH_COMPLETE', { flow_id: flow.data.flow_id })).toMatchObject({ ok: false })
  expect(await db`SELECT id FROM feishu_admin.login_session WHERE revoked_at IS NULL`).toHaveLength(0)
})

it('LARK-AUTH-RECOVERY-011: SSO-only emergency approval grants no factor; real local password and TOTP plus continuous administrator registration remain mandatory', async () => {
  const f = await fixture('emergency_login'); await administrator(f); const secret = await totpCredential(f), db = service.db.admin
  await ssoOnly(f)
  await db`INSERT INTO feishu_admin.auth_recovery_admin(tenant_id,tenant_account_id,last_verified_at,registered_by_id) VALUES (${f.account.tenant.id},${f.account.account.id},now(),${f.account.member.id})`
  await prepare(f); await approve(f); await approve(f, 1)
  const normal = await post(f.browser, 'AUTH_FLOW_CREATE', { intent: 'admin', return_path: '/admin' })
  expect(await post(f.browser, 'AUTH_PASSWORD_VERIFY', { flow_id: normal.data.flow_id, identifier: { kind: 'email', value: f.oldEmail }, password })).toMatchObject({ ok: false })
  const g = await grant(f, { action: 'emergency_login' }), result = await post(f.browser, 'RECOVERY_EXECUTE', g.execution)
  expect(result, JSON.stringify(result)).toMatchObject({ ok: true, data: { next_action: 'ENTER_OTP' } })
  const flowId = result.data.resource_id, [flow] = await db`SELECT * FROM feishu_admin.auth_flow WHERE public_id=${flowId}`
  expect(flow).toMatchObject({ intent: 'admin', first_factor_method: null, mfa_at: null, target_account_id: f.account.account.id, recovery_request_id: (await f.state()).id })
  expect(Date.parse(flow!.expires_at) - Date.now()).toBeLessThanOrEqual(300000)
  expect(await post(f.browser, 'AUTH_COMPLETE', { flow_id: flowId })).toMatchObject({ ok: false })
  const verified = await post(f.browser, 'AUTH_PASSWORD_VERIFY', { flow_id: flowId, identifier: { kind: 'email', value: f.oldEmail }, password })
  expect(verified, JSON.stringify(verified)).toMatchObject({ ok: true, data: { next_action: 'VERIFY_MFA' } })
  const mfa = await post(f.browser, 'AUTH_MFA_VERIFY', { flow_id: flowId, method: 'totp', value: totp(secret) })
  expect(mfa, JSON.stringify(mfa)).toMatchObject({ ok: true, data: { next_action: 'COMPLETE' } })
  const completedResponse = await fetch(service.base + routes.AUTH_COMPLETE, { method: 'POST', headers: { 'content-type': 'application/json', origin: service.base, cookie: f.browser.cookie, 'x-csrf-token': f.browser.csrf, 'idempotency-key': randomUUID() }, body: JSON.stringify({ flow_id: flowId }) })
  const completed = await completedResponse.json(); expect(completed, JSON.stringify(completed)).toMatchObject({ ok: true, data: { auth_level: 'admin_mfa' } })
  expect((await db`SELECT auth_method,recovery_request_id FROM feishu_admin.login_session WHERE public_id=${completed.data.context_id}`)[0]).toMatchObject({ auth_method: 'password+totp', recovery_request_id: (await f.state()).id })
  const headers = { cookie: f.browser.cookie + '; ' + completedResponse.headers.getSetCookie().at(-1)!.split(';')[0], 'x-account-context': completed.data.context_id }
  const security = async () => (await fetch(service.base + routes.ACCOUNT_SECURITY_GET, { headers })).json()
  expect(await security()).toMatchObject({ ok: true })
  const secure = async (operation: string, body: unknown) => (await fetch(service.base + routes[operation], { method: 'POST', headers: { ...headers, 'content-type': 'application/json', origin: service.base, 'x-csrf-token': f.browser.csrf, 'idempotency-key': randomUUID() }, body: JSON.stringify(body) })).json()
  const stepUp = await secure('AUTH_FLOW_CREATE', { intent: 'step_up', return_path: '/admin' })
  expect(stepUp, JSON.stringify(stepUp)).toMatchObject({ ok: true })
  expect((await db`SELECT recovery_request_id,source_context_id,first_factor_method,mfa_at FROM feishu_admin.auth_flow WHERE public_id=${stepUp.data.flow_id}`)[0]).toMatchObject({ recovery_request_id: (await f.state()).id, source_context_id: completed.data.context_id, first_factor_method: null, mfa_at: null })
  const command = { purpose: 'idp_change', operation_input: { operation_id: 'ADMIN_PROVIDER_DISABLE', path_parameters: { provider_id: randomUUID() }, parameters: { expected_version: 1 } } }
  expect(await secure('AUTH_GRANT_CREATE', { flow_id: stepUp.data.flow_id, ...command })).toMatchObject({ ok: false })
  expect(await secure('AUTH_PASSWORD_VERIFY', { flow_id: stepUp.data.flow_id, identifier: { kind: 'email', value: f.oldEmail }, password })).toMatchObject({ ok: true, data: { next_action: 'VERIFY_MFA' } })
  const [credential] = await db`SELECT last_used_step FROM feishu_admin.tenant_account_credential WHERE tenant_account_id=${f.account.account.id} AND kind='totp'`
  const step = Math.max(Math.floor(Date.now() / 30000), Number(credential!.last_used_step) + 1), counter = Buffer.alloc(8)
  counter.writeBigUInt64BE(BigInt(step)); const mac = createHmac('sha1', secret).update(counter).digest(), offset = mac[19]! & 15
  const value = ((mac.readUInt32BE(offset) & 0x7fffffff) % 1000000).toString().padStart(6, '0')
  expect(await secure('AUTH_MFA_VERIFY', { flow_id: stepUp.data.flow_id, method: 'totp', value })).toMatchObject({ ok: true })
  const repair = await secure('AUTH_GRANT_CREATE', { flow_id: stepUp.data.flow_id, ...command })
  expect(repair, JSON.stringify(repair)).toMatchObject({ ok: true, data: { purpose: 'idp_change' } })
  await db`UPDATE feishu_admin.auth_recovery_admin SET enabled=false WHERE tenant_account_id=${f.account.account.id}`
  expect(await security()).toMatchObject({ ok: false, error: { code: 'RECOVERY_ADMIN_NOT_VERIFIED' } })
  expect(await secure('AUTH_GRANT_CREATE', { flow_id: stepUp.data.flow_id, ...command })).toMatchObject({ ok: false })
})

it('LARK-AUTH-RECOVERY-012: case Worker retries unavailable or mismatched registration, deduplicates external request and reaches dead state without approval', async () => {
  const f = await fixture('reset_password', false, false), db = service.db.admin
  for (let attempt = 1; attempt <= 5; attempt++) {
    caseMode = attempt === 2 ? 'wrong_request' : 'unavailable'
    await db`UPDATE feishu_admin.platform_job SET available_at=now() WHERE public_id=${f.requestId}`
    expect(await runWorker()).toBe(true)
    const [job] = await db`SELECT state,attempts,last_error_code FROM feishu_admin.platform_job WHERE public_id=${f.requestId}`
    expect(job).toMatchObject({ state: attempt === 5 ? 'dead' : 'pending', attempts: attempt, last_error_code: 'RECOVERY_WORK_CASE_UNAVAILABLE' })
    expect((await f.state()).status).toBe('submitted')
  }
  expect((await f.state()).work_case_status).toBe('failed')
  expect(registrations).toHaveLength(5)
  expect(new Set(registrations.map(call => call.key))).toEqual(new Set(['recovery-case:' + f.requestId]))
  for (const call of registrations) expect(Object.keys(call.body).sort()).toEqual(['expires_at', 'problem_type', 'request_id'])
  expect(await db`SELECT id FROM feishu_admin.account_recovery_review`).toHaveLength(0)
  expect(await db`SELECT id FROM feishu_admin.auth_grant`).toHaveLength(0)
})

it('LARK-AUTH-RECOVERY-013: old Worker acceptance cannot commit after a new lease; replacement preserves external idempotency and creates one registration audit', async () => {
  const f = await fixture('reset_password', false, false), db = service.db.admin, sql = await openWorkerDatabase(service.db.workerUrl, 1)
  try {
    registerHook = async () => {
      await db`UPDATE feishu_admin.platform_job SET lease_until=clock_timestamp()-interval '1 second' WHERE public_id=${f.requestId}`
      expect(await workerJobStore(sql, 'replacement').claim('auth.recovery_case')).toBeTruthy()
    }
    expect(await runWorker()).toBe(true)
    expect(workerEvents.at(-1)).toMatchObject({ event: 'lease_lost', kind: 'auth.recovery_case' })
    expect((await f.state()).work_case_status).toBe('pending')
    expect(await db`SELECT id FROM feishu_admin.auth_event WHERE event_type='recovery.case.registered'`).toHaveLength(0)
    expect(await db`SELECT id FROM feishu_admin.platform_consumer_receipt WHERE source_event_id LIKE ${f.requestId + ':%'}`).toHaveLength(0)
    registerHook = undefined
    await db`UPDATE feishu_admin.platform_job SET lease_until=clock_timestamp()-interval '1 second' WHERE public_id=${f.requestId}`
    expect(await runWorker()).toBe(true)
    expect((await f.state()).work_case_status).toBe('registered')
    expect(await db`SELECT id FROM feishu_admin.auth_event WHERE event_type='recovery.case.registered'`).toHaveLength(1)
    expect(await db`SELECT id FROM feishu_admin.platform_consumer_receipt WHERE source_event_id LIKE ${f.requestId + ':%'}`).toHaveLength(1)
    expect(registrations.map(call => call.key)).toEqual(['recovery-case:' + f.requestId, 'recovery-case:' + f.requestId])
  } finally { await sql.end() }
})

it('LARK-AUTH-RECOVERY-014: expiry before or during registration discards candidate, clears private material and never exposes an executable grant', async () => {
  for (const duringIo of [false, true]) {
    const f = await fixture('reset_password', false, false), db = service.db.admin
    const expire = async () => { await db`UPDATE feishu_admin.account_recovery_request SET expires_at=now()-interval '1 second' WHERE public_id=${f.requestId}` }
    if (duringIo) registerHook = expire; else await expire()
    expect(await runWorker()).toBe(true)
    const state = await f.state(); expect(state).toMatchObject({ status: 'expired', work_case_status: 'expired', work_case_ref: null, submitted_details_ciphertext: null })
    expect(await post(f.browser, 'RECOVERY_STATUS', { request_id: f.requestId, lookup_secret: f.lookupSecret })).toMatchObject({ ok: true, data: { status: 'expired' } })
    expect(await db`SELECT id FROM feishu_admin.account_recovery_execution`).toHaveLength(0)
  }
  expect(registrations).toHaveLength(1)
})

it('LARK-AUTH-RECOVERY-015: scoped cursor cannot be moved between reviewers or filters and an unassigned case is not enumerable', async () => {
  const f = await fixture(), g = await fixture(), authorization = f.reviewers[0]!.authorization
  const first = await staff('SUPPORT_RECOVERY_LIST', authorization, { limit: '1' })
  expect(first, JSON.stringify(first)).toMatchObject({ ok: true, data: { items: [{ request_id: f.requestId }] } })
  expect(first.data.next_cursor).toEqual(expect.any(String))
  const second = await staff('SUPPORT_RECOVERY_LIST', authorization, { limit: '1', cursor: first.data.next_cursor })
  expect(second, JSON.stringify(second)).toMatchObject({ ok: true, data: { items: [{ request_id: g.requestId }], next_cursor: null } })
  for (const [token, query] of [[f.reviewers[1]!.authorization, { limit: '1', cursor: first.data.next_cursor }], [authorization, { limit: '2', cursor: first.data.next_cursor }], [authorization, { limit: '1', status: 'approved', cursor: first.data.next_cursor }]] as const) {
    expect(await staff('SUPPORT_RECOVERY_LIST', token, query)).toMatchObject({ ok: false, error: { code: 'INVALID_CURSOR' } })
  }
  cases.get(f.requestId)!.reviewers.clear(); cases.get(g.requestId)!.reviewers.clear()
  expect(await staff('SUPPORT_RECOVERY_LIST', authorization)).toMatchObject({ ok: true, data: { items: [], next_cursor: null } })
  expect(await staff('SUPPORT_RECOVERY_DETAIL', authorization, { request_id: f.requestId })).toMatchObject({ ok: false, error: { code: 'TRUSTED_VERIFICATION_REQUIRED' } })
})

it('LARK-AUTH-RECOVERY-016: new grant revokes previous grant and provider outage, expired grant and expired request cannot consume authorization', async () => {
  const f = await fixture(); await prepare(f); await approve(f)
  const operation = { action: 'reset_password', new_password: 'Bound expiry recovery password phrase!' }, old = await grant(f, operation), current = await grant(f, operation), db = service.db.admin
  expect(await post(f.browser, 'RECOVERY_EXECUTE', old.execution)).toMatchObject({ ok: false, error: { code: 'GRANT_CONSUMED' } })
  caseMode = 'unavailable'
  expect(await post(f.browser, 'RECOVERY_EXECUTE', current.execution)).toMatchObject({ ok: false, error: { code: 'RECOVERY_WORK_CASE_UNAVAILABLE' } })
  caseMode = 'normal'
  await db`UPDATE feishu_admin.auth_grant SET expires_at=now()-interval '1 second' WHERE public_id=${current.execution.proof.grant_id}`
  expect(await post(f.browser, 'RECOVERY_EXECUTE', current.execution)).toMatchObject({ ok: false, error: { code: 'GRANT_EXPIRED' } })
  await db`UPDATE feishu_admin.auth_grant SET expires_at=now()+interval '1 minute' WHERE public_id=${current.execution.proof.grant_id}`
  await db`UPDATE feishu_admin.account_recovery_request SET expires_at=now()-interval '1 second' WHERE public_id=${f.requestId}`
  expect(await post(f.browser, 'RECOVERY_EXECUTE', current.execution)).toMatchObject({ ok: false, error: { code: 'RECOVERY_EXPIRED' } })
  expect(await db`SELECT id FROM feishu_admin.account_recovery_execution`).toHaveLength(0)
})

async function command(operation: string, input: unknown, credentials: Record<string, string>) {
  const directory = resolve(process.env.LARK_SPEC_ROOT ?? '../../../mokelay-lark-workspace', 'design/auth/tech-doc/api')
  const get = ['SUPPORT_RECOVERY_LIST', 'SUPPORT_RECOVERY_DETAIL'].includes(operation)
  const query = Object.fromEntries(Object.entries(input as Record<string, unknown>).map(([key, value]) => ['LARK_QUERY_' + key.toUpperCase(), String(value)]))
  const env = { ...process.env, ...credentials, ...(get ? query : { LARK_REQUEST_JSON: JSON.stringify(input) }), LARK_BASE_URL: service.base }
  const result = await promisify(execFile)('sh', [resolve(directory, 'dsl-calls.sh'), operation], { env })
  const body = JSON.parse(result.stdout)
  recordLarkEvidence('http', { source: 'generated-curl', operationId: operation, request: { method: get ? 'GET' : 'POST', path: routes[operation], ...(get ? { query: input } : { body: input }) }, response: { status: 200, body } })
  recordLarkEvidence('documentation', { operationId: operation, openapiSha256: createHash('sha256').update(await readFile(resolve(directory, 'openapi.json'))).digest('hex'), callsSha256: createHash('sha256').update(await readFile(resolve(directory, 'dsl-calls.sh'))).digest('hex') })
  return body
}

it('LARK-AUTH-RECOVERY-017: packaged Web and Worker execute all eight generated curl bindings with actual contact delivery and a committed recovery', async () => {
  const env: NodeJS.ProcessEnv = { ...process.env, LARK_WORKER_DATABASE_URL: service.db.workerUrl }, originalBase = service.base, originalBrowser = service.browser
  delete env.LARK_ASSET_DIR
  const web = await startLarkWeb(env)
  let worker: Awaited<ReturnType<typeof startLarkWorker>> | undefined
  try {
    worker = await startLarkWorker(env); packaged = true; service.base = web.base
    service.browser = async () => {
      const response = await fetch(web.base + routes.AUTH_BOOTSTRAP), body = await response.json(); expect(body).toMatchObject({ ok: true })
      const cookie = response.headers.get('set-cookie')!.split(';')[0]!, hash = createHash('sha256').update(cookie.split('=')[1]!).digest('hex')
      const [row] = await service.db.admin`SELECT id,public_id FROM feishu_admin.browser_session WHERE binding_hash=${hash}`
      return { cookie, csrf: body.data.csrf_token, id: row!.id, publicId: row!.public_id }
    }
    const f = await fixture('reset_password', true)
    const [job] = await service.db.admin`SELECT public_id,state,attempts FROM feishu_admin.platform_job WHERE kind='auth.recovery_case' AND public_id=${f.requestId}`
    expect(job!.state).toBe('succeeded')
    recordLarkEvidence('worker', { runtime: 'packaged Web + Worker', producer: 'RECOVERY_SUBMIT', kind: 'auth.recovery_case', jobId: job!.public_id, state: job!.state, attempts: job!.attempts })
    expect(await post(f.browser, 'RECOVERY_STATUS', { request_id: f.requestId, lookup_secret: f.lookupSecret })).toMatchObject({ ok: true, data: { status: 'submitted' } })
    expect(await staff('SUPPORT_RECOVERY_LIST', f.reviewers[0]!.authorization)).toMatchObject({ ok: true, data: { items: [{ request_id: f.requestId }] } })
    expect(await staff('SUPPORT_RECOVERY_DETAIL', f.reviewers[0]!.authorization, { request_id: f.requestId })).toMatchObject({ ok: true, data: { original_identifier: { value: f.oldEmail } } })
    await prepare(f); await approve(f)
    const g = await grant(f, { action: 'reset_password', new_password: 'Packaged recovery password with new entropy!' })
    expect(await post(f.browser, 'RECOVERY_EXECUTE', g.execution)).toMatchObject({ ok: true, data: { result: 'completed' } })
    expect((await f.state()).status).toBe('fulfilled')
    expect(await service.db.admin`SELECT id FROM feishu_admin.account_recovery_execution`).toHaveLength(1)
  } finally { packaged = false; service.base = originalBase; service.browser = originalBrowser; if (worker) await stopLarkProcess(worker.child); await stopLarkProcess(web.child) }
}, 120000)

it('LARK-AUTH-RECOVERY-018: restricted database roles isolate staff tenant routes, clear context and deny Worker evidence and lookup secrets', async () => {
  const f=await fixture(),g=await fixture(),app=await roleProbe(),worker=await roleProbe(service.db.workerUrl)
  try {
    expect(await app.call('resolve_recovery_target_route',[f.account.account.public_id])).toHaveLength(0)
    await app.context('staff_scope','workforce')
    expect(await app.call('resolve_recovery_target_route',[f.account.account.public_id])).toEqual([{tenant_id:f.account.tenant.id}])
    expect(await app.read('SELECT id FROM feishu_admin.tenant_account')).toHaveLength(0)
    await app.context('tenant_id',f.account.tenant.id)
    expect(await app.read('SELECT public_id FROM feishu_admin.tenant_account')).toEqual([{public_id:f.account.account.public_id}])
    expect(await app.read('SELECT id FROM feishu_admin.tenant_account WHERE public_id=?',[g.account.account.public_id])).toHaveLength(0)
    await app.context('tenant_id','');await app.context('staff_scope','')
    expect(await app.read('SELECT id FROM feishu_admin.tenant_account')).toHaveLength(0)
    expect(await app.call('resolve_recovery_target_route',[f.account.account.public_id])).toHaveLength(0)
    expect(await app.read('SELECT id FROM feishu_admin.support_reviewer')).toHaveLength(0)
    await expectRoleDenied(worker.read('SELECT submitted_details_ciphertext FROM feishu_admin.account_recovery_request'))
    await expectRoleDenied(worker.read('SELECT lookup_token_hash FROM feishu_admin.account_recovery_request'))
    await expectRoleDenied(worker.call('resolve_recovery_target_route',[f.account.account.public_id]))
    await worker.context('worker_scope','1')
    expect(await worker.read('SELECT public_id FROM feishu_admin.account_recovery_request WHERE public_id=?',[f.requestId])).toEqual([{public_id:f.requestId}])
  } finally {await app.close();await worker.close()}
})

it('LARK-AUTH-RECOVERY-019: submission secret is returned once, same-key conflict and challenge reuse reject without duplicating encrypted requests or Jobs', async () => {
  const f = await fixture(), db = service.db.admin
  expect(await post(f.browser, 'RECOVERY_SUBMIT', f.submission, f.submissionKey)).toMatchObject({ ok: false, error: { code: 'RECOVERY_LOOKUP_UNAVAILABLE', details: { request_id: f.requestId } } })
  expect(await post(f.browser, 'RECOVERY_SUBMIT', { ...f.submission, details: 'Changed private explanation' }, f.submissionKey)).toMatchObject({ ok: false, error: { code: 'IDEMPOTENCY_CONFLICT' } })
  expect(await post(f.browser, 'RECOVERY_SUBMIT', f.submission)).toMatchObject({ ok: false, error: { code: 'CONTACT_NOT_VERIFIED' } })
  expect(await db`SELECT id FROM feishu_admin.account_recovery_request`).toHaveLength(1)
  expect(await db`SELECT id FROM feishu_admin.platform_job WHERE kind='auth.recovery_case'`).toHaveLength(1)
  const state = await f.state()
  expect(state.lookup_token_hash).not.toBe(f.lookupSecret)
  expect(Buffer.from(state.submitted_details_ciphertext).toString()).not.toContain(f.submission.details)
  expect(JSON.stringify(await db`SELECT result_payload FROM feishu_admin.auth_idempotency`)).not.toContain(f.lookupSecret)
})


// The operator transport has no HTTP route; these commands execute the same
// immutable DSL release using a named, independently restricted PostgreSQL login.
async function retryEnvelope(jobId: string) {
  const [job] = await service.db.admin`SELECT row_version FROM feishu_admin.platform_job WHERE public_id=${jobId}`
  return { command: 'platform.jobs.retry', params: { job_id: jobId, expected_version: String(job!.row_version), key: randomUUID(), reason: 'Provider restored after controlled outage' } }
}
async function retryJob(input: Awaited<ReturnType<typeof retryEnvelope>>, sql = operatorSql) {
  return await executeOperatorCommand(sql, input, await service.application.snapshot(), service.application.runtime)
}
async function failedCase(exhaust = false) {
  const f = await fixture('reset_password', false, false), db = service.db.admin
  if (exhaust) {
    caseMode = 'unavailable'
    for (let i = 0; i < 5; i++) {
      await db`UPDATE feishu_admin.platform_job SET available_at=clock_timestamp() WHERE public_id=${f.requestId}`
      expect(await runWorker()).toBe(true)
    }
    caseMode = 'normal'
  } else {
    // State fixture for denial/atomicity checks. End-to-end exhaustion is tested separately.
    await db`UPDATE feishu_admin.platform_job SET state='dead',attempts=5,finished_at=now(),last_error_code='RECOVERY_WORK_CASE_UNAVAILABLE',row_version=row_version+1 WHERE public_id=${f.requestId}`
    await db`UPDATE feishu_admin.account_recovery_request SET work_case_status='failed',decision_summary='RECOVERY_WORK_CASE_UNAVAILABLE',row_version=row_version+1 WHERE public_id=${f.requestId}`
  }
  expect((await f.state()).work_case_status).toBe('failed')
  return f
}
it('LARK-AUTH-OPERATOR-001: real exhaustion, audited private retry and Worker preserve provider idempotency, absolute attempts and proof expiry', async () => {
  const f = await failedCase(true), db = service.db.admin, prior = await f.state(), input = await retryEnvelope(f.requestId)
  const [before] = await db`SELECT * FROM feishu_admin.platform_job WHERE public_id=${f.requestId}`
  const accepted = await retryJob(input)
  expect(accepted).toMatchObject({ ok: true, data: { accepted: true, job_id: f.requestId, queued_version: Number(input.params.expected_version) + 1 } })
  expect((await f.state())).toMatchObject({ status: 'submitted', work_case_status: 'pending', expires_at: prior.expires_at, verification_hash: prior.verification_hash })
  expect(await runWorker()).toBe(true)
  expect((await f.state())).toMatchObject({ status: 'submitted', work_case_status: 'registered', expires_at: prior.expires_at })
  expect((await db`SELECT state,attempts,retry_base_attempts,manual_retry_generation,created_at,payload FROM feishu_admin.platform_job WHERE public_id=${f.requestId}`)[0])
    .toMatchObject({ state: 'succeeded', attempts: 6, retry_base_attempts: 5, manual_retry_generation: 1, created_at: before!.created_at, payload: before!.payload })
  expect(await retryJob(input)).toEqual(accepted)
  await expect(retryJob({ ...input, params: { ...input.params, reason: 'Changed request' } })).rejects.toMatchObject({ data: { code: 'JOB_RETRY_KEY_CONFLICT' } })
  expect(registrations).toHaveLength(6)
  expect(new Set(registrations.map(call => call.key))).toEqual(new Set(['recovery-case:' + f.requestId]))
  expect(await db`SELECT operator_id FROM feishu_admin.auth_event WHERE event_type='platform.job.retry'`).toEqual([{ operator_id: 'lark_test_operator' }])
  expect(await db`SELECT id FROM feishu_admin.platform_consumer_receipt WHERE consumer='platformjobs.manual_retry'`).toHaveLength(1)
  expect(await db`SELECT id FROM feishu_admin.account_recovery_review`).toHaveLength(0)
  expect(await db`SELECT id FROM feishu_admin.auth_grant`).toHaveLength(0)
  recordLarkEvidence('worker', { transport: 'private operator', command: input.command, kind: 'auth.recovery_case', cumulativeAttempts: 6, manualGeneration: 1, proofExpiryPreserved: true })
}, 30000)

it('LARK-AUTH-OPERATOR-002: concurrent recovery commands commit one reset, audit and receipt and replay the same accepted version', async () => {
  const f = await failedCase(), input = await retryEnvelope(f.requestId), before = await f.state()
  const results = await Promise.all(Array.from({ length: 4 }, () => retryJob(input)))
  results.forEach(value => expect(value).toEqual(results[0]))
  expect((await f.state()).row_version).toBe(String(Number(before.row_version) + 1))
  expect(await service.db.admin`SELECT id FROM feishu_admin.auth_event WHERE event_type='platform.job.retry'`).toHaveLength(1)
  expect(await service.db.admin`SELECT id FROM feishu_admin.platform_consumer_receipt WHERE consumer='platformjobs.manual_retry'`).toHaveLength(1)
})

it('LARK-AUTH-OPERATOR-003: audit failure rolls back domain reset, queued job and receipt together', async () => {
  const f = await failedCase(), db = service.db.admin, input = await retryEnvelope(f.requestId), before = await f.state()
  await db.unsafe(`CREATE FUNCTION feishu_admin.test_operator_audit_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.event_type='platform.job.retry' THEN RAISE EXCEPTION 'controlled audit failure'; END IF; RETURN NEW; END $$`)
  await db.unsafe('CREATE TRIGGER test_operator_audit BEFORE INSERT ON feishu_admin.auth_event FOR EACH ROW EXECUTE FUNCTION feishu_admin.test_operator_audit_failure()')
  try {
    await expect(retryJob(input)).rejects.toThrow()
    expect((await f.state())).toMatchObject({ work_case_status: 'failed', row_version: before.row_version })
    expect((await db`SELECT state,manual_retry_generation,row_version FROM feishu_admin.platform_job WHERE public_id=${f.requestId}`)[0]).toEqual({ state: 'dead', manual_retry_generation: 0, row_version: input.params.expected_version })
    expect(await db`SELECT id FROM feishu_admin.platform_consumer_receipt WHERE consumer='platformjobs.manual_retry'`).toHaveLength(0)
  } finally { await db.unsafe('DROP TRIGGER test_operator_audit ON feishu_admin.auth_event'); await db.unsafe('DROP FUNCTION feishu_admin.test_operator_audit_failure()') }
  expect(await retryJob(input)).toMatchObject({ ok: true })
})

it('LARK-AUTH-OPERATOR-004: expiry, domain state, version, generation and task state fail closed', async () => {
  const db = service.db.admin
  const expired = await failedCase(); await db`UPDATE feishu_admin.account_recovery_request SET expires_at=now()-interval '1 second' WHERE public_id=${expired.requestId}`
  await expect(retryJob(await retryEnvelope(expired.requestId))).rejects.toMatchObject({ data: { code: 'JOB_RETRY_EXPIRED' } })
  const domain = await failedCase(); await db`UPDATE feishu_admin.account_recovery_request SET status='rejected' WHERE public_id=${domain.requestId}`
  await expect(retryJob(await retryEnvelope(domain.requestId))).rejects.toMatchObject({ data: { code: 'JOB_RETRY_DOMAIN_STATE' } })
  const stale = await failedCase(), old = await retryEnvelope(stale.requestId); await db`UPDATE feishu_admin.platform_job SET row_version=row_version+1 WHERE public_id=${stale.requestId}`
  await expect(retryJob(old)).rejects.toMatchObject({ data: { code: 'JOB_RETRY_CONFLICT' } })
  const limit = await failedCase(); await db`UPDATE feishu_admin.platform_job SET manual_retry_generation=100 WHERE public_id=${limit.requestId}`
  await expect(retryJob(await retryEnvelope(limit.requestId))).rejects.toMatchObject({ data: { code: 'JOB_RETRY_LIMIT' } })
  expect((await limit.state()).work_case_status).toBe('failed')
  for (const state of ['pending', 'succeeded']) {
    const f = await failedCase(); await db`UPDATE feishu_admin.platform_job SET state=${state} WHERE public_id=${f.requestId}`
    await expect(retryJob(await retryEnvelope(f.requestId))).rejects.toMatchObject({ data: { code: 'JOB_RETRY_NOT_DEAD' } })
  }
  expect(await db`SELECT id FROM feishu_admin.auth_event WHERE event_type='platform.job.retry'`).toHaveLength(0)
})

it('LARK-AUTH-OPERATOR-005: independent login cannot read credentials, revive proof, reset attempts or expose the command over HTTP', async () => {
  const f=await failedCase(),input=await retryEnvelope(f.requestId)
  const web=service.db.dialect==='mysql'?await MysqlWorkerDatabase.open(process.env.Lark_DATABASE_URL!,1,'web'):postgres(process.env.Lark_DATABASE_URL!,{max:1})
  const worker=await openWorkerDatabase(service.db.workerUrl,1),operator=await roleProbe(operatorUrl)
  try {
    for(const connection of [web,worker]) await expect(retryJob(input,connection)).rejects.toMatchObject({data:{code:'RUNTIME_CAPABILITY_DENIED'}})
    if(service.db.dialect==='mysql') {
      const root=new URL(service.db.workerUrl);root.username='root';root.password=''
      await expect(openOperatorDatabase(root.toString())).rejects.toMatchObject({data:{code:'RUNTIME_CONTEXT_INVALID'}})
    } else await expect(retryJob(input,service.db.admin)).rejects.toMatchObject({data:{code:'RUNTIME_CAPABILITY_DENIED'}})
    await expect(executeOperatorCommand(operatorSql,{...input,operator:{id:'forged'}},await service.application.snapshot(),service.application.runtime)).rejects.toThrow('Invalid operator command')
    await expect(retryJob({...input,params:{...input.params,actor:'forged'}} as typeof input)).rejects.toThrow()
    await operator.context('operator_scope','jobs');await operator.context('auth_flow_scope','pre_auth')
    expect(await operator.read('SELECT public_id FROM feishu_admin.auth_delivery')).toEqual([])
    for(const query of ['SELECT verifier FROM feishu_admin.tenant_account_credential',
      service.db.dialect==='mysql'?"UPDATE feishu_admin.account_recovery_request SET expires_at=now()+INTERVAL 10 DAY":"UPDATE feishu_admin.account_recovery_request SET expires_at=now()+interval '10 days'",
      'UPDATE feishu_admin.platform_job SET attempts=0']) await expectRoleDenied(operator.read(query))
    await expect(operator.read("UPDATE feishu_admin.platform_job SET state='pending' WHERE public_id=?",[f.requestId])).rejects.toMatchObject({code:service.db.dialect==='mysql'?'ER_SIGNAL_EXCEPTION':'42501'})
    expect((await service.application.snapshot()).manifest.http.some(entry=>entry.uuid==='platformjobs__retry')).toBe(false)
    const response=await fetch(service.base+'/api/lark/platformjobs__retry',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(input.params)})
    expect((await response.json()).ok).toBe(false)
  } finally {await operator.close();await web.end();await worker.end()}
})

it('LARK-AUTH-OPERATOR-006: cleanup requeue keeps original payload/deadlines and cannot recover delivery jobs through the maintenance role', async () => {
  const db = service.db.admin
  for (const kind of ['auth.vault_cleanup', 'auth.refresh_cleanup', 'auth.sso_cleanup', 'auth.retention']) {
    const id = randomUUID(), payload = { reference: randomUUID(), original_deadline: '2026-01-01T00:00:00Z' }
    await db`INSERT INTO feishu_admin.platform_job(public_id,kind,source_event_id,dedupe_key,payload,state,attempts,max_attempts,finished_at,created_at) VALUES (${id},${kind},${id},${id},${db.json(payload)},'dead',5,5,now(),now()-interval '30 days')`
    expect(await retryJob(await retryEnvelope(id))).toMatchObject({ ok: true })
    expect((await db`SELECT state,attempts,retry_base_attempts,payload FROM feishu_admin.platform_job WHERE public_id=${id}`)[0]).toEqual({ state: 'pending', attempts: 5, retry_base_attempts: 5, payload })
  }
  const id = randomUUID()
  await db`INSERT INTO feishu_admin.platform_job(public_id,kind,source_event_id,dedupe_key,payload,state,attempts,finished_at) VALUES (${id},'auth.delivery',${id},${id},'{}','dead',5,now())`
  await expect(retryJob(await retryEnvelope(id))).rejects.toMatchObject({ data: { code: 'JOB_NOT_FOUND' } })
})

async function packagedRetry(input: unknown) {
  const child = spawn('/bin/sh', [resolve('../../../mokelay-lark-workspace/design/auth/tech-doc/api/job-retry.sh')], { env: { ...process.env, LARK_SERVER_DIR: process.cwd(), LARK_OPERATOR_DATABASE_URL: operatorUrl }, stdio: ['pipe', 'pipe', 'pipe'] })
  let stdout = '', stderr = ''; child.stdout.on('data', chunk => { stdout += chunk }); child.stderr.on('data', chunk => { stderr += chunk })
  const timer = setTimeout(() => child.kill('SIGKILL'), 60000)
  try {
    const exited = new Promise<number | null>((done, reject) => { child.once('error', reject); child.once('exit', done) })
    child.stdin.end(JSON.stringify(input)); const code = await exited
    if (code !== 0) throw new Error(`Operator exit ${code}: ${stdout.slice(-2000)} ${stderr.slice(-1000)}`)
    const response = JSON.parse(stdout)
    recordLarkEvidence('worker', { runtime: 'packaged private operator', exitCode: code, response }); recordLarkEvidence('documentation', { script: 'design/auth/tech-doc/api/job-retry.sh', exitCode: code, response })
    return response
  } finally { clearTimeout(timer); await stopLarkProcess(child) }
}
it('LARK-AUTH-PACKAGED-OPERATOR-001: packaged private stdin command and packaged Worker recover a real dead case without a public endpoint', async () => {
  const f = await failedCase(true), input = await retryEnvelope(f.requestId), accepted = await packagedRetry(input)
  expect(accepted).toMatchObject({ ok: true, data: { accepted: true, job_id: f.requestId } })
  const worker = await startLarkWorker({ ...process.env, LARK_WORKER_DATABASE_URL: service.db.workerUrl })
  try {
    const deadline = Date.now() + 15000
    while ((await f.state()).work_case_status !== 'registered' && Date.now() < deadline) await new Promise(done => setTimeout(done, 100))
    expect((await f.state())).toMatchObject({ status: 'submitted', work_case_status: 'registered' })
    expect((await service.db.admin`SELECT state,attempts,manual_retry_generation FROM feishu_admin.platform_job WHERE public_id=${f.requestId}`)[0]).toEqual({ state: 'succeeded', attempts: 6, manual_retry_generation: 1 })
    expect(await packagedRetry(input)).toEqual(accepted)
  } finally { await stopLarkProcess(worker.child) }
}, 180000)

it('LARK-AUTH-OPERATOR-007: a pre-retry claim cannot renew or commit after manual recovery creates a new generation', async () => {
 const f = await fixture('reset_password', false, false), db = service.db.admin, sql = await openWorkerDatabase(service.db.workerUrl, 2)
 try {
  await db`UPDATE feishu_admin.platform_job SET attempts=4 WHERE public_id=${f.requestId}`
  const store = workerJobStore(sql, 'stale-operator-test'), stale = (await store.claim('auth.recovery_case'))!
  expect(stale.attempts).toBe(5); expect(await store.fail(stale, 'CONTROLLED_PROVIDER_FAILURE', 0)).toBe(true)
  expect(await retryJob(await retryEnvelope(f.requestId))).toMatchObject({ ok: true })
  const replacement = (await store.claim('auth.recovery_case'))!
  expect(replacement.lease_token).not.toBe(stale.lease_token); expect(replacement.attempts).toBe(6)
  expect(await store.renew(stale)).toBe(false)
  await expect(store.complete(stale, 'a'.repeat(64), async tx => { if(tx instanceof MysqlWorkerTransaction) await tx.query("UPDATE account_recovery_request SET work_case_status='failed' WHERE public_id=?",[f.requestId]);else await tx`UPDATE feishu_admin.account_recovery_request SET work_case_status='failed' WHERE public_id=${f.requestId}`; return {} })).rejects.toMatchObject({ code: 'JOB_LEASE_LOST' })
  expect((await f.state()).work_case_status).toBe('pending')
  expect(await store.renew(replacement)).toBe(true)
  expect((await f.state()).status).toBe('submitted')
 } finally { await sql.end() }
})

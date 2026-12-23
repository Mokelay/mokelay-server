import { createHmac, timingSafeEqual } from 'node:crypto'
import { mokelayError } from 'mokelay-server-core/utils/mokelay-error'
import { assertExecutionActive, type ExecutionContext } from 'mokelay-server-core/utils/execution-context'
import type { OrchestrationHandlerOptions } from 'mokelay-server-core/utils/orchestration-schema'

export type FileScannerConfiguration = {
  url: string
  token: string
  storageProfile: string
  bucket: string
  timeoutMs?: number
  allowLoopbackTest?: boolean
}

const unavailable = (): never => { throw mokelayError('RUNTIME_CONTEXT_INVALID', '文件扫描服务配置缺失或无效。', 503) }
export function parseFileScannerConfiguration(raw: unknown): FileScannerConfiguration {
  let value: unknown
  try { value = typeof raw === 'string' && raw.length <= 16384 ? JSON.parse(raw) : raw } catch { return unavailable() }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return unavailable()
  const c = value as Record<string, unknown>
  if (Object.keys(c).some(key => !['url', 'token', 'storageProfile', 'bucket', 'timeoutMs', 'allowLoopbackTest'].includes(key))
    || typeof c.url !== 'string' || c.url.length > 2048 || c.url !== c.url.trim() || /[\u0000-\u0020\u007f]/.test(c.url)
    || typeof c.token !== 'string' || !/^[\x21-\x7e]{16,4096}$/.test(c.token)
    || typeof c.storageProfile !== 'string' || !/^[a-z][a-z0-9._-]{0,63}$/.test(c.storageProfile)
    || typeof c.bucket !== 'string' || !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(c.bucket) || c.bucket.includes('..')
    || (c.allowLoopbackTest !== undefined && typeof c.allowLoopbackTest !== 'boolean')
    || (c.timeoutMs !== undefined && (!Number.isSafeInteger(c.timeoutMs) || Number(c.timeoutMs) < 1 || Number(c.timeoutMs) > 30000))) return unavailable()
  let url: URL
  try { url = new URL(c.url) } catch { return unavailable() }
  if (url.username || url.password || url.search || url.hash
    || (url.protocol !== 'https:' && !(c.allowLoopbackTest === true && url.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(url.hostname)))) return unavailable()
  return { url: url.href, token: c.token, storageProfile: c.storageProfile, bucket: c.bucket,
    timeoutMs: c.timeoutMs === undefined ? 10000 : Number(c.timeoutMs), allowLoopbackTest: c.allowLoopbackTest === true }
}

/** Configuration and identity headers are host-owned. The approved scanner must
 * enforce these headers, resolve only its own private storage profile/bucket,
 * and inspect the exact key/version bytes before signing off on their digest.
 * No URL, credential or caller-selected header is accepted by the DSL block. */
export function createFileScannerTarget(configuration: () => FileScannerConfiguration): NonNullable<OrchestrationHandlerOptions['resolveHttpTarget']> {
  return async (reference, module, context) => {
    const tenant = context.principal?.tenantId
    if (reference !== 'lark.files.scan' || module !== 'files' || context.entrypoint !== 'worker'
      || context.job?.kind !== 'files.scan' || context.job.phase !== 'prepare' || (context.job.workerRole ?? 'default') !== 'default'
      || !tenant || !/^[1-9][0-9]{0,18}$/.test(tenant) || context.principal?.accountId || context.principal?.memberId
      || context.databaseScope?.worker !== true || context.databaseScope.authFlow || context.databaseScope.routingTenantId || context.databaseScope.subject
      || context.browser || context.service || context.staff || context.operator || context.protocol) {
      throw mokelayError('RUNTIME_CAPABILITY_DENIED', '扫描目标只供当前领取的文件扫描任务准备阶段使用。', 403)
    }
    if (context.signal?.aborted || (context.deadline !== undefined && context.deadline <= Date.now())) throw mokelayError('RUNTIME_DEADLINE_EXCEEDED', '扫描任务执行已取消或超过期限。', 408)
    const c = parseFileScannerConfiguration(configuration())
    return { url: c.url, method: 'POST', timeoutMs: c.timeoutMs!, maxResponseBytes: 4096,
      headers: { authorization: `Bearer ${c.token}`, 'x-mokelay-profile': 'scan', 'x-mokelay-source': 'worker', 'x-mokelay-tenant': tenant,
        'x-mokelay-job': context.job.publicId, 'x-mokelay-lease': context.job.token,
        'x-mokelay-storage-profile': c.storageProfile, 'x-mokelay-storage-bucket': c.bucket } }
  }
}

const positive = /^[1-9][0-9]{0,18}$/
const inspectReference = /^lark\.files\.inspect:([1-9][0-9]{0,18}):([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}):([A-Za-z0-9_-]{43})$/
const denied = (): never => { throw mokelayError('RUNTIME_CAPABILITY_DENIED', '扫描读取来源证明无效。', 403) }

/** The host-approved completion authorization Fragment issues a request-bound
 * proof only inside its established owner-member scope. The URL resolver checks
 * this proof without trusting a caller-selected object key or owner header. */
export function createFileInspectionAuthority(rawKey: Uint8Array, configuration: () => FileScannerConfiguration) {
  if (!(rawKey instanceof Uint8Array) || rawKey.length !== 32) throw mokelayError('RUNTIME_CONTEXT_INVALID', '扫描能力密钥配置无效。', 503)
  const key = Buffer.from(rawKey)
  function actor(module: string, context: ExecutionContext) {
    assertExecutionActive(context)
    const p = context.principal, s = context.databaseScope
    if (module !== 'files' || context.entrypoint !== 'http' || !p?.accountId || !p.memberId || !context.releaseId
      || !positive.test(p.tenantId) || !positive.test(p.accountId) || !positive.test(p.memberId)
      || context.service || context.staff || context.operator || context.job || context.protocol
      || s?.authFlow || s?.worker || s?.routingTenantId || s?.service || s?.staff || s?.operator) return denied()
    return p
  }
  function derive(module: string, context: ExecutionContext, owner: string) {
    const p = actor(module, context)
    if (!positive.test(owner)) return denied()
    return createHmac('sha256', key).update(JSON.stringify(['lark.files.inspect.v1', context.traceId, context.releaseId,
      p.tenantId, p.memberId, p.accountId, p.authVersion ?? null, 'inspect', owner])).digest()
  }
  return {
    resolveCredential(reference: string, operation: string, module: string, context: ExecutionContext): Uint8Array {
      const scope = context.databaseScope?.subject
      if (reference !== 'lark.files.inspect' || operation !== 'hmac' || !scope || !scope.memberId
        || !positive.test(scope.memberId) || Object.keys(scope).sort().join(',') !== 'memberId,tenantId') return denied()
      return derive(module, context, scope.tenantId)
    },
    async resolveTarget(reference: string, module: string, context: ExecutionContext) {
      const match = inspectReference.exec(reference)
      if (!match || context.databaseScope?.subject) return denied()
      const objectKey = `lark/${match[1]}/objects/${match[2]}`, expected = createHmac('sha256', derive(module, context, match[1]!)).update(objectKey).digest(), supplied = Buffer.from(match[3]!, 'base64url')
      if (supplied.length !== 32 || supplied.toString('base64url') !== match[3] || !timingSafeEqual(supplied, expected)) return denied()
      const c = parseFileScannerConfiguration(configuration()), p = context.principal!
      return { url: c.url, method: 'POST' as const, timeoutMs: c.timeoutMs!, maxResponseBytes: 4096,
        headers: { authorization: `Bearer ${c.token}`, 'x-mokelay-profile': 'inspect', 'x-mokelay-source': 'authenticated',
          'x-mokelay-tenant': p.tenantId, 'x-mokelay-member': p.memberId!, 'x-mokelay-account': p.accountId!,
          'x-mokelay-owner-tenant': match[1]!, 'x-mokelay-object-key': objectKey,
          'x-mokelay-storage-profile': c.storageProfile, 'x-mokelay-storage-bucket': c.bucket } }
    },
  }
}

/** Only the independently verified mTLS callback can fetch a scan report.
 * The service resolves its stored immutable report for the supplied Job/lease;
 * it must not accept callback verdicts as scan evidence. */
export function createFileScanReportTarget(configuration: () => FileScannerConfiguration): NonNullable<OrchestrationHandlerOptions['resolveHttpTarget']> {
  return async (reference, module, context) => {
    assertExecutionActive(context)
    if (reference !== 'lark.files.scanReport' || module !== 'files' || context.entrypoint !== 'http'
      || context.service?.authentication !== 'mtls' || context.service.binding !== 'files.scan.result'
      || context.databaseScope?.service !== 'mtls' || context.principal || context.browser || context.job || context.staff || context.operator || context.protocol
      || context.databaseScope.authFlow || context.databaseScope.worker || context.databaseScope.staff || context.databaseScope.operator || context.databaseScope.subject) return denied()
    const c = parseFileScannerConfiguration(configuration())
    return { url: c.url, method: 'POST', timeoutMs: c.timeoutMs!, maxResponseBytes: 4096,
      headers: { authorization: `Bearer ${c.token}`, 'x-mokelay-profile': 'scan-report', 'x-mokelay-source': 'mtls',
        'x-mokelay-service-id': context.service.id, 'x-mokelay-service-binding': context.service.binding,
        'x-mokelay-storage-profile': c.storageProfile, 'x-mokelay-storage-bucket': c.bucket } }
  }
}

export const fileScanErrors = {
  FILE_SCAN_UNAVAILABLE: { statusCode: 503, message: '文件扫描服务暂不可用。' },
  FILE_SCAN_RESULT_INVALID: { statusCode: 502, message: '文件扫描报告无效或与当前候选不一致。' },
  FILE_SCAN_OBSOLETE: { statusCode: 409, message: '文件扫描版本、对象状态或任务领取已失效。' },
}

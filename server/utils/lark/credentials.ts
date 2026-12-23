import { requestApprovedJson } from 'mokelay-server-core/utils/blocks/httpRequest'
import { mokelayError } from 'mokelay-server-core/utils/mokelay-error'
import type { ExecutionContext } from 'mokelay-server-core/utils/execution-context'
import type { ApprovedHttpTarget } from 'mokelay-server-core/utils/orchestration-schema'

export const larkTotpReference = /^vault:\/\/lark\/auth\/totp\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/** Provider addresses and credentials come only from deployment configuration. */
export function approvedAuthProvider(urlVariable: string, tokenVariable: string, maxResponseBytes = 4096): ApprovedHttpTarget {
  const configured = process.env[urlVariable]
  if (!configured) throw mokelayError('RUNTIME_CONTEXT_INVALID', '尚未配置认证供应商。', 503)
  let url: URL
  try { url = new URL(configured) } catch { throw mokelayError('RUNTIME_CONTEXT_INVALID', '认证供应商地址无效。', 503) }
  const loopback = ['127.0.0.1', '[::1]'].includes(url.hostname)
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) || url.username || url.password || url.hash) throw mokelayError('RUNTIME_CONTEXT_INVALID', '认证供应商需要受控 HTTPS 地址，回环测试服务除外。', 503)
  const token = process.env[tokenVariable]
  if (!loopback && !token) throw mokelayError('RUNTIME_CONTEXT_INVALID', '认证供应商缺少访问凭据。', 503)
  return { url: url.href, method: 'POST', headers: token ? { authorization: `Bearer ${token}` } : {}, timeoutMs: 5000, maxResponseBytes }
}

/** Read-only vault adapter. Secret bytes never become a DSL value or log entry. */
export async function resolveLarkTotp(reference: string, context: ExecutionContext): Promise<Uint8Array> {
  const tenantId = context.principal?.tenantId ?? context.databaseScope?.routingTenantId
  if (!larkTotpReference.test(reference) || !tenantId) throw mokelayError('RUNTIME_CAPABILITY_DENIED', 'TOTP 凭据没有有效租户分区。', 403)
  const result = await requestApprovedJson(approvedAuthProvider('LARK_AUTH_VAULT_RESOLVE_URL', 'LARK_AUTH_VAULT_API_TOKEN'), { body: { reference, tenant_id: tenantId } }, context)
  const data = result.data as Record<string, unknown> | null
  if (result.status !== 200 || result.errorCode || !data || typeof data !== 'object' || Array.isArray(data)
    || Object.keys(data).sort().join(',') !== 'reference,secret_base64,tenant_id'
    || data.reference !== reference || data.tenant_id !== tenantId || typeof data.secret_base64 !== 'string'
    || !/^[A-Za-z0-9+/]+={0,2}$/.test(data.secret_base64) || data.secret_base64.length > 88) {
    throw mokelayError('RUNTIME_CONTEXT_INVALID', 'TOTP 凭据暂不可用。', 503)
  }
  const secret = Buffer.from(data.secret_base64, 'base64')
  if (secret.length < 16 || secret.length > 64 || secret.toString('base64') !== data.secret_base64) throw mokelayError('RUNTIME_CONTEXT_INVALID', 'TOTP 凭据格式无效。', 503)
  return secret
}

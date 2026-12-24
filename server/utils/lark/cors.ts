import { appendResponseHeader, getHeader, setResponseHeader, setResponseStatus, type H3Event } from 'h3'
import type { ApplicationRelease } from 'mokelay-server-core/utils/application-release'
import { larkPublicOrigins } from './origins'

const legacyEndpoints = new Set(['reimbursement_init', 'reimbursement_submit', 'reimbursement_save_draft'])
export const isLarkApi = (id: string) => !legacyEndpoints.has(id)

const requestHeaders = new Set([
  'accept', 'authorization', 'cache-control', 'content-type', 'idempotency-key', 'if-match',
  'pragma', 'range', 'x-account-context', 'x-csrf-token',
])
const exposedHeaders = 'Accept-Ranges, Content-Disposition, Content-Range, ETag, Retry-After, X-Request-Id'

/**
 * Select the origin policy from the pinned release before authentication, so the
 * browser can read business errors too. Only a preflight ends the request here.
 * Service callers and IdP redirects do not participate in browser CORS.
 */
export function handleLarkPreflight(
  event: H3Event,
  entry: Pick<ApplicationRelease['http'][number], 'auth' | 'protocolPolicy' | 'method'>,
  staffOrigins?: readonly string[],
): boolean {
  const origin = getHeader(event, 'origin')
  const preflight = event.method === 'OPTIONS'
  appendResponseHeader(event, 'Vary', 'Origin')
  if (preflight) appendResponseHeader(event, 'Vary', 'Access-Control-Request-Method, Access-Control-Request-Headers')

  const browser = entry.auth !== 'service' && !entry.protocolPolicy?.startsWith('auth.sso.')
  const allowed = origin && browser && (entry.auth === 'staff' ? staffOrigins : larkPublicOrigins())?.includes(origin)
  if (preflight) {
    const requested = getHeader(event, 'access-control-request-headers')
    const names = requested?.split(',').map(name => name.trim().toLowerCase()) ?? []
    if (!allowed || getHeader(event, 'access-control-request-method') !== entry.method ||
        names.some(name => !requestHeaders.has(name))) {
      setResponseStatus(event, 403)
      return true
    }
    setResponseHeader(event, 'Access-Control-Allow-Methods', entry.method)
    if (names.length) setResponseHeader(event, 'Access-Control-Allow-Headers', names.join(', '))
  }
  if (origin && allowed) {
    setResponseHeader(event, 'Access-Control-Allow-Origin', origin)
    if (entry.auth !== 'staff') setResponseHeader(event, 'Access-Control-Allow-Credentials', 'true')
    if (!preflight) setResponseHeader(event, 'Access-Control-Expose-Headers', exposedHeaders)
  }
  if (preflight) setResponseStatus(event, 204)
  return preflight
}

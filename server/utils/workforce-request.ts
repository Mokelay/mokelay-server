import type { StaffProof } from './staff-jwt'

export type StaffTokenIntrospection = (token: string, signal: AbortSignal) => Promise<unknown>
export type RequestHeaders = Readonly<Record<string, string | undefined>>
const fail = (): never => { throw new Error('INVALID_STAFF_PROOF') }

/** Protocol adapter: provider proof and live session introspection, no business role promotion. */
export async function verifyWorkforceRequest(headers: RequestHeaders,
  verify: (authorization: string) => Promise<StaffProof>, introspect: StaffTokenIntrospection,
  allowedOrigins: readonly string[] = [], signal?: AbortSignal): Promise<StaffProof> {
  if (!headers.authorization || headers.cookie !== undefined || headers['x-account-context'] !== undefined || headers['x-verified-staff'] !== undefined || headers['x-staff-id'] !== undefined || headers['x-staff-subject'] !== undefined
    || (headers.origin !== undefined && !allowedOrigins.includes(headers.origin))) return fail()
  const proof = await verify(headers.authorization)
  const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 2000)
  const forward = () => controller.abort(signal?.reason)
  signal?.addEventListener('abort', forward, { once: true }); if (signal?.aborted) forward()
  try {
    const result = await introspect(headers.authorization.slice(7), controller.signal)
    if (!result || typeof result !== 'object' || Array.isArray(result) || controller.signal.aborted) return fail()
    const r = result as Record<string, unknown>
    // The configured provider must identify the exact JWT and session it checked.
    if (r.active !== true || r.iss !== proof.issuer || r.sub !== proof.subject || r.sid !== proof.sessionId || r.jti !== proof.tokenId
      || Object.keys(r).some(key => !['active','iss','sub','sid','jti'].includes(key))) return fail()
    const now = Date.now()
    if (Date.parse(proof.expiresAt) <= now || Date.parse(proof.mfaAt) < now - 300000) return fail()
    return proof
  } catch { return fail() }
  finally { clearTimeout(timer); signal?.removeEventListener('abort', forward) }
}

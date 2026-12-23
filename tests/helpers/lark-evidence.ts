import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect } from 'vitest'

const sensitive = /^join_url$|^ticket$|^connection_ticket$|ticket_hash|discovery_proof|lookup_hmac|normalized_hmac|step.?up.?grant|submitted_details|tenant_hint|evidence_ref|signature|private_key|certificate|code_hash|code_challenge|state_value|nonce|SAMLRequest|SAMLResponse|RelayState|password|secret|token|csrf|authorization|cookie|credential|binding_hash|email|phone|identifier|destination|variables|ciphertext|code_digest|otpauth|scan_payload|code_verifier/i
// A Worker receipt key is <public job UUID>:<lease UUID>. Preserve the
// public join key and an equality proof across SQL rows and Worker evidence.
const receiptKey = /^([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}):([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i
/** URL-bearing responses can embed credentials outside named JSON fields. */
function redactUrl(value: string): string {
  if (/[?#&]invite_token=/i.test(value)) return '[REDACTED]'
  if (!/^(?:https?|wss?):\/\//i.test(value)) return value
  try {
    const url = new URL(value)
    for (const key of [...url.searchParams.keys()]) {
      if (/^(code|state)$/i.test(key) || sensitive.test(key)) url.searchParams.set(key, '[REDACTED]')
    }
    if (url.hash) url.hash = '[REDACTED]'
    if (url.username || url.password) { url.username = '[REDACTED]'; url.password = '[REDACTED]' }
    return url.href
  } catch { return '[INVALID URL OMITTED]' }
}
function redact(value: unknown, depth = 0, parentKey = ''): unknown {
  if (depth > 12) return '[DEPTH LIMIT]'
  if (value instanceof Date) return value.toISOString()
  if (typeof value === 'string') {
    if (parentKey === 'source_event_id' || parentKey === 'receipt_event_id') {
      const match = receiptKey.exec(value)
      if (match) return match[1] + ':sha256:' + createHash('sha256').update(match[2]!).digest('hex')
    }
    const safe = redactUrl(value)
    return safe.length > 4000 ? safe.slice(0, 4000) + '[TRUNCATED]' : safe
  }
  if (Array.isArray(value)) return value.slice(0, 100).map(item => redact(item, depth + 1))
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>
    // Binary snapshots, vectors and CRDT updates are user data even when base64 encoded.
    const documentField = (key: string) =>
      ['state_data', 'state_update', 'state_vector', 'render_json'].includes(key)
      || (key === 'blocks' && record.schema_version === 1)
      || (key === 'payload' && ('update_id' in record || record.type === 'update' || record.type === 'content'))
      || (key === 'body' && 'payload_hash' in record && record.event_type === 'content')
    const factorValue = ['totp', 'recovery_code', 'channel_otp'].includes(String(record.method))
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, (sensitive.test(key) || documentField(key) || (key === 'url' && 'scope' in record && 'role' in record && 'expires_at' in record) || (typeof item === 'string' && /^(?:discovery_)?cursor$/i.test(key)) || (factorValue && key === 'value') || (key === 'codes' && record.requires_acknowledgement === true) || (key === 'code' && typeof item === 'string' && !(parentKey === 'error' && /^[A-Z][A-Z0-9_]{0,99}$/.test(item))) || (key === 'state' && ('code_challenge' in record || 'client_id' in record || 'code' in record))) ? '[REDACTED]' : redact(item, depth + 1, key)]))
  }
  return value
}

let pinnedRelease:{releaseId:string;manifestSha256:string}|undefined
export function recordTestRelease(releaseId:string,manifestSha256:string) {
  if (!/^[0-9a-f]{64}$/.test(manifestSha256)) throw new Error('Missing actual release digest')
  pinnedRelease={releaseId,manifestSha256}
}

/** Test-only evidence. Never enabled by application code or external request flags. */
export function recordLarkEvidence(kind: 'http' | 'websocket' | 'database' | 'worker' | 'documentation' | 'api-data-assertion', value: unknown) {
  const directory = process.env.LARK_EVIDENCE_DIR
  const testName = expect.getState().currentTestName
  if (!directory || !testName) return
  mkdirSync(directory, { recursive: true })
  const dialect = process.env.Lark_DATABASE_URL ? new URL(process.env.Lark_DATABASE_URL).protocol.replace(':', '') : 'unknown'
  writeFileSync(join(directory, randomUUID() + '.json'), JSON.stringify({ pinnedRelease, testName, testFile: expect.getState().testPath, kind, recordedAt: new Date().toISOString(),
    database: { dialect, ...(dialect === 'mysql' ? { name: 'lark', securitySha256: process.env.LARK_MYSQL_SECURITY_SHA256 } : {}) }, value: redact(value) }))
}

/** A route's data evidence is recorded only after the actual value was asserted. */
export function assertLarkApiData(operationId: string, check: string, actual: unknown, expected: unknown) {
  if (!process.env.Lark_DATABASE_URL || new URL(process.env.Lark_DATABASE_URL).protocol !== 'mysql:') throw new Error('MySQL API data evidence requires an actual MySQL runtime')
  expect(actual, operationId + ': ' + check).toEqual(expected)
  recordLarkEvidence('api-data-assertion', { operationId, dialect: 'mysql', database: 'lark', check, status: 'passed', actual, expected })
}

export const auditedFetch: typeof globalThis.fetch = async (input, init) => {
  const response = process.env.LARK_MESSENGER_DOCUMENTED === '1' || process.env.LARK_TASKS_DOCUMENTED === '1' || process.env.LARK_CALENDAR_DOCUMENTED === '1' || process.env.LARK_DOCS_DOCUMENTED === '1'
    ? await (await import('./messenger-documented')).messengerFetch(input, init)
    : await globalThis.fetch(input, init)
  const url = new URL(typeof input === 'string' || input instanceof URL ? String(input) : input.url)
  let body: unknown
  let requestBody: unknown
  if (typeof init?.body === 'string') {
    try { requestBody = JSON.parse(init.body) } catch { requestBody = '[NON-JSON BODY OMITTED]' }
  }
  if (response.headers.get('content-type')?.includes('application/json')) body = await response.clone().json()
  const protocol = url.pathname === '/api/lark/356552b5-678d-5d67-8c23-1ecc1e311bd1' ? 'docs.image'
    : url.pathname === '/api/lark/a37ede5b-3600-5168-9279-ec90a4305cbf' ? 'files.download' : undefined
  if (body === undefined) {
    const metadata = { omitted: 'Non-JSON response', contentType: response.headers.get('content-type') }
    if (protocol && response.ok) {
      const digest = createHash('sha256')
      const reader = response.clone().body?.getReader()
      let bytes = 0
      if (reader) for (;;) {
        const chunk = await reader.read()
        if (chunk.done) break
        bytes += chunk.value.byteLength
        digest.update(chunk.value)
      }
      body = { ...metadata, bytes, sha256: digest.digest('hex') }
    } else body = metadata
  }
  recordLarkEvidence('http', { protocol, request: { method: init?.method ?? 'GET', path: url.pathname,
    query: Object.fromEntries(url.searchParams), headers: Object.fromEntries(new Headers(init?.headers)), body: requestBody },
    response: { status: response.status, headers: Object.fromEntries(response.headers), body } })
  return response
}

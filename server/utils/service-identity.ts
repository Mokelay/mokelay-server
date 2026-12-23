import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { TLSSocket } from 'node:tls'
import { getHeader, readRawBody, type H3Event } from 'h3'
import { mokelayError, moduleError } from 'mokelay-server-core/utils/mokelay-error'

export type RegisteredService = Readonly<{
  id: string
  certificateSha256: string
  bindings: readonly string[]
  providers: readonly string[]
}>
export type ServiceRegistry = Readonly<{
  services: readonly RegisteredService[]
  providers: Readonly<Record<string, Uint8Array>>
}>
export type ServiceRequestPolicy = Readonly<{
  binding: string
  method: 'GET' | 'POST'
  path: string
  providerSignature: boolean
  maxBodyBytes: number
}>
export type VerifiedServiceIdentity = Readonly<{
  id: string
  authentication: 'mtls'
  binding: string
  providers: readonly string[]
  provider?: string
}>

const identifier = /^[a-z][a-z0-9_.-]{0,99}$/
const denied = (): never => { throw moduleError('INVALID_SERVICE_SIGNATURE', { message: '供应商签名或可信服务身份无效。', statusCode: 401 }) }
const unavailable = (): never => { throw mokelayError('RUNTIME_CONTEXT_INVALID', '受控服务入口尚未正确配置。', 503) }
function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
function uniqueIdentifiers(value: unknown, minimum: number): value is string[] {
  return Array.isArray(value) && value.length >= minimum && value.length <= 128
    && value.every(item => typeof item === 'string' && identifier.test(item)) && new Set(value).size === value.length
}

/** Deployment-owned registration. Neither a manifest nor an HTTP header grants a service identity. */
export function parseServiceRegistry(raw: string | undefined): ServiceRegistry {
  try {
    const input: unknown = JSON.parse(raw ?? 'null')
    if (!record(input) || Object.keys(input).sort().join(',') !== 'providers,services'
      || !Array.isArray(input.services) || input.services.length < 1 || input.services.length > 128
      || !record(input.providers) || Object.keys(input.providers).length > 128) return unavailable()
    const fingerprints = new Set<string>()
    const services = input.services.map((service): RegisteredService => {
      if (!record(service) || Object.keys(service).sort().join(',') !== 'bindings,certificateSha256,id,providers'
        || typeof service.id !== 'string' || !identifier.test(service.id)
        || typeof service.certificateSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(service.certificateSha256)
        || fingerprints.has(service.certificateSha256) || !uniqueIdentifiers(service.bindings, 1)
        || !uniqueIdentifiers(service.providers, 0)) return unavailable()
      fingerprints.add(service.certificateSha256)
      return Object.freeze({ id: service.id, certificateSha256: service.certificateSha256,
        bindings: Object.freeze([...service.bindings]), providers: Object.freeze([...service.providers]) })
    })
    const providers: Record<string, Uint8Array> = Object.create(null)
    for (const [name, value] of Object.entries(input.providers)) {
      if (!identifier.test(name) || typeof value !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return unavailable()
      const key = Buffer.from(value, 'base64')
      if (key.length !== 32 || key.toString('base64') !== value) return unavailable()
      providers[name] = key
    }
    if (services.some(service => service.providers.some(name => !Object.hasOwn(providers, name)))) return unavailable()
    return Object.freeze({ services: Object.freeze(services), providers: Object.freeze(providers) })
  } catch { return unavailable() }
}

function oneHeader(event: H3Event, name: string): string | undefined {
  const raw = event.node.req.rawHeaders
  let count = 0
  for (let i = 0; i < raw.length; i += 2) if (raw[i]!.toLowerCase() === name) count++
  if (count > 1) return denied()
  return getHeader(event, name)
}

/** Authenticates the real TLS peer and, when required, the unmodified supplier body.
 * Business state, replay receipts and authorization remain in the calling DSL. */
export async function verifyServiceRequest(event: H3Event, policy: ServiceRequestPolicy, registry: ServiceRegistry,
  now = Date.now()): Promise<VerifiedServiceIdentity> {
  if (!identifier.test(policy.binding) || !Number.isInteger(policy.maxBodyBytes) || policy.maxBodyBytes < 1 || policy.maxBodyBytes > 1024 * 1024) return unavailable()
  if (event.method !== policy.method || event.node.req.url !== policy.path) return denied()
  const socket = event.node.req.socket
  if (!(socket instanceof TLSSocket) || !socket.encrypted || !socket.authorized) return denied()
  const certificate = socket.getPeerCertificate()
  if (!certificate.raw) return denied()
  const fingerprint = createHash('sha256').update(certificate.raw).digest('hex')
  const service = registry.services.find(candidate => candidate.certificateSha256 === fingerprint)
  if (!service || !service.bindings.includes(policy.binding)) return denied()
  // Account/browser credentials and proxy assertions cannot select or promote a service identity.
  for (const header of ['cookie', 'origin', 'authorization', 'x-account-context', 'x-verified-service', 'x-client-cert', 'x-forwarded-client-cert']) {
    if (oneHeader(event, header) !== undefined) return denied()
  }
  let provider: string | undefined
  if (event.method === 'POST') {
    const length = oneHeader(event, 'content-length')
    if (!length || !/^[1-9]\d{0,6}$/.test(length) || Number(length) > policy.maxBodyBytes
      || oneHeader(event, 'transfer-encoding') !== undefined || oneHeader(event, 'content-encoding') !== undefined
      || !/^application\/json(?:;\s*charset=utf-8)?$/i.test(oneHeader(event, 'content-type') ?? '')) return denied()
    // Content-Length is bounded before H3 buffers. Node's HTTP parser enforces framing.
    const body = await readRawBody(event, false)
    if (!body || body.byteLength !== Number(length)) return denied()
    if (policy.providerSignature) {
      const timestamp = oneHeader(event, 'x-provider-timestamp'), signature = oneHeader(event, 'x-provider-signature')
      if (!timestamp || !/^\d{10}$/.test(timestamp) || Math.abs(now - Number(timestamp) * 1000) > 300_000
        || !signature || !/^[a-f0-9]{64}$/.test(signature)) return denied()
      let parsed: unknown
      try { parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body)) } catch { return denied() }
      if (!record(parsed) || typeof parsed.provider !== 'string' || !service.providers.includes(parsed.provider)
        || !Object.hasOwn(registry.providers, parsed.provider)) return denied()
      provider = parsed.provider
      // Domain, method and exact registered path prevent cross-endpoint signature reuse.
      const expected = createHmac('sha256', registry.providers[provider]!)
        .update(`mokelay.provider-receipt.v1\n${policy.method}\n${policy.path}\n${timestamp}\n`).update(body).digest()
      if (!timingSafeEqual(expected, Buffer.from(signature, 'hex'))) return denied()
    }
  } else if (policy.providerSignature) return unavailable()
  return Object.freeze({ id: service.id, authentication: 'mtls', binding: policy.binding,
    providers: Object.freeze([...service.providers]), ...(provider ? { provider } : {}) })
}

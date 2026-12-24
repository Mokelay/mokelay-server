// Nitro dev forwards requests to its hot-reload worker over a local IPC socket.
// Only the loopback-only dev launcher may supply a missing peer address. Never
// infer a caller's address or the platform host from forwarding headers.
function localApiOrigin() {
  if (process.env.NODE_ENV !== 'development' || process.env.NITRO_HOST !== '127.0.0.1'
    || process.env.LARK_RUN_ROLE !== 'web') return
  const origin = process.env.LARK_API_ORIGIN
  if (origin && /^https:\/\/127\.0\.0\.1:\d{1,5}$/.test(origin)) return origin
}

export function requestSource(remoteAddress?: string) {
  const ip = remoteAddress || (localApiOrigin() && '127.0.0.1')
  return ip ? { ip } : undefined
}

// The platform's own domain is stored in older local databases as HTTP or
// localhost. Keep third-party domains and the persisted registry unchanged.
export function localPlatformDomains(result: unknown) {
  const origin = localApiOrigin()
  if (!origin || !result || typeof result !== 'object' || !('ok' in result) || !result.ok
    || !('data' in result) || !result.data || typeof result.data !== 'object'
    || !('domains' in result.data) || !Array.isArray(result.data.domains)) return result
  const domains = result.data.domains.map(domain => domain?.uuid === 'mokelay' ? { ...domain, host: origin } : domain)
  return { ...result, data: { ...result.data, domains } }
}

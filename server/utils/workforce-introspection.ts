export type WorkforceIntrospectionConfiguration = Readonly<{ url: string; authorization: string }>

/** A host-pinned workforce gateway. Tokens and client credentials never enter DSL. */
export function workforceIntrospector(configuration: WorkforceIntrospectionConfiguration) {
  const config = { ...configuration }, url = new URL(config.url)
  const loopback = ['127.0.0.1', '[::1]'].includes(url.hostname)
  if ((url.protocol !== 'https:' && !(loopback && url.protocol === 'http:')) || url.username || url.password || url.hash
    || !/^(Bearer|Basic) [A-Za-z0-9+/_=.-]{16,4096}$/.test(config.authorization)) throw new Error('INVALID_STAFF_CONFIGURATION')
  return async (token: string, signal: AbortSignal): Promise<unknown> => {
    // The caller adds the two-second timeout, which also covers body streaming.
    const response = await fetch(url, { method: 'POST', headers: { authorization: config.authorization,
      'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: new URLSearchParams({ token, token_type_hint: 'access_token' }), redirect: 'error', signal })
    if (response.status !== 200 || !/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '')) {
      await response.body?.cancel(); throw new Error('INVALID_STAFF_PROOF')
    }
    const reader = response.body?.getReader(), chunks: Uint8Array[] = []
    let size = 0
    try {
      if (!reader) throw new Error('INVALID_STAFF_PROOF')
      while (true) {
        const next = await reader.read(); if (next.done) break
        size += next.value.byteLength
        if (size > 4096) { await reader.cancel(); throw new Error('INVALID_STAFF_PROOF') }
        chunks.push(next.value)
      }
      return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))) as unknown
    } finally { reader?.releaseLock() }
  }
}

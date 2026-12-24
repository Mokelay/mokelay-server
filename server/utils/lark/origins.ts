import { mokelayError } from 'mokelay-server-core/utils/mokelay-error'

function isOrigin(value: string, requireSecure: boolean): boolean {
  try {
    const url = new URL(value)
    if (url.origin !== value || value.includes('*')) return false
    return url.protocol === 'https:' || (url.protocol === 'http:' &&
      (!requireSecure || ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)))
  } catch { return false }
}

/** Exact browser origins shared by CORS, CSRF and WebSocket upgrade checks. */
export function larkPublicOrigins(): string[] {
  const origins = (process.env.LARK_PUBLIC_ORIGINS ?? '').split(',').map(value => value.trim()).filter(Boolean)
  if (!origins.length || origins.some(origin => !isOrigin(origin, false))) {
    throw mokelayError('RUNTIME_CONTEXT_INVALID', 'LARK_PUBLIC_ORIGINS 必须登记完整且无路径的可信 Origin。', 503)
  }
  return origins
}

/** Optional for same-origin installations. Never derive an external URL from Host or forwarded headers. */
export function larkApiOrigin(): string | undefined {
  const origin = process.env.LARK_API_ORIGIN?.trim()
  if (!origin) return undefined
  if (!isOrigin(origin, true)) {
    throw mokelayError('RUNTIME_CONTEXT_INVALID', 'LARK_API_ORIGIN 必须是无路径的 HTTPS 服务地址或本机开发地址。', 503)
  }
  return origin
}

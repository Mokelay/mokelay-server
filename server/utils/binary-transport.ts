import type { H3Event } from 'h3'
import { setResponseHeader } from 'h3'

/** Safe transport errors contain no request bytes, credentials or storage paths. */
export class BinaryTransportError extends Error {
  constructor(readonly code: 'BINARY_REQUEST_INVALID' | 'BINARY_REQUEST_TOO_LARGE' | 'BINARY_SOURCE_CONSUMED' | 'BINARY_SOURCE_ABORTED' | 'RANGE_NOT_SATISFIABLE', readonly statusCode: number) { super(code) }
}

/** The caller authenticates and authorizes before exposing this one-use source
 * to the DSL. Cancellation pauses unread input so the adapter can still send a
 * bounded error response and close the connection, rather than drain the body. */
export function requestByteSource(event: H3Event, maxBytes: number) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 104857600) throw new Error('Invalid byte-source budget')
  const req = event.node.req
  if (!/^application\/octet-stream(?:;\s*charset=binary)?$/i.test(req.headers['content-type'] ?? '') || req.headers['content-encoding']) throw new BinaryTransportError('BINARY_REQUEST_INVALID', 415)
  const length = req.headers['content-length']
  if (length !== undefined && !/^(0|[1-9][0-9]{0,19})$/.test(length)) throw new BinaryTransportError('BINARY_REQUEST_INVALID', 400)
  if (length !== undefined && BigInt(length) > BigInt(maxBytes)) throw new BinaryTransportError('BINARY_REQUEST_TOO_LARGE', 413)
  let opened = false
  return { maxBytes, read: async (signal: AbortSignal): Promise<ReadableStream<Uint8Array>> => {
    if (opened || req.readableEnded || req.destroyed) throw new BinaryTransportError('BINARY_SOURCE_CONSUMED', 409)
    opened = true
    if (signal.aborted) { req.pause(); setResponseHeader(event, 'Connection', 'close'); throw new BinaryTransportError('BINARY_SOURCE_ABORTED', 408) }
    let settled = false
    let dispose: () => void = () => {}
    return new ReadableStream<Uint8Array>({
      start(controller) {
        const clean = () => { req.off('data', data); req.off('end', end); req.off('error', abort); req.off('aborted', abort); signal.removeEventListener('abort', abort) }
        const abort = () => {
          if (settled) return
          settled = true; clean(); req.pause(); setResponseHeader(event, 'Connection', 'close')
          controller.error(new BinaryTransportError('BINARY_SOURCE_ABORTED', 408))
        }
        const data = (chunk: Buffer) => { controller.enqueue(new Uint8Array(chunk)); if ((controller.desiredSize ?? 0) <= 0) req.pause() }
        const end = () => { if (settled) return; settled = true; clean(); controller.close() }
        dispose = () => { if (settled) return; settled = true; clean(); req.pause(); setResponseHeader(event, 'Connection', 'close') }
        req.on('data', data); req.once('end', end); req.once('error', abort); req.once('aborted', abort); signal.addEventListener('abort', abort, { once: true })
        req.pause()
        if (signal.aborted) abort()
      },
      pull() { if (!settled) req.resume() },
      cancel() { dispose() },
    }, { highWaterMark: 65536, size: chunk => chunk.byteLength })
  } }
}

export type ByteRange = { status: 200 | 206; start: number; end: number; length: number; contentRange?: string }
/** BigInt parsing prevents oversized decimal bounds from rounding. */
export function singleByteRange(header: string | undefined, size: number): ByteRange {
  if (!Number.isSafeInteger(size) || size < 0) throw new Error('Invalid object size')
  if (header === undefined) return { status: 200, start: 0, end: size-1, length: size }
  const invalid = (): never => { throw new BinaryTransportError('RANGE_NOT_SATISFIABLE', 416) }
  if (header.length > 128 || /[\x00-\x20\x7f]/.test(header) || size === 0) return invalid()
  const match = /^bytes=(\d{1,20})?-(\d{1,20})?$/.exec(header)
  if (!match || (!match[1] && !match[2])) return invalid()
  const total = BigInt(size)
  let start: bigint, end: bigint
  if (!match[1]) {
    const suffix = BigInt(match[2]!); if (suffix === 0n) return invalid()
    start = suffix >= total ? 0n : total-suffix; end = total-1n
  } else {
    start = BigInt(match[1]); end = match[2] ? BigInt(match[2]) : total-1n
    if (start >= total || end < start) return invalid()
    if (end >= total) end = total-1n
  }
  return { status: 206, start: Number(start), end: Number(end), length: Number(end-start+1n), contentRange: `bytes ${start}-${end}/${size}` }
}

const inlineTypes = new Set(['image/jpeg','image/png','image/gif','image/webp','image/avif','audio/mpeg','audio/mp4','audio/ogg','audio/wav','video/mp4','video/webm','application/pdf','text/plain'])
/** Use only after authorization and authoritative MIME/size checks. Names never
 * become paths; active formats (including HTML and SVG) are attachments. */
export function binaryResponseHeaders(name: string, mime: string, size: number, range: ByteRange) {
  if (!Number.isSafeInteger(size) || size < 0 || !Number.isSafeInteger(range.length) || range.length < 0) throw new Error('Invalid response size')
  const whole = range.status === 200 && range.start === 0 && range.end === size-1 && range.length === size && range.contentRange === undefined
  const partial = range.status === 206 && Number.isSafeInteger(range.start) && Number.isSafeInteger(range.end) && range.start >= 0 && range.end < size && range.end >= range.start && range.length === range.end-range.start+1 && range.contentRange === `bytes ${range.start}-${range.end}/${size}`
  if (!(whole || partial)) throw new Error('Invalid byte-range response')
  const contentType = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(mime) && !/[\x00-\x20\x7f]/.test(mime) && mime.length <= 200 ? mime : 'application/octet-stream'
  const wellFormed = new TextDecoder().decode(new TextEncoder().encode(name))
  const filename = [...wellFormed.replace(/[\x00-\x1f\x7f/\\]/g, '_')].slice(0, 255).join('') || 'download'
  const ascii = filename.replace(/[^\x20-\x7e]|["\\]/g, '_')
  const encoded = encodeURIComponent(filename).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase())
  return {
    'Content-Type': contentType,
    'Content-Disposition': `${inlineTypes.has(contentType) ? 'inline' : 'attachment'}; filename="${ascii}"; filename*=UTF-8''${encoded}`,
    'Content-Length': String(range.length), 'Accept-Ranges': 'bytes', 'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'private, no-store', 'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
    ...(range.contentRange ? { 'Content-Range': range.contentRange } : {}),
  }
}

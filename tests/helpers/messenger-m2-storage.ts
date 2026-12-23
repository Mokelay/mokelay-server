import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { afterAll, beforeAll, vi } from 'vitest'
import { singleByteRange } from '../../server/utils/binary-transport'
const servers: Server[] = []
export const blobs = new Map<string, { bytes: Buffer; version: string }>()
export const scannerCalls: string[] = []
let reads = 0
export const objectReads = () => reads
export async function listen(server: Server) {
  servers.push(server)
  await new Promise<void>((done, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', done)
  })
  return 'http://127.0.0.1:' + (server.address() as { port: number }).port
}
export const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
beforeAll(async () => {
  const endpoint = await listen(createServer(async (req, res) => {
    const url = new URL(req.url!, 'http://private.invalid'), key = decodeURIComponent(url.pathname)
    if (!req.headers.authorization?.startsWith('AWS4-HMAC-SHA256 ') || !key.startsWith('/private-files/lark/')) {
      res.writeHead(403).end()
      return
    }
    if (req.method === 'PUT') {
      if (blobs.has(key)) { res.writeHead(412).end(); return }
      const parts: Buffer[] = []
      for await (const chunk of req) parts.push(Buffer.from(chunk))
      const bytes = Buffer.concat(parts), version = randomUUID()
      blobs.set(key, { bytes, version })
      res.writeHead(200, { 'x-amz-version-id': version, etag: '"fixture-etag"' }).end()
      return
    }
    reads++
    const stored = blobs.get(key)
    if (req.method !== 'GET' || !stored || stored.version !== url.searchParams.get('versionId')) {
      res.writeHead(404).end()
      return
    }
    const range = singleByteRange(req.headers.range, stored.bytes.length)
    const selected = stored.bytes.subarray(range.start, range.end + 1)
    res.writeHead(range.status, { 'content-length': selected.length, 'x-amz-version-id': stored.version,
      ...(range.contentRange ? { 'content-range': range.contentRange } : {}) }).end(selected)
  }))
  const url = await listen(createServer(async (req, res) => {
    const profile = String(req.headers['x-mokelay-profile'])
    if (req.headers.authorization !== 'Bearer isolated-scanner-token'
      || req.headers['x-mokelay-storage-bucket'] !== 'private-files'
      || !['inspect', 'scan'].includes(profile)) { res.writeHead(403).end('{}'); return }
    let raw = ''
    for await (const chunk of req) raw += chunk
    const body = JSON.parse(raw), stored = blobs.get('/private-files/' + body.object_key)
    if (!stored || stored.version !== body.version_key) { res.writeHead(404).end('{}'); return }
    const report = { object_key: body.object_key, version_key: stored.version, sha256: digest(stored.bytes),
      bytes: stored.bytes.length, actual_mime: 'text/plain' }
    scannerCalls.push(profile)
    if (profile === 'scan') {
      if (req.headers['x-mokelay-source'] !== 'worker' || !req.headers['x-mokelay-job'] || !req.headers['x-mokelay-lease']) {
        res.writeHead(403).end('{}')
        return
      }
      Object.assign(report, { result: stored.bytes.includes('REJECT-ME') ? 'rejected' : 'clean', object_id: body.object_id,
        scan_version: body.scan_version, job_id: req.headers['x-mokelay-job'], lease_token: req.headers['x-mokelay-lease'] })
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(report))
  }))
  vi.stubEnv('LARK_FILES_ACCESS_KEY_B64', randomBytes(32).toString('base64'))
  vi.stubEnv('LARK_FILES_S3_CONFIG', JSON.stringify({ endpoint, region: 'test-region', bucket: 'private-files',
    accessKeyId: 'test-access', secretAccessKey: 'test-secret' }))
  vi.stubEnv('LARK_FILES_SCANNER_CONFIG', JSON.stringify({ url, token: 'isolated-scanner-token',
    storageProfile: 'runtime-test', bucket: 'private-files', allowLoopbackTest: true, timeoutMs: 10000 }))
})
afterAll(async () => {
  for (const server of servers.reverse()) {
    server.closeAllConnections()
    await new Promise<void>(done => server.close(() => done()))
  }
})

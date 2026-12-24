import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { link, lstat, mkdir, open, readdir, realpath, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import png from 'pngjs'
import { createServer } from 'node:http'
import { singleByteRange } from '../../server/utils/binary-transport.ts'

const bucket = 'private-files'
const hash = (value, encoding = 'hex') => createHash('sha256').update(value).digest(encoding)
async function content(req, max) {
  let size = 0
  const chunks = []
  for await (const chunk of req) {
    if ((size += chunk.length) > max) throw new Error('Test upload exceeds limit')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

// Local development only. All network operations stay on loopback. The
// synthetic S3 credentials and scanner grants are regenerated on each launch.
async function fileStore(dir) {
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const info = await lstat(dir)
  if (
    !info.isDirectory() ||
    (info.mode & 0o777) !== 0o700 ||
    (process.getuid && info.uid !== process.getuid())
  ) {
    throw new Error('Lark file storage requires a private, owned directory (0700)')
  }
  const root = await realpath(dir)
  // No remote object key or version is ever treated as a filesystem path.
  const name = (key) => hash(key) + '.object'
  const read = async (file) => {
    const handle = await open(join(root, file), constants.O_RDONLY | constants.O_NOFOLLOW).catch((error) => {
      if (error.code !== 'ENOENT') throw error
    })
    if (!handle) return
    try {
      const stat = await handle.stat()
      if (!stat.isFile() || stat.mode & 0o077 || stat.size > 6 * 1024 * 1024)
        throw Error('Unsafe local object')
      const { key, version, converted, sha256, data } = JSON.parse(await handle.readFile('utf8'))
      const bytes = Buffer.from(data, 'base64')
      if (name(key) !== file || hash(bytes) !== sha256 || !/^[a-f0-9-]{36}$/.test(version)) {
        throw Error('Invalid local object')
      }
      return { key, version, bytes, converted }
    } finally {
      await handle.close()
    }
  }
  return {
    get: (key) => read(name(key)),
    async create(key, { version, bytes, converted }) {
      const tmp = join(root, '.' + randomUUID())
      const data = JSON.stringify({
        key,
        version,
        converted,
        sha256: hash(bytes),
        data: bytes.toString('base64'),
      })
      // Publish complete bytes and metadata in one step, without overwriting
      // an existing object when two conditional PUTs race.
      await writeFile(tmp, data, { flag: 'wx', mode: 0o600, flush: true })
      try {
        await link(tmp, join(root, name(key)))
        return true
      } catch (error) {
        if (error.code !== 'EEXIST') throw error
        return false
      } finally {
        await unlink(tmp)
      }
    },
    async delete(key) {
      await unlink(join(root, name(key))).catch((error) => {
        if (error.code !== 'ENOENT') throw error
      })
    },
    async *entries(prefix) {
      for (const file of await readdir(root)) {
        if (!/^[a-f0-9]{64}\.object$/.test(file)) continue
        const item = await read(file)
        if (item?.key.startsWith(prefix)) yield [item.key, item]
      }
    },
  }
}

function memoryStore() {
  const objects = new Map()
  return {
    get: (key) => objects.get(key),
    create(key, item) {
      if (objects.has(key)) return false
      objects.set(key, item)
      return true
    },
    delete: (key) => objects.delete(key),
    entries: (prefix) => [...objects].filter(([key]) => key.startsWith(prefix)),
  }
}

// Only controlled text, PNG and Markdown samples are supported. The local
// reader and decoder are not production malware scanners.
export async function startFileProviders({ dir } = {}) {
  const objects = dir === undefined ? memoryStore() : await fileStore(dir)
  const reports = new Map()
  const accessKeyId = randomBytes(16).toString('hex')
  const token = randomUUID()
  const converterToken = randomUUID()
  const provider = createServer(async (req, res) => {
    const reply = (status, value) => {
      res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value ?? {}))
    }
    const xml = (data) => res.writeHead(200, { 'content-type': 'application/xml' }).end(data)
    try {
      if (req.headers.host !== '127.0.0.1:' + provider.address().port) return reply(403)
      const url = new URL(req.url, 'http://127.0.0.1')
      if (url.pathname === '/convert') {
        const tenant = req.headers['x-mokelay-tenant']
        if (
          req.method !== 'POST' ||
          req.headers.authorization !== 'Bearer ' + converterToken ||
          req.headers['x-mokelay-source'] !== 'worker' ||
          !req.headers['x-mokelay-job'] ||
          !req.headers['x-mokelay-lease'] ||
          req.headers['x-mokelay-storage-bucket'] !== bucket ||
          req.headers['x-mokelay-storage-profile'] !== 'lark-web-test' ||
          !/^[1-9]\d*$/.test(tenant)
        )
          return reply(403)
        const body = JSON.parse((await content(req, 2 * 1024 * 1024)).toString())
        const { kind, job_id, format } = body
        if (!['import', 'export'].includes(kind) || req.headers['x-mokelay-profile'] !== 'docs.' + kind)
          return reply(403)
        const key = kind === 'export' ? body.object_key : body.source.object_key
        if (!key.startsWith('lark/' + tenant + '/objects/') || key.includes('..')) return reply(403)
        if (format !== 'md') return reply(422)
        const path = '/' + bucket + '/' + key
        if (kind === 'export') {
          const lines = body.document.blocks.map((block) => {
            if (block.type === 'heading') return '#'.repeat(block.level) + ' ' + block.text
            if (block.type === 'paragraph') return block.text
            throw Error('Unsupported test document block')
          })
          const bytes = Buffer.from(lines.join('\n\n'))
          const version = randomUUID()
          if (!bytes.length || !(await objects.create(path, { bytes, version, converted: true })))
            return reply(422)
          return reply(200, {
            job_id,
            object_key: key,
            version_key: version,
            version_id: body.version_id,
            sha256: hash(bytes),
            bytes: bytes.length,
          })
        }
        const item = await objects.get(path)
        if (!item || item.version !== body.source.version_key || hash(item.bytes) !== body.source.sha256)
          return reply(422)
        const markdown = new TextDecoder('utf-8', { fatal: true }).decode(item.bytes)
        // A specific synthetic document requests one rejected conversion. Only
        // the explicit UI retry (new generation) may turn it into real blocks.
        if (dir === undefined && markdown.startsWith('## 待复核 ') && Number(body.generation) === 1)
          return reply(422)
        const blocks = markdown.split(/\r?\n\r?\n/).map((line) => {
          const heading = /^(#{1,3}) (.+)$/.exec(line)
          return heading
            ? { id: randomUUID(), type: 'heading', level: heading[1].length, text: heading[2] }
            : { id: randomUUID(), type: 'paragraph', text: line }
        })
        return reply(200, {
          job_id,
          sha256: hash(item.bytes),
          version_key: item.version,
          document: { schema_version: 1, blocks },
        })
      }
      if (url.pathname === '/scan') {
        if (req.method !== 'POST' || req.headers.authorization !== 'Bearer ' + token) return reply(403)
        const body = JSON.parse((await content(req, 65536)).toString())
        const profile = req.headers['x-mokelay-profile'],
          source = req.headers['x-mokelay-source']
        if (profile === 'scan-report') {
          const report = reports.get(body.job_id + ':' + body.lease_token)
          if (
            !report ||
            source !== 'mtls' ||
            req.headers['x-mokelay-service-binding'] !== 'files.scan.result'
          )
            return reply(403)
          return reply(200, report)
        }
        const item = await objects.get('/' + bucket + '/' + body.object_key)
        if (!item || item.version !== body.version_key || req.headers['x-mokelay-storage-bucket'] !== bucket)
          return reply(404)
        const isPng = item.bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))
        const data = {
          object_key: body.object_key,
          version_key: item.version,
          sha256: hash(item.bytes),
          bytes: item.bytes.length,
          actual_mime: isPng
            ? 'image/png'
            : /^#{1,3} /.test(item.bytes.toString('utf8', 0, 4))
              ? 'text/markdown'
              : 'text/plain',
        }
        if (
          profile === 'inspect' &&
          source === 'authenticated' &&
          req.headers['x-mokelay-object-key'] === data.object_key
        )
          return reply(200, data)
        const job_id = req.headers['x-mokelay-job'],
          lease_token = req.headers['x-mokelay-lease']
        if (
          profile !== 'scan' ||
          source !== 'worker' ||
          !job_id ||
          !lease_token ||
          (item.converted
            ? body.object_key !== 'lark/' + req.headers['x-mokelay-tenant'] + '/objects/' + body.object_id
            : body.sha256 !== data.sha256 || body.bytes !== data.bytes)
        )
          return reply(403)
        if (isPng) {
          // Only decode small, controlled test fixtures. Inspect IHDR before inflation.
          if (item.bytes.length < 33 || item.bytes.toString('ascii', 12, 16) !== 'IHDR') return reply(400)
          const w = item.bytes.readUInt32BE(16),
            h = item.bytes.readUInt32BE(20)
          if (!w || !h || w > 1024 || h > 1024) return reply(400)
          const image = png.PNG.sync.read(item.bytes, { checkCRC: true })
          if (image.width !== w || image.height !== h || image.data.length !== w * h * 4) return reply(400)
        } else {
          new TextDecoder('utf-8', { fatal: true }).decode(item.bytes)
        }
        const report = {
          ...data,
          job_id,
          lease_token,
          object_id: body.object_id,
          scan_version: String(body.scan_version),
          result: 'clean',
        }
        reports.set(job_id + ':' + lease_token, report)
        return reply(200, report)
      }

      const key = decodeURIComponent(url.pathname),
        args = url.searchParams
      if (
        !req.headers.authorization?.startsWith('AWS4-HMAC-SHA256 Credential=' + accessKeyId + '/') ||
        (key !== '/' + bucket && !key.startsWith('/' + bucket + '/')) ||
        /[<>&\\\x00-\x1f]/.test(key) ||
        key.split('/').includes('..')
      )
        return reply(403)
      if (req.method === 'GET' && args.has('versions')) {
        const prefix = args.get('prefix') ?? ''
        if (/[<>&]/.test(prefix)) return reply(400)
        let versions = ''
        for await (const [k, value] of objects.entries('/' + bucket + '/' + prefix)) {
          versions +=
            '<Version><Key>' +
            k.slice(bucket.length + 2) +
            '</Key><VersionId>' +
            value.version +
            '</VersionId><IsLatest>true</IsLatest><Size>' +
            value.bytes.length +
            '</Size></Version>'
        }
        return xml(
          '<ListVersionsResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>' +
            bucket +
            '</Name><Prefix>' +
            prefix +
            '</Prefix><IsTruncated>false</IsTruncated>' +
            versions +
            '</ListVersionsResult>',
        )
      }
      if (req.method === 'POST' && args.has('delete')) {
        const body = (await content(req, 1_048_576)).toString()
        for (const [, path, version] of body.matchAll(
          /<Object>[\s\S]*?<Key>([^<]+)<\/Key>[\s\S]*?<VersionId>([^<]+)<\/VersionId>[\s\S]*?<\/Object>/g,
        )) {
          const target = '/' + bucket + '/' + path
          if ((await objects.get(target))?.version === version) await objects.delete(target)
        }
        return xml('<DeleteResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"/>')
      }
      if (req.method === 'PUT') {
        if (req.headers['if-none-match'] !== '*') return reply(412)
        const bytes = await content(req, 4 * 1024 * 1024)
        if (req.headers['x-amz-checksum-sha256'] !== hash(bytes, 'base64')) return reply(400)
        const version = randomUUID()
        if (!(await objects.create(key, { bytes, version }))) return reply(412)
        res.writeHead(200, { 'x-amz-version-id': version, etag: '"' + hash(bytes) + '"' }).end()
        return
      }
      const item = await objects.get(key)
      if (args.has('versionId') && args.get('versionId') !== item?.version) return reply(404)
      if (req.method === 'DELETE') {
        await objects.delete(key)
        return res.writeHead(204).end()
      }
      if (!item || !['HEAD', 'GET'].includes(req.method)) return reply(404)
      const range = singleByteRange(req.headers.range, item.bytes.length)
      const bytes = item.bytes.subarray(range.start, range.end + 1)
      res
        .writeHead(range.status, {
          'content-length': bytes.length,
          'content-type': 'text/plain',
          'x-amz-version-id': item.version,
          ...(range.contentRange ? { 'content-range': range.contentRange } : {}),
        })
        .end(req.method === 'HEAD' ? undefined : bytes)
    } catch {
      reply(400)
    }
  })
  await new Promise((done, reject) => provider.once('error', reject).listen(0, '127.0.0.1', done))
  const endpoint = 'http://127.0.0.1:' + provider.address().port
  return {
    env: {
      LARK_FILES_S3_CONFIG: JSON.stringify({
        endpoint,
        region: 'test-region',
        bucket,
        accessKeyId,
        secretAccessKey: randomUUID(),
      }),
      LARK_DOCS_CONVERTER_CONFIG: JSON.stringify({
        url: endpoint + '/convert',
        storageProfile: 'lark-web-test',
        token: converterToken,
        bucket,
        allowLoopbackTest: true,
      }),
      LARK_FILES_SCANNER_CONFIG: JSON.stringify({
        url: endpoint + '/scan',
        storageProfile: 'lark-web-test',
        token,
        bucket,
        allowLoopbackTest: true,
      }),
    },
    async close() {
      provider.closeAllConnections()
      await new Promise((done) => provider.close(done))
    },
  }
}

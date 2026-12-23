import { createServer } from 'node:http'
import { createHash, randomUUID } from 'node:crypto'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { executeGetObjectBlock } from 'mokelay-server-core/utils/blocks/getObject'
import { createExecutionContext } from 'mokelay-server-core/utils/execution-context'
import type { BlockExecutorInput } from 'mokelay-server-core/utils/orchestration-schema'
import { resolveLarkObjectReader } from '../../server/utils/lark/object-storage'

const content = Buffer.from('\uFEFFemployee_no,display_name\r\n00123,张😀\r\n'), id = randomUUID(), objectKey = 'lark/11/objects/' + id
const requests: { path: string; version: string | null; signed: boolean }[] = []
let endpoint = ''
const provider = createServer((request, response) => {
  const url = new URL(request.url!, 'http://localhost')
  requests.push({ path: url.pathname, version: url.searchParams.get('versionId'), signed: request.headers.authorization?.startsWith('AWS4-HMAC-SHA256 ') === true })
  if (url.pathname !== '/test-bucket/' + objectKey) { response.writeHead(404, { 'content-type': 'application/xml' }); response.end('<Error><Code>NoSuchKey</Code></Error>'); return }
  response.writeHead(200, { 'content-length': content.length, 'content-type': 'text/csv', 'x-amz-version-id': 'v1' }); response.end(content)
})
const config = () => ({ endpoint, region: 'test-1', bucket: 'test-bucket', accessKeyId: 'synthetic-test-access', secretAccessKey: 'synthetic-test-secret' })
beforeAll(async () => { await new Promise<void>(done => provider.listen(0, '127.0.0.1', done)); endpoint = 'http://127.0.0.1:' + (provider.address() as { port: number }).port })
beforeEach(() => { requests.length = 0; vi.stubEnv('LARK_FILES_S3_CONFIG', JSON.stringify(config())) })
afterEach(() => vi.unstubAllEnvs())
afterAll(async () => { provider.closeAllConnections(); await new Promise<void>(done => provider.close(() => done())) })
const http = () => createExecutionContext({ entrypoint: 'http', principal: { tenantId: '11', accountId: '22', memberId: '33', credentialKind: 'bearer' } })
const job = (kind = 'organization.member_import', phase: 'prepare' | 'commit' = 'prepare') => createExecutionContext({ entrypoint: 'worker', principal: { tenantId: '11' }, databaseScope: { worker: true }, job: { kind, phase, publicId: randomUUID(), owner: 'test-worker', token: randomUUID(), attempt: 1 } })
const execute = (context = http(), key = objectKey, patch = {}) => executeGetObjectBlock({ inputs: { providerRef: 'lark.files.private', objectKey: key, versionKey: 'v1', expectedSha256: createHash('sha256').update(content).digest('hex'), encoding: 'utf8', maxBytes: 1024, ...patch }, execution: context, resolveObjectReader: (ref: string, object: string, version?: string) => resolveLarkObjectReader(ref, object, version, 'files', context) } as unknown as BlockExecutorInput)
it('reads exact verified bytes through a real signed S3-compatible HTTP request', async () => {
  expect(await execute()).toMatchObject({ content: content.toString('utf8'), sizeBytes: content.length, versionKey: 'v1', errorCode: null })
  expect(requests).toEqual([{ path: '/test-bucket/' + objectKey, version: 'v1', signed: true }])
})
it('permits only the registered Worker preparation phase and tenant object namespace', async () => {
  expect(await execute(job())).toMatchObject({ errorCode: null })
  for (const context of [job('auth.delivery'), job('organization.member_import', 'commit'), createExecutionContext({ entrypoint: 'worker', principal: { tenantId: '11' } }), createExecutionContext({ entrypoint: 'http', principal: { tenantId: '11' } })]) await expect(resolveLarkObjectReader('lark.files.private', objectKey, 'v1', 'files', context)).rejects.toMatchObject({ data: { code: 'RUNTIME_CAPABILITY_DENIED' } })
  for (const key of ['lark/12/objects/' + id, objectKey + '/../other', 'https://example.invalid/private', 'lark/11/objects/%2e%2e', objectKey + '?secret=x']) await expect(execute(http(), key)).rejects.toMatchObject({ data: { code: 'RUNTIME_CAPABILITY_DENIED' } })
  expect(requests).toHaveLength(1)
})
it('denies another module, provider reference or control-bearing version without network traffic', async () => {
  for (const [reference, module, version] of [['lark.files.private', 'organization', 'v1'], ['unknown', 'files', 'v1'], ['lark.files.private', 'files', 'bad\nversion']]) await expect(resolveLarkObjectReader(reference!, objectKey, version, module!, http())).rejects.toMatchObject({ data: { code: 'RUNTIME_CAPABILITY_DENIED' } })
  expect(requests).toHaveLength(0)
})
it('maps missing objects safely and requires exact version, digest and byte limits', async () => {
  expect(await execute(http(), 'lark/11/objects/' + randomUUID())).toMatchObject({ content: null, errorCode: 'OBJECT_NOT_FOUND' })
  expect(await execute(http(), objectKey, { versionKey: 'wrong' })).toMatchObject({ content: null, errorCode: 'OBJECT_VERSION_MISMATCH' })
  expect(await execute(http(), objectKey, { expectedSha256: '0'.repeat(64) })).toMatchObject({ content: null, errorCode: 'OBJECT_DIGEST_MISMATCH' })
  expect(await execute(http(), objectKey, { maxBytes: 1 })).toMatchObject({ content: null, errorCode: 'OBJECT_TOO_LARGE' })
})
it('rejects malformed host configuration without including credentials in the error', async () => {
  for (const patch of [{ endpoint: 'http://unapproved.example.test' }, { endpoint: endpoint + '/redirect' }, { endpoint: endpoint + '/?key=secret' }, { bucket: '../private' }, { accessKeyId: '' }, { unknown: true }]) {
    vi.stubEnv('LARK_FILES_S3_CONFIG', JSON.stringify({ ...config(), ...patch }))
    try { await execute(); throw new Error('Expected configuration rejection') } catch (error) { expect(error).toMatchObject({ data: { code: 'RUNTIME_CONTEXT_INVALID' } }); expect(String(error)).not.toContain('synthetic-test-secret'); expect(String(error)).not.toContain(endpoint) }
  }
  expect(requests).toHaveLength(0)
})

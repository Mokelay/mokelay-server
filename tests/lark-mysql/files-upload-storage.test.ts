import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest'
import { executeFragmentCommand } from 'mokelay-server-core/utils/orchestration'
import { createExecutionContext } from 'mokelay-server-core/utils/execution-context'
import { createLarkMysqlTestDatabase } from '../helpers/lark-mysql'
import { recordLarkEvidence } from '../helpers/lark-evidence'
import { fileErrors } from '../../server/utils/lark/file-errors'

// Internal storage primitive tests. Public authentication, target authorization,
// quotas, HTTP bindings and Worker completion are separately required before
// any Files operation may be registered as implemented/verified.
let db: Awaited<ReturnType<typeof createLarkMysqlTestDatabase>>
const owners: { tenant: string; member: string }[] = []
const tables = ['managed_resource', 'stored_object', 'file_upload'].map(name => 'feishu_admin.' + name)
beforeAll(async () => {
  db = await createLarkMysqlTestDatabase()
  for (let i = 0; i < 2; i++) {
    const [tenant] = await db.admin`INSERT INTO feishu_admin.tenant(code,name) VALUES (${randomUUID()},'Files primitive tenant') RETURNING id`
    const [member] = await db.admin`INSERT INTO feishu_admin.member(tenant_id,public_id,display_name,account_status) VALUES (${tenant!.id},${randomUUID()},'File owner','active') RETURNING id`
    owners.push({ tenant: String(tenant!.id), member: String(member!.id) })
  }
}, 120000)
afterAll(async () => { await db?.close() })
async function snapshot() {
  return {
    resources: await db.admin`SELECT id,tenant_id,public_id,kind,external_key,title,owner_member_id,size_bytes,status FROM feishu_admin.managed_resource ORDER BY id`,
    objects: await db.admin`SELECT id,tenant_id,public_id,resource_id,provider,bucket,object_key,content_type,size_bytes,sha256,scan_state,object_state,scan_version FROM feishu_admin.stored_object ORDER BY id`,
    uploads: await db.admin`SELECT public_id,tenant_id,stored_object_id,uploader_tenant_id,uploader_member_id,purpose,target_public_id,expected_bytes,expected_sha256,state,idempotency_key,request_hash,completed_at FROM feishu_admin.file_upload ORDER BY id`,
  }
}
afterEach(async () => { recordLarkEvidence('database', { scope: 'internal Files storage primitive, no public API acceptance', ...await snapshot() }) })

function parameters(index = 0, bytes = 7) {
  return { input: { purpose: 'organization_import', target_id: null as string | null, name: '成员导入.csv', bytes, mime_type: 'text/csv', sha256: 'a'.repeat(64) },
    owner_tenant_id: owners[index]!.tenant, owner_member_id: owners[index]!.member, key: randomUUID(), request_hash: 'b'.repeat(64), bucket: 'private-files' }
}
async function insert(params: ReturnType<typeof parameters>, options: { actor?: number; failAfter?: boolean } = {}) {
  const owner = owners[options.actor ?? 0]!
  const root = { schemaVersion: 2, module: 'files', uuid: 'files__storage_test', fragment: true,
    params: [], transaction: { datasource: 'Lark', retries: 0 }, blocks: [
      { uuid: 'starter', nextBlock: 'insert' },
      { uuid: 'insert', functionName: 'executeFragment', inputs: { fragmentUuid: 'files__upload_insert', params }, outputs: ['result'], nextBlock: options.failAfter ? 'fail' : null },
      ...(options.failAfter ? [{ uuid: 'fail', functionName: 'assert', inputs: { condition: false, code: 'FILE_UNAVAILABLE' }, outputs: [], nextBlock: null }] : []),
    ], response: { template: '{{blocks.insert.outputs.result}}' } }
  return executeFragmentCommand({ fragmentUuid: root.uuid, params: {} }, {
    context: createExecutionContext({ entrypoint: 'internal', releaseId: 'files-storage-candidate', principal: { tenantId: owner.tenant, memberId: owner.member } }),
    loadApiJson: async uuid => uuid === root.uuid ? root : JSON.parse(await readFile(resolve('server/assets/lark/apis/fragment', uuid + '.json'), 'utf8')),
    resolveCapabilities: () => ({ errors: fileErrors, blocks: ['create', 'read', 'executeFragment', 'assert', 'randomId', 'currentTime'],
      modules: ['files'], datasources: { Lark: { read: tables, write: tables } } }),
  })
}

it('FILES-STORAGE-001: persists one linked resource/object/upload with exact owner and declaration; bytes remain unverified', async () => {
  const params = parameters(), before = await snapshot(), result = await insert(params), data = result.data
  expect(Object.keys(data).sort()).toEqual(['object_id', 'resource_id', 'upload_id'])
  const current = await snapshot()
  expect(current.resources).toHaveLength(before.resources.length + 1)
  expect(current.objects).toHaveLength(before.objects.length + 1)
  expect(current.uploads).toHaveLength(before.uploads.length + 1)
  const resource = current.resources.at(-1)!, object = current.objects.at(-1)!, upload = current.uploads.at(-1)!
  expect(resource).toMatchObject({ tenant_id: owners[0]!.tenant, public_id: data.resource_id, kind: 'file', external_key: 'files:' + data.object_id,
    title: params.input.name, owner_member_id: owners[0]!.member, size_bytes: '0', status: 'active' })
  expect(object).toMatchObject({ tenant_id: owners[0]!.tenant, public_id: data.object_id, resource_id: resource.id, provider: 's3', bucket: 'private-files',
    object_key: 'lark/' + owners[0]!.tenant + '/objects/' + data.object_id, content_type: 'text/csv', size_bytes: '0', sha256: null, scan_state: 'pending', object_state: 'uploading', scan_version: '1' })
  expect(upload).toEqual({ public_id: data.upload_id, tenant_id: owners[0]!.tenant, stored_object_id: object.id, uploader_tenant_id: owners[0]!.tenant,
    uploader_member_id: owners[0]!.member, purpose: 'organization_import', target_public_id: null, expected_bytes: '7', expected_sha256: params.input.sha256,
    state: 'issued', idempotency_key: params.key, request_hash: params.request_hash, completed_at: null })
  const [expiry] = await db.admin`SELECT TIMESTAMPDIFF(SECOND,created_at,expires_at) AS seconds FROM feishu_admin.file_upload WHERE public_id=${String(data.upload_id)}`
  expect(Number(expiry!.seconds)).toBeGreaterThanOrEqual(86398)
  expect(Number(expiry!.seconds)).toBeLessThanOrEqual(86400)
})

it('FILES-STORAGE-002: duplicate uploader key rolls back newly inserted resource and object as well as upload', async () => {
  const params = parameters(); await insert(params); const before = await snapshot()
  await expect(insert(params)).rejects.toMatchObject({ data: { code: 'BLOCK_DUPLICATE_RECORD' } })
  expect(await snapshot()).toEqual(before)
})

it('FILES-STORAGE-003: later parent failure rolls back all three linked writes', async () => {
  const before = await snapshot()
  await expect(insert(parameters(), { failAfter: true })).rejects.toMatchObject({ data: { code: 'FILE_UNAVAILABLE' } })
  expect(await snapshot()).toEqual(before)
})

it('FILES-STORAGE-004: restricted MySQL identity rejects another tenant and connection reuse remains isolated', async () => {
  const before = await snapshot()
  await expect(insert(parameters(1))).rejects.toThrow()
  expect(await snapshot()).toEqual(before)
  const peer = await insert(parameters(1), { actor: 1 }), own = await insert(parameters())
  const rows = (await snapshot()).uploads
  expect(rows.find(row => row.public_id === peer.data.upload_id)?.uploader_tenant_id).toBe(owners[1]!.tenant)
  expect(rows.find(row => row.public_id === own.data.upload_id)?.uploader_tenant_id).toBe(owners[0]!.tenant)
})

it('FILES-STORAGE-005: zero-byte declaration is valid; oversize and forbidden import target produce no writes', async () => {
  const zero = await insert(parameters(0, 0)); expect((await snapshot()).uploads.find(row => row.public_id === zero.data.upload_id)?.expected_bytes).toBe('0')
  const before = await snapshot(), invalidTarget = parameters()
  invalidTarget.input.target_id = randomUUID()
  await expect(insert(invalidTarget)).rejects.toThrow()
  await expect(insert(parameters(0, 2097153))).rejects.toThrow()
  expect(await snapshot()).toEqual(before)
})

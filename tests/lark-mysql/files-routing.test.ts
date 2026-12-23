import { randomUUID } from 'node:crypto'
import mysql from 'mysql2/promise'
import { sql } from 'drizzle-orm'
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest'
import { executeDatasourceTransaction } from 'mokelay-server-core/utils/db'
import { createExecutionContext, type ExecutionContext } from 'mokelay-server-core/utils/execution-context'
import { executeFragmentCommand } from 'mokelay-server-core/utils/orchestration'
import { createLarkMysqlTestDatabase } from '../helpers/lark-mysql'
import { recordLarkEvidence } from '../helpers/lark-evidence'

let db: Awaited<ReturnType<typeof createLarkMysqlTestDatabase>>
type Person = { tenant: string; member: string }
beforeAll(async () => { db = await createLarkMysqlTestDatabase() }, 120_000)
afterAll(async () => { await db?.close() })
async function person(): Promise<Person> {
 const [t] = await db.admin`INSERT INTO feishu_admin.tenant(code,name) VALUES(${randomUUID()},'Files routing') RETURNING id`
 const [m] = await db.admin`INSERT INTO feishu_admin.member(tenant_id,public_id,display_name,account_status) VALUES(${t!.id},${randomUUID()},'Routing member','active') RETURNING id`
 return { tenant: String(t!.id), member: String(m!.id) }
}
const actor = (p: Person) => createExecutionContext({ entrypoint: 'internal', principal: { tenantId: p.tenant, memberId: p.member } })
const service = () => createExecutionContext({ entrypoint: 'http', service: { id: 'files-scanner-test', authentication: 'mtls', binding: 'files.scan.result', providers: [] }, databaseScope: { service: 'mtls' } })
async function upload() {
 const uploader = await person(), owner = await person(), stranger = await person(), objectPublic = randomUUID(), uploadPublic = randomUUID()
 const [r] = await db.admin`INSERT INTO feishu_admin.managed_resource(tenant_id,public_id,kind,external_key,title,owner_member_id,size_bytes,status) VALUES(${owner.tenant},${randomUUID()},'file',${randomUUID()},'Private target',${owner.member},7,'active') RETURNING id`
 const [o] = await db.admin`INSERT INTO feishu_admin.stored_object(tenant_id,public_id,resource_id,provider,bucket,object_key,content_type,size_bytes,sha256,scan_state,object_state,scan_version) VALUES(${owner.tenant},${objectPublic},${r!.id},'s3','private-test',${'lark/'+owner.tenant+'/objects/'+randomUUID()},'text/plain',7,${'a'.repeat(64)},'scanning','uploading',2) RETURNING id`
 await db.admin`INSERT INTO feishu_admin.file_upload(tenant_id,public_id,stored_object_id,uploader_tenant_id,uploader_member_id,purpose,target_public_id,expected_sha256,expected_bytes,state,idempotency_key,request_hash,expires_at) VALUES(${owner.tenant},${uploadPublic},${o!.id},${uploader.tenant},${uploader.member},'task',${randomUUID()},${'a'.repeat(64)},7,'scanning',${randomUUID()},${'b'.repeat(64)},now()+interval '1 hour')`
 return { uploader, owner, stranger, objectPublic, uploadPublic, object: String(o!.id) }
}
async function snapshot() {
 return { tenants: await db.admin`SELECT id,name,row_version FROM feishu_admin.tenant ORDER BY id`,
  objects: await db.admin`SELECT id,public_id,tenant_id,resource_id,size_bytes,scan_version,object_state FROM feishu_admin.stored_object ORDER BY id`,
  uploads: await db.admin`SELECT id,public_id,tenant_id,stored_object_id,uploader_tenant_id,uploader_member_id,state FROM feishu_admin.file_upload ORDER BY id`,
  jobs: await db.admin`SELECT id,public_id,tenant_id,kind,state,attempts,row_version FROM feishu_admin.platform_job ORDER BY id`,
  receipts: await db.admin`SELECT consumer,source_event_id,result_hash,resource_version FROM feishu_admin.platform_consumer_receipt ORDER BY id` }
}
afterEach(async () => { if (db) recordLarkEvidence('database', { scope: 'Files metadata routing only; does not grant business authorization', ...await snapshot() }) })
async function route(name: string, args: string[], fields: string[], context: ExecutionContext, mode = 'read') {
 const fn = 'feishu_admin.' + name
 const root = { schemaVersion: 2, module: 'files', uuid: 'files_routing_test', fragment: true, params: [], transaction: { datasource: 'Lark', retries: 0 },
  blocks: [{ uuid: 'starter', nextBlock: 'route' }, { uuid: 'route', functionName: 'callDbFunction', inputs: { datasource: 'Lark', functionName: fn, mode, args, fields, limit: 2 }, outputs: ['datas'], nextBlock: null }],
  response: { rows: { template: '{{blocks.route.outputs.datas}}' } } }
 return (await executeFragmentCommand({ fragmentUuid: root.uuid, params: {} }, { context, loadApiJson: async () => root,
  resolveCapabilities: () => ({ blocks: ['callDbFunction'], modules: ['files'], datasources: { Lark: { read: [], write: [], functions: mode === 'read' ? [fn] : [], writeFunctions: mode === 'write' ? [fn] : [] } } }) })).data.rows
}
it('FILES-ROUTING-001: resolves only the original uploader to the stored owner and never changes its identity or data', async () => {
 const f = await upload(), before = await snapshot(), context = actor(f.uploader)
 const expected = [{ tenant_id: f.owner.tenant, member_id: f.owner.member }]
 expect(await route('resolve_file_upload_owner', [f.uploadPublic], ['tenant_id','member_id'], context)).toEqual(expected)
 expect(await route('resolve_file_object_uploader_owner', [f.objectPublic], ['tenant_id','member_id'], context)).toEqual(expected)
 for (const other of [actor(f.owner), actor(f.stranger), service(), createExecutionContext({ entrypoint: 'internal', principal: { tenantId: f.uploader.tenant } })]) {
  expect(await route('resolve_file_upload_owner', [f.uploadPublic], ['tenant_id','member_id'], other)).toEqual([])
  expect(await route('resolve_file_object_uploader_owner', [f.objectPublic], ['tenant_id','member_id'], other)).toEqual([])
 }
 expect(context.principal).toMatchObject({ tenantId: f.uploader.tenant, memberId: f.uploader.member })
 expect(await snapshot()).toEqual(before)
})
it('FILES-ROUTING-002: tenant lock primitive accepts only uploader or authoritative owner partitions', async () => {
 const f = await upload(), before = await snapshot()
 for (const tenant of [f.uploader.tenant, f.owner.tenant]) expect(await route('lock_file_upload_tenant', [f.uploadPublic, tenant], ['tenant_id'], actor(f.uploader), 'write')).toEqual([{ tenant_id: tenant }])
 expect(await route('lock_file_upload_tenant', [f.uploadPublic, f.stranger.tenant], ['tenant_id'], actor(f.uploader), 'write')).toEqual([])
 expect(await route('lock_file_upload_tenant', [f.uploadPublic, f.owner.tenant], ['tenant_id'], actor(f.stranger), 'write')).toEqual([])
 expect(await snapshot()).toEqual(before)
})
it('FILES-ROUTING-003: service route requires exact job/object and a current lease, or the durable receipt for that exact lease', async () => {
 const f = await upload(), job = randomUUID(), lease = randomUUID()
 await db.admin`INSERT INTO feishu_admin.platform_job(tenant_id,public_id,kind,source_event_id,dedupe_key,payload,state,attempts,lease_owner,lease_token,lease_until) VALUES(${f.owner.tenant},${job},'files.scan',${randomUUID()},${randomUUID()},${JSON.stringify({object_id:f.objectPublic,scan_version:'2'})},'running',1,'synthetic-worker',${lease},now()+interval '1 hour')`
 const args = [f.objectPublic, job, lease], before = await snapshot()
 expect(await route('resolve_file_scan_owner', args, ['tenant_id'], service())).toEqual([{ tenant_id: f.owner.tenant }])
 expect(await route('resolve_file_scan_owner', args, ['tenant_id'], actor(f.uploader))).toEqual([])
 for (let i = 0; i < 3; i++) { const wrong = [...args]; wrong[i] = randomUUID(); expect(await route('resolve_file_scan_owner', wrong, ['tenant_id'], service())).toEqual([]) }
 expect(await snapshot()).toEqual(before)
 await db.admin`UPDATE feishu_admin.platform_job SET lease_until=now()-interval '1 second' WHERE public_id=${job}`
 const expired = await snapshot()
 expect(await route('resolve_file_scan_owner', args, ['tenant_id'], service())).toEqual([]); expect(await snapshot()).toEqual(expired)
 await db.admin`INSERT INTO feishu_admin.platform_consumer_receipt(consumer,source_event_id,result_hash,resource_version) VALUES('files.scan',${job+':'+lease},${'c'.repeat(64)},'3')`
 await db.admin`UPDATE feishu_admin.platform_job SET lease_until=now()+interval '1 minute' WHERE public_id=${job}`
 await db.admin`UPDATE feishu_admin.platform_job SET state='succeeded',lease_owner=NULL,lease_token=NULL,lease_until=NULL,finished_at=now() WHERE public_id=${job}`
 const completed = await snapshot()
 expect(await route('resolve_file_scan_owner', args, ['tenant_id'], service())).toEqual([{ tenant_id: f.owner.tenant }])
 expect(await route('resolve_file_scan_owner', [f.objectPublic,job,randomUUID()], ['tenant_id'], service())).toEqual([])
 expect(await snapshot()).toEqual(completed)
})
it('FILES-ROUTING-004: every added routing procedure denies direct execution to Worker and maintenance roles', async () => {
 const f = await upload(), before = await snapshot()
 for (const url of [db.workerUrl, db.retentionUrl, db.operatorUrl]) {
  const connection = await mysql.createConnection(url)
  try {
   for (const [name, args] of [['resolve_file_upload_owner',[f.uploadPublic]],['resolve_file_object_uploader_owner',[f.objectPublic]],['resolve_file_scan_owner',[f.objectPublic,randomUUID(),randomUUID()]],['lock_file_upload_tenant',[f.uploadPublic,f.owner.tenant]],['read_task_file_target',[randomUUID()]],['resolve_doc_resource_route',[randomUUID()]]] as const) {
    await expect(connection.query('CALL lark_runtime.'+name+'('+args.map(()=>'?').join(',')+')',[...args])).rejects.toMatchObject({ code: 'ER_PROCACCESS_DENIED_ERROR' })
   }
  } finally { await connection.end() }
 }
 expect(await snapshot()).toEqual(before)
})
it('FILES-ROUTING-005: the approved shared tenant lock actually blocks concurrent revocation until commit', async () => {
 const f = await upload(), before = await snapshot()
 let release!: () => void, ready!: () => void
 const held = new Promise<void>(resolve => { ready = resolve }), gate = new Promise<void>(resolve => { release = resolve })
 const tx = executeDatasourceTransaction('Lark', async execute => {
  // The raw transaction runner takes physical SQL; callDbFunction maps the DSL alias.
  await execute(sql`CALL lark_runtime.lock_file_upload_tenant(${f.uploadPublic},${f.owner.tenant})`)
  ready(); await gate
 }, { context: actor(f.uploader), rls: true, isolationLevel: 'read committed' })
 const peer = await mysql.createConnection({ socketPath: db.socketPath, user: 'root', database: 'lark' })
 try {
  await Promise.race([held, tx]); await peer.beginTransaction()
  const pending = peer.query('UPDATE tenant SET name=? WHERE id=?', ['revoked after lock', f.owner.tenant])
  let waiting = false
  for (let i = 0; i < 100; i++) {
   // Use a different connection: the blocked UPDATE owns the peer socket.
   const rows2 = await db.admin`SELECT COUNT(*) AS n FROM performance_schema.data_lock_waits`
   if (Number(rows2[0]!.n) > 0) { waiting = true; break }
   await new Promise(done => setTimeout(done, 10))
  }
  expect(waiting).toBe(true); release(); await tx; await pending; await peer.rollback()
  expect(await snapshot()).toEqual(before)
 } finally { release(); await tx; await peer.rollback(); await peer.end() }
}, 15_000)

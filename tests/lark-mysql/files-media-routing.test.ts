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
const service = () => createExecutionContext({ entrypoint: 'http', service: { id: 'files-scanner-test', authentication: 'mtls', binding: 'messenger.media.result', providers: [] }, databaseScope: { service: 'mtls' } })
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

async function mediaFixture(){const f=await upload(),job=randomUUID(),lease=randomUUID();await db.admin`INSERT INTO feishu_admin.platform_job(tenant_id,public_id,kind,source_event_id,dedupe_key,payload,state,attempts,lease_owner,lease_token,lease_until)VALUES(${f.owner.tenant},${job},'messenger.media',${randomUUID()},${randomUUID()},${JSON.stringify({object_id:f.objectPublic,upload_id:f.uploadPublic,scan_version:'2'})},'running',1,'synthetic-worker',${lease},now()+interval '1 hour')`;return{...f,job,lease,args:[f.objectPublic,job,lease]}}
const invoke=(f:Awaited<ReturnType<typeof mediaFixture>>,context=service(),args=f.args)=>route('resolve_file_media_owner',args,['tenant_id'],context)
it('FILES-MEDIA-ROUTING-001: mTLS exact job/object/upload returns only partition; wrong parameters, kind or upload cannot route',async()=>{
 const f=await mediaFixture(),before=await snapshot();expect(await invoke(f)).toEqual([{tenant_id:f.owner.tenant}])
 for(const context of [actor(f.uploader),actor(f.owner)])expect(await invoke(f,context)).toEqual([])
 // No identity or bootstrap scope is rejected before any routing SQL runs.
 await expect(invoke(f,createExecutionContext({entrypoint:'internal'}))).rejects.toMatchObject({message:'RLS 事务缺少可信身份或启动范围。'})
 for(let i=0;i<3;i++){const args=[...f.args];args[i]=randomUUID();expect(await invoke(f,service(),args)).toEqual([])}
 expect(await snapshot()).toEqual(before)
 await db.admin`UPDATE feishu_admin.platform_job SET kind='files.scan' WHERE public_id=${f.job}`;expect(await invoke(f)).toEqual([])
 await db.admin`UPDATE feishu_admin.platform_job SET kind='messenger.media',payload=${JSON.stringify({object_id:f.objectPublic,upload_id:randomUUID(),scan_version:'2'})} WHERE public_id=${f.job}`;expect(await invoke(f)).toEqual([])
})
it('FILES-MEDIA-ROUTING-002: expired claims reject, exact media receipt permits finished replay and other consumer or lease does not',async()=>{
 const f=await mediaFixture();await db.admin`UPDATE feishu_admin.platform_job SET lease_until=now()-interval '1 second' WHERE public_id=${f.job}`;expect(await invoke(f)).toEqual([])
 await db.admin`INSERT INTO feishu_admin.platform_consumer_receipt(consumer,source_event_id,result_hash,resource_version)VALUES('files.scan',${f.job+':'+f.lease},${'c'.repeat(64)},'2')`;expect(await invoke(f)).toEqual([])
 await db.admin`INSERT INTO feishu_admin.platform_consumer_receipt(consumer,source_event_id,result_hash,resource_version)VALUES('messenger.media',${f.job+':'+f.lease},${'c'.repeat(64)},'2')`
 // Prepare a completed fixture with a valid final claim; the global database
 // guard separately prohibits committing an actually expired claim.
 await db.admin`UPDATE feishu_admin.platform_job SET lease_until=now()+interval '1 minute' WHERE public_id=${f.job}`
 await db.admin`UPDATE feishu_admin.platform_job SET state='succeeded',lease_owner=NULL,lease_token=NULL,lease_until=NULL,finished_at=now() WHERE public_id=${f.job}`
 const before=await snapshot();expect(await invoke(f)).toEqual([{tenant_id:f.owner.tenant}]);expect(await invoke(f,service(),[f.objectPublic,f.job,randomUUID()])).toEqual([]);expect(await snapshot()).toEqual(before)
})
it('FILES-MEDIA-ROUTING-003: cross-tenant payload cannot connect foreign bytes and Worker/maintenance have no EXECUTE',async()=>{
 const f=await mediaFixture(),other=await mediaFixture();await db.admin`UPDATE feishu_admin.platform_job SET payload=${JSON.stringify({object_id:other.objectPublic,upload_id:other.uploadPublic,scan_version:'2'})} WHERE public_id=${f.job}`
 expect(await invoke(f,service(),[other.objectPublic,f.job,f.lease])).toEqual([])
 for(const url of [db.workerUrl,db.retentionUrl,db.operatorUrl]){const client=await mysql.createConnection(url);try{await client.query("SET @mokelay_app_service_scope='mtls'");await expect(client.query('CALL lark_runtime.resolve_file_media_owner(?,?,?)',f.args)).rejects.toMatchObject({code:'ER_PROCACCESS_DENIED_ERROR'})}finally{await client.end()}}
})
it('FILES-MEDIA-ROUTING-004: repeated service calls preserve immutable context and do not leak service authority to subsequent member calls',async()=>{
 const f=await mediaFixture(),context=service(),before=await snapshot(),serialized=JSON.stringify(context)
 for(let i=0;i<3;i++){expect(await invoke(f,context)).toEqual([{tenant_id:f.owner.tenant}]);expect(await invoke(f,actor(f.owner))).toEqual([])}
 expect(JSON.stringify(context)).toBe(serialized);expect(context.principal).toBeUndefined();expect(await snapshot()).toEqual(before)
})

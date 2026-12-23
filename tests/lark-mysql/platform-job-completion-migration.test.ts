import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { gunzipSync } from 'node:zlib'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import mysql from 'mysql2/promise'
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest'
import { closeDatasourceConnection } from 'mokelay-server-core/utils/db'
import { createLarkMysqlTestDatabase } from '../helpers/lark-mysql'
import { recordLarkEvidence } from '../helpers/lark-evidence'
// @ts-expect-error This JavaScript migration exposes an isolated test executor.
import { applyPlatformJobCompletionMigration } from '../../scripts/migrate-lark-mysql-platform-job-completion.mjs'

const sha = (v: unknown) => createHash('sha256').update(typeof v === 'string' ? v : JSON.stringify(v)).digest('hex')
let db: Awaited<ReturnType<typeof createLarkMysqlTestDatabase>>, admin: mysql.Connection
let directory: string, credentialsFile: string, migration: any, model: any, security: any, before: any
async function query(sql: string, values: unknown[] = []): Promise<any[]> { return (await admin.query(sql, values))[0] as any[] }
beforeAll(async () => {
 directory = await mkdtemp(join(tmpdir(), 'lark-job-completion-migration-'))
 const specs = join(directory, 'specs'), target = join(specs, 'design/platform/db/mysql')
 await mkdir(target, { recursive: true })
 const pinned = JSON.parse(gunzipSync(await readFile(new URL('../fixtures/lark-mysql/files-quota-ledger-v25.json.gz', import.meta.url))).toString('utf8'))
 migration = JSON.parse(await readFile(resolve(process.env.LARK_SPEC_ROOT ?? '../../../mokelay-lark-workspace', 'design/platform/db/mysql/migrations/0027-platform-job-completion.json'), 'utf8'))
 const predecessor = JSON.parse(await readFile(resolve(process.env.LARK_SPEC_ROOT ?? '../../../mokelay-lark-workspace', 'design/platform/db/mysql/migrations/0026-files-owner-routing.json'),'utf8'))
 const baseline = structuredClone(pinned)
 for (const patch of predecessor.securityForwardMetadata) baseline.security[patch.path[0]] = patch.value
 baseline.security.procedureGrants = predecessor.afterProcedureGrants
 for (const step of predecessor.additions) baseline.security.statements.splice(predecessor.additionPositions[step.name],0,step)
 expect(sha(baseline.security)).toBe(predecessor.toSecuritySha256)
 model = baseline.schema; security = structuredClone(baseline.security)
 expect(sha(model)).toBe(migration.modelSha256); expect(sha(security)).toBe(migration.fromSecuritySha256)
 for (const patch of migration.securityForwardMetadata) security[patch.path[0]] = patch.value
 security.procedureGrants=migration.afterProcedureGrants
 for (const step of migration.additions) security.statements.splice(migration.additionPositions[step.name],0,step)
 expect(sha(security)).toBe(migration.toSecuritySha256)
 for (const name of ['schema', 'security', 'seed']) await writeFile(join(target, name + '.manifest.json'), JSON.stringify(baseline[name]))
 const prior = process.env.LARK_SPEC_ROOT; process.env.LARK_SPEC_ROOT = specs
 try { db = await createLarkMysqlTestDatabase() } finally { if (prior === undefined) delete process.env.LARK_SPEC_ROOT; else process.env.LARK_SPEC_ROOT = prior }
 await closeDatasourceConnection('Lark')
 admin = await mysql.createConnection({ socketPath: db.socketPath, user: 'root', database: 'lark', supportBigNumbers: true, bigNumberStrings: true, dateStrings: true })
 await query('CREATE TABLE _mokelay_schema_steps(step_key VARCHAR(150) PRIMARY KEY,statement_sha CHAR(64) NOT NULL,applied_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6)) ENGINE=InnoDB')
 for (const [domain, definition] of [['model', model], ['security', baseline.security]] as const) {
  const entries = definition.statements.map((s: any) => [(domain === 'security' ? 'security:' : '') + s.kind + ':' + s.name, s.sha256])
  await query('INSERT INTO _mokelay_schema_steps(step_key,statement_sha) VALUES ' + entries.map(() => '(?,?)').join(','), entries.flat())
 }
 credentialsFile = join(directory, 'local.env')
 await writeFile(credentialsFile, '# Original comments remain\nLARK_MYSQL_SECURITY_SHA256=' + migration.fromSecuritySha256 + '\nSYNTHETIC_SETTING="unchanged value"\n', { mode: 0o600 })
 const [tenant] = await db.admin`INSERT INTO feishu_admin.tenant(code,name) VALUES(${randomUUID()},'Routing migration fixture') RETURNING id`
 await db.admin`INSERT INTO feishu_admin.member(tenant_id,public_id,display_name,account_status) VALUES(${tenant!.id},${randomUUID()},'Unchanged historical member','active')`
 const historical=randomUUID(), expired=randomUUID()
 await query("INSERT INTO platform_job(public_id,kind,source_event_id,dedupe_key,payload,state,finished_at) VALUES(?,'files.scan',?,?,JSON_OBJECT(),'succeeded',CURRENT_TIMESTAMP(6)-INTERVAL 1 DAY)",[historical,historical,historical])
 await query("INSERT INTO platform_job(public_id,kind,source_event_id,dedupe_key,payload,state,lease_owner,lease_token,lease_until) VALUES(?,'files.scan',?,?,JSON_OBJECT(),'running','historical-worker',?,CURRENT_TIMESTAMP(6)-INTERVAL 1 DAY)",[expired,expired,expired,randomUUID()])
 before = await snapshot()
}, 120_000)
afterAll(async () => { await admin?.end(); await db?.close(); if (directory) await rm(directory, { recursive: true, force: true }) })
afterEach(async () => { if (admin) recordLarkEvidence('database', { scope: 'Historical v26 to v27 private MySQL completion guard migration', ...await snapshot() }) })
async function snapshot() {
 const grants = []
 for (const row of await query('SELECT username,role FROM _mokelay_runtime_identities ORDER BY role')) grants.push({ role: row.role, grants: await query('SHOW GRANTS FOR ?@?', [row.username, '127.0.0.1']) })
 return { members: await query('SELECT id,tenant_id,public_id,display_name,account_status,row_version FROM member ORDER BY id'),
  tenants: await query('SELECT id,public_id,code,name,status,row_version FROM tenant ORDER BY id'),
  jobs: await query('SELECT * FROM platform_job ORDER BY id'),
  identities: await query('SELECT * FROM _mokelay_runtime_identities ORDER BY role'),
  locks: await query("SELECT User,account_locked FROM mysql.user WHERE User LIKE 'lark_test_%' ORDER BY User"),
  procedures: await query("SELECT ROUTINE_NAME FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA='lark_runtime' AND ROUTINE_TYPE='PROCEDURE' ORDER BY ROUTINE_NAME"),
  guards: await query("SELECT TRIGGER_NAME,ACTION_STATEMENT FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA='lark' ORDER BY TRIGGER_NAME"),
  ledger: await query('SELECT step_key,statement_sha FROM _mokelay_schema_steps ORDER BY step_key'), grants,
  status: await query('SELECT security_sha256 FROM lark_runtime._mokelay_runtime_status'), credentials: sha(await readFile(credentialsFile, 'utf8')) }
}
const run = (fault?: (step: string) => void | Promise<void>) => applyPlatformJobCompletionMigration({ connection: admin, migration, model, security, credentialsFile, rollbackDirectory: join(directory, 'rollback'), fault })

it('JOB-COMPLETION-MIGRATION-001: refuses any active runtime role before changing guards or grants', async () => {
 for (const url of [process.env.Lark_DATABASE_URL!, db.workerUrl, db.retentionUrl, db.operatorUrl]) {
  const peer = await mysql.createConnection(url)
  try { await expect(run()).rejects.toMatchObject({ report: { maintenanceLocked: false, status: 'failed' } }); expect(await snapshot()).toEqual(before) }
  finally { await peer.end() }
 }
})
it('JOB-COMPLETION-MIGRATION-002: rejects live ledger drift and an untracked completion guard', async () => {
 const step = model.statements[0], key = step.kind + ':' + step.name
 await query('UPDATE _mokelay_schema_steps SET statement_sha=? WHERE step_key=?', ['0'.repeat(64), key])
 await expect(run()).rejects.toMatchObject({ report: { maintenanceLocked: false } })
 await query('UPDATE _mokelay_schema_steps SET statement_sha=? WHERE step_key=?', [step.sha256, key])
 await query("CREATE TRIGGER lark.mx_platform_job_completion BEFORE UPDATE ON lark.platform_job FOR EACH ROW SET @invalid_guard=1")
 await expect(run()).rejects.toMatchObject({ report: { maintenanceLocked: false } })
 await query('DROP TRIGGER lark.mx_platform_job_completion')
 expect(await snapshot()).toEqual(before)
})
it('JOB-COMPLETION-MIGRATION-003: restores data, grants, guards, environment and role locks after every partial phase', async () => {
 const phases = [...migration.additions.map((s: any) => 'create:' + s.name), 'grant:web','grant:worker','ledgers', 'status', 'credentials']
 for (const phase of phases) {
  await expect(run(async step => { if (step === phase) {
   expect((await query("SELECT account_locked FROM mysql.user WHERE User LIKE 'lark_test_%'")).every(r => r.account_locked === 'Y')).toBe(true)
   throw new Error('Controlled completion migration failure')
  } })).rejects.toMatchObject({ report: { status: 'failed', rolledBack: true, maintenanceLocked: false } })
  expect(await snapshot()).toEqual(before)
 }
}, 60_000)
it('JOB-COMPLETION-MIGRATION-004: installs the completion guard and read-only Web/Worker clock with unchanged business data and is repeatable', async () => {
 const result = await run(); expect(result.status).toBe('passed'); expect(result.applied).toHaveLength(2)
 const after = await snapshot()
 for (const name of ['members', 'tenants', 'jobs', 'identities', 'locks']) expect(after[name as keyof typeof after]).toEqual(before[name])
 expect(after.guards).toHaveLength(before.guards.length + 1)
 expect(after.procedures).toHaveLength(before.procedures.length+1)
 for(let i=0;i<after.grants.length;i++){const next=after.grants[i]!,old=before.grants[i]!;expect(next.role).toBe(old.role);expect(next.grants.filter((g:any)=>!String(Object.values(g)[0]).includes('`current_database_time`'))).toEqual(old.grants)}
 expect(after.status).toEqual([{ security_sha256: migration.toSecuritySha256 }])
 expect(await readFile(credentialsFile, 'utf8')).toBe('# Original comments remain\nLARK_MYSQL_SECURITY_SHA256=' + migration.toSecuritySha256 + '\nSYNTHETIC_SETTING="unchanged value"\n')
 expect((await run()).status).toBe('already_applied'); expect(await snapshot()).toEqual(after)
})

it('JOB-COMPLETION-MIGRATION-005: admin, Web and Worker cannot complete an expired database lease even if the host timestamp is behind', async () => {
 const [tenant] = await db.admin`INSERT INTO feishu_admin.tenant(code,name) VALUES(${randomUUID()},'Completion invariant') RETURNING id`
 for (const role of ['admin', 'web', 'worker']) {
  const client = role === 'admin' ? admin : await mysql.createConnection(role === 'web' ? process.env.Lark_DATABASE_URL! : db.workerUrl)
  try {
   await client.query("SET time_zone='+00:00',@mokelay_app_tenant_id=?,@mokelay_app_worker_scope=?,@mokelay_app_service_scope=?", [String(tenant!.id),role==='worker'?'1':'',role==='web'?'mtls':''])
   const id=randomUUID(), token=randomUUID()
   await query("INSERT INTO platform_job(public_id,tenant_id,kind,source_event_id,dedupe_key,payload,state,lease_owner,lease_token,lease_until) VALUES(?,?,'files.scan',?,?,JSON_OBJECT(),'running','worker',?,CURRENT_TIMESTAMP(6)-INTERVAL 1 SECOND)",[id,tenant!.id,id,id,token])
   const old=await query('SELECT * FROM platform_job WHERE public_id=?',[id])
   await expect(client.query("UPDATE "+(role==='admin'?'lark':'lark_runtime')+".platform_job SET state='succeeded',finished_at=CURRENT_TIMESTAMP(6)-INTERVAL 1 HOUR,lease_owner=NULL,lease_token=NULL,lease_until=NULL WHERE public_id=?",[id])).rejects.toMatchObject({code:'ER_SIGNAL_EXCEPTION',sqlMessage:'JOB_LEASE_LOST'})
   expect(await query('SELECT * FROM platform_job WHERE public_id=?',[id])).toEqual(old)
  } finally { if(role!=='admin') await client.end() }
 }
})
it('JOB-COMPLETION-MIGRATION-006: live completion requires finished_at and cleared lease; failed statement keeps the original row',async()=>{
 const id=randomUUID(),token=randomUUID()
 await query("INSERT INTO platform_job(public_id,kind,source_event_id,dedupe_key,payload,state,lease_owner,lease_token,lease_until) VALUES(?,'files.scan',?,?,JSON_OBJECT(),'running','worker',?,CURRENT_TIMESTAMP(6)+INTERVAL 60 SECOND)",[id,id,id,token])
 const old=await query('SELECT * FROM platform_job WHERE public_id=?',[id])
 await expect(query("UPDATE platform_job SET state='succeeded',lease_owner=NULL,lease_token=NULL,lease_until=NULL WHERE public_id=?",[id])).rejects.toMatchObject({sqlMessage:'JOB_LEASE_LOST'})
 expect(await query('SELECT * FROM platform_job WHERE public_id=?',[id])).toEqual(old)
 await expect(query("UPDATE platform_job SET state='succeeded',finished_at=CURRENT_TIMESTAMP(6) WHERE public_id=?",[id])).rejects.toBeTruthy()
 expect(await query('SELECT * FROM platform_job WHERE public_id=?',[id])).toEqual(old)
 await query("UPDATE platform_job SET state='succeeded',finished_at=CURRENT_TIMESTAMP(6),lease_owner=NULL,lease_token=NULL,lease_until=NULL,row_version=row_version+1 WHERE public_id=?",[id])
 const [done]=await query('SELECT state,lease_owner,lease_token,lease_until,finished_at,row_version FROM platform_job WHERE public_id=?',[id])
 expect(done).toMatchObject({state:'succeeded',lease_owner:null,lease_token:null,lease_until:null,row_version:'2'});expect(done.finished_at).not.toBeNull()
 const historical=randomUUID();await query("INSERT INTO platform_job(public_id,kind,source_event_id,dedupe_key,payload,state,finished_at) VALUES(?,'files.scan',?,?,JSON_OBJECT(),'succeeded',CURRENT_TIMESTAMP(6)-INTERVAL 1 DAY)",[historical,historical,historical])
 expect((await query('SELECT state FROM platform_job WHERE public_id=?',[historical]))[0].state).toBe('succeeded')
})
it('JOB-COMPLETION-MIGRATION-007: drifted installed guard is rejected on a repeat run without silently repairing it',async()=>{
 const current=await snapshot(), step=migration.additions.find((s:any)=>s.kind==='guard')
 await query('DROP TRIGGER lark.mx_platform_job_completion')
 await query('CREATE TRIGGER lark.mx_platform_job_completion BEFORE UPDATE ON lark.platform_job FOR EACH ROW SET @untracked=1')
 await expect(run()).rejects.toMatchObject({report:{status:'failed',maintenanceLocked:false}})
 await query('DROP TRIGGER lark.mx_platform_job_completion');await query(step.sql.replaceAll('{{base}}','`lark`').replaceAll('{{views}}','`lark_runtime`'))
 expect(await snapshot()).toEqual(current)
})
it('JOB-COMPLETION-MIGRATION-008: approved database clock returns one DB timestamp to Web/Worker only and needs no business scope',async()=>{
 const roles:[string,string][]=[['web',process.env.Lark_DATABASE_URL!],['worker',db.workerUrl],['retention',db.retentionUrl],['operator',db.operatorUrl]]
 const rows=await query('SELECT * FROM platform_job ORDER BY id')
 for(const[role,url]of roles){const c=await mysql.createConnection({...Object.fromEntries([]),uri:url,dateStrings:true} as any);try{await c.query("SET time_zone='+00:00'");if(['web','worker'].includes(role)){const [start]=await c.query('SELECT CURRENT_TIMESTAMP(6) AS at') as any;const[result]=await c.query('CALL lark_runtime.current_database_time()') as any;const[end]=await c.query('SELECT CURRENT_TIMESTAMP(6) AS at') as any;expect(result[0]).toHaveLength(1);expect(Object.keys(result[0][0])).toEqual(['at']);expect(result[0][0].at>=start[0].at&&result[0][0].at<=end[0].at).toBe(true)}else await expect(c.query('CALL lark_runtime.current_database_time()')).rejects.toMatchObject({code:'ER_PROCACCESS_DENIED_ERROR'})}finally{await c.end()}}
 expect(await query('SELECT * FROM platform_job ORDER BY id')).toEqual(rows)
})

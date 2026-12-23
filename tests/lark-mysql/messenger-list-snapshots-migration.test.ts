import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { gunzipSync } from 'node:zlib'
import { join } from 'node:path'
import mysql from 'mysql2/promise'
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest'
import { closeDatasourceConnection } from 'mokelay-server-core/utils/db'
import { createLarkMysqlTestDatabase } from '../helpers/lark-mysql'
import { recordLarkEvidence } from '../helpers/lark-evidence'
// @ts-expect-error JavaScript migration intentionally exports a testable executor.
import { applyMessengerListSnapshotMigration, snapshotMigrationBefore } from '../../scripts/migrate-lark-mysql-messenger-list-snapshots.mjs'

// Pinned 0033 -> 0034, deliberately independent of future canonical models.
// This file has not been executed in the frozen Files validation window.
const sha=(v:unknown)=>createHash('sha256').update(typeof v==='string'?v:JSON.stringify(v)).digest('hex')
const key=(domain:string,s:any)=>(domain==='security'?'security:':'')+s.kind+':'+s.name
const qualified=(sql:string)=>sql.replaceAll('{{base}}','`lark`').replaceAll('{{views}}','`lark_runtime`')
let db:Awaited<ReturnType<typeof createLarkMysqlTestDatabase>>,admin:mysql.Connection,directory:string,credentialsFile:string
let migration:any,model:any,security:any,oldModel:any,oldSecurity:any,before:any,tenant:string
async function query(sql:string,values:unknown[]=[]):Promise<any[]>{return(await admin.query(sql,values))[0]as any[]}
const run=(fault?:(step:string)=>void|Promise<void>)=>applyMessengerListSnapshotMigration({connection:admin,migration,model,security,credentialsFile,rollbackDirectory:join(directory,'rollback'),fault})
async function snapshot(){return{
 business:await query('SELECT * FROM tenant ORDER BY id'),
 ledger:await query('SELECT step_key,statement_sha FROM _mokelay_schema_steps ORDER BY step_key'),
 fingerprints:await query('SELECT * FROM _mokelay_schema_objects ORDER BY object_key'),
 identities:await query('SELECT * FROM _mokelay_runtime_identities ORDER BY role'),
 locks:await query("SELECT User,account_locked FROM mysql.user WHERE User LIKE 'lark_test_%' ORDER BY User"),
 status:await query('SELECT security_sha256 FROM lark_runtime._mokelay_runtime_status'),
 tables:await query("SELECT TABLE_SCHEMA,TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA IN ('lark','lark_runtime') AND TABLE_NAME IN ('msg_list_snapshot','msg_list_snapshot_item') ORDER BY TABLE_SCHEMA,TABLE_NAME"),
 credentialsSha256:sha(await readFile(credentialsFile,'utf8')),
}}
beforeAll(async()=>{
 directory=await mkdtemp(join(tmpdir(),'lark-list-snapshot-migration-'));const specs=join(directory,'specs'),target=join(specs,'design/platform/db/mysql');await mkdir(target,{recursive:true})
 const pinned=JSON.parse(gunzipSync(await readFile(new URL('../fixtures/lark-mysql/messenger-list-snapshots-v34.json.gz',import.meta.url))).toString('utf8'))
 migration=pinned.migration;model=pinned.schema;security=pinned.security
 expect(sha(model)).toBe(migration.toModelSha256);expect(sha(security)).toBe(migration.toSecuritySha256)
 ;({oldModel,oldSecurity}=snapshotMigrationBefore(migration,model,security))
 expect(oldModel.tableCount).toBe(229);expect(model.tableCount).toBe(231)
 expect(sha(oldModel)).toBe(migration.fromModelSha256);expect(sha(oldSecurity)).toBe(migration.fromSecuritySha256)
 for(const[name,value]of[['schema',oldModel],['security',oldSecurity],['seed',pinned.seed]])await writeFile(join(target,name+'.manifest.json'),JSON.stringify(value))
 const prior=process.env.LARK_SPEC_ROOT;process.env.LARK_SPEC_ROOT=specs
 try{db=await createLarkMysqlTestDatabase()}finally{if(prior===undefined)delete process.env.LARK_SPEC_ROOT;else process.env.LARK_SPEC_ROOT=prior}
 await closeDatasourceConnection('Lark')
 admin=await mysql.createConnection({socketPath:db.socketPath,user:'root',database:'lark',supportBigNumbers:true,bigNumberStrings:true,dateStrings:true})
 await query("SET time_zone='+00:00'");await query('SET NAMES utf8mb4 COLLATE utf8mb4_0900_as_cs')
 await query('CREATE TABLE _mokelay_schema_steps(step_key VARCHAR(150) PRIMARY KEY,statement_sha CHAR(64) NOT NULL,applied_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6)) ENGINE=InnoDB')
 await query('CREATE TABLE _mokelay_schema_objects(object_key VARCHAR(150) PRIMARY KEY,definition_sha CHAR(64) NOT NULL) ENGINE=InnoDB')
 for(const[domain,source]of[['model',oldModel],['security',oldSecurity]]as const){const entries=source.statements.map((s:any)=>[key(domain,s),s.sha256]);await query('INSERT INTO _mokelay_schema_steps(step_key,statement_sha) VALUES '+entries.map(()=>'(?,?)').join(','),entries.flat())}
 // The installer fingerprints every model table/trigger after all FKs exist.
 // Do not weaken this to only the two new tables or only changed statements.
 for(const s of oldModel.statements.filter((s:any)=>['table','trigger'].includes(s.kind))){const[row]=await query('SHOW CREATE '+s.kind.toUpperCase()+' `'+s.name+'`');await query('INSERT INTO _mokelay_schema_objects VALUES(?,?)',[key('model',s),sha(s.kind==='table'?row['Create Table'].replace(/ AUTO_INCREMENT=\d+/g,''):row['SQL Original Statement'])])}
 credentialsFile=join(directory,'local.env');await writeFile(credentialsFile,'LARK_MYSQL_SECURITY_SHA256='+migration.fromSecuritySha256+'\n# Keep formatting and unrelated settings\nSYNTHETIC_SETTING="unchanged value"\n',{mode:0o600})
 const[t]=await db.admin`INSERT INTO feishu_admin.tenant(code,name) VALUES(${randomUUID()},'Unchanged business row') RETURNING id`;tenant=String(t!.id)
 before=await snapshot()
},120_000)
afterAll(async()=>{await admin?.end();await db?.close();if(directory)await rm(directory,{recursive:true,force:true})})
afterEach(async()=>{if(before)recordLarkEvidence('database',{scope:'Frozen 229-table revision to 231-table snapshot migration; actual restricted MySQL roles',...await snapshot()})})

it('MSG-SNAPSHOT-MIGRATION-001: frozen manifests reject incorrect predecessor or unknown changes without touching MySQL',()=>{
 const bad=structuredClone(migration);bad.fromModelSha256='0'.repeat(64)
 expect(()=>snapshotMigrationBefore(bad,model,security)).toThrow()
 const altered=structuredClone(model);altered.tables[0].columns.push('not_authorized')
 expect(()=>snapshotMigrationBefore(migration,altered,security)).toThrow()
})
it('MSG-SNAPSHOT-MIGRATION-002: full old ledger, live model, helper and unknown same-name objects reject drift before DDL',async()=>{
 const victim=oldModel.statements.find((s:any)=>s.kind==='table'),k=key('model',victim)
 await query('UPDATE _mokelay_schema_steps SET statement_sha=? WHERE step_key=?',['0'.repeat(64),k])
 try{await expect(run()).rejects.toMatchObject({report:{status:'failed',maintenanceLocked:false}})}finally{await query('UPDATE _mokelay_schema_steps SET statement_sha=? WHERE step_key=?',[victim.sha256,k])}
 await query('ALTER TABLE tenant ADD COLUMN synthetic_drift INT NULL')
 try{await expect(run()).rejects.toMatchObject({report:{status:'failed',maintenanceLocked:false,error:{message:expect.stringContaining('Live model drift')}}})}finally{await query('ALTER TABLE tenant DROP COLUMN synthetic_drift')}
 const step=migration.securityReplacements[0].before;await query('DROP FUNCTION lark_runtime.context_value');await query(qualified(step.sql.replace(/RETURN [\s\S]+$/,"RETURN 'unsafe'")))
 try{await expect(run()).rejects.toMatchObject({report:{status:'failed',maintenanceLocked:false,error:{message:expect.stringContaining('Live function drift')}}})}finally{await query('DROP FUNCTION lark_runtime.context_value');await query(qualified(step.sql))}
 await query('CREATE TABLE msg_list_snapshot(sentinel INT PRIMARY KEY)');await query('INSERT INTO msg_list_snapshot VALUES(1)')
 try{await expect(run()).rejects.toMatchObject({report:{status:'failed',maintenanceLocked:false}});expect(await query('SELECT * FROM msg_list_snapshot')).toEqual([{sentinel:1}])}finally{await query('DROP TABLE msg_list_snapshot')}
 expect(await snapshot()).toEqual(before)
})
it('MSG-SNAPSHOT-MIGRATION-003: each installed runtime role blocks migration while connected; extra grants fail closed',async()=>{
 for(const url of[process.env.Lark_DATABASE_URL!,db.workerUrl,db.retentionUrl,db.operatorUrl]){const client=await mysql.createConnection(url);try{await expect(run()).rejects.toMatchObject({report:{status:'failed',maintenanceLocked:false}});expect(await snapshot()).toEqual(before)}finally{await client.end()}}
 const[user]=await query("SELECT username FROM _mokelay_runtime_identities WHERE role='worker'")
 await query('GRANT DELETE ON lark_runtime.doc_policy TO ?@?',[user.username,'127.0.0.1'])
 try{await expect(run()).rejects.toMatchObject({report:{status:'failed',maintenanceLocked:false}})}finally{await query('REVOKE DELETE ON lark_runtime.doc_policy FROM ?@?',[user.username,'127.0.0.1'])}
 expect(await snapshot()).toEqual(before)
})
it('MSG-SNAPSHOT-MIGRATION-004: faults at every additive DDL, replacement, grant and ledger boundary restore the frozen predecessor',async()=>{
 const phases=[...migration.modelAdditions.map((s:any)=>key('model',s)),...migration.securityReplacements.map((s:any)=>key('security',s.after)),...migration.securityAdditions.map((s:any)=>key('security',s)),...migration.grantDelta.map((s:any)=>'grant:'+s.role+':'+s.table+':'+s.operation),'ledgers','status','credentials']
 for(const phase of phases){await expect(run(async step=>{if(step===phase){expect((await query("SELECT account_locked FROM mysql.user WHERE User LIKE 'lark_test_%'")).map(x=>x.account_locked)).toEqual(['Y','Y','Y','Y']);throw Error('Controlled snapshot migration fault')}})).rejects.toMatchObject({report:{status:'failed',rolledBack:true,maintenanceLocked:false}});expect(await snapshot()).toEqual(before)}
 recordLarkEvidence('database',{check:'Each additive migration mutation restored',phases})
},240_000)
it('MSG-SNAPSHOT-MIGRATION-010: differing base schema collation preserves exact runtime routine context through rollback',async()=>{
 const [original]=await query('SHOW CREATE FUNCTION lark_runtime.context_value')
 // Match the existing local database: legacy base default, strict runtime schema.
 await query('ALTER DATABASE lark CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci')
 try{
  await expect(run(async step=>{if(step==='status')throw Error('Controlled rollback with legacy base collation')})).rejects.toMatchObject({report:{status:'failed',rolledBack:true,maintenanceLocked:false}})
  expect(await snapshot()).toEqual(before)
  const [restored]=await query('SHOW CREATE FUNCTION lark_runtime.context_value')
  expect(restored).toEqual(original)
  expect(await query('SELECT DATABASE() AS name')).toEqual([{name:'lark'}])
  expect((await query("SELECT DEFAULT_COLLATION_NAME AS name FROM information_schema.SCHEMATA WHERE SCHEMA_NAME='lark'"))[0]).toEqual({name:'utf8mb4_unicode_ci'})
 }finally{await query('ALTER DATABASE lark CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_cs')}
},30_000)
it('MSG-SNAPSHOT-MIGRATION-009: unknown rows in a partially created table are preserved and keep runtime locked',async()=>{
 const publicId=randomUUID()
 await expect(run(async step=>{if(step==='table:msg_list_snapshot'){
  await query('INSERT INTO msg_list_snapshot(public_id,identity_tenant_id,member_id,account_id,session_id,context_id,auth_version,filter_hash,page_size,snapshot_at,expires_at,candidate_count,item_count,discovery_seq) VALUES(?,?,?,?,?,?,?,?,?,CURRENT_TIMESTAMP(6),CURRENT_TIMESTAMP(6)+INTERVAL 15 MINUTE,0,0,0)',[publicId,tenant,'9002','9007199254740993','9007199254740995',randomUUID(),'1','a'.repeat(64),'20'])
  throw Error('Controlled unknown metadata after DDL')
 }})).rejects.toMatchObject({report:{status:'failed',maintenanceLocked:true,error:{message:expect.stringContaining('Unexpected new metadata')}}})
 expect(await query('SELECT public_id FROM msg_list_snapshot')).toEqual([{public_id:publicId}])
 expect((await query("SELECT account_locked FROM mysql.user WHERE User LIKE 'lark_test_%'")).map(x=>x.account_locked)).toEqual(['Y','Y','Y','Y'])
 // Explicit private-fixture recovery, never part of the production executor.
 // The executor above deliberately did not delete the unexpected metadata.
 await query('DELETE FROM msg_list_snapshot WHERE public_id=?',[publicId]);await query('DROP TABLE msg_list_snapshot')
 for(const role of await query('SELECT username FROM _mokelay_runtime_identities'))await query('ALTER USER ?@? ACCOUNT UNLOCK',[role.username,'127.0.0.1'])
 expect(await snapshot()).toEqual(before)
})
it('MSG-SNAPSHOT-MIGRATION-005: prelocked roles remain locked after a failed migration and the later successful additive migration',async()=>{
 const[user]=await query("SELECT username FROM _mokelay_runtime_identities WHERE role='operator'")
 await query('ALTER USER ?@? ACCOUNT LOCK',[user.username,'127.0.0.1'])
 try{
  const lockedBefore=await snapshot()
  await expect(run(step=>{if(step==='security:function:context_value')throw Error('Controlled locked-role fault')})).rejects.toMatchObject({report:{rolledBack:true,maintenanceLocked:false}})
  expect(await snapshot()).toEqual(lockedBefore)
  const result=await run();expect(result.status).toBe('passed');expect(result.maintenanceRoles.sort()).toEqual(['operator','retention','web','worker'])
  const after=await snapshot();for(const name of['business','identities','locks'])expect(after[name as keyof typeof after]).toEqual(lockedBefore[name as keyof typeof lockedBefore])
  expect(after.status).toEqual([{security_sha256:migration.toSecuritySha256}]);expect(after.tables).toHaveLength(4)
  expect(Number((await query('SELECT COUNT(*) AS n FROM msg_list_snapshot'))[0].n)).toBe(0);expect(Number((await query('SELECT COUNT(*) AS n FROM msg_list_snapshot_item'))[0].n)).toBe(0)
  expect((await readFile(credentialsFile,'utf8')).includes('SYNTHETIC_SETTING="unchanged value"')).toBe(true)
  expect((await run()).status).toBe('already_applied');expect(await snapshot()).toEqual(after)
 }finally{await query('ALTER USER ?@? ACCOUNT UNLOCK',[user.username,'127.0.0.1'])}
})
it('MSG-SNAPSHOT-MIGRATION-006: repeated execution verifies real new table, function, view and guard definitions',async()=>{
 const after=await snapshot(),fn=migration.securityAdditions.find((s:any)=>s.kind==='function')
 await query('DROP FUNCTION lark_runtime.`'+fn.name+'`');await query(qualified(fn.sql.replace(/RETURN [\s\S]+$/,'RETURN 1')))
 try{await expect(run()).rejects.toMatchObject({report:{maintenanceLocked:false,error:{message:expect.stringContaining('Live function drift')}}})}finally{await query('DROP FUNCTION lark_runtime.`'+fn.name+'`');await query(qualified(fn.sql))}
 const view=migration.securityAdditions.find((s:any)=>s.kind==='view')
 await query('CREATE OR REPLACE ALGORITHM=MERGE SQL SECURITY DEFINER VIEW lark_runtime.`'+view.name+'` AS SELECT * FROM lark.`'+view.name+'`')
 try{await expect(run()).rejects.toMatchObject({report:{maintenanceLocked:false,error:{message:expect.stringContaining('Live view drift')}}})}finally{await query('DROP VIEW lark_runtime.`'+view.name+'`');await query(qualified(view.sql))}
 const guard=migration.securityAdditions.find((s:any)=>s.kind==='guard')
 await query('DROP TRIGGER lark.`'+guard.name+'`');await query(qualified(guard.sql.replace(/FOR EACH ROW [\s\S]+$/,'FOR EACH ROW BEGIN SET @synthetic_guard_bypass=1; END')))
 try{await expect(run()).rejects.toMatchObject({report:{maintenanceLocked:false,error:{message:expect.stringContaining('Live trigger drift')}}})}finally{await query('DROP TRIGGER lark.`'+guard.name+'`');await query(qualified(guard.sql))}
 await query('ALTER TABLE msg_list_snapshot ADD COLUMN drift INT NULL')
 try{await expect(run()).rejects.toMatchObject({report:{maintenanceLocked:false,error:{message:expect.stringContaining('Live model drift')}}})}finally{await query('ALTER TABLE msg_list_snapshot DROP COLUMN drift')}
 expect(await snapshot()).toEqual(after);expect((await run()).status).toBe('already_applied')
})
async function insertHeader(expired:boolean){const publicId=randomUUID();await query('INSERT INTO msg_list_snapshot(public_id,identity_tenant_id,member_id,account_id,session_id,context_id,auth_version,filter_hash,page_size,snapshot_at,expires_at,candidate_count,item_count,discovery_seq) VALUES(?,?,?,?,?,?,?,?,?, ?,?,1,1,0)',[publicId,tenant,'9002','9007199254740993','9007199254740995',randomUUID(),'1','a'.repeat(64),'20',expired?'2000-01-01 00:00:00.000000':'2099-01-01 00:00:00.000000',expired?'2000-01-02 00:00:00.000000':'2100-01-01 00:00:00.000000']);return String((await query('SELECT id FROM msg_list_snapshot WHERE public_id=?',[publicId]))[0].id)}
async function insertItem(header:string,session='9007199254740995',ordinal=1){await query('INSERT INTO msg_list_snapshot_item(public_id,identity_tenant_id,member_id,account_id,session_id,snapshot_id,ordinal,conversation_id,conversation_public_id,participant_id,membership_version,pinned,pin_order,event_seq) VALUES(?,?,?,?,?,?,?,4001,?,5001,1,0,0,0)',[randomUUID(),tenant,'9002','9007199254740993',session,header,ordinal,randomUUID()])}
it('MSG-SNAPSHOT-MIGRATION-007: new RLS is session-bound, immutable and composite FK rejects owner mismatch',async()=>{
 const id=await insertHeader(false);await insertItem(id)
 const client=await mysql.createConnection({uri:process.env.Lark_DATABASE_URL!,supportBigNumbers:true,bigNumberStrings:true})
 try{
  await client.query('SET @mokelay_app_tenant_id=?,@mokelay_app_member_id=?,@mokelay_app_account_id=?,@mokelay_app_session_id=?',[tenant,'9002','9007199254740993','9007199254740995'])
  expect((await client.query('SELECT id FROM msg_list_snapshot WHERE id=?',[id]))[0]).toEqual([{id}])
  await client.query('SET @mokelay_app_session_id=?',['9007199254740996'])
  expect((await client.query('SELECT id FROM msg_list_snapshot WHERE id=?',[id]))[0]).toEqual([])
  expect((await client.query('SELECT id FROM msg_list_snapshot_item WHERE snapshot_id=?',[id]))[0]).toEqual([])
  await client.query('SET @mokelay_app_account_id=NULL,@mokelay_app_session_id=NULL')
  expect((await client.query('SELECT id FROM msg_list_snapshot WHERE id=?',[id]))[0]).toEqual([])
  await expect(client.query('SELECT * FROM lark.msg_list_snapshot')).rejects.toBeTruthy()
  await expect(client.query('UPDATE msg_list_snapshot SET page_size=1 WHERE id=?',[id])).rejects.toMatchObject({code:'ER_TABLEACCESS_DENIED_ERROR'})
  await expect(client.query('DELETE FROM msg_list_snapshot WHERE id=?',[id])).rejects.toMatchObject({code:'ER_TABLEACCESS_DENIED_ERROR'})
 }finally{await client.end()}
 await expect(insertItem(id,'9007199254740996',2)).rejects.toMatchObject({code:'ER_NO_REFERENCED_ROW_2'})
 expect(await query('SELECT session_id,ordinal FROM msg_list_snapshot_item WHERE snapshot_id=?',[id])).toEqual([{session_id:'9007199254740995',ordinal:'1'}])
})
it('MSG-SNAPSHOT-MIGRATION-008: neutral cleanup Worker has only expired row access and narrow cleanup columns',async()=>{
 const live=await insertHeader(false),expired=await insertHeader(true);await insertItem(live);await insertItem(expired)
 const client=await mysql.createConnection({uri:db.workerUrl,supportBigNumbers:true,bigNumberStrings:true})
 try{
  await client.query('SET @mokelay_app_worker_scope=1,@mokelay_app_account_id=NULL,@mokelay_app_session_id=NULL')
  expect((await client.query('SELECT id FROM msg_list_snapshot WHERE id IN (?,?) ORDER BY id',[live,expired]))[0]).toEqual([{id:expired}])
  await expect(client.query('SELECT account_id FROM msg_list_snapshot')).rejects.toMatchObject({code:'ER_COLUMNACCESS_DENIED_ERROR'})
  await expect(client.query('SELECT conversation_id FROM msg_list_snapshot_item')).rejects.toMatchObject({code:'ER_COLUMNACCESS_DENIED_ERROR'})
  await expect(client.query('INSERT INTO msg_list_snapshot(public_id) VALUES(?)',[randomUUID()])).rejects.toMatchObject({code:'ER_TABLEACCESS_DENIED_ERROR'})
  expect((await client.query<mysql.ResultSetHeader>('DELETE FROM msg_list_snapshot_item WHERE snapshot_id=?',[live]))[0].affectedRows).toBe(0)
  expect((await client.query<mysql.ResultSetHeader>('DELETE FROM msg_list_snapshot_item WHERE snapshot_id=?',[expired]))[0].affectedRows).toBe(1)
  expect((await client.query<mysql.ResultSetHeader>('DELETE FROM msg_list_snapshot WHERE id=?',[expired]))[0].affectedRows).toBe(1)
 }finally{await client.end()}
 expect(await query('SELECT id FROM msg_list_snapshot WHERE id=?',[live])).toEqual([{id:live}]);expect(await query('SELECT id FROM msg_list_snapshot WHERE id=?',[expired])).toEqual([])
 expect(await query('SELECT * FROM tenant ORDER BY id')).toEqual(before.business)
})

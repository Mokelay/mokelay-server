import {createHash,randomUUID} from 'node:crypto'
import {mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises'
import {gunzipSync} from 'node:zlib'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import mysql from 'mysql2/promise'
import {afterAll,afterEach,beforeAll,expect,it} from 'vitest'
import {closeDatasourceConnection} from 'mokelay-server-core/utils/db'
import {createLarkMysqlTestDatabase} from '../helpers/lark-mysql'
import {recordLarkEvidence} from '../helpers/lark-evidence'
// @ts-expect-error JavaScript maintenance executor is tested on a private database.
import {applyFilesMediaQuotaMigration} from '../../scripts/migrate-lark-mysql-files-media-quota.mjs'
const sha=(v:unknown)=>createHash('sha256').update(typeof v==='string'?v:JSON.stringify(v)).digest('hex')
let db:Awaited<ReturnType<typeof createLarkMysqlTestDatabase>>,admin:mysql.Connection,directory:string,credentialsFile:string,migration:any,model:any,security:any,before:any,tenant:string,peer:string,rule:string,object:string,workerUser:string
async function query(sql:string,values:unknown[]=[]):Promise<any[]>{return(await admin.query(sql,values))[0]as any[]}
beforeAll(async()=>{
 directory=await mkdtemp(join(tmpdir(),'lark-media-quota-migration-'));const specs=join(directory,'specs'),target=join(specs,'design/platform/db/mysql');await mkdir(target,{recursive:true})
 const pinned=JSON.parse(gunzipSync(await readFile(new URL('../fixtures/lark-mysql/files-media-quota-v30.json.gz',import.meta.url))).toString())
 migration=JSON.parse(await readFile(resolve(process.env.LARK_SPEC_ROOT??'../../../mokelay-lark-workspace','design/platform/db/mysql/migrations/0030-files-media-quota.json'),'utf8'));model=pinned.schema;security=pinned.security
 expect(sha(model)).toBe(migration.modelSha256);expect(sha(security)).toBe(migration.toSecuritySha256)
 const old=structuredClone(security);for(const patch of migration.securityReverseMetadata)old[patch.path[0]]=patch.value;old.statements=old.statements.map((s:any)=>migration.replacements.find((c:any)=>c.after.kind===s.kind&&c.after.name===s.name)?.before??s);expect(sha(old)).toBe(migration.fromSecuritySha256)
 for(const[name,value]of[['schema',model],['security',old],['seed',pinned.seed]])await writeFile(join(target,name+'.manifest.json'),JSON.stringify(value))
 const prior=process.env.LARK_SPEC_ROOT;process.env.LARK_SPEC_ROOT=specs;try{db=await createLarkMysqlTestDatabase()}finally{if(prior===undefined)delete process.env.LARK_SPEC_ROOT;else process.env.LARK_SPEC_ROOT=prior}
 await closeDatasourceConnection('Lark');admin=await mysql.createConnection({socketPath:db.socketPath,user:'root',database:'lark',supportBigNumbers:true,bigNumberStrings:true,dateStrings:true})
 await query('CREATE TABLE _mokelay_schema_steps(step_key VARCHAR(150) PRIMARY KEY,statement_sha CHAR(64) NOT NULL,applied_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6)) ENGINE=InnoDB')
 for(const[domain,definition]of[['model',model],['security',old]]){const rows=definition.statements.map((s:any)=>[(domain==='security'?'security:':'')+s.kind+':'+s.name,s.sha256]);await query('INSERT INTO _mokelay_schema_steps(step_key,statement_sha)VALUES '+rows.map(()=>'(?,?)').join(','),rows.flat())}
 credentialsFile=join(directory,'local.env');await writeFile(credentialsFile,'# Preserve original setting\nLARK_MYSQL_SECURITY_SHA256='+migration.fromSecuritySha256+'\nSYNTHETIC="unchanged value"\n',{mode:0o600})
 const[t]=await db.admin`INSERT INTO feishu_admin.tenant(code,name)VALUES(${randomUUID()},'Media quota') RETURNING id`;tenant=String(t!.id)
 const[p]=await db.admin`INSERT INTO feishu_admin.tenant(code,name)VALUES(${randomUUID()},'Other tenant') RETURNING id`;peer=String(p!.id)
 const[s]=await db.admin`INSERT INTO feishu_admin.scope_set(tenant_id,name,base_mode)VALUES(${tenant},'shared','all') RETURNING id`
 const[r]=await db.admin`INSERT INTO feishu_admin.quota_rule(tenant_id,scope_id,quota_code,period,limit_value,priority)VALUES(${tenant},${s!.id},'storage.bytes','total',1000,10) RETURNING id`;rule=String(r!.id)
 const[resource]=await db.admin`INSERT INTO feishu_admin.managed_resource(tenant_id,kind,external_key,title,size_bytes,status)VALUES(${tenant},'file',${randomUUID()},'Candidate',0,'active') RETURNING id`
 const[o]=await db.admin`INSERT INTO feishu_admin.stored_object(public_id,tenant_id,resource_id,provider,bucket,object_key,content_type,size_bytes)VALUES(${randomUUID()},${tenant},${resource!.id},'s3','private',${randomUUID()},'video/mp4',0) RETURNING id`;object=String(o!.id)
 workerUser=(await query("SELECT username FROM _mokelay_runtime_identities WHERE role='worker'"))[0].username;before=await snapshot()
},120000)
afterAll(async()=>{await admin?.end();await db?.close();if(directory)await rm(directory,{recursive:true,force:true})})
afterEach(async()=>{if(admin)recordLarkEvidence('database',{scope:'Private media Worker least-privilege migration and exact rollback',...await snapshot()})})
async function snapshot(){return{rows:await query('SELECT * FROM quota_reservation ORDER BY id'),rules:await query('SELECT * FROM quota_rule ORDER BY id'),objects:await query('SELECT * FROM stored_object ORDER BY id'),ledger:await query('SELECT * FROM _mokelay_schema_steps ORDER BY step_key'),identities:await query('SELECT * FROM _mokelay_runtime_identities ORDER BY role'),locks:await query("SELECT User,account_locked FROM mysql.user WHERE User LIKE 'lark_test_%' ORDER BY User"),grants:await query("SELECT User,Db,Table_name,Column_name,Column_priv FROM mysql.columns_priv WHERE Db='lark_runtime' ORDER BY User,Table_name,Column_name"),status:await query('SELECT security_sha256 FROM lark_runtime._mokelay_runtime_status'),credentials:sha(await readFile(credentialsFile,'utf8'))}}
const run=(fault?:(step:string)=>void|Promise<void>)=>applyFilesMediaQuotaMigration({connection:admin,migration,model,security,credentialsFile,rollbackDirectory:join(directory,'rollback'),fault})
it('FILES-MEDIA-QUOTA-MIGRATION-001: active Web, Worker, retention and operator connections block maintenance',async()=>{for(const url of [process.env.Lark_DATABASE_URL!,db.workerUrl,db.retentionUrl,db.operatorUrl]){const client=await mysql.createConnection(url);try{await expect(run()).rejects.toMatchObject({report:{status:'failed',maintenanceLocked:false}});expect(await snapshot()).toEqual(before)}finally{await client.end()}}})
it('FILES-MEDIA-QUOTA-MIGRATION-002: rejects ledger, live guard and wider unrelated grant drift',async()=>{
 const change=migration.replacements[0],k='security:'+change.before.kind+':'+change.before.name
 await query('UPDATE _mokelay_schema_steps SET statement_sha=? WHERE step_key=?',['0'.repeat(64),k]);await expect(run()).rejects.toMatchObject({report:{maintenanceLocked:false}});await query('UPDATE _mokelay_schema_steps SET statement_sha=? WHERE step_key=?',[change.before.sha256,k])
 await query('DROP TRIGGER `'+change.before.name+'`');await query('CREATE TRIGGER `'+change.before.name+'` BEFORE UPDATE ON quota_rule FOR EACH ROW BEGIN SET @synthetic_drift=1; END');await expect(run()).rejects.toMatchObject({report:{maintenanceLocked:false}});await query('DROP TRIGGER `'+change.before.name+'`');await query(change.before.sql.replaceAll('{{base}}','`lark`').replaceAll('{{views}}','`lark_runtime`'))
 await query('GRANT UPDATE(quantity) ON lark_runtime.quota_reservation TO ?@?',[workerUser,'127.0.0.1']);await expect(run()).rejects.toMatchObject({report:{maintenanceLocked:false}});await query('REVOKE UPDATE(quantity) ON lark_runtime.quota_reservation FROM ?@?',[workerUser,'127.0.0.1']);expect(await snapshot()).toEqual(before)
})
it('FILES-MEDIA-QUOTA-MIGRATION-003: every partial guard/grant/journal/credentials failure restores data and every role',async()=>{
 for(const phase of ['guard','grant:quota_reservation','grant:quota_rule','privileges','ledger','status','credentials']){await expect(run(step=>{if(step===phase)throw Error('Controlled migration failure')})).rejects.toMatchObject({report:{status:'failed',rolledBack:true,maintenanceLocked:false}});expect(await snapshot()).toEqual(before)}
})
it('FILES-MEDIA-QUOTA-MIGRATION-004: installs only exact grants and restrictive rule guard, preserves data and is repeatable',async()=>{
 expect((await run()).status).toBe('passed');const after=await snapshot();for(const k of ['rows','rules','objects','identities','locks'])expect(after[k as keyof typeof after]).toEqual(before[k]);expect(after.status).toEqual([{security_sha256:migration.toSecuritySha256}]);expect((await run()).status).toBe('already_applied');expect(await snapshot()).toEqual(after)
})
it('FILES-MEDIA-QUOTA-MIGRATION-005: Worker holds a real exclusive rule lock but cannot change even id=id; exact own-object inserts work',async()=>{
 const client=await mysql.createConnection({uri:db.workerUrl,supportBigNumbers:true,bigNumberStrings:true})
 try{
  await client.query('SET @mokelay_app_tenant_id=?,@mokelay_app_worker_scope=?',[tenant,'1']);await client.beginTransaction();const [rows]=await client.query('SELECT id FROM lark_runtime.quota_rule WHERE id=? FOR UPDATE',[rule]);expect(rows).toEqual([{id:rule}])
  await query('START TRANSACTION');try{await expect(query('SELECT id FROM quota_rule WHERE id=? FOR UPDATE NOWAIT',[rule])).rejects.toMatchObject({code:'ER_LOCK_NOWAIT'})}finally{await query('ROLLBACK')}
  await expect(client.query('UPDATE lark_runtime.quota_rule SET id=id WHERE id=?',[rule])).rejects.toMatchObject({code:'ER_SIGNAL_EXCEPTION'})
  await expect(client.query('UPDATE lark_runtime.quota_rule SET limit_value=99999 WHERE id=?',[rule])).rejects.toBeTruthy()
  const insert="INSERT INTO lark_runtime.quota_reservation(tenant_id,quota_rule_id,member_id,idempotency_key,window_start,quantity,status,expires_at,stored_object_id,quota_code_snapshot,period_snapshot)VALUES(?,?,NULL,?, '1970-01-01',12,'held',CURRENT_TIMESTAMP+INTERVAL 1 HOUR,?,'storage.bytes','total')"
  await client.query(insert,[tenant,rule,randomUUID(),object]);await client.query("UPDATE lark_runtime.quota_reservation SET status='committed' WHERE stored_object_id=?",[object])
  const [held]=await client.query('SELECT quantity,status,stored_object_id,tenant_id FROM lark_runtime.quota_reservation WHERE stored_object_id=?',[object]);expect(held).toEqual([{quantity:'12.000000',status:'committed',stored_object_id:object,tenant_id:tenant}]);await client.rollback()
  await client.beginTransaction();await expect(client.query(insert,[peer,rule,randomUUID(),object])).rejects.toBeTruthy();await client.rollback()
  for(const sql of ['UPDATE lark_runtime.quota_reservation SET quantity=0','DELETE FROM lark_runtime.quota_reservation','INSERT INTO lark_runtime.quota_reservation(id,tenant_id)VALUES(999,1)','SELECT * FROM lark.quota_reservation'])await expect(client.query(sql)).rejects.toBeTruthy()
 }finally{await client.end()}
 const after=await snapshot();for(const k of ['rows','rules','objects'])expect(after[k as keyof typeof after]).toEqual(before[k])
})

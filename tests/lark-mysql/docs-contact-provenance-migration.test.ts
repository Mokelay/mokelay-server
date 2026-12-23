import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { gunzipSync } from 'node:zlib'
import { resolve, join } from 'node:path'
import mysql from 'mysql2/promise'
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest'
import { closeDatasourceConnection } from 'mokelay-server-core/utils/db'
import { createLarkMysqlTestDatabase } from '../helpers/lark-mysql'
import { recordLarkEvidence } from '../helpers/lark-evidence'
// @ts-expect-error JavaScript migration intentionally exports a testable executor.
import { applyDocsContactProvenanceMigration } from '../../scripts/migrate-lark-mysql-docs-contact-provenance.mjs'
const sha=(v:unknown)=>createHash('sha256').update(typeof v==='string'?v:JSON.stringify(v)).digest('hex')
let db:Awaited<ReturnType<typeof createLarkMysqlTestDatabase>>,admin:mysql.Connection,directory:string,credentialsFile:string,migration:any,model:any,security:any,oldModel:any,oldSecurity:any
const key=(domain:string,s:any)=>(domain==='security'?'security:':'')+s.kind+':'+s.name
const liveSpec=resolve(process.env.LARK_SPEC_ROOT??'../../../mokelay-lark-workspace')
let before:any
beforeAll(async()=>{
 directory=await mkdtemp(join(tmpdir(),'lark-docs-provenance-'));const specs=join(directory,'specs'),target=join(specs,'design/platform/db/mysql');await mkdir(target,{recursive:true})
 migration=JSON.parse(await readFile(join(liveSpec,'design/platform/db/mysql/migrations/0032-docs-contact-provenance.json'),'utf8'))
 // Historical migration verification is pinned to its actual target. Later
 // model/security releases must not silently alter this old-to-new fixture.
 const pinned=JSON.parse(gunzipSync(await readFile(new URL('../fixtures/lark-mysql/docs-contact-provenance-v32.json.gz',import.meta.url))).toString('utf8'))
 model=pinned.schema;security=pinned.security
 expect(sha(model)).toBe(migration.toModelSha256);expect(sha(security)).toBe(migration.toSecuritySha256)
 function previous(current:any,domain:string,replacements:any[],additions:any[]){const value=structuredClone(current);for(const patch of migration[domain+'ReverseMetadata']){let parent=value;for(const part of patch.path.slice(0,-1))parent=parent[part];parent[patch.path.at(-1)]=patch.value}value.statements=value.statements.filter((s:any)=>!additions.some(a=>a.kind===s.kind&&a.name===s.name)).map((s:any)=>replacements.find(r=>r.after.kind===s.kind&&r.after.name===s.name)?.before??s);return value}
 oldModel=previous(model,'schema',migration.modelReplacements,migration.modelAdditions);oldSecurity=previous(security,'security',migration.securityReplacements,[])
 expect(sha(oldModel)).toBe(migration.fromModelSha256);expect(sha(oldSecurity)).toBe(migration.fromSecuritySha256)
 for(const[name,value]of[['schema',oldModel],['security',oldSecurity]])await writeFile(join(target,name+'.manifest.json'),JSON.stringify(value))
 await writeFile(join(target,'seed.manifest.json'),JSON.stringify(pinned.seed))
 const prior=process.env.LARK_SPEC_ROOT;process.env.LARK_SPEC_ROOT=specs
 try{db=await createLarkMysqlTestDatabase()}finally{if(prior===undefined)delete process.env.LARK_SPEC_ROOT;else process.env.LARK_SPEC_ROOT=prior}
 await closeDatasourceConnection('Lark')
 admin=await mysql.createConnection({socketPath:db.socketPath,user:'root',database:'lark',supportBigNumbers:true,bigNumberStrings:true,dateStrings:true})
 await query('CREATE TABLE _mokelay_schema_steps(step_key VARCHAR(150) PRIMARY KEY,statement_sha CHAR(64) NOT NULL,applied_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6)) ENGINE=InnoDB')
 await query('CREATE TABLE _mokelay_schema_objects(object_key VARCHAR(150) PRIMARY KEY,definition_sha CHAR(64) NOT NULL) ENGINE=InnoDB')
 for(const[domain,source]of [['model',oldModel],['security',oldSecurity]]as const){const entries=source.statements.map((s:any)=>[key(domain,s),s.sha256]);await query('INSERT INTO _mokelay_schema_steps(step_key,statement_sha) VALUES '+entries.map(()=>'(?,?)').join(','),entries.flat())}
 for(const change of migration.modelReplacements){const s=change.before,[row]=await query('SHOW CREATE '+s.kind.toUpperCase()+' `'+s.name+'`');await query('INSERT INTO _mokelay_schema_objects VALUES(?,?)',[key('model',s),sha(s.kind==='table'?row['Create Table'].replace(/ AUTO_INCREMENT=\d+/g,''):row['SQL Original Statement'])])}
 credentialsFile=join(directory,'local.env');await writeFile(credentialsFile,'LARK_MYSQL_SECURITY_SHA256='+migration.fromSecuritySha256+'\n# Preserve formatting and unrelated quoted settings\nSYNTHETIC_UNCHANGED_SETTING="literal value"\n',{mode:0o600})

 owner=await person();actor=await person();otherOwner=await person(owner.tenant);stranger=await person(actor.tenant)
 source=await pair(owner,actor);alternative=await pair(otherOwner,actor);wrong=await pair(owner,stranger)
 const[s]=await db.admin`INSERT INTO feishu_admin.doc_space(tenant_id,kind,name,owner_member_id) VALUES(${owner.tenant},'shared','Provenance migration',${owner.member}) RETURNING id`;space=String(s!.id)
 await db.admin`INSERT INTO feishu_admin.doc_policy(tenant_id,external_collab_allowed) VALUES(${owner.tenant},true)`
 direct=await resource(true);inherited=await resource(false)
 const[a]=await db.admin`INSERT INTO feishu_admin.doc_acl(tenant_id,resource_id,principal_kind,principal_tenant_id,principal_public_id,role) VALUES(${owner.tenant},${direct},'member',${actor.tenant},${actor.publicId},'editor') RETURNING id`;acl=String(a!.id)
 const[m]=await db.admin`INSERT INTO feishu_admin.doc_space_member(tenant_id,space_id,member_tenant_id,member_id,role) VALUES(${owner.tenant},${space},${actor.tenant},${actor.member},'editor') RETURNING id`;spaceMember=String(m!.id)
 expect(await visible(actor)).toEqual({resources:[direct,inherited],spaces:[space]})
 before=await snapshot()
},120000)
type Person={tenant:string,member:string,publicId:string}
let owner:Person,actor:Person,otherOwner:Person,stranger:Person,source:string,alternative:string,wrong:string,space:string,direct:string,inherited:string,acl:string,spaceMember:string
async function person(tenant?:string):Promise<Person>{
 if(!tenant){const[t]=await db.admin`INSERT INTO feishu_admin.tenant(code,name) VALUES(${randomUUID()},'Docs migration synthetic') RETURNING id`;tenant=String(t!.id)}
 const[m]=await db.admin`INSERT INTO feishu_admin.member(tenant_id,public_id,display_name,account_status) VALUES(${tenant},${randomUUID()},'Synthetic member','active') RETURNING id,public_id`
 return{tenant,member:String(m!.id),publicId:String(m!.public_id)}
}
async function pair(a:Person,b:Person){const[l,r]=[a,b].sort((x,y)=>BigInt(x.member)<BigInt(y.member)?-1:1);const[p]=await db.admin`INSERT INTO feishu_admin.ct_pair(public_id,left_tenant_id,left_member_id,right_tenant_id,right_member_id,state,connected_at) VALUES(${randomUUID()},${l!.tenant},${l!.member},${r!.tenant},${r!.member},'connected',now()) RETURNING id`;return String(p!.id)}
async function resource(breakInheritance:boolean){
 const pub=randomUUID(),[m]=await db.admin`INSERT INTO feishu_admin.managed_resource(tenant_id,kind,external_key,title,owner_member_id) VALUES(${owner.tenant},'doc',${pub},'Private document',${owner.member}) RETURNING id`
 const[r]=await db.admin`INSERT INTO feishu_admin.doc_resource(public_id,tenant_id,managed_resource_id,space_id,kind,title,owner_member_id,break_inheritance) VALUES(${pub},${owner.tenant},${m!.id},${space},'document','Private document',${owner.member},${breakInheritance}) RETURNING id`;return String(r!.id)
}
async function visible(who:Person){
 const client=await mysql.createConnection({uri:process.env.Lark_DATABASE_URL!,supportBigNumbers:true,bigNumberStrings:true})
 try{await client.query('SET @mokelay_app_tenant_id=?,@mokelay_app_member_id=?,@mokelay_app_member_public_id=?',[who.tenant,who.member,who.publicId]);const[r]=await client.query<mysql.RowDataPacket[]>('SELECT id FROM lark_runtime.doc_resource ORDER BY id'),[s]=await client.query<mysql.RowDataPacket[]>('SELECT id FROM lark_runtime.doc_space ORDER BY id');return{resources:r.map(x=>String(x.id)),spaces:s.map(x=>String(x.id))}}finally{await client.end()}
}
afterAll(async()=>{await admin?.end();await db?.close();if(directory)await rm(directory,{recursive:true,force:true})})
afterEach(async()=>{if(before)recordLarkEvidence('database',{scope:'Private full-model Docs provenance migration; exact contact relationship RLS',...await snapshot()})})
async function query(sql:string,values:unknown[]=[]):Promise<any[]>{return(await admin.query(sql,values))[0]as any[]}
async function snapshot(){const hasProvenance=(await query("SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA='lark' AND TABLE_NAME='doc_acl' AND COLUMN_NAME='source_pair_id'")).length>0;return{provenance:hasProvenance?{acl:await query('SELECT id,source_pair_id,source_pair_version FROM doc_acl ORDER BY id'),spaceMember:await query('SELECT id,source_pair_id,source_pair_version FROM doc_space_member ORDER BY id')}:null,acl:await query('SELECT id,public_id,tenant_id,resource_id,principal_kind,principal_tenant_id,principal_public_id,role,expires_at,created_at,updated_at,row_version FROM doc_acl ORDER BY id'),spaceMember:await query('SELECT id,public_id,tenant_id,space_id,member_tenant_id,member_id,role,created_at,updated_at,row_version FROM doc_space_member ORDER BY id'),pairs:await query('SELECT * FROM ct_pair ORDER BY id'),resources:await query('SELECT * FROM doc_resource ORDER BY id'),ledger:await query('SELECT step_key,statement_sha FROM _mokelay_schema_steps ORDER BY step_key'),fingerprints:await query('SELECT * FROM _mokelay_schema_objects ORDER BY object_key'),identities:await query('SELECT * FROM _mokelay_runtime_identities ORDER BY role'),locks:await query("SELECT User,account_locked FROM mysql.user WHERE User LIKE 'lark_test_%' ORDER BY User"),status:await query('SELECT security_sha256 FROM lark_runtime._mokelay_runtime_status'),credentialsSha256:sha(await readFile(credentialsFile,'utf8'))}}
const run=(fault?:(step:string)=>void|Promise<void>)=>applyDocsContactProvenanceMigration({connection:admin,migration,model,security,credentialsFile,rollbackDirectory:join(directory,'rollback'),fault})
const qualified=(sql:string)=>sql.replaceAll('{{base}}','`lark`').replaceAll('{{views}}','`lark_runtime`')
it('DOCS-PROVENANCE-MIGRATION-001: full ledger, live table and function definitions reject drift before maintenance',async()=>{
 const victim=migration.modelReplacements[0].before,k=key('model',victim)
 await query('UPDATE _mokelay_schema_steps SET statement_sha=? WHERE step_key=?',['0'.repeat(64),k]);await expect(run()).rejects.toMatchObject({report:{status:'failed',maintenanceLocked:false}});await query('UPDATE _mokelay_schema_steps SET statement_sha=? WHERE step_key=?',[victim.sha256,k]);expect(await snapshot()).toEqual(before)
 await query('ALTER TABLE doc_acl ADD COLUMN synthetic_drift INT NULL');await expect(run()).rejects.toMatchObject({report:{status:'failed',maintenanceLocked:false}});await query('ALTER TABLE doc_acl DROP COLUMN synthetic_drift');expect(await snapshot()).toEqual(before)
 for(const change of migration.securityReplacements.filter((s:any)=>s.before.kind==='function')){
  const step=change.before;await query('DROP FUNCTION lark_runtime.`'+step.name+'`');await query(qualified(step.sql.replace(/ RETURN [\s\S]+$/,' RETURN false')))
  try{await expect(run()).rejects.toMatchObject({report:{status:'failed',maintenanceLocked:false,error:{message:expect.stringContaining('Live function drift')}}})}finally{await query('DROP FUNCTION lark_runtime.`'+step.name+'`');await query(qualified(step.sql))}
 }
 expect(await snapshot()).toEqual(before);expect(await visible(actor)).toEqual({resources:[direct,inherited],spaces:[space]})
})
it('DOCS-PROVENANCE-MIGRATION-002: every installed role blocks DDL while connected and grant drift fails closed',async()=>{
 for(const url of [process.env.Lark_DATABASE_URL!,db.workerUrl,db.retentionUrl,db.operatorUrl]){const client=await mysql.createConnection(url);try{await expect(run()).rejects.toMatchObject({report:{status:'failed',maintenanceLocked:false}});expect(await snapshot()).toEqual(before)}finally{await client.end()}}
 const[user]=await query("SELECT username FROM _mokelay_runtime_identities WHERE role='worker'")
 await query('GRANT DELETE ON lark_runtime.doc_policy TO ?@?',[user.username,'127.0.0.1'])
 try{await expect(run()).rejects.toMatchObject({report:{status:'failed',maintenanceLocked:false}})}finally{await query('REVOKE DELETE ON lark_runtime.doc_policy FROM ?@?',[user.username,'127.0.0.1'])}
 expect(await snapshot()).toEqual(before)
})
it('DOCS-PROVENANCE-MIGRATION-003: all table, FK, trigger, function, view and metadata faults restore original definitions and data',async()=>{
 const phases=[...migration.tableChanges.map((t:any)=>'table:'+t.name),...migration.modelAdditions.map((s:any)=>key('model',s)),...migration.modelReplacements.filter((s:any)=>s.after.kind==='trigger').map((s:any)=>key('model',s.after)),...migration.securityReplacements.map((s:any)=>key('security',s.after)),'ledgers','status','credentials']
 for(const phase of phases){await expect(run(async step=>{if(step===phase){expect((await query("SELECT account_locked FROM mysql.user WHERE User LIKE 'lark_test_%'")).map(x=>x.account_locked)).toEqual(['Y','Y','Y','Y']);throw Error('Controlled Docs provenance fault')}})).rejects.toMatchObject({report:{status:'failed',rolledBack:true,maintenanceLocked:false}});expect(await snapshot()).toEqual(before);expect(await visible(actor)).toEqual({resources:[direct,inherited],spaces:[space]})}
 recordLarkEvidence('database',{check:'Every mutation phase rolls back',phases})
},60000)
it('DOCS-PROVENANCE-MIGRATION-004: additive migration preserves legacy values and four role grants; repeated execution validates live functions',async()=>{
 const result=await run();expect(result.status).toBe('passed');expect(result.maintenanceRoles.sort()).toEqual(['operator','retention','web','worker'])
 const after=await snapshot();for(const name of ['acl','spaceMember','pairs','resources','identities','locks'])expect(after[name as keyof typeof after]).toEqual(before[name]);expect(after.status).toEqual([{security_sha256:migration.toSecuritySha256}])
 for(const table of ['doc_acl','doc_space_member'])expect(await query('SELECT source_pair_id,source_pair_version FROM '+table)).toEqual([{source_pair_id:null,source_pair_version:null}])
 expect((await run()).status).toBe('already_applied');expect(await snapshot()).toEqual(after)
 const step=migration.securityReplacements.find((s:any)=>s.after.kind==='function').after
 await query('DROP FUNCTION lark_runtime.`'+step.name+'`');await query(qualified(step.sql.replace(/ RETURN [\s\S]+$/,' RETURN true')))
 try{await expect(run()).rejects.toMatchObject({report:{status:'failed',maintenanceLocked:false,error:{message:expect.stringContaining('Live function drift')}}})}finally{await query('DROP FUNCTION lark_runtime.`'+step.name+'`');await query(qualified(step.sql))}
 expect(await snapshot()).toEqual(after)
 expect(await visible(actor)).toEqual({resources:[],spaces:[]});expect(await visible(owner)).toEqual({resources:[direct,inherited],spaces:[space]})
})
it('DOCS-PROVENANCE-MIGRATION-005: paired positive provenance and FK constraints reject partial, zero and nonexistent relations without mutating rows',async()=>{
 for(const table of ['doc_acl','doc_space_member']){
  const rows=await query('SELECT * FROM '+table)
  for(const values of [[source,null],[null,'1'],[source,'0'],[source,'-1'],['9223372036854775807','1']])await expect(query('UPDATE '+table+' SET source_pair_id=?,source_pair_version=?',values)).rejects.toBeTruthy()
  expect(await query('SELECT * FROM '+table)).toEqual(rows)
 }
 // Web cannot bypass the policy by reading the base tables.
 const client=await mysql.createConnection(process.env.Lark_DATABASE_URL!);try{await expect(client.query('SELECT * FROM lark.doc_acl')).rejects.toBeTruthy()}finally{await client.end()}
})
it('DOCS-PROVENANCE-MIGRATION-006: exact connected source grants direct and inherited access; another relation cannot rescue revocation or reconnect the old epoch',async()=>{
 for(const table of ['doc_acl','doc_space_member'])await query('UPDATE '+table+' SET source_pair_id=?,source_pair_version=1',[source])
 expect(await visible(actor)).toEqual({resources:[direct,inherited],spaces:[space]});expect(await visible(stranger)).toEqual({resources:[],spaces:[]})
 await query("UPDATE ct_pair SET state='removed',removed_at=CURRENT_TIMESTAMP(6),row_version=row_version+1 WHERE id=?",[source])
 expect(await query('SELECT state,row_version FROM ct_pair WHERE id=?',[alternative])).toEqual([{state:'connected',row_version:'1'}]);expect(await visible(actor)).toEqual({resources:[],spaces:[]})
 await query("UPDATE ct_pair SET state='connected',removed_at=NULL,connected_at=CURRENT_TIMESTAMP(6),row_version=row_version+1 WHERE id=?",[source]);expect(await query('SELECT row_version FROM ct_pair WHERE id=?',[source])).toEqual([{row_version:'3'}]);expect(await visible(actor)).toEqual({resources:[],spaces:[]})
 for(const table of ['doc_acl','doc_space_member'])expect(await query('SELECT source_pair_id,source_pair_version FROM '+table)).toEqual([{source_pair_id:source,source_pair_version:'1'}])
 // Only an explicit new grant snapshot restores the individual source.
 await query('UPDATE doc_acl SET source_pair_version=3 WHERE id=?',[acl]);expect(await visible(actor)).toEqual({resources:[direct],spaces:[]})
 await query('UPDATE doc_space_member SET source_pair_version=3 WHERE id=?',[spaceMember]);expect(await visible(actor)).toEqual({resources:[direct,inherited],spaces:[space]})
})
it('DOCS-PROVENANCE-MIGRATION-007: source endpoint mismatch, collaboration policy, expiry and inheritance breaks retain their own boundaries',async()=>{
 for(const table of ['doc_acl','doc_space_member'])await query('UPDATE '+table+' SET source_pair_id=?,source_pair_version=1',[wrong]);expect(await visible(actor)).toEqual({resources:[],spaces:[]})
 for(const table of ['doc_acl','doc_space_member'])await query('UPDATE '+table+' SET source_pair_id=?,source_pair_version=1',[alternative]);expect(await visible(actor)).toEqual({resources:[direct,inherited],spaces:[space]})
 await query('UPDATE doc_policy SET external_collab_allowed=0 WHERE tenant_id=?',[owner.tenant]);expect(await visible(actor)).toEqual({resources:[],spaces:[]});expect(await visible(owner)).toEqual({resources:[direct,inherited],spaces:[space]});await query('UPDATE doc_policy SET external_collab_allowed=1 WHERE tenant_id=?',[owner.tenant])
 await query('UPDATE doc_acl SET expires_at=CURRENT_TIMESTAMP(6)-INTERVAL 1 SECOND WHERE id=?',[acl]);expect(await visible(actor)).toEqual({resources:[inherited],spaces:[space]})
 await query('UPDATE doc_resource SET break_inheritance=1 WHERE id=?',[inherited]);expect(await visible(actor)).toEqual({resources:[],spaces:[space]})
 const data=await snapshot();expect(data.acl[0].principal_public_id).toBe(actor.publicId);expect(data.spaceMember[0].member_id).toBe(actor.member);expect(data.resources.length).toBe(2)
})

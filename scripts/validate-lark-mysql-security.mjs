import 'dotenv/config'
import assert from 'node:assert/strict'
import mysql from 'mysql2/promise'
import { randomBytes, randomUUID, createHash } from 'node:crypto'
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'

const root = resolve(process.env.LARK_SPEC_ROOT ?? '../../../mokelay-lark-workspace')
const schema = JSON.parse(await readFile(resolve(root, 'design/platform/db/mysql/schema.manifest.json'), 'utf8'))
const security = JSON.parse(await readFile(resolve(root, 'design/platform/db/mysql/security.manifest.json'), 'utf8'))
const suffix = randomBytes(6).toString('hex'), database = 'lark_sec_' + suffix, views = database + '_views'
const adminOptions = { socketPath: process.env.LARK_MYSQL_ADMIN_SOCKET ?? '/tmp/mysql.sock', user: process.env.LARK_MYSQL_ADMIN_USER ?? 'root', timezone: 'Z', supportBigNumbers: true, bigNumberStrings: true }
const admin = await mysql.createConnection(adminOptions)
const query = async (sql, values = []) => (await admin.query(sql, values))[0]
const connections = [], createdUsers = [], createdDatabases = []
const report = { dialect: 'mysql', status: 'running', securitySha256: createHash('sha256').update(JSON.stringify(security)).digest('hex'), ddlSteps: 0, cases: [] }
const qualified = text => text.replaceAll('{{base}}', '`' + database + '`').replaceAll('{{views}}', '`' + views + '`')
try {
  const [instance] = await query('SELECT @@port AS port')
  const runtimePort = Number(instance.port)
  assert.ok(Number.isInteger(runtimePort) && runtimePort > 0 && runtimePort <= 65535, 'Restricted-role probes require this MySQL instance TCP port')
  for (const name of [database, views]) { await query('CREATE DATABASE `' + name + '` CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_cs'); createdDatabases.push(name) }
  await query('USE `' + database + '`')
  await query("SET time_zone='+00:00'")
  await query('SET NAMES utf8mb4 COLLATE utf8mb4_0900_as_cs')
  for (const step of [...schema.statements, ...security.statements]) {
    try { await query(qualified(step.sql)) }
    catch (error) { report.failedStep = { kind: step.kind, name: step.name, code: error.code, message: error.sqlMessage }; throw error }
    report.ddlSteps++
  }
  async function roleConnection(role) {
    const user = 'lk_' + suffix + '_' + security.roles[role], password = randomBytes(24).toString('hex')
    await query('CREATE USER ?@? IDENTIFIED BY ?', [user, '127.0.0.1', password]); createdUsers.push(user)
    await query('INSERT INTO _mokelay_runtime_identities(username,role) VALUES (?,?)', [user, security.roles[role]])
    for (const [table, privileges] of Object.entries(security.grants[role])) {
      for (const [operation, fields] of Object.entries(privileges)) {
        const columns = fields.includes('*') ? '' : '(' + fields.map(c => '`' + c + '`').join(',') + ')'
        await query('GRANT ' + operation + columns + ' ON `' + views + '`.`' + table + '` TO ?@?', [user, '127.0.0.1'])
      }
    }
    for (const procedure of security.procedureGrants[security.roles[role]] ?? []) await query('GRANT EXECUTE ON PROCEDURE `' + views + '`.`' + procedure + '` TO ?@?', [user, '127.0.0.1'])
    const client = await mysql.createConnection({ host: '127.0.0.1', port: runtimePort, user, password, database: views, timezone: 'Z', supportBigNumbers: true, bigNumberStrings: true })
    connections.push(client)
    await client.query("SET time_zone='+00:00'")
    await client.query('SET NAMES utf8mb4 COLLATE utf8mb4_0900_as_cs')
    return client
  }
  const web = await roleConnection('mokelay_app'), worker = await roleConnection('mokelay_worker')
  report.viewMetadata = (await web.query("SELECT COLUMN_NAME,DATA_TYPE,COLUMN_DEFAULT,EXTRA FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=? AND TABLE_NAME='browser_session' AND COLUMN_NAME IN ('id','public_id','expires_at')", [views]))[0]
  const insert = async (table, fields) => {
    const keys = Object.keys(fields)
    return String((await query('INSERT INTO `' + table + '` (' + keys.map(k => '`' + k + '`').join(',') + ') VALUES (' + keys.map(() => '?').join(',') + ')', Object.values(fields))).insertId)
  }
  async function rejected(client, sql, params, code) {
    try { await client.query(sql, params) } catch (error) { assert.equal(error.code, code, error.sqlMessage); return }
    assert.fail('Restricted connection accepted forbidden operation')
  }
  async function probe(id, run) {
    try { await run(); report.cases.push({ id, status: 'passed' }) }
    catch (error) { report.cases.push({ id, status: 'failed', message: error.sqlMessage ?? error.message }); throw error }
  }
  const tenant = await insert('tenant', { code: randomUUID(), name: 'Scoped tenant' })
  const other = await insert('tenant', { code: randomUUID(), name: 'Other tenant' })
  const member = await insert('member', { tenant_id: tenant, public_id: randomUUID(), display_name: 'Scoped member' })
  await insert('member', { tenant_id: other, public_id: randomUUID(), display_name: 'Other member' })
  await probe('MYSQL-ISOLATION-EMPTY-01', async () => {
    assert.deepEqual((await web.query('SELECT id FROM member'))[0], [])
    await rejected(web, 'SELECT * FROM `' + database + '`.member', [], 'ER_TABLEACCESS_DENIED_ERROR')
    await rejected(web, 'SELECT * FROM `' + database + '`._mokelay_runtime_identities', [], 'ER_TABLEACCESS_DENIED_ERROR')
  })
  await probe('MYSQL-ISOLATION-TENANT-01', async () => {
    await web.query('SET @mokelay_app_tenant_id=?', [tenant])
    assert.deepEqual((await web.query('SELECT id FROM member'))[0], [{ id: member }])
    await rejected(web, 'INSERT INTO member(public_id,tenant_id,display_name) VALUES (?,?,?)', [randomUUID(), other, 'forbidden'], 'ER_SIGNAL_EXCEPTION')
    await rejected(web, 'UPDATE member SET tenant_id=? WHERE id=?', [other, member], 'ER_SIGNAL_EXCEPTION')
    assert.equal((await web.query('DELETE FROM member WHERE tenant_id=?', [other]))[0].affectedRows, 0)
  })
  await probe('MYSQL-ISOLATION-CATALOG-01', async () => {
    assert.ok(Array.isArray((await web.query('SELECT public_id FROM agreement_version'))[0]))
    await rejected(web, 'INSERT INTO permission(code,name,module,resource_kind,action) VALUES (?,?,?,?,?)', ['fake', 'fake', 'auth', 'account', 'read'], 'ER_SIGNAL_EXCEPTION')
  })
  await probe('MYSQL-ISOLATION-WORKER-01', async () => {
    await web.query("SET @mokelay_app_worker_scope='1',@mokelay_app_tenant_id=NULL")
    assert.deepEqual((await web.query('SELECT id FROM member'))[0], [])
    await worker.query("SET @mokelay_app_worker_scope='1'")
    await rejected(worker, 'SELECT password_hash FROM tenant_account_credential', [], 'ER_COLUMNACCESS_DENIED_ERROR')
    await rejected(worker, 'UPDATE tenant_account SET status=? WHERE id=?', ['closed', 1], 'ER_TABLEACCESS_DENIED_ERROR')
  })
  await probe('MYSQL-WORKER-IMPORT-WRITES-01', async () => {
    await worker.query("SET @mokelay_app_worker_scope='1',@mokelay_app_tenant_id=?,@mokelay_app_member_id=NULL", [tenant])
    const publicId = randomUUID()
    const createMember = "INSERT INTO member(tenant_id,public_id,employee_no,display_name,account_status,employment_status) VALUES (?,?,?,'Imported','pending','active')"
    await rejected(worker, createMember, [tenant, publicId, '00001'], 'ER_SIGNAL_EXCEPTION')
    await worker.query('SET @mokelay_app_member_id=?', [member])
    await worker.query(createMember, [tenant, publicId, '00001'])
    const [created] = await query('SELECT id,employee_no,display_name,account_status,employment_status FROM member WHERE public_id=?', [publicId])
    assert.equal(created.employee_no, '00001'); assert.equal(created.account_status, 'pending'); assert.equal(created.employment_status, 'active')
    await worker.query("UPDATE member SET display_name='Imported revised' WHERE public_id=?", [publicId])
    assert.equal((await query('SELECT display_name FROM member WHERE public_id=?', [publicId]))[0].display_name, 'Imported revised')
    await rejected(worker, "UPDATE member SET account_status='active' WHERE public_id=?", [publicId], 'ER_COLUMNACCESS_DENIED_ERROR')
    await rejected(worker, "UPDATE member SET employment_status='departed' WHERE public_id=?", [publicId], 'ER_COLUMNACCESS_DENIED_ERROR')
    await rejected(worker, 'DELETE FROM member WHERE public_id=?', [publicId], 'ER_TABLEACCESS_DENIED_ERROR')
    await rejected(worker, createMember, [other, randomUUID(), 'foreign'], 'ER_SIGNAL_EXCEPTION')
    await rejected(worker, "INSERT INTO member(tenant_id,public_id,display_name,account_status,employment_status) VALUES (?,?,'Forbidden','active','active')", [tenant, randomUUID()], 'ER_SIGNAL_EXCEPTION')
    const department = await insert('department', { tenant_id: tenant, code: randomUUID(), name: 'Import department' })
    await worker.query('INSERT INTO member_department(tenant_id,member_id,department_id,is_primary,sort_order) VALUES (?,?,?,true,0)', [tenant, created.id, department])
    await worker.query('UPDATE member_department SET sort_order=1 WHERE member_id=? AND department_id=?', [created.id, department])
    assert.equal(Number((await query('SELECT sort_order FROM member_department WHERE member_id=? AND department_id=?', [created.id, department]))[0].sort_order), 1)
    const field = await insert('field_definition', { tenant_id: tenant, entity_type: 'member', code: randomUUID(), label: 'Import field', data_type: 'text', category: 'work' })
    await worker.query('INSERT INTO member_field_value(tenant_id,member_id,field_id,value) VALUES (?,?,?,?)', [tenant, created.id, field, '"original"'])
    await worker.query('UPDATE member_field_value SET value=? WHERE member_id=? AND field_id=?', ['"revised"', created.id, field])
    assert.equal((await query('SELECT value FROM member_field_value WHERE member_id=? AND field_id=?', [created.id, field]))[0].value, 'revised')
    await worker.query('DELETE FROM member_field_value WHERE member_id=? AND field_id=?', [created.id, field])
    await worker.query("INSERT INTO member_lifecycle_event(tenant_id,member_id,event_type,effective_at,actor_id,snapshot) VALUES (?,?,'join',CURRENT_TIMESTAMP(6),?,'{}')", [tenant, created.id, member])
    await rejected(worker, "INSERT INTO member_lifecycle_event(tenant_id,member_id,event_type,effective_at,actor_id,snapshot) VALUES (?,?,'join',CURRENT_TIMESTAMP(6),?,'{}')", [tenant, created.id, created.id], 'ER_SIGNAL_EXCEPTION')
    assert.equal((await query('SELECT id FROM member_lifecycle_event WHERE member_id=?', [created.id])).length, 1)
    await worker.query('SET @mokelay_app_member_id=NULL')
    await rejected(worker, "UPDATE member SET display_name='No actor' WHERE public_id=?", [publicId], 'ER_SIGNAL_EXCEPTION')
    await worker.query('SET @mokelay_app_tenant_id=NULL')
  })
  await probe('MYSQL-WORKER-LOCK-AUDIT-01', async () => {
    await worker.query("SET @mokelay_app_worker_scope='1',@mokelay_app_tenant_id=?,@mokelay_app_member_id=?", [tenant, member])
    await worker.beginTransaction()
    try {
      assert.equal((await worker.query('SELECT id FROM tenant WHERE id=? FOR UPDATE', [tenant]))[0][0].id, tenant)
      await rejected(worker, 'UPDATE tenant SET id=id WHERE id=?', [tenant], 'ER_SIGNAL_EXCEPTION')
      await rejected(worker, "UPDATE tenant SET status='disabled' WHERE id=?", [tenant], 'ER_COLUMNACCESS_DENIED_ERROR')
    } finally { await worker.rollback() }
    const append = "INSERT INTO audit_event(tenant_id,actor_member_id,action,object_type,object_key,outcome,request_id,changes) VALUES (?,?,'organization.member.import_progress','admin_job',?,'success',?,'{}')"
    const job = randomUUID(), request = randomUUID()
    await worker.query(append, [tenant, member, job, request])
    const foreignActor = (await query('SELECT id FROM member WHERE tenant_id=? LIMIT 1', [other]))[0].id
    await rejected(worker, append, [other, foreignActor, job, randomUUID()], 'ER_SIGNAL_EXCEPTION')
    const another = await insert('member', { tenant_id: tenant, public_id: randomUUID(), display_name: 'Not current actor' })
    await rejected(worker, append, [tenant, another, job, randomUUID()], 'ER_SIGNAL_EXCEPTION')
    await worker.query('SET @mokelay_app_member_id=NULL')
    await rejected(worker, append, [tenant, member, job, randomUUID()], 'ER_SIGNAL_EXCEPTION')
    await worker.query(append, [tenant, null, job, randomUUID()])
    const rows = await query('SELECT actor_member_id FROM audit_event WHERE object_key=? ORDER BY id', [job])
    assert.deepEqual(rows, [{ actor_member_id: member }, { actor_member_id: null }])
    await rejected(worker, "UPDATE audit_event SET outcome='failure' WHERE object_key=?", [job], 'ER_TABLEACCESS_DENIED_ERROR')
    await rejected(worker, 'DELETE FROM audit_event WHERE object_key=?', [job], 'ER_TABLEACCESS_DENIED_ERROR')
    await worker.query('SET @mokelay_app_tenant_id=NULL')
  })
  await probe('MYSQL-ROUTING-01', async () => {
    await web.query("SET @mokelay_app_auth_flow_scope='pre_auth',@mokelay_app_tenant_id=NULL")
    const [[row]] = await query('SELECT code FROM tenant WHERE id=?', [tenant]).then(rows => [rows])
    const [resolved] = await web.query('CALL resolve_sso_tenant_route(?)', [row.code])
    assert.equal(resolved[0][0].tenant_id, tenant)
    const [none] = await web.query('CALL resolve_sso_tenant_route(?)', ['not-a-tenant'])
    assert.deepEqual(none[0], [])
    await rejected(worker, 'CALL resolve_sso_tenant_route(?)', [row.code], 'ER_PROCACCESS_DENIED_ERROR')
    await web.beginTransaction()
    const [reserved] = await web.query('CALL reserve_tenant_identity()')
    const first = BigInt(reserved[0][0].tenant_id)
    assert.ok(first > BigInt(other))
    const [second] = await web.query('CALL reserve_tenant_identity()')
    assert.equal(BigInt(second[0][0].tenant_id), first + 1n)
    await web.rollback()
    const [count] = await web.query('CALL count_identifier_accounts(?)', [1])
    assert.equal(count[0][0].total, 0)
  })
  const retention=await roleConnection('auth_retention'), operator=await roleConnection('mokelay_job_operator')
  await retention.query("SET @mokelay_app_worker_scope='1',@mokelay_app_auth_flow_scope='pre_auth'")
  await operator.query("SET @mokelay_app_operator_scope='jobs',@mokelay_app_auth_flow_scope='pre_auth'")
  const past=new Date(Date.now()-3600000), future=new Date(Date.now()+3600000), now=new Date()
  const browser=await insert('browser_session',{binding_hash:randomUUID(),display_name:'Maintenance fixture',expires_at:future})
  const flow=await insert('auth_flow',{browser_session_id:browser,intent:'recovery',return_path:'/',expires_at:future})
  const identifier=await insert('login_identifier',{kind:'email',issuer:'email:exact-local',normalized_hmac:randomUUID(),ciphertext:Buffer.from('opaque'),key_ref:'fixture'})
  const challenge=await insert('auth_challenge',{flow_id:flow,identifier_id:identifier,purpose:'recovery_contact',code_digest:'opaque',key_ref:'fixture',resend_after:now,expires_at:future})
  await probe('MYSQL-RETENTION-EVENT-01',async()=>{
    const event=expiry=>insert('auth_event',{event_key:randomUUID(),request_id:randomUUID(),event_type:'retention.test',intent:'test',outcome:'success',occurred_at:past,retain_until:expiry})
    const expired=await event(past),live=await event(future)
    await rejected(worker,'DELETE FROM auth_event WHERE id=?',[expired],'ER_TABLEACCESS_DENIED_ERROR')
    assert.equal((await retention.query('DELETE FROM auth_event WHERE id=?',[live]))[0].affectedRows,0)
    assert.equal((await retention.query('DELETE FROM auth_event WHERE id=?',[expired]))[0].affectedRows,1)
    assert.deepEqual(await query('SELECT id FROM auth_event WHERE id IN (?,?)',[expired,live]),[{id:live}])
    await rejected(retention,'SELECT event_type FROM auth_event',[],'ER_COLUMNACCESS_DENIED_ERROR')
  })
  await probe('MYSQL-RETENTION-DELIVERY-01',async()=>{
    const delivery=expiry=>insert('auth_delivery',{event_key:randomUUID(),flow_id:flow,recipient_id:identifier,kind:'password_changed',payload_ciphertext:Buffer.from('opaque'),key_ref:'fixture',provider:'fixture',available_at:now,expires_at:expiry})
    const expired=await delivery(past),live=await delivery(future)
    await rejected(retention,'UPDATE auth_delivery SET payload_ciphertext=? WHERE id=?',[Buffer.from('replacement'),expired],'ER_SIGNAL_EXCEPTION')
    assert.equal((await retention.query('UPDATE auth_delivery SET payload_ciphertext=NULL,key_ref=NULL,row_version=row_version+1 WHERE id=?',[live]))[0].affectedRows,0)
    assert.equal((await retention.query('UPDATE auth_delivery SET payload_ciphertext=NULL,key_ref=NULL,row_version=row_version+1 WHERE id=?',[expired]))[0].affectedRows,1)
    const [cleared]=await query('SELECT payload_ciphertext,key_ref,row_version FROM auth_delivery WHERE id=?',[expired]);assert.deepEqual(cleared,{payload_ciphertext:null,key_ref:null,row_version:'2'})
    assert.equal((await query('SELECT payload_ciphertext FROM auth_delivery WHERE id=?',[live]))[0].payload_ciphertext.toString(),'opaque')
  })
  const recovery=expiry=>insert('account_recovery_request',{flow_id:flow,contact_identifier_id:identifier,contact_challenge_id:challenge,lookup_token_hash:randomUUID(),problem_type:'other',submitted_details_ciphertext:Buffer.from('opaque'),key_ref:'fixture',expires_at:expiry,status:'submitted',work_case_status:'failed'})
  await probe('MYSQL-RETENTION-RECOVERY-01',async()=>{
    const expired=await recovery(past)
    await rejected(retention,'UPDATE account_recovery_request SET submitted_details_ciphertext=? WHERE id=?',[Buffer.from('replacement'),expired],'ER_SIGNAL_EXCEPTION')
    assert.equal((await retention.query('UPDATE account_recovery_request SET submitted_details_ciphertext=NULL,row_version=row_version+1 WHERE id=?',[expired]))[0].affectedRows,1)
    assert.deepEqual((await query('SELECT submitted_details_ciphertext,row_version,status FROM account_recovery_request WHERE id=?',[expired]))[0],{submitted_details_ciphertext:null,row_version:'2',status:'submitted'})
  })
  await probe('MYSQL-OPERATOR-JOB-01',async()=>{
    const id=await insert('platform_job',{kind:'auth.recovery_case',source_event_id:randomUUID(),dedupe_key:randomUUID(),payload:'{}',state:'dead',attempts:5,max_attempts:5,last_error_code:'PROVIDER_UNAVAILABLE',finished_at:now})
    await rejected(operator,"UPDATE platform_job SET state='pending' WHERE id=?",[id],'ER_SIGNAL_EXCEPTION')
    await rejected(operator,'UPDATE platform_job SET attempts=0 WHERE id=?',[id],'ER_COLUMNACCESS_DENIED_ERROR')
    assert.equal((await operator.query("UPDATE platform_job SET state='pending',retry_base_attempts=attempts,manual_retry_generation=manual_retry_generation+1,retry_window_started_at=CURRENT_TIMESTAMP(6),last_error_code=NULL,finished_at=NULL,row_version=row_version+1 WHERE id=?",[id]))[0].affectedRows,1)
    const [row]=await query('SELECT state,attempts,retry_base_attempts,manual_retry_generation,row_version FROM platform_job WHERE id=?',[id]);assert.deepEqual(row,{state:'pending',attempts:5,retry_base_attempts:5,manual_retry_generation:1,row_version:'2'})
    await rejected(operator,'SELECT verifier FROM tenant_account_credential',[],'ER_TABLEACCESS_DENIED_ERROR')
  })
  await probe('MYSQL-OPERATOR-RECOVERY-01',async()=>{
    // Use independent contact proofs: the model enforces one request per proof.
    const request=(await query('SELECT id FROM account_recovery_request ORDER BY id LIMIT 1'))[0].id
    await rejected(operator,"UPDATE account_recovery_request SET work_case_status='pending',decision_summary=NULL,row_version=row_version+1 WHERE id=?",[request],'ER_SIGNAL_EXCEPTION')
    await query('UPDATE account_recovery_request SET expires_at=? WHERE id=?',[future,request])
    assert.equal((await operator.query("UPDATE account_recovery_request SET work_case_status='pending',decision_summary=NULL,row_version=row_version+1 WHERE id=?",[request]))[0].affectedRows,1)
    assert.deepEqual((await query('SELECT status,work_case_status FROM account_recovery_request WHERE id=?',[request]))[0],{status:'submitted',work_case_status:'pending'})
  })
  report.status = 'passed'
  report.scope = 'Complete guarded view DDL and restricted Web/Worker/retention/operator mutation checks; API and Job acceptance remain separate.'
} catch (error) {
  report.status = 'failed'; report.error = { code: error.code, message: error.sqlMessage ?? error.message }; process.exitCode = 1
} finally {
  for (const client of connections) await client.end()
  for (const user of createdUsers) await query('DROP USER ?@?', [user, '127.0.0.1'])
  for (const name of createdDatabases.reverse()) await query('DROP DATABASE `' + name + '`')
  await admin.end()
  report.completedAt = new Date().toISOString()
  await mkdir('artifacts', { recursive: true })
  await writeFile('artifacts/lark-mysql-security-validation.json', JSON.stringify(report, null, 2) + '\n')
  console.log(JSON.stringify(report, null, 2))
}

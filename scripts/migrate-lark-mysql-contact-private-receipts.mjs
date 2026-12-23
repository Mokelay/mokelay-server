import 'dotenv/config'
import assert from 'node:assert/strict'
import mysql from 'mysql2/promise'
import { createHash, randomBytes } from 'node:crypto'
import { readFile, writeFile, rename, stat, mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import { parse } from 'dotenv'

// Add nullable response columns and narrow private-data grants. Existing
// business rows and keys are retained; accepted v69 remains archived separately.
const root = resolve(process.env.LARK_SPEC_ROOT ?? '../../../mokelay-lark-workspace')
const read = async path => JSON.parse(await readFile(resolve(root, 'design/platform/db/mysql', path), 'utf8'))
const migration = await read('migrations/0016-contact-private-receipts.json')
const model = await read('schema.manifest.json'), security = await read('security.manifest.json')
const sha = value => createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex')
assert.equal(sha(model), migration.toModelSha256)
assert.equal(sha(security), migration.toSecuritySha256)
assert.equal(security.modelSha256, migration.toModelSha256)
for (const [kind, digest] of [['schema', migration.toModelSha256], ['security', migration.toSecuritySha256]]) {
  const validation = JSON.parse(await readFile('artifacts/lark-mysql-' + kind + '-validation.json', 'utf8'))
  assert.equal(validation.status, 'passed'); assert.equal(validation[kind + 'Sha256'], digest)
  assert.ok(validation.cases.length && validation.cases.every(row => row.status === 'passed'))
}
const configured = new URL(process.env.Lark_DATABASE_URL)
assert.equal(configured.protocol, 'mysql:'); assert.equal(configured.pathname, '/lark')
assert.ok(['localhost', '127.0.0.1', '::1'].includes(configured.hostname))
const file = resolve('artifacts/lark-mysql-local.env')
assert.equal((await stat(file)).mode & 0o077, 0)
const original = await readFile(file, 'utf8'), credentials = parse(original)
assert.ok([migration.fromSecuritySha256, migration.toSecuritySha256].includes(credentials.LARK_MYSQL_SECURITY_SHA256))
const roles = [['web', 'mokelay_app', 'Lark_DATABASE_URL'], ['worker', 'mokelay_worker', 'LARK_WORKER_DATABASE_URL']].map(([role, sourceRole, key]) => {
  const url = new URL(credentials[key]), user = decodeURIComponent(url.username)
  assert.equal(url.pathname, '/lark_runtime'); assert.equal(url.hostname, '127.0.0.1')
  assert.match(user, new RegExp('^lk_' + role + '_[a-f0-9]{12}$'))
  return { role, sourceRole, user }
})
const admin = await mysql.createConnection({ socketPath: process.env.LARK_MYSQL_ADMIN_SOCKET ?? '/tmp/mysql.sock', user: process.env.LARK_MYSQL_ADMIN_USER ?? 'root', database: 'lark' })
const query = async (sql, values = []) => (await admin.query(sql, values))[0]
const key = (domain, step) => (domain === 'security' ? 'security:' : '') + step.kind + ':' + step.name
const qualified = sql => sql.replaceAll('{{base}}', '`lark`').replaceAll('{{views}}', '`lark_runtime`')
const changes = [...migration.modelSteps.map(change => ({ domain: 'model', ...change })), ...migration.securitySteps.map(change => ({ domain: 'security', ...change }))]
const report = { dialect: 'mysql', database: 'lark', migration: migration.id, status: 'running', dataMutation: false, applied: [], fromModelSha256: migration.fromModelSha256, toModelSha256: migration.toModelSha256, fromSecuritySha256: migration.fromSecuritySha256, toSecuritySha256: migration.toSecuritySha256 }
let locked = false, accountsLocked = false, safeToUnlock = true, altered = false
const replaced = [], fingerprints = new Map()
async function fingerprint(step) {
  const [row] = await query('SHOW CREATE ' + step.kind.toUpperCase() + ' lark.`' + step.name + '`')
  return sha(step.kind === 'table' ? row['Create Table'].replace(/ AUTO_INCREMENT=\d+/g, '') : row['SQL Original Statement'])
}
async function verifySecurity(step) {
  const probe = '_mokelay_verify_' + randomBytes(8).toString('hex')
  if (step.kind === 'view') {
    const statement = qualified(step.sql).replace('`lark_runtime`.`' + step.name + '` AS', '`lark_runtime`.`' + probe + '` AS')
    assert.notEqual(statement, qualified(step.sql))
    try {
      await query(statement)
      const [actual] = await query('SHOW CREATE VIEW lark_runtime.`' + step.name + '`'), [expected] = await query('SHOW CREATE VIEW lark_runtime.`' + probe + '`')
      const body = row => row['Create View'].slice(row['Create View'].indexOf(' AS ') + 4)
      assert.ok(actual['Create View'].includes('ALGORITHM=MERGE'))
      assert.ok(actual['Create View'].includes('SQL SECURITY DEFINER'))
      assert.equal(body(actual), body(expected), 'Live view drift: ' + step.name)
    } finally { await query('DROP VIEW IF EXISTS lark_runtime.`' + probe + '`') }
  } else {
    assert.equal(step.kind, 'guard')
    const [row] = await query('SHOW CREATE TRIGGER lark.`' + step.name + '`')
    const normalize = sql => sql.replace(/^CREATE DEFINER=`[^`]+`@`[^`]+` /, 'CREATE ').replaceAll('`', '').replace(/\blark\./g, '').replace(/\s+/g, ' ').trim()
    assert.equal(normalize(row['SQL Original Statement']), normalize(qualified(step.sql)), 'Live guard drift: ' + step.name)
  }
}
async function replace(step) {
  if (step.kind === 'view') return await query(qualified(step.sql.replace('CREATE ALGORITHM=', 'CREATE OR REPLACE ALGORITHM=')))
  assert.ok(['trigger', 'guard'].includes(step.kind)); assert.match(step.name, /^[a-zA-Z_][a-zA-Z_0-9]*$/)
  await query('DROP TRIGGER IF EXISTS lark.`' + step.name + '`')
  await query(qualified(step.sql))
}
async function verifyGrants(side) {
  for (const change of migration.grantChanges) {
    const role = roles.find(role => role.sourceRole === change.role); assert.ok(role)
    const rows = await query("SELECT Table_priv AS privileges FROM mysql.tables_priv WHERE Db='lark_runtime' AND Table_name=? AND User=? AND Host='127.0.0.1'", [change.table, role.user])
    const actual = rows.flatMap(row => String(row.privileges).split(',')).filter(Boolean).map(value => value.toUpperCase()).sort()
    assert.deepEqual(actual, Object.keys(change[side]).sort(), 'Unexpected private table grants: ' + change.table)
    assert.equal((await query("SELECT Column_name FROM mysql.columns_priv WHERE Db='lark_runtime' AND Table_name=? AND User=? AND Host='127.0.0.1'", [change.table, role.user])).length, 0)
  }
}
async function changeGrants(side) {
  for (const change of migration.grantChanges) {
    const role = roles.find(role => role.sourceRole === change.role)
    const other = side === 'after' ? 'before' : 'after'
    for (const privilege of Object.keys(change[other])) if (!change[side][privilege]) {
      assert.ok(['SELECT', 'INSERT', 'UPDATE', 'DELETE'].includes(privilege))
      await query('REVOKE ' + privilege + ' ON lark_runtime.`' + change.table + '` FROM ?@?', [role.user, '127.0.0.1'])
    }
    for (const privilege of Object.keys(change[side])) if (!change[other][privilege]) {
      assert.ok(['SELECT', 'INSERT', 'UPDATE', 'DELETE'].includes(privilege))
      await query('GRANT ' + privilege + ' ON lark_runtime.`' + change.table + '` TO ?@?', [role.user, '127.0.0.1'])
    }
  }
}
async function setStatus(digest) {
  await query('CREATE OR REPLACE SQL SECURITY DEFINER VIEW lark_runtime._mokelay_runtime_status AS SELECT lark_runtime.actor_role() AS role,? AS security_sha256', [digest])
}
try {
  assert.equal(Number((await query("SELECT GET_LOCK('mokelay:lark:model-install',10) AS acquired"))[0].acquired), 1); locked = true
  await query("SET time_zone='+00:00'"); await query('SET NAMES utf8mb4 COLLATE utf8mb4_0900_as_cs')
  const already = credentials.LARK_MYSQL_SECURITY_SHA256 === migration.toSecuritySha256
  const ledger = new Map((await query('SELECT step_key,statement_sha FROM _mokelay_schema_steps')).map(row => [row.step_key, row.statement_sha]))
  for (const [domain, manifest] of [['model', model], ['security', security]]) for (const step of manifest.statements) {
    assert.equal(sha(step.sql), step.sha256)
    const change = changes.find(change => change.domain === domain && key(domain, change.after) === key(domain, step))
    if (change) { assert.deepEqual(change.after, step); assert.equal(sha(change.before.sql), change.before.sha256) }
    assert.equal(ledger.get(key(domain, step)), !already && change ? change.before.sha256 : step.sha256, 'Unexpected installed object: ' + key(domain, step))
  }
  assert.equal((await query('SELECT security_sha256 FROM lark_runtime._mokelay_runtime_status'))[0].security_sha256, credentials.LARK_MYSQL_SECURITY_SHA256)
  for (const change of changes) {
    if (change.domain === 'security') await verifySecurity(already ? change.after : change.before)
    else {
      const [row] = await query('SELECT definition_sha FROM _mokelay_schema_objects WHERE object_key=?', [key('model', change.before)])
      assert.equal(await fingerprint(change.before), row?.definition_sha, 'Live model drift: ' + change.before.name)
      fingerprints.set(key('model', change.before), row.definition_sha)
    }
  }
  await verifyGrants(already ? 'after' : 'before')
  if (already) report.status = 'already_applied'
  else {
    for (const role of roles) {
      assert.deepEqual(await query('SELECT role FROM _mokelay_runtime_identities WHERE username=?', [role.user]), [{ role: role.role }])
      assert.equal((await query("SELECT ACCOUNT_LOCKED FROM mysql.user WHERE User=? AND Host='127.0.0.1'", [role.user]))[0].ACCOUNT_LOCKED, 'N')
      assert.equal((await query('SELECT ID FROM information_schema.PROCESSLIST WHERE USER=?', [role.user])).length, 0, 'Stop local runtime connections before migrating')
    }
    accountsLocked = true
    for (const role of roles) await query('ALTER USER ?@? ACCOUNT LOCK', [role.user, '127.0.0.1'])
    for (const role of roles) assert.equal((await query('SELECT ID FROM information_schema.PROCESSLIST WHERE USER=?', [role.user])).length, 0)
    await mkdir('artifacts/mysql-migrations', { recursive: true })
    await writeFile('artifacts/mysql-migrations/' + migration.id + '.rollback.json', JSON.stringify({ migration, fingerprints: Object.fromEntries(fingerprints) }, null, 2) + '\n', { mode: 0o600 })
    try {
      await query(migration.alter); altered = true
      for (const change of changes) {
        if (change.after.kind !== 'table') { replaced.push(change); await replace(change.after) }
        await query('UPDATE _mokelay_schema_steps SET statement_sha=? WHERE step_key=?', [change.after.sha256, key(change.domain, change.after)])
        if (change.domain === 'model') await query('UPDATE _mokelay_schema_objects SET definition_sha=? WHERE object_key=?', [await fingerprint(change.after), key('model', change.after)])
        else await verifySecurity(change.after)
        report.applied.push(key(change.domain, change.after))
      }
      await changeGrants('after'); await verifyGrants('after')
      await setStatus(migration.toSecuritySha256)
      credentials.LARK_MYSQL_SECURITY_SHA256 = migration.toSecuritySha256
      await writeFile(file + '.next', Object.entries(credentials).map(([key, value]) => key + '=' + value).join('\n') + '\n', { mode: 0o600 })
      await rename(file + '.next', file)
      report.status = 'passed'
    } catch (error) {
      safeToUnlock = false
      // Restore grants idempotently after a possible partially completed revoke.
      for (const change of migration.grantChanges) for (const privilege of Object.keys(change.before)) {
        const role = roles.find(role => role.sourceRole === change.role)
        await query('GRANT ' + privilege + ' ON lark_runtime.`' + change.table + '` TO ?@?', [role.user, '127.0.0.1'])
      }
      for (const change of replaced.reverse()) await replace(change.before)
      if (altered) await query(migration.rollbackAlter)
      for (const change of changes) {
        await query('UPDATE _mokelay_schema_steps SET statement_sha=? WHERE step_key=?', [change.before.sha256, key(change.domain, change.before)])
        if (change.domain === 'model') {
          assert.equal(await fingerprint(change.before), fingerprints.get(key('model', change.before)))
          await query('UPDATE _mokelay_schema_objects SET definition_sha=? WHERE object_key=?', [fingerprints.get(key('model', change.before)), key('model', change.before)])
        }
      }
      await verifyGrants('before'); await setStatus(migration.fromSecuritySha256)
      await writeFile(file, original, { mode: 0o600 }); safeToUnlock = true; report.rolledBack = true
      throw error
    }
  }
} catch (error) {
  report.status = 'failed'; report.error = { code: error.code, message: error.sqlMessage ?? error.message }; process.exitCode = 1
} finally {
  if (accountsLocked && safeToUnlock) for (const role of roles) await query('ALTER USER ?@? ACCOUNT UNLOCK', [role.user, '127.0.0.1'])
  if (locked) await query("SELECT RELEASE_LOCK('mokelay:lark:model-install')")
  await admin.end(); report.completedAt = new Date().toISOString()
  await writeFile('artifacts/lark-mysql-contact-private-receipts-migration.json', JSON.stringify(report, null, 2) + '\n')
  console.log(JSON.stringify(report, null, 2))
}

/** Verify a local 0034+ lark installation and append only approved procedures.
 * The default is a read-only inventory check. Pass --apply for the strictly
 * ordered 0035..0047 migrations. No table rebuild or business row mutation.
 */
import 'dotenv/config'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { readFile, readdir, mkdir, writeFile, stat } from 'node:fs/promises'
import { resolve } from 'node:path'
import mysql from 'mysql2/promise'
import { parse } from 'dotenv'

const apply = process.argv[2] === '--apply'
assert.equal(process.argv.length, apply ? 3 : 2)
const url = new URL(process.env.Lark_DATABASE_URL)
assert.ok(url.protocol === 'mysql:' && ['127.0.0.1','localhost'].includes(url.hostname) && url.pathname === '/lark')
const source = resolve(process.env.LARK_SPEC_ROOT ?? '../../../mokelay-lark-workspace','design/platform/db/mysql')
const read = async path => JSON.parse(await readFile(path,'utf8'))
const hash = value => createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex')
const schema = await read(source+'/schema.manifest.json')
const latest = await read(source+'/security.manifest.json')
for (const [key,manifest] of [['security',latest],['schema',schema]]) {
  const report = await read('artifacts/lark-mysql-'+key+'-validation.json')
  assert.equal(report.status,'passed')
  assert.ok(report.cases.length && report.cases.every(row => row.status==='passed'))
  assert.equal(report[key+'Sha256'],hash(manifest))
}
const names = (await readdir(source+'/migrations')).filter(n=>/^00(3[5-9]|4[0-7])-[a-z-]+\.json$/.test(n)).sort()
assert.equal(names.length,13)
const chain = await Promise.all(names.map(name=>read(source+'/migrations/'+name)))
const snapshot = structuredClone(latest)
for (let i=chain.length-1;i>=0;i--) {
  const step=chain[i]
  assert.equal(step.id,names[i].slice(0,-5))
  assert.equal(Number(step.id.slice(0,4)),35+i)
  assert.equal(hash(snapshot),step.toSecuritySha256)
  assert.equal(step.modelSha256,hash(schema))
  assert.deepEqual(step.afterProcedureGrants,snapshot.procedureGrants)
  assert.ok(!step.steps?.length && step.additions.length>0)
  for (const change of step.additions) {
    assert.equal(change.kind,'procedure')
    assert.equal(hash(change.sql),change.sha256)
    const index=snapshot.statements.findIndex(item=>item.name===change.name && item.kind===change.kind)
    assert.deepEqual(snapshot.statements[index],change)
    if (i>0) snapshot.statements.splice(index,1)
  }
  if (i===0) break
  snapshot.procedureGrants=step.beforeProcedureGrants
  for (const patch of step.securityReverseMetadata) {
    assert.deepEqual(patch.path,['sources'])
    snapshot.sources=patch.value
  }
  assert.equal(hash(snapshot),step.fromSecuritySha256)
}
const credentials='artifacts/lark-mysql-local.env'
assert.equal((await stat(credentials)).mode & 0o077,0)
const inspect = async () => {
  const revision = parse(await readFile(credentials,'utf8')).LARK_MYSQL_SECURITY_SHA256
  const next = revision===hash(latest) ? chain.length : chain.findIndex(step=>step.fromSecuritySha256===revision)
  assert.ok(next>=0,'Unknown installed security revision')
  const db = await mysql.createConnection({ socketPath:process.env.LARK_MYSQL_ADMIN_SOCKET ?? '/tmp/mysql.sock',
    user:process.env.LARK_MYSQL_ADMIN_USER ?? 'root',database:'lark' })
  try {
    const query=async sql=>(await db.query(sql))[0]
    const [live] = await query('SELECT @@version AS version, security_sha256 FROM lark_runtime._mokelay_runtime_status')
    assert.equal(live.security_sha256,revision)
    const installed = new Map((await query('SELECT step_key,statement_sha FROM _mokelay_schema_steps')).map(r=>[r.step_key,r.statement_sha]))
    const pending=new Set(chain.slice(next).flatMap(step=>step.additions.map(row=>'security:'+row.kind+':'+row.name)))
    for(const [prefix,model] of [['',schema],['security:',latest]]) for(const row of model.statements){
      const key=prefix+row.kind+':'+row.name
      assert.equal(installed.get(key),pending.has(key)?undefined:row.sha256,key)
      installed.delete(key)
    }
    assert.equal(installed.size,0)
    const columns = new Map()
    for(const row of await query("SELECT TABLE_NAME AS t,COLUMN_NAME AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA='lark' ORDER BY TABLE_NAME,ORDINAL_POSITION")) {
      if(!columns.has(row.t)) columns.set(row.t,[])
      columns.get(row.t).push(row.c)
    }
    const helpers = { _mokelay_runtime_identities:['username','role'],
      _mokelay_cal_booking_exclusion:['booking_id','tenant_id','room_id','start_at','end_at'] }
    for(const table of [...schema.tables,...schema.auxiliaryTables]) {
      assert.ok(columns.has(table.name),table.name)
      assert.deepEqual([...columns.get(table.name)].sort(),[...new Set([...(table.columns ?? helpers[table.name]),...(table.generatedColumns ?? [])])].sort(),table.name)
    }
    const [sessions] = await query('SELECT COUNT(*) AS active FROM information_schema.PROCESSLIST p JOIN _mokelay_runtime_identities i ON p.USER=i.username')
    const result={database:'lark',version:live.version,securitySha256:revision,modelTables:schema.tables.length,
      auxiliaryTables:schema.auxiliaryTables.length,otherTablesPreserved:columns.size-schema.tables.length-schema.auxiliaryTables.length-1,
      activeConnections:sessions.active,pending:chain.slice(next).map(s=>s.id)}
    console.log(JSON.stringify(result))
    return result
  } finally { await db.end() }
}
const before=await inspect()
if (apply && before.pending.length) {
  assert.equal(before.activeConnections,0,'Local runtime connections must be idle')
  for (const id of before.pending) {
    const env = {...process.env}
    if (id===chain[0].id) {
      // The push-session migration validates its own intermediate state, not
      // the final state. Keep its real database probes and receipt isolated.
      const root=resolve('artifacts/mysql-migrations/0035-validation')
      const dir=root+'/design/platform/db/mysql'
      await mkdir(dir+'/migrations',{recursive:true})
      for (const [name,body] of [['schema.manifest',schema],['security.manifest',snapshot],['migrations/'+id,chain[0]]])
        await writeFile(dir+'/'+name+'.json',JSON.stringify(body))
      env.LARK_SPEC_ROOT=root
      execFileSync(process.execPath,[resolve('scripts/validate-lark-mysql-security.mjs')],{cwd:root,env,stdio:'inherit'})
    }
    console.log('Applying '+id)
    execFileSync(process.execPath,['scripts/migrate-lark-mysql-'+id.slice(5)+'.mjs'],{env,stdio:'inherit'})
  }
  const after=await inspect()
  assert.equal(after.pending.length,0)
  await writeFile('artifacts/lark-mysql-incremental-installation.json',JSON.stringify({before,after,completedAt:new Date().toISOString()},null,2)+'\n')
}

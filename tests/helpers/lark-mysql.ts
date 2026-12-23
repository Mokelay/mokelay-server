import { spawn } from 'node:child_process'
import { mkdtemp, readFile, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createServer } from 'node:net'
import { randomBytes, randomUUID } from 'node:crypto'
import mysql from 'mysql2/promise'
import { closeDatasourceConnection } from 'mokelay-server-core/utils/db'
import { serviceTestEnvironment } from './lark-service'
import { workforceTestEnvironment } from './lark-workforce'
import { mysqlFixtureSql } from './mysql-fixture-sql'
import { ensureLarkMysqlRuntime } from '../../server/utils/lark/mysql-runtime'
import { assertMysqlFixtureModel, mysqlFixtureRoles, prepareMysqlFixtureData, stopMysqlFixtureProcess } from './lark-mysql-baseline'

/** A private local MySQL process, always with a complete database named lark.
 * Its root credentials and fixture resets cannot reach the user's MySQL server.
 */
export async function createLarkMysqlTestDatabase() {
  const bin = process.env.DSL_TEST_MYSQL_BIN ?? '/opt/homebrew/bin/mysqld'
  const specs = resolve(process.env.LARK_SPEC_ROOT ?? '../../../mokelay-lark-workspace')
  const directory = await mkdtemp(join(tmpdir(), 'lark-api-mysql-'))
  const data = join(directory,'data'), socketPath=join(directory,'mysql.sock'), log=join(directory,'mysql.log')
  const started = performance.now()
  const listener=createServer()
  try {
    await new Promise<void>((done,reject)=>{listener.once('error',reject);listener.listen(0,'127.0.0.1',done)})
  } catch(error) { await rm(directory,{recursive:true,force:true});throw error }
  const port=(listener.address() as {port:number}).port
  await new Promise<void>(done=>listener.close(()=>done()))
  const saved=Object.fromEntries(['Lark_DATABASE_URL','LARK_MYSQL_VIEWS_SCHEMA','LARK_MYSQL_SECURITY_SHA256'].map(key=>[key,process.env[key]]))
  let service:ReturnType<typeof serviceTestEnvironment>|undefined, workforce:Awaited<ReturnType<typeof workforceTestEnvironment>>|undefined
  let child: ReturnType<typeof spawn> | undefined, admin: ReturnType<typeof mysqlFixtureSql> | undefined
  let runtimeConfigured=false,closed=false
  const stopOwnedChild = () => { if (child?.exitCode === null) child.kill('SIGTERM') }
  const terminateOwnedFixture = () => { stopOwnedChild(); process.exit(143) }
  const interruptOwnedFixture = () => { stopOwnedChild(); process.exit(130) }
  process.once('exit', stopOwnedChild)
  process.once('SIGTERM', terminateOwnedFixture)
  process.once('SIGINT', interruptOwnedFixture)
  let bootstrap: mysql.Connection | undefined
  async function close() {
    if(closed)return
    closed=true
    // Setup may fail before a datasource exists (for example a corrupt cold
    // baseline). Cleanup must preserve that error rather than querying an
    // unconfigured datasource and hiding the actual failure.
    const failures:unknown[]=[]
    const cleanup=async(run:()=>unknown)=>{try{await run()}catch(error){failures.push(error)}}
    if(runtimeConfigured)await cleanup(()=>closeDatasourceConnection('Lark'))
    if(admin)await cleanup(()=>admin!.end({timeout:2}))
    await cleanup(()=>bootstrap?.end());bootstrap=undefined
    if(child)await cleanup(()=>stopMysqlFixtureProcess(child!))
    await cleanup(()=>rm(directory,{recursive:true,force:true}))
    process.off('exit',stopOwnedChild);process.off('SIGTERM',terminateOwnedFixture);process.off('SIGINT',interruptOwnedFixture)
    for(const[key,value]of Object.entries(saved)){if(value===undefined)delete globalThis.process.env[key];else globalThis.process.env[key]=value}
    await cleanup(()=>service?.close());await cleanup(()=>workforce?.close())
    if(failures.length)throw new AggregateError(failures,'Private MySQL fixture cleanup failed')
  }
  try {
    service=serviceTestEnvironment();workforce=await workforceTestEnvironment()
    const mode = process.env.LARK_TEST_MYSQL_BASELINE_MODE ?? 'snapshot'
    if (!['snapshot', 'fresh'].includes(mode)) throw new Error('Invalid MySQL baseline mode')
    const { definition, baseline } = await prepareMysqlFixtureData({ bin, specs, directory, mode: mode as 'snapshot' | 'fresh', cacheDirectory: process.env.LARK_TEST_MYSQL_BASELINE_DIR })
    child=spawn(bin,['--no-defaults','--datadir='+data,'--socket='+socketPath,'--port='+port,'--bind-address=127.0.0.1','--mysqlx=OFF','--skip-log-bin','--default-time-zone=+00:00','--log-error='+log],{stdio:'ignore'})
    let startupError:Error|undefined
    child.once('error',error=>{startupError=error})
    const until=Date.now()+30_000
    while(!bootstrap && Date.now()<until) {
      if(startupError)throw startupError
      if(child.exitCode!==null) throw new Error('Private MySQL failed to start: '+(await readFile(log,'utf8').catch(()=>'' )).slice(-1800))
      try { bootstrap=await mysql.createConnection({socketPath,user:'root'}) }
      catch { await new Promise(done=>setTimeout(done,50)) }
    }
    if(!bootstrap)throw new Error('Private MySQL startup timed out')
    await assertMysqlFixtureModel(bootstrap, definition)
    const digest=definition.digest
    const urls:Record<string,string>={}
    for(const [,role]of mysqlFixtureRoles) {
      const user='lark_test_'+role,password=randomBytes(32).toString('hex')
      await bootstrap.query('ALTER USER ?@? IDENTIFIED BY ? ACCOUNT UNLOCK',[user,'127.0.0.1',password])
      urls[role]=`mysql://${user}:${password}@127.0.0.1:${port}/lark_runtime`
    }
    const pool=mysql.createPool({socketPath,user:'root',database:'lark',timezone:'Z',supportBigNumbers:true,bigNumberStrings:true,connectionLimit:5,
      typeCast:(field,next)=>{if(field.type==='TINY'&&field.length===1){const value=field.string();return value===null?null:value==='1'}return next()}})
    admin=mysqlFixtureSql(pool)
    globalThis.process.env.Lark_DATABASE_URL=urls.web!
    globalThis.process.env.LARK_MYSQL_VIEWS_SCHEMA='lark_runtime'
    globalThis.process.env.LARK_MYSQL_SECURITY_SHA256=digest
    runtimeConfigured=true
    for (const [, role] of mysqlFixtureRoles) await ensureLarkMysqlRuntime(role, urls[role])
    await bootstrap.end();bootstrap=undefined
    const totalSetupMs=performance.now()-started
    if (process.env.LARK_EVIDENCE_DIR) {
      const directory=join(process.env.LARK_EVIDENCE_DIR,'fixture-metrics')
      await mkdir(directory,{recursive:true})
      await writeFile(join(directory,randomUUID()+'.json'),JSON.stringify({schemaVersion:1,recordedAt:new Date().toISOString(),
        database:{dialect:'mysql',name:'lark',schemaSha256:definition.schemaSha256,securitySha256:digest,seedSha256:definition.seedSha256},baseline,totalSetupMs}),{mode:0o600})
    }
    return {admin,close,service,workforce,workerUrl:urls.worker!,retentionUrl:urls.retention!,operatorUrl:urls.operator!,dialect:'mysql' as const,port,socketPath,baseline:{...baseline,totalSetupMs}}
  }catch(error){try{await close()}catch{/* Preserve the setup error; every owned cleanup step was still attempted. */}throw error}
}

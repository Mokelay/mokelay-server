import postgres from 'postgres'
import { PgDialect } from 'drizzle-orm/pg-core'
import { createExecutionContext } from 'mokelay-server-core/utils/execution-context'
import { initializeTransactionContext } from 'mokelay-server-core/utils/db'
import { executeFragmentCommand } from 'mokelay-server-core/utils/orchestration'
import { mokelayError } from 'mokelay-server-core/utils/mokelay-error'
import type { ApplicationSnapshot } from 'mokelay-server-core/utils/application-release'
import type { OrchestrationHandlerOptions, SqlExecutor } from 'mokelay-server-core/utils/orchestration-schema'
import { MysqlWorkerDatabase } from './mysql-worker-database'
import type { WorkerDatabase } from './worker'

export async function openOperatorDatabase(url: string): Promise<WorkerDatabase> {
  return new URL(url).protocol === 'mysql:' ? await MysqlWorkerDatabase.open(url, 4, 'operator')
    : postgres(url, { max: 4, prepare: false })
}

/** Transport only: parameters never supply an operator identity or SQL policy. */
export async function readOperatorInput(stream: NodeJS.ReadableStream = process.stdin): Promise<unknown> {
  let bytes=0; const chunks: Buffer[]=[]
  const timer=setTimeout(()=>{ if ('destroy' in stream) (stream as import('node:stream').Readable).destroy(new Error('Operator input deadline')) },30000)
  try {
    for await(const chunk of stream){const value=Buffer.isBuffer(chunk)?chunk:Buffer.from(chunk);bytes+=value.length;if(bytes>16384)throw new Error('Operator input too large');chunks.push(value)}
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } finally {clearTimeout(timer)}
}

export async function executeOperatorCommand(sql: WorkerDatabase, input: unknown, release: ApplicationSnapshot, runtime: OrchestrationHandlerOptions) {
  if(!input || typeof input!=='object' || Array.isArray(input)) throw new Error('Invalid operator envelope')
  const envelope=input as Record<string,unknown>
  if(Object.keys(envelope).sort().join(',')!=='command,params' || !['platform.jobs.retry','files.jobs.retry'].includes(String(envelope.command))
    || !envelope.params || typeof envelope.params!=='object' || Array.isArray(envelope.params)) throw new Error('Invalid operator command')
  let actor: string
  if (sql instanceof MysqlWorkerDatabase) {
    const identity = await sql.transaction(async tx => (await tx.query<{actor: string, role: string}>("SELECT SUBSTRING_INDEX(USER(),'@',1) AS actor,role FROM _mokelay_runtime_status")).rows[0])
    if (sql.role !== 'operator' || identity?.role !== 'operator') throw mokelayError('RUNTIME_CAPABILITY_DENIED','维护命令需要独立受限数据库身份。',403)
    actor = identity.actor
  } else {
  const [identity]=await sql`SELECT current_user AS actor,session_user AS login,r.rolsuper,r.rolbypassrls,r.rolcreaterole,r.rolcreatedb,
    pg_has_role(current_user,'mokelay_job_operator','MEMBER') AS operator,
    pg_has_role(current_user,'mokelay_app','MEMBER') AS app,pg_has_role(current_user,'mokelay_worker','MEMBER') AS worker
    FROM pg_roles r WHERE r.rolname=session_user`
  if(!identity || !identity.operator || identity.actor!==identity.login || identity.app || identity.worker || identity.rolsuper || identity.rolbypassrls || identity.rolcreaterole || identity.rolcreatedb) throw mokelayError('RUNTIME_CAPABILITY_DENIED','维护命令需要独立受限数据库身份。',403)
  actor = identity.actor
  }
  const entry=release.manifest.internal?.find(root=>root.name===envelope.command)
  const expectedFragment=envelope.command==='files.jobs.retry'?'platformjobs__files_retry':'platformjobs__retry'
  if(!entry || entry.module!=='platformjobs' || entry.fragmentUuid!==expectedFragment || entry.operatorPolicy!=='platform.jobs.retry') throw mokelayError('APPLICATION_RELEASE_INVALID','发布未登记受控维护入口。',503)
  const context=createExecutionContext({entrypoint:'internal',releaseId:release.releaseId,deadline:Date.now()+30000,
    databaseScope:{operator:'jobs'},operator:{id:actor,policy:entry.operatorPolicy}})
  let entered=false
  const result=await executeFragmentCommand({fragmentUuid:entry.fragmentUuid,params:envelope.params as Record<string,unknown>},{...runtime,context,loadApiJson:release.loadApiJson,
    executeSql:async()=>{throw new Error('Operator requires a shared transaction')},
    executeTransaction:async(datasource,run,options)=>{
      if(entered || datasource!=='Lark' || options?.rls===false || (options?.retries??0)!==0 || (options?.isolationLevel??'read committed')!=='read committed')throw new Error('Unsupported operator transaction')
      entered=true
      if (sql instanceof MysqlWorkerDatabase) return await sql.transaction(async tx => {
        tx.context = context
        await initializeTransactionContext(tx.execute,{...options,rls:true,context},'Lark')
        return await run(tx.execute)
      })
      return await sql.begin(async tx=>{
        const execute:SqlExecutor=async query=>{const compiled=new PgDialect().sqlToQuery(query),rows=await tx.unsafe(compiled.sql,compiled.params as postgres.ParameterOrJSON<never>[]);return {databaseType:'postgres',rows:rows as never,affectedRows:rows.count}}
        await initializeTransactionContext(execute,{...options,rls:true,context});return await run(execute)
      }) as never
    }
  })
  if(!entered)throw new Error('Operator command omitted its transaction')
  return {ok:true as const,data:result.data}
}

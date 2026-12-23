import {setTimeout as sleep} from 'node:timers/promises'
import {type Database, queueProbe} from './checks'
import type {Collaboration} from './collaboration'
import {now, resourceSampler, tcpHandshake} from './probes'

/** Read cumulative counters without resetting server state or logging statement
 * text, row values, account identifiers, or the performance-schema lock key. */
type Counters=Record<string,Record<string,number>>
async function counters(read:()=>Promise<Counters>) {
  try {
    const values=await read()
    if(!Object.keys(values).length||!Object.values(values).every(row=>Object.values(row).every(Number.isFinite)))return null
    return values
  }catch{return null}
}
export async function snapshot(db:Database) {
  const started=now()
  const [accounts, tables, global]=await Promise.all([
    counters(async()=>{
      const rows=await db.admin`SELECT t.USER AS account_name,
         SUM(t.COUNT_STAR) AS statements_n,
         SUM(CASE WHEN t.EVENT_NAME='statement/sql/commit' THEN t.COUNT_STAR ELSE 0 END) AS commits_n,
         SUM(CASE WHEN t.EVENT_NAME='statement/sql/rollback' THEN t.COUNT_STAR ELSE 0 END) AS rollbacks_n,
         SUM(t.SUM_TIMER_WAIT) AS elapsed_ps,SUM(t.SUM_LOCK_TIME) AS locks_ps,
         SUM(t.SUM_ROWS_EXAMINED) AS examined_n,SUM(t.SUM_ROWS_SENT) AS sent_n,SUM(t.SUM_ERRORS) AS errors_n
        FROM performance_schema.events_statements_summary_by_account_by_event_name t
        WHERE t.USER IN ('lark_test_web','lark_test_worker') AND t.EVENT_NAME LIKE 'statement/sql/%'
        GROUP BY t.USER`
      return Object.fromEntries(rows.map(r=>[String(r.account_name).replace('lark_test_',''),{
        statements:Number(r.statements_n),commits:Number(r.commits_n),rollbacks:Number(r.rollbacks_n),
        statementMs:Number(r.elapsed_ps)/1e9,tableLockMs:Number(r.locks_ps)/1e9,
        rowsExamined:Number(r.examined_n),rowsSent:Number(r.sent_n),sqlErrors:Number(r.errors_n)}]))
    }),
    counters(async()=>{
      const rows=await db.admin`SELECT OBJECT_NAME AS table_name,COUNT_READ AS reads_n,COUNT_WRITE AS writes_n,
             SUM_TIMER_WAIT AS elapsed_ps FROM performance_schema.table_io_waits_summary_by_table
          WHERE OBJECT_SCHEMA='lark' AND OBJECT_NAME IN ('doc_content','doc_resource','doc_update','doc_space','doc_acl',
            'tenant','auth_session','login_session','member','platform_job','doc_policy','doc_event','doc_search',
            'audit_event','outbox_event')`
      return Object.fromEntries(rows.map(r=>[r.table_name,{reads:Number(r.reads_n),writes:Number(r.writes_n),
        tableIoMs:Number(r.elapsed_ps)/1e9}]))
    }),
    counters(async()=>{
      const rows=await db.admin`SELECT VARIABLE_NAME AS k,VARIABLE_VALUE AS v FROM performance_schema.global_status
            WHERE VARIABLE_NAME IN ('Innodb_row_lock_time','Innodb_row_lock_waits','Innodb_deadlocks')`
      if(!rows.length)throw new Error('innodb_counters_unavailable')
      return {innodb:Object.fromEntries(rows.map(r=>[r.k,Number(r.v)]))}
    }),
  ])
  return {at:started+(now()-started)/2,accounts,tables,global}
}

export function difference(before:Awaited<ReturnType<typeof snapshot>>,after:Awaited<ReturnType<typeof snapshot>>) {
  const elapsed=after.at-before.at
  function subtract(a:Counters|null,b:Counters|null){
    if(!a||!b||elapsed<=0)return null
    const change:Counters={}
    for(const [scope,row] of Object.entries(b)){
      if(!a[scope])continue
      const deltas:Record<string,number>={}
      for(const [metric,value] of Object.entries(row)){
        const delta=value-a[scope][metric]
        if(delta<0||!Number.isFinite(delta))return null // reset or unavailable
        deltas[metric]=Number(delta.toFixed(3))
      }
      if('statements' in deltas)deltas.statementsPerSecond=Number((deltas.statements*1000/elapsed).toFixed(2))
      change[scope]=deltas
    }
    return Object.keys(change).length?change:null
  }
  return {elapsedMs:Math.round(elapsed),accounts:subtract(before.accounts,after.accounts),
    tables:subtract(before.tables,after.tables),global:subtract(before.global,after.global)}
}

// A point-in-time count of sampled waits, never interpreted as a count of
// unique incidents. One blocked transaction can appear in several samples.
export async function lockSample(db:Database) {
  try{
    const rows=await db.admin`SELECT l.OBJECT_NAME AS target_table, COUNT(*) AS blocked_edges
      FROM performance_schema.data_lock_waits w INNER JOIN performance_schema.data_locks l
        ON l.ENGINE=w.ENGINE AND l.ENGINE_LOCK_ID=w.REQUESTING_ENGINE_LOCK_ID
      WHERE l.OBJECT_SCHEMA='lark' GROUP BY l.OBJECT_NAME`
    return Object.fromEntries(rows.map(r=>[String(r.target_table),Number(r.blocked_edges)]))
  }catch{return null}
}

export const rampSteps=[0,1,5,10,20]
type Config={db:Database;room:Collaboration;tenant:string;id:string;port:number;list:()=>Promise<void>;
  sample:ReturnType<typeof resourceSampler>;fail:(reason:string)=>void}
type ProbeResult={ms:number;ok:boolean}
export async function rampStep(count:number,cfg:Config){
  const {db,room,tenant,id,port,sample,fail}=cfg
  const started=now()
  async function time(label:string,operation:()=>Promise<unknown>):Promise<ProbeResult>{
    const start=now()
    try{
      await operation()
      return {ms:Math.ceil((now()-start)*10)/10,ok:true}
    }catch{
      fail('diagnostic_'+label)
      return {ms:Math.ceil((now()-start)*10)/10,ok:false}
    }
  }
  await sleep(1000) // No ticket or manual request in the following idle window.
  const connectedBefore=room.connected
  const queueBefore=await queueProbe(db,tenant,id)
  await sample()
  const before=await snapshot(db)
  const idleWaitSamples=[]
  for(let i=0;i<4;i++){
    await sleep(1000)
    idleWaitSamples.push(await lockSample(db))
  }
  const after=await snapshot(db)
  const usage=await sample()
  const queueAfter=await queueProbe(db,tenant,id)
  const idle={sql:difference(before,after),idleWaitSamples,usage,queueBefore,queueAfter}
  const rounds=[]
  const baseline=await snapshot(db)
  for(let i=0;i<3;i++){
    const tcp=await time('tcp',()=>tcpHandshake(port))
    const health=await time('health',async()=>{
      const response=await fetch(room.base+'/health',{signal:AbortSignal.timeout(5000)})
      const status=await response.json()
      if(!response.ok||status.state!=='ready')throw new Error('unhealthy')
    })
    const wsPing=count?await time('wsPing',()=>room.ping()):null
    const docList=await time('docList',cfg.list)
    rounds.push({tcp,health,wsPing,docList})
  }
  const probes={rounds,sql:difference(baseline,await snapshot(db)),usage:await sample()}
  const connectedAfter=room.connected
  if(connectedBefore!==count||connectedAfter!==count)fail('diagnostic_peer_count')
  return {requested:count,connectedBefore,connectedAfter,elapsedMs:Math.ceil(now()-started),idle,probes}
}

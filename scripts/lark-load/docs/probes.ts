import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { connect, createServer, type Socket } from 'node:net'
import { cpus, freemem, totalmem, platform, arch, release } from 'node:os'
import { promisify } from 'node:util'
import { setTimeout as sleep } from 'node:timers/promises'

export const digest=(value:Uint8Array|string)=>createHash('sha256').update(value).digest('hex')
export const now=()=>performance.now()
export const hardware=()=>({os:platform(),release:release(),arch:arch(),node:process.version,
  logicalCores:cpus().length,cpuModel:cpus()[0]?.model,totalBytes:totalmem()})

export class Distribution {
  private bins=new Map<number,number>()
  count=0
  max=-Infinity
  add(ms:number) {
    if(!Number.isFinite(ms)||ms<0)throw new Error('invalid measurement')
    // Round up to tenths of a millisecond. An observation above a threshold
    // can never be rounded down to a passing value.
    const bucket=Math.ceil(ms*10)
    this.bins.set(bucket,(this.bins.get(bucket)??0)+1)
    this.count++
    this.max=Math.max(this.max,bucket/10)
  }
  summary(){
    const entries=[...this.bins.entries()].sort((a,b)=>a[0]-b[0])
    const quantile=(q:number)=>{
      let rank=Math.ceil(this.count*q)
      for(const [value,n] of entries)if((rank-=n)<=0)return value/10
      return null
    }
    return {samples:this.count,p50:quantile(.50),p95:quantile(.95),p99:quantile(.99),max:this.count?this.max:null}
  }
}

export async function until(condition:()=>boolean,ms:number,label:string){
  const deadline=now()+ms
  while(!condition()){
    if(now()>deadline)throw new Error(label)
    await sleep(10)
  }
}

// A local TCP relay is used for only the faulted reader. Destroying both
// TCP sockets simulates loss without sending a graceful WebSocket close.
export async function faultRelay(port:number) {
  const wires=new Set<Socket>()
  const server=createServer(client=>{
    const upstream=connect({host:'127.0.0.1',port})
    for(const s of [client,upstream]){
      wires.add(s)
      s.on('error',()=>s.destroy())
      s.once('close',()=>{wires.delete(s);client.destroy();upstream.destroy()})
      s.setNoDelay(true)
    }
    upstream.pipe(client).pipe(upstream)
  })
  await new Promise<void>((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve)})
  const cut=()=>{for(const wire of wires)wire.destroy()}
  return {port:(server.address() as {port:number}).port,cut,close:async()=>{
    cut()
    await new Promise<void>(resolve=>server.close(()=>resolve()))
  }}
}

export function tcpHandshake(port:number) {
  return new Promise<number>((resolve,reject)=>{
    const start=now(), socket=connect({host:'127.0.0.1',port})
    socket.setTimeout(2000,()=>socket.destroy(new Error('tcp.timeout')))
    socket.once('error',reject)
    socket.once('connect',()=>{resolve(now()-start);socket.destroy()})
  })
}

const run=promisify(execFile)
function cpu(){
  let idle=0,total=0
  for(const core of cpus()){
    idle+=core.times.idle
    total+=Object.values(core.times).reduce((sum,ms)=>sum+ms,0)
  }
  return {idle,total}
}
export function resourceSampler(web:number,worker:number) {
  let prior=cpu()
  return async()=>{
    const current=cpu(), time=current.total-prior.total, idle=current.idle-prior.idle
    prior=current
    const host={hostBusyPct:time>0?Number((100*(1-idle/time)).toFixed(1)):null,freeMemoryBytes:freemem()}
    try {
      const {stdout}=await run('ps',['-p',web+','+worker,'-o','pid=,%cpu=,rss='],{timeout:2000})
      const rows=stdout.trim().split('\n').map(line=>line.trim().split(/\s+/).map(Number))
      const measure=(id:number)=>{
        const row=rows.find(values=>values[0]===id)
        return row&&Number.isFinite(row[1])&&Number.isFinite(row[2]) ? {cpuPct:row[1],rssBytes:row[2]*1024} : null
      }
      return {...host,web:measure(web),worker:measure(worker)}
    }catch{return {...host,web:null,worker:null}}
  }
}


/** Do not include the Error message, request URL, SQL or full stack. */
export function failureSite(error:unknown){
  if(!(error instanceof Error))return {type:'Unknown',frames:[]}
  const type=['Error','TypeError','RangeError','SyntaxError','ReferenceError','AbortError','TimeoutError','AggregateError']
    .includes(error.name)?error.name:'Error'
  const frames=[]
  for(const line of (error.stack??'').split('\n').slice(1)){
    const match=/\/scripts\/lark-load\/docs\/((?:docs\.workload|diagnostics|checks|probes|collaboration)\.ts):(\d{1,6}):(\d{1,6})\)?$/.exec(line)
    if(match)frames.push({source:match[1],line:Number(match[2]),column:Number(match[3])})
    if(frames.length===3)break
  }
  return {type,frames}
}

/** Count actual socket.send calls by monotonic, start-aligned second. Totals
 * alone hide a stall followed by a burst. Slot misses are a separate signal. */
export class SendRate {
  private readonly seconds:number[]
  private readonly lag=new Distribution()
  private outside=0
  private lateSlots=0
  constructor(readonly rate:number,seconds:number){
    if(!Number.isSafeInteger(seconds)||seconds<=0||!Number.isSafeInteger(rate)||rate<=0)throw new Error('invalid_rate')
    this.seconds=Array(seconds).fill(0)
  }
  sent(elapsedMs:number,slot:number){
    const latency=elapsedMs-slot*1000/this.rate
    if(latency<0||!Number.isFinite(latency))throw new Error('non_monotonic_send')
    this.lag.add(latency)
    if(latency>=1000/this.rate)this.lateSlots++
    const second=Math.floor(elapsedMs/1000)
    if(second>=this.seconds.length)this.outside++
    else this.seconds[second]++
  }
  summary(){
    const under=this.seconds.filter(n=>n<this.rate).length
    const over=this.seconds.filter(n=>n>this.rate).length
    return {windowMs:1000,expectedPerSecond:this.rate,actualPerSecond:this.seconds.slice(),
      under,over,outside:this.outside,lateSlots:this.lateSlots,sendLagMs:this.lag.summary(),
      compliant:!under&&!over&&!this.outside}
  }
}

type Stage='password_login'|'document_grants'|'seed_updates'|'connect'
export class Preparation {
  private rows:Record<Stage,{ordinal:number;elapsedMs:number;ok:boolean;connections?:number}[]>={
    password_login:[],document_grants:[],seed_updates:[],connect:[]
  }
  async attempt<T>(stage:Stage,operation:()=>Promise<T>,connections?:()=>number):Promise<T>{
    const start=now()
    let ok=false
    try{
      const result=await operation()
      ok=true
      return result
    }finally{
      const records=this.rows[stage]
      records.push({ordinal:records.length+1,elapsedMs:Math.ceil(now()-start),ok,connections:connections?.()})
    }
  }
  get joins(){
    return this.rows.connect.map(row=>({elapsed:row.elapsedMs,ready:row.ok,connected:row.connections}))
  }
  summary(){
    return Object.fromEntries(Object.entries(this.rows).map(([key,attempts])=>[key,{
      completed:attempts.filter(a=>a.ok).length,
      totalOperationMs:attempts.reduce((sum,a)=>sum+a.elapsedMs,0),attempts:attempts.slice()
    }]))
  }
  ready(connections:number,seedUpdates:number){
    const rows=this.rows
    return rows.password_login.length===connections&&rows.document_grants.length===connections-1&&
      rows.seed_updates.length===seedUpdates&&rows.connect.length===connections&&
      Object.values(rows).every(stage=>stage.every(a=>a.ok))&&rows.connect.every(a=>a.ordinal===a.connections)
  }
}

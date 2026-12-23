import {it} from 'vitest'
import {difference,lockSample,rampStep,rampSteps,snapshot as sqlSnapshot} from './diagnostics'
import {randomBytes,randomUUID} from 'node:crypto'
import {mkdir,readFile,rename,writeFile} from 'node:fs/promises'
import {setTimeout as sleep} from 'node:timers/promises'
import {join} from 'node:path'
import {login} from '../../../tests/helpers/messenger-m2-login'
import {createLarkMysqlTestDatabase} from '../../../tests/helpers/lark-mysql'
import {startLarkWeb,startLarkWorker,stopLarkProcess} from '../../../tests/helpers/lark-process'
import {Collaboration,seedContent,type Actor} from './collaboration'
import {resourceState,verifyCommits,queueProbe,type Database} from './checks'
import {digest,Distribution,failureSite,faultRelay,hardware,now,Preparation,SendRate,resourceSampler,tcpHandshake,until} from './probes'

const target={connections:100,editors:20,updatesPerSecond:20,seconds:1200,disconnects:1,maxBodyBytes:2*1024*1024,
  maxRttMs:20,p95Ms:{persistedAck:300,onlineVisibility:1000,list:500},acknowledgedWritesLost:0}
const mode=process.env.LARK_DOCS_LOAD??'smoke'
if(!['smoke','diagnostic','full'].includes(mode))throw new Error('LARK_DOCS_LOAD must be smoke, diagnostic or full')
const diagnostic=mode==='diagnostic'
const full=mode==='full'
const profile=full
  ? {connections:100,editors:20,rate:20,seconds:1200,initialTextBytes:1984*1024,listEveryMs:1000,faultHoldMs:1500}
  : {connections:diagnostic?20:3,editors:2,rate:1,seconds:8,initialTextBytes:8192,listEveryMs:2000,faultHoldMs:2200}
const planned=profile.seconds*profile.rate
const expectedSeedUpdates=1+Math.ceil(profile.initialTextBytes/(128*1024))
const outputDirectory='artifacts/lark-load/docs'
const stamp=new Date().toISOString().replace(/[:.]/g,'-')
const output=join(outputDirectory,mode+'-'+stamp+'-'+randomUUID().slice(0,8))
const timeout=Number(process.env.LARK_TEST_BOOT_TIMEOUT_MS??180_000)
const safe=(error:unknown)=>{
  const code=error instanceof Error ? error.message : ''
  return /^[A-Za-z0-9_.:-]{1,96}$/.test(code)?code:'unexpected_error'
}
const gate=(sample:number|null,max:number)=>sample!==null&&sample<=max

it('TC-DOC-NFR-01 / packaged Docs traffic, forced reader reconnect and MySQL durability',async()=>{
  const issues:Record<string,number>={}
  const fail=(reason:string)=>{issues[reason]=(issues[reason]??0)+1}
  const report:Record<string,any>={schemaVersion:1,caseId:'TC-DOC-NFR-01',acceptanceId:'AC-DOC-NFR-01',mode,target,profile,
    startedAt:new Date().toISOString(),phase:'startup',status:'running',acceptance:'not_run',environment:{...hardware(),
      deployment:'isolated local MySQL lark / packaged Web and Worker',transport:'localhost HTTP + WebSocket, no TLS',
      rttProbe:'local TCP handshake elapsed milliseconds, including client scheduling',quantile:'nearest rank, rounded up to 0.1 ms'},
    issues,resources:[],clients:{connected:0},timingsMs:{},actual:{planned}}
  const recordError=(error:unknown)=>{
    const code=safe(error)
    fail(code)
    const examples=report.errors??=[]
    if(examples.length<10)examples.push({phase:report.phase,code,...failureSite(error)})
  }
  await mkdir(outputDirectory,{recursive:true})
  const preparation=new Preparation()
  let pacing:SendRate|undefined
  const save=async()=>{
    report.preparation=preparation.summary()
    if(report.diagnostics)report.diagnostics.joinMs=preparation.joins
    if(pacing)report.sendRate=pacing.summary()
    const data=JSON.stringify(report,null,2)+'\n'
    await writeFile(output+'.tmp',data,{mode:0o600})
    await rename(output+'.tmp',output+'.json')
    if(report.status!=='running'){
      const html=data.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;')
      await writeFile(output+'.html','<!doctype html><meta charset="utf-8"><title>TC-DOC-NFR-01</title>'+
        '<style>body{margin:40px;color:#172839;font:16px/1.5 system-ui}pre{white-space:pre-wrap;background:#f4f6f9;padding:16px}</style>'+
        '<h1>Docs 协作负载 · '+(full?'全量':diagnostic?'分段诊断':'冒烟')+'</h1><p>本次运行 '+report.status+' · 全量验收 '+report.acceptance+'</p><pre>'+html+'</pre>',{mode:0o600})
    }
  }
  console.log('[docs-load]',output+'.json')
  await save()
  let db:Database|undefined,web:Awaited<ReturnType<typeof startLarkWeb>>|undefined,worker:Awaited<ReturnType<typeof startLarkWorker>>|undefined
  let room:Collaboration|undefined,relay:Awaited<ReturnType<typeof faultRelay>>|undefined
  const rtt=new Distribution(),lists=new Distribution(),lag=new Distribution()
  const started=now()
  try{
    const manifestPath='server/assets/lark/manifest.json',packed='.output/server/chunks/raw/manifest.mjs'
    async function release(){
      const text=await readFile(manifestPath,'utf8'), manifest=JSON.parse(text)
      const bundled=await readFile(packed,'utf8')
      if(manifest.status!=='published'||!bundled.includes(JSON.stringify(text)))throw new Error('packed_manifest_mismatch')
      if(process.env.LARK_DOCS_RELEASE&&process.env.LARK_DOCS_RELEASE!==manifest.releaseId)throw new Error('release_mismatch')
      return {manifest,releaseId:manifest.releaseId,manifestSha256:digest(text),packagedManifestSha256:digest(bundled),
        entrySha256:digest(await readFile('.output/server/index.mjs')),
        nitroSha256:digest(await readFile('.output/server/chunks/nitro/nitro.mjs'))}
    }
    const {manifest,...pin}=await release()
    report.release=pin
    const path=(op:string)=>{
      const route=manifest.http.find((x:any)=>x.origin.operationId===op&&x.module===(op.startsWith('doc')?'docs':'auth'))
      if(!route||route.path!=='/api/lark/'+route.uuid)throw new Error('missing_route.'+op)
      return route.path
    }
    report.phase='database'
    db=await createLarkMysqlTestDatabase()
    const {admin:sql}=db
    const [version]=await sql`SELECT VERSION() AS engine`
    report.database={schema:'lark',engine:version!.engine,securitySha256:process.env.LARK_MYSQL_SECURITY_SHA256,
      baselineMode:db.baseline.mode,setupMs:Math.round(db.baseline.totalSetupMs)}
    const env:NodeJS.ProcessEnv={...process.env,LARK_TEST_BOOT_TIMEOUT_MS:String(timeout),
      LARK_AUTH_NATIVE_AUTHORIZE_URL:'https://auth.example.test'+path('NATIVE_AUTH_AUTHORIZE'),
      LARK_AUTH_NATIVE_CLIENTS:JSON.stringify([{client_id:'host.ios',platform:'ios',redirect_uris:['https://native.test/callback']}])}
    for(const key of ['ORGANIZATION_CURSOR','ORGANIZATION_FIELD','MESSENGER_CURSOR','MESSENGER_TICKET','TASKS_CURSOR','CALENDAR_CURSOR','DOCS_CURSOR','DOCS_LINK'])
      env['LARK_'+key+'_KEY_B64']=randomBytes(32).toString('base64')
    delete env.LARK_ASSET_DIR
    report.phase='web'
    web=await startLarkWeb(env)
    report.timingsMs.webStartup=web.startupMs
    const base=web.base,port=Number(new URL(base).port),route=(id:string)=>base+path(id)
    report.phase='worker'
    worker=await startLarkWorker({...env,LARK_WORKER_DATABASE_URL:db.workerUrl})
    report.timingsMs.workerStartup=worker.startupMs
    const sample=resourceSampler(web.child.pid!,worker.child.pid!)
    async function call(actor:Actor,operation:string,body:Record<string,unknown>){
      const list=operation==='docList',url=new URL(route(operation))
      const headers:Record<string,string>={...actor.cookie}
      if(list)for(const [key,value] of Object.entries(body))url.searchParams.set(key,String(value))
      else {headers['content-type']='application/json';headers['idempotency-key']=randomUUID()}
      const response=await fetch(url,{method:list?'GET':'POST',headers,body:list?undefined:JSON.stringify(body),signal:AbortSignal.timeout(15_000)})
      const reply=await response.json()
      if(!response.ok||reply.ok!==true)throw new Error(operation+'.'+(reply.error?.code??response.status))
      return reply.data
    }
    report.phase='password_login'
    await save()
    const actors:Actor[]=[]
    for(let i=0;i<profile.connections;i++){
      const signedIn=await preparation.attempt('password_login',async()=>{
        const actor=await login(sql,base,route,actors[0]?.t)
        const [row]=await sql`SELECT public_id FROM feishu_admin.member WHERE id=${actor.m} AND tenant_id=${actor.t}`
        if(!row?.public_id)throw new Error('actor_missing')
        return {...actor,memberId:String(row.public_id)}
      })
      actors.push(signedIn)
      if(actors.length%10===0)await save()
    }
    if(new Set(actors.map(a=>a.memberId)).size!==profile.connections)throw new Error('duplicate_actor')
    const owner=actors[0]!,observer=actors.at(-1)!
    report.phase='document_setup'
    await save()
    const space=await call(owner,'docSpaceCreate',{name:'Load fixture',kind:'personal'})
    const {id:resource_id}=await call(owner,'docCreate',{space_id:space.id,kind:'document',title:'Docs collaboration fixture'})
    const [tenant]=await sql`SELECT public_id FROM feishu_admin.tenant WHERE id=${owner.t}`
    report.phase='document_grants'
    for(let i=1;i<actors.length;i++){
      await preparation.attempt('document_grants',()=>call(owner,'docGrantUpsert',{resource_id,principal_kind:'member',principal_tenant_id:tenant!.public_id,
        principal_id:actors[i]!.memberId,role:i<profile.editors?'editor':'viewer'}))
      if(i%10===0)await save()
    }
    report.phase='seed_updates'
    await save()
    const seed=await seedContent(profile.editors,profile.initialTextBytes,async payload=>{
      const seq=await preparation.attempt('seed_updates',async()=>{
        const ack=await call(owner,'docUpdateAppend',{resource_id,payload,update_id:randomUUID(),epoch:1})
        if(!ack.persisted||ack.epoch!==1)throw new Error('initial_ack_invalid')
        return ack.seq
      })
      if(seq%10===0)await save()
      return seq
    })
    report.phase='seed_sync'
    await save()
    const initial=await resourceState(db,resource_id)
    if(seed.seq!==expectedSeedUpdates||initial.head!==seed.seq||initial.epoch!==1||initial.bytes+planned>target.maxBodyBytes)throw new Error('invalid_seed_bounds')
    const initialSync=await call(owner,'docSync',{resource_id})
    if(initialSync.content?.head_seq!==seed.seq||!Buffer.from(initialSync.content.state_update,'base64').equals(seed.state))
      throw new Error('initial_yjs_snapshot_mismatch')
    const issue=(actor:Actor)=>call(actor,'docTicketCreate',{resource_id})
    room=new Collaboration(actors,base,issue,seed.state,seed.seq,fail)
    const session=room
    const reader=session.readers.at(-1)!
    relay=await faultRelay(port)
    report.phase='connect'
    await save()
    async function list(){
      const result=await call(observer,'docList',{view:'shared',sort:'title_asc',limit:20})
      if(result.items?.length!==1||result.items[0]?.id!==resource_id)throw new Error('list_result_mismatch')
    }
    const connection=relay,database=db
    if(diagnostic)report.diagnostics={requestedSteps:rampSteps,stages:[],joinMs:[]}
    async function observe(count:number){
      if(!diagnostic||!rampSteps.includes(count))return
      report.phase='diagnostic_'+count
      await save()
      report.diagnostics.stages.push(await rampStep(count,{db:database,room:session,tenant:owner.t,id:initial.id,port,list,sample,fail}))
      report.phase='connect'
      await save()
      if(session.connected!==count)throw new Error('diagnostic_peer_lost')
    }
    await observe(0)
    for(const c of session.readers){
      try{
        await preparation.attempt('connect',()=>session.open(c,c===reader?connection.port:undefined),()=>session.connected)
      }finally{report.clients.connected=session.connected}
      if(session.connected!==c.index+1)throw new Error('peer_lost_during_join')
      if((c.index+1)%10===0)await save()
      await observe(c.index+1)
    }
    if(!preparation.ready(profile.connections,expectedSeedUpdates)||session.connected!==actors.length)throw new Error('not_all_peers_ready')
    report.phase='measuring'
    report.timingsMs.setup=Math.ceil(now()-started)
    await save()
    const beforeTraffic=await sqlSnapshot(database)
    pacing=new SendRate(profile.rate,profile.seconds)
    const start=now(),pending=new Set<Promise<void>>()
    const launch=(fn:()=>Promise<void>)=>{
      const job=fn().catch(recordError).finally(()=>pending.delete(job))
      pending.add(job)
    }
    const monitor=async()=>{
      rtt.add(await tcpHandshake(port))
      const [usage,queue]=await Promise.all([sample(),queueProbe(database,owner.t,initial.id)])
      const blockedEdges=diagnostic?await lockSample(database):undefined
      report.resources.push({elapsedMs:Math.round(now()-start),...usage,queue,connections:session.connected,blockedEdges})
    }
    let nextList=0,nextProbe=0,nextReport=60_000
    for(let n=0;n<planned;n++){
      const deadline=start+n*1000/profile.rate
      while(now()<deadline)await sleep(Math.max(1,deadline-now()))
      const elapsed=now()-start
      if(elapsed>=profile.seconds*1000){fail('generator_window_exhausted');break}
      if(!session.readers.slice(0,profile.editors).some(c=>c.ready)){fail('all_editors_lost');break}
      if(n===Math.floor(planned/2))launch(()=>session.disconnect(reader,connection.cut,profile.faultHoldMs))
      if(elapsed>=nextList){
        nextList+=profile.listEveryMs
        launch(async()=>{
          const from=now()
          await list()
          lists.add(now()-from)
        })
      }
      if(elapsed>=nextProbe){nextProbe+=full?5000:1000;launch(monitor)}
      lag.add(now()-deadline)
      const sent=session.send(n%profile.editors)
      if(typeof sent==='number')pacing.sent(sent-start,n)
      if(elapsed>=nextReport){
        nextReport+=60_000
        report.actual={planned,posted:session.posted.size,acks:session.acks.count,elapsedMs:Math.ceil(elapsed),...session.seen}
        await save()
      }
    }
    if(session.connected)await sleep(Math.max(0,start+profile.seconds*1000-now()))
    const activeMs=now()-start
    report.phase='drain'
    await Promise.all([...pending])
    try{await until(()=>session.caughtUp,full?60_000:15_000,'drain_timeout')}catch(e){recordError(e)}
    report.timingsMs.active=Math.ceil(activeMs)
    report.timingsMs.drain=Math.ceil(now()-start-activeMs)
    report.phase='verify'
    report.sqlTrafficWithDrain=difference(beforeTraffic,await sqlSnapshot(database))
    await monitor()
    report.mysql=await verifyCommits(db,resource_id,initial,session)
    report.clients={...report.clients,final:session.connected,closeCodes:session.closed,reconnect:session.fault}
    report.actual={planned,posted:session.posted.size,acked:session.acks.count,
      offeredPerSecond:Number((1000*session.posted.size/activeMs).toFixed(3)),
      activeSeconds:activeMs/1000,onlineDeliveries:session.seen,expectedListRequests:profile.seconds*1000/profile.listEveryMs}
    report.ms={...session.latency(),list:lists.summary(),transportRtt:rtt.summary(),generatorLag:lag.summary()}
    report.sendRate=pacing.summary()
    const {manifest:_,...end}=await release()
    const complete=JSON.stringify(pin)===JSON.stringify(end)&&session.caughtUp&&session.connected===actors.length&&
      session.posted.size===planned&&session.acks.count===planned&&session.allDelivered&&session.seen.expected===session.visible.count&&
      session.visible.count>0&&lists.count===report.actual.expectedListRequests&&session.fault.restored&&report.mysql.consistent&&
      report.resources.every((row:any)=>row.queue.dead===0)&&web.child.exitCode===null&&worker.child.exitCode===null
    report.gates={complete,fullProfile:full&&profile.connections===target.connections&&profile.editors===target.editors&&
      profile.rate===target.updatesPerSecond&&profile.seconds===target.seconds&&expectedSeedUpdates===17,
      preparation:preparation.ready(profile.connections,expectedSeedUpdates),
      sendRate:report.sendRate.compliant,transportRtt:gate(report.ms.transportRtt.max,target.maxRttMs),
      ack:gate(report.ms.persistedAck.p95,target.p95Ms.persistedAck),
      visible:gate(report.ms.onlineVisibility.p95,target.p95Ms.onlineVisibility),
      priorVisible:gate(report.ms.priorOnlineVisibility.p95,target.p95Ms.onlineVisibility),
      list:gate(report.ms.list.p95,target.p95Ms.list)}
    report.phase='done'
    if(!complete)fail('incomplete_or_inconsistent')
    if(full&&!Object.values(report.gates).every(Boolean))fail('load_threshold_not_met')
  }catch(error){recordError(error)}
  finally{
    async function cleanup(label:string,stop:()=>unknown){
      try{await stop()}catch{fail(label+'_cleanup')}
    }
    if(room){
      report.actual.posted=room.posted.size
      report.actual.acked=room.acks.count
      report.clients.closeCodes=room.closed
      report.clients.reconnect=room.fault
      report.actual.deliveries=room.deliveries
      report.ms??={...room.latency(),list:lists.summary(),transportRtt:rtt.summary(),generatorLag:lag.summary()}
      room.close()
    }
    if(relay)await cleanup('relay',()=>relay!.close())
    if(worker)await cleanup('worker',()=>stopLarkProcess(worker!.child))
    if(web)await cleanup('web',()=>stopLarkProcess(web!.child))
    if(db)await cleanup('mysql',()=>db!.close())
    report.status=report.phase==='done'&&!Object.keys(issues).length?'passed':'failed'
    report.acceptance=full?report.status:'not_run'
    report.finishedAt=new Date().toISOString()
    report.timingsMs.total=Math.ceil(now()-started)
    await save()
  }
  if(report.status!=='passed')throw new Error(report.phase+' '+Object.keys(issues).join(', ')+' '+output+'.json')
})


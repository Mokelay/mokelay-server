import { randomUUID } from 'node:crypto'
import { mkdir, appendFile, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { it } from 'vitest'
import { releaseInfo, sha, startFixture, type Fixture, type Group, type Actor } from './fixture'
import { Device, Ledger } from './realtime'
import { authority, verify } from './proof'
import { dist, host, sampler, stats, finish } from './metrics'

const profile = process.env.LARK_MESSENGER_LOAD_PROFILE ?? 'smoke'
const full = profile === 'baseline'
if (profile !== 'smoke' && !full) throw Error('Unknown LARK_MESSENGER_LOAD_PROFILE')
if (full && process.env.LARK_MESSENGER_LOAD_CONFIRM !== 'TC-MSG-SCALE-LOAD')
  throw Error('The 30 minute run requires LARK_MESSENGER_LOAD_CONFIRM=TC-MSG-SCALE-LOAD')
const plan = full
  ? { users:100, groups:5, fanout:20, textBytes:2048, warmSeconds:600, warmRate:1, seconds:600, rate:20, recoverySeconds:600 }
  : { users:3, groups:1, fanout:2, textBytes:2048, warmSeconds:1, warmRate:1, seconds:3, rate:1, recoverySeconds:6 }
async function until(at: number) {
  while (at > performance.now()) await wait(Math.max(1, at - performance.now()))
}

it('TC-MSG-SCALE-LOAD / ' + profile, async () => {
  if (process.env.LARK_EVIDENCE_DIR) throw Error('A dedicated run is required')
  const directory = join('artifacts/lark-load/messenger',profile + '-' + Date.now() + '-' + randomUUID().slice(0,8))
  await mkdir(directory,{recursive:true,mode:0o700})
  console.log('TC-MSG-SCALE-LOAD', directory)
  const report: Record<string,unknown> = {
    schemaVersion:1, caseId:'TC-MSG-SCALE-LOAD', acceptanceId:'AC-MSG-SCALE-LOAD', profile, plan,
    startedAt:new Date().toISOString(), host:host(), status:'failed', acceptance:full ? 'failed' : 'not_run',
    otherScenarios: { online100kSend10k:'not_run', group5000Send100:'not_run' },
    session:{rememberMe:true,expiresSeconds:3600,renewDuringRun:false},
    network:'loopback HTTPS + WSS, ephemeral verified CA', networkRtt:'TCP connect to TLS listener',
    percentiles:'nearest-rank successful samples, any missing sample fails integrity',
  }
  const clients: Device[] = []
  const ledger = new Ledger()
  let fixture: Fixture | undefined, monitor: Awaited<ReturnType<typeof sampler>> | undefined
  let stage = 'release', t0 = 0, passed = false
  try {
    const release = await releaseInfo()
    report.release = release
    report.driverSha256 = Object.fromEntries(await Promise.all(['run.load.ts','fixture.ts','proof.ts','metrics.ts','realtime.ts','vitest.config.ts'].map(
      async file => [file,sha(await readFile(join('scripts/lark-load/messenger',file)))])))
    stage = 'fixture'
    const f = fixture = await startFixture(release)
    report.fixture = { securitySha256:process.env.LARK_MYSQL_SECURITY_SHA256, baseline:f.db.baseline,
      webStartupMs:f.web.startupMs, workerStartupMs:f.worker.startupMs, http:f.http }
    stage = 'accounts'
    const actors: Actor[] = []
    for (let i=0;i<plan.users;i++) actors.push(await f.actor(i))
    const control = await f.actor(plan.users)
    const groups: Group[] = []
    stage = 'groups'
    for (let i=0;i<plan.groups;i++) {
      const users = Array.from({length:plan.fanout + 1},(_,k) => actors[(i * plan.fanout + k) % actors.length])
      groups.push(await f.group(users,i))
    }
    report.topology = groups.map(g => ({id:g.id,epoch:[...g.epoch],memberVersion:g.memberVersion,startEvent:g.startEvent,startSeq:g.startSeq}))
    stage = 'telemetry'
    monitor = await sampler(f,directory,clients,ledger)
    for (const who of actors) clients.push(new Device(who,f,ledger))
    async function setup(operation: (c:Device) => Promise<void>) {
      for (let i=0;i<clients.length;i+=4) {
        const outcomes = await Promise.allSettled(clients.slice(i,i+4).map(operation))
        const failed = outcomes.find(r => r.status === 'rejected')
        if (failed) throw failed.reason
      }
    }
    stage = 'syncBatch'
    await setup(c => c.prepare(groups))
    stage = 'authentication'
    await setup(c => c.connect())
    if (clients.some(c => !c.online) || Object.keys(ledger.errors).length) throw Error('Resume incomplete')
    const before = await authority(f)
    report.authorityBefore = before.authority
    stage = 'warmup'
    t0 = performance.now()
    const loadStart = t0 + plan.warmSeconds * 1000
    const recovery = loadStart + plan.seconds * 1000
    ledger.cutoff = recovery + plan.recoverySeconds * 1000
    report.timeline = {startedAt:new Date().toISOString(),loadStartMs:loadStart-t0,recoveryStartMs:recovery-t0,cutoffMs:ledger.cutoff-t0}
    async function stream(phase: 'warmup' | 'load', start: number, rate: number, duration: number) {
      stage = phase
      monitor!.phase(phase)
      for (let i=0;i<rate*duration;i++) {
        const group = groups[i % groups.length]
        const sender = group.users[Math.floor(i / groups.length) % (full ? plan.fanout : plan.users)]
        const scheduled = start + i * 1000 / rate
        await until(scheduled)
        if (performance.now() >= start + duration * 1000) { ledger.error('phase_overrun'); break }
        clients[sender.index].publish(phase, group, scheduled)
      }
      await until(start + duration*1000)
    }
    await stream('warmup',t0,plan.warmRate,plan.warmSeconds)
    await stream('load',loadStart,plan.rate,plan.seconds)
    const measured = [...ledger.attempts.values()].filter(x => x.phase === 'load')
    stage = 'recovery'
    monitor.phase(stage)
    const perSecond = Array<number>(plan.seconds).fill(0)
    for (const message of measured) if (message.sent !== undefined) perSecond[Math.floor((message.sent - loadStart)/1000)]++
    report.sendsBySecond = perSecond
    report.atLoadEnd = stats(measured, plan.rate * plan.seconds, plan.fanout)
    await until(ledger.cutoff)
    await monitor.stop()
    stage = 'delivery'
    const barriers = await Promise.allSettled(clients.filter(c => c.online).map(c => c.barrier(true)))
    for (const b of barriers) if (b.status === 'rejected') ledger.error('missing_delivery_barrier')
    if (clients.some(c => !c.online)) ledger.error('connection_lost')
    stage = 'verification'
    const proof = await verify(f,ledger,groups,control,before)
    report.mysql = proof
    const load = stats(measured,plan.rate * plan.seconds,plan.fanout)
    const warm = stats([...ledger.attempts.values()].filter(a => a.phase === 'warmup'),plan.warmRate * plan.warmSeconds,plan.fanout)
    const resources = monitor.summary()
    const gates = {
      integrity: proof.ok && !Object.keys(ledger.errors).length && !load.incomplete && !warm.incomplete,
      connected:resources.online.min === plan.users,
      coverage:resources.samples >= (full ? 350 : 2),
      network:(resources.tcpRttMs.max ?? Infinity) <= 20,
      sendRate:load.sent === plan.rate * plan.seconds && perSecond.every(count => count === plan.rate),
      ackP95:(load.ackMs.p95 ?? Infinity) <= 300, visibleP95:(load.visibleMs.p95 ?? Infinity) <= 1000,
    }
    passed = full ? Object.values(gates).every(Boolean) : gates.integrity && gates.connected && gates.coverage
    Object.assign(report, {gates, load, warm, sendsPerSecond:load.sent / plan.seconds,
      status: passed ? (full?'passed':'smoke_passed') : 'failed', acceptance: full ? (passed?'passed':'failed') : 'not_run'})
    console.log('TC-MSG-SCALE-LOAD',profile,gates,load)
  } catch (e) {
    report.failedStage = stage
    // Preserve phase and safe protocol diagnostics without logging arbitrary
    // exception text, which can contain SQL, credentials or body excerpts.
    report.failure = {
      online:clients.filter(c => c.online).length,
      type:e instanceof Error ? e.name : 'UnhandledError',
      code:e instanceof Error && /^[\w]+ HTTPS \d{3} [\w]+$/.test(e.message) ? e.message : undefined,
      mysql:fixture ? await authority(fixture).then(s=>s.authority).catch(()=>null) : null,
    }
    throw e
  } finally {
    await monitor?.stop()
    for (const device of clients) device.shutdown()
    try { await fixture?.cleanup() } catch (cleanupError) {
      report.status='failed'; report.cleanupFailed=true
      if (full) report.acceptance='failed'
      throw cleanupError
    } finally {
      Object.assign(report, {finishedAt:new Date().toISOString(),resources:monitor?.summary(),
        sentFrames:ledger.sent,receivedFrames:ledger.received,errors:ledger.errors,applicationPingMs:dist(ledger.pingMs),
        peakBufferedBytes:ledger.peakBufferedBytes})
      const all = [...ledger.attempts.values()]
      for (let i=0;i<all.length;i+=250) {
        const batch = all.slice(i,i+250).map(a => JSON.stringify({phase:a.phase,group:a.group.id,sender:a.sender.index,
          clientId:a.clientId,scheduledMs:a.scheduled-t0,sentMs:a.sent === undefined ? null : a.sent-t0,ack:a.ack ?? null,
          event:a.event ?? null,error:a.error ?? null,seenMs:[...a.seen]}))
        await appendFile(join(directory,'messages.ndjson'),batch.join('\n') + '\n',{mode:0o600})
      }
      await finish(directory,report)
    }
  }
  if (!passed) throw Error('Load gates failed, see ' + directory)
}, full ? 2_700_000 : 480_000)


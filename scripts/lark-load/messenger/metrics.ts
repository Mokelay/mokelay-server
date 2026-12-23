import { execFile } from 'node:child_process'
import { appendFile, readFile, rename, writeFile } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { cpus, totalmem, freemem, loadavg, release } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import type { Fixture } from './fixture'
import type { Attempt, Device, Ledger } from './realtime'

const run = promisify(execFile)
export const host = () => ({
  platform: process.platform, arch: process.arch, release: release(), node: process.version,
  cpu: cpus()[0]?.model, logicalCpus: cpus().length, memoryBytes: totalmem(),
})
export function dist(values: number[]) {
  const x = values.slice().sort((a,b) => a - b)
  const percentile = (p: number) => x[Math.ceil(p * x.length) - 1] ?? null
  return { n: x.length, min: x[0] ?? null, p50: percentile(.50), p95: percentile(.95),
    p99: percentile(.99), max: percentile(1) }
}
export function stats(all: Attempt[], expected: number, fanout: number) {
  const sent = all.filter(a => a.sent !== undefined)
  const received = all.flatMap(a => [...a.seen].filter(([d]) => d !== a.sender.index).map(([,ms]) => ms))
  const ack = all.flatMap(a => a.ack ? [a.ack.ms] : [])
  const valid = all.filter(a => !a.error && a.ack && a.group.users.every(d => d === a.sender || a.seen.has(d.index))).length
  return {
    expected, sent: sent.length, incomplete: expected - valid, errorRate: (expected - valid) / expected,
    expectedViews: expected * fanout, missingAck: expected - ack.length, missingViews: expected * fanout - received.length,
    visibilityErrorRate: 1 - received.length / (expected * fanout), observedFanout: received.length / expected,
    ackMs: dist(ack), visibleMs: dist(received), scheduleLagMs: dist(sent.map(a => a.sent! - a.scheduled)),
    scheduledAckMs: dist(all.flatMap(a => a.ack ? [a.sent! - a.scheduled + a.ack.ms] : [])),
  }
}
export async function save(directory: string, name: string, value: object) {
  const path = join(directory, name)
  await writeFile(path + '.partial', JSON.stringify(value, null, 2) + '\n', {mode:0o600})
  await rename(path + '.partial', path)
}
export async function finish(directory: string, report: object) {
  await save(directory,'report.json',report)
  const html = JSON.stringify(report,null,2).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;')
  await writeFile(join(directory, 'index.html'), `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
    <title>TC-MSG-SCALE-LOAD</title><style>body{margin:2em auto;max-width:76em;font:16px/1.5 system-ui}
    pre{white-space:pre-wrap;overflow-wrap:anywhere;background:#f2f5f9;padding:1em}a{margin-right:2em}</style>
    <h1>TC-MSG-SCALE-LOAD</h1><p>仅 baseline 的 passed 表示完成此项验收。smoke 仅验证脚本与链路。</p>
    <a href="report.json">机器报告</a><a href="samples.ndjson">资源样本</a><a href="messages.ndjson">逐条观测</a>
    <pre>${html}</pre></html>`, {mode:0o600})
}

// The TCP handshake is an independent probe to the same TLS listener. An
// application ping includes queued work and SQL, so it is reported separately.
function tcpRtt(port: number) {
  return new Promise<number>((done, fail) => {
    const t = performance.now()
    const socket = createConnection({host:'127.0.0.1',port})
    socket.setTimeout(1500, () => socket.destroy(Error('RTT timeout')))
    socket.once('error',fail)
    socket.once('connect', () => { done(performance.now() - t); socket.destroy() })
  })
}
type Proc = { role: string; cpuPct: number; rssKiB: number }
type Sample = { phase: string; at: string; tcpRttMs: number; processes: Proc[]; online: number }
export async function sampler(f: Fixture, out: string, clients: Device[], ledger: Ledger) {
  const [mysql] = await f.db.admin`SELECT @@global.pid_file AS pidFile, VERSION() AS version, @@max_connections AS maxConnections`
  const dir = join(dirname(f.db.socketPath), 'data')
  const pidFile = resolve(dir, String(mysql.pidFile))
  if (dirname(pidFile) !== dir) throw Error('Unexpected fixture pid path')
  const dbPid = Number((await readFile(pidFile,'utf8')).trim())
  if (!Number.isSafeInteger(dbPid) || dbPid < 1) throw Error('Invalid fixture pid')
  const roles = new Map([[dbPid,'mysql'],[f.web.child.pid!,'web'],[f.worker.child.pid!,'worker'],[process.pid,'driver']])
  const samples: Sample[] = []
  let phase = 'setup'
  let inflight: Promise<void> | undefined
  async function take(name: string) {
    const at = new Date().toISOString()
    const [rtt, ps] = await Promise.all([tcpRtt(f.web.port), run('/bin/ps',
      ['-p',[...roles.keys()].join(','),'-o','pid=,pcpu=,rss='], { timeout: 3000, env: { LC_ALL:'C' } })])
    const processes = ps.stdout.trim().split('\n').map(line => {
      const [pid,cpuPct,rssKiB] = line.trim().split(/\s+/).map(Number)
      if (!roles.has(pid) || !Number.isFinite(cpuPct) || !Number.isFinite(rssKiB)) throw Error('Missing role metrics')
      return { role: roles.get(pid)!, cpuPct, rssKiB }
    })
    if (processes.length !== roles.size) throw Error('Packaged process disappeared')
    const sample = { at, phase:name, tcpRttMs:rtt, processes, freeBytes:freemem(), loadAverage:loadavg(),
      online: clients.filter(c => c.online).length, sends: ledger.attempts.size, persisted: ledger.acked, visible: ledger.visible,
      errors: {...ledger.errors} }
    samples.push(sample)
    await appendFile(join(out,'samples.ndjson'),JSON.stringify(sample) + '\n',{mode:0o600})
    await save(out,'progress.json',sample)
  }
  function collect() {
    inflight ??= take(phase).catch(() => { ledger.error('resource_sample_failed') }).finally(() => { inflight = undefined })
    return inflight
  }
  await take(phase)
  const timer = setInterval(collect, 5000)
  return {
    phase: (value: string) => { phase = value; void collect() },
    stop: async () => { clearInterval(timer); await inflight },
    summary() {
      const active = samples.filter(s => s.phase !== 'setup')
      return {
        setupSamples:samples.length-active.length, setupRttMs:dist(samples.filter(s=>s.phase === 'setup').map(s => s.tcpRttMs)),
        mysql: { version:mysql.version, maxConnections:mysql.maxConnections },
        samples:active.length, tcpRttMs:dist(active.map(s => s.tcpRttMs)), online:dist(active.map(s=>s.online)),
        process: Object.fromEntries([...roles.values()].map(name => {
          const rows = samples.flatMap(s => s.processes.filter(p => p.role === name))
          return [name, {cpuPct:dist(rows.map(r => r.cpuPct)), rssKiB:dist(rows.map(r => r.rssKiB))}]
        })),
      }
    },
  }
}


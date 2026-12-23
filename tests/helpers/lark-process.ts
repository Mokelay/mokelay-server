import { spawn, type ChildProcess } from 'node:child_process'
import { createServer } from 'node:net'

export async function stopLarkProcess(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return
  const stopped = new Promise<void>(done => child.once('exit', () => done()))
  child.kill('SIGTERM')
  const timer = setTimeout(() => child.kill('SIGKILL'), 3000)
  try { await stopped } finally { clearTimeout(timer) }
}

/** Release compilation is startup; the caller's Job execution budget starts
 * only after the packaged process reports readiness. */
async function startLarkRole(env: NodeJS.ProcessEnv, role: 'web' | 'worker', options: { ssoCallbackOrigin?: boolean; servicePort?: number } = {}) {
  const bootTimeoutMs = Number(env.LARK_TEST_BOOT_TIMEOUT_MS ?? 45_000)
  if (!Number.isSafeInteger(bootTimeoutMs) || bootTimeoutMs < 1 || bootTimeoutMs > 600_000) {
    throw new Error('LARK_TEST_BOOT_TIMEOUT_MS must be an integer between 1 and 600000')
  }
  const listener = createServer()
  await new Promise<void>(done => listener.listen(0, '127.0.0.1', done))
  const port = (listener.address() as { port: number }).port
  await new Promise<void>(done => listener.close(() => done()))
  const child = spawn(process.execPath, ['.output/server/index.mjs'], {
    env: { ...env, ...(role === 'web' ? { LARK_PUBLIC_ORIGINS: `http://127.0.0.1:${port}`, LARK_SERVICE_PORT: String(options.servicePort ?? 0), ...(options.ssoCallbackOrigin ? { LARK_AUTH_SSO_CALLBACK_ORIGIN: `http://127.0.0.1:${port}` } : {}) } : {}), NITRO_HOST: '127.0.0.1', NITRO_PORT: String(port), LARK_RUN_ROLE: role }, stdio: 'ignore',
  })
  const started = Date.now()
  let phase: string = 'socket_unavailable'
  try {
    while (Date.now() - started < bootTimeoutMs) {
      if (child.exitCode !== null || child.signalCode !== null) throw new Error(`Packaged ${role} exited before readiness`)
      try {
        const response = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1000) })
        const health = await response.json()
        if (['starting', 'ready', 'failed', 'stopping'].includes(health.state)) phase = health.state
        if (response.ok) return { child, base: `http://127.0.0.1:${port}`, startupMs: Date.now() - started }
      } catch { /* The server socket is unavailable during release preflight. */ }
      if (phase === 'failed') throw new Error(`Packaged ${role} initialization failed`)
      await new Promise(done => setTimeout(done, 100))
    }
    throw new Error(`Packaged ${role} did not become ready within ${bootTimeoutMs / 1000} seconds (${phase})`)
  } catch (error) { await stopLarkProcess(child); throw error }
}

export const startLarkWorker = (env: NodeJS.ProcessEnv) => startLarkRole(env, 'worker')
export const startLarkWeb = (env: NodeJS.ProcessEnv, options?: { ssoCallbackOrigin?: boolean; servicePort?: number }) => startLarkRole(env, 'web', options)

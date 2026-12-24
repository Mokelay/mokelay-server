import { createServer } from 'node:http'
import { createApp, defineEventHandler, toNodeListener } from 'h3'
import { expect, it, vi } from 'vitest'

const larkPath = '/api/lark/tasks_task_list'
const platformPath = '/api/mokelay/me'

async function fixture(role: string) {
  vi.resetModules()
  const previous = process.env.LARK_RUN_ROLE; process.env.LARK_RUN_ROLE = role
  const { larkReadiness } = await import('../../server/utils/lark/readiness')
  const { default: gate } = await import('../../server/middleware/lark-role')
  const { default: health } = await import('../../server/routes/health')
  let handled = 0
  const app = createApp()
  app.use(gate)
  app.use('/health', health)
  app.use(platformPath, defineEventHandler(() => ({ ok: true })))
  app.use(larkPath, defineEventHandler(() => ({ handled: ++handled })))
  const server = createServer(toNodeListener(app)); await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  return { state: larkReadiness, get: (path: string) => fetch(base + path), handled: () => handled,
    close: async () => { server.closeAllConnections(); await new Promise<void>(done => server.close(() => done())); if (previous === undefined) delete process.env.LARK_RUN_ROLE; else process.env.LARK_RUN_ROLE = previous } }
}

it('gates Lark and health while starting or stopping without blocking platform HTTP', async () => {
  const f = await fixture('web')
  try {
    const starting = await f.get('/health'); expect(starting.status).toBe(503); expect(await starting.json()).toMatchObject({ ok: false, state: 'starting' })
    expect((await f.get(platformPath)).status).toBe(200)
    expect((await f.get(larkPath)).status).toBe(503); expect(f.handled()).toBe(0)
    f.state.complete(); expect((await f.get('/health')).status).toBe(200); expect(await (await f.get(larkPath)).json()).toEqual({ handled: 1 })
    f.state.stop(); f.state.complete(); expect((await f.get('/health')).status).toBe(503); expect((await f.get(larkPath)).status).toBe(503); expect(f.handled()).toBe(1)
  } finally { await f.close() }
})

it('keeps failed startup unhealthy and never exposes business HTTP from a ready Worker', async () => {
  const f = await fixture('worker')
  try {
    f.state.complete(); expect((await f.get('/health')).status).toBe(200); expect((await f.get(larkPath)).status).toBe(503)
    expect((await f.get(platformPath)).status).toBe(503)
    f.state.fail(); f.state.complete(); const failed = await f.get('/health'); expect(failed.status).toBe(503); expect(await failed.json()).toMatchObject({ ok: false, state: 'failed' }); expect(f.handled()).toBe(0)
  } finally { await f.close() }
})

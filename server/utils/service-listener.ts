import { createServer, type Server } from 'node:https'
import { createSecureContext } from 'node:tls'
import { createApp, createRouter, toNodeListener, type EventHandler } from 'h3'

export type ServiceListenerConfiguration = {
  host: string; port: number; cert: string; key: string; ca: string
}

/** Separate mTLS socket; only explicitly registered service routes are exposed. */
export async function startServiceListener(config: ServiceListenerConfiguration,
  paths: readonly string[], handler: EventHandler): Promise<Server> {
  if (!config.host || !Number.isInteger(config.port) || config.port < 0 || config.port > 65535
    || !config.cert || !config.key || !config.ca || !paths.length || new Set(paths).size !== paths.length
    || paths.some(path => !/^\/api\/[a-z][a-z0-9_-]*\/[A-Za-z0-9_-]+$/.test(path))) throw new Error('Invalid service listener configuration')
  // Validate credentials before binding the port. No private material enters errors or logs.
  try { createSecureContext({ cert: config.cert, key: config.key, ca: config.ca, minVersion: 'TLSv1.2' }) }
  catch { throw new Error('Invalid service listener TLS configuration') }
  const app = createApp(), router = createRouter()
  const allowed = new Set(paths)
  router.use('/api/:application/:apiJsonUuid', event => {
    if (!allowed.has(event.path)) { event.node.res.statusCode = 404; return { ok: false, error: { code: 'API_JSON_NOT_FOUND' } } }
    return handler(event)
  })
  app.use(router)
  const server = createServer({ cert: config.cert, key: config.key, ca: config.ca,
    requestCert: true, rejectUnauthorized: true, minVersion: 'TLSv1.2',
    requestTimeout: 10_000, headersTimeout: 5_000, maxHeaderSize: 16 * 1024 }, toNodeListener(app))
  server.maxHeadersCount = 64
  try {
    await new Promise<void>((done, reject) => {
      server.once('error', reject)
      server.listen(config.port, config.host, () => { server.off('error', reject); done() })
    })
  } catch { server.close(); throw new Error('Service listener could not bind') }
  return server
}

export async function closeServiceListener(server: Server): Promise<void> {
  const stopped = new Promise<void>(done => server.close(() => done()))
  const timer = setTimeout(() => server.closeAllConnections(), 3_000)
  try { await stopped } finally { clearTimeout(timer) }
}

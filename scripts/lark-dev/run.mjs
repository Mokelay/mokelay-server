import { spawn, spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { get as httpsGet } from 'node:https'
import { get as httpGet } from 'node:http'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as pause } from 'node:timers/promises'
import { parse } from 'dotenv'
import { devConfig, developmentKeys, ensureBrowserTls, platformEnvironment } from './config.mjs'
import { probeDevelopmentCredentials, seedDevelopment } from './seed.mjs'
import { serviceEnvironment } from './services.mjs'

const root = fileURLToPath(new URL('../../', import.meta.url))
const entry = join(root, '.output/server/index.mjs')
const config = devConfig()
const { dir, ports, origin, apiOrigin } = config
const children = new Set()
const resources = []
let stopping = false
let finish
const stopped = new Promise(resolve => { finish = resolve })

function stop(error) {
  if (stopping) return
  stopping = true
  if (error) {
    console.error('[lark] ' + error)
    process.exitCode = 1
  }
  for (const child of children) child.kill('SIGTERM')
  finish()
}

function needsBuild() {
  const info = join(root, '.output/nitro.json')
  if (!existsSync(entry) || !existsSync(info) || JSON.parse(readFileSync(info, 'utf8')).preset !== 'node-server') return true
  const lastBuild = statSync(entry).mtimeMs
  function changed(path) {
    // Lark contract notes are not executable inputs to the Worker.
    if (path.startsWith(join(root, 'server/assets/lark/')) && path.endsWith('.md')) return false
    const stat = statSync(path)
    if (stat.mtimeMs > lastBuild) return true
    return stat.isDirectory() && readdirSync(path).some(name => changed(join(path, name)))
  }
  return ['server', 'package-lock.json', 'nitro.config.ts', 'node_modules/mokelay-server-core/dist',
    'scripts/include-render-page-assets.mjs'].some(path => changed(join(root, path)))
}

function build() {
  if (!needsBuild()) return
  console.log('[worker] Building the independent Node worker…')
  const result = spawnSync('npm', ['run', 'build:lark'], { cwd: root, stdio: ['ignore', 'pipe', 'inherit'], maxBuffer: 8388608 })
  if (result.status !== 0) throw new Error('npm run build:lark failed')
}

function health(url, cert) {
  return new Promise(resolve => {
    const request = (cert ? httpsGet : httpGet)(url + '/health', { ca: cert, agent: false, timeout: 1500 }, response => {
      let text = ''
      response.on('data', chunk => { text += chunk })
      response.on('error', () => resolve())
      response.on('end', () => {
        try {
          const result = JSON.parse(text)
          resolve(result.service === 'mokelay-server' ? result.state : undefined)
        } catch { resolve() }
      })
    })
    request.on('timeout', () => request.destroy())
    request.on('error', () => resolve())
  })
}

async function startRole(role, env, tls) {
  const port = role === 'web' ? ports.API : ports.WORKER
  const url = role === 'web' ? apiOrigin : 'http://127.0.0.1:' + port
  const args = role === 'web'
    ? [join(root, 'scripts/lark-dev/web.mjs'), tls.LARK_DEV_TLS_CERT, tls.LARK_DEV_TLS_KEY]
    : [entry]
  const child = spawn(process.execPath, args, {
    cwd: root, stdio: ['ignore', 'inherit', 'inherit'],
    // Do not propagate the installer's environment or the other MySQL role.
    env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR,
      NODE_ENV: 'development', NITRO_HOST: '127.0.0.1', NITRO_PORT: String(port), LARK_RUN_ROLE: role, ...env },
  })
  children.add(child)
  child.on('error', () => stop('Could not launch ' + role))
  child.on('close', () => {
    children.delete(child)
    stop('mokelay-server ' + role + ' stopped unexpectedly')
  })
  const certificate = tls && readFileSync(tls.LARK_DEV_TLS_CERT)
  const deadline = Date.now() + 180000
  while (!stopping && Date.now() < deadline) {
    const state = await health(url, certificate)
    if (state === 'ready') {
      console.log('[lark] ' + role + ' ready  ' + url + '/health')
      return
    }
    if (state === 'failed') break
    await pause(300)
  }
  if (!stopping) throw new Error('mokelay-server ' + role + ' failed readiness. Check the release, database and service configuration.')
}

async function main() {
  const dbFile = join(root, 'artifacts/lark-mysql-local.env')
  if (!existsSync(dbFile)) throw new Error('Missing artifacts/lark-mysql-local.env. See mokelay-server README for local MySQL installation.')
  const db = parse(readFileSync(dbFile))
  const serverId = await probeDevelopmentCredentials(db, { checkCollation: true })
  const keys = developmentKeys(dir, serverId)
  if (process.argv[2] === '--seed') {
    await seedDevelopment({ env: { ...db, ...keys }, origin, dir })
    console.log('[lark] Local development accounts created. Run npm run dev in mokelay-workspace.')
    return
  }
  if (process.argv.length !== 2) throw new Error('Unknown option')
  const tls = ensureBrowserTls(config)
  const accounts = join(dir, 'accounts.json')
  const bots = existsSync(accounts) ? JSON.parse(readFileSync(accounts, 'utf8')).bots : undefined
  if (!bots) console.warn('[lark] No development accounts. For an empty local database, run npm run db:lark:dev-seed once.')
  build()
  const { startIdentity } = await import('./identity.mjs')
  const { startFileProviders } = await import('./files.mjs')
  const service = serviceEnvironment(config, bots)
  const identity = await startIdentity({ origin, apiOrigin, dir, port: ports.WORKFORCE })
  resources.push(identity)
  const files = await startFileProviders({ dir: join(dir, 'objects') })
  resources.push(files)
  const shared = {
    ...keys, ...identity.env, ...files.env,
    LARK_ASSET_DIR: join(root, 'server/assets/lark'),
    LARK_MYSQL_VIEWS_SCHEMA: db.LARK_MYSQL_VIEWS_SCHEMA,
    LARK_MYSQL_SECURITY_SHA256: db.LARK_MYSQL_SECURITY_SHA256,
    LARK_PUBLIC_ORIGINS: origin, LARK_API_ORIGIN: apiOrigin, LARK_AUTH_SSO_CALLBACK_ORIGIN: apiOrigin,
  }
  const envFile = join(root, '.env')
  const platform = platformEnvironment(config, existsSync(envFile) ? parse(readFileSync(envFile)) : {})
  if (!stopping) await startRole('web', {
    ...platform, ...shared, ...service.web, Lark_DATABASE_URL: db.Lark_DATABASE_URL,
  }, tls)
  if (!stopping) await startRole('worker', {
    ...shared, ...service.worker, LARK_WORKER_DATABASE_URL: db.LARK_WORKER_DATABASE_URL,
  })
  if (!stopping) console.log('[lark] Open ' + origin + '/auth/login?method=password')
  await stopped
}

process.on('SIGINT', () => stop())
process.on('SIGTERM', () => stop())
try {
  await main()
} catch (error) {
  // Database and provider errors may include SQL or credentials.
  stop(error.code || error.message)
} finally {
  const timeout = setTimeout(() => { for (const child of children) child.kill('SIGKILL') }, 10000)
  await Promise.all([...children].map(child => new Promise(resolve => child.once('close', resolve))))
  clearTimeout(timeout)
  await Promise.allSettled(resources.map(resource => resource.close()))
}

import { readFileSync } from 'node:fs'
import { createServer } from 'node:https'
import { fileURLToPath } from 'node:url'
import { toNodeListener } from 'h3'

// Nitro's dev proxy returns a promise that lives until the upgraded socket
// closes. Node's "upgrade" event doesn't consume a rejected promise. A tab
// leaving Messenger or Docs can close TLS before the final upstream write.
export function handleUpgrade(upgrade, warn = console.warn) {
  return async (request, socket, head) => {
    try {
      await upgrade(request, socket, head)
    } catch (error) {
      socket.destroy()
      if (error?.code !== 'EPIPE' && error?.code !== 'ECONNRESET') {
        warn('[lark] WebSocket proxy failed', error?.code || error?.statusCode || 'unknown')
      }
    }
  }
}

async function main() {
  const { createNitro, createDevServer, prepare, build } = await import('nitropack/core')
  const [cert, key] = process.argv.slice(2)
  let nitro, listener, upgrade
  const https = createServer({ cert: readFileSync(cert), key: readFileSync(key) }, (request, response) => {
    if (listener) return listener(request, response)
    response.writeHead(503).end()
  })
  https.on('upgrade', (request, socket, head) => {
    if (!upgrade) return socket.destroy()
    return upgrade(request, socket, head)
  })

  async function reload() {
    if (nitro) {
      listener = upgrade = undefined
      await nitro.options._c12?.unwatch?.()
      await nitro.close()
    }
    nitro = await createNitro({ rootDir: process.cwd(), dev: true, _cli: { command: 'dev' } }, {
      watch: true,
      c12: {
        async onUpdate({ getDiff, newConfig }) {
          const changes = getDiff()
          if (!changes.length) return
          if (changes.every(({ key }) => /^(runtimeConfig|routeRules)\./.test(key))) {
            await nitro.updateConfig(newConfig.config || {})
          } else await reload()
        },
      },
    })
    nitro.hooks.hookOnce('restart', reload)
    const dev = createDevServer(nitro)
    listener = toNodeListener(dev.app)
    upgrade = handleUpgrade(dev.upgrade)
    await prepare(nitro)
    await build(nitro)
  }

  await reload()
  https.listen(Number(process.env.NITRO_PORT), '127.0.0.1')
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main()

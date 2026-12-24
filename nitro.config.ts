import {createRequire} from 'node:module'
import { defineNitroConfig } from 'nitropack/config'

const localRequire = createRequire(import.meta.url)
export default defineNitroConfig({
  srcDir: 'server',
  compatibilityDate: '2026-04-30',
  preset: process.env.NITRO_PRESET || 'vercel',
  experimental: { websocket: process.env.NITRO_PRESET === 'node-server' || process.env.LARK_RUN_ROLE === 'web' },
  externals: {
    inline: ['mokelay-server-core'],
    // The bounded collaboration worker runs CommonJS outside Rollup. Explicit
    // entry files let Nitro trace the exact dependency graph used by require.
    traceInclude: ['yjs','lib0/decoding','isomorphic.js'].map(name => localRequire.resolve(name)),
  },
})

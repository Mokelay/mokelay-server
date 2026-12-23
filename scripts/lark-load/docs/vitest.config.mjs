import { defineConfig } from 'vitest/config'

export default defineConfig({
  cacheDir: 'artifacts/lark-load/docs/vite-cache',
  test: {
    environment: 'node',
    include: ['scripts/lark-load/docs/docs.workload.ts'],
    cache: false,
    maxWorkers: 1,
    testTimeout: process.env.LARK_DOCS_LOAD === 'full' ? 3_600_000 : 480_000,
    server: { deps: { inline: ['mokelay-server-core'] } },
  },
})


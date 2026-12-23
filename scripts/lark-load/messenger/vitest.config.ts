import { defineConfig } from 'vitest/config'

export default defineConfig({
  cacheDir: 'artifacts/lark-load/messenger/.vite',
  test: {
    include: ['scripts/lark-load/messenger/run.load.ts'],
    environment: 'node',
    pool: 'forks',
    maxWorkers: 1,
    fileParallelism: false,
    retry: 0,
    cache: false,
    server: { deps: { inline: ['mokelay-server-core'] } },
  },
})

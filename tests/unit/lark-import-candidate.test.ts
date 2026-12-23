import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { expect, it } from 'vitest'
import { parseApiJson } from 'mokelay-server-core/utils/orchestration-schema'
import { createLarkApplication } from '../../server/utils/lark/application'

it('preflights the published import dependency closure through the real host', async () => {
  const stage = resolve('server/assets/lark')
  const manifest = JSON.parse(await readFile(resolve(stage, 'manifest.json'), 'utf8'))
  for (const asset of manifest.assets.filter((a: any) => a.uuid)) {
    const bytes = await readFile(resolve(stage, asset.path), 'utf8')
    try { parseApiJson(asset.uuid, JSON.parse(bytes)) } catch (error) { throw new Error(asset.path + ': ' + (error as Error).message) }
  }
  const app = createLarkApplication({ readAsset: async path => await readFile(resolve(stage, path)) })
  const release = await app.snapshot()
  expect(release.jobDefinitions().filter(j => j.kind.startsWith('organization.member_import')).map(j => j.kind).sort()).toEqual(['organization.member_import','organization.member_import_watch'])
  expect(release.manifest.http.find(e => e.origin.operationId === 'memberImportCreate')?.uuid).toBe('140acce3-c431-58fc-8400-f09ad162571e')
}, 60_000)

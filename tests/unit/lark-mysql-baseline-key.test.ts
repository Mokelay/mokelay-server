import { expect, it } from 'vitest'
import type { ChildProcess } from 'node:child_process'
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mysqlFixtureKey, quarantineIncompleteBaseline, stopMysqlFixtureProcess } from '../helpers/lark-mysql-baseline'

it('recovers a pruned cache without overwriting an intact snapshot or following symlinks', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lark-baseline-test-'))
  try {
    const entry = join(root, 'key')
    await mkdir(join(entry, 'data'), { recursive: true })
    await writeFile(join(entry, 'data', 'remaining'), 'partial')
    await quarantineIncompleteBaseline(entry)
    const [saved] = await readdir(root)
    expect(await readFile(join(root, saved!, 'data', 'remaining'), 'utf8')).toBe('partial')
    await mkdir(entry)
    await writeFile(join(entry, 'snapshot.json'), '{}')
    await expect(quarantineIncompleteBaseline(entry)).rejects.toThrow('existing MySQL snapshot')
    const link = join(root, 'link')
    await symlink(entry, link)
    await expect(quarantineIncompleteBaseline(link)).rejects.toThrow('Untrusted')
    expect(await readFile(join(entry, 'snapshot.json'), 'utf8')).toBe('{}')
  } finally { await rm(root, { recursive: true, force: true }) }
})

it('invalidates a cold database baseline for model, grants, seed, engine, architecture or initializer changes', () => {
  const base = { engine: 'mysql 9.6.0', platform: 'darwin:arm64', initializer: 'source-sha', schema: { tables: ['tenant'] }, security: { grants: ['SELECT'] }, seed: { permissions: ['read'] } }
  const key = mysqlFixtureKey(base)
  expect(key).toMatch(/^[a-f0-9]{64}$/)
  expect(mysqlFixtureKey(structuredClone(base))).toBe(key)
  for (const changed of [{ engine: 'mysql 9.7.0' }, { platform: 'linux:x64' }, { initializer: 'new-source-sha' },
    { schema: { tables: ['tenant', 'member'] } }, { security: { grants: ['SELECT', 'UPDATE'] } }, { seed: { permissions: ['write'] } }]) {
    expect(mysqlFixtureKey({ ...base, ...changed })).not.toBe(key)
  }
})

it('refuses to publish a cold baseline whose owned process had already exited abnormally', async () => {
  for (const state of [{pid:1,exitCode:1,signalCode:null},{pid:1,exitCode:null,signalCode:'SIGKILL'},{pid:undefined,exitCode:null,signalCode:null}]) {
    await expect(stopMysqlFixtureProcess(state as ChildProcess,true)).rejects.toThrow('did not shut down cleanly')
    await expect(stopMysqlFixtureProcess(state as ChildProcess)).resolves.toBeUndefined()
  }
  await expect(stopMysqlFixtureProcess({pid:1,exitCode:0,signalCode:null} as ChildProcess,true)).resolves.toBeUndefined()
})

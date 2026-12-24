import { onMessengerCommit, wakeMessenger } from '../../server/utils/lark/messenger-wakeup'
import { createExecutionContext } from 'mokelay-server-core/utils/execution-context'
import { assetDigest } from 'mokelay-server-core/utils/application-release'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createLarkApplication, larkPublishedAuthMethods } from '../../server/utils/lark/application'

function releaseFixture(uuid = 'release_probe') {
  const path = `apis/${uuid}.json`
  const bytes = JSON.stringify({ schemaVersion: 2, module: 'auth', uuid, method: 'GET', blocks: [{ uuid: 'starter', nextBlock: null }], response: { ready: true } })
  const manifest = { schemaVersion: 1, application: 'lark', releaseId: 'fixture_v1', status: 'published', assets: [{ path, uuid, kind: 'endpoint', module: 'auth', sha256: assetDigest(bytes) }], http: [{ uuid, module: 'auth', method: 'GET', path: '/api/lark/' + uuid, auth: 'public', transport: 'json', origin: { method: 'GET', path: '/probe', operationId: 'probe' } }] }
  return { manifest, bytes, path }
}

describe('Lark release selection', () => {
  it.each([
    ['release_probe', 'apis/renamed.json'],
    ['abcd1234-0000-5000-8000-000000000000', 'apis/abcd1234-0000-5000-8000-000000000000.json'],
    ['reimbursement_init', 'apis/reimbursement_init.json'],
  ])('rejects an invalid endpoint binding %s at %s even with a matching digest', async (uuid, path) => {
    const { manifest, bytes } = releaseFixture(uuid)
    manifest.assets[0]!.path = path
    const app = createLarkApplication({ readAsset: async key => key === 'manifest.json' ? JSON.stringify(manifest) : bytes })
    await expect(app.snapshot()).rejects.toThrow('Lark 接口标识必须与业务文件名一致')
  })

  it('requires the same path convention for protocol and JSON routes', async () => {
    const { manifest, bytes } = releaseFixture()
    Object.assign(manifest.http[0]!, { transport: 'protocol', protocolPolicy: 'auth.sso.oidc', path: '/api/lark/other' })
    const app = createLarkApplication({ readAsset: async key => key === 'manifest.json' ? JSON.stringify(manifest) : bytes })
    await expect(app.snapshot()).rejects.toThrow('Lark 路径与接口标识不一致')
  })

  it('pins each HTTP route to its own named Git asset', async () => {
    const manifest: import('mokelay-server-core/utils/application-release').ApplicationRelease =
      JSON.parse(await readFile('server/assets/lark/manifest.json', 'utf8'))
    const assets = manifest.assets.filter(asset => asset.kind === 'endpoint')
    const routes = new Map(manifest.http.map(entry => [entry.uuid, entry]))
    expect(routes.size).toBe(manifest.http.length)
    expect(assets.length).toBe(routes.size)
    for (const asset of assets) {
      const id = asset.uuid!
      expect(id).toMatch(/^[a-z][a-z0-9_]*$/)
      expect(asset.path).toBe(`apis/${id}.json`)
      const bytes = await readFile(resolve('server/assets/lark', asset.path))
      expect(assetDigest(bytes)).toBe(asset.sha256)
      const endpoint = JSON.parse(bytes.toString())
      expect(endpoint.uuid).toBe(id)
      expect(routes.get(id)).toMatchObject({ module: endpoint.module, method: endpoint.method, path: `/api/lark/${id}` })
    }
  })

  it('advertises complete configured login paths from the pinned release and removes partial rollback paths', async () => {
    const manifest = JSON.parse(await readFile('server/assets/lark/manifest.json', 'utf8'))
    const configured = ['phone_otp', 'email_otp', 'password', 'qr', 'sso']
    expect(larkPublishedAuthMethods(manifest, configured)).toEqual(configured)
    expect(larkPublishedAuthMethods(manifest, ['password'])).toEqual(['password'])
    const rolledBack = structuredClone(manifest)
    rolledBack.http = rolledBack.http.filter((entry: any) => !['AUTH_PASSWORD_VERIFY', 'QR_CONSUME', 'SSO_OIDC_CALLBACK'].includes(entry.origin.operationId))
    expect(larkPublishedAuthMethods(rolledBack, configured)).toEqual(['phone_otp', 'email_otp'])
    rolledBack.assets = rolledBack.assets.filter((asset: any) => asset.path !== 'jobs/auth.delivery.json')
    expect(larkPublishedAuthMethods(rolledBack, configured)).toEqual([])
    const incomplete = structuredClone(manifest)
    incomplete.http = incomplete.http.filter((entry: any) => entry.origin.operationId !== 'AUTH_COMPLETE')
    expect(larkPublishedAuthMethods(incomplete, configured)).toEqual([])
    expect(larkPublishedAuthMethods(manifest, configured)).toEqual(configured)
  })

  it('keeps host capabilities immutable and scoped to one execution, including child contexts', () => {
    const resolve = createLarkApplication().runtime.resolveCapabilities!
    const context = createExecutionContext({entrypoint:'http'})
    const initial = resolve('auth', context)
    expect(resolve('auth',context)).toBe(initial)
    expect(Object.isFrozen(initial.datasources.Lark!.write)).toBe(true)
    expect(resolve('auth',createExecutionContext({...context}))).not.toBe(initial)
    expect(resolve('contacts',context)).not.toBe(initial)
    const child = createExecutionContext({...context,databaseScope:{authFlow:'pre_auth'}})
    expect(resolve('auth',child)).not.toBe(initial)
  })

  it('withdraws a cached release immediately and refuses version ID reuse', async () => {
    const { manifest, bytes } = releaseFixture()
    const app = createLarkApplication({ readAsset: async path => path === 'manifest.json'
      ? JSON.stringify(manifest) : bytes })
    const first = await app.snapshot()
    manifest.status = 'withdrawn'
    await expect(app.snapshot()).rejects.toThrow('撤回')
    manifest.status = 'published'
    manifest.http[0].auth = 'session'
    await expect(app.snapshot()).rejects.toThrow('releaseId')
    expect(first.manifest.http[0]!.auth).toBe('public')
  }, 30_000)

  it('rechecks every byte of a mutable manifest buffer without sharing a caller-owned view', async () => {
    const {manifest, bytes} = releaseFixture()
    const buffer = Buffer.from(JSON.stringify(manifest))
    let reads = 0
    const app = createLarkApplication({readAsset: async path => {
      if (path !== 'manifest.json') return bytes
      reads++
      return buffer
    }})
    const initial = await app.snapshot()
    initial.manifest.http.splice(0)
    expect(await app.snapshot()).toBe(initial)
    expect(initial.manifest.http).toHaveLength(1)
    const offset = buffer.indexOf('published')
    expect(offset).toBeGreaterThan(0)
    buffer.write('withdrawn', offset)
    await expect(app.snapshot()).rejects.toThrow('撤回')
    expect(reads).toBe(3)
  })

  it('pins the snapshot selected before a concurrent release switch', async () => {
    const { manifest: original, bytes } = releaseFixture()
    let releaseId = 'first'
    let resume!: () => void
    let waiting!: () => void
    const started = new Promise<void>(done => { waiting = done })
    const gate = new Promise<void>(done => { resume = done })
    let reads = 0
    const app = createLarkApplication({ readAsset: async path => {
      if (path === 'manifest.json') return JSON.stringify({ ...original, releaseId })
      if (++reads === 1) { waiting(); await gate }
      return bytes
    } })
    const first = app.snapshot()
    await started
    releaseId = 'second'
    const second = await app.snapshot()
    resume()
    expect((await first).releaseId).toBe('first')
    expect(second.releaseId).toBe('second')
  }, 30_000)
})

it('delivers only the committed conversation key to live peers on the same host', () => {
  const host = {}, cancel = new AbortController(), received:string[] = []
  onMessengerCommit(host,cancel.signal,()=>{ throw new Error('closing peer') })
  onMessengerCommit(host,cancel.signal,key=>received.push(key))
  wakeMessenger({}, {conversation_id:'foreign'})
  wakeMessenger(host, {message:'uncommitted'})
  wakeMessenger(host, {conversation_id:'visible',message:'private'})
  cancel.abort()
  wakeMessenger(host, {conversation_id:'closed'})
  expect(received).toEqual(['visible'])
})

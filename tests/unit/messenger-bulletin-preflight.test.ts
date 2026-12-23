import { expect, it } from 'vitest'
import { createExecutionContext } from 'mokelay-server-core/utils/execution-context'
import { createLarkApplication, larkCapabilities } from '../../server/utils/lark/application'
import { isMessengerBulletinEntry } from '../../server/utils/lark/messenger-bulletin-runtime'
import { augmentMessengerBulletinCapabilities } from '../../server/utils/lark/messenger-bulletin-runtime'
import { messengerBulletinRelease } from '../helpers/messenger-bulletin-release'

it('compiles the full Messenger Bulletin candidate including all nested grants and scope proofs', async () => {
  const { readAsset, manifest } = await messengerBulletinRelease()
  const entries = manifest.http.filter(isMessengerBulletinEntry)
  expect(entries).toHaveLength(3)
  for (const e of entries) {
    expect(isMessengerBulletinEntry({...e, method:e.method==='GET' ? 'POST' : 'GET'})).toBe(false)
    expect(isMessengerBulletinEntry({...e, origin:{...e.origin,operationId:'groupCreate'}})).toBe(false)
    expect(isMessengerBulletinEntry({...e, credentialKinds:[]})).toBe(false)
    expect(isMessengerBulletinEntry({...e, auth:'public'})).toBe(false)
  }
  const app = createLarkApplication({readAsset})
  expect(await app.snapshot()).toBeDefined()
}, 30000)

it('limits bulletin writes to the authenticated web actor and excludes workers, pre-auth and service entries', () => {
  const base = { blocks:[], modules:[], datasources:{ Lark:{read:[], write:[]} } }
  for (const context of [
    createExecutionContext({entrypoint:'http', databaseScope:{authFlow:'pre_auth'}}),
    createExecutionContext({entrypoint:'websocket', principal:{tenantId:'2',memberId:'5'}}),
    createExecutionContext({entrypoint:'worker',databaseScope:{worker:true}})
  ]) expect(augmentMessengerBulletinCapabilities('messenger', base, context)).toBe(base)
  const actor = createExecutionContext({entrypoint:'http',principal:{tenantId:'2',memberId:'5'}})
  const policy = larkCapabilities('messenger',actor)
  expect(policy.datasources.Lark?.write).toContain('feishu_admin.msg_announcement')
  expect(augmentMessengerBulletinCapabilities('organization',base,actor)).toBe(base)
})


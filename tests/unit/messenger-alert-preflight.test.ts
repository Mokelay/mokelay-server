import { expect, it } from 'vitest'
import { createExecutionContext } from 'mokelay-server-core/utils/execution-context'
import { createLarkApplication, larkCapabilities } from '../../server/utils/lark/application'
import { isMessengerAlertEntry } from '../../server/utils/lark/messenger-alert-entry'
import { augmentMessengerAlertCapabilities } from '../../server/utils/lark/messenger-alert-capabilities'
import { messengerAlertRelease } from '../helpers/messenger-alert-release'

it('compiles the full Messenger Alert candidate including all nested grants and scope proofs', async () => {
  const { readAsset, manifest } = await messengerAlertRelease()
  const entries = manifest.http.filter(isMessengerAlertEntry)
  expect(entries).toHaveLength(4)
  for (const e of entries) {
    expect(isMessengerAlertEntry({...e, method:e.method==='GET' ? 'POST' : 'GET'})).toBe(false)
    expect(isMessengerAlertEntry({...e, origin:{...e.origin,operationId:'groupCreate'}})).toBe(false)
    expect(isMessengerAlertEntry({...e, credentialKinds:[]})).toBe(false)
    expect(isMessengerAlertEntry({...e, auth:'public'})).toBe(false)
  }
  const app = createLarkApplication({readAsset})
  expect(await app.snapshot()).toBeDefined()
}, 30000)

it('limits alert writes to the authenticated web actor and excludes workers, pre-auth and service entries', () => {
  const base = { blocks:[], modules:[], datasources:{ Lark:{read:[], write:[]} } }
  for (const context of [
    createExecutionContext({entrypoint:'http', databaseScope:{authFlow:'pre_auth'}}),
    createExecutionContext({entrypoint:'websocket', principal:{tenantId:'2',memberId:'5'}}),
    createExecutionContext({entrypoint:'worker',databaseScope:{worker:true}})
  ]) expect(augmentMessengerAlertCapabilities('messenger', base, context)).toBe(base)
  const actor = createExecutionContext({entrypoint:'http',principal:{tenantId:'2',memberId:'5'}})
  const policy = larkCapabilities('messenger',actor)
  expect(policy.datasources.Lark?.write).toContain('feishu_admin.msg_notification')
  expect(policy.datasources.Lark?.write).toContain('feishu_admin.msg_urgent')
  expect(augmentMessengerAlertCapabilities('organization',base,actor)).toBe(base)
})

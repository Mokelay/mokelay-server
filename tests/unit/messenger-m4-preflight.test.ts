import { expect, it } from 'vitest'
import { createExecutionContext } from 'mokelay-server-core/utils/execution-context'
import { createLarkApplication, larkCapabilities } from '../../server/utils/lark/application'
import { isMessengerM4SessionEntry } from '../../server/utils/lark/messenger-m4-entry'
import { augmentMessengerM4Capabilities } from '../../server/utils/lark/messenger-m4-capabilities'
import { messengerM4Release } from '../helpers/messenger-m4-release'

it('compiles the full Messenger M4 candidate including all nested grants and scope proofs', async () => {
  const { readAsset, manifest } = await messengerM4Release()
  const entries = manifest.http.filter(isMessengerM4SessionEntry)
  expect(entries).toHaveLength(14)
  for (const e of entries) {
    expect(isMessengerM4SessionEntry({...e, method:e.method==='GET' ? 'POST' : 'GET'})).toBe(false)
    expect(isMessengerM4SessionEntry({...e, origin:{...e.origin,operationId:'groupCreate'}})).toBe(false)
    expect(isMessengerM4SessionEntry({...e, credentialKinds:[]})).toBe(false)
    expect(isMessengerM4SessionEntry({...e, auth:'public'})).toBe(false)
  }
  const app = createLarkApplication({readAsset})
  expect(await app.snapshot()).toBeDefined()
}, 30000)

it('limits the private event proof to the owner projection and excludes workers, pre-auth and service entries', () => {
  const base = { blocks:[], modules:[], datasources:{ Lark:{read:[], write:[]} } }
  for (const context of [
    createExecutionContext({entrypoint:'http', databaseScope:{authFlow:'pre_auth'}}),
    createExecutionContext({entrypoint:'websocket', principal:{tenantId:'2',memberId:'5'}}),
    createExecutionContext({entrypoint:'worker',databaseScope:{worker:true}})
  ]) expect(augmentMessengerM4Capabilities('messenger', base, context)).toBe(base)
  const actor = createExecutionContext({entrypoint:'http',principal:{tenantId:'2',memberId:'5'}})
  const policy = larkCapabilities('messenger',actor)
  expect(policy.writeScopes?.messenger__private_event_owner?.fragments).toEqual(['messenger__append_event'])
  expect(policy.writeScopes?.messenger__private_event_owner?.datasources.Lark?.write)
    .toEqual(['feishu_admin.msg_conversation','feishu_admin.msg_event'])
  expect(augmentMessengerM4Capabilities('organization',base,actor)).toBe(base)
})

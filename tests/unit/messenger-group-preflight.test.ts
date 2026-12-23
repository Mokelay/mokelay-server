import { expect, it } from 'vitest'
import { createExecutionContext } from 'mokelay-server-core/utils/execution-context'
import { createLarkApplication, larkCapabilities } from '../../server/utils/lark/application'
import { isMessengerGroupEntry } from '../../server/utils/lark/messenger-group-entry'
import { augmentMessengerGroupCapabilities } from '../../server/utils/lark/messenger-group-capabilities'
import { messengerGroupRelease } from '../helpers/messenger-group-release'

it('compiles the full Messenger Group candidate including all nested grants and scope proofs', async () => {
  const { readAsset, manifest } = await messengerGroupRelease()
  const entries = manifest.http.filter(isMessengerGroupEntry)
  expect(entries).toHaveLength(13)
  for (const e of entries) {
    expect(isMessengerGroupEntry({...e, method:e.method==='GET' ? 'POST' : 'GET'})).toBe(false)
    expect(isMessengerGroupEntry({...e, origin:{...e.origin,operationId:'groupCreate'}})).toBe(false)
    expect(isMessengerGroupEntry({...e, credentialKinds:[]})).toBe(false)
    expect(isMessengerGroupEntry({...e, auth:'public'})).toBe(false)
  }
  const app = createLarkApplication({readAsset})
  expect(await app.snapshot()).toBeDefined()
}, 30000)

it('limits group writes to the authenticated web actor and excludes workers, pre-auth and service entries', () => {
  const base = { blocks:[], modules:[], datasources:{ Lark:{read:[], write:[]} } }
  for (const context of [
    createExecutionContext({entrypoint:'http', databaseScope:{authFlow:'pre_auth'}}),
    createExecutionContext({entrypoint:'websocket', principal:{tenantId:'2',memberId:'5'}}),
    createExecutionContext({entrypoint:'worker',databaseScope:{worker:true}})
  ]) expect(augmentMessengerGroupCapabilities('messenger', base, context)).toBe(base)
  const actor = createExecutionContext({entrypoint:'http',principal:{tenantId:'2',memberId:'5'}})
  const policy = larkCapabilities('messenger',actor)
  expect(policy.datasources.Lark?.write).toContain('feishu_admin.msg_join_request')
  expect(policy.datasources.Lark?.write).toContain('feishu_admin.msg_invite')
  expect(augmentMessengerGroupCapabilities('organization',base,actor)).toBe(base)
})

it('separates invitation routing and MAC keys by purpose, graph location and authenticated transport',async()=>{
  const { resolveMessengerGroupCredential:resolve }=await import('../../server/utils/lark/messenger-group-credential')
  const prior=process.env.LARK_MESSENGER_INVITE_KEY_B64
  const ctx=createExecutionContext({entrypoint:'http',principal:{tenantId:'1',memberId:'2',accountId:'3',sessionId:'4',credentialKind:'cookie'}})
  const seal={apiUuid:'messenger__invite_create',blockUuid:'seal'}
  const open={apiUuid:'messenger__invite_proof',blockUuid:'open'}
  const mac={apiUuid:'messenger__join_apply',blockUuid:'mac'}
  const route='lark.messenger.invite.routing', lookup='lark.messenger.invite.lookup'
  try {
    process.env.LARK_MESSENGER_INVITE_KEY_B64=Buffer.alloc(32,8).toString('base64')
    const first=await resolve(route,'encrypt','messenger',ctx,seal)
    expect(await resolve(route,'decrypt','messenger',ctx,open)).toEqual(first)
    expect(await resolve(lookup,'hmac','messenger',ctx,mac)).not.toEqual(first)
    for(const call of [
      resolve(route,'encrypt','messenger',ctx,open),
      resolve(route,'decrypt','messenger',ctx,seal),
      resolve(lookup,'hmac','messenger',ctx,{...mac,apiUuid:'messenger__member_list'}),
      resolve(route,'decrypt','auth',ctx,open),
      resolve(route,'decrypt','messenger',createExecutionContext({entrypoint:'websocket',principal:ctx.principal}),open),
      resolve(route,'decrypt','messenger',createExecutionContext({entrypoint:'http'}),open),
    ]) await expect(call).rejects.toMatchObject({data:{code:'RUNTIME_CAPABILITY_DENIED'}})
    delete process.env.LARK_MESSENGER_INVITE_KEY_B64
    await expect(resolve(route,'encrypt','messenger',ctx,seal)).rejects.toMatchObject({data:{code:'RUNTIME_CONTEXT_INVALID'}})
  } finally {
    if(prior===undefined) delete process.env.LARK_MESSENGER_INVITE_KEY_B64
    else process.env.LARK_MESSENGER_INVITE_KEY_B64=prior
  }
})


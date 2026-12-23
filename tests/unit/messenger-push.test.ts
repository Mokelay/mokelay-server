import { expect,it,vi } from 'vitest'
import { pushDelete, pushRegister, pushRelease } from '../helpers/messenger-push-release'
import { createLarkApplication } from '../../server/utils/lark/application'
import { isMessengerPushEntry,larkPushChannels,resolveMessengerPushCapabilities,resolveMessengerPushCredential,resolveMessengerPushTarget } from '../../server/utils/lark/messenger-push-runtime'
import { createExecutionContext } from 'mokelay-server-core/utils/execution-context'
import { randomBytes } from 'node:crypto'

it('preflights both native HTTP commands, tenant-routing and prepare/commit Job closures',async()=>{
  const r=await pushRelease(true)
  const commands = new Map([[pushRegister,'devicePushRegister'], [pushDelete,'devicePushDelete']])
  expect(r.manifest.http).toHaveLength(process.env.LARK_MESSENGER_RELEASE ? 497 : 2)
  const accepted = r.manifest.http.filter(isMessengerPushEntry)
  expect(accepted.map(e => e.uuid).sort()).toEqual([pushRegister,pushDelete].sort())
  for (const e of r.manifest.http) {
    expect(isMessengerPushEntry(e), e.origin.operationId).toBe(commands.has(e.uuid))
    if (!commands.has(e.uuid)) continue
    expect(e.origin.operationId).toBe(commands.get(e.uuid))
    expect(isMessengerPushEntry({...e,credentialKinds:['cookie']})).toBe(false)
    expect(isMessengerPushEntry({...e,origin:{...e.origin,operationId:'other'}})).toBe(false)
  }
  const snapshot=await createLarkApplication({readAsset:r.readAsset}).snapshot()
  const jobs = snapshot.jobDefinitions()
  if (!process.env.LARK_MESSENGER_RELEASE) expect(jobs).toHaveLength(2)
  const push = jobs.filter(j => j.kind.startsWith('messenger.push'))
  expect(push.map(j=>j.kind).sort()).toEqual(['messenger.push','messenger.push_dispatch'])
  expect(push.find(j=>j.kind==='messenger.push')).toMatchObject({
    module:'messenger',prepareFragmentUuid:'messenger__push_prepare',fragmentUuid:'messenger__push_commit',
  })
  expect(push.find(j=>j.kind==='messenger.push_dispatch')).toMatchObject({
    module:'messenger',fragmentUuid:'messenger__push_dispatch',
    tenantRouting:{policy:'messenger.push.recipient',fragmentUuid:'messenger__push_dispatch_route'},
  })
},30000)
it('HTTP actors cannot decrypt push credentials or call providers, and insecure production endpoints are disabled',async()=>{
  const ctx=createExecutionContext({entrypoint:'http',principal:{tenantId:'1',accountId:'2',memberId:'3',sessionId:'4',credentialKind:'bearer'}})
  vi.stubEnv('LARK_MESSENGER_PUSH_KEY_B64',randomBytes(32).toString('base64'))
  vi.stubEnv('LARK_PUSH_APNS_PRODUCTION_URL','http://127.0.0.1:8888/push')
  vi.stubEnv('LARK_PUSH_APNS_PRODUCTION_API_TOKEN',randomBytes(32).toString('base64url'))
  try {
    expect(larkPushChannels()).not.toContain('apns:production')
    expect(resolveMessengerPushCapabilities('messenger',ctx)).toBeUndefined()
    await expect(resolveMessengerPushCredential('lark.messenger.push.v1','decrypt','messenger',ctx,{apiUuid:'messenger__push_prepare',blockUuid:'open'})).rejects.toThrow()
    await expect(resolveMessengerPushTarget('lark.push:apns:production','messenger',ctx)).rejects.toThrow()
  } finally {vi.unstubAllEnvs()}
})

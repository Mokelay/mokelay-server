import { expect, it, vi } from 'vitest'
import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { compileJsonContract } from 'mokelay-server-core/utils/json-contract'
import { createExecutionContext } from 'mokelay-server-core/utils/execution-context'
import { createLarkApplication, resolveLarkCredential } from '../../server/utils/lark/application'
import { messengerTicketRelease } from '../helpers/messenger-ticket-release'
import { isMessengerM3SessionEntry } from '../../server/utils/lark/messenger-m3-entry'

it('preflights the authenticated release and pins the only reviewed route', async () => {
  const release = await messengerTicketRelease()
  const entry = release.manifest.http[0]!
  expect(isMessengerM3SessionEntry(entry)).toBe(true)
  for(const change of [{method:'GET' as const},{uuid:'spoof'},{auth:'browser' as const},{origin:{...entry.origin,operationId:'other'}}]) {
    expect(isMessengerM3SessionEntry({...entry,...change})).toBe(false)
  }
  const app = createLarkApplication({readAsset:release.readAsset})
  const snapshot = await app.snapshot()
  expect(snapshot.websocketDefinitions()[0]!.authenticateFragment).toBe('messenger__realtime_authenticate')
}, 30000)

it('compiles the 14 protocol schemas independently without an external reference loader', async () => {
  const ws = JSON.parse(await readFile('server/assets/lark/ws/messenger.json','utf8'))
  expect(new Set(ws.frames.map((f:{type:string})=>f.type)).size).toBe(14)
  for(const frame of ws.frames) {
    const validate = compileJsonContract(JSON.parse(await readFile('server/assets/lark/'+frame.contract,'utf8')))
    expect(validate({ type:frame.type, payload:{}, request_id:'bad-id' })).toBe(false)
  }
})

it('confines key material to reviewed issuer and authenticator nodes with cryptographic separation', async () => {
  vi.stubEnv('LARK_MESSENGER_TICKET_KEY_B64',randomBytes(32).toString('base64'))
  try {
    const http=createExecutionContext({entrypoint:'http',principal:{tenantId:'1',memberId:'2',accountId:'3',sessionId:'4',credentialKind:'cookie'}})
    const ws=createExecutionContext({entrypoint:'websocket'})
    const issuing={apiUuid:'messenger__realtime_ticket',blockUuid:'seal'}
    const consuming={apiUuid:'messenger__realtime_ticket_route',blockUuid:'open'}
    const key='lark.messenger.ticket.route',mac='lark.messenger.ticket.hash'
    const seal=await resolveLarkCredential(key,'encrypt','messenger',http,issuing)
    expect(await resolveLarkCredential(key,'decrypt','messenger',ws,consuming)).toEqual(seal)
    const hmac=await resolveLarkCredential(mac,'hmac','messenger',ws,{...consuming,blockUuid:'hash'})
    expect(hmac).not.toEqual(seal)
    expect(await resolveLarkCredential(mac,'hmac','messenger',http,{...issuing,blockUuid:'hash'})).toEqual(hmac)
    await expect(resolveLarkCredential(key,'decrypt','messenger',http,consuming)).rejects.toThrow()
    await expect(resolveLarkCredential(key,'encrypt','messenger',ws,issuing)).rejects.toThrow()
    await expect(resolveLarkCredential(key,'encrypt','auth',http,issuing)).rejects.toThrow()
    await expect(resolveLarkCredential(key,'encrypt','messenger',http,{...issuing,blockUuid:'other'})).rejects.toThrow()
    await expect(resolveLarkCredential(mac,'hmac','messenger',ws)).rejects.toThrow()
    await expect(resolveLarkCredential(mac,'hmac','messenger',{...ws,databaseScope:{authFlow:'pre_auth'}},{...consuming,blockUuid:'hash'})).rejects.toThrow()
  } finally {vi.unstubAllEnvs()}
})

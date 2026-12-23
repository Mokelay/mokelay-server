import type { ApplicationRelease } from 'mokelay-server-core/utils/application-release'

const entries = new Map([
  ['34ca088d-b50f-5ad9-b467-69b81fc2e96b', 'messageHide'],
  ['398de917-4dda-58b2-b281-cb1045b14ae9', 'reactionPut'],
  ['90ea3d91-9d8e-518d-b0ff-11554ee0b5ef', 'reactionDelete'],
  ['4cb35d73-ffcf-5a66-aeb5-6df1fa9f440c', 'threadFollow'],
  ['e2fe433b-1517-52d2-80dd-a5211bd811a0', 'pinList'],
  ['89ed216b-be6e-5fe3-8b60-f48b0fcbc7a1', 'pinPut'],
  ['cc4bf486-0047-57ad-a845-4669d0964061', 'pinDelete'],
  ['eb1e394d-e8f8-5b6a-841a-337e59e2800a', 'personalStateUpdate'],
  ['000c0852-4901-5f28-b164-40d2e8b8cbb0', 'markPut'],
  ['2c68a64a-4e33-52c9-8011-607d9ee334aa', 'markDelete'],
  ['9fa49c5a-70ad-5181-8dce-835a6513ecc4', 'labelList'],
  ['91836303-5fa9-5d01-bae8-39a3a52f4301', 'labelCreate'],
  ['b7fea5e2-998b-5146-aa6a-8f278d49edd6', 'labelDelete'],
  ['7dd02659-9ec9-5bb6-bfe3-ac6219785095', 'labelAssign'],
])

export function isMessengerM4SessionEntry(entry: ApplicationRelease['http'][number]): boolean {
  const name = entries.get(entry.uuid)
  const kinds = entry.credentialKinds ?? ['cookie']
  return !!name && name === entry.origin.operationId && entry.module === 'messenger'
    && entry.method === (name === 'labelList' || name === 'pinList' ? 'GET' : 'POST') && entry.path === '/api/lark/' + entry.uuid
    && entry.auth === 'session' && entry.transport === 'json' && !entry.routing && !entry.protocolPolicy
    && !entry.servicePolicy && !entry.staffPolicy && !entry.accountContext && kinds.length > 0
    && kinds.every(kind => kind === 'cookie' || kind === 'bearer')
}

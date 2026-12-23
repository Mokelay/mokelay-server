import type { ApplicationRelease } from 'mokelay-server-core/utils/application-release'

const entries = new Map([
  ['75652e9c-c229-5d62-8fce-05d87bffa162', 'inviteCreate'],
  ['30c08713-0f4e-5ed9-9a99-e8018d4baf4b', 'inviteRevoke'],
  ['8a2c7e9c-4b11-565c-8083-5be293cc0ce6', 'joinApply'],
  ['fa62fd5e-c768-59ed-9358-d762399105e2', 'joinDecide'],
  ['f9a80936-dd4f-5de0-9a50-405336673eda', 'groupSettingsGet'],
  ['e355f03e-224d-53f9-b8a3-89c4b7810f3e', 'groupSettingsUpdate'],
  ['9707b291-63b7-504c-9f26-c89c8cad841d', 'groupUpdate'],
  ['c7076e75-2706-5084-aad8-a5954b7353c7', 'memberRemove'],
  ['7b1ac68c-e96a-52dc-b38d-73dbd406344d', 'memberList'],
  ['cba69a7d-203d-5e36-b04b-9c4c31860bad', 'memberRoleUpdate'],
  ['2b662e76-fba9-59e2-a0ae-0a58302de15c', 'groupDissolve'],
  ['63dcc8c1-d531-5dd8-b881-b7efb24b4ba5', 'groupLeave'],
  ['25b986c8-7bd5-5ba3-9aa1-7a23124e8e64', 'ownerTransfer'],
])

export function isMessengerGroupEntry(entry: ApplicationRelease['http'][number]): boolean {
  const name = entries.get(entry.uuid)
  const kinds = entry.credentialKinds ?? ['cookie']
  return !!name && name === entry.origin.operationId && entry.module === 'messenger'
    && entry.method === (name === 'memberList' || name === 'groupSettingsGet' ? 'GET' : 'POST') && entry.path === '/api/lark/' + entry.uuid
    && entry.auth === 'session' && entry.transport === 'json' && !entry.routing && !entry.protocolPolicy
    && !entry.servicePolicy && !entry.staffPolicy && !entry.accountContext && kinds.length > 0
    && kinds.every(kind => kind === 'cookie' || kind === 'bearer')
}

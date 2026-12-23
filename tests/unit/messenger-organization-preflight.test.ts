import { expect, it } from 'vitest'
import { createLarkApplication } from '../../server/utils/lark/application'
import { isMessengerOrganizationEntry, resolveMessengerOrganizationCapabilities, assertMessengerOrganizationConfiguration } from '../../server/utils/lark/messenger-organization-runtime'
import { messengerOrganizationRelease, orgEntry } from '../helpers/messenger-organization-release'
import { createExecutionContext } from 'mokelay-server-core/utils/execution-context'

it('checks the signed organization service graph and rejects an alternate operation or path',async()=>{
  const {readAsset,manifest}=await messengerOrganizationRelease()
  expect(manifest.http.filter(isMessengerOrganizationEntry)).toHaveLength(1)
  expect(isMessengerOrganizationEntry({...orgEntry,path:'/api/lark/other'})).toBe(false)
  expect(isMessengerOrganizationEntry({...orgEntry,auth:'session'})).toBe(false)
  expect(isMessengerOrganizationEntry({...orgEntry,servicePolicy:'messenger.service.ingest'})).toBe(false)
  expect((await createLarkApplication({readAsset}).snapshot()).manifest.releaseId).toBe(manifest.releaseId)
},30000)
it('prohibits user sessions, signing key sharing and unregistered service identities',()=>{
  const context=createExecutionContext({entrypoint:'http',principal:{tenantId:'1',memberId:'2'}})
  expect(resolveMessengerOrganizationCapabilities('messenger',context)).toBeUndefined()
  expect(()=>assertMessengerOrganizationConfiguration({services:[],providers:{}})).toThrow()
  const service=createExecutionContext({entrypoint:'http',databaseScope:{service:'mtls'},
    service:{binding:'messenger.organization.sync',authentication:'mtls',id:'test',providers:[]}})
  expect(resolveMessengerOrganizationCapabilities('auth',service)?.datasources.Lark?.write).toEqual([])
  expect(resolveMessengerOrganizationCapabilities('files',service)?.blocks).toEqual([])
})

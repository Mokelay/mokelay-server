import { describe,expect,it } from 'vitest'
import { createExecutionContext,type CapabilityPolicy,type ExecutionContext } from 'mokelay-server-core/utils/execution-context'
import type { ApplicationRelease } from 'mokelay-server-core/utils/application-release'
import { augmentMessengerM1Capabilities } from '../../server/utils/lark/messenger-m1-capabilities'
import { isMessengerM1SessionEntry } from '../../server/utils/lark/messenger-m1-entry'
const base:CapabilityPolicy={blocks:['existing'],modules:['messenger','existing'],errors:{EXISTING:{message:'preserve',statusCode:409}},datasources:{Lark:{read:['feishu_admin.existing'],write:['feishu_admin.existing'],functions:['existing_read'],writeFunctions:['existing_write']}}}
const ordinary=createExecutionContext({entrypoint:'http',principal:{tenantId:'1',memberId:'2',sessionId:'3',credentialKind:'cookie'}})
it('merges ordinary Messenger capabilities immutably and keeps foreign writes limited to fixed scopes',()=>{
 const before=structuredClone(base),result=augmentMessengerM1Capabilities('messenger',base,ordinary)
 expect(base).toEqual(before);expect(result.blocks).toContain('existing');expect(result.modules).toContain('existing');expect(result.errors?.EXISTING).toEqual(base.errors?.EXISTING)
 expect(result.datasources.Lark?.write).toContain('feishu_admin.msg_group_origin');expect(result.datasources.Lark?.write).not.toContain('feishu_admin.tenant');expect(result.datasources.Lark?.write).not.toContain('feishu_admin.ct_pair');expect(result.datasources.Lark?.write).not.toContain('feishu_admin.member')
 expect(result.datasources.Lark?.writeFunctions).toEqual(['existing_write']);expect(result.writeScopes?.messenger__projection_subject?.datasources.Lark?.write).toEqual(['feishu_admin.msg_account_sync_state','feishu_admin.msg_account_event','feishu_admin.msg_account_conversation'])
 expect(result.writeScopes?.messenger__prospective_plan_subject?.fragments).toEqual(['organization__messenger_subject_tenant_state'])
 expect(result.writeScopes?.messenger__prospective_plan_subject?.blocks).toEqual(['read','assert'])
 expect(result.writeScopes?.messenger__prospective_plan_subject?.datasources.Lark?.write).toEqual(['feishu_admin.tenant'])
 expect(result.writeScopes?.messenger__initial_projection_scope).toMatchObject({partition:'tenant',fragments:['messenger__initial_projection_local']})
 expect(result.writeScopes?.messenger__initial_projection_scope?.datasources.Lark?.write).toEqual(['feishu_admin.msg_account_sync_state','feishu_admin.msg_account_event','feishu_admin.msg_account_conversation'])
 expect(result.readScopes?.messenger__prospective_plan_subject).toBeUndefined()
 expect(augmentMessengerM1Capabilities('contacts',base,ordinary)).toBe(base)
})
it('never grants ordinary business authority to Worker, mTLS, operator, staff, protocol or routing contexts',()=>{
 const contexts:ExecutionContext[]=[
 {...ordinary,entrypoint:'worker'}, {...ordinary,entrypoint:'websocket'}, {...ordinary,principal:undefined},
 {...ordinary,job:{publicId:'job',kind:'messenger.media',owner:'worker',token:'claim',attempt:1,phase:'commit'}},
 {...ordinary,service:{id:'media',authentication:'mtls',binding:'messenger.media.result',providers:[]}},
 {...ordinary,operator:{id:'maintenance',policy:'platform.jobs.retry'}},
 {...ordinary,staff:{issuer:'test',subject:'test',sessionId:'session',tokenId:'token',authTime:new Date().toISOString(),mfaAt:new Date().toISOString(),expiresAt:new Date(Date.now()+60000).toISOString(),scopes:[]}},
 {...ordinary,protocol:{binding:'files.download'}}, {...ordinary,databaseScope:{authFlow:'pre_auth'}},
 {...ordinary,databaseScope:{worker:true}}, {...ordinary,databaseScope:{service:'mtls'}}, {...ordinary,databaseScope:{staff:'workforce'}}, {...ordinary,databaseScope:{operator:'jobs'}},
 ]
 for(const context of contexts)expect(augmentMessengerM1Capabilities('messenger',base,context)).toBe(base)
 expect(augmentMessengerM1Capabilities('messenger',base,undefined)).toBe(base)
})
const entry:ApplicationRelease['http'][number]={uuid:'25e9ae27-2f3c-50e8-b4fe-b97b9cc4146f',module:'messenger',path:'/api/lark/25e9ae27-2f3c-50e8-b4fe-b97b9cc4146f',method:'GET',auth:'session',transport:'json',credentialKinds:['cookie','bearer'],origin:{operationId:'contextGet',method:'GET',path:'/api/messenger/v1/context'}}
it('ordinary public host admission pins UUID, operation, method and transport independently of service policy',()=>{
 expect(isMessengerM1SessionEntry(entry)).toBe(true)
 for(const patch of [{uuid:'other'}, {module:'files'}, {method:'POST'}, {path:entry.path+'/extra'}, {auth:'service'}, {transport:'protocol'}, {origin:{...entry.origin,operationId:'mediaResult'}}, {servicePolicy:'messenger.media.result'}, {protocolPolicy:'files.download'}, {staffPolicy:'staff'}, {routing:{fragmentUuid:'proof',params:{}}}, {accountContext:{}}, {credentialKinds:[]}, {credentialKinds:['staff']}])expect(isMessengerM1SessionEntry({...entry,...patch} as ApplicationRelease['http'][number])).toBe(false)
})

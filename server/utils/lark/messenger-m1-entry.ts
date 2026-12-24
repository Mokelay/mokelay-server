import type { ApplicationRelease } from 'mokelay-server-core/utils/application-release'
/** Explicitly reviewed ordinary HTTP entrances. Internal proof/Job fragments do
 * not become public merely because they belong to the Messenger module. */
const entries:Readonly<Record<string,{operationId:string,method:'GET'|'POST'}>>={
 'messenger_context_get':{operationId:'contextGet',method:'GET'},
 'messenger_conversation_get':{operationId:'conversationGet',method:'GET'},
 'messenger_conversation_list':{operationId:'conversationList',method:'GET'},
 'messenger_member_candidates':{operationId:'memberCandidates',method:'GET'},
 'messenger_external_candidates':{operationId:'externalCandidates',method:'GET'},
 'messenger_direct_create':{operationId:'directCreate',method:'POST'},
 'messenger_group_create':{operationId:'groupCreate',method:'POST'},
}
export function isMessengerM1SessionEntry(entry:ApplicationRelease['http'][number]):boolean{
 const known=entries[entry.uuid]
 return !!known&&entry.module==='messenger'&&entry.auth==='session'&&entry.transport==='json'
  &&entry.method===known.method&&entry.path==='/api/lark/'+entry.uuid&&entry.origin.operationId===known.operationId
  &&!entry.routing&&!entry.protocolPolicy&&!entry.servicePolicy&&!entry.staffPolicy&&!entry.accountContext
  &&(entry.credentialKinds??['cookie']).length>0&&(entry.credentialKinds??['cookie']).every(kind=>kind==='cookie'||kind==='bearer')
}

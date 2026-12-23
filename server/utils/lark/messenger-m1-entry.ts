import type { ApplicationRelease } from 'mokelay-server-core/utils/application-release'
/** Explicitly reviewed ordinary HTTP entrances. Internal proof/Job fragments do
 * not become public merely because they belong to the Messenger module. */
const entries:Readonly<Record<string,{operationId:string,method:'GET'|'POST'}>>={
 '25e9ae27-2f3c-50e8-b4fe-b97b9cc4146f':{operationId:'contextGet',method:'GET'},
 '77c98922-736d-5fd0-9e61-d0cf0c78fc1c':{operationId:'conversationGet',method:'GET'},
 '1e42df4b-2e7c-51c9-ab7b-a051970324c2':{operationId:'conversationList',method:'GET'},
 'c8fc9257-e590-5d88-a9cd-e25928a30203':{operationId:'memberCandidates',method:'GET'},
 'b709ff91-0f36-59ee-bad7-358c6b8d8a97':{operationId:'externalCandidates',method:'GET'},
 'a0079d85-6579-599a-94c2-c5621207d59d':{operationId:'directCreate',method:'POST'},
 'b57a5d4d-2962-59b8-a8d2-ed2fe94784c3':{operationId:'groupCreate',method:'POST'},
}
export function isMessengerM1SessionEntry(entry:ApplicationRelease['http'][number]):boolean{
 const known=entries[entry.uuid]
 return !!known&&entry.module==='messenger'&&entry.auth==='session'&&entry.transport==='json'
  &&entry.method===known.method&&entry.path==='/api/lark/'+entry.uuid&&entry.origin.operationId===known.operationId
  &&!entry.routing&&!entry.protocolPolicy&&!entry.servicePolicy&&!entry.staffPolicy&&!entry.accountContext
  &&(entry.credentialKinds??['cookie']).length>0&&(entry.credentialKinds??['cookie']).every(kind=>kind==='cookie'||kind==='bearer')
}

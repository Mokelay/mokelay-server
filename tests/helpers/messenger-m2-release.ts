import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { assetDigest, type ApplicationRelease } from 'mokelay-server-core/utils/application-release'
export const messengerM2Ids = {
 messageEdit:'25aa0114-8c18-57db-b5cd-bb64ebca8fa9',messageRecall:'b32137f7-3443-5477-aff5-1a3b11dcfbd7',messageList:'28d9d0d8-7a6a-50ed-98e9-c37e6b7f46c6',messageSend:'b418631b-aefe-529a-845d-ad3e41431137',
 contextGet:'25e9ae27-2f3c-50e8-b4fe-b97b9cc4146f',conversationGet:'77c98922-736d-5fd0-9e61-d0cf0c78fc1c',
 conversationList:'1e42df4b-2e7c-51c9-ab7b-a051970324c2',memberCandidates:'c8fc9257-e590-5d88-a9cd-e25928a30203',
 externalCandidates:'b709ff91-0f36-59ee-bad7-358c6b8d8a97',directCreate:'a0079d85-6579-599a-94c2-c5621207d59d',groupCreate:'b57a5d4d-2962-59b8-a8d2-ed2fe94784c3',
} as const
export const messengerM2ErrorMap = {"FILE_UNAVAILABLE":"NOT_FOUND","UNAUTHENTICATED": "SESSION_REVOKED", "SESSION_EXPIRED": "SESSION_REVOKED", "RESOURCE_NOT_FOUND": "NOT_FOUND", "PROCESSOR_VALIDATION_FAILED": "VALIDATION_FAILED", "INVALID_ARGUMENT": "VALIDATION_FAILED", "FRAGMENT_PARAMETER_MISSING": "VALIDATION_FAILED", "REQUEST_PARAMETER_MISSING": "VALIDATION_FAILED", "REQUEST_INVALID_BODY": "VALIDATION_FAILED", "BLOCK_DUPLICATE_RECORD": "VERSION_CONFLICT", "OPERATION_IN_PROGRESS": "IN_PROGRESS", "TENANT_FROZEN": "FORBIDDEN", "CURSOR_STALE": "CURSOR_INVALID"} as const
export type MessengerM2Operation = keyof typeof messengerM2Ids
const originPaths:Record<MessengerM2Operation,string>={messageEdit:'/api/messenger/v1/messages/{message_id}',messageRecall:'/api/messenger/v1/messages/{message_id}/recall',messageList:"/api/messenger/v1/conversations/{conversation_id}/messages",messageSend:"/api/messenger/v1/conversations/{conversation_id}/messages","contextGet": "/api/messenger/v1/context", "conversationGet": "/api/messenger/v1/conversations/{conversation_id}", "conversationList": "/api/messenger/v1/conversations", "memberCandidates": "/api/messenger/v1/directory/members", "externalCandidates": "/api/messenger/v1/directory/external", "directCreate": "/api/messenger/v1/conversations/direct", "groupCreate": "/api/messenger/v1/groups"}
const paths:Record<MessengerM2Operation,string>={messageEdit:'message_edit',messageRecall:'message_recall',messageList:'message_list',messageSend:'message_send',contextGet:'context_get',conversationGet:'conversation_get',conversationList:'conversation_list',memberCandidates:'member_candidates',externalCandidates:'external_candidates',directCreate:'direct_create',groupCreate:'group_create'}
/** A private dependency-closed candidate release. Default is promoted Git assets;
 * explicit /tmp override is development-only and never changes the active manifest. */
export async function messengerM2Release(){
 const root=resolve('server/assets/lark'),candidate=process.env.LARK_M2_CANDIDATE_ROOT?resolve(process.env.LARK_M2_CANDIDATE_ROOT):root
 const active=JSON.parse(await readFile(resolve(root,'manifest.json'),'utf8')) as ApplicationRelease
  if (process.env.LARK_MESSENGER_RELEASE) {
    if (active.releaseId !== process.env.LARK_MESSENGER_RELEASE) throw new Error('Messenger release ID mismatch')
    return { manifest:active, readAsset:(path:string)=>readFile(resolve(root,path),'utf8') }
  }
 const names=['auth.browser.identity','auth.session.route','auth.session.identity','auth.native.route','auth.native.identity']
 const internal=active.internal!.filter(e=>names.includes(e.name)),pending=[...Object.values(messengerM2Ids),...internal.map(e=>e.fragmentUuid)]
 const registered=new Map(active.assets.filter(a=>a.uuid).map(a=>[a.uuid!,a.path]));for(const[op,id]of Object.entries(messengerM2Ids))registered.set(id,'apis/messenger_'+paths[op as MessengerM2Operation]+'.json')
 const files:Record<string,string>={},definitions=new Map<string,any>()
 const asset=async(path:string)=>{try{return await readFile(resolve(candidate,path),'utf8')}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;return readFile(resolve(root,path),'utf8')}}
 function dependencies(value:unknown){if(!value||typeof value!=='object')return;for(const[k,v]of Object.entries(value)){if(k==='fragmentUuid'&&typeof v==='string')pending.push(v as any);else dependencies(v)}}
 while(pending.length){const id=pending.pop()!;if(definitions.has(id))continue;const path=registered.get(id)??'apis/fragment/'+id+'.json',text=await asset(path),definition=JSON.parse(text);if(definition.uuid!==id)throw new Error('Candidate identity mismatch');definitions.set(id,definition);registered.set(id,path);files[path]=text;dependencies(definition)}
 const assets=[...definitions].map(([uuid,value])=>({uuid,module:value.module,path:registered.get(uuid)!,kind:value.fragment?'fragment':'endpoint',sha256:assetDigest(files[registered.get(uuid)!]!)}))
 for(const contract of active.assets.filter(a=>a.kind==='contract')){const text=await asset(contract.path);files[contract.path]=text;assets.push({...contract,sha256:assetDigest(text)} as any)}
 const http=Object.entries(messengerM2Ids).map(([operationId,uuid])=>({uuid,module:'messenger',method:['directCreate','groupCreate','messageSend','messageEdit','messageRecall'].includes(operationId)?'POST':'GET',path:'/api/lark/'+uuid,transport:'json',auth:'session',credentialKinds:['cookie','bearer'],errorMap:messengerM2ErrorMap,origin:{operationId,method:operationId==='messageEdit'?'PATCH':['directCreate','groupCreate','messageSend','messageEdit','messageRecall'].includes(operationId)?'POST':'GET',path:originPaths[operationId as MessengerM2Operation]}}))
 const manifest={schemaVersion:1,application:'lark',releaseId:'messenger-m2-development',status:'published',http,internal,assets} as ApplicationRelease;files['manifest.json']=JSON.stringify(manifest)
 return{manifest,readAsset:async(path:string)=>{if(!Object.hasOwn(files,path))throw new Error('Unregistered candidate asset '+path);return files[path]!}}
}

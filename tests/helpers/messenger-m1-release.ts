import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { recordTestRelease } from './lark-evidence'
import { assetDigest, type ApplicationRelease } from 'mokelay-server-core/utils/application-release'
export const messengerM1Ids = {
 contextGet:'25e9ae27-2f3c-50e8-b4fe-b97b9cc4146f',conversationGet:'77c98922-736d-5fd0-9e61-d0cf0c78fc1c',
 conversationList:'1e42df4b-2e7c-51c9-ab7b-a051970324c2',memberCandidates:'c8fc9257-e590-5d88-a9cd-e25928a30203',
 externalCandidates:'b709ff91-0f36-59ee-bad7-358c6b8d8a97',directCreate:'a0079d85-6579-599a-94c2-c5621207d59d',groupCreate:'b57a5d4d-2962-59b8-a8d2-ed2fe94784c3',
} as const
export const messengerM1ErrorMap = {"UNAUTHENTICATED": "SESSION_REVOKED", "SESSION_EXPIRED": "SESSION_REVOKED", "RESOURCE_NOT_FOUND": "NOT_FOUND", "PROCESSOR_VALIDATION_FAILED": "VALIDATION_FAILED", "INVALID_ARGUMENT": "VALIDATION_FAILED", "FRAGMENT_PARAMETER_MISSING": "VALIDATION_FAILED", "REQUEST_PARAMETER_MISSING": "VALIDATION_FAILED", "REQUEST_INVALID_BODY": "VALIDATION_FAILED", "BLOCK_DUPLICATE_RECORD": "VERSION_CONFLICT", "OPERATION_IN_PROGRESS": "IN_PROGRESS", "TENANT_FROZEN": "FORBIDDEN", "CURSOR_STALE": "CURSOR_INVALID"} as const
export type MessengerM1Operation = keyof typeof messengerM1Ids
const originPaths:Record<MessengerM1Operation,string>={"contextGet": "/api/messenger/v1/context", "conversationGet": "/api/messenger/v1/conversations/{conversation_id}", "conversationList": "/api/messenger/v1/conversations", "memberCandidates": "/api/messenger/v1/directory/members", "externalCandidates": "/api/messenger/v1/directory/external", "directCreate": "/api/messenger/v1/conversations/direct", "groupCreate": "/api/messenger/v1/groups"}
const paths:Record<MessengerM1Operation,string>={contextGet:'context_get',conversationGet:'conversation_get',conversationList:'conversation_list',memberCandidates:'member_candidates',externalCandidates:'external_candidates',directCreate:'direct_create',groupCreate:'group_create'}
/** A private dependency-closed candidate release. Default is promoted Git assets;
 * explicit /tmp override is development-only and never changes the active manifest. */
export async function messengerM1Release(){
 const root=resolve('server/assets/lark'),candidate=process.env.LARK_M1_CANDIDATE_ROOT?resolve(process.env.LARK_M1_CANDIDATE_ROOT):root
 const bytes=await readFile(resolve(root,'manifest.json'),'utf8')
 const active=JSON.parse(bytes) as ApplicationRelease
  if (process.env.LARK_MESSENGER_RELEASE) {
    if (process.env.LARK_M1_CANDIDATE_ROOT) throw new Error('Cannot combine an M1 candidate with a published release')
    if (active.releaseId !== process.env.LARK_MESSENGER_RELEASE) throw new Error('Messenger release ID mismatch')
    recordTestRelease(active.releaseId,assetDigest(bytes))
    return { manifest:active, readAsset:(path:string)=>readFile(resolve(root,path),'utf8') }
  }
 const names=['auth.browser.identity','auth.session.route','auth.session.identity','auth.native.route','auth.native.identity']
 const internal=active.internal!.filter(e=>names.includes(e.name)),pending=[...Object.values(messengerM1Ids),...internal.map(e=>e.fragmentUuid)]
 const registered=new Map(active.assets.filter(a=>a.uuid).map(a=>[a.uuid!,a.path]));for(const[op,id]of Object.entries(messengerM1Ids))registered.set(id,'apis/messenger_'+paths[op as MessengerM1Operation]+'.json')
 const files:Record<string,string>={},definitions=new Map<string,any>()
 const asset=async(path:string)=>{try{return await readFile(resolve(candidate,path),'utf8')}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;return readFile(resolve(root,path),'utf8')}}
 function dependencies(value:unknown){if(!value||typeof value!=='object')return;for(const[k,v]of Object.entries(value)){if(k==='fragmentUuid'&&typeof v==='string')pending.push(v as any);else dependencies(v)}}
 while(pending.length){const id=pending.pop()!;if(definitions.has(id))continue;const path=registered.get(id)??'apis/fragment/'+id+'.json',text=await asset(path),definition=JSON.parse(text);if(definition.uuid!==id)throw new Error('Candidate identity mismatch');definitions.set(id,definition);registered.set(id,path);files[path]=text;dependencies(definition)}
 const assets=[...definitions].map(([uuid,value])=>({uuid,module:value.module,path:registered.get(uuid)!,kind:value.fragment?'fragment':'endpoint',sha256:assetDigest(files[registered.get(uuid)!]!)}))
 for(const contract of active.assets.filter(a=>a.kind==='contract')){const text=await asset(contract.path);files[contract.path]=text;assets.push({...contract,sha256:assetDigest(text)} as any)}
 const http=Object.entries(messengerM1Ids).map(([operationId,uuid])=>({uuid,module:'messenger',method:['directCreate','groupCreate'].includes(operationId)?'POST':'GET',path:'/api/lark/'+uuid,transport:'json',auth:'session',credentialKinds:['cookie','bearer'],errorMap:messengerM1ErrorMap,origin:{operationId,method:['directCreate','groupCreate'].includes(operationId)?'POST':'GET',path:originPaths[operationId as MessengerM1Operation]}}))
 const manifest={schemaVersion:1,application:'lark',releaseId:'messenger-m1-development',status:'published',http,internal,assets} as ApplicationRelease;files['manifest.json']=JSON.stringify(manifest)
 return{manifest,readAsset:async(path:string)=>{if(!Object.hasOwn(files,path))throw new Error('Unregistered candidate asset '+path);return files[path]!}}
}

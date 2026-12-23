import { createHash, createHmac } from 'node:crypto'
import { expect, it } from 'vitest'
import { createExecutionContext, type ExecutionContext } from 'mokelay-server-core/utils/execution-context'
import { canonicalJson } from 'mokelay-server-core/utils/processors/canonical_json'
import { createMessengerMediaAuthority } from '../../server/utils/lark/messenger-media-provider'
const configuration=()=>({url:'https://provider.invalid/media',token:'controlled-test-only-provider-token',storageProfile:'media',bucket:'private-files',timeoutMs:1000})
const authority=createMessengerMediaAuthority(new Uint8Array(32).fill(7),configuration)
const job={publicId:'10000000-0000-4000-8000-000000000001',token:'10000000-0000-4000-8000-000000000002',owner:'media-worker',kind:'messenger.media',phase:'prepare' as const,workerRole:'default',attempt:1}
const worker=createExecutionContext({entrypoint:'worker',releaseId:'media-release',principal:{tenantId:'1'},databaseScope:{worker:true},job})
const origin={apiUuid:'files__media_provider_grant',blockUuid:'proof'}
const body={source:{object_key:'lark/1/objects/10000000-0000-4000-8000-000000000010'},candidates:[{variant_kind:'mp4',object_key:'lark/1/objects/10000000-0000-4000-8000-000000000011'},{variant_kind:'poster',object_key:'lark/1/objects/10000000-0000-4000-8000-000000000012'}]}
function proof(context:ExecutionContext,report=false){const digest=createHash('sha256').update(canonicalJson(body),'utf8').digest(),key=authority.resolveCredential('lark.messenger.media.proof','hmac','files',context,origin),mac=createHmac('sha256',key).update(digest.toString('hex'),'utf8').digest('base64url');return{reference:'lark.media'+(report?'.report':'')+':1:'+digest.toString('base64url')+':'+mac,digest:digest.toString('hex')}}
it('pins canonical request digest and storage/job/lease headers from a fixed issuing node',async()=>{
 const p=proof(worker),target=await authority.resolveTarget(p.reference,'messenger',worker)
 expect(p.reference.length).toBeLessThanOrEqual(128)
 expect(target).toMatchObject({url:'https://provider.invalid/media',bodySha256:p.digest,method:'POST',headers:{'x-mokelay-job':job.publicId,'x-mokelay-lease':job.token,'x-mokelay-tenant':'1','x-mokelay-storage-bucket':'private-files','x-mokelay-request-sha256':p.digest}})
 for(const source of [undefined,{...origin,apiUuid:'other'}, {...origin,blockUuid:'other'}])expect(()=>authority.resolveCredential('lark.messenger.media.proof','hmac','files',worker,source)).toThrow()
 expect(()=>authority.resolveCredential('lark.messenger.media.proof','hmac','messenger',worker,origin)).toThrow()
})
it('rejects altered proof/owner and replay across trace/release/lease or incorrect phase',async()=>{
 const p=proof(worker)
 for(const context of [{...worker,traceId:'other'},{...worker,releaseId:'other'},{...worker,job:{...job,token:'20000000-0000-4000-8000-000000000002'}},{...worker,job:{...job,phase:'commit' as const}},{...worker,job:{...job,workerRole:'auth_retention'}},{...worker,principal:{tenantId:'1',memberId:'2'}},{...worker,databaseScope:{worker:true,subject:{tenantId:'1',memberId:'2'}}}])await expect(authority.resolveTarget(p.reference,'messenger',context)).rejects.toMatchObject({data:{code:'RUNTIME_CAPABILITY_DENIED'}})
 for(const reference of [p.reference.replace(':1:',':2:'),p.reference.slice(0,-1)+(p.reference.endsWith('A')?'B':'A'),p.reference.replace('lark.media:','lark.media.report:')])await expect(authority.resolveTarget(reference,'messenger',worker)).rejects.toMatchObject({data:{code:'RUNTIME_CAPABILITY_DENIED'}})
})
it('allows routed mTLS issuance followed by restored transport scope, without constructing a member principal',async()=>{
 const routed=createExecutionContext({entrypoint:'http',releaseId:'media-release',service:{id:'media-service',authentication:'mtls',binding:'messenger.media.result',providers:['media']},databaseScope:{service:'mtls',routingTenantId:'1'}})
 const p=proof(routed,true),restored=createExecutionContext({...routed,databaseScope:{service:'mtls'}})
 const target=await authority.resolveTarget(p.reference,'messenger',restored)
 expect(restored.principal).toBeUndefined()
 expect(target.headers).toMatchObject({'x-mokelay-profile':'media-report','x-mokelay-service-id':'media-service','x-mokelay-tenant':'1'})
 expect(()=>authority.resolveCredential('lark.messenger.media.proof','hmac','files',restored,origin)).toThrow()
 await expect(authority.resolveTarget(p.reference,'messenger',{...restored,service:{...restored.service!,id:'other-service'}})).rejects.toThrow()
})
it('rejects expired execution before signing or resolving provider coordinates',async()=>{
 const p=proof(worker),expired={...worker,deadline:Date.now()-1}
 expect(()=>authority.resolveCredential('lark.messenger.media.proof','hmac','files',expired,origin)).toThrow()
 await expect(authority.resolveTarget(p.reference,'messenger',expired)).rejects.toThrow()
})

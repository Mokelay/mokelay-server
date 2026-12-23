import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { getCookie, getHeader, readBody, sendStream, setResponseHeader, setResponseStatus, type H3Event } from 'h3'
import type { ApplicationRelease,ApplicationSnapshot } from 'mokelay-server-core/utils/application-release'
import { createExecutionContext, type CapabilityPolicy, type ExecutionContext } from 'mokelay-server-core/utils/execution-context'
import { executeApiJson, executeFragmentCommand } from 'mokelay-server-core/utils/orchestration'
import type { OrchestrationHandlerOptions } from 'mokelay-server-core/utils/orchestration-schema'
import { moduleError } from 'mokelay-server-core/utils/mokelay-error'
import { readS3ObjectStream } from 'mokelay-server-core/utils/s3-object-stream'
import { singleByteRange,binaryResponseHeaders } from '../binary-transport'
import { larkObjectStorageConfiguration } from './object-storage'
import { failLarkFileProtocol,fileErrors } from './file-errors'
import { checkedFileDownloadSelection } from './file-host'

type Entry=ApplicationRelease['http'][number]
const root='/api/docs/v1'
const resource=root+'/resources/{resource_id}/links'
const entries=[
 ['49073428-4462-5121-9bf0-00473ad74eae','docLinkCreate','POST','POST',resource],
 ['72f924d5-1f0c-528d-9c7b-dbcd76620351','docLinkRevoke','POST','DELETE',resource+'/{link_id}'],
 ['5278cf33-3d45-5a74-b282-3d38bcee12ac','docLinkExchange','POST','POST',root+'/link-sessions'],
 ['f4d4f271-bf11-52a7-a48f-ba7c2c25b67b','docPublicRead','GET','GET',root+'/public/resources/{resource_id}'],
 ['356552b5-678d-5d67-8c23-1ecc1e311bd1','docPublicImage','GET','GET',root+'/public/resources/{resource_id}/files/{binding_id}/image']
] as const
const registered=(e:Entry)=>e.module==='docs'&&!e.routing&&!e.staffPolicy&&!e.servicePolicy&&!e.accountContext&&e.path==='/api/lark/'+e.uuid
 &&entries.some(([uuid,op,verb,method,path])=>e.uuid===uuid&&e.origin.operationId===op&&e.method===verb&&e.origin.method===method&&e.origin.path===path)
export function isDocsLinkEntry(e:Entry){
 return registered(e)&&entries.slice(0,2).some(([uuid])=>e.uuid===uuid)&&e.transport==='json'&&!e.protocolPolicy
  &&e.auth==='session'&&e.credentialKinds?.length===1&&e.credentialKinds[0]==='cookie'
}
export function isDocsPublicEntry(e:Entry){
 return registered(e)&&entries.slice(2).some(([uuid])=>e.uuid===uuid)&&e.auth==='public'&&!e.credentialKinds
  &&(e.origin.operationId==='docPublicImage'?e.transport==='protocol'&&e.protocolPolicy==='docs.image':e.transport==='json'&&!e.protocolPolicy)
}
const errors={
 LINK_UNAVAILABLE:{statusCode:404,message:'共享链接不可用。'},
 LINK_SECRET_ALREADY_ISSUED:{statusCode:409,message:'请使用首次取得的链接，或撤销后重新创建。'},
 RATE_LIMITED:{statusCode:429,message:'尝试过于频繁，请稍后再试。',detailsSchema:{type:'object',required:['retry_at'],additionalProperties:false,properties:{retry_at:{type:'string',format:'date-time'}}}},
 FORBIDDEN:{statusCode:403,message:'当前操作未获授权。'},
 CSRF_INVALID:{statusCode:403,message:'请求来源验证失败。'},
 VERSION_CONFLICT:{statusCode:409,message:'目标版本不一致。'},
 VALIDATION:{statusCode:422,message:'请求参数无效。'}
}
const denied=():never=>{throw moduleError('LINK_UNAVAILABLE',errors.LINK_UNAVAILABLE)}
const deny:CapabilityPolicy={blocks:[],modules:[],datasources:{}}
const tables=(s:string)=>s.split(' ').filter(Boolean).map(k=>'feishu_admin.'+k)
function grant(blocks:string,modules:string,read='',write='',functions=''):CapabilityPolicy{
 return {blocks:blocks.split(' ').filter(Boolean),modules:modules.split(' ').filter(Boolean),errors,datasources:{Lark:{read:tables(read),write:tables(write),functions:tables(functions)}}}
}
export function resolveDocsLinkCapabilities(module:string,ctx?:ExecutionContext):CapabilityPolicy|undefined{
 if(!ctx||!['docs.route','docs.public','docs.image'].includes(ctx.protocol?.binding??''))return
 if(ctx.entrypoint!=='http'||ctx.staff||ctx.operator||ctx.job||ctx.service||ctx.databaseScope?.subject||ctx.databaseScope?.staff
    ||ctx.databaseScope?.operator||ctx.databaseScope?.service||ctx.databaseScope?.worker||ctx.databaseScope?.routingTenantId)return deny
 if(ctx.protocol?.binding==='docs.route'){
   if(ctx.principal||ctx.browser||ctx.databaseScope?.authFlow!=='pre_auth')return deny
   if(module==='organization')return grant('callDbFunction assert','','','','resolve_tenant_route')
   if(module==='docs')return grant('executeFragment assert','organization')
   return deny
 }
 if(!ctx.principal?.tenantId&&!(ctx.protocol?.binding==='docs.image'&&ctx.databaseScope?.authFlow==='pre_auth'))return deny
 if(ctx.principal?.memberId&&(!ctx.principal.sessionId||ctx.principal.credentialKind!=='cookie'||!ctx.browser))return deny
 const allowWrite=ctx.protocol?.binding==='docs.public'
 if(module==='docs')return grant('read executeFragment callDbFunction treeQuery assert'+(allowWrite?' setCookie secretCrypto randomId create':''),
   'docs organization files'+(allowWrite?' auth':''),'doc_link_session doc_share_link doc_resource doc_content doc_policy doc_file_binding doc_space',
   'doc_link_session doc_share_link doc_resource doc_content doc_policy doc_file_binding doc_space','current_database_time')
 if(module==='organization')return grant('read assert','','member tenant')
 if(module==='files')return grant('read assert','','stored_object file_reference managed_resource','stored_object file_reference managed_resource')
 if(module==='auth'&&allowWrite)return grant('read update assert upsert create callDbFunction executeFragment','auth','auth_rate_limit_bucket','auth_rate_limit_bucket','current_database_time')
 return deny
}
export function augmentDocsLinkCapabilities(module:string,base:CapabilityPolicy,ctx?:ExecutionContext):CapabilityPolicy{
 if(!ctx||ctx.staff||ctx.protocol||ctx.service||ctx.job||ctx.operator||ctx.databaseScope?.authFlow||ctx.databaseScope?.subject
  ||!(ctx.entrypoint==='internal'&&!ctx.principal||ctx.entrypoint==='http'&&ctx.principal?.credentialKind==='cookie'&&ctx.principal.memberId&&ctx.principal.sessionId))return base
 const internal=ctx.entrypoint==='internal'
 const extra=module==='docs'?grant('secretCrypto'+(internal?' treeQuery setCookie':''),'organization','doc_share_link doc_link_session','doc_share_link doc_link_session doc_resource doc_policy')
  :module==='organization'&&internal?grant('callDbFunction','','','','resolve_tenant_route'):undefined
 if(!extra)return module==='organization'?{...base,errors:{...base.errors,LINK_UNAVAILABLE:errors.LINK_UNAVAILABLE}}:base
 const db=base.datasources.Lark,delta=extra.datasources.Lark!
 const union=(a:readonly string[]=[],b:readonly string[]=[])=>[...new Set([...a,...b])]
 return {...base,errors:{...base.errors,...errors},blocks:union(base.blocks,extra.blocks),modules:union(base.modules,extra.modules),
  datasources:{...base.datasources,Lark:{...db,read:union(db?.read,delta.read),write:union(db?.write,delta.write),functions:union(db?.functions,delta.functions)}}}
}

const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const secret=/^[A-Za-z0-9_-]{43}$/
const hash=(s:string)=>createHash('sha256').update(s).digest('hex')
function uniqueCookie(event:H3Event,name:string){
 const parts=(getHeader(event,'cookie')??'').split(';').filter(x=>x.trim().startsWith(name+'='))
 return parts.length===1?getCookie(event,name):undefined
}
/** The optional account selector is not a credential. Only a verified account
 * cookie on a bound browser can redeem or consume a tenant-scoped session. */
async function account(event:H3Event,ctx:ExecutionContext,runtime:OrchestrationHandlerOptions){
 const selected=getHeader(event,'x-account-context')
 if(selected===undefined)return
 const browser=uniqueCookie(event,'__Host-auth_browser'),token=uniqueCookie(event,'__Host-auth_'+selected)
 if(!uuid.test(selected)||!browser||!secret.test(browser)||!token||!secret.test(token))return denied()
 if(event.method==='POST'){
   const csrf=getHeader(event,'x-csrf-token')??''
   const key=await runtime.resolveCredential!('lark.auth.csrf','verifyHmac','auth',ctx)
   const expected=createHmac('sha256',key).update('lark.auth.csrf.v1:'+browser).digest('base64url')
   if(!secret.test(csrf)||!timingSafeEqual(Buffer.from(expected),Buffer.from(csrf)))throw moduleError('CSRF_INVALID',errors.CSRF_INVALID)
 }
 const identify=await executeFragmentCommand({fragmentUuid:'auth__browser_identity',params:{bindingHash:hash(browser)}},{...runtime,context:ctx})
 const browserCtx=createExecutionContext({...ctx,browser:identify.data as {id:string,publicId:string}})
 const params={contextId:selected,tokenHash:hash(token)}
 const routed=await executeFragmentCommand({fragmentUuid:'auth__session_route',params},{...runtime,context:browserCtx})
 const routeCtx=createExecutionContext({...browserCtx,principal:routed.data as {tenantId:string}})
 const verified=await executeFragmentCommand({fragmentUuid:'auth__session_identity',params},{...runtime,context:routeCtx})
 return createExecutionContext({...browserCtx,principal:{...verified.data as NonNullable<ExecutionContext['principal']>,credentialKind:'cookie',clientKind:'web'}})
}

export async function handleDocsPublic(event:H3Event,entry:Entry,release:ApplicationSnapshot,runtime:OrchestrationHandlerOptions,traceId:string,origins:readonly string[]){
 const image=entry.protocolPolicy==='docs.image'
 let authorizedSize:number|undefined
 try{
   setResponseHeader(event,'Cache-Control','private, no-store')
   setResponseHeader(event,'Referrer-Policy','no-referrer')
   if(!isDocsPublicEntry(entry)||event.method!==entry.method||getHeader(event,'authorization')!==undefined)return denied()
   const origin=getHeader(event,'origin')
   if((origin!==undefined&&!origins.includes(origin))||getHeader(event,'sec-fetch-site')==='cross-site'||event.method==='POST'&&!origin)
     throw moduleError('CSRF_INVALID',errors.CSRF_INVALID)
   if(event.method==='POST'&&!/^application\/json(?:\s*;|$)/i.test(getHeader(event,'content-type')??''))return denied()
   const raw=event.method==='POST'?(await readBody(event))?.token:uniqueCookie(event,'__Host-doc_link')
   if(typeof raw!=='string'||raw.length!==80||!uuid.test(raw.slice(0,36))||raw[36]!=='.'||!secret.test(raw.slice(37)))return denied()
   const ip=event.node.req.socket.remoteAddress
   const ctx=createExecutionContext({traceId,entrypoint:'http',releaseId:release.releaseId,requestSource:ip?{ip}:undefined,
     deadline:Date.now()+30000,databaseScope:{authFlow:'pre_auth'}})
   const options={...runtime,loadApiJson:release.loadApiJson}
   const route=await executeFragmentCommand({fragmentUuid:'docs__link_route',params:{tenant_public_id:raw.slice(0,36)}},
     {...options,context:createExecutionContext({...ctx,protocol:{binding:'docs.route'}})})
   const tenantId=(route.data as {tenantId:string}).tenantId
   const selected=await account(event,ctx,options)
   if(selected&&selected.principal?.tenantId!==tenantId)return denied()
   const context=createExecutionContext({...ctx,databaseScope:undefined,principal:selected?.principal??{tenantId},browser:selected?.browser,
     protocol:{binding:image?'docs.image':'docs.public'}})
   const response=await executeApiJson(event,await release.loadApiJson(entry.uuid),{...options,context,
     publicConfig:{...options.publicConfig,...(event.method==='GET'?{larkDocsSessionDigest:hash(raw)}:{}),...(image?{larkFilesStorageBucket:larkObjectStorageConfiguration().bucket}:{})}})
   if(!image)return response
   if(!response||typeof response!=='object')return denied()
   const selection=checkedFileDownloadSelection(response.data)
   const {mime_type,object_key,sizeBytes,sha256,version_key}=selection
   const prefix='lark/'+tenantId+'/objects/'
   if(!object_key.startsWith(prefix)||!uuid.test(object_key.slice(prefix.length))||!['image/png','image/jpeg','image/webp'].includes(mime_type))return denied()
   authorizedSize=sizeBytes
   const range=singleByteRange(getHeader(event,'range'),sizeBytes)
   const stream=await readS3ObjectStream(larkObjectStorageConfiguration(),object_key,{sizeBytes,sha256,...(version_key?{versionKey:version_key}:{}),
     ...(range.status===206?{range:{start:range.start,end:range.end}}:{})},{signal:context.signal,timeoutMs:30000})
    .catch(()=>{throw moduleError('FILE_STORAGE_UNAVAILABLE',fileErrors.FILE_STORAGE_UNAVAILABLE)})
   setResponseStatus(event,range.status)
   for(const [k,v] of Object.entries(binaryResponseHeaders('image',mime_type,sizeBytes,range)))setResponseHeader(event,k,v)
   setResponseHeader(event,'Content-Type',mime_type)
   setResponseHeader(event,'Content-Disposition','inline')
   setResponseHeader(event,'X-Content-Type-Options','nosniff')
   return await sendStream(event,stream.body)
 }catch(error){
   if(image)return failLarkFileProtocol(event,error,authorizedSize,entry.errorMap)
   throw error
 }
}

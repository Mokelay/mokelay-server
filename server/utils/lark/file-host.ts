import { getHeader, sendStream, setResponseHeader, setResponseStatus, type H3Event } from 'h3'
import { createFileAccessAuthority } from './file-access'
import { createFileObjectOperations } from './file-storage'
import { larkObjectStorageConfiguration } from './object-storage'
import { createFileInspectionAuthority, createFileScannerTarget, createFileScanReportTarget, parseFileScannerConfiguration } from './file-scanner'
import { createMessengerMediaAuthority } from './messenger-media-provider'
import { binaryResponseHeaders, singleByteRange } from '../binary-transport'
import { checkJsonContract } from 'mokelay-server-core/utils/json-contract'
import { mokelayError,moduleError } from 'mokelay-server-core/utils/mokelay-error'
import { ObjectOperationError } from 'mokelay-server-core/utils/blocks/objectOperation'
import { fileErrors } from './file-errors'
import type { ExecutionContext } from 'mokelay-server-core/utils/execution-context'
import type { OrchestrationHandlerOptions } from 'mokelay-server-core/utils/orchestration-schema'

function accessKey() {
 const encoded=process.env.LARK_FILES_ACCESS_KEY_B64
 if(!encoded||!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded))throw mokelayError('RUNTIME_CONTEXT_INVALID','文件能力密钥尚未配置。',503)
 const bytes=Buffer.from(encoded,'base64')
 if(bytes.length!==32||bytes.toString('base64')!==encoded)throw mokelayError('RUNTIME_CONTEXT_INVALID','文件能力密钥格式无效。',503)
 return bytes
}
const scannerConfiguration=()=>parseFileScannerConfiguration(process.env.LARK_FILES_SCANNER_CONFIG)
const inspection=()=>createFileInspectionAuthority(accessKey(),scannerConfiguration)
const media=()=>createMessengerMediaAuthority(accessKey(),()=>parseFileScannerConfiguration(process.env.LARK_MESSENGER_MEDIA_CONFIG))
const operations=()=>createFileObjectOperations(createFileAccessAuthority(accessKey()),larkObjectStorageConfiguration)

/** Lazy host configuration keeps an unconfigured Files provider from changing
 * the authentication runtime. No storage credentials enter DSL variables. */
export const resolveLarkFileCredential:NonNullable<OrchestrationHandlerOptions['resolveCredential']>=async(reference,operation,module,context)=>
 reference==='lark.files.inspect'?inspection().resolveCredential(reference,operation,module,context)
 :createFileAccessAuthority(accessKey()).resolveCredential(reference,operation,module,context)
export const resolveLarkFileHttpTarget:NonNullable<OrchestrationHandlerOptions['resolveHttpTarget']>=async(reference,module,context)=>{
 if(reference==='lark.files.scan')return createFileScannerTarget(scannerConfiguration)(reference,module,context)
 if(reference==='lark.files.scanReport')return createFileScanReportTarget(scannerConfiguration)(reference,module,context)
 return inspection().resolveTarget(reference,module,context)
}
export const resolveLarkFileObjectMetadata:NonNullable<OrchestrationHandlerOptions['resolveObjectMetadata']>=async(...args)=>operations().resolveObjectMetadata(...args)
export const resolveLarkFileObjectWriter:NonNullable<OrchestrationHandlerOptions['resolveObjectWriter']>=async(...args)=>operations().resolveObjectWriter(...args)
export const resolveLarkMediaCredential:NonNullable<OrchestrationHandlerOptions['resolveCredential']>=async(...args)=>media().resolveCredential(...args)
export const resolveLarkMediaHttpTarget:NonNullable<OrchestrationHandlerOptions['resolveHttpTarget']>=async(...args)=>media().resolveTarget(...args)

const downloadSchema={type:'object',required:['provider_ref','object_key','version_key','sha256','bytes','mime_type','name'],additionalProperties:false,properties:{
 provider_ref:{type:'string',minLength:1,maxLength:128},object_key:{type:'string',minLength:1,maxLength:256},version_key:{type:['string','null'],minLength:1,maxLength:200},
 sha256:{type:'string',pattern:'^[a-f0-9]{64}$'},bytes:{type:'string',pattern:'^(0|[1-9][0-9]{0,18})$'},
 mime_type:{type:'string',minLength:3,maxLength:200},name:{type:'string',minLength:1,maxLength:255},
}}
type DownloadSelection={provider_ref:string,object_key:string,version_key:string|null,sha256:string,bytes:string,mime_type:string,name:string}
export function checkedFileDownloadSelection(value:unknown) {
 try{
  checkJsonContract(value,downloadSchema,'file.download')
  const data=value as DownloadSelection,bytes=BigInt(data.bytes)
  if(bytes>104857600n)throw new Error()
  return{...data,sizeBytes:Number(bytes)}
 }catch{throw mokelayError('RUNTIME_CONTEXT_INVALID','文件下载选择结果无效。',500)}
}
/** Result selection stays inside the host. Only the authorized bytes and safe
 * response headers cross the HTTP boundary, including for empty or Range reads. */
export async function sendLarkFileDownload(event:H3Event,selection:ReturnType<typeof checkedFileDownloadSelection>,context:ExecutionContext) {
 const range=singleByteRange(getHeader(event,'range'),selection.sizeBytes)
 const streamed=await operations().readStream(selection.provider_ref,selection.object_key,{sizeBytes:selection.sizeBytes,sha256:selection.sha256,
  ...(selection.version_key===null?{}:{versionKey:selection.version_key}),...(range.status===206?{range:{start:range.start,end:range.end}}:{})},context).catch(error=>{
   if(error instanceof ObjectOperationError)throw moduleError('FILE_STORAGE_UNAVAILABLE',fileErrors.FILE_STORAGE_UNAVAILABLE)
   throw error
  })
 setResponseStatus(event,range.status)
 for(const[key,value]of Object.entries(binaryResponseHeaders(selection.name,selection.mime_type,selection.sizeBytes,range)))setResponseHeader(event,key,value)
 return await sendStream(event,streamed.body)
}

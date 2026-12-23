import type { OrchestrationHandlerOptions } from 'mokelay-server-core/utils/orchestration-schema'
import type { ExecutionContext } from 'mokelay-server-core/utils/execution-context'
import { mokelayError } from 'mokelay-server-core/utils/mokelay-error'
import { s3ObjectMetadata,s3ObjectWriter,type PrivateS3Configuration } from 'mokelay-server-core/utils/s3-object-operations'
import { readS3ObjectStream,type ObjectStreamSelection } from 'mokelay-server-core/utils/s3-object-stream'
import type { createFileAccessAuthority } from './file-access'

type Authority=ReturnType<typeof createFileAccessAuthority>
const validVersion=(value:unknown)=>value===undefined||(typeof value==='string'&&value.length>0&&value.length<=200&&!/[\x00-\x1f\x7f]/.test(value))
/** Credentials and storage location come only from the host. A request-bound
 * DSL capability authorizes an exact key; neither query nor body selects a
 * provider, bucket, endpoint, secret or caller identity. */
export function createFileObjectOperations(authority:Authority,configuration:()=>PrivateS3Configuration) {
 const resolveObjectMetadata:NonNullable<OrchestrationHandlerOptions['resolveObjectMetadata']>=async(reference,objectKey,versionKey,module,context)=>{
  authority.verifyProviderRef(reference,objectKey,'head',module,context)
  if(!validVersion(versionKey))throw mokelayError('RUNTIME_CAPABILITY_DENIED','文件对象版本无效。',403)
  return s3ObjectMetadata(configuration(),objectKey,versionKey,10000)
 }
 const resolveObjectWriter:NonNullable<OrchestrationHandlerOptions['resolveObjectWriter']>=async(reference,objectKey,module,context)=>{
  // A retry of committed bytes consumes the original stream through putObject's
  // size and SHA-256 checks. Its isolated MAC cannot authorize an S3 write.
  if (reference.startsWith('lark.files.verify:')) {
   authority.verifyProviderRef(reference,objectKey,'verify',module,context)
   return { maxBytes:104857600,timeoutMs:60000,async write(body,_expected,signal) {
    await body.pipeTo(new WritableStream<Uint8Array>({ write() {} }),{signal})
    return { versionKey:null,etag:null }
   } }
  }
  authority.verifyProviderRef(reference,objectKey,'write',module,context)
  return s3ObjectWriter(configuration(),objectKey,104857600,60000)
 }
 async function readStream(reference:string,objectKey:string,selection:ObjectStreamSelection,context:ExecutionContext) {
  authority.verifyProviderRef(reference,objectKey,'read','files',context)
  if(context.protocol?.binding!=='files.download'||!validVersion(selection.versionKey))throw mokelayError('RUNTIME_CAPABILITY_DENIED','文件下载协议上下文无效。',403)
  // The transport deadline continues after the authorization transaction ends.
  const remaining=context.deadline===undefined?30000:Math.floor(context.deadline-Date.now())
  if(remaining<=0)throw mokelayError('RUNTIME_DEADLINE_EXCEEDED','文件下载执行期限已到。',408)
  return readS3ObjectStream(configuration(),objectKey,selection,{signal:context.signal,timeoutMs:Math.min(60000,remaining)})
 }
 return {resolveObjectMetadata,resolveObjectWriter,readStream}
}

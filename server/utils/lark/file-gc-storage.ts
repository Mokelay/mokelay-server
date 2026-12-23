import type { OrchestrationHandlerOptions } from 'mokelay-server-core/utils/orchestration-schema'
import { mokelayError } from 'mokelay-server-core/utils/mokelay-error'
import { createPrivateS3Client,safeS3ObjectError,s3ObjectRemover,type PrivateS3Configuration } from 'mokelay-server-core/utils/s3-object-operations'
import { DeleteObjectCommand,DeleteObjectsCommand,HeadObjectCommand,ListObjectVersionsCommand } from '@aws-sdk/client-s3'
import { ObjectOperationError } from 'mokelay-server-core/utils/blocks/objectOperation'

type GcConfiguration=PrivateS3Configuration&{versioning?:'unversioned'}
const unavailable=()=>new ObjectOperationError('OBJECT_UNAVAILABLE')
/** Unknown-version candidates require physical version cleanup. A plain DELETE
 * in a versioned bucket only creates another marker. Enumerate bounded pages,
 * delete only exact matching keys/versions, then verify the key is empty. A
 * truncated budget makes partial progress and fails for a later retry. */
function candidateRemover(configuration:GcConfiguration,key:string,timeoutMs:number){
 const config={...configuration}
 return{timeoutMs,remove:async(signal:AbortSignal)=>{
  const client=createPrivateS3Client(config)
  try{
   if(config.versioning==='unversioned'){
    const removed=await client.send(new DeleteObjectCommand({Bucket:config.bucket,Key:key}),{abortSignal:signal})
    if(removed.DeleteMarker===true)throw unavailable()
    try{await client.send(new HeadObjectCommand({Bucket:config.bucket,Key:key}),{abortSignal:signal})}
    catch(error){if(safeS3ObjectError(error).code==='OBJECT_NOT_FOUND')return;throw error}
    throw unavailable()
   }
   const versions:{Key:string,VersionId:string}[]=[],seen=new Set<string>();let keyMarker:string|undefined,versionMarker:string|undefined,truncated=false
   for(let page=0;page<10;page++){
    const result=await client.send(new ListObjectVersionsCommand({Bucket:config.bucket,Prefix:key,MaxKeys:100,...(keyMarker?{KeyMarker:keyMarker}:{}),...(versionMarker?{VersionIdMarker:versionMarker}:{})}),{abortSignal:signal})
    const rows=[...(result.Versions??[]),...(result.DeleteMarkers??[])]
    if(rows.length>100)throw unavailable()
    for(const row of rows){
     if(typeof row.Key!=='string'||!row.Key.startsWith(key)||row.Key.length>1024)throw unavailable()
     if(row.Key!==key)continue
     if(typeof row.VersionId!=='string'||!row.VersionId.length||row.VersionId.length>200||/[\x00-\x1f\x7f]/.test(row.VersionId))throw unavailable()
     if(seen.has(row.VersionId))throw unavailable();seen.add(row.VersionId);versions.push({Key:key,VersionId:row.VersionId})
    }
    truncated=result.IsTruncated===true
    if(!truncated)break
    if(typeof result.NextKeyMarker!=='string'||!result.NextKeyMarker.startsWith(key)||typeof result.NextVersionIdMarker!=='string'||!result.NextVersionIdMarker
     ||result.NextKeyMarker===keyMarker&&result.NextVersionIdMarker===versionMarker)throw unavailable()
    keyMarker=result.NextKeyMarker;versionMarker=result.NextVersionIdMarker
   }
   for(let i=0;i<versions.length;i+=100){
    const removed=await client.send(new DeleteObjectsCommand({Bucket:config.bucket,Delete:{Objects:versions.slice(i,i+100),Quiet:true}}),{abortSignal:signal})
    if(removed.Errors?.length)throw unavailable()
   }
   if(truncated)throw unavailable()
   const remaining=await client.send(new ListObjectVersionsCommand({Bucket:config.bucket,Prefix:key,MaxKeys:1}),{abortSignal:signal})
   if(remaining.IsTruncated||[...(remaining.Versions??[]),...(remaining.DeleteMarkers??[])].some(row=>row.Key===key))throw unavailable()
  // A listing failure, including 404/unsupported-version APIs, is not proof
  // that a candidate has no hidden versions. Never downgrade it to success.
  }catch(error){throw error instanceof ObjectOperationError?error:unavailable()}
  finally{client.destroy()}
 }}
}

/** GC is available only to a tenant-scoped default Worker in its preparation
 * phase. DSL supplies an immutable key selected by its fenced reserve/read
 * fragments; provider, bucket, endpoint and credentials remain host-owned.
 * The S3 adapter is idempotent for missing keys/versions. Client-side timeout
 * alone does not guarantee a remote PUT cannot arrive later. */
export function createFileGcObjectRemover(configuration:()=>GcConfiguration):NonNullable<OrchestrationHandlerOptions['resolveObjectRemover']>{
 return async(reference,objectKey,versionKey,module,context)=>{
  const tenant=context.principal?.tenantId,job=context.job,uuid='[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}'
  if(module!=='files'||context.entrypoint!=='worker'||!tenant||!/^[1-9][0-9]{0,18}$/.test(tenant)
   ||context.principal?.accountId||context.principal?.memberId||context.service||context.staff||context.operator||context.protocol
   ||context.databaseScope?.worker!==true||Object.keys(context.databaseScope).some(key=>key!=='worker')||job?.kind!=='files.gc'||job.phase!=='prepare'||job.workerRole!=='default'
   ||!new RegExp('^'+uuid+'$').test(job.publicId)||!new RegExp('^'+uuid+'$').test(job.token)||!job.owner
   ||!new RegExp('^lark/'+tenant+'/objects/'+uuid+'$').test(objectKey)
   ||(versionKey!==undefined&&(typeof versionKey!=='string'||versionKey.length<1||versionKey.length>200||/[\x00-\x1f\x7f]/.test(versionKey))))throw mokelayError('RUNTIME_CAPABILITY_DENIED','当前上下文无权回收该私有对象。',403)
  const config=configuration()
  if(reference!=='lark.files.gc:'+config.bucket)throw mokelayError('RUNTIME_CAPABILITY_DENIED','回收存储配置与对象登记不一致。',403)
  const remaining=context.deadline===undefined?10000:Math.floor(context.deadline-Date.now())
  if(remaining<=0)throw mokelayError('RUNTIME_DEADLINE_EXCEEDED','文件回收执行期限已到。',408)
  return versionKey===undefined?candidateRemover(config,objectKey,Math.min(10000,remaining)):s3ObjectRemover(config,objectKey,versionKey,Math.min(10000,remaining))
 }
}

import { it } from 'vitest'
import assert from 'node:assert/strict'
import { createHash,createHmac,randomBytes,randomUUID } from 'node:crypto'
import { createServer,type Server } from 'node:http'
import { createApp,defineEventHandler,sendStream,setResponseHeader,setResponseStatus,toNodeListener } from 'h3'
import type { ApplicationRelease } from 'mokelay-server-core/utils/application-release'
import type { BlockExecutorInput } from 'mokelay-server-core/utils/orchestration-schema'
import { createExecutionContext,type ExecutionContext } from 'mokelay-server-core/utils/execution-context'
import { executePutObjectBlock } from 'mokelay-server-core/utils/blocks/putObject'
import { executeHeadObjectBlock } from 'mokelay-server-core/utils/blocks/headObject'
import { createFileAccessAuthority } from '../../server/utils/lark/file-access'
import { createFileObjectOperations } from '../../server/utils/lark/file-storage'
import { prepareLarkFileProtocol } from '../../server/utils/lark/file-protocol'
import { singleByteRange,binaryResponseHeaders } from '../../server/utils/binary-transport'

it('streams immutable bytes through approved Core operations and real S3 SDK with exact whole and Range reads', async () => {

const servers:Server[]=[],cases:string[]=[],objects=new Map<string,{bytes:Buffer;version:string}>(),calls:string[]=[]
async function listen(server:Server){servers.push(server);await new Promise<void>((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',()=>{server.off('error',reject);resolve()})});return'http://127.0.0.1:'+(server.address() as {port:number}).port}
const sha=(bytes:Uint8Array)=>createHash('sha256').update(bytes).digest('hex')
const s3=createServer(async(req,res)=>{
 const url=new URL(req.url!,'http://controlled.invalid'),key=decodeURIComponent(url.pathname);calls.push(req.method!+' '+key)
 if(!req.headers.authorization?.startsWith('AWS4-HMAC-SHA256 ')){res.writeHead(403);res.end();return}
 if(req.method==='PUT'){
  if(req.headers['if-none-match']!=='*'){res.writeHead(400);res.end();return}
  if(objects.has(key)){res.writeHead(412);res.end();return}
  const chunks:Buffer[]=[];try{for await(const chunk of req)chunks.push(chunk)}catch{return}
  const bytes=Buffer.concat(chunks)
  if(bytes.length!==Number(req.headers['content-length'])||createHash('sha256').update(bytes).digest('base64')!==req.headers['x-amz-checksum-sha256']){res.writeHead(400,{'content-type':'application/xml'});res.end('<Error><Code>BadDigest</Code></Error>');return}
  const version='v-'+randomUUID();objects.set(key,{bytes,version});res.writeHead(200,{'x-amz-version-id':version,etag:'"exact"'});res.end();return
 }
 const value=objects.get(key),version=url.searchParams.get('versionId')
 if(!value||(version!==null&&value.version!==version)){res.writeHead(404);res.end();return}
 const range=singleByteRange(req.headers.range,value.bytes.length),bytes=value.bytes.subarray(range.start,range.end+1)
 res.writeHead(range.status,{'content-length':bytes.length,'content-type':'application/octet-stream','x-amz-version-id':value.version,etag:'"exact"',...(range.contentRange?{'content-range':range.contentRange}:{})})
 res.end(req.method==='HEAD'?undefined:bytes)
})
const endpoint=await listen(s3),authority=createFileAccessAuthority(randomBytes(32))
const operations=createFileObjectOperations(authority,()=>({endpoint,region:'test-region',bucket:'private-files',accessKeyId:'controlled-access',secretAccessKey:'controlled-secret'}))
const bytes=Buffer.from('\u0000Files真实传输\r\n😀'),id=randomUUID(),objectKey='lark/2/objects/'+randomUUID()
const entry=(kind:'upload'|'download')=>({module:'files',auth:'session',credentialKinds:['cookie','bearer'],transport:'protocol',protocolPolicy:'files.'+kind,
 uuid:kind==='upload'?'2a348009-3c1e-5526-b1ec-28e4133000b8':'1889a3c5-83e8-52a6-abea-48022886a100',
 path:'/api/lark/'+(kind==='upload'?'2a348009-3c1e-5526-b1ec-28e4133000b8':'1889a3c5-83e8-52a6-abea-48022886a100'),method:kind==='upload'?'PUT':'GET',
 origin:{operationId:kind==='upload'?'fileUploadContent':'fileObjectContent'}})as ApplicationRelease['http'][number]
const context=(binding?:string)=>createExecutionContext({entrypoint:'http',traceId:randomUUID(),releaseId:'staged-storage',principal:{tenantId:'1',memberId:'7',accountId:'8',authVersion:'9'},...(binding?{protocol:{binding}}:{})})
function proof(intent:'read'|'head'|'write',execution:ExecutionContext){
 const scoped=createExecutionContext({...execution,databaseScope:{subject:{tenantId:'2',memberId:'10'}}})
 const mac=createHmac('sha256',authority.resolveCredential('lark.files.'+intent,'hmac','files',scoped)).update(objectKey).digest('base64url')
 return'lark.files.'+intent+':2:10:'+mac
}
const unused=async():Promise<never>=>{throw new Error('Unexpected database/fragment effect')}
function block(functionName:string,inputs:Record<string,unknown>):BlockExecutorInput{return{inputs,block:{uuid:'operation',functionName,inputs,outputs:[],nextBlock:null},executeSql:unused,invokeFragment:unused,processValue:unused}}
let versionKey:string|undefined
const app=createApp();app.use(defineEventHandler(async event=>{
 const kind=event.method==='PUT'?'upload':'download',selected=entry(kind),execution=context(selected.protocolPolicy)
 const prepared=prepareLarkFileProtocol(event,selected,execution)
 if(kind==='upload'){
  const result=await executePutObjectBlock({...block('putObject',{providerRef:proof('write',execution),objectKey,sourceRef:'lark.files.upload.body',expectedBytes:bytes.length,expectedSha256:sha(bytes),maxBytes:104857600}),execution,
   resolveObjectWriter:(reference,key)=>operations.resolveObjectWriter(reference,key,'files',execution),resolveByteSource:reference=>prepared.resolveByteSource!(reference,'files',execution)})
  if(!result.errorCode)versionKey=result.versionKey as string
  return result
 }
 const range=singleByteRange(event.node.req.headers.range,bytes.length)
 const stream=await operations.readStream(proof('read',execution),objectKey,{sizeBytes:bytes.length,sha256:sha(bytes),versionKey,...(range.status===206?{range:{start:range.start,end:range.end}}:{})},execution)
 setResponseStatus(event,range.status)
 for(const[key,value]of Object.entries(binaryResponseHeaders('文件.html','text/html',bytes.length,range)))setResponseHeader(event,key,value)
 return sendStream(event,stream.body)
}))
const base=await listen(createServer(toNodeListener(app)))
try{
 const put=()=>fetch(base+entry('upload').path+'?upload_id='+id,{method:'PUT',headers:{'content-type':'application/octet-stream'},body:bytes})
 const uploaded=await(await put()).json()as Record<string,unknown>
 assert.equal(uploaded.errorCode,null);assert.equal(uploaded.sizeBytes,bytes.length);assert.equal(uploaded.sha256,sha(bytes));assert.equal(uploaded.versionKey,versionKey)
 assert.deepEqual(objects.get('/private-files/'+objectKey)!.bytes,bytes)
 cases.push('Actual raw HTTP → Core putObject → host capability → real S3 SDK stores exact bytes/SHA/version')
 const repeated=await(await put()).json()as Record<string,unknown>;assert.equal(repeated.errorCode,'OBJECT_CONFLICT');assert.equal(objects.size,1);assert.equal(objects.get('/private-files/'+objectKey)!.version,versionKey)
 cases.push('Conditional immutable write rejects overwriting the committed candidate')
 const headContext=context(),ref=proof('head',headContext)
 const metadata=await executeHeadObjectBlock({...block('headObject',{providerRef:ref,objectKey,versionKey}),execution:headContext,resolveObjectMetadata:(reference,key,version)=>operations.resolveObjectMetadata(reference,key,version,'files',headContext)})
 assert.equal(metadata.found,true);assert.equal(metadata.sizeBytes,bytes.length);assert.equal(metadata.versionKey,versionKey)
 const before=calls.length
 await assert.rejects(operations.resolveObjectMetadata(ref,objectKey,versionKey,'files',context()));assert.equal(calls.length,before)
 cases.push('HEAD observes the exact immutable version; a proof from another request reaches no provider')
 const url=base+entry('download').path+'?object_id='+id+'&resource_kind=organization_import&resource_id='+id
 for(const[header,expected,status]of[[undefined,bytes,200],['bytes=2-9',bytes.subarray(2,10),206],['bytes=-4',bytes.subarray(bytes.length-4),206]]as const){
  const response=await fetch(url,{headers:header?{range:header}:{}});assert.equal(response.status,status);assert.deepEqual(Buffer.from(await response.arrayBuffer()),expected)
  assert.match(response.headers.get('content-disposition')!,/^attachment;/);assert.equal(response.headers.get('x-content-type-options'),'nosniff');assert.equal(response.headers.get('location'),null)
 }
 cases.push('Actual same-origin 200/206 downloads preserve whole/range bytes and safe active-content headers')
}finally{for(const server of servers.reverse()){server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()))}}
}, 30000)

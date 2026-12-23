import { it } from 'vitest'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import { createApp,defineEventHandler,readBody,setResponseStatus,toNodeListener } from 'h3'
import type { ApplicationRelease } from 'mokelay-server-core/utils/application-release'
import { createExecutionContext } from 'mokelay-server-core/utils/execution-context'
import { larkFileProtocolPolicy,prepareLarkFileProtocol } from '../../server/utils/lark/file-protocol'

it('validates raw file bindings and preserves one-use HTTP bytes', async () => {
const upload={uuid:'2a348009-3c1e-5526-b1ec-28e4133000b8',method:'PUT',auth:'session',module:'files',transport:'protocol',protocolPolicy:'files.upload',credentialKinds:['cookie','bearer'],origin:{operationId:'fileUploadContent'}}
const download={...upload,uuid:'1889a3c5-83e8-52a6-abea-48022886a100',method:'GET',protocolPolicy:'files.download',origin:{operationId:'fileObjectContent'}}
const entry=(row:typeof upload)=>({...row,path:'/api/lark/'+row.uuid}) as ApplicationRelease['http'][number]
const cases:string[]=[],id=randomUUID(),bytes=Buffer.from('raw\u0000bytes\n中文😀')
for(const patch of[{method:'POST'},{auth:'public'},{module:'auth'},{uuid:randomUUID()},{protocolPolicy:'auth.sso.oidc'},{credentialKinds:['cookie']},{origin:{operationId:'fileUploadGet'}},{routing:{fragmentUuid:'forged',parameter:'tenant_id',location:'query'}}])assert.throws(()=>larkFileProtocolPolicy(entry({...upload,...patch} as typeof upload)))
cases.push('Release binding rejects changed operation, route, method, authentication and routing')
const app=createApp()
app.use(defineEventHandler(async event=>{
 const selected=(event.node.req.url??'').startsWith('/api/lark/'+upload.uuid)?entry(upload):entry(download)
 const context=createExecutionContext({traceId:randomUUID(),entrypoint:'http',releaseId:'staged',principal:{tenantId:'1',memberId:'2',accountId:'3',authVersion:'4'},protocol:{binding:selected.protocolPolicy!}})
 try{
  const prepared=prepareLarkFileProtocol(event,selected,context)
  if(!prepared.resolveByteSource)return {query:prepared.query}
  assert.deepEqual(await readBody(event),{})
  await assert.rejects(prepared.resolveByteSource('lark.files.upload.body','files',createExecutionContext({...context,traceId:randomUUID()})))
  await assert.rejects(prepared.resolveByteSource('lark.files.upload.body','contacts',context))
  const source=await prepared.resolveByteSource('lark.files.upload.body','files',context)
  const stream=await source.read(new AbortController().signal),reader=stream.getReader(),chunks:Uint8Array[]=[]
  while(true){const next=await reader.read();if(next.done)break;chunks.push(next.value)}reader.releaseLock()
  await assert.rejects(source.read(new AbortController().signal))
  return {query:prepared.query,body:Buffer.concat(chunks).toString('base64')}
 }catch(error){setResponseStatus(event,(error as {statusCode?:number}).statusCode??500);return{code:(error as {code?:string}).code??'REJECTED'}}
}))
const server=createServer(toNodeListener(app));await new Promise<void>((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',()=>{server.off('error',reject);resolve()})})
const base='http://127.0.0.1:'+(server.address() as {port:number}).port
try{
 for(const body of[bytes,Buffer.alloc(0)]){
  const response=await fetch(base+entry(upload).path+'?upload_id='+id,{method:'PUT',headers:{'content-type':'application/octet-stream'},body})
  assert.equal(response.status,200);assert.deepEqual(await response.json(),{query:{upload_id:id},body:body.toString('base64')})
 }
 cases.push('Actual HTTP PUT preserves all bytes and empty content across the H3 JSON body reader')
 for(const query of['upload_id='+id+'&upload_id='+id,'upload_id='+id+'&tenant_id=2','upload_id=%FF','upload_id=%ZZ','upload_id=','']){
  const response=await fetch(base+entry(upload).path+'?'+query,{method:'PUT',headers:{'content-type':'application/octet-stream'},body:bytes});assert.equal(response.status,400)
 }
 cases.push('Reject duplicate, forged, missing and malformed query values before consuming bytes')
 for(const headers of[{'content-type':'application/json'},{'content-type':'application/octet-stream','content-encoding':'gzip'}] as Record<string,string>[]){
  const response=await fetch(base+entry(upload).path+'?upload_id='+id,{method:'PUT',headers,body:bytes});assert.equal(response.status,415)
 }
 cases.push('Raw upload rejects JSON and compressed payloads')
 const query='?object_id='+id+'&resource_kind=organization_import&resource_id='+id
 const response=await fetch(base+entry(download).path+query);assert.equal(response.status,200);assert.deepEqual(await response.json(),{query:{object_id:id,resource_kind:'organization_import',resource_id:id}})
 for(const suffix of['?object_id='+id,query+'&resource_kind=doc',query.replace('organization_import','unknown')])assert.equal((await fetch(base+entry(download).path+suffix)).status,400)
 cases.push('Download requires an explicit typed resource binding')
}finally{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()))}
}, 30000)

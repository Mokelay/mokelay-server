import {randomUUID} from 'node:crypto'
import {createServer} from 'node:http'
import {beforeAll,vi} from 'vitest'
import {blobs,digest,listen} from './messenger-m2-storage'

/** Controlled provider. Accept only a leased worker with the registered bucket,
 * and resolve immutable source bytes from the same local S3 test process. */
export const converter:{mode:'reject'|'accept'|'malicious',requests:string[]}={mode:'accept',requests:[]}
beforeAll(async()=>{
 const url=await listen(createServer(async(req,res)=>{
  if(req.headers.authorization!=='Bearer isolated-converter-token'||!req.headers['x-mokelay-lease']||!req.headers['x-mokelay-job']||
      req.headers['x-mokelay-storage-bucket']!=='private-files'){res.writeHead(403).end('{}');return}
  let raw=''
  for await(const bytes of req)raw+=bytes
  const data=JSON.parse(raw)
  const job_id=data.job_id,kind=data.kind
  converter.requests.push(job_id)
  if(converter.mode==='reject'){res.writeHead(422).end('{}');return}
  const prefix='/private-files/lark/'+req.headers['x-mokelay-tenant']+'/objects/'
  const path='/private-files/'+(kind==='export'?data.object_key:data.source.object_key)
  if(!path.startsWith(prefix)){res.writeHead(403).end('{}');return}
  if(kind==='export'){
    const bytes=Buffer.from((converter.mode==='malicious'?'REJECT-ME':'')+data.document.blocks.map((x:any)=>x.text).join('\n'))
    const version=randomUUID()
    blobs.set(path,{bytes,version})
    res.writeHead(200).end(JSON.stringify({job_id,object_key:data.object_key,version_key:version,version_id:data.version_id,sha256:digest(bytes),bytes:bytes.length}))
    return
  }
  const input=blobs.get(path)
  if(!input||input.version!==data.source.version_key||digest(input.bytes)!==data.source.sha256){res.writeHead(422).end('{}');return}
  res.writeHead(200).end(JSON.stringify({job_id,sha256:digest(input.bytes),version_key:input.version,
    document:{schema_version:1,blocks:[{id:randomUUID(),type:'paragraph',text:input.bytes.toString('utf8')}]}}))
 }))
 vi.stubEnv('LARK_DOCS_CONVERTER_CONFIG',JSON.stringify({url,token:'isolated-converter-token',bucket:'private-files',storageProfile:'runtime-test',allowLoopbackTest:true}))
})

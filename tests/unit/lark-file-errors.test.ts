import { it } from 'vitest'
import assert from'node:assert/strict'
import{createServer}from'node:http'
import{createApp,defineEventHandler,setResponseHeader,toNodeListener}from'h3'
import{moduleError}from'mokelay-server-core/utils/mokelay-error'
import{fileErrors,failLarkFileProtocol}from'../../server/utils/lark/file-errors'
import{BinaryTransportError}from'../../server/utils/binary-transport'
it('preserves file protocol status and never reports partial bytes as JSON success', async () => {
const cases:string[]=[],app=createApp()
app.use(defineEventHandler(event=>{
 const mode=(event.node.req.url??'').slice(1)
 if(mode==='partial'){setResponseHeader(event,'Content-Length',100);event.node.res.write('partial');return failLarkFileProtocol(event,new Error('private-provider-details'))}
 if(mode==='range')return failLarkFileProtocol(event,new BinaryTransportError('RANGE_NOT_SATISFIABLE',416),25)
 if(mode==='too-large')return failLarkFileProtocol(event,new BinaryTransportError('BINARY_REQUEST_TOO_LARGE',413))
 if(mode==='unavailable')return failLarkFileProtocol(event,moduleError('FILE_UNAVAILABLE',fileErrors.FILE_UNAVAILABLE))
 if(mode==='storage')return failLarkFileProtocol(event,moduleError('FILE_STORAGE_UNAVAILABLE',fileErrors.FILE_STORAGE_UNAVAILABLE))
 return failLarkFileProtocol(event,Object.assign(new Error('private-secret-at-endpoint'),{statusCode:400,data:{code:'NOT_REGISTERED'}}))
}))
const server=createServer(toNodeListener(app));await new Promise<void>((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',()=>{server.off('error',reject);resolve()})});const base='http://127.0.0.1:'+(server.address()as{port:number}).port
try{
 for(const[path,status,code]of[['range',416,'RANGE_NOT_SATISFIABLE'],['unavailable',404,'FILE_UNAVAILABLE'],['storage',503,'FILE_STORAGE_UNAVAILABLE'],['unknown',500,'INTERNAL_ERROR']]as const){
  const r=await fetch(base+'/'+path);assert.equal(r.status,status);const body=await r.json()as any;assert.equal(body.ok,false);assert.equal(body.error.code,code);assert.ok(!JSON.stringify(body).includes('private-'));assert.equal(r.headers.get('content-range'),path==='range'?'bytes */25':null)
  cases.push(path+' preserves real status and sanitized error envelope')
 }
 const r=await fetch(base+'/too-large',{method:'PUT',headers:{'content-type':'application/octet-stream'},body:'bytes'});assert.equal(r.status,413);assert.equal(r.headers.get('connection'),'close');assert.equal((await r.json()as any).error.code,'VALIDATION');cases.push('Failed upload closes unread input and preserves 413')
 await assert.rejects(async()=>{const r=await fetch(base+'/partial');await r.arrayBuffer()});cases.push('Partially transmitted response terminates instead of returning JSON 200')
}finally{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()))}
}, 30000)

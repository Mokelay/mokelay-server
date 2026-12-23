import { createServer } from 'node:http'
import { createApp, defineEventHandler, setResponseStatus, toNodeListener } from 'h3'
import { afterEach, expect, it } from 'vitest'
import { requestByteSource, singleByteRange, binaryResponseHeaders, BinaryTransportError } from '../../server/utils/binary-transport'
const close: (() => Promise<void>)[] = []
afterEach(async () => { for (const stop of close.splice(0)) await stop() })
async function serve(handler: Parameters<typeof defineEventHandler>[0]) {
 const app = createApp(); app.use(defineEventHandler(handler)); const server = createServer(toNodeListener(app)); await new Promise<void>(done => server.listen(0, '127.0.0.1', done)); close.push(async () => { server.closeAllConnections(); await new Promise<void>(done => server.close(() => done())) }); return 'http://127.0.0.1:' + (server.address() as {port:number}).port
}
it('streams exact raw HTTP bytes once, preserving zero bytes, Unicode and chunk boundaries', async () => {
 const bytes = Buffer.from('File\u0000\n中文😀')
 const base = await serve(async event => { const source = requestByteSource(event, 1024), body = await source.read(new AbortController().signal), reader = body.getReader(), chunks: Uint8Array[] = []; while (true) { const item = await reader.read(); if (item.done) break; chunks.push(item.value) } reader.releaseLock(); await expect(source.read(new AbortController().signal)).rejects.toMatchObject({code:'BINARY_SOURCE_CONSUMED'}); return {bytes:Buffer.concat(chunks).toString('base64')} })
 const response = await fetch(base, {method:'PUT',headers:{'content-type':'application/octet-stream'},body:bytes}); expect(await response.json()).toEqual({bytes:bytes.toString('base64')})
 const empty = await fetch(base, {method:'PUT',headers:{'content-type':'application/octet-stream'},body:Buffer.alloc(0)}); expect(await empty.json()).toEqual({bytes:''})
})
it('rejects compressed, non-binary and declared oversized bodies before opening the byte source', async () => {
 const base = await serve(event => { try { requestByteSource(event, 8); return {accepted:true} } catch(error) { const e=error as BinaryTransportError; setResponseStatus(event,e.statusCode); return {code:e.code} } })
 for (const headers of [{'content-type':'application/json'},{'content-type':'application/octet-stream','content-encoding':'gzip'}] as Record<string,string>[]) { const r=await fetch(base,{method:'PUT',headers,body:'{}'}); expect(r.status).toBe(415); expect(await r.json()).toEqual({code:'BINARY_REQUEST_INVALID'}) }
 const r=await fetch(base,{method:'PUT',headers:{'content-type':'application/octet-stream'},body:'123456789'});expect(r.status).toBe(413)
})
it('cancellation stops consuming the request while leaving the response available and closes the connection', async () => {
 const base = await serve(async event => { const controller=new AbortController(),source=requestByteSource(event,1024);controller.abort();try {await source.read(controller.signal)}catch(error){expect(error).toMatchObject({code:'BINARY_SOURCE_ABORTED'})}setResponseStatus(event,408);return{code:'CANCELLED'} })
 const response=await fetch(base,{method:'PUT',headers:{'content-type':'application/octet-stream'},body:'bytes'});expect(response.status).toBe(408);expect(response.headers.get('connection')).toBe('close');expect(await response.json()).toEqual({code:'CANCELLED'})
})
it('parses exact bounded, open and suffix ranges and clamps huge decimal endpoints without losing precision', () => {
 expect(singleByteRange(undefined,0)).toEqual({status:200,start:0,end:-1,length:0})
 expect(singleByteRange('bytes=2-4',10)).toEqual({status:206,start:2,end:4,length:3,contentRange:'bytes 2-4/10'})
 expect(singleByteRange('bytes=7-',10)).toMatchObject({start:7,end:9,length:3})
 expect(singleByteRange('bytes=-2',10)).toMatchObject({start:8,end:9,length:2})
 expect(singleByteRange('bytes=-99999999999999999999',10)).toMatchObject({start:0,end:9,length:10})
 expect(singleByteRange('bytes=0-99999999999999999999',10)).toMatchObject({start:0,end:9,length:10})
 for (const header of ['bytes=0-1,4-5','bytes=10-','bytes=5-2','bytes=-0','bytes=-','bytes=+1-2','bytes=1e1-','bytes=99999999999999999999-','bytes=0-\r\n']) expect(()=>singleByteRange(header,10)).toThrowError(expect.objectContaining({code:'RANGE_NOT_SATISFIABLE',statusCode:416}))
 expect(()=>singleByteRange('bytes=0-',0)).toThrowError(expect.objectContaining({statusCode:416}))
})
it('keeps active MIME formats attachments and emits safe Unicode filename, exact range and nosniff headers', () => {
 const range=singleByteRange('bytes=0-1',10)
 for(const mime of ['text/html','image/svg+xml','application/xhtml+xml','text/javascript']){const h=binaryResponseHeaders('文档"\r\n/a.svg',mime,10,range);expect(h['Content-Disposition']).toMatch(/^attachment;/);expect(h['Content-Disposition']).not.toMatch(/[\r\n]/);expect(h['Content-Disposition']).toContain("filename*=UTF-8''");expect(h['Content-Range']).toBe('bytes 0-1/10');expect(h['Content-Length']).toBe('2');expect(h['X-Content-Type-Options']).toBe('nosniff')}
 expect(binaryResponseHeaders('\ud800','text/plain',0,singleByteRange(undefined,0))['Content-Disposition']).toContain('%EF%BF%BD')
 expect(binaryResponseHeaders('attack','text/html\r\nSet-Cookie: unsafe',10,range)['Content-Type']).toBe('application/octet-stream')
 expect(binaryResponseHeaders('attack','text/plain\n',10,range)['Content-Type']).toBe('application/octet-stream')
 expect(()=>binaryResponseHeaders('safe','text/plain',10,{...range,contentRange:'bytes 0-1/10\r\nInjected: header'})).toThrow('Invalid byte-range response')
 expect(()=>binaryResponseHeaders('safe','text/plain',10,{...range,length:10})).toThrow('Invalid byte-range response')
})

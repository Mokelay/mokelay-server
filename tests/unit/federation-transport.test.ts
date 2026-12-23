import { it, expect } from 'vitest'
import { createServer } from 'node:http'
import { createFederationTransport, isPublicFederationAddress } from '../../server/utils/federation-transport'

it('rejects private, mapped, reserved and documentation addresses in both families',()=>{
  for(const address of ['0.0.0.0','10.1.1.1','127.0.0.1','169.254.169.254','172.31.255.255','192.168.0.1','100.64.0.1','192.0.2.1','198.18.0.1','198.51.100.2','203.0.113.1','224.0.0.1','255.255.255.255','::1','::ffff:127.0.0.1','fc00::1','fe80::1','2001:db8::1','2002:7f00:1::','not-an-ip'])expect(isPublicFederationAddress(address),address).toBe(false)
  for(const address of ['8.8.8.8','1.1.1.1','2606:4700:4700::1111'])expect(isPublicFederationAddress(address),address).toBe(true)
})
it('rejects unsafe schemes, credentials, URL decorations, mixed DNS answers and expired deadlines',async()=>{
  const options={deadline:Date.now()+5000,lookup:async()=>[{address:'8.8.8.8',family:4},{address:'127.0.0.1',family:4}]} as any
  await expect(createFederationTransport(['https://idp.example.test/token'],options)).rejects.toThrow('UNSAFE_IDP_ENDPOINT')
  for(const url of ['http://idp.example.test/token','https://a:b@idp.example.test/token','https://idp.example.test/token#fragment','https://idp.example.test/token?url=other','http://127.0.0.1/token'])await expect(createFederationTransport([url],{deadline:Date.now()+5000})).rejects.toThrow('UNSAFE_IDP_ENDPOINT')
  await expect(createFederationTransport(['https://idp.example.test/token'],{deadline:0})).rejects.toThrow()
})
it('uses exact registered endpoints, bounded actual HTTP and no redirect/proxy path',async()=>{
 let received=0,mode='valid'
 const server=createServer(async(request,response)=>{received++;let body='';for await(const chunk of request)body+=chunk;expect(request.url).toBe('/token');expect(request.headers.authorization).toBe('Basic test');expect(body).toBe('code=test');if(mode==='redirect'){response.writeHead(302,{location:'/private'});response.end();return}if(mode==='large'){response.end('x'.repeat(100));return}if(mode==='timeout')return;response.setHeader('content-type','application/json');response.end('{"ok":true}')})
 await new Promise<void>(done=>server.listen(0,'127.0.0.1',done));const endpoint=`http://127.0.0.1:${(server.address() as any).port}/token`
 const config={deadline:Date.now()+5000,allowLoopbackTest:true},init={method:'POST',body:'code=test',headers:{authorization:'Basic test','content-type':'application/x-www-form-urlencoded'}}
 try{
  const transport=await createFederationTransport([endpoint],config)
  expect(await (await transport(endpoint,init,32)).json()).toEqual({ok:true})
  await expect(transport(endpoint+'/other',init,32)).rejects.toThrow('IDP_TRANSPORT_DENIED')
  await expect(transport(endpoint,{...init,headers:{host:'metadata.internal'}},32)).rejects.toThrow('IDP_HEADER_INVALID')
  mode='redirect';await expect(transport(endpoint,init,32)).rejects.toThrow('IDP_STATUS_INVALID');expect(received).toBe(2)
  mode='large';const large=await createFederationTransport([endpoint],config);await expect(large(endpoint,init,32)).rejects.toThrow('IDP_RESPONSE_TOO_LARGE')
  mode='timeout';const timed=await createFederationTransport([endpoint],{...config,deadline:Date.now()+100});await expect(timed(endpoint,init,32)).rejects.toThrow('IDP_TIMEOUT')
  const controller=new AbortController();const cancelled=await createFederationTransport([endpoint],{...config,signal:controller.signal});controller.abort();await expect(cancelled(endpoint,init,32)).rejects.toThrow('IDP_TRANSPORT_DENIED')
 }finally{server.closeAllConnections();await new Promise<void>(done=>server.close(()=>done()))}
})

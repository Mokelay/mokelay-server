import { it,expect } from 'vitest'
import { createApp,defineEventHandler,readBody,toNodeListener } from 'h3'
import {createServer,request as rawRequest} from 'node:http'
import {prepareProtocolRequest,finishProtocolRedirect} from '../../server/utils/protocol-request'

it('bounds actual form input, rejects duplicates and keeps the validated H3 body available to DSL',async()=>{
 const observed:unknown[]=[];const app=createApp();app.use(defineEventHandler(async event=>{
  try{const parsed=await prepareProtocolRequest(event,{method:'POST',encoding:'form',maxBytes:128,fields:['SAMLResponse','RelayState'],required:['SAMLResponse','RelayState']});observed.push({parsed,body:await readBody(event)})}catch{observed.push('rejected')}
  return finishProtocolRedirect(event,'/auth/sso/result')
 }));const server=createServer(toNodeListener(app));await new Promise<void>(done=>server.listen(0,'127.0.0.1',done));const base=`http://127.0.0.1:${(server.address() as any).port}`
 try{
  for(const body of ['SAMLResponse=YWJj&RelayState=bound','SAMLResponse=YWJj&RelayState=one&RelayState=two','SAMLResponse=YWJj&RelayState=bound&url=https%3A%2F%2Fevil.test','SAMLResponse=%FF&RelayState=bound','SAMLResponse=abc&RelayState=%Q0','SAMLResponse='+ 'x'.repeat(160)]){
   const response=await fetch(base,{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body,redirect:'manual'});expect(response.status).toBe(303);expect(response.headers.get('location')).toBe('/auth/sso/result');expect(response.headers.get('set-cookie')).toBeNull();expect(response.headers.get('referrer-policy')).toBe('no-referrer')
  }
  expect(observed[0]).toEqual({parsed:{SAMLResponse:'YWJj',RelayState:'bound'},body:{SAMLResponse:'YWJj',RelayState:'bound'}})
  expect(observed.slice(1)).toEqual(['rejected','rejected','rejected','rejected','rejected'])
  await new Promise<void>((resolve,reject)=>{const req=rawRequest(base,{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded','transfer-encoding':'chunked'}},res=>{expect(res.statusCode).toBe(303);res.resume();res.on('end',resolve)});req.on('error',reject);req.write('SAMLResponse='+ 'x'.repeat(200));req.end()});expect(observed.at(-1)).toBe('rejected')
 }finally{server.closeAllConnections();await new Promise<void>(done=>server.close(()=>done()))}
})
it('keeps OIDC query secrets out of fixed redirect responses and rejects duplicate or extra parameters',async()=>{
 const observed:unknown[]=[];const app=createApp();app.use(defineEventHandler(async event=>{try{observed.push(await prepareProtocolRequest(event,{method:'GET',encoding:'query',maxBytes:128,fields:['state','code','error'],required:['state']}))}catch{observed.push('rejected')}return finishProtocolRedirect(event,'/auth/sso/result')}));const server=createServer(toNodeListener(app));await new Promise<void>(done=>server.listen(0,'127.0.0.1',done));const base=`http://127.0.0.1:${(server.address() as any).port}`
 try{for(const query of ['state=bound&code=secret-code','state=first&state=second&code=x','state=x&redirect_uri=https://evil.test','state='+ 'x'.repeat(150)]){const response=await fetch(base+'/?'+query,{redirect:'manual'});expect(response.status).toBe(303);expect(response.headers.get('location')).toBe('/auth/sso/result');expect(await response.text()).toBe('')}expect(observed).toEqual([{state:'bound',code:'secret-code'},'rejected','rejected','rejected'])}finally{server.closeAllConnections();await new Promise<void>(done=>server.close(()=>done()))}
})

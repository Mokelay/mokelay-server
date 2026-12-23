import assert from 'node:assert/strict'
import { createServer, request } from 'node:http'
import { verifyStaffRequest } from '../../server/utils/staff-event'
import { it } from 'vitest'

it('rejects ambiguous and mixed credentials at the actual HTTP boundary', async () => {
  const now=Date.now(),proof=Object.freeze({issuer:'https://workforce.example.test',subject:'verified-subject',sessionId:'sid',tokenId:'jti',authTime:new Date(now-10000).toISOString(),mfaAt:new Date(now).toISOString(),expiresAt:new Date(now+200000).toISOString(),scopes:['support.auth.recovery.review']})
  let verifications=0,introspections=0
  const server=createServer(async(req,res)=>{
   try{
    const value=await verifyStaffRequest(req,async authorization=>{verifications++;assert.equal(authorization,'Bearer controlled-proof');return proof},async token=>{introspections++;assert.equal(token,'controlled-proof');return{active:true,iss:proof.issuer,sub:proof.subject,sid:proof.sessionId,jti:proof.tokenId}},['https://support.example.test'])
    res.end(JSON.stringify({subject:value.subject}))
   }catch{res.statusCode=401;res.end('{"code":"INVALID_STAFF_PROOF"}')}
  })
  await new Promise<void>(done=>server.listen(0,'127.0.0.1',done))
  const port=(server.address() as {port:number}).port
  async function send(headers:string[]){return new Promise<{status:number,body:Record<string,string>}>((done,reject)=>{
   const req=request({host:'127.0.0.1',port,path:'/',headers:['Host','127.0.0.1:'+port,'Connection','close',...headers]},res=>{const chunks:Buffer[]=[];res.on('data',data=>chunks.push(data));res.on('end',()=>done({status:res.statusCode!,body:JSON.parse(Buffer.concat(chunks).toString())}))});req.on('error',reject);req.end()
  })}
  try{
   assert.equal((await send(['Authorization','Bearer controlled-proof'])).status,200)
   assert.equal((await send(['Authorization','Bearer controlled-proof','Origin','https://support.example.test'])).status,200)
   assert.equal((await send(['Authorization','Bearer controlled-proof','X-Forwarded-User','administrator'])).body.subject,'verified-subject')
   for(const extra of [['authorization','Bearer other'],['Cookie',''],['X-Account-Context',''],['X-Staff-Id','claimed'],['Origin','https://attacker.example.test'],['Origin','https://support.example.test','origin','https://support.example.test']])
    assert.equal((await send(['Authorization','Bearer controlled-proof',...extra])).status,401)
   assert.equal((await send(['X-Verified-Staff','administrator'])).status,401)
   assert.equal(verifications,3);assert.equal(introspections,3)
  }finally{server.closeAllConnections();await new Promise<void>(done=>server.close(()=>done()))}
}, 10_000)

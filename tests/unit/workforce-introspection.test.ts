import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { generateKeyPair, exportJWK, SignJWT } from 'jose'
import { staffJwtVerifier } from '../../server/utils/staff-jwt'
import { verifyWorkforceRequest } from '../../server/utils/workforce-request'
import { workforceIntrospector } from '../../server/utils/workforce-introspection'
import { it } from 'vitest'

it('checks live revocation on each request and bounds the actual HTTP gateway', async () => {
  
  const keys = await generateKeyPair('ES256'), now = Math.floor(Date.now()/1000)
  const issuer = 'https://staff.example.test', clientCredential = 'Bearer controlled-test-client-credential'
  const claims = { iss: issuer, aud: 'lark-support', sub: 'reviewer', sid: 'workforce-session', jti: 'short-token', iat: now,
    exp: now+300, auth_time: now-100, mfa_time: now, amr: ['pwd','otp'], acr: 'mfa', scope: 'support.auth.recovery.review' }
  const token = await new SignJWT(claims).setProtectedHeader({alg:'ES256',kid:'key',typ:'at+jwt'}).sign(keys.privateKey)
  const verify = staffJwtVerifier({ issuer, audience: claims.aud, algorithms: ['ES256'], acr: 'mfa', secondFactors: ['otp'],
    jwks: {keys: [{...await exportJWK(keys.publicKey),kid:'key',alg:'ES256',use:'sig'}]} })
  let mode = 'active', calls = 0, leaked = false
  const server = createServer(async (req,res) => {
    if (req.url === '/redirect-target') { leaked = true; res.end('{}'); return }
    calls++; const chunks:Buffer[]=[]; for await (const chunk of req) chunks.push(chunk)
    assert.equal(req.method,'POST'); assert.equal(req.headers.authorization,clientCredential)
    assert.equal(req.headers['content-type'],'application/x-www-form-urlencoded')
    assert.equal(new URLSearchParams(Buffer.concat(chunks).toString()).get('token'),token)
    if (mode === 'timeout') return
    if (mode === 'redirect') {res.writeHead(307,{location:'/redirect-target'});res.end();return}
    if (mode === 'unavailable') {res.writeHead(503);res.end('{}');return}
    if (mode === 'mime') {res.writeHead(200,{'content-type':'text/html'});res.end('{}');return}
    res.setHeader('content-type','application/json')
    if (mode === 'large') {res.end(' '.repeat(4097));return}
    if (mode === 'malformed') {res.end('{');return}
    res.end(JSON.stringify({active:mode!=='revoked',iss:issuer,sub:claims.sub,sid:mode==='session-mismatch'?'other':claims.sid,jti:claims.jti}))
  })
  await new Promise<void>(done=>server.listen(0,'127.0.0.1',done))
  const endpoint=`http://127.0.0.1:${(server.address() as {port:number}).port}/introspect`
  const introspect=workforceIntrospector({url:endpoint,authorization:clientCredential})
  const headers={authorization:'Bearer '+token}
  try {
    assert.equal((await verifyWorkforceRequest(headers,verify,introspect)).subject,claims.sub)
    assert.equal((await verifyWorkforceRequest(headers,verify,introspect)).subject,claims.sub)
    assert.equal(calls,2)
    for(const value of ['revoked','session-mismatch','redirect','unavailable','mime','large','malformed','timeout']) {
      mode=value; await assert.rejects(verifyWorkforceRequest(headers,verify,introspect),/INVALID_STAFF_PROOF/)
    }
    assert.equal(calls,10);assert.equal(leaked,false)
    mode='active';const controller=new AbortController();controller.abort()
    await assert.rejects(verifyWorkforceRequest(headers,verify,introspect,[],controller.signal))
    assert.equal(calls,10)
    assert.throws(()=>workforceIntrospector({url:'http://outside.example.test/introspect',authorization:clientCredential}))
    assert.throws(()=>workforceIntrospector({url:endpoint,authorization:'client-secret'}))
  } finally { server.closeAllConnections(); await new Promise<void>(done=>server.close(()=>done())) }
}, 10_000)

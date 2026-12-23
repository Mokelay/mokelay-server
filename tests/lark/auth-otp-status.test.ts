import { createCipheriv, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { authService } from '../helpers/lark-auth'
import { auditedFetch as fetch, recordLarkEvidence } from '../helpers/lark-evidence'
let service: Awaited<ReturnType<typeof authService>>
const key = randomBytes(32), previous = process.env.LARK_AUTH_IDENTIFIER_KEY_B64
beforeAll(async () => { process.env.LARK_AUTH_IDENTIFIER_KEY_B64 = key.toString('base64'); service = await authService() },120_000)
afterAll(async () => { if(service) await service.close(); if(previous === undefined) delete process.env.LARK_AUTH_IDENTIFIER_KEY_B64; else process.env.LARK_AUTH_IDENTIFIER_KEY_B64 = previous })
afterEach(async () => recordLarkEvidence('database',await service.db.admin`SELECT public_id,status,attempts,sent_at,expires_at FROM feishu_admin.auth_challenge ORDER BY id`))
async function fixture(kind = 'email', value = 'User+Tag@example.test') {
  const b = await service.browser(), db = service.db.admin
  const [flow] = await db`INSERT INTO feishu_admin.auth_flow(browser_session_id,intent,return_path,expires_at) VALUES (${b.id},'login','/',now()+interval '10 minutes') RETURNING id,public_id`
  const hash = createHmac('sha256',key).update(randomUUID()).digest('hex'), nonce = randomBytes(12), cipher = createCipheriv('aes-256-gcm',key,nonce)
  cipher.setAAD(Buffer.from('auth.identifier.v1:'+hash)); const encrypted=Buffer.concat([cipher.update(value),cipher.final()])
  const bytes=Buffer.from('v1.'+Buffer.concat([nonce,cipher.getAuthTag(),encrypted]).toString('base64url'))
  const [identifier] = await db`INSERT INTO feishu_admin.login_identifier(kind,issuer,normalized_hmac,ciphertext,key_ref) VALUES (${kind},${kind === 'email' ? 'email:exact-local':'phone:e164'},${hash},${bytes},'lark.auth.identifier') RETURNING id`
  const [challenge] = await db`INSERT INTO feishu_admin.auth_challenge(flow_id,identifier_id,purpose,code_digest,key_ref,resend_after,expires_at) VALUES (${flow!.id},${identifier!.id},'login','test-not-plaintext','test',now()+interval '60 seconds',now()+interval '5 minutes') RETURNING id,public_id`
  return { b, flow: flow!, challenge: challenge! }
}
async function status(f: Awaited<ReturnType<typeof fixture>>, extra = '', cookie = f.b.cookie) {
  const response = await fetch(service.base + '/api/lark/87556647-928f-52fe-a428-acca757618a1?flow_id='+f.flow.public_id+'&challenge_id='+f.challenge.public_id+extra,{headers:{cookie}})
  return { response, body: await response.json() }
}
describe('Auth challenge status through the actual HTTP DSL', () => {
  it('TC-AUTH-02-008/status-backend: reports every challenge state and starts the countdown only after sent', async () => {
    const f = await fixture()
    for(const state of ['pending','sent','consumed','superseded','failed','exhausted']) {
      await service.db.admin`UPDATE feishu_admin.auth_challenge SET status=${state},attempts=2,sent_at=now(),consumed_at=CASE WHEN ${state}='consumed' THEN now() ELSE NULL END WHERE id=${f.challenge.id}`
      const result = await status(f)
      expect(result.body,JSON.stringify(result.body)).toMatchObject({ok:true,data:{challenge_id:f.challenge.public_id,status:state,masked_destination:'U***@example.test',remaining_attempts:3,sent_at:state==='sent'?expect.any(String):null}})
      expect(Object.keys(result.body.data).sort()).toEqual(['challenge_id','status','masked_destination','expires_at','resend_after','remaining_attempts','sent_at'].sort())
      expect(result.response.headers.get('cache-control')).toBe('no-store')
    }
    expect((await service.db.admin`SELECT attempts FROM feishu_admin.auth_challenge WHERE id=${f.challenge.id}`)[0]?.attempts).toBe(2)
  })
  it('TC-AUTH-02-012/status-backend: hides challenge existence across browsers and flows, and rejects expired challenges', async () => {
    const f=await fixture(), other=await fixture()
    const missing=await status({...f,challenge:{...f.challenge,public_id:randomUUID()}})
    for(const result of [await status(f,'',other.b.cookie),await status({...f,flow:other.flow}),missing]) expect(result.body).toMatchObject({ok:false,error:{code:'CHALLENGE_NOT_VISIBLE'}})
    await service.db.admin`UPDATE feishu_admin.auth_challenge SET expires_at=now()-interval '1 second' WHERE id=${f.challenge.id}`
    expect((await status(f)).body).toMatchObject({ok:false,error:{code:'CHALLENGE_EXPIRED'}})
    await service.db.admin`UPDATE feishu_admin.auth_flow SET expires_at=now()-interval '1 second' WHERE id=${other.flow.id}`
    expect((await status(other)).body).toMatchObject({ok:false,error:{code:'CHALLENGE_EXPIRED'}})
  })
  it('LARK-AUTH-OTP-STATUS-003: returns only masked phone display and rejects injected or duplicated query fields', async () => {
    const f=await fixture('phone','+8613800000000')
    const r=await status(f);expect(r.body).toMatchObject({ok:true,data:{masked_destination:'+86****0000'}})
    expect(JSON.stringify(r.body)).not.toContain('+8613800000000');expect(JSON.stringify(r.body)).not.toContain('test-not-plaintext')
    for(const extra of ['&tenant_id=1','&flow_id='+randomUUID()]) expect((await status(f,extra)).body).toMatchObject({ok:false,error:{code:'INVALID_ARGUMENT'}})
    expect((await status(f,'','')).body).toMatchObject({ok:false,error:{code:'UNAUTHENTICATED'}})
  })
})

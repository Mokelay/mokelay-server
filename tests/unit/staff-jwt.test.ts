import assert from 'node:assert/strict'
import { generateKeyPair, exportJWK, SignJWT } from 'jose'
import { staffJwtVerifier } from '../../server/utils/staff-jwt'
import { it } from 'vitest'

it('validates signed workforce proof, issuer, audience and fresh independent MFA', async () => {
  const pair = await generateKeyPair('ES256'), jwk = { ...await exportJWK(pair.publicKey), kid: 'test-staff', alg: 'ES256', use: 'sig' }
  const config = { issuer: 'https://staff.example.test', audience: 'lark-support', jwks: { keys: [jwk] }, algorithms: ['ES256'] as const, acr: 'urn:lark:staff:mfa', secondFactors: ['otp'] }
  const verify = staffJwtVerifier(config), time = 1800000000, clock = new Date(time * 1000)
  const baseline = { iss: config.issuer, aud: config.audience, sub: 'reviewer-stable', sid: 'staff-session', jti: 'token-1', iat: time, exp: time + 300, auth_time: time - 1000, mfa_time: time, amr: ['pwd','otp'], acr: config.acr, scope: 'support.auth.recovery.review' }
  async function sign(changes: Record<string, unknown> = {}, header: Record<string, unknown> = {}) { return 'Bearer ' + await new SignJWT({ ...baseline, ...changes }).setProtectedHeader({ alg: 'ES256', kid: 'test-staff', typ: 'at+jwt', ...header }).sign(pair.privateKey) }
  assert.equal((await verify(await sign(), clock)).subject, baseline.sub)
  for (const changes of [{ iss: 'https://other.example.test' }, { aud: 'business' }, { exp: time - 10 }, { iat: time - 400 }, { exp: time + 301 }, { mfa_time: time - 301 }, { mfa_time: time + 10 }, { amr: ['pwd'] }, { amr: ['otp','otp'] }, { acr: 'low' }, { scope: 'review review' }, { sub: '' }, { sid: undefined }, { auth_time: time - 28801 }]) await assert.rejects(verify(await sign(changes), clock))
  for (const header of [{ typ: 'JWT' }, { jku: 'https://attacker.example.test/jwks' }, { jwk }]) await assert.rejects(verify(await sign({}, header), clock))
  const token = await sign(); await assert.rejects(verify(token.slice(0, -10) + 'aaaaaaaaaa', clock))
  assert.throws(() => staffJwtVerifier({ ...config, jwks: { keys: [{ ...jwk, d: 'private-key-is-rejected' }] } }))
}, 10_000)

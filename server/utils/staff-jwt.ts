import { createLocalJWKSet, jwtVerify, type JSONWebKeySet, type JWK } from 'jose'

export type StaffJwtConfiguration = Readonly<{
  issuer: string; audience: string; jwks: JSONWebKeySet; algorithms: readonly ('RS256' | 'ES256')[];
  acr: string; secondFactors: readonly string[]
}>
export type StaffProof = Readonly<{
  issuer: string; subject: string; sessionId: string; tokenId: string;
  authTime: string; mfaAt: string; expiresAt: string; scopes: readonly string[]
}>
const identifier = (value: unknown, max = 255): value is string => typeof value === 'string' && value.length >= 1 && value.length <= max && value.trim() === value && !/[\u0000-\u0020\u007f]/.test(value)
const invalid = (): never => { throw new Error('INVALID_STAFF_PROOF') }

/** Protocol proof only. Enabled reviewer, assigned case and decisions remain DSL. */
export function staffJwtVerifier(configuration: StaffJwtConfiguration) {
  const config = structuredClone(configuration)
  const issuerUrl = new URL(config.issuer)
  if (issuerUrl.username || issuerUrl.password || issuerUrl.hash || issuerUrl.search || !identifier(config.issuer, 255) || !config.issuer.startsWith('https://') || !identifier(config.audience)
    || !identifier(config.acr) || !config.algorithms.length || config.algorithms.some(alg => !['RS256', 'ES256'].includes(alg))
    || !config.secondFactors.length || config.secondFactors.some(value => !identifier(value, 64))
    || !Array.isArray(config.jwks?.keys) || !config.jwks.keys.length || config.jwks.keys.length > 10
    || config.jwks.keys.some((key: JWK) => !['RSA', 'EC'].includes(key.kty!) || !identifier(key.kid) || key.use !== 'sig'
      || !config.algorithms.includes(key.alg as 'RS256' | 'ES256') || ['d','p','q','dp','dq','qi','oth','k'].some(name => name in key))
    || new Set(config.jwks.keys.map(key => key.kid)).size !== config.jwks.keys.length) throw new Error('INVALID_STAFF_CONFIGURATION')
  const keys = createLocalJWKSet(config.jwks)
  return async (authorization: string, currentDate = new Date()): Promise<StaffProof> => {
    if (!/^Bearer [A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(authorization) || authorization.length > 8192) return invalid()
    try {
      const { payload, protectedHeader } = await jwtVerify(authorization.slice(7), keys, { algorithms: [...config.algorithms],
        issuer: config.issuer, audience: config.audience, typ: 'at+jwt', maxTokenAge: 300, clockTolerance: 5,
        requiredClaims: ['sub','sid','jti','iat','exp','auth_time','mfa_time','amr','acr','scope'], currentDate })
      const now = Math.floor(currentDate.getTime() / 1000), { iat, exp, auth_time: authTime, mfa_time: mfaAt, scope, amr } = payload
      if (['jku','jwk','x5u','x5c','crit'].some(name => name in protectedHeader)
        || !identifier(payload.sub) || !identifier(payload.sid) || !identifier(payload.jti)
        || !Number.isSafeInteger(iat) || !Number.isSafeInteger(exp) || exp! <= iat! || exp! - iat! > 300
        || typeof authTime !== 'number' || !Number.isSafeInteger(authTime) || authTime > now + 5 || authTime < now - 28800
        || typeof mfaAt !== 'number' || !Number.isSafeInteger(mfaAt) || mfaAt < authTime || mfaAt > now + 5 || mfaAt < now - 300 || mfaAt > iat! + 5
        || payload.acr !== config.acr || !Array.isArray(amr) || amr.length < 2 || amr.length > 10
        || amr.some(value => !identifier(value, 64)) || new Set(amr).size !== amr.length || !config.secondFactors.some(value => amr.includes(value))
        || typeof scope !== 'string' || scope.length > 2048) return invalid()
      const scopes = scope.split(' ')
      if (!scopes.length || scopes.length > 32 || scopes.some(value => !/^[a-z][a-z0-9_.:-]{0,99}$/.test(value)) || new Set(scopes).size !== scopes.length) return invalid()
      return Object.freeze({ issuer: payload.iss!, subject: payload.sub!, sessionId: payload.sid as string, tokenId: payload.jti as string,
        authTime: new Date(authTime * 1000).toISOString(), mfaAt: new Date(mfaAt * 1000).toISOString(), expiresAt: new Date(exp! * 1000).toISOString(), scopes: Object.freeze(scopes) })
    } catch { return invalid() }
  }
}

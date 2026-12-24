import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { localPlatformDomains, requestSource } from '../../server/utils/local-development'

const origin = 'https://127.0.0.1:8787'
const domains = [{ uuid: 'mokelay', host: 'http://localhost:8787' }, { uuid: 'custom', host: 'https://custom.example.test' }]
const response = { ok: true, data: { domains } }

beforeEach(() => {
  vi.stubEnv('NODE_ENV', 'development')
  vi.stubEnv('NITRO_HOST', '127.0.0.1')
  vi.stubEnv('LARK_RUN_ROLE', 'web')
  vi.stubEnv('LARK_API_ORIGIN', origin)
})
afterEach(() => vi.unstubAllEnvs())

it('supports local IPC, preserves TCP addresses and overrides only the platform domain', () => {
  expect(requestSource()).toEqual({ ip: '127.0.0.1' })
  expect(requestSource('::1')).toEqual({ ip: '::1' })
  expect(localPlatformDomains(response)).toEqual({ ok: true, data: { domains: [{ uuid: 'mokelay', host: origin }, domains[1]] } })
  expect(domains[0]!.host).toBe('http://localhost:8787')
  const error = { ok: false, error: {} }
  expect(localPlatformDomains(error)).toBe(error)
})

it.each([['NODE_ENV', 'production'], ['NITRO_HOST', '0.0.0.0'], ['LARK_RUN_ROLE', 'worker'],
  ['LARK_API_ORIGIN', 'https://api.mokelay.com']])('disables development defaults for %s=%s', (name, value) => {
  vi.stubEnv(name, value)
  expect(requestSource()).toBeUndefined()
  expect(localPlatformDomains(response)).toBe(response)
})

import { randomBytes } from 'node:crypto'
import { expect, it } from 'vitest'
import { createExecutionContext } from 'mokelay-server-core/utils/execution-context'
import { resolveLarkCredential } from '../../server/utils/lark/application'

it('restricts member-field keys to Organization encryption and fails closed on missing key material', async () => {
  const name = 'LARK_ORGANIZATION_FIELD_KEY_B64', previous = process.env[name], key = randomBytes(32)
  const context = createExecutionContext()
  try {
    process.env[name] = key.toString('base64')
    for (const operation of ['encrypt', 'decrypt']) expect(Buffer.from(await resolveLarkCredential('lark.organization.fields', operation, 'organization', context))).toEqual(key)
    for (const module of ['auth', 'contacts', 'docs', 'platformjobs']) await expect(resolveLarkCredential('lark.organization.fields', 'decrypt', module, context)).rejects.toMatchObject({ data: { code: 'RUNTIME_CAPABILITY_DENIED' } })
    await expect(resolveLarkCredential('lark.organization.fields', 'hmac', 'organization', context)).rejects.toMatchObject({ data: { code: 'RUNTIME_CAPABILITY_DENIED' } })
    delete process.env[name]
    await expect(resolveLarkCredential('lark.organization.fields', 'encrypt', 'organization', context)).rejects.toMatchObject({ data: { code: 'RUNTIME_CONTEXT_INVALID' } })
    process.env[name] = randomBytes(16).toString('base64')
    await expect(resolveLarkCredential('lark.organization.fields', 'decrypt', 'organization', context)).rejects.toMatchObject({ data: { code: 'RUNTIME_CONTEXT_INVALID' } })
  } finally { if (previous === undefined) delete process.env[name]; else process.env[name] = previous }
})

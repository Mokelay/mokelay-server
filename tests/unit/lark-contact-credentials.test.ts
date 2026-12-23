import { randomBytes } from 'node:crypto'
import { expect, it } from 'vitest'
import { createExecutionContext } from 'mokelay-server-core/utils/execution-context'
import { resolveLarkCredential } from '../../server/utils/lark/application'

it('isolates Organization contact cryptography from Auth credential references', async () => {
  const names = ['LARK_ORGANIZATION_CONTACT_KEY_B64', 'LARK_AUTH_IDENTIFIER_KEY_B64']
  const saved = names.map(name => process.env[name]), contact = randomBytes(32), auth = randomBytes(32)
  process.env[names[0]!] = contact.toString('base64'); process.env[names[1]!] = auth.toString('base64')
  const context = createExecutionContext()
  try {
    expect(Buffer.from(await resolveLarkCredential('lark.organization.contact', 'encrypt', 'organization', context))).toEqual(contact)
    expect(Buffer.from(await resolveLarkCredential('lark.auth.identifier', 'decrypt', 'auth', context))).toEqual(auth)
    for (const module of ['auth', 'contacts', 'files']) await expect(resolveLarkCredential('lark.organization.contact', 'decrypt', module, context)).rejects.toMatchObject({ data: { code: 'RUNTIME_CAPABILITY_DENIED' } })
    await expect(resolveLarkCredential('lark.auth.identifier', 'decrypt', 'organization', context)).rejects.toMatchObject({ data: { code: 'RUNTIME_CAPABILITY_DENIED' } })
    await expect(resolveLarkCredential('lark.organization.contact', 'verifyTotp', 'organization', context)).rejects.toMatchObject({ data: { code: 'RUNTIME_CAPABILITY_DENIED' } })
  } finally { names.forEach((name, index) => { const value = saved[index]; if (value === undefined) delete process.env[name]; else process.env[name] = value }) }
})

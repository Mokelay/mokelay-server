import { afterEach, expect, it } from 'vitest'
import { larkContactsShareUrl } from '../../server/utils/lark/application'
const original = process.env.LARK_CONTACTS_SHARE_URL
afterEach(() => { if (original === undefined) delete process.env.LARK_CONTACTS_SHARE_URL; else process.env.LARK_CONTACTS_SHARE_URL = original })
it('Contacts secrets use only a host-registered HTTPS page without credentials, query or fragment', () => {
  delete process.env.LARK_CONTACTS_SHARE_URL; expect(larkContactsShareUrl()).toBeNull()
  process.env.LARK_CONTACTS_SHARE_URL = 'https://contacts.example.test/share'; expect(larkContactsShareUrl()).toBe('https://contacts.example.test/share')
  for (const value of ['http://contacts.example.test/share', 'https://user:password@contacts.example.test/share', 'https://contacts.example.test/share?redirect=https://untrusted.test', 'https://contacts.example.test/share#secret', 'javascript:alert(1)', 'invalid', 'https://contacts.example.test/' + 'x'.repeat(1500)]) {
    process.env.LARK_CONTACTS_SHARE_URL = value; expect(() => larkContactsShareUrl()).toThrow('LARK_CONTACTS_SHARE_URL')
  }
})

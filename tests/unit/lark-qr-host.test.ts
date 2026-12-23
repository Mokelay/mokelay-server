import { afterEach, expect, it } from 'vitest'
import { larkQrAuthorizeUrl } from '../../server/utils/lark/application'
const original=process.env.LARK_AUTH_QR_AUTHORIZE_URL
afterEach(()=>{if(original===undefined)delete process.env.LARK_AUTH_QR_AUTHORIZE_URL;else process.env.LARK_AUTH_QR_AUTHORIZE_URL=original})
it('only explicit clean HTTPS host configuration enables the QR frontend destination',()=>{
 delete process.env.LARK_AUTH_QR_AUTHORIZE_URL;expect(larkQrAuthorizeUrl()).toBeNull()
 process.env.LARK_AUTH_QR_AUTHORIZE_URL='https://frontend.example.test/auth/qr/authorize';expect(larkQrAuthorizeUrl()).toBe('https://frontend.example.test/auth/qr/authorize')
 for(const value of ['http://frontend.example.test/qr','https://user:secret@frontend.example.test/qr','https://frontend.example.test/qr?redirect=https://untrusted.test','https://frontend.example.test/qr#injected','not-a-url','https://frontend.example.test/'+ 'x'.repeat(1024)]){process.env.LARK_AUTH_QR_AUTHORIZE_URL=value;expect(()=>larkQrAuthorizeUrl()).toThrow('LARK_AUTH_QR_AUTHORIZE_URL')}
})

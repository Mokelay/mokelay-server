import { afterEach, expect, it } from 'vitest'
import { larkNativeConfiguration } from '../../server/utils/lark/application'
const saved={LARK_AUTH_NATIVE_CLIENTS:process.env.LARK_AUTH_NATIVE_CLIENTS,LARK_AUTH_NATIVE_AUTHORIZE_URL:process.env.LARK_AUTH_NATIVE_AUTHORIZE_URL}
afterEach(()=>{for(const[key,value]of Object.entries(saved)){if(value===undefined)delete process.env[key];else process.env[key]=value}})
it('native registration is unavailable unless complete, and exposes only exact registered destinations',()=>{
 delete process.env.LARK_AUTH_NATIVE_CLIENTS;delete process.env.LARK_AUTH_NATIVE_AUTHORIZE_URL
 expect(larkNativeConfiguration()).toEqual({clients:[],authorizeUrl:null})
 const client={client_id:'mokelay.ios',platform:'ios',redirect_uris:['https://app.example.test/callback?fixed=1']}
 process.env.LARK_AUTH_NATIVE_CLIENTS=JSON.stringify([client]);process.env.LARK_AUTH_NATIVE_AUTHORIZE_URL='https://auth.example.test/api/lark/native-authorize'
 expect(larkNativeConfiguration()).toEqual({clients:[client],authorizeUrl:process.env.LARK_AUTH_NATIVE_AUTHORIZE_URL})
 for(const url of ['http://app.example.test/callback','https://user:secret@app.example.test/callback','https://app.example.test/callback#fragment','https://app.example.test/callback?c%6fde=secret','https://app.example.test/callback?state=old','https://app.example.test/callback?x=1&x=2','https://app.example.test/callback\n']){
  process.env.LARK_AUTH_NATIVE_CLIENTS=JSON.stringify([{...client,redirect_uris:[url]}]);expect(()=>larkNativeConfiguration()).toThrow()
 }
 for(const clients of [[client,client],[{...client,client_id:' space'}],[{...client,platform:'web'}],[{...client,redirect_uris:[]}],[{...client,secret:'not-public'}]]){process.env.LARK_AUTH_NATIVE_CLIENTS=JSON.stringify(clients);expect(()=>larkNativeConfiguration()).toThrow()}
 process.env.LARK_AUTH_NATIVE_CLIENTS=JSON.stringify([client]);process.env.LARK_AUTH_NATIVE_AUTHORIZE_URL='https://auth.example.test/authorize?target=unregistered';expect(()=>larkNativeConfiguration()).toThrow()
 delete process.env.LARK_AUTH_NATIVE_AUTHORIZE_URL;expect(()=>larkNativeConfiguration()).toThrow()
})

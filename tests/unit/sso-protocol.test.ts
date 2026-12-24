import { expect,it } from 'vitest'
import { larkSsoProtocolPolicy } from '../../server/utils/lark/sso-protocol'

it('binds SSO raw parsing to exact public UUID/method and rejects inherited account, staff or service authority',()=>{
 const entry:any={uuid:'auth_sso_oidc_callback',module:'auth',method:'GET',path:'/api/lark/auth_sso_oidc_callback',auth:'public',transport:'protocol',protocolPolicy:'auth.sso.oidc',origin:{method:'GET',path:'/legacy',operationId:'SSO_OIDC_CALLBACK'}}
 expect(larkSsoProtocolPolicy(entry)).toMatchObject({method:'GET',encoding:'query',required:['state']})
 for(const change of [{auth:'session'},{auth:'browser'},{module:'docs'},{method:'POST'},{path:'/other'},{uuid:'other'},{protocolPolicy:'auth.sso.saml'},{accountContext:'deferred'},{credentialKinds:['cookie']},{staffPolicy:'auth.recovery.review'},{servicePolicy:'auth.delivery.receipt'},{routing:{fragmentUuid:'auth__sso_callback_route',parameter:'state',location:'query'}}])expect(()=>larkSsoProtocolPolicy({...entry,...change})).toThrow('SSO_PROTOCOL_BINDING_INVALID')
 const saml={...entry,uuid:'auth_sso_saml_callback',path:'/api/lark/auth_sso_saml_callback',method:'POST',protocolPolicy:'auth.sso.saml'}
 expect(larkSsoProtocolPolicy(saml)).toMatchObject({method:'POST',encoding:'form',maxBytes:131072,required:['SAMLResponse','RelayState']})
})

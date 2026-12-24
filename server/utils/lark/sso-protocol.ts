import type { ApplicationRelease } from 'mokelay-server-core/utils/application-release'
import { setResponseHeader, type H3Event } from 'h3'
import { larkApiOrigin, larkPublicOrigins } from './origins'
import { prepareProtocolRequest,finishProtocolRedirect,type ProtocolRequestPolicy } from '../protocol-request'
const policies={
 'auth.sso.oidc':{uuid:'auth_sso_oidc_callback',method:'GET',encoding:'query',maxBytes:16384,fields:['code','state','error'],required:['state']},
 'auth.sso.saml':{uuid:'auth_sso_saml_callback',method:'POST',encoding:'form',maxBytes:131072,fields:['SAMLResponse','RelayState'],required:['SAMLResponse','RelayState']},
} as const
export function larkSsoProtocolPolicy(entry:ApplicationRelease['http'][number]):ProtocolRequestPolicy {
 const policy=policies[entry.protocolPolicy as keyof typeof policies]
 if(!policy||entry.transport!=='protocol'||entry.auth!=='public'||entry.module!=='auth'||entry.uuid!==policy.uuid||entry.method!==policy.method||entry.path!=='/api/lark/'+policy.uuid||entry.routing||entry.servicePolicy||entry.staffPolicy||entry.credentialKinds||entry.accountContext)throw Error('SSO_PROTOCOL_BINDING_INVALID')
 return policy
}
export async function prepareLarkSsoCallback(event:H3Event,entry:ApplicationRelease['http'][number]){
 const values=await prepareProtocolRequest(event,larkSsoProtocolPolicy(entry))
 if(entry.protocolPolicy==='auth.sso.oidc'&&Boolean(values.code)===Boolean(values.error))throw Error('SSO_PROTOCOL_REQUEST_INVALID')
 // Incoming business cookies/selectors never promote this request to a user.
 return values
}
export function finishLarkSsoCallback(event: H3Event) {
  const path = '/auth/sso/result'
  const destination = larkApiOrigin() ? larkPublicOrigins()[0] : undefined
  const result = finishProtocolRedirect(event, path)
  if (destination) setResponseHeader(event, 'Location', new URL(path, destination).href)
  return result
}

import type { ApplicationRelease } from 'mokelay-server-core/utils/application-release'
import type { H3Event } from 'h3'
import { prepareProtocolRequest,finishProtocolRedirect,type ProtocolRequestPolicy } from '../protocol-request'
const policies={
 'auth.sso.oidc':{uuid:'d4374de8-8b60-56f4-973a-24ecd1acaac7',method:'GET',encoding:'query',maxBytes:16384,fields:['code','state','error'],required:['state']},
 'auth.sso.saml':{uuid:'e26d890f-32db-58db-bd60-0637a07578ae',method:'POST',encoding:'form',maxBytes:131072,fields:['SAMLResponse','RelayState'],required:['SAMLResponse','RelayState']},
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
export const finishLarkSsoCallback=(event:H3Event)=>finishProtocolRedirect(event,'/auth/sso/result')

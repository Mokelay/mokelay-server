import { X509Certificate } from 'node:crypto'
import type { OrchestrationHandlerOptions } from 'mokelay-server-core/utils/orchestration-schema'
import type { ExecutionContext } from 'mokelay-server-core/utils/execution-context'
import { requestApprovedJson } from 'mokelay-server-core/utils/blocks/httpRequest'
import { mokelayError } from 'mokelay-server-core/utils/mokelay-error'
import { larkApiOrigin, larkPublicOrigins } from './origins'
import { approvedAuthProvider } from './credentials'
import { createFederationTransport } from '../federation-transport'

const uuid='[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
export const larkSsoMaterialReference=new RegExp('^vault://lark/auth/sso/'+uuid+'$')
const providerCredentialReference=new RegExp('^vault://lark/auth/idp/'+uuid+'$')
const callbackPaths={oidc:'/api/lark/auth_sso_oidc_callback',saml:'/api/lark/auth_sso_saml_callback'} as const
function tenant(context:ExecutionContext){
 const value=context.principal?.tenantId??context.databaseScope?.routingTenantId
 if(!value||context.staff||context.service||context.entrypoint!=='http')throw mokelayError('RUNTIME_CAPABILITY_DENIED','联邦认证需要宿主确定的租户分区。',403)
 return value
}
async function vault(reference:string,context:ExecutionContext):Promise<Buffer>{
 const tenantId=tenant(context),result=await requestApprovedJson(approvedAuthProvider('LARK_AUTH_VAULT_RESOLVE_URL','LARK_AUTH_VAULT_API_TOKEN',8192),{body:{reference,tenant_id:tenantId}},context)
 const data=result.data as Record<string,unknown>|null
 if(result.status!==200||result.errorCode||!data||typeof data!=='object'||Array.isArray(data)||Object.keys(data).sort().join(',')!=='reference,secret_base64,tenant_id'||data.reference!==reference||data.tenant_id!==tenantId||typeof data.secret_base64!=='string'||data.secret_base64.length>4096||!/^[A-Za-z0-9+/]+={0,2}$/.test(data.secret_base64))throw mokelayError('RUNTIME_CONTEXT_INVALID','联邦认证临时凭据不可用。',503)
 const bytes=Buffer.from(data.secret_base64,'base64')
 if(!bytes.length||bytes.length>2048||bytes.toString('base64')!==data.secret_base64)throw mokelayError('RUNTIME_CONTEXT_INVALID','联邦认证凭据格式无效。',503)
 return bytes
}
export async function resolveLarkSsoMaterial(reference:string,context:ExecutionContext){
 if(!larkSsoMaterialReference.test(reference))throw mokelayError('RUNTIME_CAPABILITY_DENIED','联邦认证材料引用未获授权。',403)
 return vault(reference,context)
}
/** Host egress registry grants endpoints/issuers/credential references by tenant.
 * Provider scope, enablement, version, mappings and grants remain DSL decisions. */
export const resolveLarkFederationProfile:NonNullable<OrchestrationHandlerOptions['resolveFederationProfile']>=async(profile,module,context)=>{
 if(module!=='auth')throw mokelayError('RUNTIME_CAPABILITY_DENIED','当前模块未获联邦认证能力。',403)
 const tenantId=tenant(context),loopbackTest=process.env.LARK_AUTH_IDP_ALLOW_LOOPBACK_TEST==='1'
 try{
  const registry=JSON.parse(process.env.LARK_AUTH_IDP_EGRESS_JSON??'null'),policy=registry?.tenants?.[tenantId]
  if(registry?.version!==1||!policy||!Array.isArray(policy.endpoints)||!Array.isArray(policy.issuers)||!policy.credentials||typeof policy.credentials!=='object'||Array.isArray(policy.credentials)||!policy.issuers.includes(profile.issuer))throw Error('unapproved')
  const endpoints=profile.protocol==='oidc'?[profile.authorizationEndpoint,profile.tokenEndpoint,profile.jwksUri]:[profile.ssoUrl]
  if(endpoints.some(url=>typeof url!=='string'||!policy.endpoints.includes(url)))throw Error('unapproved')
  const apiOrigin=larkApiOrigin(),origins=apiOrigin?[apiOrigin]:larkPublicOrigins()
  const origin=new URL(process.env.LARK_AUTH_SSO_CALLBACK_ORIGIN??apiOrigin??'')
  if(origin.href!==origin.origin+'/'||!origins.includes(origin.origin)||(origin.protocol!=='https:'&&!(loopbackTest&&origin.protocol==='http:'&&['127.0.0.1','[::1]'].includes(origin.hostname))))throw Error('callback')
  const redirectUri=origin.origin+callbackPaths[profile.protocol]
  const transport=await createFederationTransport(endpoints as string[],{deadline:context.deadline??Date.now()+15000,signal:context.signal,allowLoopbackTest:loopbackTest})
  let clientSecret:string|undefined
  if(profile.protocol==='oidc'){
   if(!profile.credentialRef||!providerCredentialReference.test(profile.credentialRef)||policy.credentials[profile.credentialRef]!==profile.clientId)throw Error('credential')
   const issuer=new URL(profile.issuer)
   if(issuer.username||issuer.password||issuer.hash||issuer.search||(issuer.protocol!=='https:'&&!(loopbackTest&&issuer.protocol==='http:'&&['127.0.0.1','[::1]'].includes(issuer.hostname))))throw Error('issuer')
   const bytes=await vault(profile.credentialRef,context)
   try{clientSecret=new TextDecoder('utf-8',{fatal:true}).decode(bytes);if(clientSecret.length<16||clientSecret.length>1024||/[\x00-\x1f\x7f]/.test(clientSecret))throw Error('credential')}finally{bytes.fill(0)}
  }else{
   if(!process.env.LARK_AUTH_SAML_ENTITY_ID||profile.clientId!==process.env.LARK_AUTH_SAML_ENTITY_ID)throw Error('audience')
   if(!profile.certificate||!/^[\s]*-----BEGIN CERTIFICATE-----/.test(profile.certificate)||profile.certificate.includes('PRIVATE KEY')||(profile.certificate.match(/BEGIN CERTIFICATE/g)??[]).length!==1)throw Error('certificate')
   const cert=new X509Certificate(profile.certificate),now=Date.now()
   if(cert.publicKey.asymmetricKeyType!=='rsa'||(cert.publicKey.asymmetricKeyDetails?.modulusLength??0)<2048||Date.parse(cert.validFrom)>now||Date.parse(cert.validTo)<=now)throw Error('certificate')
  }
  return{...profile,redirectUri,algorithms:['RS256','ES256','PS256'],loopbackTest,clientSecret,fetch:transport}
 }catch{throw mokelayError('RUNTIME_CAPABILITY_DENIED','身份源端点、签发方、证书或凭据未获当前租户宿主批准。',403)}
}

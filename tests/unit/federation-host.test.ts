import { createServer } from 'node:http'
import { randomBytes, randomUUID } from 'node:crypto'
import { expect,it } from 'vitest'
import { createExecutionContext } from 'mokelay-server-core/utils/execution-context'
import { resolveLarkFederationProfile,resolveLarkSsoMaterial } from '../../server/utils/lark/federation'
import { resolveLarkCredential } from '../../server/utils/lark/application'

it('resolves exact tenant-approved issuer, endpoints and client credentials over actual bounded vault HTTP',async()=>{
 const idp='vault://lark/auth/idp/'+randomUUID(),material='vault://lark/auth/sso/'+randomUUID(),requests:any[]=[],saved:Record<string,string|undefined>={}
 let wrongTenant=false
 const server=createServer(async(req,res)=>{
  let raw='';for await(const chunk of req)raw+=chunk
  const body=JSON.parse(raw);requests.push({reference:body.reference,tenant_id:body.tenant_id})
  res.setHeader('content-type','application/json')
  res.end(JSON.stringify({reference:body.reference,tenant_id:wrongTenant?'18':body.tenant_id,secret_base64:Buffer.from(body.reference===idp?'controlled-client-secret':JSON.stringify({state:'a'.repeat(43),nonce:'b'.repeat(43),verifier:'c'.repeat(43)})).toString('base64')}))
 })
 await new Promise<void>(done=>server.listen(0,'127.0.0.1',done));const base=`http://127.0.0.1:${(server.address() as {port:number}).port}`
 const profile={protocol:'oidc' as const,issuer:base,clientId:'client',credentialRef:idp,authorizationEndpoint:base+'/authorize',tokenEndpoint:base+'/token',jwksUri:base+'/jwks'}
 const values={LARK_AUTH_IDP_ALLOW_LOOPBACK_TEST:'1',LARK_AUTH_IDP_EGRESS_JSON:JSON.stringify({version:1,tenants:{'17':{issuers:[base],endpoints:[profile.authorizationEndpoint,profile.tokenEndpoint,profile.jwksUri],credentials:{[idp]:'client'}}}}),LARK_AUTH_VAULT_RESOLVE_URL:base+'/vault',LARK_AUTH_SSO_CALLBACK_ORIGIN:base,LARK_PUBLIC_ORIGINS:base,LARK_ORGANIZATION_SCOPE_KEY_B64:randomBytes(32).toString('base64')}
 for(const[key,value]of Object.entries(values)){saved[key]=process.env[key];process.env[key]=value}
 const context=createExecutionContext({entrypoint:'http',protocol:{binding:'auth.sso.oidc'},databaseScope:{authFlow:'pre_auth',routingTenantId:'17'}})
 try{
  const approved=await resolveLarkFederationProfile(profile,'auth',context)
  expect(approved.redirectUri).toBe(base+'/api/lark/d4374de8-8b60-56f4-973a-24ecd1acaac7');expect(approved.clientSecret).toBe('controlled-client-secret')
  expect(JSON.parse(Buffer.from(await resolveLarkSsoMaterial(material,context)).toString()).state).toHaveLength(43)
  expect(requests).toEqual([{reference:idp,tenant_id:'17'},{reference:material,tenant_id:'17'}])
  for(const change of [{clientId:'other'},{credentialRef:'vault://lark/auth/idp/'+randomUUID()},{tokenEndpoint:base+'/not-approved'},{issuer:'https://other.example.test'}])await expect(resolveLarkFederationProfile({...profile,...change},'auth',context)).rejects.toMatchObject({data:{code:'RUNTIME_CAPABILITY_DENIED'}})
  await expect(resolveLarkFederationProfile(profile,'docs',context)).rejects.toThrow()
  await expect(resolveLarkFederationProfile(profile,'auth',createExecutionContext({...context,databaseScope:{authFlow:'pre_auth',routingTenantId:'18'}}))).rejects.toThrow()
  await expect(resolveLarkSsoMaterial(idp,context)).rejects.toThrow()
  await expect(resolveLarkCredential('lark.organization.scope','decrypt','organization',context)).rejects.toThrow()
  const principal=createExecutionContext({entrypoint:'http',principal:{tenantId:'17'}})
  expect(await resolveLarkCredential('lark.organization.scope','encrypt','organization',principal)).toHaveLength(32)
  await expect(resolveLarkCredential('lark.organization.scope','encrypt','auth',principal)).rejects.toThrow()
  wrongTenant=true;await expect(resolveLarkFederationProfile(profile,'auth',context)).rejects.toThrow();await expect(resolveLarkSsoMaterial(material,context)).rejects.toThrow()
  wrongTenant=false;process.env.LARK_AUTH_IDP_ALLOW_LOOPBACK_TEST='0';await expect(resolveLarkFederationProfile(profile,'auth',context)).rejects.toThrow()
 }finally{server.closeAllConnections();await new Promise<void>(done=>server.close(()=>done()));for(const[key,value]of Object.entries(saved))if(value===undefined)delete process.env[key];else process.env[key]=value}
})

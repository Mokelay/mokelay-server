import { roleProbe, expectRoleDenied } from '../helpers/lark-role-probe'
import { openWorkerDatabase, type WorkerDatabase } from '../../server/utils/lark/worker'
import { startControlledDns } from '../helpers/lark-dns'
import { createCipheriv, createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { readFile, mkdtemp, rm } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { resolve, join } from 'node:path'
import { tmpdir } from 'node:os'
import { SignJWT, generateKeyPair, exportJWK } from 'jose'
import postgres from 'postgres'
import { beforeAll, beforeEach, afterEach, afterAll, expect, it } from 'vitest'
import { authService } from '../helpers/lark-auth'
import { auditedFetch as fetch, recordLarkEvidence } from '../helpers/lark-evidence'
import { authWorker } from '../helpers/lark-auth-worker'
import { createSamlIssuer } from '../helpers/lark-saml'
import { inflateRawSync } from 'node:zlib'
import { hashPassword } from 'mokelay-server-core/utils/password'
import { startLarkWeb, startLarkWorker, stopLarkProcess } from '../helpers/lark-process'

let service: Awaited<ReturnType<typeof authService>>, workerSql: WorkerDatabase, issuer: string
let signing: Awaited<ReturnType<typeof generateKeyPair>>, attacker: Awaited<ReturnType<typeof generateKeyPair>>, jwk: unknown
const routes: Record<string,string>={}, saved: Record<string,string|undefined>={}
const lookup=randomBytes(32), identifierKey=randomBytes(32), clientSecret='controlled-client-secret-with-enough-entropy'
const vault=new Map<string,{tenant:string,secret:Buffer}>(), tombstones=new Set<string>(), codes=new Map<string,{query:URLSearchParams,subject:string,mode:string}>()
let exchanges=0, tokenHook: (()=>Promise<void>)|undefined
let saml:ReturnType<typeof createSamlIssuer>
let verifier:string
const password='SSO administrator local password with enough entropy!'
const provider=createServer(async(request,response)=>{
 try {
  response.setHeader('content-type','application/json')
  const reply=(data:unknown,status=200)=>{response.statusCode=status;response.end(JSON.stringify(data))}
  if(request.url==='/jwks'){reply({keys:[jwk]});return}
  let raw='';for await(const chunk of request)raw+=chunk
  if(request.url==='/token'){
   exchanges++;const form=new URLSearchParams(raw),code=codes.get(form.get('code')??'')
   if(tokenHook)await tokenHook()
   if(!code||(!/^Basic /i.test(request.headers.authorization??'')||Buffer.from((request.headers.authorization??'').slice(6),'base64').toString().split(':').map(decodeURIComponent).join(':')!=='test-client:'+clientSecret)||form.get('redirect_uri')!==service.base+routes.SSO_OIDC_CALLBACK||createHash('sha256').update(form.get('code_verifier')??'').digest('base64url')!==code.query.get('code_challenge')){reply({error:'invalid_grant'},400);return}
   codes.delete(form.get('code')!);const now=Math.floor(Date.now()/1000)
   const claims={iss:issuer,aud:'test-client',sub:code.subject,iat:now,exp:now+300,auth_time:now,nonce:code.query.get('nonce'),amr:['pwd'],acr:'urn:test:mfa'}
   if(code.mode==='nonce')claims.nonce='wrong';if(code.mode==='audience')claims.aud='other';if(code.mode==='issuer')claims.iss='https://wrong.example.test';if(code.mode==='stale')claims.auth_time=now-400
   const token=await new SignJWT(claims).setProtectedHeader({alg:'RS256',kid:'controlled'}).sign(code.mode==='signature'?attacker.privateKey:signing.privateKey)
   reply({token_type:'Bearer',access_token:'must-never-be-persisted',id_token:token});return
  }
  const body=JSON.parse(raw)
  if(request.url==='/vault-create'){
   if(tombstones.has(body.reference)||Date.parse(body.expires_at)<=Date.now()){reply({},409);return}
   if(vault.has(body.reference)){reply({},409);return}
   vault.set(body.reference,{tenant:body.tenant_id,secret:Buffer.from(JSON.stringify(body.secret))});reply({reference:body.reference,tenant_id:body.tenant_id,created:true},201);return
  }
  if(request.url==='/vault-delete'){
   const value=vault.get(body.reference);if(value&&value.tenant!==body.tenant_id){reply({},403);return}
   vault.delete(body.reference);tombstones.add(body.reference);reply({reference:body.reference,tenant_id:body.tenant_id,deleted:true});return
  }
  if(request.url==='/vault'){
   const value=vault.get(body.reference);if(!value||value.tenant!==body.tenant_id){reply({},403);return}
   reply({reference:body.reference,tenant_id:value.tenant,secret_base64:value.secret.toString('base64')});return
  }
  if(request.url==='/delivery'){reply({accepted:true,message_id:randomUUID()},202);return}
  reply({},404)
 }catch{response.statusCode=500;response.end('{}')}
})
function env(key:string,value:string){if(!(key in saved))saved[key]=process.env[key];process.env[key]=value}
let domainDns:Awaited<ReturnType<typeof startControlledDns>>
beforeAll(async()=>{
 domainDns=await startControlledDns();env('LARK_ORGANIZATION_DNS_SERVERS_JSON',JSON.stringify([domainDns.address]));env('LARK_ORGANIZATION_DOMAIN_KEY_B64',randomBytes(32).toString('base64'));env('LARK_ORGANIZATION_CURSOR_KEY_B64',randomBytes(32).toString('base64'))
 verifier=await hashPassword(password,{algorithm:'argon2id',memoryKiB:19456,iterations:2})
 saml=createSamlIssuer();env('LARK_AUTH_SAML_ENTITY_ID','https://lark-sp.example.test/entity')
 signing=await generateKeyPair('RS256');attacker=await generateKeyPair('RS256');jwk={...await exportJWK(signing.publicKey),kid:'controlled',alg:'RS256',use:'sig'}
 await new Promise<void>(done=>provider.listen(0,'127.0.0.1',done));issuer=`http://127.0.0.1:${(provider.address() as {port:number}).port}`
 for(const[k,v]of Object.entries({LARK_AUTH_IDP_ALLOW_LOOPBACK_TEST:'1',LARK_AUTH_IDP_EGRESS_JSON:'{"version":1,"tenants":{}}',LARK_AUTH_LOOKUP_KEY_B64:lookup.toString('base64'),LARK_AUTH_IDENTIFIER_KEY_B64:identifierKey.toString('base64'),LARK_AUTH_SESSION_KEY_B64:randomBytes(32).toString('base64'),LARK_AUTH_HINT_KEY_B64:randomBytes(32).toString('base64'),LARK_AUTH_DELIVERY_KEY_B64:randomBytes(32).toString('base64'),LARK_ORGANIZATION_SCOPE_KEY_B64:randomBytes(32).toString('base64'),LARK_AUTH_VAULT_RESOLVE_URL:issuer+'/vault',LARK_AUTH_SSO_VAULT_CREATE_URL:issuer+'/vault-create',LARK_AUTH_VAULT_DELETE_URL:issuer+'/vault-delete',LARK_AUTH_DELIVERY_URL:issuer+'/delivery'}))env(k,v)
 service=await authService();workerSql=await openWorkerDatabase(service.db.workerUrl, 2);env('LARK_AUTH_SSO_CALLBACK_ORIGIN',service.base)
 for(const entry of JSON.parse(await readFile('server/assets/lark/manifest.json','utf8')).http)routes[entry.origin.operationId]=entry.path
},120_000)
beforeEach(async()=>{domainDns.answers.clear();domainDns.queries.length=0;vault.clear();tombstones.clear();codes.clear();exchanges=0;tokenHook=undefined;env('LARK_AUTH_IDP_EGRESS_JSON','{"version":1,"tenants":{}}');await service.db.admin`TRUNCATE feishu_admin.tenant,feishu_admin.browser_session,feishu_admin.login_identifier,feishu_admin.auth_event,feishu_admin.auth_idempotency,feishu_admin.auth_rate_limit_bucket,feishu_admin.platform_job,feishu_admin.platform_consumer_receipt CASCADE`})
afterEach(async()=>{tokenHook=undefined;recordLarkEvidence('database',{transactions:await service.db.admin`SELECT public_id,status,is_test,provider_version,verified_account_id,failure_code,cleanup_completed_at FROM feishu_admin.sso_auth_transaction ORDER BY id`,flows:await service.db.admin`SELECT public_id,state,first_factor_method,sso_transaction_public_id FROM feishu_admin.auth_flow ORDER BY id`,replay:await service.db.admin`SELECT transaction_id FROM feishu_admin.sso_replay_record`,sessions:await service.db.admin`SELECT public_id,auth_method,auth_level,sso_transaction_id FROM feishu_admin.login_session`})})
afterAll(async()=>{if(domainDns)await domainDns.close();if(workerSql)await workerSql.end();if(service)await service.close();saml?.close();provider.closeAllConnections();await new Promise<void>(done=>provider.close(()=>done()));for(const[k,v]of Object.entries(saved))if(v===undefined)delete process.env[k];else process.env[k]=v})
type Browser=Awaited<ReturnType<typeof service.browser>>
const documented=new Set(['ADMIN_PROVIDER_LIST','ADMIN_PROVIDER_CREATE','ADMIN_PROVIDER_UPDATE','ADMIN_PROVIDER_TEST','ADMIN_PROVIDER_TEST_START','ADMIN_PROVIDER_ENABLE','ADMIN_PROVIDER_DISABLE','ADMIN_FEDERATED_BIND','SSO_START','SSO_CANCEL','SSO_OIDC_CALLBACK','SSO_SAML_CALLBACK'])
async function documentCall(operation:string,input:unknown,credentials:Record<string,string>={},key=randomUUID()){
 const directory=resolve(process.env.LARK_SPEC_ROOT??'../../../mokelay-lark-workspace','design/auth/tech-doc/api'),temp=await mkdtemp(join(tmpdir(),'lark-sso-curl-')),headerFile=join(temp,'response.headers')
 const get=['ADMIN_PROVIDER_LIST','SSO_OIDC_CALLBACK'].includes(operation),form=operation==='SSO_SAML_CALLBACK',env:NodeJS.ProcessEnv={...process.env,...credentials,LARK_BASE_URL:service.base,LARK_ORIGIN:service.base,LARK_IDEMPOTENCY_KEY:key,LARK_RESPONSE_HEADERS:headerFile}
 if(get||form){for(const[k,v]of Object.entries(input as Record<string,unknown>))if(v!==undefined&&v!==null)env[(form?'LARK_FORM_':'LARK_QUERY_')+k.toUpperCase()]=String(v)}
 else env.LARK_REQUEST_JSON=JSON.stringify(input)
 try{
  let output:string
  try{output=(await promisify(execFile)('sh',[join(directory,'dsl-calls.sh'),operation],{env,timeout:15000,maxBuffer:1024*1024})).stdout}
  catch(error){const failure=error as {stdout?:string};if(!failure.stdout)throw new Error('Generated SSO command failed without a response: '+operation);output=failure.stdout}
  const raw=await readFile(headerFile,'utf8'),status=Number(/^HTTP\/\S+ (\d+)/m.exec(raw)?.[1]),headers=new Headers()
  for(const line of raw.split(/\r?\n/)){const colon=line.indexOf(':');if(colon>0)headers.append(line.slice(0,colon),line.slice(colon+1).trim())}
  const body=JSON.parse(output),response=new Response(get||form?'':JSON.stringify(body),{status,headers})
  recordLarkEvidence('http',{source:'generated-curl',operationId:operation,request:{method:get?'GET':'POST',path:routes[operation],...(get?{query:input}:{body:input})},response:{status,headers:Object.fromEntries(headers),body:form||operation==='SSO_OIDC_CALLBACK'?{omitted:'Protocol redirect'}:body}})
  recordLarkEvidence('documentation',{operationId:operation,openapiSha256:createHash('sha256').update(await readFile(join(directory,'openapi.json'))).digest('hex'),callsSha256:createHash('sha256').update(await readFile(join(directory,'dsl-calls.sh'))).digest('hex')})
  return{response,body,cookie:headers.get('set-cookie')?.split(';')[0]}
 }finally{await rm(temp,{recursive:true,force:true})}
}
async function post(b:Browser,operation:string,body:unknown,key=randomUUID(),headers:Record<string,string>={}){
 if(documented.has(operation))return documentCall(operation,body,{LARK_BROWSER_COOKIE:b.cookie,LARK_CSRF_TOKEN:b.csrf,...(headers['x-account-context']?{LARK_X_ACCOUNT_CONTEXT:headers['x-account-context'],LARK_ACCOUNT_COOKIE:headers.cookie!.slice(b.cookie.length+2)}:{})},key)
 const response=await fetch(service.base+routes[operation],{method:'POST',headers:{'content-type':'application/json',origin:service.base,cookie:b.cookie,'x-csrf-token':b.csrf,'idempotency-key':key,...headers},body:JSON.stringify(body)})
 return{response,body:await response.json(),cookie:response.headers.get('set-cookie')?.split(';')[0]}
}
function success(result:any){expect(result.body,JSON.stringify(result.body)).toMatchObject({ok:true});return result.body.data}
async function flow(browser:Browser){return success(await post(browser,'AUTH_FLOW_CREATE',{intent:'login',return_path:'/docs',remember_me:false})).flow_id as string}
async function fixture(){
 const browser=await service.browser(),flowId=await flow(browser),account=await service.account(browser),db=service.db.admin
 const [tenant]=await db`SELECT id,code FROM feishu_admin.tenant WHERE id=${account.tenant.id}`
 const [scope]=await db`INSERT INTO feishu_admin.scope_set(tenant_id,name,domain,base_mode) VALUES (${tenant!.id},'Controlled provider scope','people','all') RETURNING id`
 const ref='vault://lark/auth/idp/'+randomUUID();vault.set(ref,{tenant:tenant!.id,secret:Buffer.from(clientSecret)})
 const [idp]=await db`INSERT INTO feishu_admin.identity_provider(tenant_id,name,protocol,issuer,client_id,secret_ref,metadata,scope_id,enabled,configuration_version,tested_version,mfa_trust_mapping) VALUES (${tenant!.id},'Controlled OIDC','oidc',${issuer},'test-client',${ref},${db.json({authorization_endpoint:issuer+'/authorize',token_endpoint:issuer+'/token',jwks_uri:issuer+'/jwks',saml_sso_url:null,saml_certificate_pem:null})},${scope!.id},true,1,1,${db.json({values:[]})}) RETURNING id,public_id`
 await db`INSERT INTO feishu_admin.member_federated_identity(tenant_id,provider_id,member_id,tenant_account_id,subject,verification_source) VALUES (${tenant!.id},${idp!.id},${account.member.id},${account.account.id},'Exact-Subject','directory')`
 const registry=JSON.parse(process.env.LARK_AUTH_IDP_EGRESS_JSON!);registry.tenants[tenant!.id]={endpoints:['/authorize','/token','/jwks'].map(path=>issuer+path),issuers:[issuer],credentials:{[ref]:'test-client'}};env('LARK_AUTH_IDP_EGRESS_JSON',JSON.stringify(registry))
 const email=randomUUID()+'@example.test',hash=createHmac('sha256',lookup).update('auth.identifier.v1:email:email:exact-local:'+email).digest('base64url'),nonce=randomBytes(12),cipher=createCipheriv('aes-256-gcm',identifierKey,nonce);cipher.setAAD(Buffer.from('auth.identifier.v1:'+hash));const bytes=Buffer.concat([cipher.update(email),cipher.final()]),encoded=Buffer.from('v1.'+Buffer.concat([nonce,cipher.getAuthTag(),bytes]).toString('base64url'))
 const [identifier]=await db`INSERT INTO feishu_admin.login_identifier(kind,issuer,normalized_hmac,ciphertext,key_ref) VALUES ('email','email:exact-local',${hash},${encoded},'lark.auth.identifier') RETURNING id`
 const [flowRow]=await db`SELECT id FROM feishu_admin.auth_flow WHERE public_id=${flowId}`
 await db`INSERT INTO feishu_admin.tenant_account_identifier(tenant_id,tenant_account_id,identifier_id,verified_at,bound_at,verification_flow_id) VALUES (${tenant!.id},${account.account.id},${identifier!.id},now(),now(),${flowRow!.id})`
 return{browser,flowId,account,tenant:tenant!,provider:idp!,scope:scope!,email}
}
async function start(f:Awaited<ReturnType<typeof fixture>>,key=randomUUID(),protocol='oidc'){
 const result=await post(f.browser,'SSO_START',{flow_id:f.flowId,tenant_code:f.tenant.code,provider_id:f.provider.public_id},key),data=success(result)
 expect(result.cookie).toBeUndefined();expect(data.protocol).toBe(protocol);const url=new URL(data.redirect_url);expect(url.origin).toBe(issuer);if(protocol==='oidc')expect(url.searchParams.get('code_challenge_method')).toBe('S256');return{data,query:url.searchParams,key}
}
async function callback(started:Awaited<ReturnType<typeof start>>,mode='valid',subject='Exact-Subject'){
 const code=randomUUID();codes.set(code,{query:started.query,subject,mode});const url=service.base+routes.SSO_OIDC_CALLBACK+'?'+new URLSearchParams({code,state:started.query.get('state')!})
 const {response}=await documentCall('SSO_OIDC_CALLBACK',{code,state:started.query.get('state')!});expect(response.status).toBe(303);expect(response.headers.get('location')).toBe('/auth/sso/result');expect(response.headers.get('set-cookie')).toBeNull();expect(response.headers.get('referrer-policy')).toBe('no-referrer');return{url,response}
}
it('LARK-AUTH-SSO-001: real OIDC PKCE, signed callback and original browser login persist scoped proof and session',async()=>{
 const f=await fixture(),s=await start(f);await callback(s)
 expect((await service.db.admin`SELECT status,verified_account_id FROM feishu_admin.sso_auth_transaction WHERE public_id=${s.data.transaction_id}`)[0]).toMatchObject({status:'verified',verified_account_id:f.account.account.id})
 recordLarkEvidence('database',{protocolProof:{path:routes.SSO_OIDC_CALLBACK,transactionId:s.data.transaction_id,status:'verified',verifiedAccountId:f.account.account.id}})
 const selected=await post(f.browser,'AUTH_ACCOUNT_SELECT',{flow_id:f.flowId,account_id:f.account.account.public_id});expect(success(selected).next_action).toBe('COMPLETE')
 const completed=await post(f.browser,'AUTH_COMPLETE',{flow_id:f.flowId});expect(success(completed)).toMatchObject({account_id:f.account.account.public_id,auth_level:'single'});expect(completed.cookie).toBeTruthy()
 expect((await service.db.admin`SELECT auth_method,sso_transaction_id FROM feishu_admin.login_session WHERE public_id=${completed.body.data.context_id}`)[0]).toMatchObject({auth_method:'oidc',sso_transaction_id:expect.any(String)})
 expect((await service.db.admin`SELECT status FROM feishu_admin.sso_auth_transaction WHERE public_id=${s.data.transaction_id}`)[0]!.status).toBe('consumed')
 const headers={cookie:f.browser.cookie+'; '+completed.cookie,'x-account-context':completed.body.data.context_id}
 expect(await(await fetch(service.base+routes.DEVICES_LIST,{headers})).json()).toMatchObject({ok:true})
 const contexts=async(cookie:string)=>(await fetch(service.base+routes.SESSION_CONTEXTS,{headers:{cookie}})).json()
 expect(await contexts(headers.cookie)).toMatchObject({ok:true,data:{contexts:[{context_id:completed.body.data.context_id}]}})
 const other=await service.account(f.browser,{provenPassword:true})
 const combined=other.cookie+'; '+completed.cookie
 await service.db.admin`UPDATE feishu_admin.identity_provider SET enabled=false WHERE id=${f.provider.id}`
 expect(await(await fetch(service.base+routes.DEVICES_LIST,{headers})).json()).toMatchObject({ok:false,error:{code:'SSO_NOT_AVAILABLE'}})
 expect(await contexts(headers.cookie)).toEqual({ok:true,data:{contexts:[]}})
 expect(await contexts(combined)).toMatchObject({ok:true,data:{contexts:[{context_id:other.session.public_id}]}})
 expect((await service.db.admin`SELECT revoked_at,revoked_reason FROM feishu_admin.login_session WHERE public_id=${completed.body.data.context_id}`)[0]).toEqual({revoked_at:null,revoked_reason:null})
},30000)
it('LARK-AUTH-SSO-002: forged signatures, mismatched nonce/audience/issuer, stale authentication and unknown subjects cannot create account proof',async()=>{
 for(const mode of ['signature','nonce','audience','issuer','stale','subject']){
  const f=await fixture(),s=await start(f);await callback(s,mode,mode==='subject'?'exact-subject':'Exact-Subject')
  expect((await service.db.admin`SELECT status FROM feishu_admin.sso_auth_transaction WHERE public_id=${s.data.transaction_id}`)[0]!.status,mode).toBe('failed')
  expect(await service.db.admin`SELECT a.id FROM feishu_admin.auth_flow_account a JOIN feishu_admin.auth_flow f ON a.flow_id=f.id WHERE f.public_id=${f.flowId}`).toHaveLength(0)
 }
},30000)
it('LARK-AUTH-SSO-003: duplicate callbacks exchange only once; cancellation wins over an in-flight protocol result',async()=>{
 const f=await fixture(),s=await start(f);let release!:()=>void,entered!:()=>void;const ready=new Promise<void>(done=>entered=done),wait=new Promise<void>(done=>release=done);tokenHook=async()=>{entered();await wait}
 const pending=callback(s);await ready
 try{
  const duplicate=await callback(s);expect(duplicate.response.status).toBe(303);expect(exchanges).toBe(1)
  success(await post(f.browser,'SSO_CANCEL',{flow_id:f.flowId,transaction_id:s.data.transaction_id}))
 }finally{release();await pending}
 expect((await service.db.admin`SELECT status FROM feishu_admin.sso_auth_transaction WHERE public_id=${s.data.transaction_id}`)[0]!.status).toBe('cancelled')
 expect(await service.db.admin`SELECT id FROM feishu_admin.auth_flow_account`).toHaveLength(0)
},30000)
it('LARK-AUTH-SSO-004: one-time redirects are not replayed and a different browser cannot cancel or claim the flow',async()=>{
 const f=await fixture(),s=await start(f),foreign=await service.browser()
 expect((await post(f.browser,'SSO_START',{flow_id:f.flowId,tenant_code:f.tenant.code,provider_id:f.provider.public_id},s.key)).body).toMatchObject({ok:false,error:{code:'SSO_REDIRECT_UNAVAILABLE'}})
 expect((await post(foreign,'SSO_CANCEL',{flow_id:f.flowId,transaction_id:s.data.transaction_id})).body.ok).toBe(false)
 await callback(s)
 expect((await post(foreign,'AUTH_ACCOUNT_SELECT',{flow_id:f.flowId,account_id:f.account.account.public_id})).body.ok).toBe(false)
 expect((await service.db.admin`SELECT status FROM feishu_admin.sso_auth_transaction WHERE public_id=${s.data.transaction_id}`)[0]!.status).toBe('verified')
},30000)
it('LARK-AUTH-SSO-JOB-001: a real Worker clears only expired protocol material and persists a fenced cleanup receipt',async()=>{
 const f=await fixture(),s=await start(f),db=service.db.admin
 const [transaction]=await db`SELECT pkce_verifier_ref FROM feishu_admin.sso_auth_transaction WHERE public_id=${s.data.transaction_id}`;expect(vault.has(transaction!.pkce_verifier_ref)).toBe(true)
 await db`UPDATE feishu_admin.sso_auth_transaction SET expires_at=now()-interval '1 second' WHERE public_id=${s.data.transaction_id}`
 await db`UPDATE feishu_admin.platform_job SET available_at=now() WHERE kind='auth.sso_cleanup'`
 const events:unknown[]=[],worker=authWorker('auth.sso_cleanup', workerSql,'sso-cleanup-test',service.application.snapshot,service.application.runtime,event=>events.push(event))
 expect(await worker.runOnce()).toBe(true);expect(events).toContainEqual(expect.objectContaining({event:'completed',kind:'auth.sso_cleanup'}));expect(vault.has(transaction!.pkce_verifier_ref)).toBe(false);expect(tombstones.has(transaction!.pkce_verifier_ref)).toBe(true)
 expect((await db`SELECT cleanup_completed_at FROM feishu_admin.sso_auth_transaction WHERE public_id=${s.data.transaction_id}`)[0]!.cleanup_completed_at).not.toBeNull();recordLarkEvidence('worker',{events})
},30000)
async function samlFixture(){
 const f=await fixture(),db=service.db.admin,samlIssuer='https://controlled-saml.example.test/issuer'
 await db`UPDATE feishu_admin.identity_provider SET protocol='saml',issuer=${samlIssuer},client_id=NULL,secret_ref=NULL,metadata=${db.json({authorization_endpoint:null,token_endpoint:null,jwks_uri:null,saml_sso_url:issuer+'/saml',saml_certificate_pem:saml.certificate})} WHERE id=${f.provider.id}`
 const registry=JSON.parse(process.env.LARK_AUTH_IDP_EGRESS_JSON!);registry.tenants[f.tenant.id].issuers.push(samlIssuer);registry.tenants[f.tenant.id].endpoints.push(issuer+'/saml');env('LARK_AUTH_IDP_EGRESS_JSON',JSON.stringify(registry))
 return{...f,samlIssuer}
}
async function samlCallback(f:Awaited<ReturnType<typeof samlFixture>>,s:Awaited<ReturnType<typeof start>>,changes:Record<string,string>={},tamper?:string){
 const request=inflateRawSync(Buffer.from(s.query.get('SAMLRequest')!,'base64')).toString(),requestId=/\bID="([^"]+)"/.exec(request)![1]!
 let xml=saml.response({issuer:f.samlIssuer,audience:'https://lark-sp.example.test/entity',recipient:service.base+routes.SSO_SAML_CALLBACK,requestId,subject:'Exact-Subject',...changes})
 if(tamper==='subject')xml=xml.replace('Exact-Subject','Attacker');if(tamper==='dtd')xml='<!DOCTYPE Response [<!ENTITY x SYSTEM "file:///etc/passwd">]>'+xml
 const {response}=await documentCall('SSO_SAML_CALLBACK',{SAMLResponse:Buffer.from(xml).toString('base64'),RelayState:s.query.get('RelayState')!})
 expect(response.status).toBe(303);expect(response.headers.get('location')).toBe('/auth/sso/result');expect(response.headers.get('set-cookie')).toBeNull();return response
}
it('LARK-AUTH-SSO-SAML-001: cross-site form POST validates double signatures without cookies and the original browser completes login',async()=>{
 const f=await samlFixture(),s=await start(f,undefined,'saml');await samlCallback(f,s)
 expect((await service.db.admin`SELECT status,verified_account_id FROM feishu_admin.sso_auth_transaction WHERE public_id=${s.data.transaction_id}`)[0]).toMatchObject({status:'verified',verified_account_id:f.account.account.id})
 recordLarkEvidence('database',{protocolProof:{path:routes.SSO_SAML_CALLBACK,transactionId:s.data.transaction_id,status:'verified',verifiedAccountId:f.account.account.id}})
 expect(success(await post(f.browser,'AUTH_ACCOUNT_SELECT',{flow_id:f.flowId,account_id:f.account.account.public_id})).next_action).toBe('COMPLETE')
 const completed=await post(f.browser,'AUTH_COMPLETE',{flow_id:f.flowId});expect(success(completed)).toMatchObject({auth_level:'single'});expect(completed.cookie).toBeTruthy()
 expect((await service.db.admin`SELECT auth_method FROM feishu_admin.login_session WHERE public_id=${completed.body.data.context_id}`)[0]!.auth_method).toBe('saml')
},30000)
it('LARK-AUTH-SSO-SAML-002: wrong audience, recipient, request correlation, altered signatures and DTD never produce proof',async()=>{
 for(const mode of ['audience','recipient','requestId','subject','dtd']){
  const f=await samlFixture(),s=await start(f,undefined,'saml');await samlCallback(f,s,['subject','dtd'].includes(mode)?{}:{[mode]:'https://wrong.example.test'},mode)
  expect((await service.db.admin`SELECT status FROM feishu_admin.sso_auth_transaction WHERE public_id=${s.data.transaction_id}`)[0]!.status,mode).toBe('failed')
  expect(await service.db.admin`SELECT a.id FROM feishu_admin.auth_flow_account a JOIN feishu_admin.auth_flow f ON a.flow_id=f.id WHERE f.public_id=${f.flowId}`).toHaveLength(0)
 }
},30000)
function totpAt(secret:Buffer,step:number){const bytes=Buffer.alloc(8);bytes.writeBigUInt64BE(BigInt(step));const h=createHmac('sha1',secret).update(bytes).digest(),i=h[19]!&15;return((h.readUInt32BE(i)&0x7fffffff)%1000000).toString().padStart(6,'0')}
async function nextTotp(f:{secret:Buffer;account:any}){
 const [row]=await service.db.admin`SELECT last_used_step FROM feishu_admin.tenant_account_credential WHERE tenant_account_id=${f.account.account.id} AND kind='totp'`
 const step=Math.max(Math.floor(Date.now()/30000),Number(row?.last_used_step??-1)+1),delay=step*30000-Date.now()-30000+50
 if(delay>0)await new Promise(done=>setTimeout(done,delay))
 return totpAt(f.secret,step)
}
async function administrator(){
 const f=await fixture(),db=service.db.admin,secret=randomBytes(20),ref='vault://lark/auth/totp/'+randomUUID();vault.set(ref,{tenant:f.tenant.id,secret})
 const [role]=await db`INSERT INTO feishu_admin.admin_role(tenant_id,code,name) VALUES (${f.tenant.id},${randomUUID()},'Identity administrator') RETURNING id`
 await db`INSERT INTO feishu_admin.admin_role_grant(tenant_id,role_id,permission_id,scope_id) SELECT ${f.tenant.id},${role!.id},id,${f.scope.id} FROM feishu_admin.permission WHERE code IN ('auth.idp.read','auth.idp.write','auth.recovery_admin.manage')`
 const [assignment]=await db`INSERT INTO feishu_admin.admin_assignment(tenant_id,role_id,member_id) VALUES (${f.tenant.id},${role!.id},${f.account.member.id}) RETURNING id`
 await db`INSERT INTO feishu_admin.tenant_account_credential(tenant_id,tenant_account_id,kind,credential_key,status,verifier,enabled_at) VALUES (${f.tenant.id},${f.account.account.id},'password',${randomUUID()},'enabled',${verifier},now()-interval '1 minute')`
 await db`INSERT INTO feishu_admin.tenant_account_credential(tenant_id,tenant_account_id,kind,credential_key,status,secret_ref,enabled_at) VALUES (${f.tenant.id},${f.account.account.id},'totp',${randomUUID()},'enabled',${ref},now()-interval '1 minute')`
 await db`UPDATE feishu_admin.tenant_account SET mfa_enabled=true WHERE id=${f.account.account.id}`
 await db`UPDATE feishu_admin.login_session SET revoked_at=now(),revoked_reason='fixture_local_login' WHERE id=${f.account.session.id}`
 const flowId=success(await post(f.browser,'AUTH_FLOW_CREATE',{intent:'admin',return_path:'/admin'})).flow_id
 expect(success(await post(f.browser,'AUTH_PASSWORD_VERIFY',{flow_id:flowId,identifier:{kind:'email',value:f.email},password})).next_action).toBe('VERIFY_MFA')
 expect(success(await post(f.browser,'AUTH_MFA_VERIFY',{flow_id:flowId,method:'totp',value:totpAt(secret,Math.floor(Date.now()/30000))})).next_action).toBe('COMPLETE')
 const complete=await post(f.browser,'AUTH_COMPLETE',{flow_id:flowId});expect(success(complete).auth_level).toBe('admin_mfa')
 return{...f,secret,role:role!,assignment:assignment!,headers:{cookie:f.browser.cookie+'; '+complete.cookie,'x-account-context':complete.body.data.context_id}}
}
type Administrator=Awaited<ReturnType<typeof administrator>>
async function configuration(f:Administrator){
 const db=service.db.admin,[row]=await db`SELECT row_version FROM feishu_admin.scope_set WHERE id=${f.scope.id}`,[idp]=await db`SELECT secret_ref FROM feishu_admin.identity_provider WHERE id=${f.provider.id}`
 const claims={tenant_id:f.tenant.id,scope_id:f.scope.id,row_version:row!.row_version,expires_at:new Date(Date.now()+3600000).toISOString(),purpose:'people.scope'}
 const nonce=randomBytes(12),cipher=createCipheriv('aes-256-gcm',Buffer.from(process.env.LARK_ORGANIZATION_SCOPE_KEY_B64!,'base64'),nonce);cipher.setAAD(Buffer.alloc(0));const bytes=Buffer.concat([cipher.update(JSON.stringify(claims)),cipher.final()])
 return{name:'Created through DSL',protocol:'oidc',issuer,client_id:'test-client',secret_ref:idp!.secret_ref,authorization_endpoint:issuer+'/authorize',token_endpoint:issuer+'/token',jwks_uri:issuer+'/jwks',saml_sso_url:null,saml_certificate_pem:null,scope_id:'v1.'+Buffer.concat([nonce,cipher.getAuthTag(),bytes]).toString('base64url'),trusted_mfa_values:[]}
}
async function grant(f:Administrator,operation:string,providerId:string,parameters:Record<string,unknown>){
 const flowId=success(await post(f.browser,'AUTH_FLOW_CREATE',{intent:'step_up',return_path:'/admin'},undefined,f.headers)).flow_id
 success(await post(f.browser,'AUTH_PASSWORD_VERIFY',{flow_id:flowId,identifier:{kind:'email',value:f.email},password},undefined,f.headers))
 success(await post(f.browser,'AUTH_MFA_VERIFY',{flow_id:flowId,method:'totp',value:await nextTotp(f)},undefined,f.headers))
 const result=success(await post(f.browser,'AUTH_GRANT_CREATE',{flow_id:flowId,purpose:'idp_change',operation_input:{operation_id:operation,path_parameters:{provider_id:providerId},parameters}},undefined,f.headers))
 return{grant_id:result.grant_id,grant_secret:result.grant_secret}
}
async function listProviders(f:Administrator,query:Record<string,string>={}){
 return documentCall('ADMIN_PROVIDER_LIST',query,{LARK_BROWSER_COOKIE:f.browser.cookie,LARK_ACCOUNT_COOKIE:f.headers.cookie.slice(f.browser.cookie.length+2),LARK_X_ACCOUNT_CONTEXT:f.headers['x-account-context']})
}
it('LARK-AUTH-IDP-001: create and list preserve disabled configuration, same-key replay and current read/write authority',async()=>{
 const f=await administrator(),config=await configuration(f),key=randomUUID(),created=await post(f.browser,'ADMIN_PROVIDER_CREATE',config,key,f.headers),data=success(created)
 expect(data).toMatchObject({enabled:false,tested_version:null,configuration_version:1,jit_enabled:false,row_version:1,configuration:{name:config.name,secret_ref:config.secret_ref}});expect(data.configuration.scope_id).toMatch(/^v1\./)
 expect((await post(f.browser,'ADMIN_PROVIDER_CREATE',config,key,f.headers)).body).toEqual(created.body)
 expect((await post(f.browser,'ADMIN_PROVIDER_CREATE',{...config,name:'Changed'},key,f.headers)).body.ok).toBe(false)
 const listed=success(await listProviders(f));expect(listed.items).toHaveLength(2);expect(listed.items.map((x:any)=>x.provider_id)).toContain(data.provider_id)
 await service.db.admin`DELETE FROM feishu_admin.admin_role_grant WHERE role_id=${f.role.id} AND permission_id=(SELECT id FROM feishu_admin.permission WHERE code='auth.idp.write')`
 expect(success(await listProviders(f)).items.every((x:any)=>x.configuration.secret_ref===null)).toBe(true)
 expect((await post(f.browser,'ADMIN_PROVIDER_CREATE',config,key,f.headers)).body).toMatchObject({ok:false,error:{code:'FORBIDDEN'}})
 expect(await service.db.admin`SELECT id FROM feishu_admin.audit_event WHERE action='auth.provider.created'`).toHaveLength(1)
},60000)
it('LARK-AUTH-IDP-002: signed test login attests only the current configuration; explicit enable requires a fresh grant and recovery administrator',async()=>{
 const f=await administrator(),db=service.db.admin
 // The administrator's AUTH_COMPLETE queues a new-device notification before the IdP test even starts.
 // Consume that exact job first so the scheduled SSO cleanup cannot be credited for another producer.
 const notices=await db`SELECT j.public_id FROM feishu_admin.platform_job j JOIN feishu_admin.auth_delivery d ON d.event_key=j.public_id
   WHERE j.kind='auth.delivery' AND j.state='pending' AND d.kind='new_device' AND d.target_account_id=${f.account.account.id}`
 expect(notices).toHaveLength(1)
 const delivery=authWorker('auth.delivery',workerSql,'idp-login-notice',service.application.snapshot,service.application.runtime,event=>{
   expect(event).toMatchObject({event:'completed',kind:'auth.delivery',jobId:notices[0]!.public_id})
   recordLarkEvidence('worker',event)
 })
 expect(await delivery.runOnce()).toBe(true)
 expect(await db`SELECT status FROM feishu_admin.auth_delivery WHERE event_key=${notices[0]!.public_id}`).toEqual([{status:'accepted'}])
 await db`UPDATE feishu_admin.identity_provider SET enabled=false,tested_version=NULL WHERE id=${f.provider.id}`
 const testFlow=await flow(f.browser),started=success(await post(f.browser,'ADMIN_PROVIDER_TEST_START',{provider_id:f.provider.public_id,flow_id:testFlow,test_account_id:f.account.account.public_id},undefined,f.headers)),s={data:started,query:new URL(started.redirect_url).searchParams,key:randomUUID()}
 const producer='ADMIN_PROVIDER_TEST_START',jobKind='auth.sso_cleanup',transactionId=started.transaction_id
 // Pin the test transaction's own scheduled cleanup before callback and attestation can affect its state.
 const [transaction]=await db`SELECT expires_at,pkce_verifier_ref,cleanup_completed_at FROM feishu_admin.sso_auth_transaction
   WHERE public_id=${transactionId} AND tenant_id=${f.tenant.id} AND provider_id=${f.provider.id} AND is_test=true AND expires_at>now()`
 expect(transaction?.cleanup_completed_at).toBeNull()
 expect(vault.has(transaction!.pkce_verifier_ref)).toBe(true)
 const queued=await db`SELECT public_id,state,payload,available_at FROM feishu_admin.platform_job
   WHERE kind=${jobKind} AND tenant_id=${f.tenant.id} AND dedupe_key=${transactionId}`
 expect(queued).toEqual([expect.objectContaining({state:'pending',payload:{transaction_id:transactionId},available_at:transaction!.expires_at})])
 const jobId=queued[0]!.public_id
 await callback(s)
 expect((await db`SELECT state,first_factor_method FROM feishu_admin.auth_flow WHERE public_id=${testFlow}`)[0]).toMatchObject({state:'started',first_factor_method:null})
 const body={provider_id:f.provider.public_id,transaction_id:started.transaction_id,expected_configuration_version:1},key=randomUUID(),tested=await post(f.browser,'ADMIN_PROVIDER_TEST',body,key,f.headers)
 expect(success(tested)).toMatchObject({enabled:false,tested_version:1,configuration_version:1,row_version:3})
 expect((await post(f.browser,'ADMIN_PROVIDER_TEST',body,key,f.headers)).body).toEqual(tested.body)
 expect((await post(f.browser,'ADMIN_PROVIDER_TEST',body,undefined,f.headers)).body).toMatchObject({ok:false,error:{code:'SSO_TEST_NOT_VERIFIED'}})
 const parameters={expected_version:3},proof=await grant(f,'ADMIN_PROVIDER_ENABLE',f.provider.public_id,parameters),request={provider_id:f.provider.public_id,...parameters,proof}
 expect((await post(f.browser,'ADMIN_PROVIDER_ENABLE',request,undefined,f.headers)).body).toMatchObject({ok:false,error:{code:'POLICY_WOULD_LOCK_OUT'}})
 await db`INSERT INTO feishu_admin.auth_recovery_admin(tenant_id,tenant_account_id,registered_by_id,last_verified_at) VALUES (${f.tenant.id},${f.account.account.id},${f.account.member.id},now())`
 const enabled=success(await post(f.browser,'ADMIN_PROVIDER_ENABLE',request,undefined,f.headers));expect(enabled).toMatchObject({enabled:true,row_version:4})
 expect(await db`SELECT id FROM feishu_admin.audit_event WHERE action='auth.provider.tested'`).toHaveLength(1)
 expect((await db`SELECT status FROM feishu_admin.sso_auth_transaction WHERE public_id=${started.transaction_id}`)[0]!.status).toBe('consumed')
 // Advance only this transaction's expiry and its existing job, without changing any other queue entry.
 await db`UPDATE feishu_admin.sso_auth_transaction SET expires_at=now()-interval '1 second' WHERE public_id=${transactionId}`
 await db`UPDATE feishu_admin.platform_job SET available_at=now() WHERE public_id=${jobId} AND kind=${jobKind} AND state='pending'`
 const events:any[]=[],worker=authWorker('auth.sso_cleanup',workerSql,'idp-test-cleanup',service.application.snapshot,service.application.runtime,event=>events.push(event))
 expect(await worker.runOnce()).toBe(true)
 expect(events).toEqual([expect.objectContaining({event:'completed',kind:jobKind,jobId})])
 expect(vault.has(transaction!.pkce_verifier_ref)).toBe(false)
 expect(tombstones.has(transaction!.pkce_verifier_ref)).toBe(true)
 const jobs=await db`SELECT public_id,kind,state,finished_at,lease_owner,lease_token,lease_until FROM feishu_admin.platform_job
   WHERE public_id=${jobId} AND kind=${jobKind} AND dedupe_key=${transactionId} AND payload->>'transaction_id'=${transactionId}`
 expect(jobs).toEqual([{public_id:jobId,kind:jobKind,state:'succeeded',finished_at:expect.any(Date),lease_owner:null,lease_token:null,lease_until:null}])
 const receipts=await db`SELECT consumer,source_event_id,result_hash FROM feishu_admin.platform_consumer_receipt
   WHERE consumer=${jobKind} AND source_event_id LIKE ${jobId+':%'}`
 expect(receipts).toEqual([{consumer:jobKind,source_event_id:expect.stringMatching(new RegExp('^'+jobId+':[a-f0-9-]{36}$')),result_hash:expect.stringMatching(/^[a-f0-9]{64}$/)}])
 const [result]=await db`SELECT public_id,status,cleanup_completed_at FROM feishu_admin.sso_auth_transaction WHERE public_id=${transactionId} AND is_test=true`
 expect(result).toEqual({public_id:transactionId,status:'consumed',cleanup_completed_at:expect.any(Date)})
 recordLarkEvidence('database',{producer,jobKind,jobs,receipts,transaction:result})
 recordLarkEvidence('worker',{...events[0],producer,state:jobs[0]!.state,runtime:'HTTP + in-process Worker'})
},90000)
it('LARK-AUTH-IDP-003: disabling commits revocation and a stable receipt atomically under current version and grant',async()=>{
 const f=await administrator(),s=await start(f),parameters={expected_version:1},proof=await grant(f,'ADMIN_PROVIDER_DISABLE',f.provider.public_id,parameters),body={provider_id:f.provider.public_id,...parameters,proof},key=randomUUID()
 const result=await post(f.browser,'ADMIN_PROVIDER_DISABLE',body,key,f.headers);expect(success(result)).toMatchObject({result:'completed',resource_id:f.provider.public_id})
 expect((await post(f.browser,'ADMIN_PROVIDER_DISABLE',body,key,f.headers)).body).toEqual(result.body)
 expect((await service.db.admin`SELECT enabled,row_version FROM feishu_admin.identity_provider WHERE id=${f.provider.id}`)[0]).toMatchObject({enabled:false,row_version:'2'})
 expect((await service.db.admin`SELECT status FROM feishu_admin.sso_auth_transaction WHERE public_id=${s.data.transaction_id}`)[0]!.status).toBe('cancelled')
 await callback(s);expect(await service.db.admin`SELECT id FROM feishu_admin.auth_flow_account WHERE sso_transaction_id IS NOT NULL`).toHaveLength(0)
},90000)
it('LARK-AUTH-IDP-004: configuration update invalidates verification and pending proof while rejected endpoints leave state and grant untouched',async()=>{
 const f=await administrator(),s=await start(f),config=await configuration(f),parameters={expected_version:1,configuration:config},proof=await grant(f,'ADMIN_PROVIDER_UPDATE',f.provider.public_id,parameters),key=randomUUID()
 const body={provider_id:f.provider.public_id,...parameters,proof},result=await post(f.browser,'ADMIN_PROVIDER_UPDATE',body,key,f.headers)
 expect(success(result)).toMatchObject({configuration_version:2,tested_version:null,enabled:false,row_version:2})
 expect((await post(f.browser,'ADMIN_PROVIDER_UPDATE',body,key,f.headers)).body).toEqual(result.body)
 expect((await service.db.admin`SELECT status FROM feishu_admin.sso_auth_transaction WHERE public_id=${s.data.transaction_id}`)[0]!.status).toBe('cancelled')
 const bad={...config,token_endpoint:'http://169.254.169.254/token'},badParameters={expected_version:2,configuration:bad},badProof=await grant(f,'ADMIN_PROVIDER_UPDATE',f.provider.public_id,badParameters)
 expect((await post(f.browser,'ADMIN_PROVIDER_UPDATE',{provider_id:f.provider.public_id,...badParameters,proof:badProof},undefined,f.headers)).body).toMatchObject({ok:false,error:{code:'UNSAFE_IDP_ENDPOINT'}})
 expect((await service.db.admin`SELECT consumed_at FROM feishu_admin.auth_grant WHERE public_id=${badProof.grant_id}`)[0]!.consumed_at).toBeNull()
 expect((await service.db.admin`SELECT configuration_version FROM feishu_admin.identity_provider WHERE id=${f.provider.id}`)[0]!.configuration_version).toBe('2')
},120000)
it('LARK-AUTH-IDP-005: explicit subject binding targets an active scoped account and exact replay creates one audited mapping',async()=>{
 const f=await administrator(),db=service.db.admin,[member]=await db`INSERT INTO feishu_admin.member(tenant_id,public_id,display_name,account_status) VALUES (${f.tenant.id},${randomUUID()},'Federated target','active') RETURNING id`,[account]=await db`INSERT INTO feishu_admin.tenant_account(tenant_id,member_id,status) VALUES (${f.tenant.id},${member!.id},'active') RETURNING id,public_id`
 const parameters={account_id:account!.public_id,subject:'New-Exact-Subject'},proof=await grant(f,'ADMIN_FEDERATED_BIND',f.provider.public_id,parameters),body={provider_id:f.provider.public_id,...parameters,proof},key=randomUUID()
 const result=await post(f.browser,'ADMIN_FEDERATED_BIND',body,key,f.headers);expect(success(result)).toMatchObject({result:'completed',resource_id:f.provider.public_id});expect((await post(f.browser,'ADMIN_FEDERATED_BIND',body,key,f.headers)).body).toEqual(result.body)
 expect(await db`SELECT subject,verification_source,verified_by_id FROM feishu_admin.member_federated_identity WHERE tenant_account_id=${account!.id}`).toEqual([{subject:'New-Exact-Subject',verification_source:'manual',verified_by_id:f.account.member.id}])
 expect(await db`SELECT id FROM feishu_admin.audit_event WHERE action='auth.provider.bound'`).toHaveLength(1)
},90000)
it('LARK-AUTH-SSO-005: changing tenant attempts or provider configuration cannot commit an obsolete in-flight proof',async()=>{
 const f=await fixture(),old=await start(f),second=await fixture(),current=await start({...second,browser:f.browser,flowId:f.flowId})
 await callback(old);expect(await service.db.admin`SELECT id FROM feishu_admin.auth_flow_account WHERE flow_id=(SELECT id FROM feishu_admin.auth_flow WHERE public_id=${f.flowId})`).toHaveLength(0)
 await callback(current);expect((await service.db.admin`SELECT target_account_id FROM feishu_admin.auth_flow_account WHERE flow_id=(SELECT id FROM feishu_admin.auth_flow WHERE public_id=${f.flowId})`)).toEqual([{target_account_id:second.account.account.id}])
 const g=await fixture(),s=await start(g);let entered!:()=>void,release!:()=>void;const ready=new Promise<void>(done=>entered=done),wait=new Promise<void>(done=>release=done);tokenHook=async()=>{entered();await wait}
 const pending=callback(s);await ready
 try{await service.db.admin`UPDATE feishu_admin.identity_provider SET configuration_version=configuration_version+1,tested_version=NULL WHERE id=${g.provider.id}`}finally{release();await pending;tokenHook=undefined}
 expect((await service.db.admin`SELECT status FROM feishu_admin.sso_auth_transaction WHERE public_id=${s.data.transaction_id}`)[0]!.status).toBe('failed')
 expect(await service.db.admin`SELECT id FROM feishu_admin.auth_flow_account WHERE flow_id=(SELECT id FROM feishu_admin.auth_flow WHERE public_id=${g.flowId})`).toHaveLength(0)
},30000)
it('LARK-AUTH-SSO-006: only explicit signed MFA mappings satisfy ordinary policy and administrator SSO still requires local TOTP',async()=>{
 const f=await fixture(),db=service.db.admin
 await db`UPDATE feishu_admin.tenant_account SET mfa_enabled=true WHERE id=${f.account.account.id}`
 await db`UPDATE feishu_admin.identity_provider SET mfa_trust_mapping=${db.json({values:['urn:test:mfa']})} WHERE id=${f.provider.id}`
 const s=await start(f);await callback(s)
 expect(success(await post(f.browser,'AUTH_ACCOUNT_SELECT',{flow_id:f.flowId,account_id:f.account.account.public_id})).next_action).toBe('COMPLETE')
 const result=success(await post(f.browser,'AUTH_COMPLETE',{flow_id:f.flowId}));expect(result.auth_level).toBe('mfa')
 expect((await db`SELECT auth_method FROM feishu_admin.login_session WHERE public_id=${result.context_id}`)[0]!.auth_method).toBe('oidc+trusted')
 const admin=await administrator();await db`UPDATE feishu_admin.identity_provider SET mfa_trust_mapping=${db.json({values:['urn:test:mfa']})} WHERE id=${admin.provider.id}`
 const adminFlow=success(await post(admin.browser,'AUTH_FLOW_CREATE',{intent:'admin',return_path:'/admin'})).flow_id,started=await start({...admin,flowId:adminFlow});await callback(started)
 expect(success(await post(admin.browser,'AUTH_ACCOUNT_SELECT',{flow_id:adminFlow,account_id:admin.account.account.public_id})).next_action).toBe('VERIFY_MFA')
 expect((await post(admin.browser,'AUTH_COMPLETE',{flow_id:adminFlow})).body.ok).toBe(false)
 success(await post(admin.browser,'AUTH_MFA_VERIFY',{flow_id:adminFlow,method:'totp',value:await nextTotp(admin)}))
 expect(success(await post(admin.browser,'AUTH_COMPLETE',{flow_id:adminFlow})).auth_level).toBe('admin_mfa')
},90000)
it('LARK-AUTH-SSO-007: restricted database roles expose partition routing only in pre-auth context and Worker cannot read signed proof or protocol secrets',async()=>{
 const f=await fixture(),s=await start(f),web=await roleProbe(),restrictedWorker=await roleProbe(service.db.workerUrl)
 try{
  expect(await web.call('resolve_sso_tenant_route',[f.tenant.code])).toHaveLength(0)
  await web.context('auth_flow_scope','pre_auth')
  expect(await web.call('resolve_sso_tenant_route',[f.tenant.code])).toEqual([{tenant_id:f.tenant.id}]);expect(await web.call('resolve_sso_browser_route',[f.flowId,f.browser.id,s.data.transaction_id])).toEqual([{tenant_id:f.tenant.id}]);expect(await web.call('resolve_sso_browser_route',[f.flowId,String(Number(f.browser.id)+999),s.data.transaction_id])).toHaveLength(0)
  await web.context('auth_flow_scope','')
  expect(await web.call('resolve_sso_tenant_route',[f.tenant.code])).toHaveLength(0)
  for(const column of ['state_hash','nonce_hash','verified_account_id','verified_amr'])await expectRoleDenied(restrictedWorker.read('SELECT '+column+' FROM feishu_admin.sso_auth_transaction'))
  await expectRoleDenied(restrictedWorker.call('resolve_sso_tenant_route',[f.tenant.code]))
 }finally{await web.close();await restrictedWorker.close()}

},30000)
it('LARK-AUTH-IDP-006: frozen members cannot be newly bound and a replaced directory binding cannot attest an older test',async()=>{
 const f=await administrator(),db=service.db.admin,[member]=await db`INSERT INTO feishu_admin.member(tenant_id,public_id,display_name,account_status) VALUES (${f.tenant.id},${randomUUID()},'Frozen target','frozen') RETURNING id`,[account]=await db`INSERT INTO feishu_admin.tenant_account(tenant_id,member_id,status) VALUES (${f.tenant.id},${member!.id},'active') RETURNING id,public_id`
 const parameters={account_id:account!.public_id,subject:'Frozen-Subject'},proof=await grant(f,'ADMIN_FEDERATED_BIND',f.provider.public_id,parameters)
 expect((await post(f.browser,'ADMIN_FEDERATED_BIND',{provider_id:f.provider.public_id,...parameters,proof},undefined,f.headers)).body).toMatchObject({ok:false,error:{code:'ACCOUNT_RESTRICTED'}})
 expect((await db`SELECT consumed_at FROM feishu_admin.auth_grant WHERE public_id=${proof.grant_id}`)[0]!.consumed_at).toBeNull()
 const testFlow=await flow(f.browser),started=success(await post(f.browser,'ADMIN_PROVIDER_TEST_START',{provider_id:f.provider.public_id,flow_id:testFlow,test_account_id:f.account.account.public_id},undefined,f.headers));await callback({data:started,query:new URL(started.redirect_url).searchParams,key:randomUUID()})
 await expect(db`DELETE FROM feishu_admin.member_federated_identity WHERE provider_id=${f.provider.id}`).rejects.toMatchObject({code:service.db.dialect==='mysql'?'ER_ROW_IS_REFERENCED_2':'23503'})
 await db`UPDATE feishu_admin.member_federated_identity SET subject='Replacement-Subject' WHERE provider_id=${f.provider.id}`
 expect((await post(f.browser,'ADMIN_PROVIDER_TEST',{provider_id:f.provider.public_id,transaction_id:started.transaction_id,expected_configuration_version:1},undefined,f.headers)).body).toMatchObject({ok:false,error:{code:'SSO_TEST_NOT_VERIFIED'}})
},90000)
it('LARK-AUTH-SSO-PACKAGED-001: packaged Web performs signed OIDC and SAML callbacks and packaged Worker cleans the committed SSO job',async()=>{
 const f=await fixture(),g=await samlFixture(),env:NodeJS.ProcessEnv={...process.env,LARK_WORKER_DATABASE_URL:service.db.workerUrl},originalBase=service.base;delete env.LARK_ASSET_DIR
 const web=await startLarkWeb(env,{ssoCallbackOrigin:true});let worker:Awaited<ReturnType<typeof startLarkWorker>>|undefined
 try{
  service.base=web.base
  const s=await start(f);await callback(s)
  expect((await service.db.admin`SELECT status FROM feishu_admin.sso_auth_transaction WHERE public_id=${s.data.transaction_id}`)[0]!.status).toBe('verified')
  const samlStart=await start(g,undefined,'saml');await samlCallback(g,samlStart)
  expect((await service.db.admin`SELECT status FROM feishu_admin.sso_auth_transaction WHERE public_id=${samlStart.data.transaction_id}`)[0]!.status).toBe('verified')
  const [tx]=await service.db.admin`SELECT pkce_verifier_ref FROM feishu_admin.sso_auth_transaction WHERE public_id=${s.data.transaction_id}`
  await service.db.admin`UPDATE feishu_admin.sso_auth_transaction SET expires_at=now()-interval '1 second' WHERE public_id=${s.data.transaction_id}`
  await service.db.admin`UPDATE feishu_admin.platform_job SET available_at=now() WHERE kind='auth.sso_cleanup' AND dedupe_key=${s.data.transaction_id}`
  worker=await startLarkWorker(env);let job:any;const deadline=Date.now()+20000
  do{[job]=await service.db.admin`SELECT public_id,state,attempts FROM feishu_admin.platform_job WHERE kind='auth.sso_cleanup' AND dedupe_key=${s.data.transaction_id}`;if(job?.state==='succeeded')break;await new Promise(done=>setTimeout(done,100))}while(Date.now()<deadline)
  expect(job?.state).toBe('succeeded');expect(vault.has(tx!.pkce_verifier_ref)).toBe(false)
  recordLarkEvidence('worker',{runtime:'packaged Web + Worker',producer:'SSO_START',kind:'auth.sso_cleanup',jobId:job.public_id,state:job.state,attempts:job.attempts})
 }finally{service.base=originalBase;if(worker)await stopLarkProcess(worker.child);await stopLarkProcess(web.child)}
},120000)

async function domainAdministrator(){const f=await administrator();await service.db.admin`INSERT INTO feishu_admin.admin_role_grant(tenant_id,role_id,permission_id,scope_id) SELECT ${f.tenant.id},${f.role.id},id,${f.scope.id} FROM feishu_admin.permission WHERE code='organization.tenant.manage'`;return f}
async function domainCommand(f:Administrator,op:string,body:unknown,version?:number){return post(f.browser,op,body,undefined,{...f.headers,...(version?{'if-match':'"'+version+'"'}:{})})}
async function verifiedDomain(f:Administrator){const row=success(await domainCommand(f,'domainCreate',{domain:randomUUID()+'.example.test',purpose:'login'}));domainDns.answers.set('_mokelay-verification.'+row.domain,[row.txt_record_hint.split(' = ')[1]]);return success(await domainCommand(f,'domainVerify',{domain_id:row.id}))}
it('LARK-ORG-DOMAIN-SSO-001: real provider create, update, signed test and enable bind a verified domain; disable permits deletion and re-enable rejects the missing binding',async()=>{
 const f=await domainAdministrator(),db=service.db.admin,domain=await verifiedDomain(f),config={...await configuration(f),domain_id:domain.id}
 const created=success(await post(f.browser,'ADMIN_PROVIDER_CREATE',config,undefined,f.headers));expect(created.configuration.domain_id).toBe(domain.id);expect((await db`SELECT metadata FROM feishu_admin.identity_provider WHERE public_id=${created.provider_id}`)[0]!.metadata.domain_id).toBe(domain.id)
 const pending=success(await domainCommand(f,'domainCreate',{domain:'pending.example.test',purpose:'login'}));expect((await post(f.browser,'ADMIN_PROVIDER_CREATE',{...config,domain_id:pending.id},undefined,f.headers)).body).toMatchObject({ok:false,error:{code:'INVALID_PROVIDER_CONFIGURATION'}})
 const other=await domainAdministrator(),foreign=await verifiedDomain(other);expect((await post(f.browser,'ADMIN_PROVIDER_CREATE',{...config,domain_id:foreign.id},undefined,f.headers)).body).toMatchObject({ok:false,error:{code:'INVALID_PROVIDER_CONFIGURATION'}})
 const parameters={expected_version:1,configuration:config},proof=await grant(f,'ADMIN_PROVIDER_UPDATE',f.provider.public_id,parameters),updated=success(await post(f.browser,'ADMIN_PROVIDER_UPDATE',{provider_id:f.provider.public_id,...parameters,proof},undefined,f.headers));expect(updated).toMatchObject({enabled:false,configuration_version:2,configuration:{domain_id:domain.id}})
 const testFlow=await flow(f.browser),started=success(await post(f.browser,'ADMIN_PROVIDER_TEST_START',{provider_id:f.provider.public_id,flow_id:testFlow,test_account_id:f.account.account.public_id},undefined,f.headers));await callback({data:started,query:new URL(started.redirect_url).searchParams,key:randomUUID()});const tested=success(await post(f.browser,'ADMIN_PROVIDER_TEST',{provider_id:f.provider.public_id,transaction_id:started.transaction_id,expected_configuration_version:2},undefined,f.headers))
 await db`INSERT INTO feishu_admin.auth_recovery_admin(tenant_id,tenant_account_id,registered_by_id,last_verified_at) VALUES (${f.tenant.id},${f.account.account.id},${f.account.member.id},now())`
 const enableParams={expected_version:tested.row_version},enableProof=await grant(f,'ADMIN_PROVIDER_ENABLE',f.provider.public_id,enableParams),enabled=success(await post(f.browser,'ADMIN_PROVIDER_ENABLE',{provider_id:f.provider.public_id,...enableParams,proof:enableProof},undefined,f.headers));expect(enabled).toMatchObject({enabled:true,configuration:{domain_id:domain.id}})
 expect((await domainCommand(f,'domainDelete',{domain_id:domain.id},domain.version)).body).toMatchObject({ok:false,error:{code:'DOMAIN_IN_USE'}})
 const disableParams={expected_version:enabled.row_version},disableProof=await grant(f,'ADMIN_PROVIDER_DISABLE',f.provider.public_id,disableParams);success(await post(f.browser,'ADMIN_PROVIDER_DISABLE',{provider_id:f.provider.public_id,...disableParams,proof:disableProof},undefined,f.headers));success(await domainCommand(f,'domainDelete',{domain_id:domain.id},domain.version))
 const[row]=await db`SELECT row_version FROM feishu_admin.identity_provider WHERE id=${f.provider.id}`,again={expected_version:Number(row!.row_version)},againProof=await grant(f,'ADMIN_PROVIDER_ENABLE',f.provider.public_id,again);expect((await post(f.browser,'ADMIN_PROVIDER_ENABLE',{provider_id:f.provider.public_id,...again,proof:againProof},undefined,f.headers)).body).toMatchObject({ok:false,error:{code:'INVALID_PROVIDER_CONFIGURATION'}});expect((await db`SELECT consumed_at FROM feishu_admin.auth_grant WHERE public_id=${againProof.grant_id}`)[0]!.consumed_at).toBeNull();expect((await db`SELECT enabled FROM feishu_admin.identity_provider WHERE id=${f.provider.id}`)[0]!.enabled).toBe(false)
 recordLarkEvidence('database',{domainBinding:{tenantId:f.tenant.id,deletedDomainId:domain.id,disabledProvider:f.provider.public_id,rejectedEnable:true}})
},180000)
it('LARK-ORG-DOMAIN-SSO-002: concurrent enable and domain deletion serialize under the same tenant lock with exactly one winner',async()=>{
 const f=await domainAdministrator(),domain=await verifiedDomain(f),db=service.db.admin
 const [configuration]=await db`SELECT metadata FROM feishu_admin.identity_provider WHERE id=${f.provider.id}`
 await db`UPDATE feishu_admin.identity_provider SET enabled=false,metadata=${db.json({...configuration!.metadata,domain_id:domain.id})} WHERE id=${f.provider.id}`;await db`INSERT INTO feishu_admin.auth_recovery_admin(tenant_id,tenant_account_id,registered_by_id,last_verified_at) VALUES (${f.tenant.id},${f.account.account.id},${f.account.member.id},now())`
 const[current]=await db`SELECT row_version FROM feishu_admin.identity_provider WHERE id=${f.provider.id}`;const params={expected_version:Number(current!.row_version)},proof=await grant(f,'ADMIN_PROVIDER_ENABLE',f.provider.public_id,params),results=await Promise.all([post(f.browser,'ADMIN_PROVIDER_ENABLE',{provider_id:f.provider.public_id,...params,proof},undefined,f.headers),domainCommand(f,'domainDelete',{domain_id:domain.id},domain.version)]);expect(results.filter(r=>r.body.ok)).toHaveLength(1);expect(['DOMAIN_IN_USE','INVALID_PROVIDER_CONFIGURATION']).toContain(results.find(r=>!r.body.ok)!.body.error.code)
 const[provider]=await db`SELECT enabled FROM feishu_admin.identity_provider WHERE id=${f.provider.id}`,domains=await db`SELECT id FROM feishu_admin.tenant_domain WHERE public_id=${domain.id}`;expect(domains.length).toBe(provider!.enabled?1:0);recordLarkEvidence('database',{domainRace:{enabled:provider!.enabled,remainingDomains:domains.length}})
},60000)

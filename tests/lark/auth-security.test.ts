import { createCipheriv, createHash, randomBytes, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest'
import { authService } from '../helpers/lark-auth'
import { auditedFetch as fetch, recordLarkEvidence } from '../helpers/lark-evidence'
let service:Awaited<ReturnType<typeof authService>>,route:string
const saved=process.env.LARK_AUTH_IDENTIFIER_KEY_B64,identifierKey=randomBytes(32)
beforeAll(async()=>{process.env.LARK_AUTH_IDENTIFIER_KEY_B64=identifierKey.toString('base64');service=await authService();const m=JSON.parse(await readFile('server/assets/lark/manifest.json','utf8'));route=m.http.find((e:any)=>e.origin.operationId==='ACCOUNT_SECURITY_GET').path;await service.application.snapshot()},120_000)
beforeEach(async()=>{await service.db.admin`TRUNCATE feishu_admin.tenant,feishu_admin.browser_session,feishu_admin.login_identifier CASCADE`})
afterAll(async()=>{if(service)await service.close();if(saved===undefined)delete process.env.LARK_AUTH_IDENTIFIER_KEY_B64;else process.env.LARK_AUTH_IDENTIFIER_KEY_B64=saved})
async function fixture(){const b=await service.browser(),a=await service.account(b,{provenPassword:true});return{b,a}}
type Fixture=Awaited<ReturnType<typeof fixture>>
async function binding(f:Fixture,kind:'phone'|'email',value:string){
 const db=service.db.admin,digest=createHash('sha256').update(value).digest('base64url'),nonce=randomBytes(12),cipher=createCipheriv('aes-256-gcm',identifierKey,nonce);cipher.setAAD(Buffer.from('auth.identifier.v1:'+digest));const encrypted=Buffer.concat([cipher.update(value),cipher.final()]),data=Buffer.from('v1.'+Buffer.concat([nonce,cipher.getAuthTag(),encrypted]).toString('base64url'))
 const[i]=await db`INSERT INTO feishu_admin.login_identifier(kind,issuer,normalized_hmac,ciphertext,key_ref) VALUES (${kind},${kind==='phone'?'e164':'email:exact-local'},${digest},${data},'lark.auth.identifier') RETURNING id`
 const[flow]=await db`INSERT INTO feishu_admin.auth_flow(browser_session_id,intent,return_path,expires_at) VALUES (${f.b.id},'login','/',now()+interval '5 minutes') RETURNING id`
 const[row]=await db`INSERT INTO feishu_admin.tenant_account_identifier(tenant_id,tenant_account_id,identifier_id,verified_at,bound_at,verification_flow_id) VALUES (${f.a.tenant.id},${f.a.account.id},${i!.id},now(),now(),${flow!.id}) RETURNING id`
 return{id:row!.id,identifierId:i!.id}
}
async function get(f:Fixture,headers:Record<string,string>={}){return await(await fetch(service.base+route,{headers:{cookie:f.a.cookie,'x-account-context':f.a.session.public_id,...headers}})).json()}
it('LARK-AUTH-SECURITY-001: returns only current-account masked bindings and active credential metadata',async()=>{
 const f=await fixture(),other=await fixture();await binding(f,'email','Alice+Private@example.test');await binding(f,'phone','+8613800000000');await binding(other,'email','Other@example.test')
 const old=await binding(f,'email','Historical@example.test');await service.db.admin`UPDATE feishu_admin.tenant_account_identifier SET revoked_at=now() WHERE id=${old.id}`
 await service.db.admin`UPDATE feishu_admin.tenant_account_credential SET version=7 WHERE tenant_account_id=${f.a.account.id}`
 const result=await get(f);expect(result,JSON.stringify(result)).toMatchObject({ok:true,data:{account_id:f.a.account.public_id,tenant_id:f.a.tenant.public_id,password_set:true,mfa_enabled:false,mfa_required:false,credential_version:7,auth_version:1,recovery_codes_remaining:0,marketing_enabled:false}})
 expect(result.data.phone_masked).toContain('*');expect(result.data.email_masked).toContain('*');for(const secret of ['Alice+Private','Other','Historical','fixture-existing-proven-password','secret_ref','verifier','ciphertext'])expect(JSON.stringify(result)).not.toContain(secret)
 recordLarkEvidence('database',{account:f.a.account.public_id,activeBindings:2,credentialVersion:7})
})
it('LARK-AUTH-SECURITY-002: counts only current unconsumed recovery batch and preserves explicit marketing preference',async()=>{
 const f=await fixture(),db=service.db.admin,batch=randomUUID();await db`UPDATE feishu_admin.tenant_account SET recovery_batch_id=${batch},recovery_codes_acknowledged_at=now() WHERE id=${f.a.account.id}`
 for(let n=0;n<5;n++)await db`INSERT INTO feishu_admin.mfa_recovery_code(tenant_id,tenant_account_id,batch_id,code_hash,consumed_at,revoked_at) VALUES (${f.a.tenant.id},${f.a.account.id},${n===4?randomUUID():batch},${randomUUID()},${n===2?new Date():null},${n===3?new Date():null})`
 await db`INSERT INTO feishu_admin.account_notification_preference(tenant_id,tenant_account_id,marketing_enabled,changed_at) VALUES (${f.a.tenant.id},${f.a.account.id},true,now())`
 const result=await get(f);expect(result,JSON.stringify(result)).toMatchObject({ok:true,data:{recovery_codes_remaining:2,marketing_enabled:true,phone_masked:null,email_masked:null}})
})
it('LARK-AUTH-SECURITY-003: ambiguous bindings and corrupted or unapproved ciphertext fail closed',async()=>{
 for(const mode of ['duplicate','corrupt','key']){
  const f=await fixture(),i=await binding(f,'email',randomUUID()+'@example.test')
  if(mode==='duplicate')await binding(f,'email',randomUUID()+'@example.test')
  if(mode==='corrupt')await service.db.admin`UPDATE feishu_admin.login_identifier SET ciphertext=${Buffer.from('invalid')} WHERE id=${i.identifierId}`
  if(mode==='key')await service.db.admin`UPDATE feishu_admin.login_identifier SET key_ref='other.application.key' WHERE id=${i.identifierId}`
  const result=await get(f);expect(result.ok).toBe(false);expect(JSON.stringify(result)).not.toContain('ciphertext')
 }
})
it('LARK-AUTH-SECURITY-004: stale credentials, cross-browser cookies and current membership restrictions are rejected',async()=>{
 const f=await fixture(),b=await service.browser();expect((await get(f,{cookie:b.cookie+`; __Host-auth_${f.a.session.public_id}=${f.a.secret}`})).ok).toBe(false)
 await service.db.admin`UPDATE feishu_admin.member SET account_status='frozen' WHERE id=${f.a.member.id}`;expect((await get(f)).ok).toBe(false)
 await service.db.admin`UPDATE feishu_admin.member SET account_status='active' WHERE id=${f.a.member.id}`;await service.db.admin`UPDATE feishu_admin.tenant_account SET auth_version=2 WHERE id=${f.a.account.id}`;expect((await get(f)).ok).toBe(false)
})

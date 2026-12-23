import { randomBytes, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { authService } from '../helpers/lark-auth'
import { auditedFetch as fetch, recordLarkEvidence } from '../helpers/lark-evidence'
let service:Awaited<ReturnType<typeof authService>>,route:string
beforeAll(async()=>{service=await authService();const m=JSON.parse(await readFile('server/assets/lark/manifest.json','utf8'));route=m.http.find((e:any)=>e.origin.operationId==='SESSION_CONTEXTS').path;await service.application.snapshot()},120_000)
afterAll(async()=>{if(service)await service.close()})
const get=async(cookie:string,headers:Record<string,string>={})=>await(await fetch(service.base+route,{headers:{cookie,...headers}})).json()
it('LARK-AUTH-CONTEXTS-001: lists only held live account cookies, never every account sharing a browser row',async()=>{
 const b=await service.browser(),a=await service.account(b,{provenPassword:true}),c=await service.account(b,{provenPassword:true}),hidden=await service.account(b,{provenPassword:true})
 expect(await get(b.cookie)).toEqual({ok:true,data:{contexts:[]}})
 const cookie=a.cookie+`; __Host-auth_${c.session.public_id}=${c.secret}`,r=await get(cookie,{'x-account-context':'invalid-is-not-an-identity'})
 expect(r,JSON.stringify(r)).toMatchObject({ok:true});expect(r.data.contexts.map((s:any)=>s.context_id).sort()).toEqual([a.session.public_id,c.session.public_id].sort());expect(JSON.stringify(r)).not.toContain(hidden.account.public_id);expect(JSON.stringify(r)).not.toContain(a.secret)
 const other=await service.browser();expect(await get(`${other.cookie}; __Host-auth_${a.session.public_id}=${a.secret}`)).toEqual({ok:true,data:{contexts:[]}})
 recordLarkEvidence('database',{visible:[a.session.public_id,c.session.public_id],unheld:hidden.session.public_id})
})
it('LARK-AUTH-CONTEXTS-002: invalid, duplicate, historical, revoked and obsolete-epoch credentials are excluded independently',async()=>{
 const b=await service.browser(),a=await service.account(b,{provenPassword:true}),c=await service.account(b,{provenPassword:true})
 const suffix=`; __Host-auth_${c.session.public_id}=${c.secret}`
 expect((await get(a.cookie+suffix+`; __Host-auth_${a.session.public_id}=${a.secret}`)).data.contexts.map((s:any)=>s.context_id)).toEqual([c.session.public_id])
 expect((await get(`${b.cookie}; __Host-auth_${a.session.public_id}=forged`+suffix)).data.contexts.map((s:any)=>s.context_id)).toEqual([c.session.public_id])
 await service.db.admin`UPDATE feishu_admin.tenant_account SET auth_version=2 WHERE id=${a.account.id}`
 expect((await get(a.cookie+suffix)).data.contexts.map((s:any)=>s.context_id)).toEqual([c.session.public_id])
 await service.db.admin`UPDATE feishu_admin.login_session SET revoked_at=now(),revoked_reason='test' WHERE id=${c.session.id}`
 expect(await get(a.cookie+suffix)).toEqual({ok:true,data:{contexts:[]}})
 const d=await service.account(b,{provenPassword:true});await service.db.admin`INSERT INTO feishu_admin.session_refresh_token(tenant_id,session_id,generation,token_hash,issued_at,consumed_at,retry_until,expires_at) SELECT tenant_id,id,1,token_hash,now(),now(),now()+interval '5 seconds',expires_at FROM feishu_admin.login_session WHERE id=${d.session.id}`
 await service.db.admin`UPDATE feishu_admin.login_session SET token_hash=${randomBytes(32).toString('hex')},generation=2 WHERE id=${d.session.id}`
 expect(await get(d.cookie)).toEqual({ok:true,data:{contexts:[]}})
})
it('LARK-AUTH-CONTEXTS-003: current MFA requirement and browser expiry take effect immediately; cookie overflow fails closed',async()=>{
 const b=await service.browser(),a=await service.account(b,{provenPassword:true});await service.db.admin`UPDATE feishu_admin.tenant_account SET mfa_enabled=true WHERE id=${a.account.id}`
 expect(await get(a.cookie)).toEqual({ok:true,data:{contexts:[]}})
 const excessive=b.cookie+'; '+Array.from({length:31},()=>`__Host-auth_${randomUUID()}=unknown`).join('; ')
 expect(await get(excessive)).toMatchObject({ok:false,error:{code:'RUNTIME_LIMIT_EXCEEDED'}})
 await service.db.admin`UPDATE feishu_admin.browser_session SET expires_at=now()-interval '1 second' WHERE id=${b.id}`
 expect(await get(a.cookie)).toMatchObject({ok:false,error:{code:'UNAUTHENTICATED'}})
})

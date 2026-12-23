import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest'
import { authService } from '../helpers/lark-auth'
import { auditedFetch as fetch, recordLarkEvidence } from '../helpers/lark-evidence'
let service:Awaited<ReturnType<typeof authService>>,route:string
beforeAll(async()=>{service=await authService();const m=JSON.parse(await readFile('server/assets/lark/manifest.json','utf8'));route=m.http.find((e:any)=>e.origin.operationId==='SESSION_REVOKE').path;await service.application.snapshot()},120_000)
beforeEach(async()=>{await service.db.admin`TRUNCATE feishu_admin.tenant,feishu_admin.browser_session,feishu_admin.auth_idempotency,feishu_admin.auth_event CASCADE`})
afterEach(async()=>recordLarkEvidence('database',{sessions:await service.db.admin`SELECT public_id,revoked_at,revoked_reason FROM feishu_admin.login_session ORDER BY id`,tokens:await service.db.admin`SELECT session_id,generation,revoked_at FROM feishu_admin.session_refresh_token ORDER BY id`,audit:await service.db.admin`SELECT event_type,account_public_id FROM feishu_admin.auth_event ORDER BY id`,receipts:await service.db.admin`SELECT result_type,result_public_id FROM feishu_admin.auth_idempotency ORDER BY id`}))
afterAll(async()=>{if(service)await service.close()})
type Browser=Awaited<ReturnType<typeof service.browser>>
async function account(b:Browser){const a=await service.account(b,{provenPassword:true});await service.db.admin`INSERT INTO feishu_admin.session_refresh_token(tenant_id,session_id,generation,token_hash,issued_at,expires_at) SELECT tenant_id,id,generation,token_hash,now(),expires_at FROM feishu_admin.login_session WHERE id=${a.session.id}`;return a}
type Account=Awaited<ReturnType<typeof account>>
async function remote(a:Account,b?:Browser){
 b??=await service.browser();const secret=randomBytes(32).toString('base64url'),db=service.db.admin
 const[s]=await db`INSERT INTO feishu_admin.login_session(tenant_id,member_id,tenant_account_id,browser_session_id,token_hash,auth_method,expires_at,token_family_id,auth_version,auth_level,auth_time,absolute_expires_at,idle_expires_at) VALUES (${a.tenant.id},${a.member.id},${a.account.id},${b.id},${createHash('sha256').update(secret).digest('hex')},'password',now()+interval '1 hour',${randomUUID()},1,'single',now(),now()+interval '1 hour',now()+interval '1 hour') RETURNING id,public_id`
 await db`INSERT INTO feishu_admin.session_refresh_token(tenant_id,session_id,generation,token_hash,issued_at,expires_at) SELECT tenant_id,id,generation,token_hash,now(),expires_at FROM feishu_admin.login_session WHERE id=${s!.id}`
 return{id:s!.id as string,public_id:s!.public_id as string,secret,b}
}
async function revoke(b:Browser,a:Account,body:unknown,key=randomUUID(),cookie=a.cookie,extra:Record<string,string>={}){const r=await fetch(service.base+route,{method:'POST',headers:{'content-type':'application/json',origin:service.base,cookie,'x-csrf-token':b.csrf,'x-account-context':a.session.public_id,'idempotency-key':key,...extra},body:JSON.stringify(body)});return{r,body:await r.json(),cookies:r.headers.getSetCookie()}}
const revoked=async(id:string)=>(await service.db.admin`SELECT revoked_at FROM feishu_admin.login_session WHERE id=${id}`)[0]?.revoked_at!==null
it('LARK-AUTH-REVOKE-001: current-account logout revokes one family; same-key replay cannot clear or revoke a later login',async()=>{
 const b=await service.browser(),a=await account(b),other=await account(b),r=await remote(a),key=randomUUID(),body={scope:'current_account'}
 const first=await revoke(b,a,body,key);expect(first.body,JSON.stringify(first.body)).toMatchObject({ok:true,data:{result:'completed'}});expect(first.cookies).toHaveLength(1);expect(first.cookies[0]).toContain('__Host-auth_'+a.session.public_id+'=');expect(first.cookies[0]).toContain('Max-Age=0')
 expect(await revoked(a.session.id)).toBe(true);expect(await revoked(other.session.id)).toBe(false);expect(await revoked(r.id)).toBe(false)
 expect(await service.db.admin`SELECT id FROM feishu_admin.session_refresh_token WHERE session_id=${a.session.id} AND revoked_at IS NULL`).toHaveLength(0)
 const newLogin=await remote(a,b),retry=await revoke(b,a,body,key,a.cookie+`; __Host-auth_${newLogin.public_id}=${newLogin.secret}`);expect(retry.body).toEqual(first.body);expect(retry.cookies).toEqual(first.cookies);expect(await revoked(newLogin.id)).toBe(false)
 expect(await service.db.admin`SELECT id FROM feishu_admin.auth_event WHERE event_type='session.revoked'`).toHaveLength(1)
 expect((await revoke(b,a,{scope:'current_account_all_devices'},key)).body).toMatchObject({ok:false,error:{code:'IDEMPOTENCY_CONFLICT'}})
})
it('LARK-AUTH-REVOKE-002: browser-wide logout spans held tenant cookies atomically, including tightened policies but excluding unheld and remote contexts',async()=>{
 const b=await service.browser(),a=await account(b),c=await account(b),hidden=await account(b),ra=await remote(a),rc=await remote(c),key=randomUUID(),cookie=a.cookie+`; __Host-auth_${c.session.public_id}=${c.secret}`,db=service.db.admin
 await db`UPDATE feishu_admin.tenant_account SET mfa_enabled=true WHERE id=${c.account.id}`
 await db.unsafe(`CREATE FUNCTION feishu_admin.test_browser_logout_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.event_type='session.revoked' AND NEW.account_public_id='${c.account.public_id}'::uuid THEN RAISE EXCEPTION 'controlled second tenant audit failure'; END IF; RETURN NEW; END $$`);await db.unsafe(`CREATE TRIGGER test_browser_logout_failure BEFORE INSERT ON feishu_admin.auth_event FOR EACH ROW EXECUTE FUNCTION feishu_admin.test_browser_logout_failure()`)
 try{const failed=await revoke(b,a,{scope:'current_browser_all_accounts'},key,cookie);expect(failed.body.ok).toBe(false);expect(failed.cookies).toHaveLength(0);expect(await revoked(a.session.id)).toBe(false);expect(await revoked(c.session.id)).toBe(false);expect(await db`SELECT id FROM feishu_admin.auth_idempotency WHERE idempotency_key=${key}`).toHaveLength(0)}finally{await db.unsafe('DROP TRIGGER test_browser_logout_failure ON feishu_admin.auth_event');await db.unsafe('DROP FUNCTION feishu_admin.test_browser_logout_failure()')}
 const results=await Promise.all([revoke(b,a,{scope:'current_browser_all_accounts'},key,cookie),revoke(b,a,{scope:'current_browser_all_accounts'},key,cookie)])
 for(const r of results){expect(r.body,JSON.stringify(r.body)).toMatchObject({ok:true});expect(r.cookies).toHaveLength(2)}
 expect(await revoked(a.session.id)).toBe(true);expect(await revoked(c.session.id)).toBe(true)
 for(const id of [hidden.session.id,ra.id,rc.id])expect(await revoked(id)).toBe(false)
 expect(await db`SELECT id FROM feishu_admin.auth_event WHERE event_type='session.revoked'`).toHaveLength(2)
})
it('LARK-AUTH-REVOKE-003: a specific device must belong to the selected account and another device never clears the current cookie',async()=>{
 const b=await service.browser(),a=await account(b),other=await account(b),r=await remote(a)
 expect((await revoke(b,a,{scope:'specific_device',device_context_id:other.session.public_id})).body).toMatchObject({ok:false,error:{code:'SESSION_NOT_VISIBLE'}})
 expect(await revoked(other.session.id)).toBe(false)
 const own=await revoke(b,a,{scope:'specific_device',device_context_id:r.public_id});expect(own.body,JSON.stringify(own.body)).toMatchObject({ok:true});expect(own.cookies).toHaveLength(0);expect(await revoked(r.id)).toBe(true);expect(await revoked(a.session.id)).toBe(false)
 for(const body of [{scope:'specific_device'},{scope:'current_account',device_context_id:r.public_id}])expect((await revoke(b,a,body)).body).toMatchObject({ok:false,error:{code:'INVALID_REVOKE_SCOPE'}})
})
it('LARK-AUTH-REVOKE-004: all-devices logout revokes browser, native refresh and native access credentials for just one account',async()=>{
 const b=await service.browser(),a=await account(b),other=await account(b),r=await remote(a),db=service.db.admin
 const[d]=await db`INSERT INTO feishu_admin.managed_device(tenant_id,member_id,device_key,platform) VALUES (${a.tenant.id},${a.member.id},${randomUUID()},'ios') RETURNING id`
 const[s]=await db`INSERT INTO feishu_admin.login_session(tenant_id,member_id,tenant_account_id,browser_session_id,device_id,client_kind,native_client_id,token_hash,auth_method,expires_at,token_family_id,auth_version,auth_level,auth_time,absolute_expires_at,idle_expires_at) VALUES (${a.tenant.id},${a.member.id},${a.account.id},NULL,${d!.id},'ios','mokelay.ios',${randomBytes(32).toString('hex')},'password',now()+interval '1 hour',${randomUUID()},1,'single',now(),now()+interval '1 hour',now()+interval '1 hour') RETURNING id`
 await db`INSERT INTO feishu_admin.native_access_token(tenant_id,session_id,token_hash,auth_version,audience,expires_at) VALUES (${a.tenant.id},${s!.id},${randomBytes(32).toString('hex')},1,'mokelay.workspace',now()+interval '5 minutes')`
 const result=await revoke(b,a,{scope:'current_account_all_devices'});expect(result.body,JSON.stringify(result.body)).toMatchObject({ok:true});expect(result.cookies).toHaveLength(1)
 for(const id of [a.session.id,r.id,s!.id])expect(await revoked(id)).toBe(true);expect(await revoked(other.session.id)).toBe(false)
 expect(await db`SELECT id FROM feishu_admin.native_access_token WHERE session_id=${s!.id} AND revoked_at IS NULL`).toHaveLength(0)
})
it('LARK-AUTH-REVOKE-005: missing, duplicated, foreign-browser and stale-epoch actors cannot revoke a session',async()=>{
 const b=await service.browser(),a=await account(b),other=await service.browser(),body={scope:'current_account'}
 for(const cookie of [b.cookie,a.cookie+`; __Host-auth_${a.session.public_id}=${a.secret}`,`${other.cookie}; __Host-auth_${a.session.public_id}=${a.secret}`])expect((await revoke(b,a,body,randomUUID(),cookie)).body.ok).toBe(false)
 expect((await revoke(b,a,body,randomUUID(),a.cookie,{'x-csrf-token':'x'.repeat(43)})).body).toMatchObject({ok:false,error:{code:'CSRF_INVALID'}})
 await service.db.admin`UPDATE feishu_admin.tenant_account SET auth_version=2 WHERE id=${a.account.id}`
 expect((await revoke(b,a,body)).body).toMatchObject({ok:false,error:{code:'SESSION_REVOKED'}});expect(await revoked(a.session.id)).toBe(false)
})

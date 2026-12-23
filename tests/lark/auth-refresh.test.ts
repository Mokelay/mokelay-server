import { expectRoleDenied, workerQuery } from '../helpers/lark-role-probe'
import { openWorkerDatabase, type WorkerDatabase } from '../../server/utils/lark/worker'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest'
import { authService } from '../helpers/lark-auth'
import { auditedFetch as fetch, recordLarkEvidence } from '../helpers/lark-evidence'
import postgres from 'postgres'
import { authWorker } from '../helpers/lark-auth-worker'
import { readFile } from 'node:fs/promises'
let service:Awaited<ReturnType<typeof authService>>,route:string
const oldKey=process.env.LARK_AUTH_SESSION_KEY_B64
beforeAll(async()=>{process.env.LARK_AUTH_SESSION_KEY_B64=randomBytes(32).toString('base64');service=await authService();const m=JSON.parse(await readFile('server/assets/lark/manifest.json','utf8'));route=m.http.find((x:any)=>x.origin.operationId==='SESSION_REFRESH').path;await service.application.snapshot()},120_000)
beforeEach(async()=>{await service.db.admin`TRUNCATE feishu_admin.tenant,feishu_admin.browser_session,feishu_admin.auth_idempotency,feishu_admin.auth_event CASCADE`})
afterEach(async()=>{recordLarkEvidence('database',{sessions:await service.db.admin`SELECT public_id,generation,revoked_at,revoked_reason,absolute_expires_at,idle_expires_at FROM feishu_admin.login_session ORDER BY id`,tokens:await service.db.admin`SELECT generation,consumed_at,retry_until,revoked_at,successor_ciphertext IS NOT NULL AS cached FROM feishu_admin.session_refresh_token ORDER BY id`,jobs:await service.db.admin`SELECT public_id,kind,state FROM feishu_admin.platform_job ORDER BY id`})})
afterAll(async()=>{if(service)await service.close();if(oldKey===undefined)delete process.env.LARK_AUTH_SESSION_KEY_B64;else process.env.LARK_AUTH_SESSION_KEY_B64=oldKey})
async function fixture(){
 const b=await service.browser(),a=await service.account(b),db=service.db.admin
 await db`INSERT INTO feishu_admin.tenant_account_credential(tenant_id,tenant_account_id,kind,credential_key,status,verifier,enabled_at) VALUES (${a.tenant.id},${a.account.id},'password',${randomUUID()},'enabled','fixture-already-proven',now())`
 await db`INSERT INTO feishu_admin.session_refresh_token(tenant_id,session_id,generation,token_hash,issued_at,expires_at) SELECT tenant_id,id,generation,token_hash,now(),expires_at FROM feishu_admin.login_session WHERE id=${a.session.id}`
 return{b,a}
}
type Fixture=Awaited<ReturnType<typeof fixture>>
async function refresh(f:Fixture,key=randomUUID(),secret=f.a.secret,headers:Record<string,string>={}){
 const r=await fetch(service.base+route,{method:'POST',headers:{'content-type':'application/json',origin:service.base,cookie:`${f.b.cookie}; __Host-auth_${f.a.session.public_id}=${secret}`,'x-csrf-token':f.b.csrf,'x-account-context':f.a.session.public_id,'idempotency-key':key,...headers},body:'{}'});return{r,body:await r.json(),cookie:r.headers.get('set-cookie'),secret:r.headers.get('set-cookie')?.split(';')[0]?.split('=')[1]}
}
it('LARK-AUTH-REFRESH-001: rotates once and concurrent old-token requests return one successor without extending the absolute deadline',async()=>{
 const f=await fixture(),key=randomUUID(),responses=await Promise.all(Array.from({length:4},()=>refresh(f,key)))
 for(const r of responses){expect(r.body,JSON.stringify(r.body)).toMatchObject({ok:true,data:{context_id:f.a.session.public_id,account_id:f.a.account.public_id}});expect(r.secret).toMatch(/^[A-Za-z0-9_-]{43}$/);expect(r.secret).not.toBe(f.a.secret);expect(r.body.data).not.toHaveProperty('token');expect(r.cookie).toContain('Expires=');expect(r.cookie).not.toContain('Max-Age=')}
 expect(new Set(responses.map(r=>r.secret)).size).toBe(1)
 const[current]=await service.db.admin`SELECT generation,token_hash,absolute_expires_at,auth_time FROM feishu_admin.login_session WHERE id=${f.a.session.id}`
 expect(current!.generation).toBe('2');expect(current!.token_hash).toBe(createHash('sha256').update(responses[0]!.secret!).digest('hex'));expect(current!.absolute_expires_at.getTime()-current!.auth_time.getTime()).toBe(43200000)
 expect(await service.db.admin`SELECT id FROM feishu_admin.session_refresh_token WHERE session_id=${f.a.session.id}`).toHaveLength(2)
 expect(await service.db.admin`SELECT id FROM feishu_admin.platform_job WHERE kind='auth.refresh_cleanup'`).toHaveLength(1)
 const replay=await refresh(f,key,responses[0]!.secret!);expect(replay.body).toMatchObject({ok:true});expect(replay.secret).toBe(responses[0]!.secret)
 expect((await service.db.admin`SELECT generation FROM feishu_admin.login_session WHERE id=${f.a.session.id}`)[0]?.generation).toBe('2')
})
it('LARK-AUTH-REFRESH-002: late reuse commits family revocation and does not revoke another account or browser',async()=>{
 const f=await fixture(),other=await fixture(),first=await refresh(f);expect(first.body,JSON.stringify(first.body)).toMatchObject({ok:true})
 await service.db.admin`UPDATE feishu_admin.session_refresh_token SET retry_until=now()-interval '1 second' WHERE session_id=${f.a.session.id} AND generation=1`
 expect((await refresh(f)).body).toMatchObject({ok:false,error:{code:'TOKEN_REUSE_DETECTED'}})
 expect((await refresh(f,randomUUID(),first.secret!)).body).toMatchObject({ok:false,error:{code:'SESSION_REVOKED'}})
 expect((await refresh(other)).body).toMatchObject({ok:true})
 expect(await service.db.admin`SELECT id FROM feishu_admin.session_refresh_token WHERE session_id=${f.a.session.id} AND revoked_at IS NULL`).toHaveLength(0)
 expect(await service.db.admin`SELECT id FROM feishu_admin.auth_event WHERE event_type='session.token_reuse'`).toHaveLength(1)
})
it('LARK-AUTH-REFRESH-003: browser mismatch, missing/duplicate cookies and forged CSRF never consume a token',async()=>{
 const f=await fixture(),other=await service.browser()
 for(const headers of ([{cookie:other.cookie+`; __Host-auth_${f.a.session.public_id}=${f.a.secret}`,'x-csrf-token':other.csrf},{cookie:f.b.cookie},{cookie:f.a.cookie+`; __Host-auth_${f.a.session.public_id}=${f.a.secret}`},{'x-csrf-token':'x'.repeat(43)}] as Record<string,string>[]))expect((await refresh(f,randomUUID(),f.a.secret,headers)).body.ok).toBe(false)
 expect((await service.db.admin`SELECT generation FROM feishu_admin.login_session WHERE id=${f.a.session.id}`)[0]?.generation).toBe('1')
})
it('LARK-AUTH-REFRESH-004: security epoch, current membership and required MFA are rechecked before renewal',async()=>{
 for(const mode of ['epoch','member','mfa']){
  const f=await fixture()
  if(mode==='epoch')await service.db.admin`UPDATE feishu_admin.tenant_account SET auth_version=2 WHERE id=${f.a.account.id}`
  if(mode==='member')await service.db.admin`UPDATE feishu_admin.member SET employment_status='departed' WHERE id=${f.a.member.id}`
  if(mode==='mfa')await service.db.admin`UPDATE feishu_admin.tenant_account SET mfa_enabled=true WHERE id=${f.a.account.id}`
  expect((await refresh(f)).body).toMatchObject({ok:false,error:{code:mode==='epoch'?'SESSION_REVOKED':mode==='member'?'ACCOUNT_RESTRICTED':'MFA_REQUIRED'}})
  expect((await service.db.admin`SELECT generation FROM feishu_admin.login_session WHERE id=${f.a.session.id}`)[0]?.generation).toBe('1')
 }
})
it('LARK-AUTH-REFRESH-005: cleanup Job waits for grace expiry, clears only its exact consumed generation and cannot read secrets',async()=>{
 const f=await fixture(),first=await refresh(f);expect(first.body).toMatchObject({ok:true})
 const sql=await openWorkerDatabase(service.db.workerUrl, 2),events:any[]=[],w=authWorker('auth.refresh_cleanup', sql,'refresh-cache-test',service.application.snapshot,service.application.runtime,e=>{events.push(e);recordLarkEvidence('worker',e)})
 try{
  await expectRoleDenied(workerQuery(sql, 'SELECT token_hash FROM feishu_admin.session_refresh_token'))
  await expectRoleDenied(workerQuery(sql, 'SELECT successor_ciphertext FROM feishu_admin.session_refresh_token'))
  await service.db.admin`UPDATE feishu_admin.platform_job SET available_at=now() WHERE kind='auth.refresh_cleanup'`
  await w.runOnce();expect(events.at(-1),JSON.stringify(events)).toMatchObject({event:'retry_scheduled'});expect((await service.db.admin`SELECT last_error_code FROM feishu_admin.platform_job WHERE public_id=${events.at(-1).jobId}`)[0]?.last_error_code).toBe('REFRESH_CACHE_NOT_EXPIRED')
  expect((await service.db.admin`SELECT successor_ciphertext FROM feishu_admin.session_refresh_token WHERE session_id=${f.a.session.id} AND generation=1`)[0]?.successor_ciphertext).not.toBeNull()
  const next=await refresh(f,randomUUID(),first.secret!);expect(next.body).toMatchObject({ok:true})
  await service.db.admin`UPDATE feishu_admin.session_refresh_token SET retry_until=now()-interval '1 second' WHERE session_id=${f.a.session.id} AND generation=1`
  await service.db.admin`UPDATE feishu_admin.platform_job SET available_at=now() WHERE kind='auth.refresh_cleanup' AND payload->>'generation'='1'`
  await w.runOnce();expect(events.at(-1),JSON.stringify(events)).toMatchObject({event:'completed'})
  expect(await service.db.admin`SELECT generation,successor_ciphertext IS NOT NULL AS cached,successor_key_ref FROM feishu_admin.session_refresh_token WHERE session_id=${f.a.session.id} ORDER BY generation`).toEqual([{generation:'1',cached:false,successor_key_ref:null},{generation:'2',cached:true,successor_key_ref:'lark.auth.session'},{generation:'3',cached:false,successor_key_ref:null}])
 }finally{await sql.end()}
})
it('LARK-AUTH-REFRESH-006: failed cleanup scheduling rolls back token consumption and parent generation',async()=>{
 const f=await fixture(),db=service.db.admin,key=randomUUID()
 await db.unsafe(`CREATE FUNCTION feishu_admin.test_refresh_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.kind='auth.refresh_cleanup' THEN RAISE EXCEPTION 'controlled queue failure'; END IF; RETURN NEW; END $$`)
 await db.unsafe(`CREATE TRIGGER test_refresh_failure BEFORE INSERT ON feishu_admin.platform_job FOR EACH ROW EXECUTE FUNCTION feishu_admin.test_refresh_failure()`)
 try{
  const response=await refresh(f,key);expect(response.body.ok).toBe(false);expect(response.cookie).toBeNull()
  expect((await db`SELECT generation FROM feishu_admin.login_session WHERE id=${f.a.session.id}`)[0]?.generation).toBe('1')
  expect(await db`SELECT generation,consumed_at FROM feishu_admin.session_refresh_token WHERE session_id=${f.a.session.id}`).toEqual([{generation:'1',consumed_at:null}])
  expect(await db`SELECT id FROM feishu_admin.auth_idempotency WHERE idempotency_key=${key}`).toHaveLength(0)
 }finally{await db.unsafe('DROP TRIGGER test_refresh_failure ON feishu_admin.platform_job');await db.unsafe('DROP FUNCTION feishu_admin.test_refresh_failure()')}
 expect((await refresh(f,key)).body).toMatchObject({ok:true})
})

it('LARK-AUTH-REFRESH-007: persisted and newly tightened deadlines reject renewal without consuming tokens',async()=>{
 for(const mode of ['absolute','idle','policy']){
  const f=await fixture(),db=service.db.admin
  if(mode==='absolute')await db`UPDATE feishu_admin.login_session SET absolute_expires_at=now()-interval '1 second',idle_expires_at=now()-interval '1 second',expires_at=now()-interval '1 second' WHERE id=${f.a.session.id}`
  if(mode==='idle')await db`UPDATE feishu_admin.login_session SET idle_expires_at=now()-interval '1 second' WHERE id=${f.a.session.id}`
  if(mode==='policy')await db`UPDATE feishu_admin.login_session SET auth_time=now()-interval '13 hours',absolute_expires_at=now()+interval '1 day' WHERE id=${f.a.session.id}`
  expect((await refresh(f)).body).toMatchObject({ok:false,error:{code:'SESSION_EXPIRED'}})
  expect((await db`SELECT generation FROM feishu_admin.login_session WHERE id=${f.a.session.id}`)[0]?.generation).toBe('1')
  expect((await db`SELECT consumed_at FROM feishu_admin.session_refresh_token WHERE session_id=${f.a.session.id}`)[0]?.consumed_at).toBeNull()
 }
})

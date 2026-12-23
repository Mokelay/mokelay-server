import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { authService } from '../helpers/lark-auth'
import { auditedFetch as fetch, recordLarkEvidence } from '../helpers/lark-evidence'
let service:Awaited<ReturnType<typeof authService>>,route:string
const oldKey=process.env.LARK_AUTH_CURSOR_KEY_B64
beforeAll(async()=>{process.env.LARK_AUTH_CURSOR_KEY_B64=randomBytes(32).toString('base64');service=await authService();const m=JSON.parse(await readFile('server/assets/lark/manifest.json','utf8'));route=m.http.find((e:any)=>e.origin.operationId==='DEVICES_LIST').path;await service.application.snapshot()},120_000)
afterAll(async()=>{if(service)await service.close();if(oldKey===undefined)delete process.env.LARK_AUTH_CURSOR_KEY_B64;else process.env.LARK_AUTH_CURSOR_KEY_B64=oldKey})
async function fixture(){const b=await service.browser(),a=await service.account(b,{provenPassword:true});return{b,a}}
type Fixture=Awaited<ReturnType<typeof fixture>>
async function list(f:Fixture,query:Record<string,string>={},headers:Record<string,string>={}){return await(await fetch(service.base+route+'?'+new URLSearchParams(query),{headers:{cookie:f.a.cookie,'x-account-context':f.a.session.public_id,...headers}})).json()}
async function device(f:Fixture,status='active'){
 const b=await service.browser(),hash=createHash('sha256').update(randomBytes(32)).digest('hex'),db=service.db.admin
 const[s]=await db`INSERT INTO feishu_admin.login_session(tenant_id,member_id,tenant_account_id,browser_session_id,token_hash,auth_method,expires_at,token_family_id,auth_version,auth_level,auth_time,absolute_expires_at,idle_expires_at) VALUES (${f.a.tenant.id},${f.a.member.id},${f.a.account.id},${b.id},${hash},'password',now()+interval '1 hour',${randomUUID()},1,'single',now(),now()+interval '1 hour',now()+interval '1 hour') RETURNING id,public_id`
 if(status==='revoked')await db`UPDATE feishu_admin.login_session SET revoked_at=now(),revoked_reason='logout' WHERE id=${s!.id}`
 if(status==='expired')await db`UPDATE feishu_admin.login_session SET expires_at=now()-interval '1 minute' WHERE id=${s!.id}`
 return s!
}
it('LARK-AUTH-DEVICES-001: account-bound keyset pagination retains explicit device state without duplicates or cross-account rows',async()=>{
 const f=await fixture(),other=await fixture(),rows=[await device(f),await device(f,'revoked'),await device(f,'expired')]
 const first=await list(f,{limit:'2'});expect(first,JSON.stringify(first)).toMatchObject({ok:true,data:{items:expect.any(Array),next_cursor:expect.any(String)}});expect(first.data.items.map((d:any)=>d.context_id)).toEqual([rows[2]!.public_id,rows[1]!.public_id]);expect(first.data.items.map((d:any)=>d.state)).toEqual(['expired','revoked']);expect(first.data.items[1].revoked_reason).toBe('logout');expect(first.data.items.every((d:any)=>d.location_label===null)).toBe(true)
 const inserted=await device(f),second=await list(f,{limit:'2',cursor:first.data.next_cursor});expect(second,JSON.stringify(second)).toMatchObject({ok:true,data:{next_cursor:null}});expect(second.data.items.map((d:any)=>d.context_id)).toEqual([rows[0]!.public_id,f.a.session.public_id]);expect(second.data.items.at(-1).is_current).toBe(true)
 expect(JSON.stringify(first)+JSON.stringify(second)).not.toContain(other.a.account.public_id);expect(second.data.items.map((d:any)=>d.context_id)).not.toContain(inserted.public_id)
 recordLarkEvidence('database',{account:f.a.account.public_id,first:first.data.items.map((d:any)=>d.context_id),second:second.data.items.map((d:any)=>d.context_id)})
})
it('LARK-AUTH-DEVICES-002: cursor tampering, another account, changed page size and malformed limits are rejected',async()=>{
 const f=await fixture(),other=await fixture();await device(f)
 const first=await list(f,{limit:'1'});expect(first.ok).toBe(true);const cursor=first.data.next_cursor
 for(const q of [{limit:'2',cursor},{limit:'1',cursor:cursor.slice(0,-3)+'bad'},{limit:'1',cursor:'bad'}])expect(await list(f,q)).toMatchObject({ok:false,error:{code:'INVALID_CURSOR'}})
 expect(await list(other,{limit:'1',cursor})).toMatchObject({ok:false,error:{code:'INVALID_CURSOR'}})
 for(const limit of ['0','101','-1','nan','1.5'])expect(await list(f,{limit})).toMatchObject({ok:false,error:{code:'INVALID_ARGUMENT'}})
 expect(await list(f,{}, {cookie:f.b.cookie})).toMatchObject({ok:false,error:{code:'UNAUTHENTICATED'}})
})
it('LARK-AUTH-DEVICES-003: native devices remain real device sessions and old revoked history is outside the thirty-day window',async()=>{
 const f=await fixture(),db=service.db.admin,[d]=await db`INSERT INTO feishu_admin.managed_device(tenant_id,member_id,device_key,name,platform) VALUES (${f.a.tenant.id},${f.a.member.id},${randomUUID()},'Synthetic mobile','ios') RETURNING id`
 const[s]=await db`INSERT INTO feishu_admin.login_session(tenant_id,member_id,tenant_account_id,browser_session_id,device_id,client_kind,native_client_id,token_hash,auth_method,expires_at,token_family_id,auth_version,auth_level,auth_time,absolute_expires_at,idle_expires_at) VALUES (${f.a.tenant.id},${f.a.member.id},${f.a.account.id},NULL,${d!.id},'ios','mokelay.ios',${randomBytes(32).toString('hex')},'password',now()+interval '1 hour',${randomUUID()},1,'single',now(),now()+interval '1 hour',now()+interval '1 hour') RETURNING public_id`
 const old=await device(f,'revoked');await db`UPDATE feishu_admin.login_session SET revoked_at=now()-interval '31 days' WHERE id=${old.id}`
 const r=await list(f);expect(r,JSON.stringify(r)).toMatchObject({ok:true});expect(r.data.items).toHaveLength(2);expect(r.data.items.find((x:any)=>x.context_id===s!.public_id)).toMatchObject({device_type:'mobile',browser_name:'Native / ios',is_current:false});expect(r.data.items.map((x:any)=>x.context_id)).not.toContain(old.public_id)
})

import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import { beforeAll,beforeEach,afterAll,afterEach,it,expect } from 'vitest'
import { createLarkTestDatabase } from '../helpers/lark-postgres'
import { mysqlRole } from '../helpers/lark-mysql-role'
import { recordLarkEvidence } from '../helpers/lark-evidence'
let db:Awaited<ReturnType<typeof createLarkTestDatabase>>,web:Awaited<ReturnType<typeof mysqlRole>>,worker:Awaited<ReturnType<typeof mysqlRole>>
beforeAll(async()=>{db=await createLarkTestDatabase();web=await mysqlRole();worker=await mysqlRole(db.workerUrl)},120000)
beforeEach(async()=>{await db.admin`TRUNCATE feishu_admin.tenant,feishu_admin.login_identifier,feishu_admin.browser_session CASCADE`;await web.query('SET @mokelay_app_tenant_id=NULL,@mokelay_app_member_id=NULL')})
afterEach(()=>recordLarkEvidence('database',{checks:'Restricted Web procedures return only scoped minimal identifiers; Worker cannot execute; base tables remain denied.'}))
afterAll(async()=>{if(web)await web.close();if(worker)await worker.close();if(db)await db.close()})
async function person(){const[t]=await db.admin`INSERT INTO feishu_admin.tenant(code,name) VALUES (${randomUUID()},'Identity fixture') RETURNING id,public_id`,[m]=await db.admin`INSERT INTO feishu_admin.member(tenant_id,public_id,display_name,account_status) VALUES (${t!.id},${randomUUID()},'Private profile name','active') RETURNING id,public_id`,[a]=await db.admin`INSERT INTO feishu_admin.tenant_account(tenant_id,member_id,status) VALUES (${t!.id},${m!.id},'active') RETURNING id`;return{tenant:t!,member:m!,account:a!}}
async function fixture(kind='email'){
 const caller=await person(),target=await person(),other=await person(),hash=createHmac('sha256',randomBytes(32)).update('controlled synthetic channel').digest(),authHash=hash.toString('base64url'),hex=hash.toString('hex')
 const[identifier]=await db.admin`INSERT INTO feishu_admin.login_identifier(kind,issuer,normalized_hmac,ciphertext,key_ref,status) VALUES (${kind},${kind==='phone'?'phone:e164':'email:exact-local'},${authHash},${Buffer.from('controlled-ciphertext')},'test-key','active') RETURNING id`
 const[browser]=await db.admin`INSERT INTO feishu_admin.browser_session(binding_hash,display_name,expires_at) VALUES (${randomBytes(32).toString('hex')},'Synthetic verification',now()+interval '1 hour') RETURNING id`,[flow]=await db.admin`INSERT INTO feishu_admin.auth_flow(browser_session_id,intent,return_path,expires_at) VALUES (${browser!.id},'login','/',now()+interval '1 hour') RETURNING id`
 const[binding]=await db.admin`INSERT INTO feishu_admin.tenant_account_identifier(tenant_id,tenant_account_id,identifier_id,verified_at,bound_at,verification_flow_id) VALUES (${target.tenant.id},${target.account.id},${identifier!.id},now(),now(),${flow!.id}) RETURNING id`
 const[channel]=await db.admin`INSERT INTO feishu_admin.ct_verified_channel(public_id,tenant_id,member_id,kind,lookup_hmac,verified_at) VALUES (${randomUUID()},${target.tenant.id},${target.member.id},${kind},${hex},now()) RETURNING id`
 await db.admin`INSERT INTO feishu_admin.ct_preferences(public_id,tenant_id,member_id,discover_phone,discover_email) VALUES (${randomUUID()},${target.tenant.id},${target.member.id},true,true)`
 await web.query('SET @mokelay_app_tenant_id=?,@mokelay_app_member_id=?',[caller.tenant.id,caller.member.id])
 return{caller,target,other,kind,hex,authHash,identifier:identifier!,binding:binding!,channel:channel!,rows:()=>web.call('read_contact_discovery_candidates',[kind,hex,authHash]),exact:()=>web.call('read_contact_discovery_identity',[kind,hex,authHash,target.tenant.public_id,target.member.public_id])}
}
it('LARK-MYSQL-DISCOVERY-001: exact current channel and opt-in return only four identity fields without exposing profile or channel values',async()=>{
 for(const kind of['phone','email']){const f=await fixture(kind),expected=[{tenant_id:f.target.tenant.id,member_id:f.target.member.id,tenant_public_id:f.target.tenant.public_id,member_public_id:f.target.member.public_id}];expect(await f.rows()).toEqual(expected);expect(await f.exact()).toEqual(expected);expect(await web.query('SELECT id FROM member WHERE id=?',[f.target.member.id])).toEqual([]);await expect(web.query('SELECT id FROM lark.member')).rejects.toBeDefined()}
})
it('LARK-MYSQL-DISCOVERY-002: empty context, same tenant and exact target mismatch cannot discover identities',async()=>{
 const f=await fixture();expect(await web.call('read_contact_discovery_identity',[f.kind,f.hex,f.authHash,f.other.tenant.public_id,f.other.member.public_id])).toEqual([])
 await web.query('SET @mokelay_app_tenant_id=NULL,@mokelay_app_member_id=NULL');expect(await f.rows()).toEqual([])
 await web.query('SET @mokelay_app_tenant_id=?,@mokelay_app_member_id=?',[f.target.tenant.id,f.target.member.id]);expect(await f.rows()).toEqual([])
})
it('LARK-MYSQL-DISCOVERY-003: changing either keyed digest or kind never returns an indexed identity',async()=>{
 const f=await fixture();for(const args of[[f.kind,'0'.repeat(64),f.authHash],[f.kind,f.hex,randomBytes(32).toString('base64url')],['phone',f.hex,f.authHash]])expect(await web.call('read_contact_discovery_candidates',args)).toEqual([])
})
it('LARK-MYSQL-DISCOVERY-004: private opt-out, index revocation and future verification each immediately remove the match',async()=>{
 const f=await fixture();await db.admin`UPDATE feishu_admin.ct_preferences SET discover_email=false WHERE tenant_id=${f.target.tenant.id}`;expect(await f.rows()).toEqual([]);await db.admin`UPDATE feishu_admin.ct_preferences SET discover_email=true WHERE tenant_id=${f.target.tenant.id}`
 await db.admin`UPDATE feishu_admin.ct_verified_channel SET revoked_at=now() WHERE id=${f.channel.id}`;expect(await f.rows()).toEqual([]);await db.admin`UPDATE feishu_admin.ct_verified_channel SET revoked_at=NULL,verified_at=now()+interval '1 hour' WHERE id=${f.channel.id}`;expect(await f.rows()).toEqual([])
})
it('LARK-MYSQL-DISCOVERY-005: stale index cannot authorize a revoked Auth binding, future binding or inactive identifier',async()=>{
 const f=await fixture();await db.admin`UPDATE feishu_admin.tenant_account_identifier SET revoked_at=now() WHERE id=${f.binding.id}`;expect(await f.rows()).toEqual([]);await db.admin`UPDATE feishu_admin.tenant_account_identifier SET revoked_at=NULL,bound_at=now()+interval '1 hour' WHERE id=${f.binding.id}`;expect(await f.rows()).toEqual([]);await db.admin`UPDATE feishu_admin.tenant_account_identifier SET bound_at=now() WHERE id=${f.binding.id}`;await db.admin`UPDATE feishu_admin.login_identifier SET status='blocked' WHERE id=${f.identifier.id}`;expect(await f.rows()).toEqual([])
})
it('LARK-MYSQL-DISCOVERY-006: discovery lock permits only caller or exact hash-matched tenant and does not grant row reads',async()=>{
 const f=await fixture();await web.query('BEGIN');try{expect(await web.call('lock_contact_discovery_tenant',[f.kind,f.hex,f.target.tenant.id])).toEqual([{tenant_id:f.target.tenant.id}]);expect(await web.call('lock_contact_discovery_tenant',[f.kind,f.hex,f.caller.tenant.id])).toEqual([{tenant_id:f.caller.tenant.id}]);expect(await web.call('lock_contact_discovery_tenant',[f.kind,f.hex,f.other.tenant.id])).toEqual([]);expect(await web.query('SELECT id FROM tenant WHERE id=?',[f.target.tenant.id])).toEqual([])}finally{await web.query('ROLLBACK')}
})
it('LARK-MYSQL-DISCOVERY-007: share possession returns minimal owner identity and revocation or expiry removes the lookup',async()=>{
 const f=await fixture(),hash=randomBytes(32).toString('hex'),id=randomUUID();await db.admin`INSERT INTO feishu_admin.ct_share_token(public_id,tenant_id,member_id,token_hash,expires_at) VALUES (${id},${f.target.tenant.id},${f.target.member.id},${hash},now()+interval '1 hour')`
 expect(await web.call('read_contact_share_identity',[hash])).toEqual([{tenant_id:f.target.tenant.id,member_id:f.target.member.id,share_public_id:id,tenant_public_id:f.target.tenant.public_id,member_public_id:f.target.member.public_id}]);expect(await web.call('read_contact_share_identity',[randomBytes(32).toString('hex')])).toEqual([])
 await db.admin`UPDATE feishu_admin.ct_share_token SET revoked_at=now() WHERE public_id=${id}`;expect(await web.call('read_contact_share_identity',[hash])).toEqual([]);await db.admin`UPDATE feishu_admin.ct_share_token SET revoked_at=NULL,created_at=now()-interval '2 hours',expires_at=now()-interval '1 hour' WHERE public_id=${id}`;expect(await web.call('read_contact_share_identity',[hash])).toEqual([])
})
it('LARK-MYSQL-DISCOVERY-008: possession lock does not reveal unrelated tenants and Worker cannot execute any of the five Web-only functions',async()=>{
 const f=await fixture(),hash=randomBytes(32).toString('hex');await db.admin`INSERT INTO feishu_admin.ct_share_token(public_id,tenant_id,member_id,token_hash,expires_at) VALUES (${randomUUID()},${f.target.tenant.id},${f.target.member.id},${hash},now()+interval '1 hour')`;await web.query('BEGIN');try{expect(await web.call('lock_contact_share_tenant',[hash,f.target.tenant.id])).toEqual([{tenant_id:f.target.tenant.id}]);expect(await web.call('lock_contact_share_tenant',[hash,f.other.tenant.id])).toEqual([])}finally{await web.query('ROLLBACK')}
 for(const[name,args]of[['read_contact_discovery_candidates',[f.kind,f.hex,f.authHash]],['read_contact_discovery_identity',[f.kind,f.hex,f.authHash,f.target.tenant.public_id,f.target.member.public_id]],['lock_contact_discovery_tenant',[f.kind,f.hex,f.target.tenant.id]],['read_contact_share_identity',[hash]],['lock_contact_share_tenant',[hash,f.target.tenant.id]]]as const)await expect(worker.call(name,[...args])).rejects.toBeDefined()
 await web.query('SET @mokelay_app_member_id=NULL');expect(await web.call('read_contact_share_identity',[hash])).toEqual([]);expect(await web.call('lock_contact_share_tenant',[hash,f.target.tenant.id])).toEqual([])
})

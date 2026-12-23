import {createHmac,randomBytes,randomUUID} from 'node:crypto'
import {beforeAll,expect,it,vi} from 'vitest'
import type {ApplicationRelease} from 'mokelay-server-core/utils/application-release'
import {assertLarkApiData,auditedFetch} from '../helpers/lark-evidence'
import {docsFixture,docsErrorMap} from '../helpers/docs-fixture'
import {blobs,digest} from '../helpers/messenger-m2-storage'

const key=randomBytes(32)
beforeAll(()=>{vi.stubEnv('LARK_DOCS_LINK_KEY_B64',key.toString('base64'))})
type Entry=ApplicationRelease['http'][number]
function endpoint(uuid:string,operationId:string,path:string,method:'GET'|'POST'='GET',image=false):Entry {
 return {uuid,method,module:'docs',auth:'public',path:'/api/lark/'+uuid,
    origin:{operationId,path:'/api/docs/v1'+path,method},errorMap:docsErrorMap,
    ...(image?{transport:'protocol',protocolPolicy:'docs.image'}:{transport:'json'})}
}
const exchange=endpoint('5278cf33-3d45-5a74-b282-3d38bcee12ac','docLinkExchange','/link-sessions','POST')
const read=endpoint('f4d4f271-bf11-52a7-a48f-ba7c2c25b67b','docPublicRead','/public/resources/{resource_id}')
const image=endpoint('356552b5-678d-5d67-8c23-1ecc1e311bd1','docPublicImage','/public/resources/{resource_id}/files/{binding_id}/image','GET',true)
const f=docsFixture(['docLinkCreate','docLinkRevoke','docLinkExchange','docPublicRead','docPublicImage'],{links:true,entries:[exchange,read,image]})
const redeem=async(token:string,password?:string,headers:Record<string,string>={})=>{
 const response=await auditedFetch(f.base+exchange.path,{method:'POST',body:JSON.stringify({token,password}),
    headers:{origin:f.base,'content-type':'application/json',...headers}})
 const raw=response.headers.get('set-cookie')??''
 return {raw,cookie:raw.split(';')[0]!,body:await response.json()}
}
const get=async(resource_id:string,cookie:string,headers:Record<string,string>={})=>{
 const response=await auditedFetch(f.base+read.path+'?resource_id='+resource_id,{headers:{cookie,...headers}})
 return response.json()
}
it('TC-DOC-LINK-01/02 · 256-bit capability sealed once, role and current policy gate issuance and versioned revocation',async()=>{
 await f.app.snapshot()
 const {db,owner,editor,resource_id,id}=await f.seed(),idem=randomUUID(),password=randomBytes(12).toString('hex')
 const body={resource_id,role:'viewer',scope:'anonymous',password}
 const create=()=>f.request(owner,'docLinkCreate',body,{key:idem})
 await db.admin`UPDATE feishu_admin.doc_policy SET external_allowed=false WHERE tenant_id=${owner.t}`
 const denied=await create()
 expect(denied.error?.code,denied.error?.message).toBe('FORBIDDEN')
 await db.admin`UPDATE feishu_admin.doc_policy SET external_allowed=true WHERE tenant_id=${owner.t}`
 await db.admin`UPDATE feishu_admin.doc_resource SET external_allowed=true WHERE id=${id}`
 expect((await f.request(editor,'docLinkCreate',body)).error?.code).toBe('FORBIDDEN')
 expect((await f.request(owner,'docLinkCreate',{...body,role:'editor'})).error?.code).toBe('FORBIDDEN')
 const created=await create()
 expect(created.ok,created.error?.code).toBe(true)
 const {id:link_id,url,expires_at}=created.data
 const token=url.split('#')[1]
 expect(token.length).toBe(80)
 const hash=createHmac('sha256',key).update(token).digest('hex')
 const [row]=await db.admin`SELECT id,tenant_id,resource_id,role,scope,expires_at,created_at,token_hash,password_hash,row_version FROM feishu_admin.doc_share_link WHERE public_id=${link_id}`
 expect(row!.token_hash===hash).toBe(true)
 expect(String(row!.password_hash).startsWith('$argon2id$')).toBe(true)
 expect(new Date(row!.expires_at as string).getTime()).toBe(Date.parse(expires_at))
 expect(Math.round((Date.parse(expires_at)-new Date(row!.created_at as string).getTime())/86400000)).toBe(7)
 expect((await create()).error?.code).toBe('LINK_SECRET_ALREADY_ISSUED')
 expect((await f.request(owner,'docLinkCreate',{...body,expires_in_days:1},{key:idem})).error?.code).toBe('IDEMPOTENCY_CONFLICT')
 assertLarkApiData('docLinkCreate','Only one scoped viewer link with secret MAC, verifier and no plaintext token',
    await db.admin`SELECT tenant_id,resource_id,scope,role,row_version FROM feishu_admin.doc_share_link WHERE resource_id=${id}`,
    [{tenant_id:owner.t,resource_id:id,scope:'anonymous',role:'viewer',row_version:'1'}])
 const command={link_id,resource_id},requestKey=randomUUID()
 expect((await f.request(editor,'docLinkRevoke',command,{ifMatch:'"1"'})).error?.code).toBe('FORBIDDEN')
 expect((await f.request(owner,'docLinkRevoke',command,{ifMatch:'"2"'})).error?.code).toBe('VERSION_CONFLICT')
 const revoke=()=>f.request(owner,'docLinkRevoke',command,{key:requestKey,ifMatch:'"1"'})
 expect(await revoke()).toMatchObject({ok:true,data:{ok:true,version:2}})
 expect(await revoke()).toMatchObject({ok:true,data:{ok:true,version:2}})
 assertLarkApiData('docLinkRevoke','A stale version, unauthorized role and idempotent replay cannot double revoke',
    await db.admin`SELECT row_version FROM feishu_admin.doc_share_link WHERE public_id=${link_id} AND revoked_at IS NOT NULL`,[{row_version:'2'}])
},60000)

it('TC-DOC-LINK-01/02/03 · anonymous cookie bound to current body, no private member links, live policy and immediate revocation',async()=>{
 const {db,owner,resource_id,id,title}=await f.seed(),password=randomUUID(),binding_id=randomUUID()
 const body={resource_id,scope:'anonymous',role:'viewer',password}
 await db.admin`UPDATE feishu_admin.doc_policy SET external_allowed=true WHERE tenant_id=${owner.t}`
 await db.admin`UPDATE feishu_admin.doc_resource SET external_allowed=true WHERE id=${id}`
 const created=await f.request(owner,'docLinkCreate',body)
 expect(created.ok,created.error?.message).toBe(true)
 const token=created.data.url.split('#')[1]
 expect((await redeem(token,password,{origin:'https://cross-origin.invalid'})).body.error?.code).toBe('CSRF_INVALID')
 const wrong=await redeem(token,randomUUID())
 expect(wrong.body.error?.code,wrong.body.error?.message).toBe('LINK_UNAVAILABLE')
 expect(wrong.cookie).toBe('')
 const grant=await redeem(token,password)
 expect(grant.body.ok,grant.body.error?.message).toBe(true)
 expect(grant.body.data).toEqual({resource_id,role:'viewer',expires_at:expect.any(String)})
 expect(grant.cookie.startsWith('__Host-doc_link=')).toBe(true)
 for(const v of ['HttpOnly','Secure','SameSite=Lax','Path=/'])expect(grant.raw.includes(v)).toBe(true)
 const hash=digest(Buffer.from(grant.cookie.split('=')[1]!))
 const [session]=await db.admin`SELECT s.session_hash,s.created_at,s.expires_at,s.member_id,s.tenant_id,l.public_id FROM feishu_admin.doc_link_session s
    JOIN feishu_admin.doc_share_link l ON l.id=s.link_id WHERE l.public_id=${created.data.id}`
 expect(session!.session_hash===hash).toBe(true)
 const ms=new Date(session!.expires_at as string).getTime()-new Date(session!.created_at as string).getTime()
 expect(ms).toBeGreaterThan(280000)
 expect(ms).toBeLessThanOrEqual(300000)
 assertLarkApiData('docLinkExchange','Successful public redemption creates one anonymous row with a bounded expiry, failed password creates none',
    await db.admin`SELECT s.tenant_id,s.member_id,l.public_id FROM feishu_admin.doc_link_session s JOIN feishu_admin.doc_share_link l ON l.id=s.link_id WHERE l.public_id=${created.data.id}`,
    [{tenant_id:owner.t,member_id:null,public_id:created.data.id}])
 const target=randomUUID()
 const blocks=[{id:randomUUID(),type:'paragraph',text:'Only current text'},{id:randomUUID(),type:'mention',target_id:target},
     {id:randomUUID(),type:'file',binding_id:randomUUID()},{id:randomUUID(),type:'image',binding_id}]
 await db.admin`UPDATE feishu_admin.doc_content SET render_json=${JSON.stringify({schema_version:1,blocks})},head_seq=2,block_count=4 WHERE resource_id=${id}`
 const view=await get(resource_id,grant.cookie)
 expect(view.ok,view.error?.message).toBe(true)
 expect(view.data).toEqual({id:resource_id,title,document:{schema_version:1,blocks:[blocks[0],...blocks.slice(1,3).map(b=>({id:b.id,type:'paragraph',text:'[受限内容]'})),blocks[3]]}})
 assertLarkApiData('docPublicRead','Body is the active current revision, not a named or exported version',
    await db.admin`SELECT c.block_count,c.head_seq,r.public_id,r.title FROM feishu_admin.doc_content c JOIN feishu_admin.doc_resource r ON r.id=c.resource_id WHERE r.id=${id}`,
    [{block_count:4,head_seq:'2',public_id:view.data.id,title:view.data.title}])
 expect((await get(randomUUID(),grant.cookie)).error?.code).toBe('LINK_UNAVAILABLE')
 expect((await get(resource_id,grant.cookie+'; '+grant.cookie)).error?.code).toBe('LINK_UNAVAILABLE')
 await db.admin`UPDATE feishu_admin.doc_policy SET external_allowed=false WHERE tenant_id=${owner.t}`
 expect((await get(resource_id,grant.cookie)).error?.code).toBe('LINK_UNAVAILABLE')
 await db.admin`UPDATE feishu_admin.doc_policy SET external_allowed=true WHERE tenant_id=${owner.t}`
 expect((await f.request(owner,'docLinkRevoke',{resource_id,link_id:created.data.id},{ifMatch:'"1"'})).ok).toBe(true)
 expect((await get(resource_id,grant.cookie)).error?.code).toBe('LINK_UNAVAILABLE')
 expect((await redeem(token,password)).body.error?.code).toBe('LINK_UNAVAILABLE')
},60000)

it('TC-DOC-LINK-03 · image proxy binds current render block, reported MIME, clean immutable object and live reference',async()=>{
 const {db,owner,id,resource_id}=await f.seed(),binding_id=randomUUID()
 await db.admin`UPDATE feishu_admin.doc_policy SET external_allowed=true WHERE tenant_id=${owner.t}`
 await db.admin`UPDATE feishu_admin.doc_resource SET external_allowed=true WHERE id=${id}`
 const created=await f.request(owner,'docLinkCreate',{resource_id,role:'viewer',scope:'anonymous'})
 expect(created.ok,created.error?.message).toBe(true)
 const grant=await redeem(created.data.url.split('#')[1])
 expect(grant.body.ok,grant.body.error?.message).toBe(true)
 const bytes=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64')
 const sha=digest(bytes),version=randomUUID(),object_id=randomUUID(),key='lark/'+owner.t+'/objects/'+object_id
 const [managed]=await db.admin`INSERT INTO feishu_admin.managed_resource(tenant_id,kind,external_key,title,owner_member_id,status)
    VALUES(${owner.t},'file',${randomUUID()},'Inline',${owner.m},'active') RETURNING id`
 const [object]=await db.admin`INSERT INTO feishu_admin.stored_object(tenant_id,resource_id,public_id,provider,bucket,object_key,version_key,sha256,content_type,original_name,size_bytes,object_state,scan_state)
   VALUES(${owner.t},${managed!.id},${object_id},'s3','private-files',${key},${version},${sha},'image/png','private.png',${String(bytes.length)},'ready','clean') RETURNING id`
 await db.admin`INSERT INTO feishu_admin.doc_file_binding(tenant_id,resource_id,public_id,stored_object_id,\`usage\`)
   VALUES(${owner.t},${id},${binding_id},${object!.id},'attachment')`
 await db.admin`INSERT INTO feishu_admin.file_reference(tenant_id,stored_object_id,resource_kind,resource_public_id,binding_public_id)
   VALUES(${owner.t},${object!.id},'doc',${resource_id},${binding_id})`
 blobs.set('/private-files/'+key,{bytes,version})
 const path=f.base+image.path+'?resource_id='+resource_id+'&binding_id='+binding_id
 const request=(range?:string)=>auditedFetch(path,{headers:{cookie:grant.cookie,...(range?{range}:{})}})
 const render=async(type:string)=>db.admin`UPDATE feishu_admin.doc_content SET render_json=${JSON.stringify({schema_version:1,blocks:[{type,id:randomUUID(),binding_id}]})},head_seq=head_seq+1,block_count=1 WHERE resource_id=${id}`
 await render('image')
 const view=await request()
 expect(view.status,view.status===200?'':await view.text()).toBe(200)
 expect(view.headers.get('content-type')).toBe('image/png')
 expect(view.headers.get('x-content-type-options')).toBe('nosniff')
 expect(view.headers.get('cache-control')).toContain('no-store')
 expect(view.headers.get('content-disposition')).toBe('inline')
 const actual=Buffer.from(await view.arrayBuffer())
 const [saved]=await db.admin`SELECT o.sha256,o.size_bytes FROM feishu_admin.stored_object o
   JOIN feishu_admin.doc_file_binding b ON o.id=b.stored_object_id JOIN feishu_admin.file_reference r ON r.binding_public_id=b.public_id
    AND r.stored_object_id=o.id WHERE b.public_id=${binding_id} AND r.resource_public_id=${resource_id} AND b.removed_at IS NULL AND r.removed_at IS NULL AND o.scan_state='clean'`
 assertLarkApiData('docPublicImage','Full image digest and byte count equal current authorized object',
   {bytes:actual.length,objectSha256:saved!.sha256,sha256:digest(actual),range:null},{bytes:Number(saved!.size_bytes),objectSha256:sha,sha256:sha,range:null})
 const part=await request('bytes=0-7')
 expect(part.status).toBe(206)
 expect(part.headers.get('content-range')).toBe('bytes 0-7/'+bytes.length)
 expect(Buffer.from(await part.arrayBuffer())).toEqual(bytes.subarray(0,8))
 expect((await request('bytes=9000-')).status).toBe(416)
 await render('file')
 expect((await request()).status).toBe(404)
 await render('image')
 await db.admin`UPDATE feishu_admin.stored_object SET content_type='image/svg+xml' WHERE id=${object!.id}`
 expect((await request()).status).toBe(404)
 await db.admin`UPDATE feishu_admin.stored_object SET content_type='image/png',scan_state='pending',object_state='processing' WHERE id=${object!.id}`
 expect((await request()).status).toBe(404)
 await db.admin`UPDATE feishu_admin.stored_object SET scan_state='clean',object_state='ready' WHERE id=${object!.id}`
 await db.admin`UPDATE feishu_admin.file_reference SET removed_at=now() WHERE binding_public_id=${binding_id}`
 expect((await request('bytes=0-7')).status).toBe(404)
},60000)

it('TC-DOC-LINK-02 · tenant cookie requires same authenticated member, valid ancestors and live lease',async()=>{
 const {db,owner,editor,outsider,spaceId,id}=await f.seed({kind:'folder'})
 const doc=await f.resource(owner,{spaceId,parent:id})
 const created=await f.request(owner,'docLinkCreate',{resource_id:doc.resource_id,role:'editor',scope:'tenant',expires_in_days:1})
 expect(created.ok,created.error?.message).toBe(true)
 const token=created.data.url.split('#')[1]
 expect((await redeem(token)).body.error?.code).toBe('LINK_UNAVAILABLE')
 const foreign=await f.actor()
 expect((await redeem(token,undefined,foreign.cookie)).body.error?.code).toBe('LINK_UNAVAILABLE')
 const grant=await redeem(token,undefined,editor.cookie)
 expect(grant.body.ok,grant.body.error?.message).toBe(true)
 expect(grant.body.data.role).toBe('editor')
 const bound=(actor:typeof editor)=>({...actor.cookie,cookie:actor.cookie.cookie+'; '+grant.cookie})
 expect((await get(doc.resource_id,grant.cookie)).error?.code).toBe('LINK_UNAVAILABLE')
 expect((await get(doc.resource_id,'',bound(outsider))).error?.code).toBe('LINK_UNAVAILABLE')
 expect((await get(doc.resource_id,'',bound(editor))).ok).toBe(true)
 assertLarkApiData('docLinkExchange','Only same-tenant authenticated user can claim the tenant editor session',
  await db.admin`SELECT s.member_id,s.tenant_id,l.scope,l.role FROM feishu_admin.doc_link_session s JOIN feishu_admin.doc_share_link l ON l.id=s.link_id WHERE l.public_id=${created.data.id}`,
   [{member_id:editor.m,tenant_id:editor.t,scope:'tenant',role:'editor'}])
 await db.admin`UPDATE feishu_admin.doc_resource SET state='trashed',trashed_at=now(),purge_after=now()+interval '1 day',trash_batch=${randomUUID()} WHERE id=${id}`
 expect((await get(doc.resource_id,'',bound(editor))).error?.code).toBe('LINK_UNAVAILABLE')
 await db.admin`UPDATE feishu_admin.doc_resource SET state='active',trashed_at=NULL,purge_after=NULL,trash_batch=NULL WHERE id=${id}`
 await db.admin`UPDATE feishu_admin.doc_link_session SET created_at=now()-interval '5 minutes',expires_at=now()-interval '1 second' WHERE member_id=${editor.m}`
 expect((await get(doc.resource_id,'',bound(editor))).error?.code).toBe('LINK_UNAVAILABLE')
},60000)

it('TC-DOC-EXTRA-LINK-PASSWORD · IP changes cannot clear persisted per-token lockout, wrong guesses commit independently',async()=>{
 const {db,owner,id,resource_id}=await f.seed(),password=randomUUID()
 await db.admin`UPDATE feishu_admin.doc_policy SET external_allowed=true WHERE tenant_id=${owner.t}`
 await db.admin`UPDATE feishu_admin.doc_resource SET external_allowed=true WHERE id=${id}`
 const created=await f.request(owner,'docLinkCreate',{resource_id,role:'viewer',scope:'anonymous',password})
 expect(created.ok).toBe(true)
 const token:string=created.data.url.split('#')[1],hash=createHmac('sha256',key).update(token).digest('hex')
 const tokenBucket=digest(Buffer.from('docs.link.token.v1:'+hash)),ipBucket=digest(Buffer.from('docs.link.ip.v1:127.0.0.1'))
 for(let i=0;i<2;i++)expect((await redeem(token,randomUUID())).body.error?.code).toBe('LINK_UNAVAILABLE')
 assertLarkApiData('docLinkExchange','Each rejected password still advances a persistent token counter',
    await db.admin`SELECT SUM(attempt_count) AS attempts FROM feishu_admin.auth_rate_limit_bucket WHERE dimension='identifier' AND key_hash=${tokenBucket}`,[{attempts:'2'}])
 // Move previous IP usage out of this address's bucket and place this token
 // at its boundary. The selector in the HTTP request never chooses an IP.
 await db.admin`UPDATE feishu_admin.auth_rate_limit_bucket SET attempt_count=0 WHERE key_hash=${ipBucket}`
 await db.admin`UPDATE feishu_admin.auth_rate_limit_bucket SET attempt_count=12 WHERE key_hash=${tokenBucket}`
 const blocked=await redeem(token,password,{'x-forwarded-for':'198.51.100.10'})
 expect(blocked.body.error?.code,blocked.body.error?.message).toBe('RATE_LIMITED')
 expect(blocked.cookie).toBe('')
 await db.admin`UPDATE feishu_admin.auth_rate_limit_bucket SET attempt_count=1 WHERE key_hash=${tokenBucket}`
 await db.admin`UPDATE feishu_admin.auth_rate_limit_bucket SET attempt_count=100 WHERE key_hash=${ipBucket}`
 const blockedIP=await redeem(token,password,{'x-forwarded-for':'203.0.113.1'})
 expect(blockedIP.body.error?.code,blockedIP.body.error?.message).toBe('RATE_LIMITED')
 expect(blockedIP.cookie).toBe('')
 expect(await db.admin`SELECT s.id FROM feishu_admin.doc_link_session s JOIN feishu_admin.doc_share_link l ON l.id=s.link_id WHERE l.public_id=${created.data.id}`).toEqual([])
 await db.admin`UPDATE feishu_admin.auth_rate_limit_bucket SET attempt_count=0 WHERE key_hash=${ipBucket}`
},60000)

it('TC-DOC-LINK-01/02 · simultaneous creation discloses one fragment and stores no replayable plaintext',async()=>{
 const {db,owner,resource_id,id}=await f.seed(),key=randomUUID(),password=randomUUID()
 const body={resource_id,scope:'tenant',role:'viewer',expires_in_days:30,password}
 const attempts=await Promise.all([1,2].map(()=>f.request(owner,'docLinkCreate',body,{key})))
 const successful=attempts.filter(x=>x.ok),failed=attempts.filter(x=>!x.ok)
 expect(successful).toHaveLength(1)
 expect(failed.map(x=>x.error.code)).toEqual(['LINK_SECRET_ALREADY_ISSUED'])
 const token=successful[0].data.url.split('#')[1]
 const link_id=successful[0].data.id
 const recorded=await db.admin`SELECT public_id,expires_at,created_at,token_hash,password_hash FROM feishu_admin.doc_share_link WHERE resource_id=${id}`
 expect(recorded).toHaveLength(1)
 expect(Math.round((new Date(recorded[0]!.expires_at as string).getTime()-new Date(recorded[0]!.created_at as string).getTime())/86400000)).toBe(30)
 const durable=[...recorded,...await db.admin`SELECT * FROM feishu_admin.doc_idempotency WHERE tenant_id=${owner.t}`,
     ...await db.admin`SELECT * FROM feishu_admin.doc_event WHERE tenant_id=${owner.t}`,
     ...await db.admin`SELECT * FROM feishu_admin.audit_event WHERE tenant_id=${owner.t}`,
     ...await db.admin`SELECT * FROM feishu_admin.outbox_event WHERE tenant_id=${owner.t}`]
 for(const secret of [password,token])expect(JSON.stringify(durable).includes(secret)).toBe(false)
 assertLarkApiData('docLinkCreate','One concurrent winner returns the only secret, replay receipt holds only the link ID',
    await db.admin`SELECT public_id FROM feishu_admin.doc_share_link WHERE resource_id=${id}`,[{public_id:link_id}])
},60000)

it('TC-DOC-LINK-02 · routing prefix cannot grant another tenant, links are bounded by their own expiration',async()=>{
 const {db,owner,id,resource_id}=await f.seed(),foreign=await f.actor()
 await db.admin`UPDATE feishu_admin.doc_policy SET external_allowed=true WHERE tenant_id=${owner.t}`
 await db.admin`UPDATE feishu_admin.doc_resource SET external_allowed=true WHERE id=${id}`
 const issued=await f.request(owner,'docLinkCreate',{resource_id,scope:'anonymous',role:'viewer'})
 expect(issued.ok).toBe(true)
 const token=issued.data.url.split('#')[1]
 const other=(await f.identity(foreign)).tenant_id
 for(const forged of [other+token.slice(36),randomUUID()+token.slice(36),token.slice(0,37)+randomBytes(32).toString('base64url'),'malformed']){
  const attempt=await redeem(forged)
  expect(attempt.body.error?.code,attempt.body.error?.message).toBe('LINK_UNAVAILABLE')
  expect(attempt.cookie).toBe('')
 }
 await db.admin`UPDATE feishu_admin.doc_share_link SET expires_at=now()+interval '2 minutes' WHERE public_id=${issued.data.id}`
 const grant=await redeem(token)
 expect(grant.body.ok,grant.body.error?.message).toBe(true)
 const [saved]=await db.admin`SELECT l.expires_at AS deadline,s.expires_at AS expiry FROM feishu_admin.doc_share_link l JOIN feishu_admin.doc_link_session s ON s.link_id=l.id WHERE l.public_id=${issued.data.id}`
 expect(new Date(saved!.expiry as string).getTime()).toEqual(new Date(saved!.deadline as string).getTime())
 expect((await get(resource_id,grant.cookie)).ok).toBe(true)
 await db.admin`UPDATE feishu_admin.doc_share_link SET created_at=now()-interval '1 day',expires_at=now()-interval '1 second' WHERE public_id=${issued.data.id}`
 expect((await get(resource_id,grant.cookie)).error?.code).toBe('LINK_UNAVAILABLE')
 expect((await redeem(token)).body.error?.code).toBe('LINK_UNAVAILABLE')
 assertLarkApiData('docLinkExchange','Forged routes and expired links never create additional sessions',
    await db.admin`SELECT s.tenant_id FROM feishu_admin.doc_link_session s JOIN feishu_admin.doc_share_link l ON l.id=s.link_id WHERE l.public_id=${issued.data.id}`,
    [{tenant_id:owner.t}])
},60000)

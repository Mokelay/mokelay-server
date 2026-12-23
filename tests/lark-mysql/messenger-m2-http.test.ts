import { messengerFetch } from '../helpers/messenger-documented'
import { createHash,createHmac,randomBytes,randomUUID } from 'node:crypto'
import { createServer,type Server } from 'node:http'
import { createApp,createRouter,toNodeListener } from 'h3'
import { beforeAll,afterAll,beforeEach,afterEach,it,expect } from 'vitest'
import { executeDatasourceTransaction } from 'mokelay-server-core/utils/db'
import { createLarkApplication } from '../../server/utils/lark/application'
import { createLarkMysqlTestDatabase } from '../helpers/lark-mysql'
import { messengerM2Release,messengerM2Ids,type MessengerM2Operation } from '../helpers/messenger-m2-release'
import { recordLarkEvidence,assertLarkApiData } from '../helpers/lark-evidence'
const lookup=randomBytes(32),csrf=randomBytes(32),cursorKey=randomBytes(32),saved:Record<string,string|undefined>={}
const caseTenants=new Set<string>();beforeEach(()=>{caseTenants.clear();transactionErrors.length=0;failBeforeCommit=false})
let failBeforeCommit=false
const transactionErrors:string[]=[]
let db:Awaited<ReturnType<typeof createLarkMysqlTestDatabase>>,server:Server,base:string
beforeAll(async()=>{
 db=await createLarkMysqlTestDatabase()
 for(const[k,v]of Object.entries({LARK_AUTH_LOOKUP_KEY_B64:lookup.toString('base64'),LARK_AUTH_CSRF_KEY_B64:csrf.toString('base64'),LARK_ORGANIZATION_CURSOR_KEY_B64:randomBytes(32).toString('base64'),LARK_ORGANIZATION_FIELD_KEY_B64:randomBytes(32).toString('base64'),LARK_MESSENGER_CURSOR_KEY_B64:cursorKey.toString('base64'),LARK_AUTH_NATIVE_AUTHORIZE_URL:'https://auth.test/authorize',LARK_AUTH_NATIVE_CLIENTS:JSON.stringify([{client_id:'host.ios',platform:'ios',redirect_uris:['https://native.test/callback']}])})){saved[k]=process.env[k];process.env[k]=v}saved.LARK_PUBLIC_ORIGINS=process.env.LARK_PUBLIC_ORIGINS
 const release=await messengerM2Release(),app=createLarkApplication({readAsset:release.readAsset,runtime:{

  executeTransaction: (source,callback,options)=>executeDatasourceTransaction(source,async execute=>{
   try {
    const value=await callback(execute)
    if(failBeforeCommit&&value&&typeof value==='object'&&'event_seq' in value){failBeforeCommit=false;throw Error('synthetic fault after final projection')}
    return value
   }catch(err:any){transactionErrors.push(String(err?.data?.code)+': '+err.message);throw err}
  },options),
 }})
 await app.snapshot();const h3=createApp(),router=createRouter();router.use('/api/lark/:apiJsonUuid',app.handler);h3.use(router);server=createServer(toNodeListener(h3));await new Promise<void>((done,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',done)});base='http://127.0.0.1:'+(server.address() as{port:number}).port;process.env.LARK_PUBLIC_ORIGINS=base
},120000)
afterAll(async()=>{if(server){server.closeAllConnections();await new Promise<void>(done=>server.close(()=>done()))}await db?.close();for(const[k,v]of Object.entries(saved))if(v===undefined)delete process.env[k];else process.env[k]=v})
async function snapshot(){
 const tenants=[...caseTenants],marks=tenants.map(()=>'?').join(',')||'NULL',owner='SELECT id FROM feishu_admin.msg_conversation WHERE owner_tenant_id IN ('+marks+')'
 const definitions={
 revisions:['msg_revision','id,message_id,editor_participant_id,message_version,body_json,plain_text,row_version','conversation_id IN ('+owner+')'],
 pins:['msg_pin','message_id,actor_participant_id,is_top','conversation_id IN ('+owner+')'],
 messages:['msg_message','id,public_id,conversation_id,seq,sender_participant_id,client_message_id,request_hash,body_json,plain_text,status,row_version','conversation_id IN ('+owner+')'],
 bindings:['msg_attachment','id,public_id,message_id,upload_id,stored_object_id,state,ordinal','conversation_id IN ('+owner+')'],
 references:['file_reference','id,stored_object_id,resource_kind,resource_public_id,binding_public_id,removed_at','tenant_id IN ('+marks+')'],
 mentions:['msg_mention','id,message_id,participant_id,via_all','conversation_id IN ('+owner+')'],
 uploads:['msg_upload','id,state,row_version','conversation_id IN ('+owner+')'],
 conversations:['msg_conversation','id,public_id,owner_tenant_id,owner_member_id,kind,governance_kind,name,pair_key,status,next_seq,next_event_seq,member_set_version,active_member_count,row_version','owner_tenant_id IN ('+marks+')'],
 participants:['msg_participant','id,conversation_id,identity_tenant_id,member_id,role,state,membership_version,history_from_seq,row_version','conversation_id IN ('+owner+')'],
 epochs:['msg_membership_epoch','conversation_id,participant_id,membership_version,valid_from_version,valid_to_version,history_from_seq,unread_from_seq','conversation_id IN ('+owner+')'],
 personal:['msg_personal_state','conversation_id,participant_id,membership_version,last_read_seq,unread_from_seq,unread_count','conversation_id IN ('+owner+')'],
 origins:['msg_group_origin','conversation_id,creator_tenant_id,creator_member_id','conversation_id IN ('+owner+')'],
 events:['msg_event','conversation_id,event_seq,event_type,payload','conversation_id IN ('+owner+')'],
 discovery:['msg_account_conversation','identity_tenant_id,member_id,conversation_public_id,membership_version,state','identity_tenant_id IN ('+marks+')'],
 receipts:['msg_idempotency','identity_tenant_id,member_id,operation_id,target_key,idempotency_key,request_hash,state,result_json','identity_tenant_id IN ('+marks+')'],
 audits:['msg_audit','tenant_id,actor_member_id,conversation_id,action,outcome','tenant_id IN ('+marks+')'],
 } as const
 const result={} as Record<keyof typeof definitions,Record<string,unknown>[]>
 for(const [name,[table,fields,where]]of Object.entries(definitions))result[name as keyof typeof definitions]=await db.admin.unsafe('SELECT '+fields+' FROM feishu_admin.'+table+' WHERE '+where+' ORDER BY id',tenants)
 return result
}
const digest=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex')
afterEach(async()=>{if(db){const rows=await snapshot();await recordLarkEvidence('database',{scope:'Only current-case tenants/conversations; full arrays asserted in each case before digesting',tables:Object.fromEntries(Object.entries(rows).map(([name,rows])=>[name,{count:rows.length,sha256:digest(rows)}]))})}})
async function member(tenant:string,name='Messenger member'){
 caseTenants.add(tenant)
 const[m]=await db.admin`INSERT INTO feishu_admin.member(tenant_id,public_id,display_name,account_status) VALUES(${tenant},${randomUUID()},${name},'active') RETURNING id,public_id`
 const[a]=await db.admin`INSERT INTO feishu_admin.tenant_account(tenant_id,member_id,status) VALUES(${tenant},${m!.id},'active') RETURNING id`
 await db.admin`INSERT INTO feishu_admin.tenant_account_credential(tenant_id,tenant_account_id,kind,credential_key,status,verifier,enabled_at) VALUES(${tenant},${a!.id},'password',${randomUUID()},'enabled','synthetic-proven-password',now())`
 const[t]=await db.admin`SELECT public_id FROM feishu_admin.tenant WHERE id=${tenant}`
 return{tenant,tenantPublic:String(t!.public_id),member:String(m!.id),memberPublic:String(m!.public_id),account:String(a!.id),name}
}
async function person(tenant?:string,name='Actor'){
 if(!tenant){const[t]=await db.admin`INSERT INTO feishu_admin.tenant(code,name) VALUES(${randomUUID()},'Messenger M2') RETURNING id`;tenant=String(t!.id)}
 const p=await member(tenant,name),browserSecret=randomBytes(32).toString('base64url'),secret=randomBytes(32).toString('base64url'),access='nat_'+randomBytes(32).toString('base64url')
 const[b]=await db.admin`INSERT INTO feishu_admin.browser_session(binding_hash,display_name,expires_at) VALUES(${createHash('sha256').update(browserSecret).digest('hex')},'M2 browser',now()+interval '1 day') RETURNING id`
 const[s]=await db.admin`INSERT INTO feishu_admin.login_session(tenant_id,member_id,tenant_account_id,browser_session_id,token_hash,auth_method,expires_at,token_family_id,auth_version,auth_level,auth_time,absolute_expires_at,idle_expires_at) VALUES(${tenant},${p.member},${p.account},${b!.id},${createHash('sha256').update(secret).digest('hex')},'password',now()+interval '1 hour',${randomUUID()},1,'single',now(),now()+interval '1 day',now()+interval '1 hour') RETURNING id,public_id`
 const[d]=await db.admin`INSERT INTO feishu_admin.managed_device(tenant_id,member_id,device_key,platform) VALUES(${tenant},${p.member},${randomUUID()},'ios') RETURNING id`
 const[n]=await db.admin`INSERT INTO feishu_admin.login_session(tenant_id,member_id,tenant_account_id,device_id,client_kind,native_client_id,token_hash,auth_method,expires_at,token_family_id,auth_version,auth_level,auth_time,absolute_expires_at,idle_expires_at) VALUES(${tenant},${p.member},${p.account},${d!.id},'ios','host.ios',${randomUUID()},'password',now()+interval '1 hour',${randomUUID()},1,'single',now(),now()+interval '1 day',now()+interval '1 hour') RETURNING id,public_id`
 await db.admin`INSERT INTO feishu_admin.native_access_token(tenant_id,session_id,token_hash,auth_version,audience,expires_at) VALUES(${tenant},${n!.id},${createHmac('sha256',lookup).update('lark.auth.native.access.v1:'+access).digest('base64url')},1,'mokelay.workspace',now()+interval '5 minutes')`
 return{...p,session:String(s!.id),sessionPublic:String(s!.public_id),native:String(n!.id),nativePublic:String(n!.public_id),cookie:{cookie:'__Host-auth_browser='+browserSecret+'; __Host-auth_'+s!.public_id+'='+secret,'x-account-context':String(s!.public_id),'x-csrf-token':createHmac('sha256',csrf).update('lark.auth.csrf.v1:'+browserSecret).digest('base64url'),origin:base},bearer:{authorization:'Bearer '+access}}
}
type Person=Awaited<ReturnType<typeof person>>
type Member=Awaited<ReturnType<typeof member>>
async function request(actor:Person,operation:MessengerM2Operation,value:Record<string,unknown>={},options:{native?:boolean,key?:string}={}){
 const method=['directCreate','groupCreate','messageSend','messageEdit','messageRecall'].includes(operation)?'POST':'GET',query=method==='GET'?new URLSearchParams(Object.entries(value).map(([k,v])=>[k,String(v)])):new URLSearchParams()
 const path='/api/lark/'+messengerM2Ids[operation],headers={...(options.native?actor.bearer:actor.cookie),'content-type':'application/json',...(method==='POST'?{'Idempotency-Key':options.key??randomUUID()}:{})}
 const res=await messengerFetch(base+path+(query.size?'?'+query:''),{method,headers,...(method==='POST'?{body:JSON.stringify(value)}:{})}),body=await res.json()
 await recordLarkEvidence('http',{operationId:operation,request:{method,path,query:Object.fromEntries(query),headers,body:method==='POST'?value:undefined},response:{status:res.status,headers:Object.fromEntries(res.headers),body}})
 return body
}
const identity=(a:Person)=>({tenant_id:a.tenantPublic,member_id:a.memberPublic})
function success(body:any){expect(body,JSON.stringify({body,transactionErrors})).toMatchObject({ok:true});return body.data}
async function group(){
 const actor=await person(),peer=await person(actor.tenant,'Peer')
 const conversation=success(await request(actor,'groupCreate',{name:'Messages',member_ids:[identity(peer)]}))
 const [row]=await db.admin`SELECT id,next_seq,next_event_seq,member_set_version FROM feishu_admin.msg_conversation WHERE public_id=${conversation.id}`
 return {actor,peer,conversation,row:row!}
}
const command=(conversation_id:string,value='你好，Messenger 😀')=>({conversation_id,type:'text',client_message_id:randomUUID(),content:{schema_version:1,blocks:[{node_id:'p1',type:'paragraph',children:[{node_id:'s1',type:'text',text:value}]}]}})
function canonical(value:any):any{
 if(Array.isArray(value))return value.map(canonical)
 return value!==null&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(k=>[k,canonical(value[k])])):value
}
async function verifySend(actor:Person,cmd:Record<string,unknown>,data:any){
 const [m]=await db.admin`SELECT m.id,m.public_id,m.client_message_id,m.request_hash,m.body_json,m.plain_text,m.seq,m.message_type,m.row_version,m.created_event_seq,m.status,m.member_set_version,m.recipient_count,p.member_id,p.identity_tenant_id,c.public_id AS conversation_public_id FROM feishu_admin.msg_message m JOIN feishu_admin.msg_participant p ON p.id=m.sender_participant_id AND p.conversation_id=m.conversation_id JOIN feishu_admin.msg_conversation c ON c.id=m.conversation_id WHERE m.public_id=${data.id}`
 expect(m).toBeDefined()
 assertLarkApiData('messageSend','source, immutable client command hash, sequence, content and membership snapshot match MySQL',m,{id:m!.id,public_id:data.id,conversation_public_id:cmd.conversation_id,seq:data.seq,request_hash:digest(canonical(cmd)),body_json:data.content,plain_text:data.fallback_text,member_id:actor.member,identity_tenant_id:actor.tenant,client_message_id:cmd.client_message_id,message_type:cmd.type,row_version:String(data.version),created_event_seq:data.event_seq,status:'active',member_set_version:data.member_set_version,recipient_count:String(data.recipient_count)})
 const events=await db.admin`SELECT e.event_type,e.event_seq,e.resource_version,e.payload,e.attempts,e.published_at FROM feishu_admin.msg_event e WHERE e.message_id=${m!.id}`
 assertLarkApiData('messageSend','exactly one durable event with public references and no message body',events,[{event_type:'message.created',event_seq:data.event_seq,resource_version:'1',payload:{conversation_id:cmd.conversation_id,message_id:data.id,message_seq:data.seq,version:'1',member_set_version:data.member_set_version,recipient_count:data.recipient_count},attempts:'0',published_at:null}])
}
const test=(name:string,run:()=>Promise<void>)=>it(name,run,60000)
test('MSG-M2-001: real Cookie and Bearer writes share current membership; SQL commit order and author are authoritative',async()=>{
 const {actor,peer,conversation,row}=await group()
 for(const [i,user] of [actor,peer].entries()){
  const cmd=command(conversation.id),data=success(await request(user,'messageSend',cmd,{native:i===1}))
  expect(data).toMatchObject({sender:{...identity(user),display_name:user.name},seq:String(BigInt(String(row.next_seq))+BigInt(i)),event_seq:String(BigInt(String(row.next_event_seq))+BigInt(i)),content:cmd.content,recipient_count:1,member_set_version:row.member_set_version,capabilities:{can_edit:true,can_recall:true}})
  await verifySend(user,cmd,data)
 }
 const [c]=await db.admin`SELECT next_seq,next_event_seq FROM feishu_admin.msg_conversation WHERE id=${row.id}`
 assertLarkApiData('messageSend','two durable messages advance both cursors exactly twice',c,{next_seq:String(BigInt(String(row.next_seq))+2n),next_event_seq:String(BigInt(String(row.next_event_seq))+2n)})
})

async function rejected(actor:Person,cmd:Record<string,unknown>,code:string,key=randomUUID()){
 const before=await snapshot()
 const denied=await request(actor,'messageSend',cmd,{key})
 expect(denied,JSON.stringify({denied,transactionErrors})).toMatchObject({ok:false,error:{code}})
 expect(denied).not.toHaveProperty('data')
 expect(await snapshot()).toEqual(before)
 recordLarkEvidence('database',{assertion:'denied messageSend leaves message, receipts, events, references, sequence, mention and audit rows unchanged',code,digest:digest(before)})
}
test('MSG-M2-002: header receipt and permanent client ID are independently enforced and never replay a cached body',async()=>{
 const {actor,conversation}=await group(),cmd=command(conversation.id),key=randomUUID(),data=success(await request(actor,'messageSend',cmd,{key})),before=await snapshot()
 expect(success(await request(actor,'messageSend',cmd,{key,native:true}))).toEqual(data)
 expect(await snapshot()).toEqual(before)
 await rejected(actor,{...cmd,client_message_id:randomUUID()},'IDEMPOTENCY_CONFLICT',key)
 await rejected(actor,{...cmd,type:'rich'},'IDEMPOTENCY_CONFLICT')
 const retry=success(await request(actor,'messageSend',cmd))
 expect(retry.id).toEqual(data.id)
 await verifySend(actor,cmd,retry)
 const rows=await db.admin`SELECT result_json,state,request_hash,target_key FROM feishu_admin.msg_idempotency WHERE identity_tenant_id=${actor.tenant} AND member_id=${actor.member} AND operation_id='messageSend'`
 assertLarkApiData('messageSend','two independent keys store only the same committed public ID and original digest',rows,[1,2].map(()=>({result_json:{message_id:data.id},state:'completed',request_hash:digest(canonical(cmd)),target_key:conversation.id})))
})
test('MSG-M2-003: parallel same-client sends issue one message and one durable event',async()=>{
 const {actor,conversation}=await group(),cmd=command(conversation.id)
 const responses=await Promise.all([request(actor,'messageSend',cmd),request(actor,'messageSend',cmd,{native:true})])
 const [one,two]=responses.map(success);expect(one).toEqual(two);await verifySend(actor,cmd,one)
 expect((await snapshot()).messages).toHaveLength(1)
})
test('MSG-M2-004: rollback after final projection discards sequence, durable event, audit and receipt; retry commits once',async()=>{
 const {actor,conversation}=await group(),cmd=command(conversation.id),key=randomUUID(),before=await snapshot()
 failBeforeCommit=true
 const failed=await request(actor,'messageSend',cmd,{key})
 expect(failed.ok).toBe(false);expect(failBeforeCommit).toBe(false);expect(await snapshot()).toEqual(before)
 const successResult=success(await request(actor,'messageSend',cmd,{key}));await verifySend(actor,cmd,successResult)
})
test('MSG-M2-005: malformed or forged content and outsider access leave the database unchanged',async()=>{
 const {actor,conversation}=await group(),cmd=command(conversation.id)
 const outsider=await person(actor.tenant,'Outsider')
 for(const invalid of [{...cmd,sender_id:actor.member},{...cmd,content:{schema_version:1,blocks:[]}},{...cmd,type:'system'}])await rejected(actor,invalid,'VALIDATION_FAILED')
 for (const child of [
  {node_id:'bad',type:'link',url:'javascript:void(0)',label:'invalid'},
  {node_id:'bad',type:'script',text:'invalid'},
  {node_id:'bad',type:'unknown'},
 ]) {
  const content={schema_version:1,blocks:[{node_id:'p1',type:'paragraph',children:[child]}]}
  await rejected(actor,{...cmd,type:'rich',content},'CONTENT_INVALID')
 }
 await rejected(actor,command(conversation.id,'   '),'CONTENT_INVALID')
 await rejected(outsider,cmd,'NOT_FOUND')
 await db.admin`UPDATE feishu_admin.login_session SET revoked_at=now() WHERE id=${actor.session}`
 await rejected(actor,cmd,'SESSION_REVOKED')
})

async function upload(g:Awaited<ReturnType<typeof group>>,state='ready',scan='clean'){
 const {actor,row,conversation}=g,uploadId=randomUUID(),key=randomUUID(),sha='a'.repeat(64)
 const [participant]=await db.admin`SELECT id FROM feishu_admin.msg_participant WHERE conversation_id=${row.id} AND member_id=${actor.member}`
 const [resource]=await db.admin`INSERT INTO feishu_admin.managed_resource(tenant_id,kind,external_key,title,owner_member_id,status) VALUES(${actor.tenant},'file',${randomUUID()},'M2 asset',${actor.member},'active') RETURNING id`
 const [object]=await db.admin`INSERT INTO feishu_admin.stored_object(tenant_id,public_id,resource_id,provider,bucket,object_key,content_type,original_name,size_bytes,sha256,object_state,scan_state,bytes_committed_at) VALUES(${actor.tenant},${randomUUID()},${resource!.id},'s3','test-only',${key},'text/plain','attachment.txt',12,${sha},${scan==='clean'?'ready':'processing'},${scan},now()) RETURNING id,public_id`
 await db.admin`INSERT INTO feishu_admin.file_upload(public_id,tenant_id,stored_object_id,uploader_tenant_id,uploader_member_id,purpose,target_public_id,expected_sha256,expected_bytes,state,idempotency_key,request_hash,expires_at,completed_at) VALUES(${uploadId},${actor.tenant},${object!.id},${actor.tenant},${actor.member},'messenger',${conversation.id},${sha},12,${state},${randomUUID()},${sha},now()+interval '1 day',now())`
 await db.admin`INSERT INTO feishu_admin.msg_upload(public_id,owner_tenant_id,conversation_id,uploader_participant_id,file_name,mime_type,size_bytes,sha256,storage_key,expires_at,state,media_kind) VALUES(${uploadId},${actor.tenant},${row.id},${participant!.id},'attachment.txt','text/plain',12,${sha},${key},now()+interval '1 day','ready','file')`
 return {id:uploadId,object:object!.id}
}
test('MSG-M2-006: attachment-only command converts upload into one binding and one live Files reference; replay cannot allocate another',async()=>{
 const g=await group(),u=await upload(g),cmd={conversation_id:g.conversation.id,type:'file',client_message_id:randomUUID(),attachment_ids:[u.id]}
 const key=randomUUID(),result=success(await request(g.actor,'messageSend',cmd,{key}))
 expect(result.attachments).toHaveLength(1)
 const attachment=result.attachments[0]
 expect(attachment.id).not.toBe(u.id)
 expect(attachment).toMatchObject({file_name:'attachment.txt',mime_type:'text/plain',state:'available',size_bytes:12,media_kind:'file'})
 expect(result.content.blocks).toEqual([{node_id:attachment.id,type:'file',attachment_id:attachment.id,alt:'attachment.txt'}])
 await verifySend(g.actor,cmd,result)
 const proof=await db.admin`SELECT u.state AS upload_state,a.public_id,a.stored_object_id,a.ordinal,r.resource_public_id,r.removed_at FROM feishu_admin.msg_attachment a JOIN feishu_admin.msg_upload u ON u.id=a.upload_id JOIN feishu_admin.file_reference r ON r.binding_public_id=a.public_id AND r.stored_object_id=a.stored_object_id AND r.resource_kind='message' WHERE u.public_id=${u.id}`
 assertLarkApiData('messageSend','committed Files reference belongs to this binding, object and message',proof,[{upload_state:'attached',public_id:attachment.id,stored_object_id:u.object,ordinal:'0',resource_public_id:result.id,removed_at:null}])
 const before=await snapshot()
 expect(success(await request(g.actor,'messageSend',cmd,{key}))).toEqual(result);expect(await snapshot()).toEqual(before)
})
test('MSG-M2-007: refuse pending Files scan, unclean stored object and another uploader despite forged ready Messenger projection',async()=>{
 const g=await group(),u=await upload(g,'scanning'),v=await upload(g,'ready','pending'),w=await upload(g)
 for(const [user,id] of [[g.actor,u.id],[g.actor,v.id],[g.peer,w.id]] as const){
  await rejected(user,{conversation_id:g.conversation.id,type:'file',client_message_id:randomUUID(),attachment_ids:[id]},'ATTACHMENT_NOT_READY')
 }
})
test('MSG-M2-008: rich content rewrites multiple references to one binding, mismatched media rejected before any state is published',async()=>{
 const g=await group(),u=await upload(g),cmd={conversation_id:g.conversation.id,type:'rich',client_message_id:randomUUID(),attachment_ids:[u.id],content:{schema_version:1,blocks:[1,2].map(i=>({node_id:'media-'+i,type:'file',attachment_id:u.id,alt:'file'}))}}
 await rejected(g.actor,{...cmd,content:{schema_version:1,blocks:[{...cmd.content.blocks[0],attachment_id:randomUUID()}]}},'CONTENT_INVALID')
 const r=success(await request(g.actor,'messageSend',cmd))
 expect(r.attachments).toHaveLength(1)
 expect(r.content.blocks.map((b:any)=>b.attachment_id)).toEqual([r.attachments[0].id,r.attachments[0].id])
 await verifySend(g.actor,cmd,r)
})

test('MSG-M2-009: current mention identity must match InlineMention, with one persistent participant reference',async()=>{
 const g=await group(),{actor,peer,conversation}=g
 const [p]=await db.admin`SELECT id,public_id FROM feishu_admin.msg_participant WHERE conversation_id=${g.row.id} AND member_id=${peer.member}`
 const cmd={conversation_id:conversation.id,type:'rich',client_message_id:randomUUID(),mention_ids:[p!.public_id],content:{schema_version:1,blocks:[{type:'paragraph',node_id:'p',children:[{type:'mention',node_id:'m',...identity(peer)}]}]}}
 await rejected(actor,{...cmd,mention_ids:[randomUUID()]},'MENTION_FORBIDDEN')
 const response=success(await request(actor,'messageSend',cmd));await verifySend(actor,cmd,response)
 const rows=await db.admin`SELECT m.public_id,u.participant_id FROM feishu_admin.msg_message m JOIN feishu_admin.msg_mention u ON u.message_id=m.id WHERE m.public_id=${response.id}`
 assertLarkApiData('messageSend','persisted mention points to the exact current participant',rows,[{public_id:response.id,participant_id:p!.id}])
})
test('MSG-M2-010: lost speaking privileges deny replay; original message and receipt remain unchanged',async()=>{
 const {peer,row,conversation}=await group(),cmd=command(conversation.id),key=randomUUID()
 const initial=success(await request(peer,'messageSend',cmd,{key}));await verifySend(peer,cmd,initial)
 const [c]=await db.admin`SELECT settings FROM feishu_admin.msg_conversation WHERE id=${row.id}`
 await db.admin`UPDATE feishu_admin.msg_conversation SET settings=${JSON.stringify({...c!.settings as object,speak:'owner'})},row_version=row_version+1 WHERE id=${row.id}`
 await rejected(peer,cmd,'SPEAK_FORBIDDEN',key)
})

test('MSG-M2-011: signed history cursor binds actor and epoch; hidden messages stay absent and readonly history remains visible',async()=>{
 const {actor,peer,row,conversation}=await group()
 const sent=[]
 for(const text of ['1','2','3'])sent.push(success(await request(actor,'messageSend',command(conversation.id,text))))
 const [p]=await db.admin`SELECT id FROM feishu_admin.msg_participant WHERE conversation_id=${row.id} AND member_id=${peer.member}`
 const [m]=await db.admin`SELECT id FROM feishu_admin.msg_message WHERE public_id=${sent[1].id}`
 await db.admin`INSERT INTO feishu_admin.msg_hidden(public_id,conversation_id,message_id,participant_id) VALUES(${randomUUID()},${row.id},${m!.id},${p!.id})`
 await db.admin`INSERT INTO feishu_admin.ct_personal(public_id,tenant_id,member_id,target_tenant_id,target_member_id,nickname,starred) VALUES(${randomUUID()},${peer.tenant},${peer.member},${actor.tenant},${actor.member},'My teammate',true)`
 await db.admin`UPDATE feishu_admin.msg_conversation SET status='dissolved',dissolved_at=now() WHERE id=${row.id}`
 const before=await snapshot(),query={conversation_id:conversation.id,limit:2}
 const page=success(await request(peer,'messageList',query))
 expect(page.items).toHaveLength(1);expect(page.items[0]).toMatchObject({id:sent[2].id,sender:{display_name:'My teammate'},starred_sender:true,capabilities:{can_send:false,can_edit:false,can_recall:false}})
 expect(typeof page.next_cursor).toBe('string')
 const page2=success(await request(peer,'messageList',{...query,cursor:page.next_cursor}));expect(page2.next_cursor).toBeNull()
 const visible=await db.admin`SELECT m.public_id,m.seq,m.body_json FROM feishu_admin.msg_message m WHERE m.conversation_id=${row.id} AND NOT EXISTS (SELECT 1 FROM feishu_admin.msg_hidden h WHERE h.message_id=m.id AND h.participant_id=${p!.id}) ORDER BY m.seq DESC`
 assertLarkApiData('messageList','both history pages match exact viewer visible SQL sequence including a personal hole',[...page.items,...page2.items].map(v=>({public_id:v.id,seq:v.seq,body_json:v.content})),visible)
 for(const [who,cursor] of [[actor,page.next_cursor],[peer,page.next_cursor+'--']] as const){
  const r=await request(who,'messageList',{...query,cursor});expect(r).toMatchObject({ok:false,error:{code:'CURSOR_INVALID'}})
 }
 expect(await snapshot()).toEqual(before)
})
test('MSG-M2-012: history retains a tombstone after retention tightens, and revoking membership denies access immediately',async()=>{
 const g=await group(),data=success(await request(g.actor,'messageSend',command(g.conversation.id)))
 await db.admin`UPDATE feishu_admin.msg_message SET sent_at=now()-interval '2 days' WHERE public_id=${data.id}`
 await db.admin`INSERT INTO feishu_admin.msg_policy(public_id,tenant_id,edit_window_seconds,recall_window_seconds,group_limit,retention_days) VALUES(${randomUUID()},${g.actor.tenant},86400,86400,5000,1)`
 const query={conversation_id:g.conversation.id}
 const history=success(await request(g.peer,'messageList',query,{native:true}))
 expect(history.items).toHaveLength(1);expect(history.items[0]).toMatchObject({id:data.id,status:'expired'})
 for(const field of ['content','attachments','fallback_text'])expect(history.items[0]).not.toHaveProperty(field)
 const [stored]=await db.admin`SELECT public_id,status,plain_text FROM feishu_admin.msg_message WHERE public_id=${data.id}`
 assertLarkApiData('messageList','redaction precedes physical retention cleanup and performs no hidden write',stored,{public_id:data.id,status:'active',plain_text:data.fallback_text})
 await db.admin`UPDATE feishu_admin.msg_participant SET state='removed',left_at=now(),membership_version=membership_version+1 WHERE conversation_id=${g.row.id} AND member_id=${g.peer.member}`
 const before=await snapshot(),denied=await request(g.peer,'messageList',query)
 expect(denied).toMatchObject({ok:false,error:{code:'NOT_FOUND'}});expect(await snapshot()).toEqual(before)
})

test('MSG-M2-013: author edits preserve sequence and original digest, one controlled revision per version, exact CAS and idempotent retry',async()=>{
 const g=await group(),cmd=command(g.conversation.id,'original'),initial=success(await request(g.actor,'messageSend',cmd))
 const key=randomUUID(),edit={message_id:initial.id,expected_version:1,content:command(g.conversation.id,'second').content}
 const before=await snapshot()
 expect(await request(g.peer,'messageEdit',edit)).toMatchObject({ok:false,error:{code:'FORBIDDEN'}})
 expect(await snapshot()).toEqual(before)
 const current=success(await request(g.actor,'messageEdit',edit,{key,native:true}))
 expect(current).toMatchObject({id:initial.id,seq:initial.seq,version:2,content:edit.content,fallback_text:'second'})
 expect(typeof current.edited_at).toBe('string')
 const rows=await db.admin`SELECT m.public_id,m.seq,m.request_hash,m.body_json,m.row_version,r.message_version,r.plain_text AS previous_text,r.body_json AS previous_body,e.event_type,e.resource_version FROM feishu_admin.msg_message m JOIN feishu_admin.msg_revision r ON r.message_id=m.id JOIN feishu_admin.msg_event e ON e.message_id=m.id AND e.event_type='message.edited' WHERE m.public_id=${initial.id}`
 assertLarkApiData('messageEdit','message, immutable command key and revision agree with the edited event',rows,[{public_id:current.id,seq:initial.seq,request_hash:digest(canonical(cmd)),body_json:current.content,row_version:'2',message_version:'1',previous_text:'original',previous_body:cmd.content,event_type:'message.edited',resource_version:'2'}])
 const after=await snapshot()
 expect(success(await request(g.actor,'messageEdit',edit,{key}))).toEqual(current)
 expect(await request(g.actor,'messageEdit',edit)).toMatchObject({ok:false,error:{code:'VERSION_CONFLICT'}})
 expect(await request(g.actor,'messageEdit',{...edit,expected_version:2},{key})).toMatchObject({ok:false,error:{code:'IDEMPOTENCY_CONFLICT'}})
 expect(await snapshot()).toEqual(after)
})
test('MSG-M2-014: author deadline is exclusive at 86400 seconds; manager can recall a peer once and replay a tombstone',async()=>{
 const g=await group(),cmd=command(g.conversation.id,'older'),initial=success(await request(g.peer,'messageSend',cmd))
 await db.admin`UPDATE feishu_admin.msg_message SET sent_at=now()-interval '1 day' WHERE public_id=${initial.id}`
 const recall={message_id:initial.id,expected_version:1},before=await snapshot()
 expect(await request(g.peer,'messageEdit',{...recall,content:cmd.content})).toMatchObject({ok:false,error:{code:'EDIT_WINDOW_EXPIRED'}})
 expect(await request(g.peer,'messageRecall',recall)).toMatchObject({ok:false,error:{code:'RECALL_WINDOW_EXPIRED'}})
 expect(await snapshot()).toEqual(before)
 const tombstone=success(await request(g.actor,'messageRecall',recall,{native:true}))
 expect(tombstone).toMatchObject({id:initial.id,seq:initial.seq,status:'recalled',version:2,capabilities:{can_edit:false,can_recall:false}})
 for(const key of ['content','fallback_text','attachments'])expect(tombstone).not.toHaveProperty(key)
 expect(success(await request(g.actor,'messageRecall',recall))).toEqual(tombstone)
 const rows=await db.admin`SELECT m.public_id,m.seq,m.status,m.row_version,m.body_json,m.plain_text,e.resource_version,e.event_type FROM feishu_admin.msg_message m JOIN feishu_admin.msg_event e ON e.message_id=m.id AND e.event_type='message.recalled' WHERE m.public_id=${initial.id}`
 assertLarkApiData('messageRecall','repeated moderator action creates exactly one recall event and a body-free tombstone',rows,[{public_id:initial.id,seq:initial.seq,status:'recalled',row_version:'2',body_json:null,plain_text:null,resource_version:'2',event_type:'message.recalled'}])
})
test('MSG-M2-015: recall atomically clears revisions, pins and Files availability while preserving attachment and event identity',async()=>{
 const g=await group(),u=await upload(g),cmd={conversation_id:g.conversation.id,type:'file',client_message_id:randomUUID(),attachment_ids:[u.id]}
 const initial=success(await request(g.actor,'messageSend',cmd)),id=initial.id,edit={message_id:id,expected_version:1,content:command(g.conversation.id,'new layout').content}
 const invalid={...edit,content:{...initial.content,blocks:[{...initial.content.blocks[0],attachment_id:u.id}]}}
 const before=await snapshot()
 expect(await request(g.actor,'messageEdit',invalid)).toMatchObject({ok:false,error:{code:'CONTENT_INVALID'}});expect(await snapshot()).toEqual(before)
 const saved=success(await request(g.actor,'messageEdit',edit));expect(saved.attachments).toEqual(initial.attachments)
 const [m]=await db.admin`SELECT id,sender_participant_id FROM feishu_admin.msg_message WHERE public_id=${id}`
 await db.admin`INSERT INTO feishu_admin.msg_pin(public_id,conversation_id,message_id,actor_participant_id,is_top) VALUES(${randomUUID()},${g.row.id},${m!.id},${m!.sender_participant_id},false)`
 const recall={message_id:id,expected_version:2},key=randomUUID(),pre=await snapshot()
 expect(await request(g.peer,'messageRecall',recall)).toMatchObject({ok:false,error:{code:'ROLE_FORBIDDEN'}})
 expect(await request(g.actor,'messageRecall',{...recall,expected_version:1})).toMatchObject({ok:false,error:{code:'VERSION_CONFLICT'}})
 failBeforeCommit=true
 const failed=await request(g.actor,'messageRecall',recall,{key})
 expect(failed.ok,JSON.stringify({failed,transactionErrors})).toBe(false);expect(failBeforeCommit,JSON.stringify({failed,transactionErrors})).toBe(false)
 expect(await snapshot()).toEqual(pre)
 const result=success(await request(g.actor,'messageRecall',recall,{key}))
 expect(result).toMatchObject({id,status:'recalled',version:3})
 expect(result).not.toHaveProperty('content')
 const after=await snapshot()
 expect(success(await request(g.actor,'messageRecall',recall,{key}))).toEqual(result)
 expect(await snapshot()).toEqual(after)
 assertLarkApiData('messageRecall','release attachment, Files reference, controlled revision and pin in the same transaction',{attachment:after.bindings.map(b=>[b.public_id,b.state]),reference:after.references.map(r=>[r.binding_public_id,r.removed_at!==null]),revision:after.revisions.map(r=>[r.body_json,r.plain_text]),pins:after.pins},{attachment:[[initial.attachments[0].id,'unavailable']],reference:[[initial.attachments[0].id,true]],revision:[[null,null]],pins:[]})
})


test('MSG-M2-016: author and manager cannot edit or recall system or verified provider messages',async()=>{
 const g=await group(),cmd=command(g.conversation.id,'source'),initial=success(await request(g.peer,'messageSend',cmd))
 const target={message_id:initial.id,expected_version:1}
 for(const kind of ['system','card']){
  await db.admin`UPDATE feishu_admin.msg_message SET message_type=${kind} WHERE public_id=${initial.id}`
  const before=await snapshot()
  for(const actor of [g.actor,g.peer]){
   const page=success(await request(actor,'messageList',{conversation_id:g.conversation.id,limit:10}))
   expect(page.items.find((m:any)=>m.id===initial.id)).toMatchObject({type:kind,capabilities:{can_edit:false,can_recall:false}})
   expect(await request(actor,'messageEdit',{...target,content:cmd.content})).toMatchObject({ok:false,error:{code:'FORBIDDEN'}})
   expect(await request(actor,'messageRecall',target)).toMatchObject({ok:false,error:{code:'FORBIDDEN'}})
  }
  const after=await snapshot()
  expect(after).toEqual(before)
  assertLarkApiData('messageRecall','protected '+kind+' message and original event remain immutable for author and group manager',after.messages,before.messages)
 }
})


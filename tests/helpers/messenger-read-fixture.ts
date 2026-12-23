import { messengerFetch } from './messenger-documented'
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { readFile } from 'node:fs/promises'
import { createApp, createRouter, toNodeListener } from 'h3'
import { beforeAll, afterAll, expect } from 'vitest'
import { createLarkApplication, readLarkAsset } from '../../server/utils/lark/application'
import { createLarkMysqlTestDatabase } from '../helpers/lark-mysql'
import { recordLarkEvidence } from '../helpers/lark-evidence'
import { executeDatasourceTransaction } from 'mokelay-server-core/utils/db'

const lookup=randomBytes(32),csrf=randomBytes(32),cursorKey=randomBytes(32),saved:Record<string,string|undefined>={}
export let db:Awaited<ReturnType<typeof createLarkMysqlTestDatabase>>,server:Server,base:string
let rejectReadCommit=false
const routes = new Map<string,{path:string,method:string}>()
beforeAll(async()=>{

 db=await createLarkMysqlTestDatabase()
 for(const[k,v]of Object.entries({LARK_AUTH_LOOKUP_KEY_B64:lookup.toString('base64'),LARK_AUTH_CSRF_KEY_B64:csrf.toString('base64'),LARK_ORGANIZATION_CURSOR_KEY_B64:randomBytes(32).toString('base64'),LARK_ORGANIZATION_FIELD_KEY_B64:randomBytes(32).toString('base64'),LARK_MESSENGER_CURSOR_KEY_B64:cursorKey.toString('base64'),LARK_AUTH_NATIVE_AUTHORIZE_URL:'https://auth.test/authorize',LARK_AUTH_NATIVE_CLIENTS:JSON.stringify([{client_id:'host.ios',platform:'ios',redirect_uris:['https://native.test/callback']}])})){saved[k]=process.env[k];process.env[k]=v}saved.LARK_PUBLIC_ORIGINS=process.env.LARK_PUBLIC_ORIGINS

 const app=createLarkApplication({
   readAsset:path=>path==='manifest.json'&&process.env.LARK_READ_MANIFEST?readFile(process.env.LARK_READ_MANIFEST):readLarkAsset(path),
   runtime:{executeTransaction:(datasource,callback,options)=>executeDatasourceTransaction(datasource,async execute=>{
     const result=await callback(execute)
     if(rejectReadCommit && result && typeof result==='object' && 'last_read_seq' in result){
       rejectReadCommit=false
       throw new Error('injected failure before commit')
     }
     return result
   },options)}
 })
 const snapshot=await app.snapshot()
 for(const route of snapshot.manifest.http) if(route.module==='messenger') routes.set(route.origin.operationId,route)
 const h3=createApp(),router=createRouter();router.use('/api/lark/:apiJsonUuid',app.handler);h3.use(router);server=createServer(toNodeListener(h3));await new Promise<void>((done,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',done)});base='http://127.0.0.1:'+(server.address() as{port:number}).port;process.env.LARK_PUBLIC_ORIGINS=base
},120000)
afterAll(async()=>{if(server){server.closeAllConnections();await new Promise<void>(done=>server.close(()=>done()))}await db?.close();for(const[k,v]of Object.entries(saved))if(v===undefined)delete process.env[k];else process.env[k]=v})
async function member(tenant:string,name='Messenger member'){

 const[m]=await db.admin`INSERT INTO feishu_admin.member(tenant_id,public_id,display_name,account_status) VALUES(${tenant},${randomUUID()},${name},'active') RETURNING id,public_id`
 const[a]=await db.admin`INSERT INTO feishu_admin.tenant_account(tenant_id,member_id,status) VALUES(${tenant},${m!.id},'active') RETURNING id`
 await db.admin`INSERT INTO feishu_admin.tenant_account_credential(tenant_id,tenant_account_id,kind,credential_key,status,verifier,enabled_at) VALUES(${tenant},${a!.id},'password',${randomUUID()},'enabled','synthetic-proven-password',now())`
 const[t]=await db.admin`SELECT public_id FROM feishu_admin.tenant WHERE id=${tenant}`
 return{tenant,tenantPublic:String(t!.public_id),member:String(m!.id),memberPublic:String(m!.public_id),account:String(a!.id),name}
}
export async function person(tenant?:string,name='Actor'){
 if(!tenant){const[t]=await db.admin`INSERT INTO feishu_admin.tenant(code,name) VALUES(${randomUUID()},'Read delivery') RETURNING id`;tenant=String(t!.id)}
 const p=await member(tenant,name),browserSecret=randomBytes(32).toString('base64url'),secret=randomBytes(32).toString('base64url'),access='nat_'+randomBytes(32).toString('base64url')
 const[b]=await db.admin`INSERT INTO feishu_admin.browser_session(binding_hash,display_name,expires_at) VALUES(${createHash('sha256').update(browserSecret).digest('hex')},'M1 browser',now()+interval '1 day') RETURNING id,public_id`
 const[s]=await db.admin`INSERT INTO feishu_admin.login_session(tenant_id,member_id,tenant_account_id,browser_session_id,token_hash,auth_method,expires_at,token_family_id,auth_version,auth_level,auth_time,absolute_expires_at,idle_expires_at) VALUES(${tenant},${p.member},${p.account},${b!.id},${createHash('sha256').update(secret).digest('hex')},'password',now()+interval '1 hour',${randomUUID()},1,'single',now(),now()+interval '1 day',now()+interval '1 hour') RETURNING id,public_id`
 const[d]=await db.admin`INSERT INTO feishu_admin.managed_device(tenant_id,member_id,device_key,platform) VALUES(${tenant},${p.member},${randomUUID()},'ios') RETURNING id,public_id`
 const[n]=await db.admin`INSERT INTO feishu_admin.login_session(tenant_id,member_id,tenant_account_id,device_id,client_kind,native_client_id,token_hash,auth_method,expires_at,token_family_id,auth_version,auth_level,auth_time,absolute_expires_at,idle_expires_at) VALUES(${tenant},${p.member},${p.account},${d!.id},'ios','host.ios',${randomUUID()},'password',now()+interval '1 hour',${randomUUID()},1,'single',now(),now()+interval '1 day',now()+interval '1 hour') RETURNING id,public_id`
 await db.admin`INSERT INTO feishu_admin.native_access_token(tenant_id,session_id,token_hash,auth_version,audience,expires_at) VALUES(${tenant},${n!.id},${createHmac('sha256',lookup).update('lark.auth.native.access.v1:'+access).digest('base64url')},1,'mokelay.workspace',now()+interval '5 minutes')`
 return{...p,webDevice:String(b!.public_id),nativeDevice:String(d!.public_id),session:String(s!.id),sessionPublic:String(s!.public_id),native:String(n!.id),nativePublic:String(n!.public_id),cookie:{cookie:'__Host-auth_browser='+browserSecret+'; __Host-auth_'+s!.public_id+'='+secret,'x-account-context':String(s!.public_id),'x-csrf-token':createHmac('sha256',csrf).update('lark.auth.csrf.v1:'+browserSecret).digest('base64url'),origin:base},bearer:{authorization:'Bearer '+access}}
}
type Person=Awaited<ReturnType<typeof person>>

export async function request(actor:Person,operation:string,value:Record<string,unknown>,native=false,key:string=randomUUID()){
 const {method,path}=routes.get(operation)!
 const query=method==='GET'?new URLSearchParams(Object.entries(value).map(([k,v])=>[k,String(v)])):new URLSearchParams()
 const headers={...(native?actor.bearer:actor.cookie),'content-type':'application/json',...(method==='POST'&&operation!=='syncBatch'?{'Idempotency-Key':key}:{})}
 const res=await messengerFetch(base+path+(query.size?'?'+query:''),{method,headers,...(method==='POST'?{body:JSON.stringify(value)}:{})})
 const body=await res.json()
 await recordLarkEvidence('http',{operationId:operation,request:{method,path,query:Object.fromEntries(query),headers,body:method==='POST'?value:undefined},response:{status:res.status,body}})
 expect(res.status).toBe(200)
 return body
}
export function ok(response:any){
 expect(response,JSON.stringify(response)).toMatchObject({ok:true})
 return response.data
}
export function denied(response:any,code:string){
 expect(response,JSON.stringify(response)).toMatchObject({ok:false,error:{code}})
 expect(response).not.toHaveProperty('data')
}
export async function group(){
 const owner=await person(), reader=await person(owner.tenant,'Reader')
 const {id}=ok(await request(owner,'groupCreate',{name:'Reading',member_ids:[{tenant_id:reader.tenantPublic,member_id:reader.memberPublic}]}))
 const [conversation]=await db.admin`SELECT id,member_set_version,next_event_seq FROM feishu_admin.msg_conversation WHERE public_id=${id}`
 const cid=String(conversation!.id)
 const [sender]=await db.admin`SELECT id FROM feishu_admin.msg_participant WHERE conversation_id=${cid} AND member_id=${owner.member}`
 const [target]=await db.admin`SELECT id FROM feishu_admin.msg_participant WHERE conversation_id=${cid} AND member_id=${reader.member}`
 const pid=String(target!.id)
 const start=Number(conversation!.next_event_seq)
 for(let seq=1;seq<=12;seq++){
   const publicId=randomUUID()
   const [message]=await db.admin`INSERT INTO feishu_admin.msg_message(public_id,conversation_id,sender_participant_id,client_message_id,request_hash,seq,message_type,body_json,plain_text,sent_at,member_set_version,recipient_count,created_event_seq) VALUES(${publicId},${cid},${sender!.id},${randomUUID()},${'a'.repeat(64)},${seq},'text','{"schema_version":1,"blocks":[{"node_id":"p1","type":"paragraph","children":[{"node_id":"t1","type":"text","text":"hello"}]}]}','hello',now(),${conversation!.member_set_version},1,${start+seq-1}) RETURNING id`
   await db.admin`INSERT INTO feishu_admin.msg_event(public_id,conversation_id,message_id,event_seq,event_type,resource_version,payload,expires_at,attempts) VALUES(${randomUUID()},${cid},${message!.id},${start+seq-1},'message.created',1,${JSON.stringify({conversation_id:id,message_id:publicId,message_seq:String(seq),version:'1',member_set_version:conversation!.member_set_version,recipient_count:'1'})},now()+interval '7 days',0)`
 }
 await db.admin`UPDATE feishu_admin.msg_conversation SET next_seq=13,next_event_seq=${start+12} WHERE id=${cid}`
 const command={conversation_id:id,membership_version:'1'}
 async function state(){
   return {
    personal:await db.admin`SELECT last_read_seq,manual_unread,unread_count,as_of_event_seq,row_version FROM feishu_admin.msg_personal_state WHERE participant_id=${pid}`,
    ranges:await db.admin`SELECT start_seq,end_seq,membership_version,public_id FROM feishu_admin.msg_read_range WHERE participant_id=${pid} ORDER BY start_seq`,
    events:await db.admin`SELECT event_seq,event_type,payload,resource_version FROM feishu_admin.msg_event WHERE conversation_id=${cid} AND event_type='read.updated' ORDER BY event_seq`,
    sequence:await db.admin`SELECT next_seq,next_event_seq,row_version FROM feishu_admin.msg_conversation WHERE id=${cid}`,
    devices:await db.admin`SELECT device_id,delivered_event_seq,offered_event_seq,row_version FROM feishu_admin.msg_device_cursor WHERE participant_id=${pid} ORDER BY device_id`,
    receipts:await db.admin`SELECT operation_id,state,request_hash,result_json FROM feishu_admin.msg_idempotency WHERE member_id=${reader.member} ORDER BY id`,
   }
 }
 return {owner,reader,id,cid,pid,command,state,start}
}
export const span=(start:number,end:number)=>({start_seq:String(start),end_seq:String(end)})
export function failBeforeReadCommit(){rejectReadCommit=true}
export function hasPendingFault(){return rejectReadCommit}

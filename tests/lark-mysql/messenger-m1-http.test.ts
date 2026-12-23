import { createHash,createHmac,randomBytes,randomUUID } from 'node:crypto'
import { createServer,type Server } from 'node:http'
import { Session as InspectorSession } from 'node:inspector'
import { writeFile } from 'node:fs/promises'
import { createApp,createRouter,toNodeListener } from 'h3'
import { beforeAll,afterAll,beforeEach,afterEach,it,expect } from 'vitest'
import type { SQL } from 'drizzle-orm'
import { MySqlDialect } from 'drizzle-orm/mysql-core'
import { executeDatasourceTransaction } from 'mokelay-server-core/utils/db'
import { createLarkApplication } from '../../server/utils/lark/application'
import { createLarkMysqlTestDatabase } from '../helpers/lark-mysql'
import { messengerM1Release,messengerM1Ids,type MessengerM1Operation } from '../helpers/messenger-m1-release'
import { recordLarkEvidence,assertLarkApiData } from '../helpers/lark-evidence'
import { messengerFetch } from '../helpers/messenger-documented'
const lookup=randomBytes(32),csrf=randomBytes(32),cursorKey=randomBytes(32),saved:Record<string,string|undefined>={}
const caseTenants=new Set<string>();beforeEach(()=>caseTenants.clear())
type QueryTrace={sql:string,params:unknown[],completed:boolean};type TransactionTrace={queries:QueryTrace[],completed:boolean,isolation?:string}
let observeTransaction:((isolation:string|undefined,value:unknown)=>Promise<void>)|undefined
let observeQuery:((trace:TransactionTrace,entry:QueryTrace)=>Promise<void>)|undefined
let captureTransactions=false;const transactionTraces:TransactionTrace[]=[]
let profileSql=false;let profileStart=0;let snapshotMs=0;const sqlProfile=new Map<string,{count:number,milliseconds:number,lastAt:number}>()
let retryFault=false;const rolledBackConversationIds:string[]=[]
let db:Awaited<ReturnType<typeof createLarkMysqlTestDatabase>>,server:Server,base:string
beforeAll(async()=>{
 db=await createLarkMysqlTestDatabase()
 for(const[k,v]of Object.entries({LARK_AUTH_LOOKUP_KEY_B64:lookup.toString('base64'),LARK_AUTH_CSRF_KEY_B64:csrf.toString('base64'),LARK_ORGANIZATION_CURSOR_KEY_B64:randomBytes(32).toString('base64'),LARK_ORGANIZATION_FIELD_KEY_B64:randomBytes(32).toString('base64'),LARK_MESSENGER_CURSOR_KEY_B64:cursorKey.toString('base64'),LARK_AUTH_NATIVE_AUTHORIZE_URL:'https://auth.test/authorize',LARK_AUTH_NATIVE_CLIENTS:JSON.stringify([{client_id:'host.ios',platform:'ios',redirect_uris:['https://native.test/callback']}])})){saved[k]=process.env[k];process.env[k]=v}saved.LARK_PUBLIC_ORIGINS=process.env.LARK_PUBLIC_ORIGINS
 const release=await messengerM1Release(),app=createLarkApplication({readAsset:release.readAsset,runtime:{
  executeTransaction:async(datasource,callback,options)=>{const value=await executeDatasourceTransaction(datasource,async execute=>{const trace:TransactionTrace={queries:[],completed:false,isolation:options?.isolationLevel};if(captureTransactions)transactionTraces.push(trace)
 const traced=async <R extends Record<string,unknown>>(query:SQL)=>{if(!captureTransactions&&!observeQuery&&!profileSql)return execute<R>(query);const built=new MySqlDialect().sqlToQuery(query),entry:QueryTrace={sql:built.sql,params:built.params,completed:false};if(captureTransactions)trace.queries.push(entry);const at=performance.now();try{const result=await execute<R>(query);entry.completed=true;if(observeQuery)await observeQuery(trace,entry);return result}finally{if(profileSql){const key=built.sql.replace(/\s+/g,' ').replace(/\?(?:,\s*\?)+/g,'?/*batch*/'),row=sqlProfile.get(key)??{count:0,milliseconds:0,lastAt:0};row.count++;row.milliseconds+=performance.now()-at;row.lastAt=performance.now()-profileStart;sqlProfile.set(key,row)}}}
 const value=await callback(traced);trace.completed=true;if(retryFault&&value&&typeof value==='object'&&'kind' in value&&value.kind==='group'&&'name' in value&&value.name==='Retry injected'){if(!('id' in value)||typeof value.id!=='string')throw Error('Retry probe requires the real conversation UUID');retryFault=false;rolledBackConversationIds.push(value.id);throw Object.assign(new Error('synthetic retryable fault before commit'),{code:'ER_LOCK_DEADLOCK'})}return value},options);if(observeTransaction)await observeTransaction(options?.isolationLevel,value);return value},

 }})
 const snapshotAt=performance.now();await app.snapshot();snapshotMs=performance.now()-snapshotAt;const h3=createApp(),router=createRouter();router.use('/api/lark/:apiJsonUuid',app.handler);h3.use(router);server=createServer(toNodeListener(h3));await new Promise<void>((done,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',done)});base='http://127.0.0.1:'+(server.address() as{port:number}).port;process.env.LARK_PUBLIC_ORIGINS=base
},120000)
afterAll(async()=>{if(server){server.closeAllConnections();await new Promise<void>(done=>server.close(()=>done()))}await db?.close();for(const[k,v]of Object.entries(saved))if(v===undefined)delete process.env[k];else process.env[k]=v})
async function snapshot(){
 const tenants=[...caseTenants],marks=tenants.map(()=>'?').join(',')||'NULL',owner='SELECT id FROM feishu_admin.msg_conversation WHERE owner_tenant_id IN ('+marks+')'
 const definitions={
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
async function bulkMembers(tenant:string,count:number):Promise<Member[]>{
 caseTenants.add(tenant);const result:Member[]=[],[tenantRow]=await db.admin`SELECT public_id FROM feishu_admin.tenant WHERE id=${tenant}`
 for(let offset=0;offset<count;offset+=1000){const seeds=Array.from({length:Math.min(1000,count-offset)},(_,i)=>({id:randomUUID(),name:'Capacity '+(offset+i)})),marks=seeds.map(()=>'?').join(',')
 await db.admin.begin(async tx=>{
  await tx.unsafe('INSERT INTO feishu_admin.member(tenant_id,public_id,display_name,account_status) VALUES '+seeds.map(()=>"(?,?,?,'active')").join(','),seeds.flatMap(x=>[tenant,x.id,x.name]))
  await tx.unsafe("INSERT INTO feishu_admin.tenant_account(tenant_id,member_id,status) SELECT tenant_id,id,'active' FROM feishu_admin.member WHERE tenant_id=? AND public_id IN ("+marks+')',[tenant,...seeds.map(x=>x.id)])
  const rows=await tx.unsafe('SELECT m.id,m.public_id,m.display_name,a.id AS account_id FROM feishu_admin.member m JOIN feishu_admin.tenant_account a ON a.tenant_id=m.tenant_id AND a.member_id=m.id WHERE m.tenant_id=? AND m.public_id IN ('+marks+') ORDER BY m.id',[tenant,...seeds.map(x=>x.id)])
  expect(rows).toHaveLength(seeds.length)
  await tx.unsafe('INSERT INTO feishu_admin.tenant_account_credential(tenant_id,tenant_account_id,kind,credential_key,status,verifier,enabled_at) VALUES '+rows.map(()=>"(?,?,'password',?,'enabled','synthetic-proven-password',now())").join(','),rows.flatMap(x=>[tenant,x.account_id,randomUUID()]))
  result.push(...rows.map(x=>({tenant,tenantPublic:String(tenantRow!.public_id),member:String(x.id),memberPublic:String(x.public_id),account:String(x.account_id),name:String(x.display_name)})))
 })}return result
}
async function person(tenant?:string,name='Actor'){
 if(!tenant){const[t]=await db.admin`INSERT INTO feishu_admin.tenant(code,name) VALUES(${randomUUID()},'Messenger M1') RETURNING id`;tenant=String(t!.id)}
 const p=await member(tenant,name),browserSecret=randomBytes(32).toString('base64url'),secret=randomBytes(32).toString('base64url'),access='nat_'+randomBytes(32).toString('base64url')
 const[b]=await db.admin`INSERT INTO feishu_admin.browser_session(binding_hash,display_name,expires_at) VALUES(${createHash('sha256').update(browserSecret).digest('hex')},'M1 browser',now()+interval '1 day') RETURNING id`
 const[s]=await db.admin`INSERT INTO feishu_admin.login_session(tenant_id,member_id,tenant_account_id,browser_session_id,token_hash,auth_method,expires_at,token_family_id,auth_version,auth_level,auth_time,absolute_expires_at,idle_expires_at) VALUES(${tenant},${p.member},${p.account},${b!.id},${createHash('sha256').update(secret).digest('hex')},'password',now()+interval '1 hour',${randomUUID()},1,'single',now(),now()+interval '1 day',now()+interval '1 hour') RETURNING id,public_id`
 const[d]=await db.admin`INSERT INTO feishu_admin.managed_device(tenant_id,member_id,device_key,platform) VALUES(${tenant},${p.member},${randomUUID()},'ios') RETURNING id`
 const[n]=await db.admin`INSERT INTO feishu_admin.login_session(tenant_id,member_id,tenant_account_id,device_id,client_kind,native_client_id,token_hash,auth_method,expires_at,token_family_id,auth_version,auth_level,auth_time,absolute_expires_at,idle_expires_at) VALUES(${tenant},${p.member},${p.account},${d!.id},'ios','host.ios',${randomUUID()},'password',now()+interval '1 hour',${randomUUID()},1,'single',now(),now()+interval '1 day',now()+interval '1 hour') RETURNING id,public_id`
 await db.admin`INSERT INTO feishu_admin.native_access_token(tenant_id,session_id,token_hash,auth_version,audience,expires_at) VALUES(${tenant},${n!.id},${createHmac('sha256',lookup).update('lark.auth.native.access.v1:'+access).digest('base64url')},1,'mokelay.workspace',now()+interval '5 minutes')`
 return{...p,session:String(s!.id),sessionPublic:String(s!.public_id),native:String(n!.id),nativePublic:String(n!.public_id),cookie:{cookie:'__Host-auth_browser='+browserSecret+'; __Host-auth_'+s!.public_id+'='+secret,'x-account-context':String(s!.public_id),'x-csrf-token':createHmac('sha256',csrf).update('lark.auth.csrf.v1:'+browserSecret).digest('base64url'),origin:base},bearer:{authorization:'Bearer '+access}}
}
type Person=Awaited<ReturnType<typeof person>>
type Member=Awaited<ReturnType<typeof member>>
async function request(actor:Person,operation:MessengerM1Operation,value:Record<string,unknown>={},options:{native?:boolean,key?:string}={}){
 const method=['directCreate','groupCreate'].includes(operation)?'POST':'GET',query=method==='GET'?new URLSearchParams(Object.entries(value).map(([k,v])=>[k,String(v)])):new URLSearchParams()
 const path='/api/lark/'+messengerM1Ids[operation],headers={...(options.native?actor.bearer:actor.cookie),'content-type':'application/json',...(method==='POST'?{'Idempotency-Key':options.key??randomUUID()}:{})}
 const res=await messengerFetch(base+path+(query.size?'?'+query:''),{method,headers,...(method==='POST'?{body:JSON.stringify(value)}:{})}),body=await res.json()
 await recordLarkEvidence('http',{operationId:operation,request:{method,path,query:Object.fromEntries(query),headers,body:method==='POST'?value:undefined},response:{status:res.status,headers:Object.fromEntries(res.headers),body}})
 if(body.ok===true)await assertOperationData(actor,operation,body.data,!!options.native)
 return{status:res.status,body}
}
async function expectDenied(result:Awaited<ReturnType<typeof request>>,code:string,semanticStatus:number){
 expect(result.status).toBe(200);expect(result.body).toMatchObject({ok:false,error:{code}})
 expect(result.body).not.toHaveProperty('data')
 await recordLarkEvidence('database',{assertion:'Mokelay rejection preserves the original business meaning',wireStatus:result.status,semanticStatus,errorCode:code,noData:true})
}
async function assertOperationData(actor:Person,operation:MessengerM1Operation,data:any,native:boolean){
 if(operation==='contextGet'){
  const [m]=await db.admin`SELECT m.public_id,m.display_name,t.public_id AS tenant_public_id,a.auth_version FROM feishu_admin.member m JOIN feishu_admin.tenant t ON t.id=m.tenant_id JOIN feishu_admin.tenant_account a ON a.member_id=m.id AND a.tenant_id=m.tenant_id WHERE m.id=${actor.member}`
  const [s]=await db.admin`SELECT public_id FROM feishu_admin.login_session WHERE id=${native?actor.native:actor.session}`
  assertLarkApiData(operation,'returned source identity/session/version equal current MySQL rows',{identity:data.identity,context_id:data.context_id,auth_version:data.auth_version},{identity:{tenant_id:m!.tenant_public_id,member_id:m!.public_id,display_name:m!.display_name},context_id:s!.public_id,auth_version:Number(m!.auth_version)});return
 }
 if(operation==='memberCandidates'||operation==='externalCandidates'){
  const actual:any[]=[],expected:any[]=[]
  for(const item of data.items){const[m]=await db.admin`SELECT m.public_id,m.display_name,t.public_id AS tenant_public_id FROM feishu_admin.member m JOIN feishu_admin.tenant t ON t.id=m.tenant_id WHERE m.public_id=${item.member_id} AND t.public_id=${item.tenant_id}`;actual.push(item);expected.push({tenant_id:m!.tenant_public_id,member_id:m!.public_id,display_name:m!.display_name})}
  assertLarkApiData(operation,'every returned source identity equals authoritative member and tenant fields',actual,expected);return
 }
 const values=operation==='conversationList'?data.items:[data],actual:any[]=[],expected:any[]=[]
 for(const value of values){const[c]=await db.admin`SELECT c.public_id,c.kind,c.status,c.row_version,c.next_seq,t.public_id AS owner_public_id FROM feishu_admin.msg_conversation c JOIN feishu_admin.tenant t ON t.id=c.owner_tenant_id JOIN feishu_admin.msg_participant p ON p.conversation_id=c.id AND p.state='joined' WHERE c.public_id=${value.id} AND p.identity_tenant_id=${actor.tenant} AND p.member_id=${actor.member}`;expect(c).toBeDefined();actual.push({id:value.id,kind:value.kind,status:value.status,owner_tenant_id:value.owner_tenant_id,version:value.version,last_seq:value.last_seq});expected.push({id:c!.public_id,kind:c!.kind,status:c!.status,owner_tenant_id:c!.owner_public_id,version:Number(c!.row_version),last_seq:(BigInt(String(c!.next_seq))-1n).toString()})}
 assertLarkApiData(operation,'public conversation facts equal MySQL joined-member ownership, lifecycle and exact sequence rows',actual,expected)
}

const target=(p:Member)=>({target_tenant_id:p.tenantPublic,target_member_id:p.memberPublic})
const identity=(p:Member)=>({tenant_id:p.tenantPublic,member_id:p.memberPublic})
async function pair(a:Member,b:Member){const l=BigInt(a.tenant)<BigInt(b.tenant)?a:b,r=l===a?b:a;const[p]=await db.admin`INSERT INTO feishu_admin.ct_pair(public_id,left_tenant_id,left_member_id,right_tenant_id,right_member_id,state,connected_at) VALUES(${randomUUID()},${l.tenant},${l.member},${r.tenant},${r.member},'connected',now()) RETURNING id`;return String(p!.id)}
async function projectContact(owner:Member,target:Member){const[org]=await db.admin`INSERT INTO feishu_admin.external_organization(tenant_id,external_key,name,platform) VALUES(${owner.tenant},${target.tenantPublic},'External organization','mokelay') RETURNING id`;const[contact]=await db.admin`INSERT INTO feishu_admin.external_contact(tenant_id,external_org_id,external_key,display_name) VALUES(${owner.tenant},${org!.id},${'mokelay:'+target.tenantPublic+':'+target.memberPublic},'Deliberately stale external snapshot') RETURNING id`;await db.admin`INSERT INTO feishu_admin.member_external_contact(tenant_id,member_id,external_contact_id,connected_at) VALUES(${owner.tenant},${owner.member},${contact!.id},now())`;await db.admin`INSERT INTO feishu_admin.ct_external_identity(public_id,tenant_id,external_contact_id,target_tenant_id,target_member_id) VALUES(${randomUUID()},${owner.tenant},${contact!.id},${target.tenant},${target.member})`}
const scenario=(name:string,run:()=>Promise<void>,timeout=30000)=>it(name,run,timeout)
scenario('MSG-M1-001 / TC-MSG-ACCESS-VALID,REVOKED: Cookie and Bearer context use exact authoritative session and identity; revoked request changes no business rows',async()=>{
 const p=await person(),before=await snapshot()
 for(const native of [false,true]){const r=await request(p,'contextGet',{}, {native});expect(r.status).toBe(200);expect(r.body).toMatchObject({ok:true,data:{context_id:native?p.nativePublic:p.sessionPublic,identity:{...identity(p),display_name:p.name},auth_version:1,admin_mfa_valid:false}})}
 await db.admin`UPDATE feishu_admin.login_session SET revoked_at=now() WHERE id=${p.session}`;await expectDenied(await request(p,'contextGet'),'SESSION_REVOKED',401);expect(await snapshot()).toEqual(before)
})
scenario('MSG-M1-002 / TC-MSG-DIRECT-DENIED: both candidate endpoints return only actual visible source identities and never write Messenger state',async()=>{
 const a=await person(),b=await person(a.tenant,'Local peer'),c=await person(undefined,'External peer');const pairId=await pair(a,c);await projectContact(a,c);const before=await snapshot()
 const local=await request(a,'memberCandidates',{q:'Local',limit:20}),external=await request(a,'externalCandidates',{q:'External',limit:20},{native:true});expect(local.body).toMatchObject({ok:true,data:{items:[{...identity(b),display_name:b.name}]}});expect(external.body).toMatchObject({ok:true,data:{items:[{...identity(c),display_name:c.name}]}})
 await db.admin`UPDATE feishu_admin.ct_pair SET state='removed',removed_at=now(),row_version=row_version+1 WHERE id=${pairId}`
 const removed=await request(a,'externalCandidates');expect(removed.body,JSON.stringify(removed.body)).toMatchObject({ok:true,data:{items:[]}});expect(await snapshot()).toEqual(before)
})
scenario('MSG-M1-003 / TC-MSG-DIRECT-CREATE: opposite-party concurrent direct creation converges on one pair, two epochs and discovery rows; self has one member',async()=>{
 const a=await person(),b=await person(a.tenant,'Peer'),before=await snapshot(),rs=await Promise.all([request(a,'directCreate',target(b)),request(b,'directCreate',target(a),{native:true})]);expect(rs.map(r=>r.body.ok),JSON.stringify(rs)).toEqual([true,true]);expect(rs[0]!.body.data.id).toBe(rs[1]!.body.data.id);expect(rs[0]!.body.data.name).toBe(b.name);expect(rs[1]!.body.data.name).toBe(a.name)
 const after=await snapshot();expect(after.conversations.length-before.conversations.length).toBe(1);expect(after.participants.length-before.participants.length).toBe(2);expect(after.epochs.length-before.epochs.length).toBe(2);expect(after.personal.length-before.personal.length).toBe(2);expect(after.discovery.length-before.discovery.length).toBe(2)
 const own=await request(a,'directCreate',target(a));expect(own.body).toMatchObject({ok:true,data:{kind:'self',name:a.name,unread_count:0,last_seq:'0'}})
 const[c]=await db.admin`SELECT id,active_member_count FROM feishu_admin.msg_conversation WHERE public_id=${own.body.data.id}`;expect(c!.active_member_count).toBe('1');expect(await db.admin`SELECT role FROM feishu_admin.msg_participant WHERE conversation_id=${c!.id}`).toEqual([{role:'owner'}])
})
scenario('MSG-M1-004 / TC-MSG-GROUP-CREATE: cross-tenant group writes exact source epochs, immutable creator, unique owner and discovery in one commit; idempotency never duplicates',async()=>{
 const a=await person(),b=await person(),c=await person(a.tenant);await pair(a,b);const key=randomUUID(),body={name:'  Project 😀  ',mode:'topic',member_ids:[{...identity(b),display_name:'FORGED'},identity(c),identity(b)]},before=await snapshot(),r=await request(a,'groupCreate',body,{key});expect(r.body,JSON.stringify(r)).toMatchObject({ok:true,data:{name:'Project 😀',mode:'topic',kind:'group',governance_kind:'external',external:true}})
 const[crow]=await db.admin`SELECT id,owner_tenant_id,owner_member_id,active_member_count,settings FROM feishu_admin.msg_conversation WHERE public_id=${r.body.data.id}`;expect(crow).toMatchObject({owner_tenant_id:a.tenant,owner_member_id:a.member,active_member_count:'3',settings:{history_visible:true,speak:'all'}})
 const rows=await db.admin`SELECT identity_tenant_id,member_id,role,membership_version,history_from_seq FROM feishu_admin.msg_participant WHERE conversation_id=${crow!.id} ORDER BY identity_tenant_id,member_id`;expect(rows).toHaveLength(3);expect(rows.filter(x=>x.role==='owner')).toEqual([{identity_tenant_id:a.tenant,member_id:a.member,role:'owner',membership_version:'1',history_from_seq:'1'}]);expect(rows.map(x=>[x.identity_tenant_id,x.member_id]).sort()).toEqual([[a.tenant,a.member],[b.tenant,b.member],[c.tenant,c.member]].sort())
 expect(await db.admin`SELECT creator_tenant_id,creator_member_id FROM feishu_admin.msg_group_origin WHERE conversation_id=${crow!.id}`).toEqual([{creator_tenant_id:a.tenant,creator_member_id:a.member}]);const after=await snapshot();expect(after.epochs.length-before.epochs.length).toBe(3);expect(after.discovery.length-before.discovery.length).toBe(3);expect(after.events.length-before.events.length).toBe(3)
 expect((await request(a,'groupCreate',body,{key})).body.data.id).toBe(r.body.data.id);expect(await snapshot()).toEqual(after);expect((await request(a,'groupCreate',{...body,name:'different'},{key})).body).toMatchObject({ok:false,error:{code:'IDEMPOTENCY_CONFLICT'}});expect(await snapshot()).toEqual(after)
})
scenario('MSG-M1-005 / TC-MSG-ISOLATION-MEMBER: unauthorized member cannot read; dissolved joined history remains visible without send permission; removed epoch is immediately denied',async()=>{
 const a=await person(),b=await person(a.tenant),outsider=await person(a.tenant),created=await request(a,'groupCreate',{name:'History',member_ids:[identity(b)]});expect(created.body,JSON.stringify(created.body)).toMatchObject({ok:true});const id=created.body.data.id
 const deniedBefore=await snapshot();await expectDenied(await request(outsider,'conversationGet',{conversation_id:id}),'NOT_FOUND',404);expect(await snapshot()).toEqual(deniedBefore)
 await db.admin`UPDATE feishu_admin.msg_conversation SET status='dissolved',dissolved_at=now() WHERE public_id=${id}`;const before=await snapshot(),r=await request(b,'conversationGet',{conversation_id:id},{native:true});expect(r.body).toMatchObject({ok:true,data:{id,status:'dissolved',capabilities:{can_send:false}}});expect(await snapshot()).toEqual(before)
 const[c]=await db.admin`SELECT id FROM feishu_admin.msg_conversation WHERE public_id=${id}`;await db.admin`UPDATE feishu_admin.msg_participant SET state='removed',left_at=now(),membership_version=membership_version+1 WHERE conversation_id=${c!.id} AND member_id=${b.member}`;const removedBefore=await snapshot();await expectDenied(await request(b,'conversationGet',{conversation_id:id}),'NOT_FOUND',404);expect(await snapshot()).toEqual(removedBefore)
})
scenario('MSG-M1-006 / TC-MSG-GROUP-CAPACITY: limit counts creator, and bad targets or forged identity cannot leave partial rows',async()=>{
 const a=await person(),b=await person(a.tenant),c=await person(a.tenant);await db.admin`INSERT INTO feishu_admin.msg_policy(public_id,tenant_id,edit_window_seconds,recall_window_seconds,group_limit) VALUES(${randomUUID()},${a.tenant},86400,86400,2)`
 const before=await snapshot();expect((await request(a,'groupCreate',{name:'too many',member_ids:[identity(b),identity(c)]})).body).toMatchObject({ok:false,error:{code:'GROUP_FULL'}});expect(await snapshot()).toEqual(before)
 for(const body of [{name:'bad target',member_ids:[{tenant_id:a.tenantPublic,member_id:'missing'}]},{name:'forged',member_ids:[],owner_member_id:c.member},{name:'   ',member_ids:[]}]){expect((await request(a,'groupCreate',body)).body.ok).toBe(false);expect(await snapshot()).toEqual(before)}
})
scenario('MSG-M1-007 / TC-MSG-LIST-CURSOR,FILTER: signed stable list pages preserve exact returned IDs and reject another identity/filter/limit',async()=>{
 const a=await person(),b=await person(a.tenant),ids:string[]=[];for(let i=0;i<3;i++){const r=await request(a,'groupCreate',{name:'List '+i,member_ids:[identity(b)]});expect(r.body,JSON.stringify(r.body)).toMatchObject({ok:true});ids.push(r.body.data.id)}
 const first=await request(a,'conversationList',{limit:2});expect(first.body).toMatchObject({ok:true});expect(first.body.data.items).toHaveLength(2);expect(first.body.data.next_cursor).toEqual(expect.any(String));const second=await request(a,'conversationList',{limit:2,cursor:first.body.data.next_cursor});expect(second.body.data.items).toHaveLength(1);expect(second.body.data.next_cursor).toBeNull();expect([...first.body.data.items,...second.body.data.items].map(x=>x.id).sort()).toEqual(ids.sort())
 for(const [p,extra]of [[b,{}],[a,{filter:'unread'}],[a,{limit:1}]] as const){const r=await request(p,'conversationList',{limit:2,cursor:first.body.data.next_cursor,...extra});expect(r.body).toMatchObject({ok:false,error:{code:'CURSOR_INVALID'}})}
})
scenario('MSG-M1-008 / TC-MSG-LIST-FILTER: exact unread retains holes, honors compacted prefix, current retention, hidden and current epoch without changing projections',async()=>{
 const a=await person(),b=await person(a.tenant),created=await request(a,'groupCreate',{name:'Exact reads',member_ids:[identity(b)]});expect(created.body,JSON.stringify(created.body)).toMatchObject({ok:true});const id=created.body.data.id,[c]=await db.admin`SELECT id,member_set_version FROM feishu_admin.msg_conversation WHERE public_id=${id}`,[sender]=await db.admin`SELECT id FROM feishu_admin.msg_participant WHERE conversation_id=${c!.id} AND member_id=${a.member}`,[reader]=await db.admin`SELECT id FROM feishu_admin.msg_participant WHERE conversation_id=${c!.id} AND member_id=${b.member}`
 for(let seq=1;seq<=15;seq++)await db.admin`INSERT INTO feishu_admin.msg_message(public_id,conversation_id,sender_participant_id,client_message_id,request_hash,seq,message_type,body_json,plain_text,sent_at,member_set_version,recipient_count,created_event_seq) VALUES(${randomUUID()},${c!.id},${sender!.id},${randomUUID()},${'a'.repeat(64)},${seq},'text','{"schema_version":1,"blocks":[]}','M1 fixture',now(),${c!.member_set_version},1,${seq})`
 await db.admin`UPDATE feishu_admin.msg_conversation SET next_seq=16 WHERE id=${c!.id}`;await db.admin`UPDATE feishu_admin.msg_personal_state SET last_read_seq=10,unread_count=999 WHERE participant_id=${reader!.id}`;await db.admin`INSERT INTO feishu_admin.msg_read_range(public_id,conversation_id,participant_id,membership_version,start_seq,end_seq) VALUES(${randomUUID()},${c!.id},${reader!.id},1,12,13)`
 const before=await snapshot(),result=await request(b,'conversationGet',{conversation_id:id});expect(result.body).toMatchObject({ok:true,data:{unread_count:3,last_seq:'15'}});expect(await snapshot()).toEqual(before)
 await db.admin`INSERT INTO feishu_admin.msg_policy(public_id,tenant_id,edit_window_seconds,recall_window_seconds,group_limit,retention_days) VALUES(${randomUUID()},${a.tenant},86400,86400,500,1)`;await db.admin`UPDATE feishu_admin.msg_message SET sent_at=now()-interval '2 day',expires_at=NULL WHERE conversation_id=${c!.id} AND seq=14`;expect((await request(b,'conversationGet',{conversation_id:id})).body.data.unread_count).toBe(2)
 const[m]=await db.admin`SELECT id FROM feishu_admin.msg_message WHERE conversation_id=${c!.id} AND seq=15`;await db.admin`INSERT INTO feishu_admin.msg_hidden(public_id,conversation_id,participant_id,message_id) VALUES(${randomUUID()},${c!.id},${reader!.id},${m!.id})`;expect((await request(b,'conversationGet',{conversation_id:id})).body.data.unread_count).toBe(1)
})
scenario('MSG-M1-009 / TC-MSG-DIRECT-DENIED: disconnected external pair and policy deny cannot create or replay a write, while already joined history is readable',async()=>{
 const a=await person(),b=await person(),relation=await pair(a,b),key=randomUUID(),created=await request(a,'directCreate',target(b),{key});expect(created.body,JSON.stringify(created.body)).toMatchObject({ok:true});await db.admin`UPDATE feishu_admin.ct_pair SET state='removed',removed_at=now(),row_version=row_version+1 WHERE id=${relation}`;const before=await snapshot();expect((await request(a,'directCreate',target(b),{key})).body.ok).toBe(false);expect(await snapshot()).toEqual(before);expect((await request(a,'conversationGet',{conversation_id:created.body.data.id})).body).toMatchObject({ok:true,data:{capabilities:{can_send:false}}})
})
// This case is deliberately required and has no skip/env shortcut. It must be run
// after the batch implementation and explicit host budget have been approved.
scenario('MSG-M1-010 / TC-MSG-GROUP-CAPACITY: 4999 selected identities plus creator commit exactly 5000 participants, current epochs, personal rows and discovery entries',async()=>{
 const a=await person();await db.admin`INSERT INTO feishu_admin.msg_policy(public_id,tenant_id,edit_window_seconds,recall_window_seconds,group_limit) VALUES(${randomUUID()},${a.tenant},86400,86400,5000)`;const members=await bulkMembers(a.tenant,4999);const profiler=process.env.LARK_M1_PROFILE_PATH?new InspectorSession():undefined;const sendProfile=(method:string)=>new Promise<Record<string,unknown>>((resolve,reject)=>profiler!.post(method,(error,result)=>error?reject(error):resolve(result as Record<string,unknown>)));if(profiler){profiler.connect();await sendProfile('Profiler.enable');await sendProfile('Profiler.start')}sqlProfile.clear();profileStart=performance.now();profileSql=true;let r:Awaited<ReturnType<typeof request>>;try{r=await request(a,'groupCreate',{name:'Maximum group',member_ids:members.map(identity)})}finally{profileSql=false;const summary={requestMilliseconds:performance.now()-profileStart,preflightMilliseconds:snapshotMs,
    // Evidence limits long arrays. Count all statements before redaction,
    // including every SET, savepoint and transaction-scoped query.
    sqlCount:[...sqlProfile.values()].reduce((n,s)=>n+s.count,0),
    sqlMilliseconds:[...sqlProfile.values()].reduce((n,s)=>n+s.milliseconds,0),
    discoverySqlCount:[...sqlProfile].reduce((n,[sql,s])=>n+(/msg_account_(?:sync_state|event|conversation)/.test(sql)?s.count:0),0),
    sqlVariants:sqlProfile.size,sql:[...sqlProfile].map(([sql,row])=>({sql,...row}))};if(profiler){const cpu=await sendProfile('Profiler.stop');profiler.disconnect();await writeFile(process.env.LARK_M1_PROFILE_PATH!+'.cpu.json',JSON.stringify(cpu));await writeFile(process.env.LARK_M1_PROFILE_PATH!+'.sql.json',JSON.stringify(summary,null,2))}await recordLarkEvidence('database',{assertion:'5000-member request timing and SQL counts; no SQL parameter values',...summary})}expect(r.body,JSON.stringify(r)).toMatchObject({ok:true});const[c]=await db.admin`SELECT id,active_member_count FROM feishu_admin.msg_conversation WHERE public_id=${r.body.data.id}`;expect(c!.active_member_count).toBe('5000')
 const expectedPeople=[a,...members].sort((x,y)=>BigInt(x.member)<BigInt(y.member)?-1:1),expectedIdentity=expectedPeople.map(x=>({identity_tenant_id:x.tenant,member_id:x.member}))
 const participants=await db.admin`SELECT identity_tenant_id,member_id,role,state,membership_version,history_from_seq FROM feishu_admin.msg_participant WHERE conversation_id=${c!.id} ORDER BY identity_tenant_id,member_id`
 const participantExpected=expectedPeople.map(x=>({identity_tenant_id:x.tenant,member_id:x.member,role:x.member===a.member?'owner':'member',state:'joined',membership_version:'1',history_from_seq:'1'}));expect(participants).toEqual(participantExpected)
 const epochs=await db.admin`SELECT p.identity_tenant_id,p.member_id,e.membership_version,e.valid_from_version,e.valid_to_version,e.history_from_seq,e.unread_from_seq,e.left_at FROM feishu_admin.msg_membership_epoch e JOIN feishu_admin.msg_participant p ON p.id=e.participant_id AND p.conversation_id=e.conversation_id WHERE e.conversation_id=${c!.id} ORDER BY p.identity_tenant_id,p.member_id`
 const epochExpected=expectedIdentity.map(x=>({...x,membership_version:'1',valid_from_version:'2',valid_to_version:null,history_from_seq:'1',unread_from_seq:'1',left_at:null}));expect(epochs).toEqual(epochExpected)
 const personal=await db.admin`SELECT p.identity_tenant_id,p.member_id,s.membership_version,s.last_read_seq,s.unread_from_seq,s.unread_count FROM feishu_admin.msg_personal_state s JOIN feishu_admin.msg_participant p ON p.id=s.participant_id AND p.conversation_id=s.conversation_id WHERE s.conversation_id=${c!.id} ORDER BY p.identity_tenant_id,p.member_id`
 const personalExpected=expectedIdentity.map(x=>({...x,membership_version:'1',last_read_seq:'0',unread_from_seq:'1',unread_count:'0'}));expect(personal).toEqual(personalExpected)
 const discovery=await db.admin`SELECT identity_tenant_id,member_id,conversation_public_id,membership_version,state FROM feishu_admin.msg_account_conversation WHERE conversation_public_id=${r.body.data.id} ORDER BY identity_tenant_id,member_id`
 const discoveryExpected=expectedIdentity.map(x=>({...x,conversation_public_id:r.body.data.id,membership_version:'1',state:'joined'}));expect(discovery).toEqual(discoveryExpected)
 for(const[name,actual,expected]of [['participants',participants,participantExpected],['epochs',epochs,epochExpected],['personal',personal,personalExpected],['discovery',discovery,discoveryExpected]] as const)assertLarkApiData('groupCreate','all 5000 '+name+' rows match the exact fixture identity set and lifecycle fields before digest',{count:actual.length,sha256:digest(actual)},{count:expected.length,sha256:digest(expected)})
 expect(await db.admin`SELECT COUNT(*) AS n FROM feishu_admin.msg_participant WHERE conversation_id=${c!.id} AND role='owner'`).toEqual([{n:'1'}])

},600000)

scenario('MSG-M1-011 / TC-MSG-GROUP-CREATE: transaction retry rolls back generated IDs and events, then commits one exact idempotent result',async()=>{
 const a=await person(),b=await person(a.tenant),key=randomUUID(),body={name:'Retry injected',member_ids:[identity(b)]},before=await snapshot(),oldCount=rolledBackConversationIds.length
 retryFault=true
 try{const r=await request(a,'groupCreate',body,{key});expect(r.body,JSON.stringify(r)).toMatchObject({ok:true});expect(retryFault).toBe(false);expect(rolledBackConversationIds).toHaveLength(oldCount+1);expect(r.body.data.id).not.toBe(rolledBackConversationIds[oldCount]);expect(await db.admin`SELECT id FROM feishu_admin.msg_conversation WHERE public_id=${rolledBackConversationIds[oldCount]}`).toEqual([])
 const after=await snapshot();expect(after.conversations.length-before.conversations.length).toBe(1);expect(after.participants.length-before.participants.length).toBe(2);expect(after.epochs.length-before.epochs.length).toBe(2);expect(after.personal.length-before.personal.length).toBe(2);expect(after.discovery.length-before.discovery.length).toBe(2);expect(after.events.length-before.events.length).toBe(2);expect(after.receipts.length-before.receipts.length).toBe(1);expect(after.audits.length-before.audits.length).toBe(1)
 const[c]=await db.admin`SELECT id,next_event_seq,active_member_count FROM feishu_admin.msg_conversation WHERE public_id=${r.body.data.id}`;expect(c).toMatchObject({next_event_seq:'3',active_member_count:'2'});expect(await db.admin`SELECT event_seq FROM feishu_admin.msg_event WHERE conversation_id=${c!.id} ORDER BY event_seq`).toEqual([{event_seq:'1'},{event_seq:'2'}]);expect((await request(a,'groupCreate',body,{key})).body.data.id).toBe(r.body.data.id);expect(await snapshot()).toEqual(after)
 }finally{retryFault=false}
})
scenario('MSG-M1-012 / TC-MSG-ACCESS-REVOKED: a request waiting on tenant lock revalidates a committed freeze and writes no conversation state',async()=>{
 const a=await person(),b=await person(a.tenant),before=await snapshot();let release!:()=>void,held!:()=>void
 const releaseGate=new Promise<void>(done=>{release=done}),heldGate=new Promise<void>(done=>{held=done})
 const freeze=db.admin.begin(async tx=>{await tx`SELECT id FROM feishu_admin.tenant WHERE id=${a.tenant} FOR UPDATE`;await tx`UPDATE feishu_admin.tenant SET status='suspended' WHERE id=${a.tenant}`;held();await releaseGate})
 await Promise.race([heldGate,freeze]);const pending=request(a,'directCreate',target(b));let outcome:Awaited<ReturnType<typeof request>>|undefined
 try{let waits=0;const until=Date.now()+3000;do{const[r]=await db.admin`SELECT COUNT(*) AS count FROM performance_schema.data_lock_waits`;waits=Number(r!.count);if(waits)break;await new Promise(done=>setTimeout(done,20))}while(Date.now()<until);expect(waits).toBeGreaterThan(0)}finally{release();await freeze;outcome=await pending}
 await expectDenied(outcome!,'SESSION_REVOKED',401);expect(await snapshot()).toEqual(before)
},15000)
scenario('MSG-M1-013 / TC-MSG-DIRECT-DENIED,GROUP-CREATE: local batch honors exact opaque identities, directory restriction and a disabled last target without partial writes',async()=>{
 const a=await person(),b=await person(a.tenant),c=await person(a.tenant),opaque='member-'+randomUUID()+'x'.repeat(57)
 expect(opaque).toHaveLength(100);await db.admin`UPDATE feishu_admin.member SET public_id=${opaque} WHERE tenant_id=${b.tenant} AND id=${b.member}`;b.memberPublic=opaque
 await db.admin`INSERT INTO feishu_admin.ct_directory_policy(public_id,tenant_id,base_visibility) VALUES(${randomUUID()},${a.tenant},'self')`;let before=await snapshot()
 expect((await request(a,'groupCreate',{name:'hidden target',member_ids:[identity(b)]})).body).toMatchObject({ok:false,error:{code:'CONTACT_UNAVAILABLE'}});expect(await snapshot()).toEqual(before)
 await db.admin`UPDATE feishu_admin.ct_directory_policy SET base_visibility='all',row_version=row_version+1 WHERE tenant_id=${a.tenant}`;await db.admin`UPDATE feishu_admin.tenant_account SET status='locked' WHERE id=${c.account}`;before=await snapshot()
 expect((await request(a,'groupCreate',{name:'disabled target',member_ids:[identity(b),identity(c)]})).body).toMatchObject({ok:false,error:{code:'CONTACT_UNAVAILABLE'}});expect(await snapshot()).toEqual(before)
 const ok=await request(a,'groupCreate',{name:'opaque member',member_ids:[identity(b)]});expect(ok.body,JSON.stringify(ok)).toMatchObject({ok:true});const[crow]=await db.admin`SELECT id FROM feishu_admin.msg_conversation WHERE public_id=${ok.body.data.id}`
 expect(await db.admin`SELECT identity_tenant_id,member_id FROM feishu_admin.msg_participant WHERE conversation_id=${crow!.id} ORDER BY member_id`).toEqual([{identity_tenant_id:a.tenant,member_id:a.member},{identity_tenant_id:b.tenant,member_id:b.member}]);assertLarkApiData('groupCreate','opaque public member ID resolves to the exact active MySQL internal identity',b.memberPublic,opaque)
})

function tenantAttempts(trace:TransactionTrace){return trace.queries.filter(q=>/FROM\s+`feishu_admin`\.`tenant`[\s\S]*FOR SHARE/i.test(q.sql)).map(q=>String(q.params[0]))}
function distinct(values:string[]){return [...new Set(values)]}
scenario('MSG-M1-014 / TC-MSG-LOCK-ORDER: high-ID actor creates and reads lower-tenant conversations with exact numeric tenant lock order in every business transaction',async()=>{
 const peer=await person(),actor=await person();expect(BigInt(actor.tenant)).toBeGreaterThan(BigInt(peer.tenant));await pair(actor,peer)
 captureTransactions=true;transactionTraces.length=0
 try{
  const direct=await request(actor,'directCreate',target(peer));expect(direct.body).toMatchObject({ok:true})
  const group=await request(actor,'groupCreate',{name:'Descending caller',member_ids:[identity(peer)]});expect(group.body).toMatchObject({ok:true})
  const before=await snapshot();expect((await request(actor,'conversationGet',{conversation_id:direct.body.data.id})).body).toMatchObject({ok:true,data:{id:direct.body.data.id}})
  const list=await request(actor,'conversationList',{limit:100});expect(list.body).toMatchObject({ok:true});expect(list.body.data.items.map((v:any)=>v.id).sort()).toEqual([direct.body.data.id,group.body.data.id].sort());expect(await snapshot()).toEqual(before)
  const cross=transactionTraces.filter(t=>distinct(tenantAttempts(t)).length>1);expect(cross.length).toBeGreaterThanOrEqual(5)
  for(const trace of cross){const firstLocks=distinct(tenantAttempts(trace));expect(firstLocks).toEqual([peer.tenant,actor.tenant]);const firstBusinessLock=trace.queries.findIndex(q=>/`msg_conversation`[\s\S]*FOR (SHARE|UPDATE)/i.test(q.sql));expect(firstBusinessLock).toBeGreaterThan(-1);const preceding=trace.queries.slice(0,firstBusinessLock);expect(distinct(tenantAttempts({queries:preceding,completed:true}))).toEqual([peer.tenant,actor.tenant])}
  await recordLarkEvidence('database',{assertion:'Every actual cross-tenant business SQL transaction locks low tenant then high tenant before conversation locks; host authentication transactions remain separate',transactionCount:cross.length,orders:cross.map(t=>distinct(tenantAttempts(t)))})
 }finally{captureTransactions=false}
},30000)
scenario('MSG-M1-015 / TC-MSG-ACCESS-REVOKED: lower target tenant freeze blocks high-ID actor before actor lock and is rechecked without any conversation write',async()=>{
 const peer=await person(),actor=await person();await pair(actor,peer);expect(BigInt(actor.tenant)).toBeGreaterThan(BigInt(peer.tenant));const before=await snapshot();let release!:()=>void,held!:()=>void
 const releaseGate=new Promise<void>(done=>{release=done}),heldGate=new Promise<void>(done=>{held=done})
 const freeze=db.admin.begin(async tx=>{await tx`SELECT id FROM feishu_admin.tenant WHERE id=${peer.tenant} FOR UPDATE`;await tx`UPDATE feishu_admin.tenant SET status='suspended' WHERE id=${peer.tenant}`;held();await releaseGate})
 await Promise.race([heldGate,freeze]);captureTransactions=true;transactionTraces.length=0;const pending=request(actor,'directCreate',target(peer));let response:Awaited<ReturnType<typeof request>>|undefined
 try{
  let waits=0;const until=Date.now()+3000;do{const[r]=await db.admin`SELECT COUNT(*) AS count FROM performance_schema.data_lock_waits`;waits=Number(r!.count);if(waits)break;await new Promise(done=>setTimeout(done,20))}while(Date.now()<until);expect(waits).toBeGreaterThan(0)
  const planned=transactionTraces.filter(t=>t.queries.some(q=>q.sql.includes('read_contact_pair_identity')));expect(planned).toHaveLength(1);expect(tenantAttempts(planned[0]!)).toEqual([peer.tenant]);expect(planned[0]!.queries.filter(q=>/FOR (SHARE|UPDATE)/i.test(q.sql))).toHaveLength(1)
 }finally{release();await freeze;response=await pending;captureTransactions=false}
 await expectDenied(response!,'FORBIDDEN',403);expect(await snapshot()).toEqual(before)
 await recordLarkEvidence('database',{assertion:'Planning acquired no row locks; a committed lower-tenant freeze prevented all message/discovery/idempotency/audit writes',orders:transactionTraces.filter(t=>t.queries.some(q=>q.sql.includes('read_contact_pair_identity'))).map(tenantAttempts),snapshotHash:digest(before)})
},15000)

scenario('MSG-M1-016 / TC-MSG-LIST: immutable snapshot ordinals survive unpin, activity changes and repeated cursor requests without duplicate progressive pages',async()=>{
 const actor=await person(),ids:string[]=[]
 for(const name of ['Pinned first','Middle','Last']){const r=await request(actor,'groupCreate',{name,member_ids:[]});expect(r.body,JSON.stringify(r.body)).toMatchObject({ok:true});ids.push(r.body.data.id)}
 await db.admin`UPDATE feishu_admin.msg_conversation SET last_message_at=now()-interval '1 hour' WHERE public_id=${ids[1]}`;await db.admin`UPDATE feishu_admin.msg_conversation SET last_message_at=now()-interval '2 hours' WHERE public_id=${ids[2]}`
 await db.admin`UPDATE feishu_admin.msg_personal_state s JOIN feishu_admin.msg_conversation c ON c.id=s.conversation_id SET s.pinned=1,s.pin_order=0 WHERE c.public_id=${ids[0]}`
 const first=await request(actor,'conversationList',{limit:1});expect(first.body).toMatchObject({ok:true,data:{items:[{id:ids[0]}]}});expect(first.body.data.next_cursor).toEqual(expect.any(String))
 const[header]=await db.admin`SELECT id,candidate_count,item_count,session_id,context_id,auth_version,page_size FROM feishu_admin.msg_list_snapshot WHERE identity_tenant_id=${actor.tenant} AND member_id=${actor.member} AND session_id=${actor.session} ORDER BY id DESC LIMIT 1`
 expect(header).toMatchObject({candidate_count:'3',item_count:'3',session_id:actor.session,context_id:actor.sessionPublic,auth_version:'1'})
 expect(Number(header!.page_size)).toBe(1)
 const original=await db.admin`SELECT ordinal,conversation_public_id,membership_version FROM feishu_admin.msg_list_snapshot_item WHERE snapshot_id=${header!.id} ORDER BY ordinal`;expect(original.map(r=>r.conversation_public_id)).toEqual(ids)
 await db.admin`UPDATE feishu_admin.msg_personal_state s JOIN feishu_admin.msg_conversation c ON c.id=s.conversation_id SET s.pinned=0 WHERE c.public_id=${ids[0]}`
 await db.admin`UPDATE feishu_admin.msg_conversation SET last_message_at=now()-interval '1 day' WHERE public_id=${ids[0]}`;await db.admin`UPDATE feishu_admin.msg_conversation SET last_message_at=now() WHERE public_id=${ids[2]}`
 const second=await request(actor,'conversationList',{limit:1,cursor:first.body.data.next_cursor});expect(second.body).toMatchObject({ok:true,data:{items:[{id:ids[1]}]}})
 const replay=await request(actor,'conversationList',{limit:1,cursor:first.body.data.next_cursor});expect(replay.body).toMatchObject({ok:true});expect(replay.body.data.items).toEqual(second.body.data.items);expect(replay.body.data.next_cursor).toEqual(expect.any(String))
 const third=await request(actor,'conversationList',{limit:1,cursor:second.body.data.next_cursor});expect(third.body).toMatchObject({ok:true,data:{items:[{id:ids[2]}],next_cursor:null}})
 expect([first,second,third].flatMap(r=>r.body.data.items.map((v:any)=>v.id))).toEqual(ids);expect(new Set([first,second,third].flatMap(r=>r.body.data.items.map((v:any)=>v.id))).size).toBe(3)
 expect(await db.admin`SELECT ordinal,conversation_public_id,membership_version FROM feishu_admin.msg_list_snapshot_item WHERE snapshot_id=${header!.id} ORDER BY ordinal`).toEqual(original)
 assertLarkApiData('conversationList','all progressive pages follow immutable first-screen MySQL ordinals despite mutable live ordering',original.map(r=>r.conversation_public_id),ids)
},60000)
async function seedListConversations(actor:Person,count:number){
 const ids=Array.from({length:count},()=>randomUUID()),baseAt=Date.now()-3600000
 for(let offset=0;offset<count;offset+=1000){const batch=ids.slice(offset,offset+1000),marks=batch.map(()=>'?').join(',')
  await db.admin.begin(async tx=>{
   await tx.unsafe("INSERT INTO feishu_admin.msg_conversation(public_id,owner_tenant_id,owner_member_id,kind,governance_kind,mode,name,status,member_limit,active_member_count,member_set_version,next_seq,next_event_seq,last_message_at,settings) VALUES "+batch.map(()=>"(?,?,?,'group','normal','dialogue','Snapshot fixture','active',500,1,1,1,1,?,JSON_OBJECT('history_visible',true,'speak','all'))").join(','),batch.flatMap((id,i)=>[id,actor.tenant,actor.member,new Date(baseAt-(offset+i)*1000).toISOString().replace('T',' ').replace('Z','')]))
   const conversations=await tx.unsafe('SELECT id FROM feishu_admin.msg_conversation WHERE owner_tenant_id=? AND public_id IN ('+marks+') ORDER BY id',[actor.tenant,...batch]);expect(conversations).toHaveLength(batch.length)
   await tx.unsafe("INSERT INTO feishu_admin.msg_participant(public_id,conversation_id,identity_tenant_id,member_id,role,state,history_from_seq,membership_version,joined_at) VALUES "+conversations.map(()=>"(?,?,?,?,'owner','joined',1,1,CURRENT_TIMESTAMP(6))").join(','),conversations.flatMap(c=>[randomUUID(),c.id,actor.tenant,actor.member]))
   const participants=await tx.unsafe('SELECT p.id,p.conversation_id FROM feishu_admin.msg_participant p JOIN feishu_admin.msg_conversation c ON c.id=p.conversation_id WHERE c.owner_tenant_id=? AND c.public_id IN ('+marks+') ORDER BY p.id',[actor.tenant,...batch]);expect(participants).toHaveLength(batch.length)
   await tx.unsafe('INSERT INTO feishu_admin.msg_membership_epoch(public_id,conversation_id,participant_id,membership_version,valid_from_version,history_from_seq,unread_from_seq,joined_at) VALUES '+participants.map(()=>'(?,?,?,1,1,1,1,CURRENT_TIMESTAMP(6))').join(','),participants.flatMap(p=>[randomUUID(),p.conversation_id,p.id]))
   await tx.unsafe('INSERT INTO feishu_admin.msg_personal_state(public_id,conversation_id,participant_id,membership_version,last_read_seq,unread_from_seq,pin_order) VALUES '+participants.map(()=>'(?,?,?,1,0,1,0)').join(','),participants.flatMap(p=>[randomUUID(),p.conversation_id,p.id]))
   await tx.unsafe('INSERT INTO feishu_admin.msg_group_origin(public_id,conversation_id,creator_tenant_id,creator_member_id) VALUES '+conversations.map(()=>'(?,?,?,?)').join(','),conversations.flatMap(c=>[randomUUID(),c.id,actor.tenant,actor.member]))
  })
 }
 return ids
}
scenario('MSG-M1-017 / TC-MSG-LIST: a writer begun before the first RR read and committed between candidate batches never crosses the snapshot boundary',async()=>{
 const actor=await person(),ids=await seedListConversations(actor,1001);let writerReady!:()=>void,commitWriter!:()=>void,reached!:()=>void,continueRead!:()=>void
 const ready=new Promise<void>(done=>{writerReady=done}),commit=new Promise<void>(done=>{commitWriter=done}),readReached=new Promise<void>(done=>{reached=done}),readContinue=new Promise<void>(done=>{continueRead=done})
 const writer=db.admin.begin(async tx=>{await tx`UPDATE feishu_admin.msg_conversation SET last_message_at=now()+interval '1 hour' WHERE public_id=${ids[1000]}`;writerReady();await commit})
 await ready;let paused=false;captureTransactions=true;transactionTraces.length=0
 observeQuery=async(trace,entry)=>{if(!paused&&trace.isolation==='repeatable read'&&/FROM\s+`feishu_admin`\.`msg_participant`/i.test(entry.sql)&&entry.sql.includes('JOIN')&&!entry.sql.includes('COUNT(')){paused=true;reached();await readContinue}}
 const pending=request(actor,'conversationList',{limit:1})
 try{await Promise.race([readReached,pending.then(()=>{throw Error('Snapshot returned without first consistent-read barrier')})]);commitWriter();await writer;continueRead();const first=await pending;expect(first.body).toMatchObject({ok:true,data:{items:[{id:ids[0]}]}})
  const[h]=await db.admin`SELECT id,candidate_count,item_count FROM feishu_admin.msg_list_snapshot WHERE identity_tenant_id=${actor.tenant} AND session_id=${actor.session} ORDER BY id DESC LIMIT 1`;expect(h).toMatchObject({candidate_count:'1001',item_count:'1001'})
  const items=await db.admin`SELECT ordinal,conversation_public_id,participant_id,membership_version,last_message_at FROM feishu_admin.msg_list_snapshot_item WHERE snapshot_id=${h!.id} ORDER BY ordinal`;expect(items.map(i=>i.conversation_public_id)).toEqual(ids);expect(items.map(i=>i.ordinal)).toEqual(ids.map((_,i)=>String(i+1)));expect(items.every(i=>i.membership_version==='1')).toBe(true)
  const[nowFirst]=await db.admin`SELECT public_id FROM feishu_admin.msg_conversation WHERE owner_tenant_id=${actor.tenant} ORDER BY last_message_at DESC,public_id DESC LIMIT 1`;expect(nowFirst!.public_id).toBe(ids[1000])
  const second=await request(actor,'conversationList',{limit:1,cursor:first.body.data.next_cursor});expect(second.body).toMatchObject({ok:true,data:{items:[{id:ids[1]}]}})
  assertLarkApiData('conversationList','all 1001 exact MySQL snapshot identities and ordinals preserve the pre-commit RR view across two internal candidate batches',items.map(i=>[i.ordinal,i.conversation_public_id]),ids.map((id,i)=>[String(i+1),id]))
 }finally{observeQuery=undefined;captureTransactions=false;commitWriter();continueRead();await writer;await pending}
},120000)
scenario('MSG-M1-018 / TC-MSG-LIST: 5001 candidates rejects the full snapshot transaction without silently returning the first 5000 or storing partial metadata',async()=>{
 const actor=await person();await seedListConversations(actor,5001);const before=await snapshot(),[headersBefore]=await db.admin`SELECT COUNT(*) AS n FROM feishu_admin.msg_list_snapshot WHERE identity_tenant_id=${actor.tenant}`,[itemsBefore]=await db.admin`SELECT COUNT(*) AS n FROM feishu_admin.msg_list_snapshot_item WHERE identity_tenant_id=${actor.tenant}`
 await expectDenied(await request(actor,'conversationList',{limit:100}),'RUNTIME_LIMIT_EXCEEDED',400)
 expect(await snapshot()).toEqual(before);expect(await db.admin`SELECT COUNT(*) AS n FROM feishu_admin.msg_list_snapshot WHERE identity_tenant_id=${actor.tenant}`).toEqual([headersBefore]);expect(await db.admin`SELECT COUNT(*) AS n FROM feishu_admin.msg_list_snapshot_item WHERE identity_tenant_id=${actor.tenant}`).toEqual([itemsBefore])
},120000)
scenario('MSG-M1-019 / TC-MSG-ACCESS-REVOKED: revocation immediately after RR snapshot commit returns SESSION_REVOKED without data/cursor, retains only temporary metadata for TTL',async()=>{
 const actor=await person();await seedListConversations(actor,2);const before=await snapshot();let revoked=false
 observeTransaction=async(isolation,value)=>{if(!revoked&&isolation==='repeatable read'&&value&&typeof value==='object'&&'snapshot_id' in value&&'candidate_count' in value){revoked=true;await db.admin`UPDATE feishu_admin.login_session SET revoked_at=now() WHERE id=${actor.session}`}}
 try{await expectDenied(await request(actor,'conversationList',{limit:1}),'SESSION_REVOKED',401)}finally{observeTransaction=undefined}
 expect(revoked).toBe(true);expect(await snapshot()).toEqual(before)
 const headers=await db.admin`SELECT id,candidate_count,item_count FROM feishu_admin.msg_list_snapshot WHERE identity_tenant_id=${actor.tenant} AND session_id=${actor.session}`;expect(headers).toHaveLength(1);expect(headers[0]).toMatchObject({candidate_count:'2',item_count:'2'})
 expect(await db.admin`SELECT ordinal FROM feishu_admin.msg_list_snapshot_item WHERE snapshot_id=${headers[0]!.id} ORDER BY ordinal`).toEqual([{ordinal:'1'},{ordinal:'2'}])
 await recordLarkEvidence('database',{assertion:'Committed non-authorizing metadata cannot revive a revoked session; no cursor or business state is returned, TTL cleanup remains responsible',businessBeforeSha:digest(before),retainedTemporaryItems:2})
},30000)

import {createHash,createHmac,randomBytes,randomUUID} from 'node:crypto'
import {createServer,type Server} from 'node:http'
import {readFile} from 'node:fs/promises'
import {resolve} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import {performance} from 'node:perf_hooks'
import {createApp,createRouter,toNodeListener} from 'h3'
import {beforeAll,afterAll,beforeEach,afterEach,expect,it,vi} from 'vitest'
import type {SQL} from 'drizzle-orm'
import {MySqlDialect} from 'drizzle-orm/mysql-core'
import {executeDatasourceTransaction} from 'mokelay-server-core/utils/db'
import {assetDigest,type ApplicationRelease} from 'mokelay-server-core/utils/application-release'
import {createLarkApplication} from '../../server/utils/lark/application'
import {createLarkMysqlTestDatabase} from '../helpers/lark-mysql'
import {recordLarkEvidence} from '../helpers/lark-evidence'

// Internal leaf acceptance. The private HTTP modes below are test-only
// JSON composition, never published APIs and never counted as directCreate or extra operations.
// Cookie/Bearer promotion and Auth session revalidation use the actual host and
// production capabilities. Existing groupCreate/visibilityRulePut stay unchanged.
const ids={batch:'a0079d85-6579-599a-94c2-c5621207d59d',scalar:'a0079d85-6579-599a-94c2-c5621207d59d'}
const lookup=randomBytes(32),csrf=randomBytes(32),saved:Record<string,string|undefined>={}
const caseTenants=new Set<string>(),caseBrowsers=new Set<string>()
let db:Awaited<ReturnType<typeof createLarkMysqlTestDatabase>>,server:Server,base:string
let operations:Record<string,string>={}
type Trace={sql:string;params:unknown[]}
let capture:Trace[]|undefined,observe:((entry:Trace)=>Promise<void>)|undefined
const runtimeLimits={maxItems:5000,maxSteps:300_000,maxDepth:48,timeoutMs:30_000}
async function testRelease(){
 const root=resolve('server/assets/lark'),manifest=JSON.parse(await readFile(resolve(root,'manifest.json'),'utf8')) as ApplicationRelease
 const batch=JSON.parse(await readFile(resolve(root,'apis/fragment/contacts__targets_local_batch.json'),'utf8'))
 const scalar=JSON.parse(await readFile(resolve(root,'apis/fragment/contacts__target_local.json'),'utf8'))
 // A private in-memory replacement of the fixed directCreate binding lets the
 // actual host end pre-auth routing exactly as for Messenger business. It is
 // NOT evidence for directCreate and never changes the on-disk API or policy.
 const binding=manifest.http.find(h=>h.origin?.operationId==='directCreate')!
 const object=(properties:Record<string,unknown>)=>({type:'object',properties,required:Object.keys(properties),additionalProperties:false})
 const path='apis/test_contacts_batch.json',definition={schemaVersion:2,module:'messenger',uuid:binding.uuid,method:'POST',request:{header:[],query:[],body:['mode','params']},inputSchema:object({header:object({}),query:object({}),body:{oneOf:[object({mode:{const:'batch'},params:batch.inputSchema}),object({mode:{const:'scalar'},params:scalar.inputSchema})]}}),resultSchema:object({result:{oneOf:[batch.resultSchema,scalar.resultSchema]}}),blocks:[{uuid:'starter',nextBlock:'select'},{uuid:'select',type:'controller',functionName:'if_controller',inputs:{value:{template:'{{request.body.mode}}',processors:[{processor:'compare',param:{operator:'eq',value:'batch',type:'strict'}}]}},nodes:[{uuid:'select_yes',value:true,nextBlock:'batch'},{uuid:'select_no',value:false,nextBlock:'scalar'}]},...([['batch',batch],['scalar',scalar]]as const).map(([key,target])=>({uuid:key,functionName:'executeFragment',inputs:{fragmentUuid:target.uuid,params:Object.fromEntries(target.params.map((name:string)=>[name,{template:'{{request.body.params.'+name+'}}'}]))},outputs:['result'],nextBlock:null}))],responses:{batch:{result:{template:'{{blocks.batch.outputs.result}}'}},scalar:{result:{template:'{{blocks.scalar.outputs.result}}'}}}}
 const overlay:Record<string,string>={[path]:JSON.stringify(definition)},added=[{uuid:binding.uuid,module:'messenger',path,kind:'endpoint',sha256:assetDigest(JSON.stringify(definition))}]
 const actual=manifest.http.filter(h=>['groupCreate','visibilityRulePut'].includes(h.origin?.operationId??''));expect(actual).toHaveLength(2)
 operations=Object.fromEntries(actual.map(h=>[h.origin!.operationId,h.uuid]))
 const internal=manifest.internal!.filter(i=>['auth.browser.identity','auth.session.route','auth.session.identity','auth.native.route','auth.native.identity'].includes(i.name))
 const assets=new Map([...manifest.assets,...added].filter(a=>a.uuid).map(a=>[a.uuid!,a])),pending=[...Object.values(ids),...actual.map(h=>h.uuid),...internal.map(i=>i.fragmentUuid)],files:Record<string,string>={},closed:any[]=[];const seen=new Set<string>()
 function deps(value:unknown){if(!value||typeof value!=='object')return;for(const[k,v]of Object.entries(value)){if(k==='fragmentUuid'&&typeof v==='string')pending.push(v);else deps(v)}}
 while(pending.length){const id=pending.pop()!;if(seen.has(id))continue;seen.add(id);const asset=assets.get(id);if(!asset)throw Error('Missing real dependency '+id);const text=overlay[asset.path]??await readFile(resolve(root,asset.path),'utf8');files[asset.path]=text;closed.push({...asset,sha256:assetDigest(text)});deps(JSON.parse(text))}
 for(const asset of manifest.assets.filter(a=>a.kind==='contract')){const text=await readFile(resolve(root,asset.path),'utf8');files[asset.path]=text;closed.push({...asset,sha256:assetDigest(text)})}
 const http=[...actual,binding]
 files['manifest.json']=JSON.stringify({schemaVersion:1,application:'lark',releaseId:'contacts-batch-private-acceptance',status:'published',http,internal,assets:closed})
 return async(path:string)=>{if(!Object.hasOwn(files,path))throw Error('Unregistered test asset '+path);return files[path]!}
}
beforeAll(async()=>{
 db=await createLarkMysqlTestDatabase()
 for(const[k,v]of Object.entries({LARK_AUTH_LOOKUP_KEY_B64:lookup.toString('base64'),LARK_AUTH_CSRF_KEY_B64:csrf.toString('base64'),LARK_CONTACTS_RECEIPT_KEY_B64:randomBytes(32).toString('base64'),LARK_ORGANIZATION_CURSOR_KEY_B64:randomBytes(32).toString('base64'),LARK_ORGANIZATION_FIELD_KEY_B64:randomBytes(32).toString('base64'),LARK_MESSENGER_CURSOR_KEY_B64:randomBytes(32).toString('base64'),LARK_AUTH_NATIVE_AUTHORIZE_URL:'https://auth.test/authorize',LARK_AUTH_NATIVE_CLIENTS:JSON.stringify([{client_id:'host.ios',platform:'ios',redirect_uris:['https://native.test/callback']}])})){saved[k]=process.env[k];process.env[k]=v}
 saved.LARK_PUBLIC_ORIGINS=process.env.LARK_PUBLIC_ORIGINS
 const app=createLarkApplication({readAsset:await testRelease(),runtime:{limits:runtimeLimits,executeTransaction:(datasource,run,options)=>executeDatasourceTransaction(datasource,execute=>run(async<R extends Record<string,unknown>>(query:SQL)=>{const built=new MySqlDialect().sqlToQuery(query),entry={sql:built.sql,params:built.params};capture?.push(entry);const result=await execute<R>(query);if(observe)await observe(entry);return result}),options)}})
 await app.snapshot();const h3=createApp(),router=createRouter();router.use('/api/lark/:apiJsonUuid',app.handler);h3.use(router);server=createServer(toNodeListener(h3));await new Promise<void>((done,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',done)});base='http://127.0.0.1:'+(server.address()as{port:number}).port;process.env.LARK_PUBLIC_ORIGINS=base
},120_000)
beforeEach(()=>{caseTenants.clear();caseBrowsers.clear();capture=undefined;observe=undefined;runtimeLimits.maxSteps=300_000;runtimeLimits.timeoutMs=30_000})
afterAll(async()=>{if(server){server.closeAllConnections();await new Promise<void>(done=>server.close(()=>done()))}await db?.close();for(const[k,v]of Object.entries(saved))if(v===undefined)delete process.env[k];else process.env[k]=v})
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
 if(!tenant){const[t]=await db.admin`INSERT INTO feishu_admin.tenant(code,name) VALUES(${randomUUID()},'Contacts batch') RETURNING id`;tenant=String(t!.id)}
 const p=await member(tenant,name),browserSecret=randomBytes(32).toString('base64url'),secret=randomBytes(32).toString('base64url'),access='nat_'+randomBytes(32).toString('base64url')
 const[b]=await db.admin`INSERT INTO feishu_admin.browser_session(binding_hash,display_name,expires_at) VALUES(${createHash('sha256').update(browserSecret).digest('hex')},'Contacts batch browser',now()+interval '1 day') RETURNING id`
 const[s]=await db.admin`INSERT INTO feishu_admin.login_session(tenant_id,member_id,tenant_account_id,browser_session_id,token_hash,auth_method,expires_at,token_family_id,auth_version,auth_level,auth_time,absolute_expires_at,idle_expires_at) VALUES(${tenant},${p.member},${p.account},${b!.id},${createHash('sha256').update(secret).digest('hex')},'password',now()+interval '1 hour',${randomUUID()},1,'single',now(),now()+interval '1 day',now()+interval '1 hour') RETURNING id,public_id`
 const[d]=await db.admin`INSERT INTO feishu_admin.managed_device(tenant_id,member_id,device_key,platform) VALUES(${tenant},${p.member},${randomUUID()},'ios') RETURNING id`
 const[n]=await db.admin`INSERT INTO feishu_admin.login_session(tenant_id,member_id,tenant_account_id,device_id,client_kind,native_client_id,token_hash,auth_method,expires_at,token_family_id,auth_version,auth_level,auth_time,absolute_expires_at,idle_expires_at) VALUES(${tenant},${p.member},${p.account},${d!.id},'ios','host.ios',${randomUUID()},'password',now()+interval '1 hour',${randomUUID()},1,'single',now(),now()+interval '1 day',now()+interval '1 hour') RETURNING id,public_id`
 await db.admin`INSERT INTO feishu_admin.native_access_token(tenant_id,session_id,token_hash,auth_version,audience,expires_at) VALUES(${tenant},${n!.id},${createHmac('sha256',lookup).update('lark.auth.native.access.v1:'+access).digest('base64url')},1,'mokelay.workspace',now()+interval '5 minutes')`
 caseBrowsers.add(String(b!.id));return{...p,browser:String(b!.id),device:String(d!.id),session:String(s!.id),sessionPublic:String(s!.public_id),native:String(n!.id),nativePublic:String(n!.public_id),cookie:{cookie:'__Host-auth_browser='+browserSecret+'; __Host-auth_'+s!.public_id+'='+secret,'x-account-context':String(s!.public_id),'x-csrf-token':createHmac('sha256',csrf).update('lark.auth.csrf.v1:'+browserSecret).digest('base64url'),origin:base},bearer:{authorization:'Bearer '+access}}
}
type Person=Awaited<ReturnType<typeof person>>;type Member=Awaited<ReturnType<typeof member>>
const source=(m:Member)=>({tenant_id:m.tenant,member_id:m.member,tenant_public_id:m.tenantPublic,member_public_id:m.memberPublic})
const order=(values:Member[])=>[...values].sort((a,b)=>BigInt(a.member)<BigInt(b.member)?-1:1).map(source)
async function request(actor:Person,operation:string,input:Record<string,unknown>,native=false,extraHeaders:Record<string,string>={}){
 const uuid=ids[operation as keyof typeof ids]??operations[operation],path='/api/lark/'+uuid,submitted=operation==='batch'||operation==='scalar'?{mode:operation,params:input}:input
 const response=await fetch(base+path,{method:'POST',headers:{...(native?actor.bearer:actor.cookie),'content-type':'application/json','Idempotency-Key':randomUUID(),...extraHeaders},body:JSON.stringify(submitted)}),body=await response.json()
 recordLarkEvidence('http',{scope:'Private Contacts leaf harness except explicitly named existing operations',operationId:operation==='batch'||operation==='scalar'?'internal:'+operation:operation,request:{method:'POST',path,body:submitted},response:{status:response.status,body}})
 return{status:response.status,body:(operation==='batch'||operation==='scalar')&&body.ok?{...body,data:body.data.result}:body}
}
const batch=(a:Person,m:Member[],native=false)=>request(a,'batch',{member_ids:m.map(p=>p.memberPublic)},native)
function success(r:Awaited<ReturnType<typeof request>>){expect(r.status).toBe(200);expect(r.body,JSON.stringify(r.body)).toMatchObject({ok:true});return r.body.data}
function denied(r:Awaited<ReturnType<typeof request>>,codes:string|string[]='CONTACT_UNAVAILABLE'){expect(r.body).toMatchObject({ok:false});expect(Array.isArray(codes)?codes:[codes]).toContain(r.body.error.code);expect(r.body).not.toHaveProperty('data')}
const tables=['tenant','member','tenant_account','tenant_account_credential','login_session','native_access_token','managed_device','department','member_department','user_group','user_group_member','scope_set','scope_member','scope_department','scope_group','ct_directory_policy','ct_visibility_rule','ct_idempotency','audit_event','outbox_event']
async function snapshot(){const tenants=[...caseTenants],marks=tenants.map(()=>'?').join(',')||'NULL',rows:Record<string,Record<string,unknown>[]>={}
 for(const table of tables)rows[table]=await db.admin.unsafe('SELECT * FROM feishu_admin.'+table+' WHERE '+(table==='tenant'?'id':'tenant_id')+' IN ('+marks+') ORDER BY id',tenants)
 const owner='SELECT id FROM feishu_admin.msg_conversation WHERE owner_tenant_id IN ('+marks+')'
 rows.msg_conversation=await db.admin.unsafe('SELECT * FROM feishu_admin.msg_conversation WHERE owner_tenant_id IN ('+marks+') ORDER BY id',tenants)
 for(const table of ['msg_participant','msg_membership_epoch','msg_personal_state','msg_event','msg_group_origin'])rows[table]=await db.admin.unsafe('SELECT * FROM feishu_admin.'+table+' WHERE conversation_id IN ('+owner+') ORDER BY id',tenants)
 for(const table of ['msg_idempotency','msg_account_conversation','msg_account_sync_state'])rows[table]=await db.admin.unsafe('SELECT * FROM feishu_admin.'+table+' WHERE identity_tenant_id IN ('+marks+') ORDER BY id',tenants)
 rows.msg_audit=await db.admin.unsafe('SELECT * FROM feishu_admin.msg_audit WHERE tenant_id IN ('+marks+') ORDER BY id',tenants)
 if(caseBrowsers.size)rows.browser_session=await db.admin.unsafe('SELECT * FROM feishu_admin.browser_session WHERE id IN ('+[...caseBrowsers].map(()=>'?').join(',')+') ORDER BY id',[...caseBrowsers])
 return rows
}
const digest=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex')
afterEach(async()=>{if(db){const data=await snapshot();recordLarkEvidence('database',{scope:'Each case compares full relevant rows before hashing; no auth secrets emitted',tables:Object.fromEntries(Object.entries(data).map(([table,rows])=>[table,{count:rows.length,sha256:digest(rows)}]))})}})
async function noChange(run:()=>Promise<void>){const before=await snapshot();await run();expect(await snapshot()).toEqual(before)}
async function policy(a:Member,baseVisibility='all'){await db.admin`INSERT INTO feishu_admin.ct_directory_policy(public_id,tenant_id,base_visibility) VALUES(${randomUUID()},${a.tenant},${baseVisibility}) ON CONFLICT(tenant_id) DO UPDATE SET base_visibility=excluded.base_visibility`}
async function scope(a:Member,baseMode='selected'){const[s]=await db.admin`INSERT INTO feishu_admin.scope_set(tenant_id,name,base_mode) VALUES(${a.tenant},${randomUUID()},${baseMode}) RETURNING id,public_id`;return{id:String(s!.id),publicId:String(s!.public_id)}}
async function selector(a:Member,s:string,m:Member,effect='include'){await db.admin`INSERT INTO feishu_admin.scope_member(tenant_id,scope_id,target_id,effect) VALUES(${a.tenant},${s},${m.member},${effect}) ON CONFLICT(scope_id,target_id) DO UPDATE SET effect=excluded.effect`}
async function rule(a:Member,viewer:string,target:string,effect='allow'){const[r]=await db.admin`INSERT INTO feishu_admin.ct_visibility_rule(public_id,tenant_id,viewer_scope_id,target_scope_id,kind,effect) VALUES(${randomUUID()},${a.tenant},${viewer},${target},'visibility',${effect}) RETURNING id`;return String(r!.id)}
async function department(a:Member,parent:string|null=null){const[d]=await db.admin`INSERT INTO feishu_admin.department(tenant_id,code,name,parent_id) VALUES(${a.tenant},${randomUUID()},'Batch department',${parent}) RETURNING id`;return String(d!.id)}
async function assign(m:Member,d:string){await db.admin`INSERT INTO feishu_admin.member_department(tenant_id,member_id,department_id) VALUES(${m.tenant},${m.member},${d}) ON CONFLICT DO NOTHING`}
async function deptSelector(a:Member,s:string,d:string,effect='include',descendants=true){await db.admin`INSERT INTO feishu_admin.scope_department(tenant_id,scope_id,target_id,effect,include_descendants) VALUES(${a.tenant},${s},${d},${effect},${descendants}) ON CONFLICT(scope_id,target_id) DO UPDATE SET effect=excluded.effect,include_descendants=excluded.include_descendants`}
async function group(a:Member,members:Member[],version=1,status='active'){const[g]=await db.admin`INSERT INTO feishu_admin.user_group(tenant_id,name,kind,rule_ast,computed_version,status) VALUES(${a.tenant},${randomUUID()},'dynamic','{}',${version},${status}) RETURNING id`;for(const m of members)await db.admin`INSERT INTO feishu_admin.user_group_member(tenant_id,group_id,member_id,origin,computed_version) VALUES(${a.tenant},${g!.id},${m.member},'rule',${version})`;return String(g!.id)}
async function groupSelector(a:Member,s:string,g:string,effect='include'){await db.admin`INSERT INTO feishu_admin.scope_group(tenant_id,scope_id,target_id,effect) VALUES(${a.tenant},${s},${g},${effect})`}
async function equivalent(a:Person,m:Member,visible:boolean){await noChange(async()=>{const single=await request(a,'scalar',{target:{tenant_id:m.tenantPublic,member_id:m.memberPublic}}),many=await batch(a,[m]);if(visible){expect(success(single)).toEqual({tenant_id:a.tenant,member_id:m.member});expect(success(many)).toEqual({sources:[source(m)]})}else{denied(single);denied(many)}})}

it('CT-BATCH-001: 1000 valid targets preserve exact bigint identities and ascending order without writes',async()=>{
 const a=await person(),start=9007199254740993n,targets:Member[]=[]
 for(let offset=0;offset<1000;offset+=200){const rows=Array.from({length:200},(_,i)=>({id:(start+BigInt(offset+i)).toString(),publicId:randomUUID(),name:'Int64 target '+(offset+i)}))
  await db.admin.unsafe("INSERT INTO feishu_admin.member(id,tenant_id,public_id,display_name,account_status) VALUES "+rows.map(()=>"(?,?,?,?,'active')").join(','),rows.flatMap(x=>[x.id,a.tenant,x.publicId,x.name]))
  await db.admin.unsafe("INSERT INTO feishu_admin.tenant_account(tenant_id,member_id,status) VALUES "+rows.map(()=>"(?,?,'active')").join(','),rows.flatMap(x=>[a.tenant,x.id]))
  const accounts=await db.admin.unsafe('SELECT id,member_id FROM feishu_admin.tenant_account WHERE tenant_id=? AND member_id IN ('+rows.map(()=>'?').join(',')+')',[a.tenant,...rows.map(x=>x.id)])
  for(const row of rows)targets.push({tenant:a.tenant,tenantPublic:a.tenantPublic,member:row.id,memberPublic:row.publicId,name:row.name,account:String(accounts.find(x=>String(x.member_id)===row.id)!.id)})
 }
 await noChange(async()=>{const result=success(await batch(a,[...targets].reverse()));expect(result).toEqual({sources:order(targets)});expect(result.sources).toHaveLength(1000);expect(result.sources.at(-1).member_id).toBe((start+999n).toString())})
 const rows=await db.admin`SELECT m.id,m.public_id,t.public_id AS tenant_public_id FROM feishu_admin.member m JOIN feishu_admin.tenant t ON t.id=m.tenant_id WHERE m.tenant_id=${a.tenant} AND m.id>=${start.toString()} ORDER BY m.id`
 expect(rows).toHaveLength(1000);expect(rows.map(x=>({tenant_id:a.tenant,member_id:String(x.id),tenant_public_id:x.tenant_public_id,member_public_id:x.public_id}))).toEqual(order(targets))
},120_000)
it('CT-BATCH-002: any missing, foreign, inactive, departed or deleted target rejects the entire batch',async()=>{
 const a=await person(),b=await member(a.tenant),other=await person(),good=await member(a.tenant)
 for(const ids of [[good.memberPublic,'missing'],[good.memberPublic,other.memberPublic]])await noChange(async()=>denied(await request(a,'batch',{member_ids:ids})))
 for(const status of ['pending','frozen','disabled']){await db.admin`UPDATE feishu_admin.member SET account_status=${status} WHERE id=${b.member}`;await noChange(async()=>denied(await batch(a,[good,b])))}
 await db.admin`UPDATE feishu_admin.member SET account_status='active',employment_status='departed',departed_at=now() WHERE id=${b.member}`;await noChange(async()=>denied(await batch(a,[good,b])))
 await db.admin`UPDATE feishu_admin.member SET employment_status='active',departed_at=NULL,deleted_at=now() WHERE id=${b.member}`;await noChange(async()=>denied(await batch(a,[good,b])))
 await db.admin`UPDATE feishu_admin.member SET deleted_at=NULL WHERE id=${b.member}`;await noChange(async()=>expect(success(await batch(a,[good,b]))).toEqual({sources:order([good,b])}))
})
it('CT-BATCH-003: target account must exist and be active, including a last invalid target',async()=>{
 const a=await person(),b=await member(a.tenant),good=await member(a.tenant)
 for(const status of ['pending','locked','closed']){await db.admin`UPDATE feishu_admin.tenant_account SET status=${status},closed_at=CASE WHEN ${status}='closed' THEN now() ELSE NULL END WHERE id=${b.account}`;await noChange(async()=>denied(await batch(a,[good,b])))}
 await db.admin`DELETE FROM feishu_admin.tenant_account_credential WHERE tenant_account_id=${b.account}`;await db.admin`DELETE FROM feishu_admin.tenant_account WHERE id=${b.account}`
 await noChange(async()=>denied(await batch(a,[good,b])))
 await db.admin`INSERT INTO feishu_admin.tenant_account(id,tenant_id,member_id,status) VALUES(${b.account},${a.tenant},${b.member},'active')`
 await noChange(async()=>expect(success(await batch(a,[b,good]))).toEqual({sources:order([b,good])}))
})
it('CT-BATCH-004: real Cookie/Bearer sessions, tenant and auth epochs cannot be forged or reused after revocation',async()=>{
 const a=await person(),b=await member(a.tenant);for(const native of [false,true])await noChange(async()=>expect(success(await batch(a,[a,b],native))).toEqual({sources:order([a,b])}))
 const otherSession=await person(a.tenant);await noChange(async()=>denied(await request(a,'batch',{member_ids:[b.memberPublic]},false,{'x-account-context':otherSession.sessionPublic}),'SESSION_REVOKED'))
 await db.admin`UPDATE feishu_admin.login_session SET revoked_at=now() WHERE id=${a.native}`;await noChange(async()=>denied(await batch(a,[b],true),'SESSION_REVOKED'));await db.admin`UPDATE feishu_admin.login_session SET revoked_at=NULL WHERE id=${a.native}`
 for(const forged of [{tenant_id:'1'},{actor:{tenantId:a.tenant}},{plan:{base:'all'}},{accountId:a.account}])await noChange(async()=>denied(await request(a,'batch',{member_ids:[b.memberPublic],...forged}),'VALIDATION_FAILED'))
 await db.admin`UPDATE feishu_admin.login_session SET revoked_at=now() WHERE id=${a.session}`;await noChange(async()=>denied(await batch(a,[b]),'SESSION_REVOKED'))
 await db.admin`UPDATE feishu_admin.login_session SET revoked_at=NULL,expires_at=now()-interval '1 minute' WHERE id=${a.session}`;await noChange(async()=>denied(await batch(a,[b]),'SESSION_REVOKED'))
 await db.admin`UPDATE feishu_admin.login_session SET expires_at=now()+interval '1 hour' WHERE id=${a.session}`
 await db.admin`UPDATE feishu_admin.tenant_account SET auth_version=auth_version+1 WHERE id=${a.account}`;for(const native of[false,true])await noChange(async()=>denied(await batch(a,[b],native),'SESSION_REVOKED'))
 await db.admin`UPDATE feishu_admin.tenant_account SET auth_version=1 WHERE id=${a.account}`;await db.admin`UPDATE feishu_admin.tenant SET status='suspended' WHERE id=${a.tenant}`
 await noChange(async()=>denied(await batch(a,[b]),'SESSION_REVOKED'))
})
it('CT-BATCH-005: all, self and department bases match scalar visibility and retain self bypass',async()=>{
 const a=await person(),same=await member(a.tenant),descendant=await member(a.tenant),sibling=await member(a.tenant),parent=await department(a),child=await department(a,parent),peer=await department(a)
 await assign(a,parent);await assign(same,parent);await assign(descendant,child);await assign(sibling,peer)
 await policy(a,'all');for(const m of [a,same,descendant,sibling])await equivalent(a,m,true)
 await policy(a,'self');await equivalent(a,a,true);for(const m of [same,descendant,sibling])await equivalent(a,m,false)
 await policy(a,'department');await equivalent(a,same,true);await equivalent(a,descendant,true);await equivalent(a,sibling,false)
 // Actor's direct department remains authoritative, not any ancestor of actor.
 await db.admin`DELETE FROM feishu_admin.member_department WHERE member_id=${a.member}`;await assign(a,child);await equivalent(a,same,false);await equivalent(a,descendant,true)
 // Keep the actor Auth-policy ancestry valid while corrupting only target ancestry.
 await db.admin`DELETE FROM feishu_admin.member_department WHERE member_id=${a.member}`;await assign(a,peer)
 await db.admin`UPDATE feishu_admin.department SET status='archived' WHERE id=${parent}`
 await noChange(async()=>denied(await batch(a,[descendant]),'POLICY_UNAVAILABLE'))
 await equivalent(a,a,true)
})
it('CT-BATCH-006: viewer scopes use exact members, groups, departments and do not evaluate unmatched target scopes',async()=>{
 const a=await person(),b=await member(a.tenant),viewer=await scope(a),target=await scope(a,'all');await policy(a,'self');const rid=await rule(a,viewer.id,target.id)
 await equivalent(a,b,false);await selector(a,viewer.id,a);await equivalent(a,b,true)
 await selector(a,viewer.id,a,'exclude');await equivalent(a,b,false)
 await db.admin`DELETE FROM feishu_admin.scope_member WHERE scope_id=${viewer.id}`;const groupId=await group(a,[a]);await groupSelector(a,viewer.id,groupId);await equivalent(a,b,true)
 await db.admin`UPDATE feishu_admin.user_group SET status='disabled' WHERE id=${groupId}`;await equivalent(a,b,false)
 await db.admin`DELETE FROM feishu_admin.scope_group WHERE scope_id=${viewer.id}`;const dep=await department(a);await assign(a,dep);await deptSelector(a,viewer.id,dep);await equivalent(a,b,true)
 await db.admin`UPDATE feishu_admin.scope_set SET base_mode='none' WHERE id=${viewer.id}`;await db.admin`DELETE FROM feishu_admin.scope_department WHERE scope_id=${viewer.id}`
 // A malformed target domain is deliberately irrelevant if the viewer misses.
 await db.admin`UPDATE feishu_admin.scope_set SET domain='room' WHERE id=${target.id}`;await noChange(async()=>denied(await batch(a,[b])))
 expect((await db.admin`SELECT id FROM feishu_admin.ct_visibility_rule WHERE id=${rid}`).length).toBe(1)
})
it('CT-BATCH-007: target exclusions and any matching deny override base all and allow without partial output',async()=>{
 const a=await person(),good=await member(a.tenant),bad=await member(a.tenant),viewer=await scope(a,'all'),allowed=await scope(a,'all'),deniedScope=await scope(a)
 await policy(a,'all');await rule(a,viewer.id,allowed.id);await selector(a,deniedScope.id,bad);await rule(a,viewer.id,deniedScope.id,'deny')
 await equivalent(a,good,true);await equivalent(a,bad,false);await noChange(async()=>denied(await batch(a,[good,bad])))
 await selector(a,deniedScope.id,a);await equivalent(a,a,true)
 await db.admin`DELETE FROM feishu_admin.ct_visibility_rule WHERE target_scope_id=${deniedScope.id}`;await policy(a,'self');await selector(a,allowed.id,bad,'exclude');await equivalent(a,bad,false)
 const many=await bulkMembers(a.tenant,999);await noChange(async()=>denied(await batch(a,[...many,bad])))
},120_000)
it('CT-BATCH-008: group scopes use current computed epoch, disable safely and reject recomputation',async()=>{
 const a=await person(),b=await member(a.tenant),viewer=await scope(a,'all'),target=await scope(a),g=await group(a,[b],1)
 await policy(a,'self');await groupSelector(a,target.id,g);await rule(a,viewer.id,target.id);await equivalent(a,b,true)
 await db.admin`UPDATE feishu_admin.user_group SET computed_version=2 WHERE id=${g}`;await equivalent(a,b,false)
 await db.admin`UPDATE feishu_admin.user_group_member SET computed_version=2 WHERE group_id=${g}`;await equivalent(a,b,true)
 await db.admin`UPDATE feishu_admin.user_group SET status='disabled' WHERE id=${g}`;await equivalent(a,b,false)
 await db.admin`UPDATE feishu_admin.user_group SET status='recomputing' WHERE id=${g}`;await noChange(async()=>denied(await batch(a,[b]),'POLICY_UNAVAILABLE'))
})
it('CT-BATCH-009: descendant scopes, multiple departments, invalid ancestors and cycles fail with exact semantics',async()=>{
 const a=await person(),b=await member(a.tenant),c=await member(a.tenant),parent=await department(a),child=await department(a,parent),other=await department(a),viewer=await scope(a,'all'),target=await scope(a)
 await assign(b,child);await assign(b,other);await assign(c,parent);await policy(a,'self');await rule(a,viewer.id,target.id);await deptSelector(a,target.id,parent,'include',false)
 await equivalent(a,b,false);await equivalent(a,c,true);await deptSelector(a,target.id,parent,'include',true);await equivalent(a,b,true)
 await deptSelector(a,target.id,other,'exclude',false);await equivalent(a,b,false)
 await db.admin`DELETE FROM feishu_admin.scope_department WHERE scope_id=${target.id} AND target_id=${other}`
 await db.admin`UPDATE feishu_admin.department SET deleted_at=now() WHERE id=${parent}`;await noChange(async()=>denied(await batch(a,[b]),'POLICY_UNAVAILABLE'))
 await db.admin`UPDATE feishu_admin.department SET deleted_at=NULL,parent_id=${child} WHERE id=${parent}`;await noChange(async()=>denied(await batch(a,[b]),'BLOCK_INVALID_CONDITIONS'))
})
it('CT-BATCH-010: collection and policy budgets reject overflow rather than truncating results',async()=>{
 const a=await person(),b=await member(a.tenant)
 for(const member_ids of [[],[b.memberPublic,b.memberPublic],Array.from({length:1001},()=>randomUUID())])await noChange(async()=>denied(await request(a,'batch',{member_ids}),'VALIDATION_FAILED'))
 const viewer=await scope(a,'all'),target=await scope(a,'all')
 for(let i=0;i<101;i++){const v=await scope(a,'all');await rule(a,v.id,target.id)}
 await noChange(async()=>denied(await batch(a,[b]),'POLICY_UNAVAILABLE'));await db.admin`DELETE FROM feishu_admin.ct_visibility_rule WHERE tenant_id=${a.tenant}`
 await rule(a,viewer.id,target.id)
 for(let i=0;i<101;i++){const g=await group(a,[]);await groupSelector(a,target.id,g)}
 await noChange(async()=>denied(await batch(a,[b]),'POLICY_UNAVAILABLE'));await db.admin`DELETE FROM feishu_admin.scope_group WHERE scope_id=${target.id}`
 for(let i=0;i<101;i++)await deptSelector(a,target.id,await department(a))
 await noChange(async()=>denied(await batch(a,[b]),'POLICY_UNAVAILABLE'))
 runtimeLimits.maxSteps=1;try{await noChange(async()=>denied(await batch(a,[b]),'RUNTIME_LIMIT_EXCEEDED'))}finally{runtimeLimits.maxSteps=300_000}
 // Advance only the host clock after its real context is created; MySQL clock
 // and timeout budget remain unchanged, avoiding a 30-second blocking test.
 const realNow=Date.now.bind(Date);let clockOffset=0;const clock=vi.spyOn(Date,'now').mockImplementation(()=>realNow()+clockOffset)
 observe=async()=>{clockOffset=31_000};try{await noChange(async()=>denied(await batch(a,[b]),'RUNTIME_DEADLINE_EXCEEDED'))}finally{observe=undefined;clock.mockRestore()}
 // The 1000 success boundary is exercised by CT-BATCH-001, with every row checked.
},120_000)
function deferred(){let resolve!:()=>void;const promise=new Promise<void>(done=>{resolve=done});return{promise,resolve}}
async function tenantWait(){const deadline=performance.now()+5000;let rows:Record<string,unknown>[]=[]
 do{rows=await db.admin`SELECT requested.OBJECT_NAME AS table_name,requested.LOCK_MODE AS mode FROM performance_schema.data_lock_waits w JOIN performance_schema.data_locks requested ON requested.ENGINE_LOCK_ID=w.REQUESTING_ENGINE_LOCK_ID WHERE requested.OBJECT_SCHEMA='lark' AND requested.OBJECT_NAME='tenant'`;if(rows.length)break;await delay(10)}while(performance.now()<deadline)
 expect(rows.length,'Expected an actual tenant row lock wait').toBeGreaterThan(0);recordLarkEvidence('database',{scope:'Observed MySQL tenant lock wait, no fixed-sleep ordering assumption',rows})
}
async function asAdministrator(a:Person){const s=await scope(a,'all'),[role]=await db.admin`INSERT INTO feishu_admin.admin_role(tenant_id,code,name) VALUES(${a.tenant},${randomUUID()},'Batch policy admin') RETURNING id`
 await db.admin`INSERT INTO feishu_admin.admin_role_grant(tenant_id,role_id,permission_id,scope_id) SELECT ${a.tenant},${role!.id},id,${s.id} FROM feishu_admin.permission WHERE code='contacts.policy.manage'`
 await db.admin`INSERT INTO feishu_admin.admin_assignment(tenant_id,role_id,member_id) VALUES(${a.tenant},${role!.id},${a.member})`
 await db.admin`INSERT INTO feishu_admin.tenant_owner(tenant_id,member_id) VALUES(${a.tenant},${a.member}) ON CONFLICT DO NOTHING`
 await db.admin`INSERT INTO feishu_admin.tenant_account_credential(tenant_id,tenant_account_id,kind,credential_key,status,secret_ref,enabled_at) VALUES(${a.tenant},${a.account},'totp',${randomUUID()},'enabled','vault://fixture/already-proven-factor',now())`
 await db.admin`UPDATE feishu_admin.tenant_account SET mfa_enabled=true,recovery_codes_acknowledged_at=now() WHERE id=${a.account}`
 await db.admin`UPDATE feishu_admin.login_session SET auth_method='password+totp',auth_level='admin_mfa',mfa_at=now() WHERE id=${a.session}`
 // This is an already authenticated session fixture, not an MFA issuance claim.
 // Real Auth session_policy checks current factors, grant and auth epoch.
}
it('CT-BATCH-011: a real policy API and owning-row mutations wait for the batch tenant lock then revoke the next read',async()=>{
 const a=await person(),b=await member(a.tenant),admin=await person(a.tenant),viewer=await scope(a,'all'),target=await scope(a)
 await selector(a,target.id,b);await asAdministrator(admin)
 const started=deferred(),resume=deferred();let once=false
 observe=async entry=>{if(!once&&/from\s+(?:`?\w+`?\.)?`?ct_visibility_rule`?/i.test(entry.sql)){once=true;started.resolve();await resume.promise}}
 const reading=batch(a,[b]);await Promise.race([started.promise,reading.then(result=>{throw Error('Batch ended before lock barrier: '+JSON.stringify(result))})])
 const rulePublic=randomUUID(),changing=request(admin,'visibilityRulePut',{rule_id:rulePublic,viewer_scope_id:viewer.publicId,target_scope_id:target.publicId,kind:'visibility',effect:'deny',expected_version:0})
 try{await tenantWait()}finally{observe=undefined;resume.resolve()}
 expect(success(await reading)).toEqual({sources:[source(b)]});const changed=success(await changing);expect(changed).toMatchObject({id:rulePublic,effect:'deny'})
 const[r]=await db.admin`SELECT tenant_id,effect,target_scope_id FROM feishu_admin.ct_visibility_rule WHERE public_id=${rulePublic}`;expect(r).toEqual({tenant_id:a.tenant,effect:'deny',target_scope_id:target.id})
 await noChange(async()=>denied(await batch(a,[b])))
 await db.admin`DELETE FROM feishu_admin.ct_visibility_rule WHERE public_id=${rulePublic}`
 for(const kind of ['tenant','member','account','scope']as const){
  if(kind==='scope'){await policy(a,'self');await rule(a,viewer.id,target.id);await db.admin`UPDATE feishu_admin.scope_set SET base_mode='all' WHERE id=${target.id}`}
  const reached=deferred(),go=deferred();let held=false
  observe=async entry=>{if(!held&&/from\s+(?:`?\w+`?\.)?`?ct_visibility_rule`?/i.test(entry.sql)){held=true;reached.resolve();await go.promise}}
  const current=batch(a,[b]);await Promise.race([reached.promise,current.then(result=>{throw Error('Batch ended before lock barrier: '+JSON.stringify(result))})])
  // Direct administration is a controlled concurrent fixture, not another API
  // acceptance claim. It follows the same mandatory tenant UPDATE lock order.
  const writer=db.admin.begin(async tx=>{await tx`SELECT id FROM feishu_admin.tenant WHERE id=${a.tenant} FOR UPDATE`
   if(kind==='tenant')await tx`UPDATE feishu_admin.tenant SET status='suspended' WHERE id=${a.tenant}`
   if(kind==='member')await tx`UPDATE feishu_admin.member SET employment_status='departed',departed_at=now() WHERE id=${b.member}`
   if(kind==='account')await tx`UPDATE feishu_admin.tenant_account SET status='locked' WHERE id=${b.account}`
   if(kind==='scope')await tx`UPDATE feishu_admin.scope_set SET base_mode='none' WHERE id=${target.id}`
  })
  try{await tenantWait()}finally{observe=undefined;go.resolve()}
  expect(success(await current)).toEqual({sources:[source(b)]});await writer
  await noChange(async()=>denied(await batch(a,[b]),kind==='tenant'?'SESSION_REVOKED':'CONTACT_UNAVAILABLE'))
  await db.admin`UPDATE feishu_admin.tenant SET status='active' WHERE id=${a.tenant}`;await db.admin`UPDATE feishu_admin.member SET employment_status='active',departed_at=NULL WHERE id=${b.member}`;await db.admin`UPDATE feishu_admin.tenant_account SET status='active' WHERE id=${b.account}`
 }
},90_000)
it('CT-BATCH-012: current policy and tenant facts are never reused across roles, identities or requests',async()=>{
 const a=await person(),b=await member(a.tenant),other=await person(),peer=await member(other.tenant)
 await policy(a,'all');await policy(other,'self')
 for(let i=0;i<2;i++){await noChange(async()=>expect(success(await batch(a,[b],i===1))).toEqual({sources:[source(b)]}));await noChange(async()=>denied(await batch(other,[peer],i===1)))}
 await policy(a,'self');await policy(other,'all')
 await noChange(async()=>denied(await batch(a,[b])));await noChange(async()=>expect(success(await batch(other,[peer]))).toEqual({sources:[source(peer)]}))
 await noChange(async()=>denied(await request(a,'batch',{member_ids:[b.memberPublic],plan:{base:'all'},identity:{tenantId:other.tenant,memberId:other.member}}),'VALIDATION_FAILED'))
})
it('CT-BATCH-013: repeated target scopes load once per batch and viewer work does not grow with member count',async()=>{
 const a=await person(),targets=await bulkMembers(a.tenant,50),viewer1=await scope(a,'all'),viewer2=await scope(a,'all'),target=await scope(a,'all')
 await policy(a,'self');await rule(a,viewer1.id,target.id);await rule(a,viewer2.id,target.id)
 const before=await snapshot(),timings=[]
 for(const members of [[targets[0]!],targets]){capture=[];const t=performance.now();expect(success(await batch(a,members))).toEqual({sources:order(members)});const traces=capture;capture=undefined
  const table=(name:string)=>traces.filter(q=>new RegExp('from\\s+(?:`?\\w+`?\\.)?`?'+name+'`?','i').test(q.sql))
  const policyQueries=table('ct_directory_policy').length,ruleQueries=table('ct_visibility_rule').length
  // page() intentionally uses one count + one data SELECT; compare N=1 and N=50.
  const targetScopeReads=table('scope_set').filter(q=>q.params.some(p=>String(p)===target.id)).length
  timings.push({members:members.length,policyQueries,ruleQueries,targetScopeReads,totalQueries:traces.length,elapsedMs:Math.round(performance.now()-t)})
 }
 expect(timings[0]!.policyQueries).toBeGreaterThan(0);expect(timings[1]!.policyQueries).toBe(timings[0]!.policyQueries);expect(timings[1]!.ruleQueries).toBe(timings[0]!.ruleQueries)
 expect(timings.map(x=>x.targetScopeReads)).toEqual([1,1]);expect(await snapshot()).toEqual(before)
 recordLarkEvidence('database',{scope:'Measured only this internal batch: common scope/query counts, no whole-suite speed claim',timings})
},60_000)
it('CT-BATCH-014: real 5000-member group creation runs five batches and a final-batch denial rolls back all domain data',async()=>{
 const a=await person(),members=await bulkMembers(a.tenant,4999)
 await db.admin`INSERT INTO feishu_admin.msg_policy(public_id,tenant_id,edit_window_seconds,recall_window_seconds,group_limit) VALUES(${randomUUID()},${a.tenant},86400,86400,5000)`
 const last=members.at(-1)!;await db.admin`UPDATE feishu_admin.tenant_account SET status='locked' WHERE id=${last.account}`
 const input={name:'Complete Contacts batches',member_ids:members.map(m=>({tenant_id:m.tenantPublic,member_id:m.memberPublic}))}
 await noChange(async()=>denied(await request(a,'groupCreate',input),'CONTACT_UNAVAILABLE'))
 await db.admin`UPDATE feishu_admin.tenant_account SET status='active' WHERE id=${last.account}`
 const before=await snapshot(),result=success(await request(a,'groupCreate',input)),[conversation]=await db.admin`SELECT id,owner_tenant_id,owner_member_id,active_member_count FROM feishu_admin.msg_conversation WHERE public_id=${result.id}`
 expect(conversation).toMatchObject({owner_tenant_id:a.tenant,owner_member_id:a.member,active_member_count:'5000'})
 const actual=await db.admin`SELECT identity_tenant_id,member_id,role,membership_version FROM feishu_admin.msg_participant WHERE conversation_id=${conversation!.id} ORDER BY member_id`
 expect(actual).toHaveLength(5000);expect(actual.map(x=>({tenant_id:x.identity_tenant_id,member_id:x.member_id}))).toEqual(order([a,...members]).map(x=>({tenant_id:x.tenant_id,member_id:x.member_id})))
 expect(actual.filter(x=>x.role==='owner')).toEqual([{identity_tenant_id:a.tenant,member_id:a.member,role:'owner',membership_version:'1'}])
 const after=await snapshot();for(const name of ['msg_participant','msg_membership_epoch','msg_personal_state','msg_account_conversation'])expect(after[name]!.length-before[name]!.length).toBe(5000)
 expect(after.msg_idempotency!.length-before.msg_idempotency!.length).toBe(1);expect(after.msg_audit!.length-before.msg_audit!.length).toBe(1)
 expect(after.msg_event!.length-before.msg_event!.length).toBe(5000)
 recordLarkEvidence('database',{scope:'Actual groupCreate integration; all5000 identities/epochs/projections checked, failed final batch left unchanged rows',conversationPublicId:result.id,participants:5000,callerBatchSize:1000,batches:5})
},180_000)

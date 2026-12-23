import { execFile,type ChildProcess } from 'node:child_process'
import { createHash,createHmac,randomBytes,randomUUID } from 'node:crypto'
import { mkdtemp,readFile,writeFile,rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join,resolve } from 'node:path'
import { promisify } from 'node:util'
import { beforeAll,afterAll,beforeEach,afterEach,it,expect } from 'vitest'
import { checkJsonContract } from 'mokelay-server-core/utils/json-contract'
import { createLarkMysqlTestDatabase } from '../helpers/lark-mysql'
import { startLarkWeb,stopLarkProcess } from '../helpers/lark-process'
import { recordLarkEvidence,assertLarkApiData } from '../helpers/lark-evidence'

// Pending acceptance source. Run only with promoted Git DSL, host wiring and
// regenerated docs already in the Node artifact. No candidate loader, source
// override, injected credentials/capabilities or production fault backdoor.
// One complete MySQL fixture and one packaged Web serve this entire file;
// every scenario creates isolated tenants. Source suite MSG-M1-011 remains
// mandatory for the pre-commit retry injection that is not available here.
// Source MSG-M1-014/015 additionally retain exact SQL lock-order tracing;
// packaged requests do not claim to provide that in-process instrumentation.
// Source MSG-M1-016..019 retain controlled RR view, late-commit, overflow and
// post-commit revocation counterexamples; all complete source cases remain mandatory.
const docs=resolve(process.env.LARK_SPEC_ROOT??'../../../mokelay-lark-workspace','design/messenger/tech-doc/api')
const messengerM1Ids={contextGet:'25e9ae27-2f3c-50e8-b4fe-b97b9cc4146f',conversationGet:'77c98922-736d-5fd0-9e61-d0cf0c78fc1c',conversationList:'1e42df4b-2e7c-51c9-ab7b-a051970324c2',memberCandidates:'c8fc9257-e590-5d88-a9cd-e25928a30203',externalCandidates:'b709ff91-0f36-59ee-bad7-358c6b8d8a97',directCreate:'a0079d85-6579-599a-94c2-c5621207d59d',groupCreate:'b57a5d4d-2962-59b8-a8d2-ed2fe94784c3'}as const
type MessengerM1Operation=keyof typeof messengerM1Ids
const contractNames:Record<MessengerM1Operation,string>={contextGet:'context-get',conversationGet:'conversation-get',conversationList:'conversation-list',memberCandidates:'member-candidates',externalCandidates:'external-candidates',directCreate:'direct-create',groupCreate:'group-create'}
const lookup=randomBytes(32),csrf=randomBytes(32),cursorKey=randomBytes(32),caseTenants=new Set<string>()
const schemas:Partial<Record<MessengerM1Operation,unknown>>={}
let db:Awaited<ReturnType<typeof createLarkMysqlTestDatabase>>,child:ChildProcess|undefined,base:string,directory:string,env:NodeJS.ProcessEnv,manifest:any,spec:any,docHashes:Record<string,string>
const hash=(bytes:Buffer|string)=>createHash('sha256').update(bytes).digest('hex')
beforeEach(()=>caseTenants.clear())
beforeAll(async()=>{
 const manifestBytes=await readFile('server/assets/lark/manifest.json'),specBytes=await readFile(join(docs,'openapi.json')),callsBytes=await readFile(join(docs,'dsl-calls.sh'))
 manifest=JSON.parse(manifestBytes.toString());spec=JSON.parse(specBytes.toString())
 docHashes={openapiSha256:hash(specBytes),callsSha256:hash(callsBytes),releaseSha256:hash(manifestBytes),artifactEntrypointSha256:hash(await readFile('.output/server/index.mjs'))}
 for(const[operation,id]of Object.entries(messengerM1Ids)){
  const method=['directCreate','groupCreate'].includes(operation)?'POST':'GET',path='/api/lark/'+id,entry=manifest.http.find((e:any)=>e.uuid===id)
  expect(entry,'published '+operation).toMatchObject({module:'messenger',method,path,auth:'session',transport:'json',credentialKinds:['cookie','bearer'],origin:{operationId:operation}})
  expect(spec.paths[path]?.[method.toLowerCase()]?.operationId).toBe(operation)
  expect(spec.paths[path]?.[method.toLowerCase()]?.['x-mokelay-error-map']).toEqual(entry.errorMap)
  const contractPath='contracts/messenger/m1-'+contractNames[operation as MessengerM1Operation]+'.response.json',bytes=await readFile(join('server/assets/lark',contractPath))
  expect(manifest.assets.find((a:any)=>a.path===contractPath),'registered owner contract '+operation).toMatchObject({kind:'contract',sha256:hash(bytes)})
  schemas[operation as MessengerM1Operation]=JSON.parse(bytes.toString())
 }
 expect(callsBytes.toString()).toContain('LARK_REQUEST_FILE')
 db=await createLarkMysqlTestDatabase();directory=await mkdtemp(join(tmpdir(),'lark-messenger-m1-artifact-'))
 const nativeEntry=manifest.http.find((e:any)=>e.origin.operationId==='NATIVE_AUTH_AUTHORIZE')
 env={...process.env,LARK_AUTH_LOOKUP_KEY_B64:lookup.toString('base64'),LARK_AUTH_CSRF_KEY_B64:csrf.toString('base64'),LARK_ORGANIZATION_CURSOR_KEY_B64:randomBytes(32).toString('base64'),LARK_ORGANIZATION_FIELD_KEY_B64:randomBytes(32).toString('base64'),LARK_MESSENGER_CURSOR_KEY_B64:cursorKey.toString('base64'),LARK_AUTH_NATIVE_AUTHORIZE_URL:'https://auth.example.test'+nativeEntry.path,LARK_AUTH_NATIVE_CLIENTS:JSON.stringify([{client_id:'host.ios',platform:'ios',redirect_uris:['https://native.test/callback']}])}
 delete env.LARK_ASSET_DIR;delete env.LARK_M1_CANDIDATE_ROOT
 const started=await startLarkWeb(env);child=started.child;base=started.base
 recordLarkEvidence('documentation',{scope:'M1 packaged Web, one complete MySQL instance; setup evidence only',startupMs:started.startupMs,releaseId:manifest.releaseId,...docHashes})
},120000)
afterAll(async()=>{if(child)await stopLarkProcess(child);await db?.close();if(directory)await rm(directory,{recursive:true,force:true})})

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
 accountEvents:['msg_account_event','identity_tenant_id,member_id,discovery_seq,source_event_id,conversation_public_id,membership_version,kind','identity_tenant_id IN ('+marks+')'],
 sync:['msg_account_sync_state','identity_tenant_id,member_id,next_discovery_seq','identity_tenant_id IN ('+marks+')'],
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

async function request(actor:Person,operation:MessengerM1Operation,value:Record<string,unknown>={},options:{native?:boolean,key?:string,csrf?:string,origin?:string,timeoutMs?:number}={}){
 const method=['directCreate','groupCreate'].includes(operation)?'POST':'GET',path='/api/lark/'+messengerM1Ids[operation],key=options.key??randomUUID()
 const requestFile=join(directory,randomUUID()+'.json'),headersFile=join(directory,randomUUID()+'.headers')
 const commandEnv:NodeJS.ProcessEnv={...env,LARK_BASE_URL:base,LARK_AUTH_MODE:options.native?'bearer':'cookie',LARK_IDEMPOTENCY_KEY:key,LARK_RESPONSE_HEADERS:headersFile}
 // Never inherit a caller's body/credential/query selector. In particular a
 // 5000-member body goes through a private file, not exec's environment/argv.
 for(const name of Object.keys(commandEnv))if(name.startsWith('LARK_QUERY_')||['LARK_REQUEST_FILE','LARK_REQUEST_JSON','LARK_NATIVE_ACCESS_TOKEN','LARK_BROWSER_COOKIE','LARK_ACCOUNT_COOKIE','LARK_X_ACCOUNT_CONTEXT','LARK_CSRF_TOKEN','LARK_ORIGIN'].includes(name))delete commandEnv[name]
 if(options.native)commandEnv.LARK_NATIVE_ACCESS_TOKEN=actor.bearer.authorization.slice('Bearer '.length)
 else{
  const cookies=actor.cookie.cookie.split('; ');commandEnv.LARK_BROWSER_COOKIE=cookies[0];commandEnv.LARK_ACCOUNT_COOKIE=cookies[1];commandEnv.LARK_X_ACCOUNT_CONTEXT=actor.sessionPublic
  commandEnv.LARK_CSRF_TOKEN=options.csrf??actor.cookie['x-csrf-token'];commandEnv.LARK_ORIGIN=options.origin??base
 }
 if(method==='POST'){await writeFile(requestFile,JSON.stringify(value),{mode:0o600,flag:'wx'});commandEnv.LARK_REQUEST_FILE=requestFile}
 else for(const[k,v]of Object.entries(value)){expect(k).toMatch(/^[a-z_]+$/);commandEnv['LARK_QUERY_'+k.toUpperCase()]=String(v)}
 let stdout='',exitCode=0
 try{
  try{stdout=(await promisify(execFile)('sh',[join(docs,'dsl-calls.sh'),operation],{env:commandEnv,timeout:options.timeoutMs??30000,maxBuffer:2*1024*1024})).stdout}
  catch(error){const failure=error as {code?:number|string;stdout?:string;killed?:boolean};expect(failure.killed,'curl process deadline').not.toBe(true);expect(failure.code,'documented business failure exits 1').toBe(1);exitCode=1;stdout=failure.stdout??''}
  const body=JSON.parse(stdout),rawHeaders=await readFile(headersFile,'utf8'),statuses=[...rawHeaders.matchAll(/^HTTP\/\S+\s+(\d+)/gm)]
  expect(statuses.length,'real curl HTTP status').toBeGreaterThan(0);const status=Number(statuses.at(-1)![1]);expect(status,'ordinary Mokelay JSON').toBe(200);expect(rawHeaders).toMatch(/^content-type:\s*application\/json/im)
  expect(exitCode).toBe(body.ok===true?0:1)
  if(body.ok===false){expect(body).toMatchObject({error:{code:expect.any(String),message:expect.any(String)}});expect(body).not.toHaveProperty('data');expect(body.error).not.toHaveProperty('stack')}
  recordLarkEvidence('documentation',{operationId:operation,runtime:'packaged Node Web; actual generated dsl-calls.sh; Git owner contract; no source override',releaseId:manifest.releaseId,...docHashes})
  recordLarkEvidence('http',{source:'generated-curl',operationId:operation,request:{method,path,...(method==='POST'?{body:value}:{query:value}),credentialKind:options.native?'bearer':'cookie'},response:{status,body},commandExitCode:exitCode})
  if(body.ok===true){checkJsonContract(body.data,schemas[operation],operation+'.response');await assertOperationData(actor,operation,body.data,!!options.native);if(method==='POST')await assertCreationReceipt(actor,operation,body.data,key)}
  return{status,body}
 }finally{await rm(requestFile,{force:true});await rm(headersFile,{force:true})}
}

async function assertCreationReceipt(actor:Person,operation:MessengerM1Operation,data:any,key:string){
 const rows=await db.admin`SELECT identity_tenant_id,member_id,operation_id,target_key,idempotency_key,request_hash,state,result_json FROM feishu_admin.msg_idempotency WHERE identity_tenant_id=${actor.tenant} AND member_id=${actor.member} AND operation_id=${operation} AND idempotency_key=${key}`
 expect(rows).toHaveLength(1);const row=rows[0]!;expect(row.request_hash).toMatch(/^[a-f0-9]{64}$/)
 assertLarkApiData(operation,'exact actor-scoped durable receipt and committed conversation reference',{identity_tenant_id:row.identity_tenant_id,member_id:row.member_id,operation_id:row.operation_id,target_key:row.target_key,idempotency_key:row.idempotency_key,state:row.state,result_json:row.result_json},{identity_tenant_id:actor.tenant,member_id:actor.member,operation_id:operation,target_key:'conversations',idempotency_key:key,state:'completed',result_json:{conversation_id:data.id}})
 const[c]=await db.admin`SELECT id,owner_tenant_id,owner_member_id,kind,active_member_count,next_event_seq FROM feishu_admin.msg_conversation WHERE public_id=${data.id}`;expect(c).toBeDefined()
 const people=await db.admin`SELECT public_id,identity_tenant_id,member_id,role,state,membership_version,history_from_seq FROM feishu_admin.msg_participant WHERE conversation_id=${c!.id} ORDER BY id`
 expect(people).toHaveLength(Number(c!.active_member_count));expect(people.every(p=>p.state==='joined'&&p.membership_version==='1'&&p.history_from_seq==='1')).toBe(true)
 expect(people.filter(p=>p.role==='owner').map(p=>({tenant:p.identity_tenant_id,member:p.member_id}))).toEqual([{tenant:c!.owner_tenant_id,member:c!.owner_member_id}])
 const events=await db.admin`SELECT public_id,event_seq,event_type,message_id,resource_version,payload,published_at,attempts FROM feishu_admin.msg_event WHERE conversation_id=${c!.id} ORDER BY event_seq`
 expect(events).toHaveLength(people.length);expect(events.map(e=>e.event_seq)).toEqual(Array.from({length:people.length},(_,i)=>String(i+1)));expect(c!.next_event_seq).toBe(String(people.length+1))
 expect(events.map(e=>e.payload.participant_id).sort()).toEqual(people.map(p=>p.public_id).sort())
 for(const event of events)expect(event).toMatchObject({event_type:'member.changed',message_id:null,resource_version:'1',payload:{membership_version:'1',state:'joined',reason:'conversation.created'},published_at:null,attempts:'0'})
 const projections=await db.admin`SELECT a.identity_tenant_id,a.member_id,a.conversation_public_id,a.membership_version,a.state,p.identity_tenant_id AS expected_tenant,p.member_id AS expected_member FROM feishu_admin.msg_account_conversation a JOIN feishu_admin.msg_participant p ON p.conversation_id=${c!.id} AND p.identity_tenant_id=a.identity_tenant_id AND p.member_id=a.member_id WHERE a.conversation_public_id=${data.id} ORDER BY p.id`
 expect(projections).toHaveLength(people.length);for(const p of projections)expect(p).toMatchObject({identity_tenant_id:p.expected_tenant,member_id:p.expected_member,conversation_public_id:data.id,membership_version:'1',state:'joined'})
 const discovery=await db.admin`SELECT e.identity_tenant_id,e.member_id,e.membership_version,e.source_event_id,e.kind FROM feishu_admin.msg_account_event e WHERE e.conversation_public_id=${data.id} ORDER BY e.id`
 expect(discovery).toHaveLength(people.length);expect(discovery.map(p=>[p.identity_tenant_id,p.member_id].join(':')).sort()).toEqual(people.map(p=>[p.identity_tenant_id,p.member_id].join(':')).sort())
 expect(discovery.every(p=>p.membership_version==='1'&&p.kind==='joined')).toBe(true);expect(discovery.map(p=>p.source_event_id).sort()).toEqual(events.map(e=>e.public_id).sort())
 const audit=await db.admin`SELECT tenant_id,actor_member_id,action,outcome,details FROM feishu_admin.msg_audit WHERE conversation_id=${c!.id} AND action=${operation}`
 expect(audit).toHaveLength(1);expect(audit[0]).toMatchObject({tenant_id:c!.owner_tenant_id,actor_member_id:c!.owner_member_id,action:operation,outcome:'success',details:{conversation_id:data.id}})
 recordLarkEvidence('database',{operationId:operation,assertedExactActorReceipt:true,assertedCompleteInitialMembershipAndEvents:true,conversationId:data.id,counts:{participants:people.length,events:events.length,projections:projections.length,discovery:discovery.length,audits:audit.length},sha256:{participants:digest(people),events:digest(events),projections:digest(projections),discovery:digest(discovery),audits:digest(audit)}})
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
 for(const value of values){const[c]=await db.admin`SELECT c.public_id,c.kind,c.governance_kind,c.mode,c.status,c.row_version,c.next_seq,t.public_id AS owner_public_id FROM feishu_admin.msg_conversation c JOIN feishu_admin.tenant t ON t.id=c.owner_tenant_id JOIN feishu_admin.msg_participant p ON p.conversation_id=c.id AND p.state='joined' WHERE c.public_id=${value.id} AND p.identity_tenant_id=${actor.tenant} AND p.member_id=${actor.member}`;expect(c).toBeDefined();actual.push({id:value.id,kind:value.kind,governance_kind:value.governance_kind,mode:value.mode,status:value.status,owner_tenant_id:value.owner_tenant_id,version:value.version,last_seq:value.last_seq});expected.push({id:c!.public_id,kind:c!.kind,governance_kind:c!.governance_kind,mode:c!.mode,status:c!.status,owner_tenant_id:c!.owner_public_id,version:Number(c!.row_version),last_seq:(BigInt(String(c!.next_seq))-1n).toString()})}
 assertLarkApiData(operation,'public conversation facts equal MySQL joined-member ownership, lifecycle and exact sequence rows',actual,expected)
}

const target=(p:Member)=>({target_tenant_id:p.tenantPublic,target_member_id:p.memberPublic})
const identity=(p:Member)=>({tenant_id:p.tenantPublic,member_id:p.memberPublic})
async function pair(a:Member,b:Member){const l=BigInt(a.tenant)<BigInt(b.tenant)?a:b,r=l===a?b:a;const[p]=await db.admin`INSERT INTO feishu_admin.ct_pair(public_id,left_tenant_id,left_member_id,right_tenant_id,right_member_id,state,connected_at) VALUES(${randomUUID()},${l.tenant},${l.member},${r.tenant},${r.member},'connected',now()) RETURNING id`;return String(p!.id)}
async function projectContact(owner:Member,target:Member){const[org]=await db.admin`INSERT INTO feishu_admin.external_organization(tenant_id,external_key,name,platform) VALUES(${owner.tenant},${target.tenantPublic},'External organization','mokelay') RETURNING id`;const[contact]=await db.admin`INSERT INTO feishu_admin.external_contact(tenant_id,external_org_id,external_key,display_name) VALUES(${owner.tenant},${org!.id},${'mokelay:'+target.tenantPublic+':'+target.memberPublic},'Deliberately stale external snapshot') RETURNING id`;await db.admin`INSERT INTO feishu_admin.member_external_contact(tenant_id,member_id,external_contact_id,connected_at) VALUES(${owner.tenant},${owner.member},${contact!.id},now())`;await db.admin`INSERT INTO feishu_admin.ct_external_identity(public_id,tenant_id,external_contact_id,target_tenant_id,target_member_id) VALUES(${randomUUID()},${owner.tenant},${contact!.id},${target.tenant},${target.member})`}
const scenario=(name:string,run:()=>Promise<void>,timeout=30000)=>it(name,run,timeout)
scenario('LARK-MSG-M1-ARTIFACT-001 / TC-MSG-ACCESS-VALID,REVOKED: Cookie and Bearer context use exact authoritative session and identity; revoked request changes no business rows',async()=>{
 const p=await person(),before=await snapshot()
 for(const native of [false,true]){const r=await request(p,'contextGet',{}, {native});expect(r.status).toBe(200);expect(r.body).toMatchObject({ok:true,data:{context_id:native?p.nativePublic:p.sessionPublic,identity:{...identity(p),display_name:p.name},auth_version:1,admin_mfa_valid:false}})}
 await db.admin`UPDATE feishu_admin.login_session SET revoked_at=now() WHERE id=${p.session}`;await expectDenied(await request(p,'contextGet'),'SESSION_REVOKED',401);expect(await snapshot()).toEqual(before)
 await db.admin`UPDATE feishu_admin.login_session SET revoked_at=now() WHERE id=${p.native}`;await expectDenied(await request(p,'contextGet',{}, {native:true}),'SESSION_REVOKED',401);expect(await snapshot()).toEqual(before)
})

scenario('LARK-MSG-M1-ARTIFACT-002 / TC-MSG-DIRECT-DENIED: both candidate endpoints return only actual visible source identities and never write Messenger state',async()=>{
 const a=await person(),b=await person(a.tenant,'Local peer'),c=await person(undefined,'External peer');const pairId=await pair(a,c);await projectContact(a,c);const before=await snapshot()
 const local=await request(a,'memberCandidates',{q:'Local',limit:20}),external=await request(a,'externalCandidates',{q:'External',limit:20},{native:true});expect(local.body).toMatchObject({ok:true,data:{items:[{...identity(b),display_name:b.name}]}});expect(external.body).toMatchObject({ok:true,data:{items:[{...identity(c),display_name:c.name}]}})
 await db.admin`UPDATE feishu_admin.ct_pair SET state='removed',removed_at=now(),row_version=row_version+1 WHERE id=${pairId}`
 expect((await request(a,'externalCandidates')).body).toMatchObject({ok:true,data:{items:[]}});expect(await snapshot()).toEqual(before)
})

scenario('LARK-MSG-M1-ARTIFACT-003 / TC-MSG-DIRECT-CREATE: opposite-party concurrent direct creation converges on one pair, two epochs and discovery rows; self has one member',async()=>{
 const a=await person(),b=await person(a.tenant,'Peer'),before=await snapshot(),rs=await Promise.all([request(a,'directCreate',target(b)),request(b,'directCreate',target(a),{native:true})]);expect(rs.map(r=>r.body.ok),JSON.stringify(rs)).toEqual([true,true]);expect(rs[0]!.body.data.id).toBe(rs[1]!.body.data.id);expect(rs[0]!.body.data.name).toBe(b.name);expect(rs[1]!.body.data.name).toBe(a.name)
 const after=await snapshot();expect(after.conversations.length-before.conversations.length).toBe(1);expect(after.participants.length-before.participants.length).toBe(2);expect(after.epochs.length-before.epochs.length).toBe(2);expect(after.personal.length-before.personal.length).toBe(2);expect(after.discovery.length-before.discovery.length).toBe(2)
 const own=await request(a,'directCreate',target(a));expect(own.body).toMatchObject({ok:true,data:{kind:'self',name:a.name,unread_count:0,last_seq:'0'}})
 const[c]=await db.admin`SELECT id,active_member_count FROM feishu_admin.msg_conversation WHERE public_id=${own.body.data.id}`;expect(c!.active_member_count).toBe('1');expect(await db.admin`SELECT role FROM feishu_admin.msg_participant WHERE conversation_id=${c!.id}`).toEqual([{role:'owner'}])
})

scenario('LARK-MSG-M1-ARTIFACT-004 / TC-MSG-GROUP-CREATE: cross-tenant group writes exact source epochs, immutable creator, unique owner and discovery in one commit; idempotency never duplicates',async()=>{
 const a=await person(),b=await person(),c=await person(a.tenant);await pair(a,b);const key=randomUUID(),body={name:'  Project 😀  ',mode:'topic',member_ids:[{...identity(b),display_name:'FORGED'},identity(c),identity(b)]},before=await snapshot(),r=await request(a,'groupCreate',body,{key});expect(r.body,JSON.stringify(r)).toMatchObject({ok:true,data:{name:'Project 😀',mode:'topic',kind:'group',governance_kind:'external',external:true}})
 const[crow]=await db.admin`SELECT id,owner_tenant_id,owner_member_id,active_member_count,settings FROM feishu_admin.msg_conversation WHERE public_id=${r.body.data.id}`;expect(crow).toMatchObject({owner_tenant_id:a.tenant,owner_member_id:a.member,active_member_count:'3',settings:{history_visible:true,speak:'all'}})
 const rows=await db.admin`SELECT identity_tenant_id,member_id,role,membership_version,history_from_seq FROM feishu_admin.msg_participant WHERE conversation_id=${crow!.id} ORDER BY identity_tenant_id,member_id`;expect(rows).toHaveLength(3);expect(rows.filter(x=>x.role==='owner')).toEqual([{identity_tenant_id:a.tenant,member_id:a.member,role:'owner',membership_version:'1',history_from_seq:'1'}]);expect(rows.map(x=>[x.identity_tenant_id,x.member_id]).sort()).toEqual([[a.tenant,a.member],[b.tenant,b.member],[c.tenant,c.member]].sort())
 expect(await db.admin`SELECT creator_tenant_id,creator_member_id FROM feishu_admin.msg_group_origin WHERE conversation_id=${crow!.id}`).toEqual([{creator_tenant_id:a.tenant,creator_member_id:a.member}]);const after=await snapshot();expect(after.epochs.length-before.epochs.length).toBe(3);expect(after.discovery.length-before.discovery.length).toBe(3);expect(after.events.length-before.events.length).toBe(3)
 expect((await request(a,'groupCreate',body,{key})).body.data.id).toBe(r.body.data.id);expect(await snapshot()).toEqual(after);expect((await request(a,'groupCreate',{...body,name:'different'},{key})).body).toMatchObject({ok:false,error:{code:'IDEMPOTENCY_CONFLICT'}});expect(await snapshot()).toEqual(after)
})

scenario('LARK-MSG-M1-ARTIFACT-005 / TC-MSG-ISOLATION-MEMBER: unauthorized member cannot read; dissolved joined history remains visible without send permission; removed epoch is immediately denied',async()=>{
 const a=await person(),b=await person(a.tenant),outsider=await person(a.tenant),created=await request(a,'groupCreate',{name:'History',member_ids:[identity(b)]});expect(created.body).toMatchObject({ok:true});const id=created.body.data.id
 const deniedBefore=await snapshot();await expectDenied(await request(outsider,'conversationGet',{conversation_id:id}),'NOT_FOUND',404);expect(await snapshot()).toEqual(deniedBefore)
 await db.admin`UPDATE feishu_admin.msg_conversation SET status='dissolved',dissolved_at=now() WHERE public_id=${id}`;const before=await snapshot(),r=await request(b,'conversationGet',{conversation_id:id},{native:true});expect(r.body).toMatchObject({ok:true,data:{id,status:'dissolved',capabilities:{can_send:false}}});expect(await snapshot()).toEqual(before)
 const[c]=await db.admin`SELECT id FROM feishu_admin.msg_conversation WHERE public_id=${id}`;await db.admin`UPDATE feishu_admin.msg_participant SET state='removed',left_at=now(),membership_version=membership_version+1 WHERE conversation_id=${c!.id} AND member_id=${b.member}`;const removedBefore=await snapshot();await expectDenied(await request(b,'conversationGet',{conversation_id:id}),'NOT_FOUND',404);expect(await snapshot()).toEqual(removedBefore)
})

scenario('LARK-MSG-M1-ARTIFACT-006 / TC-MSG-GROUP-CAPACITY: limit counts creator, and bad targets or forged identity cannot leave partial rows',async()=>{
 const a=await person(),b=await person(a.tenant),c=await person(a.tenant);await db.admin`INSERT INTO feishu_admin.msg_policy(public_id,tenant_id,edit_window_seconds,recall_window_seconds,group_limit) VALUES(${randomUUID()},${a.tenant},86400,86400,2)`
 const before=await snapshot();expect((await request(a,'groupCreate',{name:'too many',member_ids:[identity(b),identity(c)]})).body).toMatchObject({ok:false,error:{code:'GROUP_FULL'}});expect(await snapshot()).toEqual(before)
 for(const body of [{name:'bad target',member_ids:[{tenant_id:a.tenantPublic,member_id:'missing'}]},{name:'forged',member_ids:[],owner_member_id:c.member},{name:'   ',member_ids:[]}]){expect((await request(a,'groupCreate',body)).body.ok).toBe(false);expect(await snapshot()).toEqual(before)}
})

scenario('LARK-MSG-M1-ARTIFACT-007 / TC-MSG-LIST-CURSOR,FILTER: signed stable list pages preserve exact returned IDs and reject another identity/filter/limit',async()=>{
 const a=await person(),b=await person(a.tenant),ids:string[]=[];for(let i=0;i<3;i++){const r=await request(a,'groupCreate',{name:'List '+i,member_ids:[identity(b)]});expect(r.body).toMatchObject({ok:true});ids.push(r.body.data.id)}
 const first=await request(a,'conversationList',{limit:2});expect(first.body).toMatchObject({ok:true});expect(first.body.data.items).toHaveLength(2);expect(first.body.data.next_cursor).toEqual(expect.any(String));const second=await request(a,'conversationList',{limit:2,cursor:first.body.data.next_cursor});expect(second.body.data.items).toHaveLength(1);expect(second.body.data.next_cursor).toBeNull();expect([...first.body.data.items,...second.body.data.items].map((x:any)=>x.id).sort()).toEqual(ids.sort())
 const nativePage=await request(a,'conversationList',{limit:100},{native:true});expect(nativePage.body.data.items.map((x:any)=>x.id).sort()).toEqual(ids.sort());expect(nativePage.body.data.next_cursor).toBeNull()
 for(const [p,extra]of [[b,{}],[a,{filter:'unread'}],[a,{limit:1}]] as const){const r=await request(p,'conversationList',{limit:2,cursor:first.body.data.next_cursor,...extra});expect(r.body).toMatchObject({ok:false,error:{code:'CURSOR_INVALID'}})}
})

scenario('LARK-MSG-M1-ARTIFACT-008 / TC-MSG-LIST-FILTER: exact unread retains holes, honors compacted prefix, current retention, hidden and current epoch without changing projections',async()=>{
 const a=await person(),b=await person(a.tenant),created=await request(a,'groupCreate',{name:'Exact reads',member_ids:[identity(b)]});expect(created.body).toMatchObject({ok:true});const id=created.body.data.id,[c]=await db.admin`SELECT id,member_set_version FROM feishu_admin.msg_conversation WHERE public_id=${id}`,[sender]=await db.admin`SELECT id FROM feishu_admin.msg_participant WHERE conversation_id=${c!.id} AND member_id=${a.member}`,[reader]=await db.admin`SELECT id FROM feishu_admin.msg_participant WHERE conversation_id=${c!.id} AND member_id=${b.member}`
 for(let seq=1;seq<=15;seq++)await db.admin`INSERT INTO feishu_admin.msg_message(public_id,conversation_id,sender_participant_id,client_message_id,request_hash,seq,message_type,body_json,plain_text,sent_at,member_set_version,recipient_count,created_event_seq) VALUES(${randomUUID()},${c!.id},${sender!.id},${randomUUID()},${'a'.repeat(64)},${seq},'text','{"schema_version":1,"blocks":[]}','M1 fixture',now(),${c!.member_set_version},1,${seq})`
 await db.admin`UPDATE feishu_admin.msg_conversation SET next_seq=16 WHERE id=${c!.id}`;await db.admin`UPDATE feishu_admin.msg_personal_state SET last_read_seq=10,unread_count=999 WHERE participant_id=${reader!.id}`;await db.admin`INSERT INTO feishu_admin.msg_read_range(public_id,conversation_id,participant_id,membership_version,start_seq,end_seq) VALUES(${randomUUID()},${c!.id},${reader!.id},1,12,13)`
 const before=await snapshot(),result=await request(b,'conversationGet',{conversation_id:id});expect(result.body).toMatchObject({ok:true,data:{unread_count:3,last_seq:'15'}});expect(await snapshot()).toEqual(before)
 await db.admin`INSERT INTO feishu_admin.msg_policy(public_id,tenant_id,edit_window_seconds,recall_window_seconds,group_limit,retention_days) VALUES(${randomUUID()},${a.tenant},86400,86400,500,1)`;await db.admin`UPDATE feishu_admin.msg_message SET sent_at=now()-interval '2 day',expires_at=NULL WHERE conversation_id=${c!.id} AND seq=14`;expect((await request(b,'conversationGet',{conversation_id:id})).body.data.unread_count).toBe(2)
 const[m]=await db.admin`SELECT id FROM feishu_admin.msg_message WHERE conversation_id=${c!.id} AND seq=15`;await db.admin`INSERT INTO feishu_admin.msg_hidden(public_id,conversation_id,participant_id,message_id) VALUES(${randomUUID()},${c!.id},${reader!.id},${m!.id})`;expect((await request(b,'conversationGet',{conversation_id:id})).body.data.unread_count).toBe(1)
})

scenario('LARK-MSG-M1-ARTIFACT-009 / TC-MSG-DIRECT-DENIED: disconnected external pair and policy deny cannot create or replay a write, while already joined history is readable',async()=>{
 const a=await person(),b=await person(),relation=await pair(a,b),key=randomUUID(),created=await request(a,'directCreate',target(b),{key});expect(created.body).toMatchObject({ok:true});await db.admin`UPDATE feishu_admin.ct_pair SET state='removed',removed_at=now(),row_version=row_version+1 WHERE id=${relation}`;const before=await snapshot();expect((await request(a,'directCreate',target(b),{key})).body.ok).toBe(false);expect(await snapshot()).toEqual(before);expect((await request(a,'conversationGet',{conversation_id:created.body.data.id})).body).toMatchObject({ok:true,data:{capabilities:{can_send:false}}})
})

scenario('LARK-MSG-M1-ARTIFACT-010 / TC-MSG-GROUP-CAPACITY: 4999 selected identities plus creator commit exactly 5000 participants, current epochs, personal rows and discovery entries',async()=>{
 const a=await person();await db.admin`INSERT INTO feishu_admin.msg_policy(public_id,tenant_id,edit_window_seconds,recall_window_seconds,group_limit) VALUES(${randomUUID()},${a.tenant},86400,86400,5000)`;const members=await bulkMembers(a.tenant,4999);const requestStarted=Date.now();const r=await request(a,'groupCreate',{name:'Maximum group',member_ids:members.map(identity)});const requestElapsedMs=Date.now()-requestStarted;expect(requestElapsedMs,'documented HTTP 30 second budget').toBeLessThan(30000);recordLarkEvidence('documentation',{operationId:'groupCreate',members:5000,requestElapsedMs,bodyInput:'private file streamed on stdin'});expect(r.body,JSON.stringify(r)).toMatchObject({ok:true});const[c]=await db.admin`SELECT id,active_member_count FROM feishu_admin.msg_conversation WHERE public_id=${r.body.data.id}`;expect(c!.active_member_count).toBe('5000')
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


scenario('LARK-MSG-M1-ARTIFACT-012 / TC-MSG-ACCESS-REVOKED: a request waiting on tenant lock revalidates a committed freeze and writes no conversation state',async()=>{
 const a=await person(),b=await person(a.tenant),before=await snapshot();let release!:()=>void,held!:()=>void
 const releaseGate=new Promise<void>(done=>{release=done}),heldGate=new Promise<void>(done=>{held=done})
 const freeze=db.admin.begin(async tx=>{await tx`SELECT id FROM feishu_admin.tenant WHERE id=${a.tenant} FOR UPDATE`;await tx`UPDATE feishu_admin.tenant SET status='suspended' WHERE id=${a.tenant}`;held();await releaseGate})
 await heldGate;const pending=request(a,'directCreate',target(b));let outcome:Awaited<ReturnType<typeof request>>|undefined
 try{let waits=0;const until=Date.now()+3000;do{const[r]=await db.admin`SELECT COUNT(*) AS count FROM performance_schema.data_lock_waits`;waits=Number(r!.count);if(waits)break;await new Promise(done=>setTimeout(done,20))}while(Date.now()<until);expect(waits).toBeGreaterThan(0)}finally{release();await freeze;outcome=await pending}
 await expectDenied(outcome!,'SESSION_REVOKED',401);expect(await snapshot()).toEqual(before)
},15000)

scenario('LARK-MSG-M1-ARTIFACT-013 / TC-MSG-DIRECT-DENIED,GROUP-CREATE: local batch honors exact opaque identities, directory restriction and a disabled last target without partial writes',async()=>{
 const a=await person(),b=await person(a.tenant),c=await person(a.tenant),opaque='member-'+randomUUID()+'x'.repeat(57)
 expect(opaque).toHaveLength(100);await db.admin`UPDATE feishu_admin.member SET public_id=${opaque} WHERE tenant_id=${b.tenant} AND id=${b.member}`;b.memberPublic=opaque
 await db.admin`INSERT INTO feishu_admin.ct_directory_policy(public_id,tenant_id,base_visibility) VALUES(${randomUUID()},${a.tenant},'self')`;let before=await snapshot()
 expect((await request(a,'groupCreate',{name:'hidden target',member_ids:[identity(b)]})).body).toMatchObject({ok:false,error:{code:'CONTACT_UNAVAILABLE'}});expect(await snapshot()).toEqual(before)
 await db.admin`UPDATE feishu_admin.ct_directory_policy SET base_visibility='all',row_version=row_version+1 WHERE tenant_id=${a.tenant}`;await db.admin`UPDATE feishu_admin.tenant_account SET status='locked' WHERE id=${c.account}`;before=await snapshot()
 expect((await request(a,'groupCreate',{name:'disabled target',member_ids:[identity(b),identity(c)]})).body).toMatchObject({ok:false,error:{code:'CONTACT_UNAVAILABLE'}});expect(await snapshot()).toEqual(before)
 const ok=await request(a,'groupCreate',{name:'opaque member',member_ids:[identity(b)]});expect(ok.body,JSON.stringify(ok)).toMatchObject({ok:true});const[crow]=await db.admin`SELECT id FROM feishu_admin.msg_conversation WHERE public_id=${ok.body.data.id}`
 expect(await db.admin`SELECT identity_tenant_id,member_id FROM feishu_admin.msg_participant WHERE conversation_id=${crow!.id} ORDER BY member_id`).toEqual([{identity_tenant_id:a.tenant,member_id:a.member},{identity_tenant_id:b.tenant,member_id:b.member}]);assertLarkApiData('groupCreate','opaque public member ID resolves to the exact active MySQL internal identity',b.memberPublic,opaque)
})

scenario('LARK-MSG-M1-EXTRA-016 / TC-MSG-ACCESS-VALID,REVOKED: generated Cookie write rejects CSRF and origin errors without data changes; Native group creation uses its own trusted session',async()=>{
 const a=await person(),b=await person(a.tenant,'Native peer'),body={name:'Native protocol',member_ids:[identity(b)]},before=await snapshot()
 await expectDenied(await request(a,'groupCreate',body,{csrf:'invalid-csrf'}),'CSRF_INVALID',403);expect(await snapshot()).toEqual(before)
 await expectDenied(await request(a,'groupCreate',body,{origin:'https://unregistered.invalid'}),'CSRF_INVALID',403);expect(await snapshot()).toEqual(before)
 const result=await request(a,'groupCreate',body,{native:true});expect(result.body).toMatchObject({ok:true,data:{name:'Native protocol',kind:'group'}})
 const local=await request(a,'memberCandidates',{q:b.name},{native:true});expect(local.body).toMatchObject({ok:true,data:{items:[{...identity(b),display_name:b.name}]}})
 const beforeInvalid=await snapshot();await expectDenied(await request(a,'conversationList',{limit:101}),'VALIDATION_FAILED',422);expect(await snapshot()).toEqual(beforeInvalid)
 const [s]=await db.admin`SELECT tenant_id,member_id,client_kind,native_client_id,revoked_at FROM feishu_admin.login_session WHERE id=${a.native}`
 assertLarkApiData('groupCreate','Native command stays bound to current unrevoked native session',s,{tenant_id:a.tenant,member_id:a.member,client_kind:'ios',native_client_id:'host.ios',revoked_at:null})
})

// Additional acceptance fixtures manipulate only isolated test tenants. They do
// not claim that messageSend, personalStateUpdate or label mutation APIs ran.
async function storedConversation(actor:Person,publicId:string){
 const [row]=await db.admin`SELECT c.id,c.public_id,c.kind,c.mode,c.member_set_version,p.id AS participant_id,p.membership_version FROM feishu_admin.msg_conversation c JOIN feishu_admin.msg_participant p ON p.conversation_id=c.id WHERE c.public_id=${publicId} AND p.identity_tenant_id=${actor.tenant} AND p.member_id=${actor.member}`
 expect(row).toBeDefined();return row!
}
async function group(actor:Person,peers:Member[],name:string,mode:'dialogue'|'topic'='dialogue'){
 const response=await request(actor,'groupCreate',{name,mode,member_ids:peers.map(identity)});expect(response.body).toMatchObject({ok:true});return String(response.body.data.id)
}
async function preferences(actor:Person,publicId:string,patch:{pinned?:boolean,pin_order?:number,marked?:boolean,completed?:boolean,manual_unread?:boolean,muted?:boolean}){
 const c=await storedConversation(actor,publicId),keys=Object.keys(patch)as Array<keyof typeof patch>
 expect(keys.every(k=>['pinned','pin_order','marked','completed','manual_unread','muted'].includes(k))).toBe(true)
 await db.admin.unsafe('UPDATE feishu_admin.msg_personal_state SET '+keys.map(k=>'`'+k+'`=?').join(',')+',row_version=row_version+1 WHERE participant_id=? AND conversation_id=?',[...keys.map(k=>patch[k]),c.participant_id,c.id])
}
async function label(actor:Person,name:string,publicIds:string[]){
 const [l]=await db.admin`INSERT INTO feishu_admin.msg_label(public_id,identity_tenant_id,member_id,name,sort_order) VALUES(${randomUUID()},${actor.tenant},${actor.member},${name},0) RETURNING id,public_id`
 for(const publicId of publicIds){const c=await storedConversation(actor,publicId);await db.admin`INSERT INTO feishu_admin.msg_label_conversation(public_id,label_id,conversation_id) VALUES(${randomUUID()},${l!.id},${c.id})`}
 return String(l!.public_id)
}
async function incomingMessage(actor:Person,sender:Person,publicId:string){
 const c=await storedConversation(actor,publicId),s=await storedConversation(sender,publicId),uuid=randomUUID()
 await db.admin`INSERT INTO feishu_admin.msg_message(public_id,conversation_id,sender_participant_id,client_message_id,request_hash,seq,message_type,body_json,plain_text,sent_at,member_set_version,recipient_count,created_event_seq) VALUES(${uuid},${c.id},${s.participant_id},${randomUUID()},${'d'.repeat(64)},1,'text','{"schema_version":1,"blocks":[]}','Read fixture',now(),${c.member_set_version},1,1)`
 await db.admin`UPDATE feishu_admin.msg_conversation SET next_seq=2,last_message_at=now() WHERE id=${c.id}`
 // Deliberately stale cache: live unread must come from authoritative range facts.
 await db.admin`UPDATE feishu_admin.msg_personal_state SET unread_count=999 WHERE participant_id=${c.participant_id}`
 return uuid
}
async function businessAndPreferenceSnapshot(actor:Person){
 const personal=await db.admin`SELECT s.* FROM feishu_admin.msg_personal_state s JOIN feishu_admin.msg_participant p ON p.id=s.participant_id WHERE p.identity_tenant_id=${actor.tenant} AND p.member_id=${actor.member} ORDER BY s.id`
 const labels=await db.admin`SELECT * FROM feishu_admin.msg_label WHERE identity_tenant_id=${actor.tenant} AND member_id=${actor.member} ORDER BY id`
 const labelLinks=await db.admin`SELECT l.* FROM feishu_admin.msg_label_conversation l JOIN feishu_admin.msg_label owner ON owner.id=l.label_id WHERE owner.identity_tenant_id=${actor.tenant} AND owner.member_id=${actor.member} ORDER BY l.id`
 const reads=await db.admin`SELECT r.* FROM feishu_admin.msg_read_range r JOIN feishu_admin.msg_participant p ON p.id=r.participant_id WHERE p.identity_tenant_id=${actor.tenant} AND p.member_id=${actor.member} ORDER BY r.id`
 const messages=await db.admin`SELECT m.* FROM feishu_admin.msg_message m JOIN feishu_admin.msg_participant p ON p.conversation_id=m.conversation_id WHERE p.identity_tenant_id=${actor.tenant} AND p.member_id=${actor.member} ORDER BY m.id`
 return{business:await snapshot(),personal,labels,labelLinks,reads,messages}
}
async function orderedIds(actor:Person,expectedIds:string[]){
 const rows=await db.admin`SELECT c.public_id,s.pinned,s.pin_order,c.last_message_at FROM feishu_admin.msg_participant p JOIN feishu_admin.msg_conversation c ON c.id=p.conversation_id JOIN feishu_admin.msg_personal_state s ON s.participant_id=p.id WHERE p.identity_tenant_id=${actor.tenant} AND p.member_id=${actor.member} AND p.state='joined' ORDER BY s.pinned DESC,s.pin_order ASC,c.last_message_at DESC,c.public_id DESC`
 const allowed=new Set(expectedIds);return rows.map(r=>String(r.public_id)).filter(id=>allowed.has(id))
}
async function expectList(actor:Person,query:Record<string,unknown>,expectedIds:string[],native=false){
 const before=await businessAndPreferenceSnapshot(actor),result=await request(actor,'conversationList',query,{native});expect(result.body).toMatchObject({ok:true});expect(result.body.data.next_cursor).toBeNull()
 const expected=await orderedIds(actor,expectedIds);assertLarkApiData('conversationList','exact filter/label result order matches known fixture membership and independent MySQL order',result.body.data.items.map((x:any)=>x.id),expected)
 expect(await businessAndPreferenceSnapshot(actor)).toEqual(before);return result.body.data
}
async function assertInitialGroupMembers(publicId:string,actor:Person,members:Member[]){
 const c=await storedConversation(actor,publicId),people=[actor,...members].sort((x,y)=>BigInt(x.tenant)===BigInt(y.tenant)?BigInt(x.member)<BigInt(y.member)?-1:1:BigInt(x.tenant)<BigInt(y.tenant)?-1:1),identities=people.map(p=>({identity_tenant_id:p.tenant,member_id:p.member}))
 const actual=await db.admin`SELECT identity_tenant_id,member_id,role,state,membership_version,history_from_seq FROM feishu_admin.msg_participant WHERE conversation_id=${c.id} ORDER BY identity_tenant_id,member_id`
 const expected=people.map(p=>({...{identity_tenant_id:p.tenant,member_id:p.member},role:p.member===actor.member&&p.tenant===actor.tenant?'owner':'member',state:'joined',membership_version:'1',history_from_seq:'1'}));expect(actual).toEqual(expected)
 const epochs=await db.admin`SELECT p.identity_tenant_id,p.member_id,e.membership_version,e.valid_from_version,e.valid_to_version,e.history_from_seq,e.unread_from_seq,e.left_at FROM feishu_admin.msg_membership_epoch e JOIN feishu_admin.msg_participant p ON p.id=e.participant_id WHERE e.conversation_id=${c.id} ORDER BY p.identity_tenant_id,p.member_id`
 expect(epochs).toEqual(identities.map(p=>({...p,membership_version:'1',valid_from_version:'2',valid_to_version:null,history_from_seq:'1',unread_from_seq:'1',left_at:null})))
 const personal=await db.admin`SELECT p.identity_tenant_id,p.member_id,s.membership_version,s.last_read_seq,s.unread_from_seq,s.unread_count FROM feishu_admin.msg_personal_state s JOIN feishu_admin.msg_participant p ON p.id=s.participant_id WHERE s.conversation_id=${c.id} ORDER BY p.identity_tenant_id,p.member_id`
 expect(personal).toEqual(identities.map(p=>({...p,membership_version:'1',last_read_seq:'0',unread_from_seq:'1',unread_count:'0'})))
 const projected=await db.admin`SELECT identity_tenant_id,member_id,conversation_public_id,membership_version,state FROM feishu_admin.msg_account_conversation WHERE conversation_public_id=${publicId} ORDER BY identity_tenant_id,member_id`
 expect(projected).toEqual(identities.map(p=>({...p,conversation_public_id:publicId,membership_version:'1',state:'joined'})))
 expect(await db.admin`SELECT creator_tenant_id,creator_member_id FROM feishu_admin.msg_group_origin WHERE conversation_id=${c.id}`).toEqual([{creator_tenant_id:actor.tenant,creator_member_id:actor.member}])
 assertLarkApiData('groupCreate','all expected identities/epochs/personal/discovery rows checked before digest',{count:actual.length,sha256:digest(actual)},{count:expected.length,sha256:digest(expected)})
}
async function waitForBlockedTransaction(blockingConnectionId:string){
 let count=0;const until=Date.now()+5000
 do{const[row]=await db.admin`SELECT COUNT(*) AS count FROM performance_schema.data_lock_waits w JOIN performance_schema.threads t ON t.THREAD_ID=w.BLOCKING_THREAD_ID WHERE t.PROCESSLIST_ID=${blockingConnectionId}`;count=Number(row!.count);if(count)break;await new Promise(done=>setTimeout(done,20))}while(Date.now()<until)
 expect(count,'real wait behind this fixture transaction; no timing-only assumption').toBeGreaterThan(0)
}
async function revokeRealAccount(actor:Person){
 const authDocs=resolve(docs,'../../../auth/tech-doc/api'),script=join(authDocs,'dsl-calls.sh'),headersFile=join(directory,randomUUID()+'.headers'),cookies=actor.cookie.cookie.split('; '),body={scope:'current_account_all_devices'}
 const commandEnv:NodeJS.ProcessEnv={...env,LARK_BASE_URL:base,LARK_BROWSER_COOKIE:cookies[0],LARK_ACCOUNT_COOKIE:cookies[1],LARK_X_ACCOUNT_CONTEXT:actor.sessionPublic,LARK_CSRF_TOKEN:actor.cookie['x-csrf-token'],LARK_ORIGIN:base,LARK_IDEMPOTENCY_KEY:randomUUID(),LARK_REQUEST_JSON:JSON.stringify(body),LARK_RESPONSE_HEADERS:headersFile}
 delete commandEnv.LARK_REQUEST_FILE;delete commandEnv.LARK_NATIVE_ACCESS_TOKEN
 try{
  const output=await promisify(execFile)('sh',[script,'SESSION_REVOKE'],{env:commandEnv,timeout:30000,maxBuffer:1024*1024}),response=JSON.parse(output.stdout),raw=await readFile(headersFile,'utf8')
  expect(raw).toMatch(/^HTTP\/\S+ 200/m);expect(response).toMatchObject({ok:true})
  const entry=manifest.http.find((e:any)=>e.origin.operationId==='SESSION_REVOKE');expect(entry).toBeDefined()
  recordLarkEvidence('http',{source:'generated-auth-curl',operationId:'SESSION_REVOKE',request:{method:'POST',path:entry.path,body},response:{status:200,body:response}})
  recordLarkEvidence('documentation',{operationId:'SESSION_REVOKE',callsSha256:hash(await readFile(script)),scope:'Actual dependency command only; does not re-mark Auth accepted'})
 }finally{await rm(headersFile,{force:true})}
}
async function seedReadableConversations(actor:Person,count:number){
 const ids=Array.from({length:count},()=>randomUUID()),settings=JSON.stringify({edit_info:'all',invite:'all',speak:'all',mention_all:'all',urgent:'all',pin:'all',announcement:'all',join_approval:false,history_visible:true,searchable:false,mode:'dialogue',version:1}),at=Date.now()-3600000
 for(let offset=0;offset<count;offset+=1000){const batch=ids.slice(offset,offset+1000),marks=batch.map(()=>'?').join(',');await db.admin.begin(async tx=>{
  await tx.unsafe("INSERT INTO feishu_admin.msg_conversation(public_id,owner_tenant_id,owner_member_id,kind,governance_kind,mode,name,status,member_limit,active_member_count,member_set_version,next_seq,next_event_seq,last_message_at,settings) VALUES "+batch.map(()=>"(?,?,?,'group','normal','dialogue','Pagination fixture','active',500,1,2,1,1,?,?)").join(','),batch.flatMap((id,i)=>[id,actor.tenant,actor.member,new Date(at-(offset+i)*1000).toISOString().replace('T',' ').replace('Z',''),settings]))
  await tx.unsafe("INSERT INTO feishu_admin.msg_participant(public_id,conversation_id,identity_tenant_id,member_id,role,state,history_from_seq,membership_version,joined_at) SELECT UUID(),id,owner_tenant_id,owner_member_id,'owner','joined',1,1,NOW(6) FROM feishu_admin.msg_conversation WHERE owner_tenant_id=? AND public_id IN ("+marks+')',[actor.tenant,...batch])
  await tx.unsafe('INSERT INTO feishu_admin.msg_membership_epoch(public_id,conversation_id,participant_id,membership_version,valid_from_version,history_from_seq,unread_from_seq,joined_at) SELECT UUID(),p.conversation_id,p.id,1,2,1,1,NOW(6) FROM feishu_admin.msg_participant p JOIN feishu_admin.msg_conversation c ON c.id=p.conversation_id WHERE c.owner_tenant_id=? AND c.public_id IN ('+marks+')',[actor.tenant,...batch])
  await tx.unsafe('INSERT INTO feishu_admin.msg_personal_state(public_id,conversation_id,participant_id,membership_version,last_read_seq,unread_from_seq,pin_order) SELECT UUID(),p.conversation_id,p.id,1,0,1,0 FROM feishu_admin.msg_participant p JOIN feishu_admin.msg_conversation c ON c.id=p.conversation_id WHERE c.owner_tenant_id=? AND c.public_id IN ('+marks+')',[actor.tenant,...batch])
 })}return ids
}

// Generated commands deliberately expose declared query fields only. Exercise
// undeclared identity parameters through the real packaged HTTP adapter, rather
// than setting environment variables the documentation script would ignore.
async function requestForgedContext(actor:Person,other:Person){
 const query={tenant_id:other.tenantPublic,member_id:other.memberPublic},path='/api/lark/'+messengerM1Ids.contextGet;
 const response=await fetch(base+path+'?'+new URLSearchParams(query),{headers:actor.cookie,signal:AbortSignal.timeout(30000)}),body=await response.json();
 expect(response.status).toBe(200);recordLarkEvidence('http',{source:'packaged-adversarial-query',operationId:'contextGet',request:{method:'GET',path,query,credentialKind:'cookie'},response:{status:response.status,body}});
 return{status:response.status,body};
}

// Fields follow /tmp/lark-messenger-pagination-review/interface.json. This is
// pending schema/DSL promotion, not a second cursor implementation or decoder.
async function listSnapshots(actor:Person,native=false){return db.admin`SELECT * FROM feishu_admin.msg_list_snapshot WHERE identity_tenant_id=${actor.tenant} AND member_id=${actor.member} AND account_id=${actor.account} AND session_id=${native?actor.native:actor.session} ORDER BY id`}
async function assertNewSnapshot(actor:Person,oldIds:string[],expectedIds:string[],pageSize:number,native=false,query:{filter?:string,label_id?:string}={}){
 const headers=await listSnapshots(actor,native),created=headers.filter(row=>!oldIds.includes(String(row.id)));expect(created).toHaveLength(1);const header=created[0]!
 expect(header).toMatchObject({identity_tenant_id:actor.tenant,member_id:actor.member,account_id:actor.account,session_id:native?actor.native:actor.session,context_id:native?actor.nativePublic:actor.sessionPublic,auth_version:'1',item_count:String(expectedIds.length)})
 expect(Number(header.page_size)).toBe(pageSize);expect(Number(header.candidate_count)).toBeGreaterThanOrEqual(expectedIds.length);expect(header.filter_hash).toMatch(/^[a-f0-9]{64}$/)
 const[ttl]=await db.admin`SELECT TIMESTAMPDIFF(MICROSECOND,snapshot_at,expires_at) AS duration FROM feishu_admin.msg_list_snapshot WHERE id=${header.id}`;expect(String(ttl!.duration)).toBe('900000000')
 const items=await db.admin`SELECT * FROM feishu_admin.msg_list_snapshot_item WHERE snapshot_id=${header.id} ORDER BY ordinal`
 // SQL predicates (kind, personal flags and owned label) select the candidate
 // sequence before assigning ordinals. Only unread is subsequently calculated
 // from message/range facts and may leave holes in that initial sequence.
 const allCandidates=await db.admin`SELECT c.public_id,c.kind,c.mode,state.marked,state.completed FROM feishu_admin.msg_participant p JOIN feishu_admin.msg_conversation c ON c.id=p.conversation_id JOIN feishu_admin.msg_personal_state state ON state.participant_id=p.id WHERE p.identity_tenant_id=${actor.tenant} AND p.member_id=${actor.member} AND p.state='joined' ORDER BY state.pinned DESC,state.pin_order ASC,c.last_message_at DESC,c.public_id DESC`;
 const labelRows=query.label_id?await db.admin`SELECT c.public_id FROM feishu_admin.msg_label l JOIN feishu_admin.msg_label_conversation lc ON lc.label_id=l.id JOIN feishu_admin.msg_conversation c ON c.id=lc.conversation_id WHERE l.public_id=${query.label_id} AND l.identity_tenant_id=${actor.tenant} AND l.member_id=${actor.member}`:null;
 const candidates=allCandidates.filter(row=>(labelRows===null||labelRows.some(label=>label.public_id===row.public_id))&&(
  query.filter==='direct'?row.kind==='direct':query.filter==='group'?row.kind==='group':query.filter==='topic'?row.mode==='topic':query.filter==='marked'?Number(row.marked)===1:query.filter==='completed'?Number(row.completed)===1:true));
 expect(String(header.candidate_count)).toBe(String(candidates.length));
 const expectedOrdinals=expectedIds.map(id=>{const index=candidates.findIndex(row=>row.public_id===id);expect(index).toBeGreaterThanOrEqual(0);return String(index+1)});
 expect(items.map(row=>String(row.ordinal))).toEqual(expectedOrdinals);expect(items.map(row=>row.conversation_public_id)).toEqual(expectedIds)
 for(const item of items){const c=await storedConversation(actor,item.conversation_public_id);expect(item).toMatchObject({identity_tenant_id:actor.tenant,member_id:actor.member,account_id:actor.account,session_id:native?actor.native:actor.session,snapshot_id:header.id,conversation_id:c.id,participant_id:c.participant_id,membership_version:c.membership_version})}
 assertLarkApiData('conversationList','RR snapshot owns only exact principal/session rows and immutable ordered references',{count:items.length,ids:items.map(row=>row.conversation_public_id)},{count:expectedIds.length,ids:expectedIds})
 return{header,items}
}
async function snapshotRows(snapshotId:string){return{headers:await db.admin`SELECT * FROM feishu_admin.msg_list_snapshot WHERE id=${snapshotId}`,items:await db.admin`SELECT * FROM feishu_admin.msg_list_snapshot_item WHERE snapshot_id=${snapshotId} ORDER BY ordinal`}}

scenario('LARK-MSG-M1-EXTRA-017 / TC-MSG-LIST-FILTER,LABEL-ASSIGN,ORGANIZE-RESURFACE: every documented filter and owned label intersection returns the exact ordered set without changing personal state',async()=>{
 const a=await person(),b=await person(a.tenant,'peer'),d=await request(a,'directCreate',target(b)),self=await request(a,'directCreate',target(a));expect(d.body.ok).toBe(true);expect(self.body.ok).toBe(true)
 const direct=String(d.body.data.id),selfId=String(self.body.data.id),plain=await group(a,[b],'Plain'),topic=await group(a,[b],'Topic','topic'),completed=await group(a,[b],'Completed'),manual=await group(a,[b],'Manual unread'),unread=await group(a,[b],'Exact unread'),all=[direct,selfId,plain,topic,completed,manual,unread]
 await preferences(a,plain,{pinned:true,pin_order:2,marked:true});await preferences(a,topic,{pinned:true,pin_order:1,muted:true});await preferences(a,direct,{marked:true});await preferences(a,completed,{completed:true});await preferences(a,manual,{manual_unread:true});await incomingMessage(a,b,unread)
 const selected=[plain,completed,manual],ownLabel=await label(a,'My selection',selected),foreignLabel=await label(b,'Other account label',[plain,topic]),peerBefore=await businessAndPreferenceSnapshot(b)
 const sets:Record<string,string[]>={all,unread:[manual,unread],direct:[direct],group:[plain,topic,completed,manual,unread],topic:[topic],marked:[direct,plain],completed:[completed]}
 for(const[filter,expected]of Object.entries(sets)){
  const result=await expectList(a,{filter,limit:100},expected,filter==='topic');if(filter==='unread')expect(result.items.map((x:any)=>({id:x.id,n:x.unread_count})).sort((x:any,y:any)=>x.id.localeCompare(y.id))).toEqual([{id:manual,n:0},{id:unread,n:1}].sort((x,y)=>x.id.localeCompare(y.id)))
  await expectList(a,{filter,label_id:ownLabel,limit:100},expected.filter(id=>selected.includes(id)))
 }
 const before=await businessAndPreferenceSnapshot(a);await expectDenied(await request(a,'conversationList',{label_id:foreignLabel}),'NOT_FOUND',404);await expectDenied(await request(a,'conversationList',{label_id:randomUUID()}),'NOT_FOUND',404);expect(await businessAndPreferenceSnapshot(a)).toEqual(before)
 expect(await businessAndPreferenceSnapshot(b)).toEqual(peerBefore)
 const flags=await db.admin`SELECT s.manual_unread,s.muted,s.completed,s.last_read_seq FROM feishu_admin.msg_personal_state s JOIN feishu_admin.msg_participant p ON p.id=s.participant_id WHERE p.identity_tenant_id=${a.tenant} AND p.member_id=${a.member} ORDER BY p.conversation_id`
 expect(flags.some(x=>x.manual_unread)).toBe(true);expect(flags.some(x=>x.muted)).toBe(true);expect(flags.some(x=>x.completed)).toBe(true);expect(flags.every(x=>x.last_read_seq==='0')).toBe(true)
},120000)

scenario('LARK-MSG-M1-EXTRA-018 / TC-MSG-GROUP-CAPACITY: absent policy uses exact default 500, includes creator and deduplicates identities; 501 leaves every business table unchanged',async()=>{
 const a=await person(),members=await bulkMembers(a.tenant,500);expect(await db.admin`SELECT id FROM feishu_admin.msg_policy WHERE tenant_id=${a.tenant}`).toEqual([])
 const id=await group(a,members.slice(0,499),'Default capacity');await assertInitialGroupMembers(id,a,members.slice(0,499))
 const before=await snapshot();await expectDenied(await request(a,'groupCreate',{name:'Over default',member_ids:members.map(identity)}),'GROUP_FULL',409);expect(await snapshot()).toEqual(before)
 await expectDenied(await request(a,'groupCreate',{name:'Wire item bound',member_ids:Array.from({length:5000},()=>identity(members[0]!))}),'VALIDATION_FAILED',422);expect(await snapshot()).toEqual(before)
 const duplicate=await request(a,'groupCreate',{name:'Deduplicated capacity',member_ids:[identity(a),...members.slice(0,499).map(identity),identity(members[0]!)]});expect(duplicate.body).toMatchObject({ok:true});await assertInitialGroupMembers(duplicate.body.data.id,a,members.slice(0,499))
 expect(await db.admin`SELECT id FROM feishu_admin.msg_policy WHERE tenant_id=${a.tenant}`).toEqual([])
},180000)

scenario('LARK-MSG-M1-EXTRA-019 / TC-MSG-GROUP-CAPACITY: a policy update committed while creation waits on tenant ownership lock controls the whole membership transaction',async()=>{
 const a=await person(),b=await person(a.tenant),c=await person(a.tenant);await db.admin`INSERT INTO feishu_admin.msg_policy(public_id,tenant_id,edit_window_seconds,recall_window_seconds,group_limit) VALUES(${randomUUID()},${a.tenant},86400,86400,500)`
 for(const limit of [2,3]){
  const before=await snapshot();let release!:()=>void,held!:()=>void,connectionId='';const gate=new Promise<void>(done=>{release=done}),locked=new Promise<void>(done=>{held=done})
  const update=db.admin.begin(async tx=>{const[row]=await tx`SELECT CONNECTION_ID() AS id`;connectionId=String(row!.id);await tx`SELECT id FROM feishu_admin.tenant WHERE id=${a.tenant} FOR UPDATE`;await tx`UPDATE feishu_admin.msg_policy SET group_limit=${limit},row_version=row_version+1 WHERE tenant_id=${a.tenant}`;held();await gate})
  await locked;const pending=request(a,'groupCreate',{name:'Policy after lock '+limit,member_ids:[identity(b),identity(c)]});let result:Awaited<ReturnType<typeof request>>|undefined
  try{await waitForBlockedTransaction(connectionId)}finally{release();await update;result=await pending}
  if(limit===2){await expectDenied(result!,'GROUP_FULL',409);expect(await snapshot()).toEqual(before)}else{expect(result!.body).toMatchObject({ok:true});await assertInitialGroupMembers(result!.body.data.id,a,[b,c])}
  const[policy]=await db.admin`SELECT group_limit FROM feishu_admin.msg_policy WHERE tenant_id=${a.tenant}`;assertLarkApiData('groupCreate','committed locked policy determines exact membership outcome',policy!.group_limit,String(limit))
 }
},60000)

scenario('LARK-MSG-M1-EXTRA-020 / TC-MSG-LIST-CURSOR,ISOLATION-MEMBER: current removal creates a short page and an empty continuation page without duplicate, revived or newly inserted conversations',async()=>{
 const a=await person(),b=await person(a.tenant),ids:string[]=[];for(let i=0;i<7;i++){const id=await group(a,[b],'Cursor row '+i);ids.push(id);await db.admin`UPDATE feishu_admin.msg_conversation SET last_message_at=${'2026-01-'+String(i+1).padStart(2,'0')+' 00:00:00.000'} WHERE public_id=${id}`}
 const order=[...ids].reverse(),first=await request(a,'conversationList',{limit:2});expect(first.body).toMatchObject({ok:true});expect(first.body.data.items.map((x:any)=>x.id)).toEqual(order.slice(0,2));expect(first.body.data.next_cursor).toEqual(expect.any(String))
 const remove=async(publicId:string)=>{const row=await storedConversation(a,publicId);await db.admin`UPDATE feishu_admin.msg_participant SET state='removed',left_at=now(),membership_version=membership_version+1,row_version=row_version+1 WHERE id=${row.participant_id}`;await expectDenied(await request(a,'conversationGet',{conversation_id:publicId}),'NOT_FOUND',404)}
 await remove(order[2]!);const late=await group(a,[b],'Created after snapshot');await db.admin`UPDATE feishu_admin.msg_conversation SET last_message_at=now() WHERE public_id=${late}`
 const beforeSecond=await businessAndPreferenceSnapshot(a),second=await request(a,'conversationList',{limit:2,cursor:first.body.data.next_cursor});expect(second.body).toMatchObject({ok:true});expect(second.body.data.items.map((x:any)=>x.id)).toEqual([order[3]]);expect(second.body.data.next_cursor).toEqual(expect.any(String));expect(await businessAndPreferenceSnapshot(a)).toEqual(beforeSecond)
 await remove(order[4]!);await remove(order[5]!);const beforeThird=await businessAndPreferenceSnapshot(a),third=await request(a,'conversationList',{limit:2,cursor:second.body.data.next_cursor});expect(third.body).toMatchObject({ok:true,data:{items:[]}});expect(third.body.data.next_cursor).toEqual(expect.any(String));expect(await businessAndPreferenceSnapshot(a)).toEqual(beforeThird)
 const fourth=await request(a,'conversationList',{limit:2,cursor:third.body.data.next_cursor});expect(fourth.body).toMatchObject({ok:true,data:{next_cursor:null}});expect(fourth.body.data.items.map((x:any)=>x.id)).toEqual([order[6]])
 const actual=[...first.body.data.items,...second.body.data.items,...third.body.data.items,...fourth.body.data.items].map((x:any)=>x.id);assertLarkApiData('conversationList','original ordinal pages keep exact remaining authorized IDs with holes',actual,[order[0],order[1],order[3],order[6]]);expect(new Set(actual).size).toBe(actual.length);expect(actual).not.toContain(late)
 expect(await businessAndPreferenceSnapshot(a)).toEqual(beforeThird)
},120000)

scenario('LARK-MSG-M1-EXTRA-024 / TC-MSG-ACCESS-REVOKED,DRAFT-ACCOUNT: real Auth all-device logout revokes only account A while the same browser account B and its Native session still read the exact context',async()=>{
 const a=await person(),b=await person(a.tenant,'Other account'),[aSession]=await db.admin`SELECT browser_session_id FROM feishu_admin.login_session WHERE id=${a.session}`
 await db.admin`UPDATE feishu_admin.login_session SET browser_session_id=${aSession!.browser_session_id} WHERE id=${b.session}`
 b.cookie.cookie=a.cookie.cookie.split('; ')[0]+'; '+b.cookie.cookie.split('; ')[1];b.cookie['x-csrf-token']=a.cookie['x-csrf-token']
 const before=await snapshot();expect((await request(a,'contextGet')).body).toMatchObject({ok:true,data:{context_id:a.sessionPublic,identity:identity(a)}});expect((await request(b,'contextGet')).body).toMatchObject({ok:true,data:{context_id:b.sessionPublic,identity:identity(b)}})
 await expectDenied(await requestForgedContext(a,b),'VALIDATION_FAILED',422)
 await revokeRealAccount(a)
 const sessions=await db.admin`SELECT id,tenant_id,member_id,tenant_account_id,revoked_at FROM feishu_admin.login_session WHERE tenant_account_id=${a.account} ORDER BY id`;expect(sessions).toHaveLength(2);expect(sessions.every(s=>s.revoked_at!==null&&s.tenant_id===a.tenant&&s.member_id===a.member)).toBe(true)
 const access=await db.admin`SELECT revoked_at FROM feishu_admin.native_access_token WHERE session_id=${a.native}`;expect(access).toHaveLength(1);expect(access[0]!.revoked_at).not.toBeNull()
 await expectDenied(await request(a,'contextGet'),'SESSION_REVOKED',401);await expectDenied(await request(a,'contextGet',{}, {native:true}),'SESSION_REVOKED',401)
 for(const native of [false,true])expect((await request(b,'contextGet',{}, {native})).body).toMatchObject({ok:true,data:{context_id:native?b.nativePublic:b.sessionPublic,identity:identity(b),auth_version:1}})
 const bSessions=await db.admin`SELECT tenant_account_id,revoked_at,auth_version FROM feishu_admin.login_session WHERE tenant_account_id=${b.account} ORDER BY id`;assertLarkApiData('contextGet','actual Auth revocation leaves same-browser account B and Native session active',bSessions,[{tenant_account_id:b.account,revoked_at:null,auth_version:'1'},{tenant_account_id:b.account,revoked_at:null,auth_version:'1'}]);expect(await snapshot()).toEqual(before)
},60000)

scenario('LARK-MSG-M1-EXTRA-025 / TC-MSG-GROUP-CREATE: trimmed Unicode name boundaries and omitted defaults preserve the single creator and never accept invalid or forged ownership',async()=>{
 const a=await person(),peer=await person(a.tenant),before=await snapshot()
 for(const name of ['', ' \t\n ', '😀'.repeat(101)]){await expectDenied(await request(a,'groupCreate',{name,member_ids:[]}),'VALIDATION_FAILED',422);expect(await snapshot()).toEqual(before)}
 const result=await request(a,'groupCreate',{name:'  '+'😀'.repeat(100)+'  ',member_ids:[]});expect(result.body).toMatchObject({ok:true,data:{name:'😀'.repeat(100),mode:'dialogue',kind:'group',governance_kind:'normal',external:false}});await assertInitialGroupMembers(result.body.data.id,a,[])
 const created=await storedConversation(a,result.body.data.id),[stored]=await db.admin`SELECT name,mode,settings,owner_tenant_id,owner_member_id,active_member_count FROM feishu_admin.msg_conversation WHERE id=${created.id}`
 assertLarkApiData('groupCreate','empty member list and default mode still persist exactly one authoritative creator',stored,{name:'😀'.repeat(100),mode:'dialogue',settings:{edit_info:'all',invite:'all',speak:'all',mention_all:'all',urgent:'all',pin:'all',announcement:'all',join_approval:false,history_visible:true,searchable:false,mode:'dialogue',version:1},owner_tenant_id:a.tenant,owner_member_id:a.member,active_member_count:'1'})
 const stable=await snapshot();await expectDenied(await request(a,'groupCreate',{name:'Forged owner',member_ids:[identity(peer)],owner_member_id:peer.member}),'VALIDATION_FAILED',422);expect(await snapshot()).toEqual(stable)
},60000)

scenario('LARK-MSG-M1-EXTRA-026 / TC-MSG-LIST-FILTER,CURSOR: default 20 and explicit 1/100 boundaries enumerate exactly 101 authorized rows and reject 0/101 without business writes',async()=>{
 const a=await person(),outsider=await person(),privateId=await group(outsider,[],'Other tenant only'),ids=await seedReadableConversations(a,101),before=await businessAndPreferenceSnapshot(a)
 const first=await request(a,'conversationList');expect(first.body).toMatchObject({ok:true});expect(first.body.data.items).toHaveLength(20);const gathered=first.body.data.items.map((x:any)=>x.id);let cursor=first.body.data.next_cursor,pages=1
 while(cursor!==null){expect(pages).toBeLessThan(6);const next=await request(a,'conversationList',{cursor});expect(next.body).toMatchObject({ok:true});expect(next.body.data.items.length).toBe(pages===5?1:20);gathered.push(...next.body.data.items.map((x:any)=>x.id));cursor=next.body.data.next_cursor;pages++}
 assertLarkApiData('conversationList','default20 continuation covers all101 exact MySQL rows without duplication',gathered,ids);expect(pages).toBe(6);expect(new Set(gathered).size).toBe(101);expect(gathered).not.toContain(privateId)
 const maximum=await request(a,'conversationList',{limit:100});expect(maximum.body.data.items.map((x:any)=>x.id)).toEqual(ids.slice(0,100));const tail=await request(a,'conversationList',{limit:100,cursor:maximum.body.data.next_cursor});expect(tail.body).toMatchObject({ok:true,data:{next_cursor:null}});expect(tail.body.data.items.map((x:any)=>x.id)).toEqual(ids.slice(100))
 const minimum=await request(a,'conversationList',{limit:1});expect(minimum.body.data.items.map((x:any)=>x.id)).toEqual(ids.slice(0,1));const nextMinimum=await request(a,'conversationList',{limit:1,cursor:minimum.body.data.next_cursor});expect(nextMinimum.body.data.items.map((x:any)=>x.id)).toEqual(ids.slice(1,2))
 for(const limit of [0,101])await expectDenied(await request(a,'conversationList',{limit}),'VALIDATION_FAILED',422)
 expect(await businessAndPreferenceSnapshot(a)).toEqual(before)
},180000)

scenario('LARK-MSG-M1-EXTRA-027 / TC-MSG-ISOLATION-MEMBER,ADMIN-SCOPE: governance grants do not grant conversation access, and visible capabilities follow current owner/member roles and tenant policy',async()=>{
 const owner=await person(),member=await person(owner.tenant),governor=await person(owner.tenant),foreign=await person(),id=await group(owner,[member],'Private metadata'),c=await storedConversation(owner,id)
 const[permission]=await db.admin`SELECT id FROM feishu_admin.permission WHERE code='messenger.group.manage'`;expect(permission).toBeDefined()
 const[scope]=await db.admin`INSERT INTO feishu_admin.scope_set(tenant_id,name,base_mode) VALUES(${owner.tenant},'M1 governance scope','all') RETURNING id`,[role]=await db.admin`INSERT INTO feishu_admin.admin_role(tenant_id,code,name) VALUES(${owner.tenant},${randomUUID()},'M1 governance') RETURNING id`
 await db.admin`INSERT INTO feishu_admin.admin_role_grant(tenant_id,role_id,permission_id,scope_id) VALUES(${owner.tenant},${role!.id},${permission!.id},${scope!.id})`;await db.admin`INSERT INTO feishu_admin.admin_assignment(tenant_id,role_id,member_id) VALUES(${owner.tenant},${role!.id},${governor.member})`
 await db.admin`UPDATE feishu_admin.tenant_account SET mfa_enabled=TRUE WHERE id=${governor.account}`
 await db.admin`INSERT INTO feishu_admin.tenant_account_credential(public_id,tenant_id,tenant_account_id,kind,credential_key,status,secret_ref,enabled_at) VALUES(${randomUUID()},${governor.tenant},${governor.account},'totp',${randomUUID()},'enabled','synthetic-enabled-totp',now())`
 await db.admin`UPDATE feishu_admin.login_session SET auth_level='admin_mfa',auth_method='password+totp',mfa_at=now(),auth_time=now() WHERE id=${governor.session}`
 expect((await request(governor,'contextGet')).body).toMatchObject({ok:true,data:{admin_mfa_valid:true,identity:identity(governor)}})
 const before=await snapshot()
 for(const actor of [governor,foreign])for(const conversation_id of [id,randomUUID()]){const result=await request(actor,'conversationGet',{conversation_id});await expectDenied(result,'NOT_FOUND',404);expect(JSON.stringify(result.body)).not.toContain('Private metadata');expect(result.body.error).not.toHaveProperty('current_version');expect(result.body.error).not.toHaveProperty('members')}
 expect(await snapshot()).toEqual(before)
 const ownerResult=await request(owner,'conversationGet',{conversation_id:id}),memberResult=await request(member,'conversationGet',{conversation_id:id},{native:true});expect(ownerResult.body.data.capabilities).toMatchObject({can_manage:true,can_export:false});expect(memberResult.body.data.capabilities).toMatchObject({can_manage:false,can_export:false})
 await db.admin`INSERT INTO feishu_admin.msg_policy(public_id,tenant_id,edit_window_seconds,recall_window_seconds,group_limit,edit_allowed,recall_allowed,member_export_allowed) VALUES(${randomUUID()},${owner.tenant},86400,86400,500,FALSE,FALSE,TRUE)`
 const changed=await snapshot(),actualOwner=await request(owner,'conversationGet',{conversation_id:id}),actualMember=await request(member,'conversationGet',{conversation_id:id})
 assertLarkApiData('conversationGet','current policy and conversation role determine visible owner capabilities',actualOwner.body.data.capabilities,{can_send:true,can_edit:false,can_recall:false,can_manage:true,can_export:true});expect(actualMember.body.data.capabilities).toMatchObject({can_edit:false,can_recall:false,can_manage:false,can_export:false});expect(await snapshot()).toEqual(changed)
 expect(await db.admin`SELECT member_id,role FROM feishu_admin.msg_participant WHERE conversation_id=${c.id} ORDER BY member_id`).toEqual([{member_id:owner.member,role:'owner'},{member_id:member.member,role:'member'}])
},90000)

scenario('LARK-MSG-M1-EXTRA-028 / TC-MSG-DIRECT-CREATE: successful direct idempotency replays once and a different target with the same key cannot create any partial conversation',async()=>{
 const a=await person(),b=await person(a.tenant,'Peer B'),c=await person(a.tenant,'Peer C'),key=randomUUID(),first=await request(a,'directCreate',target(b),{key});expect(first.body).toMatchObject({ok:true,data:{kind:'direct',name:b.name}})
 const before=await snapshot(),again=await request(a,'directCreate',target(b),{key});expect(again.body).toEqual(first.body);expect(await snapshot()).toEqual(before)
 await expectDenied(await request(a,'directCreate',target(c),{key}),'IDEMPOTENCY_CONFLICT',409);expect(await snapshot()).toEqual(before)
 const rows=await db.admin`SELECT result_json,state FROM feishu_admin.msg_idempotency WHERE identity_tenant_id=${a.tenant} AND member_id=${a.member} AND operation_id='directCreate' AND idempotency_key=${key}`
 assertLarkApiData('directCreate','same key has one completed reference to the exact original pair',rows,[{result_json:{conversation_id:first.body.data.id},state:'completed'}])
},60000)

scenario('LARK-MSG-M1-EXTRA-029 / TC-MSG-DIRECT-DENIED,GROUP-CREATE: directory and external candidates exclude disabled or non-contactable identities and posted targets still revalidate exact source facts',async()=>{
 const a=await person(),local=await person(a.tenant,'Target active'),disabled=await person(a.tenant,'Target locked'),peer=await person(undefined,'External active'),unrelated=await person(undefined,'External unrelated');await pair(a,peer);await projectContact(a,peer)
 await db.admin`UPDATE feishu_admin.tenant_account SET status='locked' WHERE id=${disabled.account}`;const before=await snapshot()
 expect((await request(a,'memberCandidates',{q:'Target',limit:100})).body).toMatchObject({ok:true,data:{items:[{...identity(local),display_name:local.name}],next_cursor:null}})
 expect((await request(a,'externalCandidates',{q:'External',limit:100})).body).toMatchObject({ok:true,data:{items:[{...identity(peer),display_name:peer.name}],next_cursor:null}})
 await expectDenied(await request(a,'directCreate',target(disabled)),'CONTACT_UNAVAILABLE',403);await expectDenied(await request(a,'directCreate',target(unrelated)),'EXTERNAL_RELATION_REQUIRED',403);expect(await snapshot()).toEqual(before)
 await db.admin`INSERT INTO feishu_admin.ct_directory_policy(public_id,tenant_id,base_visibility,external_allowed) VALUES(${randomUUID()},${peer.tenant},'all',FALSE)`
 expect((await request(a,'externalCandidates',{q:'External',limit:100})).body).toMatchObject({ok:true,data:{items:[],next_cursor:null}})
 await expectDenied(await request(a,'directCreate',target(peer)),'EXTERNAL_DISABLED',403);await expectDenied(await request(a,'groupCreate',{name:'Disabled external',member_ids:[identity(peer)]}),'EXTERNAL_DISABLED',403);expect(await snapshot()).toEqual(before)
 await db.admin`UPDATE feishu_admin.ct_directory_policy SET external_allowed=TRUE,row_version=row_version+1 WHERE tenant_id=${peer.tenant}`
 const created=await request(a,'groupCreate',{name:'Authoritative sources',member_ids:[{...identity(local),display_name:'FORGED LOCAL'},{...identity(peer),display_name:'FORGED EXTERNAL'}]});expect(created.body).toMatchObject({ok:true});await assertInitialGroupMembers(created.body.data.id,a,[local,peer])
 for(const target of [local,peer]){const[m]=await db.admin`SELECT display_name,public_id,tenant_id FROM feishu_admin.member WHERE tenant_id=${target.tenant} AND id=${target.member}`;assertLarkApiData('groupCreate','client display_name never overwrites authoritative identity',m,{display_name:target.name,public_id:target.memberPublic,tenant_id:target.tenant})}
},90000)

scenario('LARK-MSG-M1-EXTRA-021 / TC-MSG-LIST-CURSOR: session, identity, filter, label, limit, ciphertext, auth version and expired durable snapshot cannot reuse a cursor or expose another page',async()=>{
 const a=await person(),b=await person(a.tenant),ids:string[]=[];for(let i=0;i<3;i++)ids.push(await group(a,[b],'Cursor binding '+i))
 const own=await label(a,'Cursor owned label',ids),otherOwn=await label(a,'Different owned label',ids),oldIds=(await listSnapshots(a)).map(row=>String(row.id)),order=await orderedIds(a,ids)
 const first=await request(a,'conversationList',{limit:1,label_id:own});expect(first.body).toMatchObject({ok:true});expect(first.body.data.next_cursor).toEqual(expect.any(String));const cursor=String(first.body.data.next_cursor),snapshot=await assertNewSnapshot(a,oldIds,order,1,false,{label_id:own})
 const before=await businessAndPreferenceSnapshot(a),headerCount=(await listSnapshots(a)).length;const corrupted=cursor.slice(0,Math.floor(cursor.length/2))+(cursor[Math.floor(cursor.length/2)]==='A'?'B':'A')+cursor.slice(Math.floor(cursor.length/2)+1)
 for(const[actor,query,native]of [[b,{limit:1,label_id:own,cursor},false],[a,{limit:1,label_id:own,cursor},true],[a,{limit:2,label_id:own,cursor},false],[a,{filter:'unread',limit:1,label_id:own,cursor},false],[a,{limit:1,label_id:otherOwn,cursor},false],[a,{limit:1,label_id:own,cursor:corrupted},false]]as const){await expectDenied(await request(actor,'conversationList',query,{native}),'CURSOR_INVALID',400);expect(await businessAndPreferenceSnapshot(a)).toEqual(before)}
 expect((await listSnapshots(a)).length).toBe(headerCount);expect(await snapshotRows(String(snapshot.header.id))).toEqual({headers:[snapshot.header],items:snapshot.items})
 await db.admin`UPDATE feishu_admin.tenant_account SET auth_version=auth_version+1 WHERE id=${a.account}`;await db.admin`UPDATE feishu_admin.login_session SET auth_version=auth_version+1 WHERE id=${a.session}`
 expect((await request(a,'contextGet')).body).toMatchObject({ok:true,data:{auth_version:2}});await expectDenied(await request(a,'conversationList',{limit:1,label_id:own,cursor}),'CURSOR_INVALID',400);expect(await businessAndPreferenceSnapshot(a)).toEqual(before)
 // Issue a fresh genuine cursor at the new version, then advance only its
 // persisted deadline as a deterministic expired-record fixture. No host clock
 // or signature bypass is provided; both valid TTL and rejection are asserted.
 const renewed=await request(a,'conversationList',{limit:1,label_id:own});expect(renewed.body).toMatchObject({ok:true});const current=(await listSnapshots(a)).filter(row=>row.auth_version==='2');expect(current).toHaveLength(1)
 await db.admin`UPDATE feishu_admin.msg_list_snapshot SET snapshot_at=CURRENT_TIMESTAMP(6)-INTERVAL 16 MINUTE,expires_at=CURRENT_TIMESTAMP(6)-INTERVAL 1 MINUTE WHERE id=${current[0]!.id}`
 const[expired]=await db.admin`SELECT expires_at<CURRENT_TIMESTAMP(6) AS expired FROM feishu_admin.msg_list_snapshot WHERE id=${current[0]!.id}`;expect(Number(expired!.expired)).toBe(1)
 await expectDenied(await request(a,'conversationList',{limit:1,label_id:own,cursor:renewed.body.data.next_cursor}),'CURSOR_INVALID',400);expect(await businessAndPreferenceSnapshot(a)).toEqual(before);expect((await listSnapshots(a)).length).toBe(headerCount+1)
},120000)

scenario('LARK-MSG-M1-EXTRA-022 / TC-MSG-LIST-CURSOR,FILTER: pin and activity mutations after first page never reorder or add references to the persistent snapshot',async()=>{
 const a=await person(),b=await person(a.tenant),ids:string[]=[];for(let i=0;i<5;i++){const id=await group(a,[b],'Pin stable '+i);ids.push(id);await db.admin`UPDATE feishu_admin.msg_conversation SET last_message_at=${'2026-02-'+String(i+1).padStart(2,'0')+' 00:00:00.000'} WHERE public_id=${id}`}
 const order=await orderedIds(a,ids),oldIds=(await listSnapshots(a)).map(row=>String(row.id)),first=await request(a,'conversationList',{limit:2});expect(first.body).toMatchObject({ok:true});expect(first.body.data.items.map((x:any)=>x.id)).toEqual(order.slice(0,2));const captured=await assertNewSnapshot(a,oldIds,order,2),frozen=await snapshotRows(String(captured.header.id))
 await preferences(a,order[4]!,{pinned:true,pin_order:0});await preferences(a,order[0]!,{pinned:true,pin_order:99});await db.admin`UPDATE feishu_admin.msg_conversation SET last_message_at=now() WHERE public_id=${order[3]}`
 expect(await orderedIds(a,ids)).not.toEqual(order);const before=await businessAndPreferenceSnapshot(a),second=await request(a,'conversationList',{limit:2,cursor:first.body.data.next_cursor}),third=await request(a,'conversationList',{limit:2,cursor:second.body.data.next_cursor})
 expect(second.body).toMatchObject({ok:true});expect(third.body).toMatchObject({ok:true,data:{next_cursor:null}});const actual=[...first.body.data.items,...second.body.data.items,...third.body.data.items].map((x:any)=>x.id)
 assertLarkApiData('conversationList','pin/activity movement cannot reorder immutable initial ordinal reference list',actual,order);expect(new Set(actual).size).toBe(order.length);expect(await snapshotRows(String(captured.header.id))).toEqual(frozen);expect(await businessAndPreferenceSnapshot(a)).toEqual(before)
 const fresh=await request(a,'conversationList',{limit:100});expect(fresh.body.data.items.map((x:any)=>x.id)).toEqual(await orderedIds(a,ids))
},120000)

scenario('LARK-MSG-M1-EXTRA-023 / TC-MSG-LIST-FILTER,CURSOR,LABEL-ASSIGN: unread, marked, completed and label membership remain the first-screen set while each returned projection is current',async()=>{
 for(const filter of ['unread','marked','completed','label']as const){
  const a=await person(),b=await person(a.tenant),ids=[await group(a,[b],filter+' A'),await group(a,[b],filter+' B'),await group(a,[b],filter+' C')],original=ids.slice(0,2)
  let labelId:string|undefined
  if(filter==='unread'){await incomingMessage(a,b,original[0]!);await incomingMessage(a,b,original[1]!)}
  else if(filter==='label')labelId=await label(a,'Frozen label',original)
  else for(const id of original)await preferences(a,id,filter==='marked'?{marked:true}:{completed:true})
  const query:Record<string,unknown>={filter:filter==='label'?'all':filter,limit:1,...(labelId?{label_id:labelId}:{})},order=await orderedIds(a,original),beforeIds=(await listSnapshots(a)).map(row=>String(row.id)),first=await request(a,'conversationList',query)
  expect(first.body).toMatchObject({ok:true});expect(first.body.data.items.map((x:any)=>x.id)).toEqual([order[0]]);const captured=await assertNewSnapshot(a,beforeIds,order,1,false,{filter:filter==='label'?'all':filter,...(labelId?{label_id:labelId}:{})}),frozen=await snapshotRows(String(captured.header.id))
  if(filter==='unread'){
   for(const id of original){const c=await storedConversation(a,id);await db.admin`UPDATE feishu_admin.msg_personal_state SET last_read_seq=1,manual_unread=FALSE,row_version=row_version+1 WHERE participant_id=${c.participant_id}`}
   await incomingMessage(a,b,ids[2]!)
  }else if(filter==='label'){
   if(labelId===undefined)throw new Error('Label snapshot fixture must have its created public ID');
   const[l]=await db.admin`SELECT id FROM feishu_admin.msg_label WHERE public_id=${labelId}`;await db.admin`DELETE FROM feishu_admin.msg_label_conversation WHERE label_id=${l!.id}`;const c=await storedConversation(a,ids[2]!);await db.admin`INSERT INTO feishu_admin.msg_label_conversation(public_id,label_id,conversation_id) VALUES(${randomUUID()},${l!.id},${c.id})`
  }else{
   for(const id of original)await preferences(a,id,filter==='marked'?{marked:false}:{completed:false});await preferences(a,ids[2]!,filter==='marked'?{marked:true}:{completed:true})
  }
  const before=await businessAndPreferenceSnapshot(a),second=await request(a,'conversationList',{...query,cursor:first.body.data.next_cursor});expect(second.body).toMatchObject({ok:true,data:{next_cursor:null}});expect(second.body.data.items.map((x:any)=>x.id)).toEqual([order[1]]);if(filter==='unread')expect(second.body.data.items[0].unread_count).toBe(0)
  assertLarkApiData('conversationList',filter+' only fixes initial membership; later matching rows never enter the frozen set',[...first.body.data.items,...second.body.data.items].map((x:any)=>x.id),order);expect(await businessAndPreferenceSnapshot(a)).toEqual(before);expect(await snapshotRows(String(captured.header.id))).toEqual(frozen)
  const fresh=await request(a,'conversationList',{...query,limit:100});expect(fresh.body).toMatchObject({ok:true,data:{next_cursor:null}});expect(fresh.body.data.items.map((x:any)=>x.id)).toEqual([ids[2]])
 }
},240000)

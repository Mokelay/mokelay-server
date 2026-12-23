import { createHash,createHmac,hkdfSync,randomBytes,randomUUID } from 'node:crypto'
import { createServer,type Server } from 'node:http'
import { readFile } from 'node:fs/promises'
import { startLarkWeb,stopLarkProcess } from './lark-process'
import { createApp,createRouter,toNodeListener } from 'h3'
import nodeAdapter from 'crossws/adapters/node'
import { beforeAll,afterAll,afterEach,expect,vi } from 'vitest'
import { executeDatasourceTransaction } from 'mokelay-server-core/utils/db'
import { createLarkApplication } from '../../server/utils/lark/application'
import { messengerProtocol,messengerSocketPath } from '../../server/utils/lark/messenger-ws-commands'
import { createLarkRealtimeHooks } from '../../server/utils/lark/lark-socket'
import { realtimeTicketUuid } from '../../server/utils/lark/messenger-m3-entry'
import { createLarkMysqlTestDatabase } from './lark-mysql'
import { messengerTicketRelease } from './messenger-ticket-release'
import { recordLarkEvidence,assertLarkApiData,auditedFetch } from './lark-evidence'

const lookup=randomBytes(32),csrf=randomBytes(32),master=randomBytes(32)
const mac=Buffer.from(hkdfSync('sha256',master,messengerProtocol,'lark.messenger.ticket.hash',32))
const hash=(ticket:string)=>createHmac('sha256',mac).update(messengerProtocol+':'+ticket).digest('base64url')
let db:Awaited<ReturnType<typeof createLarkMysqlTestDatabase>>,server:Server,base:string
let web:Awaited<ReturnType<typeof startLarkWeb>>|undefined
let release:Awaited<ReturnType<typeof messengerTicketRelease>>
let transport:ReturnType<typeof createLarkRealtimeHooks>
const connections=new Set<WebSocket>()
const faults:{beforeCommit?:(()=>Promise<void>),beforeMessageCommit?:(()=>Promise<void>)}={}
export function realtimeFixture(business=false,packaged=false,candidate?:()=>ReturnType<typeof messengerTicketRelease>) {
let application:ReturnType<typeof createLarkApplication>
beforeAll(async()=>{
  db=await createLarkMysqlTestDatabase()
  for (const [key,value] of Object.entries({
    LARK_MESSENGER_CURSOR_KEY_B64:randomBytes(32).toString('base64'),LARK_AUTH_LOOKUP_KEY_B64:lookup.toString('base64'),LARK_AUTH_CSRF_KEY_B64:csrf.toString('base64'),
    LARK_MESSENGER_TICKET_KEY_B64:master.toString('base64'),LARK_AUTH_NATIVE_AUTHORIZE_URL:'https://auth.test/authorize',
    LARK_AUTH_NATIVE_CLIENTS:JSON.stringify([{client_id:'host.ios',platform:'ios',redirect_uris:['https://native.test/callback']}]),
  })) vi.stubEnv(key,value)
  if (packaged) {
    const bytes=await readFile('server/assets/lark/manifest.json')
    const manifest=JSON.parse(bytes.toString()) as Awaited<ReturnType<typeof messengerTicketRelease>>['manifest']
    release={manifest,readAsset:async path=>readFile('server/assets/lark/'+path,'utf8')}
    const nativeEntry=manifest.http.find(e=>e.origin.operationId==='NATIVE_AUTH_AUTHORIZE')!
    const env:NodeJS.ProcessEnv={...process.env,LARK_AUTH_NATIVE_AUTHORIZE_URL:'https://auth.example.test'+nativeEntry.path,
      LARK_ORGANIZATION_CURSOR_KEY_B64:randomBytes(32).toString('base64'),LARK_ORGANIZATION_FIELD_KEY_B64:randomBytes(32).toString('base64')}
    delete env.LARK_ASSET_DIR
    web=await startLarkWeb(env)
    base=web.base
    return
  }
  release=await (candidate?candidate():messengerTicketRelease(business))
  if((process.env.LARK_MESSENGER_RELEASE||process.env.LARK_TASKS_RELEASE||process.env.LARK_CALENDAR_RELEASE||process.env.LARK_DOCS_RELEASE)&&candidate){
    const nativeEntry=release.manifest.http.find(e=>e.origin.operationId==='NATIVE_AUTH_AUTHORIZE')!
    vi.stubEnv('LARK_AUTH_NATIVE_AUTHORIZE_URL','https://auth.example.test'+nativeEntry.path)
    vi.stubEnv('LARK_ORGANIZATION_CURSOR_KEY_B64',randomBytes(32).toString('base64'))
    vi.stubEnv('LARK_ORGANIZATION_FIELD_KEY_B64',randomBytes(32).toString('base64'))
  }
  const app=createLarkApplication({readAsset:release.readAsset,runtime:{
    executeTransaction:(ds,cb,options)=>executeDatasourceTransaction(ds,async execute=>{
      const value=await cb(execute)
      if (faults.beforeCommit&&value&&typeof value==='object'&&'credentialKind' in value&&value.credentialKind==='realtime') await faults.beforeCommit()
      if (faults.beforeMessageCommit&&value&&typeof value==='object'&&'event_seq' in value&&'seq' in value) await faults.beforeMessageCommit()
      return value
    },options),
  }})
  application=app
  await app.snapshot()
  const h3=createApp(),router=createRouter()
  router.use('/api/lark/:apiJsonUuid',app.handler)
  h3.use(router)
  server=createServer(toNodeListener(h3))
  transport=createLarkRealtimeHooks(app,()=>true,500)
  const adapter=nodeAdapter({...h3.websocket,hooks:transport.hooks,serverOptions:transport.serverOptions})
  server.on('upgrade',(req,socket,head)=>{void adapter.handleUpgrade(req,socket,head)})
  await new Promise<void>((done,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',done)})
  base='http://127.0.0.1:'+(server.address() as {port:number}).port
  vi.stubEnv('LARK_PUBLIC_ORIGINS',base)
},120000)
afterEach(()=>{
  faults.beforeCommit=undefined;faults.beforeMessageCommit=undefined
  if (release) release.manifest.status='published'
  for(const connection of connections)connection.close()
  connections.clear()
})
afterAll(async()=>{
  if(web)await stopLarkProcess(web.child)
  transport?.stop()
  if(server){server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()))}
  await db?.close()
  vi.unstubAllEnvs()
})
async function actor(tenantId?:string){
  const [tenant]=tenantId?[{id:tenantId}]:await db.admin`INSERT INTO feishu_admin.tenant(code,name) VALUES(${randomUUID()},'Messenger realtime') RETURNING id`
  const t=String(tenant!.id), context=randomUUID(),native=randomUUID(),browser=randomUUID(),device=randomUUID()
  const [member]=await db.admin`INSERT INTO feishu_admin.member(tenant_id,public_id,display_name,account_status) VALUES(${t},${randomUUID()},'realtime','active') RETURNING id`
  const m=String(member!.id)
  const [account]=await db.admin`INSERT INTO feishu_admin.tenant_account(tenant_id,member_id,status) VALUES(${t},${m},'active') RETURNING id`
  const a=String(account!.id)
  await db.admin`INSERT INTO feishu_admin.tenant_account_credential(tenant_id,tenant_account_id,kind,credential_key,status,verifier,enabled_at) VALUES(${t},${a},'password',${randomUUID()},'enabled','fixture',now())`
  const browserSecret=randomBytes(32).toString('base64url'),secret=randomBytes(32).toString('base64url'),access='nat_'+randomBytes(32).toString('base64url')
  const [b]=await db.admin`INSERT INTO feishu_admin.browser_session(public_id,binding_hash,display_name,expires_at) VALUES(${browser},${createHash('sha256').update(browserSecret).digest('hex')},'test',now()+interval '1 day') RETURNING id`
  const [s]=await db.admin`INSERT INTO feishu_admin.login_session(public_id,tenant_id,member_id,tenant_account_id,browser_session_id,token_hash,auth_method,expires_at,token_family_id,auth_version,auth_level,auth_time,absolute_expires_at,idle_expires_at) VALUES(${context},${t},${m},${a},${b!.id},${createHash('sha256').update(secret).digest('hex')},'password',now()+interval '1 hour',${randomUUID()},1,'single',now(),now()+interval '1 day',now()+interval '1 hour') RETURNING id`
  const [d]=await db.admin`INSERT INTO feishu_admin.managed_device(public_id,tenant_id,member_id,device_key,platform) VALUES(${device},${t},${m},${randomUUID()},'ios') RETURNING id`
  const [n]=await db.admin`INSERT INTO feishu_admin.login_session(public_id,tenant_id,member_id,tenant_account_id,device_id,client_kind,native_client_id,token_hash,auth_method,expires_at,token_family_id,auth_version,auth_level,auth_time,absolute_expires_at,idle_expires_at) VALUES(${native},${t},${m},${a},${d!.id},'ios','host.ios',${randomUUID()},'password',now()+interval '1 hour',${randomUUID()},1,'single',now(),now()+interval '1 day',now()+interval '1 hour') RETURNING id`
  await db.admin`INSERT INTO feishu_admin.native_access_token(tenant_id,session_id,token_hash,auth_version,audience,expires_at) VALUES(${t},${n!.id},${createHmac('sha256',lookup).update('lark.auth.native.access.v1:'+access).digest('base64url')},1,'mokelay.workspace',now()+interval '5 minutes')`
  return {t,m,a,context,native,browser,device,webId:String(s!.id),nativeId:String(n!.id),browserId:String(b!.id),
    cookie:{cookie:'__Host-auth_browser='+browserSecret+'; __Host-auth_'+context+'='+secret,'x-account-context':context,'x-csrf-token':createHmac('sha256',csrf).update('lark.auth.csrf.v1:'+browserSecret).digest('base64url'),origin:base},bearer:{authorization:'Bearer '+access}}
}
type Actor=Awaited<ReturnType<typeof actor>>
async function issue(p:Actor,native=false,key:string=randomUUID(),body:object={device_id:native?p.device:p.browser},headers:Record<string,string>=native?p.bearer:p.cookie) {
  const path='/api/lark/'+realtimeTicketUuid
  const response=await auditedFetch(base+path,{method:'POST',headers:{...headers,'content-type':'application/json','Idempotency-Key':key},body:JSON.stringify(body)})
  expect(response.status).toBe(200)
  const data=await response.json()
  if(data.ok) {
    const [row]=await db.admin.unsafe('SELECT context_id,device_id,identity_tenant_id,member_id,auth_version,row_version,consumed_at,TIMESTAMPDIFF(MICROSECOND,created_at,expires_at) AS ttl FROM feishu_admin.msg_connection_ticket WHERE ticket_hash=?',[hash(data.data.ticket)])
    assertLarkApiData('realtimeTicket','Exact protected HMAC lookup, device, session, actor, 60-second lifetime and original unconsumed row',row,
      {context_id:native?p.native:p.context,device_id:native?p.device:p.browser,identity_tenant_id:p.t,member_id:p.m,auth_version:'1',row_version:'1',consumed_at:null,ttl:'60000000'})
    const [receipt]=await db.admin`SELECT operation_id,target_key,state,result_json,request_hash FROM feishu_admin.msg_idempotency WHERE identity_tenant_id=${p.t} AND member_id=${p.m} AND idempotency_key=${key}`
    assertLarkApiData('realtimeTicket','Keyed receipt binds the device digest and never caches the secret',receipt,
      {operation_id:'realtimeTicket',target_key:native?p.native:p.context,state:'completed',result_json:null,request_hash:createHash('sha256').update(JSON.stringify(body)).digest('hex')})
  }
  return data
}
async function minted(p:Actor,native=false,key?:string) {
  const data=await issue(p,native,key)
  expect(data).toMatchObject({ok:true,data:{protocol:messengerProtocol,ws_path:messengerSocketPath}})
  return data.data.ticket as string
}
async function snapshot(p:Actor) {
  const tickets=await db.admin`SELECT public_id,device_id,member_id,context_id,consumed_at,row_version FROM feishu_admin.msg_connection_ticket WHERE identity_tenant_id=${p.t} ORDER BY id`
  const receipts=await db.admin`SELECT public_id,request_hash,state,result_json,row_version FROM feishu_admin.msg_idempotency WHERE identity_tenant_id=${p.t} ORDER BY id`
  recordLarkEvidence('database',{tickets,receipts})
  return {tickets,receipts}
}
async function connect() {
  const ws=new WebSocket(base.replace('http','ws')+messengerSocketPath,messengerProtocol)
  connections.add(ws)
  const frames:any[]=[]
  let closed:number|undefined
  ws.addEventListener('message',evt=>{
    const frame=JSON.parse(String(evt.data))
    frames.push(frame)
    recordLarkEvidence('websocket',{direction:'out',frame,
      ...(['error','sync.required'].includes(frame.type)&&/^[A-Z][A-Z_0-9]+$/.test(frame.payload?.code)
        ? {businessError:frame.payload.code}:{})})
  })
  ws.addEventListener('close',evt=>{closed=evt.code})
  await new Promise<void>((done,reject)=>{
    ws.addEventListener('open',()=>done(),{once:true})
    ws.addEventListener('error',()=>reject(new Error('Upgrade failed')),{once:true})
  })
  function send(type:string,payload:object,request_id:string=randomUUID()) {
    const frame={type,payload,request_id}
    recordLarkEvidence('websocket',{direction:'in',frame})
    ws.send(JSON.stringify(frame))
    return frame.request_id
  }
  async function receive(index=0) {
    await vi.waitFor(()=>expect(frames.length).toBeGreaterThan(index),{timeout:4200,interval:20})
    return frames[index]
  }
  return {ws,send,receive,frames,closed:()=>closed}
}
async function authenticate(ticket:string,device_id:string) {
  const socket=await connect()
  const id=socket.send('authenticate',{ticket,device_id})
  const frame=await socket.receive()
  expect(frame.request_id).toBe(id)
  return {...socket,frame}
}

return {actor,issue,minted,snapshot,connect,authenticate,faults,get app(){return application},
  get base(){return base},get database(){return db},get release(){return release}}
}
export type RealtimeTestActor = Awaited<ReturnType<ReturnType<typeof realtimeFixture>['actor']>>

import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { createApp, createRouter, toNodeListener } from 'h3'
import { roleProbe, expectRoleDenied } from '../helpers/lark-role-probe'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { authService } from '../helpers/lark-auth'
import { createLarkApplication } from '../../server/utils/lark/application'
import { auditedFetch as fetch, recordLarkEvidence } from '../helpers/lark-evidence'
let service:Awaited<ReturnType<typeof authService>>,web:Awaited<ReturnType<typeof roleProbe>>,worker:Awaited<ReturnType<typeof roleProbe>>
const applications={} as Record<'optional'|'deferred',ReturnType<typeof createLarkApplication>>
beforeAll(async()=>{
 service=await authService();web=await roleProbe();worker=await roleProbe(service.db.workerUrl)
 // Compile both complete release variants during startup. Per-request budgets
 // and the fifteen-second identity isolation test remain unchanged. Three
 // independently preflighted release variants need their own aggregate setup budget.
 const uuid='test_session_credential_probe'
 const definition={schemaVersion:2,module:'auth',uuid,method:'POST',request:{header:[],query:[],body:[]},blocks:[{uuid:'starter',nextBlock:'identity'},{uuid:'identity',functionName:'assert',inputs:{condition:{template:'{{identity}}',processors:['not_null']},code:'UNAUTHENTICATED'},outputs:[],nextBlock:null}],response:{authenticated:true}}
 const bytes=JSON.stringify(definition),original=JSON.parse(await readFile('server/assets/lark/manifest.json','utf8'))
 for(const mode of ['optional','deferred'] as const){
 const application=createLarkApplication({readAsset:async path=>{
  if(path==='apis/'+uuid+'.json')return bytes
  if(path!=='manifest.json')return readFile(resolve('server/assets/lark',path))
  return JSON.stringify({...original,releaseId:'test-session-context-'+mode,assets:[...original.assets,{path:'apis/'+uuid+'.json',sha256:createHash('sha256').update(bytes).digest('hex'),kind:'endpoint',uuid,module:'auth'}],http:[...original.http,{uuid,module:'auth',method:'POST',path:'/api/lark/'+uuid,auth:'browser',accountContext:mode,transport:'json',origin:{method:'POST',path:'/test/session-probe',operationId:'TEST_SESSION_PROBE'}}]})
 }})
 applications[mode]=application;await application.snapshot()
 }
},120000)
afterAll(async()=>{if(web)await web.close();if(worker)await worker.close();if(service)await service.close()})
it('LARK-SESSION-ROUTE-001: current and historical credentials route only their bound browser; old tokens never authenticate ordinary requests',async()=>{
 const b=await service.browser(),other=await service.browser(),a=await service.account(b,{provenPassword:true}),old=randomBytes(32).toString('base64url'),oldHash=createHash('sha256').update(old).digest('hex'),currentHash=createHash('sha256').update(a.secret).digest('hex')
 await service.db.admin`UPDATE feishu_admin.login_session SET generation=2 WHERE id=${a.session.id}`
 await service.db.admin`INSERT INTO feishu_admin.session_refresh_token(tenant_id,session_id,generation,token_hash,issued_at,consumed_at,retry_until,expires_at) VALUES (${a.tenant.id},${a.session.id},1,${oldHash},now()-interval '1 minute',now(),now()+interval '5 seconds',now()+interval '1 day')`
 for(const hash of [oldHash,currentHash]){
  expect(await web.call('resolve_web_credential_route',[a.session.public_id,b.id,hash])).toEqual([{tenant_id:a.tenant.id}])
  expect(await web.call('resolve_web_credential_route',[a.session.public_id,other.id,hash])).toHaveLength(0)
 }
 expect(await web.call('resolve_web_credential_route',[a.session.public_id,b.id,'0'.repeat(64)])).toHaveLength(0)
 expect(await web.call('resolve_web_session_route',[a.session.public_id,b.id,oldHash])).toHaveLength(0)
 await expectRoleDenied(worker.call('resolve_web_credential_route',[a.session.public_id,b.id,oldHash]))
 recordLarkEvidence('database',{boundary:'historical token reveals only its browser-bound partition; Worker execute denied',sessionId:a.session.public_id})
})
it('LARK-SESSION-ROUTE-002: deferred account context preserves browser authentication and never promotes a supplied cookie to identity',async()=>{
 const b=await service.browser(),a=await service.account(b,{provenPassword:true}),uuid='test_session_credential_probe'
 let mode:'optional'|'deferred'='optional'
 const app=createApp(),router=createRouter();router.use('/api/lark/:apiJsonUuid',event=>applications[mode].handler(event));app.use(router)
 const server=createServer(toNodeListener(app));await new Promise<void>(done=>server.listen(0,'127.0.0.1',done));const base=`http://127.0.0.1:${(server.address() as {port:number}).port}`,oldOrigins=process.env.LARK_PUBLIC_ORIGINS;process.env.LARK_PUBLIC_ORIGINS=base
 const send=async(cookie=a.cookie,csrf=b.csrf)=>await(await fetch(base+'/api/lark/'+uuid,{method:'POST',headers:{'content-type':'application/json',origin:base,cookie,'x-csrf-token':csrf,'x-account-context':a.session.public_id},body:'{}'})).json()
 try{
  expect(await send()).toMatchObject({ok:true,data:{authenticated:true}})
  mode='deferred';expect(await send()).toMatchObject({ok:false,error:{code:'UNAUTHENTICATED'}})
  expect(await send(a.cookie,'x'.repeat(43))).toMatchObject({ok:false,error:{code:'CSRF_INVALID'}})
  expect(await send('__Host-auth_'+a.session.public_id+'='+a.secret)).toMatchObject({ok:false,error:{code:'UNAUTHENTICATED'}})
 }finally{await new Promise<void>(done=>server.close(()=>done()));process.env.LARK_PUBLIC_ORIGINS=oldOrigins}
},15000)

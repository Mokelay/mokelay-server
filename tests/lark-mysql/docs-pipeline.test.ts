import {createHash,randomBytes,randomUUID} from 'node:crypto'
import {readFile} from 'node:fs/promises'
import {expect,it,vi} from 'vitest'
import type {ApplicationRelease} from 'mokelay-server-core/utils/application-release'
import * as Y from 'yjs'
import {login} from '../helpers/messenger-m2-login'
import {assertLarkApiData,auditedFetch,recordLarkEvidence,recordTestRelease} from '../helpers/lark-evidence'
import {createLarkMysqlTestDatabase} from '../helpers/lark-mysql'
import {startLarkWeb,startLarkWorker,stopLarkProcess} from '../helpers/lark-process'

it('DOC-PACK-01 / packaged credential login, document creation, ticket, WebSocket append, HTTP replay, Worker snapshot and receipt',async()=>{
 const db=await createLarkMysqlTestDatabase()
 let web:Awaited<ReturnType<typeof startLarkWeb>>|undefined,worker:Awaited<ReturnType<typeof startLarkWorker>>|undefined
 let peer:WebSocket|undefined
 try{
   const bytes=await readFile('server/assets/lark/manifest.json','utf8'),manifest=JSON.parse(bytes) as ApplicationRelease
   recordTestRelease(manifest.releaseId,createHash('sha256').update(bytes).digest('hex'))
   if(process.env.LARK_DOCS_RELEASE)expect(manifest.releaseId).toBe(process.env.LARK_DOCS_RELEASE)
   const path=(id:string)=>manifest.http.find(x=>x.origin.operationId===id&&x.module===(id.startsWith('doc')?'docs':'auth'))!.path
   const [org]=await db.admin`INSERT INTO feishu_admin.tenant(code,name) VALUES(${randomUUID()},'Docs pipeline') RETURNING id`
   const tenantId=String(org!.id)
   const env:NodeJS.ProcessEnv={...process.env,LARK_AUTH_NATIVE_AUTHORIZE_URL:'https://auth.example.test'+path('NATIVE_AUTH_AUTHORIZE'),
     LARK_AUTH_NATIVE_CLIENTS:JSON.stringify([{client_id:'host.ios',platform:'ios',redirect_uris:['https://native.test/callback']}])}
   for(const k of ['ORGANIZATION_CURSOR','ORGANIZATION_FIELD','MESSENGER_CURSOR','MESSENGER_TICKET','TASKS_CURSOR','CALENDAR_CURSOR','DOCS_CURSOR'])
     env['LARK_'+k+'_KEY_B64']=randomBytes(32).toString('base64')
   delete env.LARK_ASSET_DIR
   web=await startLarkWeb(env)
   const base=web.base,route=(id:string)=>base+path(id)
   const owner=await login(db.admin,base,route,tenantId)
   async function post(id:string,body:Record<string,unknown>){
     const result=await auditedFetch(route(id),{method:'POST',headers:{...owner.cookie,'content-type':'application/json','idempotency-key':randomUUID()},body:JSON.stringify(body)})
     const value=await result.json()
     expect(value,id+' '+JSON.stringify(value.error)).toMatchObject({ok:true})
     return value.data
   }
   const space=await post('docSpaceCreate',{name:'Personal',kind:'personal'})
   const doc=await post('docCreate',{space_id:space.id,kind:'document',title:'Packaged collaboration'})
   const resource_id=doc.id
   const issued=await post('docTicketCreate',{resource_id})
   const ws=peer=new WebSocket(issued.websocket_url,{protocols:['docs.realtime.v1'],headers:{origin:base}} as unknown as string[])
   const frames:any[]=[]
   let close=0
   ws.onclose=e=>{close=e.code}
   ws.onmessage=e=>{
     const frame=JSON.parse(String(e.data))
     frames.push(frame)
     recordLarkEvidence('websocket',{direction:'out',frame:frame.type==='content'?{...frame,payload:'[REDACTED]'}:frame})
   }
   async function receive(type:string){
     await vi.waitFor(()=>expect(frames.some(item=>item.type===type),'waiting for '+type+', closed '+close).toBe(true),{timeout:10000,interval:50})
     return frames.find(item=>item.type===type)
   }
   await new Promise<void>((resolve,reject)=>{ws.onopen=()=>resolve();ws.onerror=()=>reject(new Error('Packaged WebSocket unavailable'))})
   recordLarkEvidence('websocket',{direction:'in',frame:{type:'hello',ticket:'[REDACTED]'}})
   ws.send(JSON.stringify({type:'hello',ticket:issued.ticket}))
   expect(await receive('sync')).toMatchObject({epoch:1,after_seq:0})
   const local=new Y.Doc(),block={type:'paragraph',id:randomUUID(),text:'verified packaged projection'}
   local.getArray('blocks').push([block])
   const cmd={epoch:1,update_id:randomUUID(),payload:Buffer.from(Y.encodeStateAsUpdate(local)).toString('base64')}
   ws.send(JSON.stringify({type:'update',...cmd}))
   recordLarkEvidence('websocket',{direction:'in',frame:{type:'update',...cmd,payload:'[REDACTED]'}})
   const ack=await receive('ack')
   expect(ack).toMatchObject({epoch:1,seq:1,update_id:cmd.update_id,persisted:true})
   const [committed]=await db.admin`SELECT u.public_id,c.head_seq,u.payload_hash,c.block_count FROM feishu_admin.doc_update u
     JOIN feishu_admin.doc_content c ON c.resource_id=u.resource_id AND c.epoch=u.epoch WHERE u.update_id=${cmd.update_id}`
   expect(committed).toEqual({public_id:ack.request_id,head_seq:'1',payload_hash:createHash('sha256').update(Buffer.from(cmd.payload,'base64')).digest('hex'),block_count:1})
   const replay=await post('docUpdateAppend',{resource_id,...cmd})
   expect(ack).toEqual({type:'ack',...replay})
   ws.close()
   const snapshot=await post('docSync',{resource_id})
   expect(snapshot.content.document.blocks).toEqual([block])
   const [job]=await db.admin`SELECT public_id FROM feishu_admin.platform_job WHERE tenant_id=${tenantId} AND kind='docs.compact' AND state='pending' ORDER BY available_at LIMIT 1`
   await db.admin`UPDATE feishu_admin.platform_job SET available_at=NOW(6) WHERE public_id=${job!.public_id}`
   worker=await startLarkWorker({...env,LARK_WORKER_DATABASE_URL:db.workerUrl})
   const read=()=>db.admin`SELECT j.state,j.kind,j.attempts,v.reason,v.epoch,v.seq,(v.state_data=c.state_data) AS same_bytes
      FROM feishu_admin.platform_job j JOIN feishu_admin.platform_consumer_receipt r ON r.consumer=j.kind AND r.source_event_id LIKE CONCAT(j.public_id,':%')
      JOIN feishu_admin.doc_resource d ON d.tenant_id=j.tenant_id AND d.public_id=${resource_id}
      JOIN feishu_admin.doc_version v ON v.resource_id=d.id AND v.reason='auto'
      JOIN feishu_admin.doc_content c ON c.resource_id=d.id WHERE j.public_id=${job!.public_id}`
   await vi.waitFor(async()=>expect(await read()).toHaveLength(1),{timeout:25000,interval:300})
   const completed=await read()
   assertLarkApiData('docUpdateAppend','Packaged identity, persisted WS write, HTTP replay and autonomous snapshot match',
       completed.map(x=>({...x,same_bytes:Number(x.same_bytes),attempts:Number(x.attempts)})),
       [{kind:'docs.compact',state:'succeeded',attempts:1,reason:'auto',epoch:'1',seq:'1',same_bytes:1}])
   recordLarkEvidence('worker',{event:'completed',kind:'docs.compact',result:completed,runtime:'packaged Web + Worker',
     state:'succeeded',releaseId:manifest.releaseId,webStartupMs:web.startupMs,workerStartupMs:worker.startupMs,receipt:completed[0]})
   recordLarkEvidence('database',{committed,completed,webReadyMs:web.startupMs,workerReadyMs:worker.startupMs})
 } finally {
   peer?.close()
   if(worker)await stopLarkProcess(worker.child)
   if(web)await stopLarkProcess(web.child)
   await db.close()
 }
},240000)

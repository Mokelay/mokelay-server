import {randomUUID} from 'node:crypto'
import {it,expect,vi,afterEach} from 'vitest'
import * as Y from 'yjs'
import {docsFixture,type DocsActor} from '../helpers/docs-fixture'
import {assertLarkApiData,recordLarkEvidence} from '../helpers/lark-evidence'
import {docsPath,docsProtocol} from '../../server/utils/lark/docs-socket'

const f=docsFixture(['docTicketCreate','docUpdateAppend','docUpdatesGet','docVersionCreate','docVersionRestore'],{realtime:true})
const success=(v:any)=>{expect(v,JSON.stringify(v)).toMatchObject({ok:true});return v.data}
const clients=new Set<WebSocket>()
afterEach(()=>{for(const client of clients)client.close();clients.clear()})
function update(text:string){
  const y=new Y.Doc()
  y.getArray('blocks').push([{id:randomUUID(),type:'paragraph',text}])
  return {epoch:1,payload:Buffer.from(Y.encodeStateAsUpdate(y)).toString('base64'),update_id:randomUUID()}
}
async function ticket(actor:DocsActor,resource_id:string){
  return success(await f.request(actor,'docTicketCreate',{resource_id})).ticket
}
async function connect(token:string){
  const ws=new WebSocket(f.base.replace('http:','ws:')+docsPath,{protocols:[docsProtocol],headers:{origin:f.base}} as unknown as string[])
  clients.add(ws)
  const frames:any[]=[]
  let closed=0
  ws.onclose=e=>{closed=e.code;recordLarkEvidence('websocket',{close:closed})}
  ws.onmessage=e=>{
    const frame=JSON.parse(String(e.data))
    frames.push(frame)
    recordLarkEvidence('websocket',{direction:'out',frame:frame.type==='content'?{...frame,payload:'[REDACTED]'}:frame})
  }
  await new Promise<void>((resolve,reject)=>{ws.onopen=()=>resolve();ws.onerror=()=>reject(new Error('Upgrade rejected'))})
  function send(frame:any){
    recordLarkEvidence('websocket',{direction:'in',frame:frame.type==='update'?{...frame,payload:'[REDACTED]'}:frame})
    ws.send(JSON.stringify(frame))
  }
  send({type:'hello',ticket:token})
  async function next(type:string){
    await vi.waitFor(()=>expect(frames.some(p=>p.type===type),'waiting for '+type+' (close '+closed+')').toBe(true),{interval:25,timeout:type==='ping'?28000:10000})
    return frames.splice(frames.findIndex(p=>p.type===type),1)[0]
  }
  const end=async(code:number)=>vi.waitFor(()=>expect(closed).toBe(code),{timeout:4500,interval:25})
  return {ws,send,frames,next,end}
}
it('Docs websocket consumes once, ACK follows commit, HTTP idempotent replay and missed wakeup backfill',async()=>{
 const {db,id,owner,editor,editorGrant,viewer,viewerGrant,resource_id}=await f.seed(),sql=db.admin
 const token=await ticket(editor,resource_id)
 const source=await connect(token)
 expect(await source.next('sync')).toMatchObject({epoch:1,after_seq:0})
 await (await connect(token)).end(4401)
 const passive=await connect(await ticket(viewer,resource_id))
 await passive.next('sync')
 const write=update('first')
 source.send({type:'update',...write})
 const ack=await source.next('ack')
 const [committed]=await sql`SELECT u.public_id,c.head_seq FROM feishu_admin.doc_update u JOIN feishu_admin.doc_content c
    ON c.resource_id=u.resource_id AND c.epoch=u.epoch WHERE u.resource_id=${id} AND u.update_id=${write.update_id}`
 assertLarkApiData('docUpdateAppend','WS ACK is bound to the committed MySQL update and document head',
    committed,{public_id:ack.request_id,head_seq:'1'})
 expect(await passive.next('content')).toMatchObject({...write,seq:1})
 expect(await source.next('content')).toMatchObject({...write,seq:1})
 const replay=success(await f.request(editor,'docUpdateAppend',{resource_id,...write}))
 expect(ack).toEqual({type:'ack',...replay})
 const missed=update('second')
 success(await f.request(owner,'docUpdateAppend',{resource_id,...missed}))
 expect(await passive.next('content')).toMatchObject({...missed,seq:2})
 expect(await source.next('content')).toMatchObject({...missed,seq:2})
 passive.send({type:'sync',after_seq:0,epoch:1})
 expect(await passive.next('sync')).toMatchObject({epoch:1,after_seq:0,reset_required:false})
 expect(await passive.next('content')).toMatchObject({...write,seq:1})
 expect(await passive.next('content')).toMatchObject({...missed,seq:2})
 source.send({type:'ping',nonce:'p'})
 expect(await source.next('pong')).toMatchObject({nonce:'p'})
 source.send({type:'presence',epoch:1,member_id:'spoofed',cursor:'cursor'})
 expect(await passive.next('presence')).toMatchObject({member_id:(await f.identity(editor)).member_id,cursor:'cursor'})
 await sql`DELETE FROM feishu_admin.doc_acl WHERE id=${viewerGrant.id}`
 passive.send({type:'ping',nonce:'denied'})
 expect(await passive.next('revoked')).toMatchObject({code:'FORBIDDEN'})
 await passive.end(4403)
 // A different writer's commit may wake the revoked editor, but must never
 // forward the writer's payload or let the editor reuse earlier permission.
 const writer=await connect(await ticket(owner,resource_id))
 expect(await writer.next('sync')).toMatchObject({epoch:1,after_seq:2})
 await sql`DELETE FROM feishu_admin.doc_acl WHERE id=${editorGrant.id}`
 const hidden=update('revoked')
 writer.send({type:'update',...hidden})
 const accepted=await writer.next('ack')
 expect(accepted).toMatchObject({epoch:1,seq:3,persisted:true,update_id:hidden.update_id})
 expect(await source.next('revoked')).toMatchObject({code:'FORBIDDEN'})
 await source.end(4403)
 expect(source.frames.some(frame=>frame.type==='content')).toBe(false)
 assertLarkApiData('docUpdateAppend','Third update is durable while the previous editor has no surviving grant',
    await sql`SELECT u.public_id,u.seq,a.public_id AS grant_id FROM feishu_admin.doc_update u
      LEFT JOIN feishu_admin.doc_acl a ON a.resource_id=u.resource_id AND a.id=${editorGrant.id}
      WHERE u.resource_id=${id} AND u.update_id=${hidden.update_id}`,
    [{public_id:accepted.request_id,seq:'3',grant_id:null}])
},45000)

it('Docs websocket / restore emits reset and invalidates all old tickets. A revoked login fails next ping',async()=>{
  const {db,id,owner,editor,viewer,resource_id}=await f.seed(),sql=db.admin
  const saved=success(await f.request(owner,'docVersionCreate',{resource_id,name:'before'}))
  const active=await connect(await ticket(editor,resource_id))
  await active.next('sync')
  const heartbeat=await active.next('ping')
  expect(heartbeat.nonce).toMatch(/^[a-f0-9-]{36}$/)
  active.send({type:'pong',nonce:heartbeat.nonce})
  const old=await ticket(viewer,resource_id)
  const [target]=await sql`SELECT row_version FROM feishu_admin.doc_resource WHERE id=${id}`
  const newDoc=success(await f.request(owner,'docVersionRestore',{resource_id,version_id:saved.id,confirm:true},{ifMatch:'"'+target!.row_version+'"'}))
  expect(newDoc.epoch).toBe(2)
  expect(await active.next('reset')).toEqual({type:'reset',epoch:2,reason:'restore'})
  await active.end(4409)
  await (await connect(old)).end(4401)
  const current=await connect(await ticket(viewer,resource_id))
  await current.next('sync')
  await sql`UPDATE feishu_admin.login_session SET revoked_at=NOW(6) WHERE id=${viewer.webId}`
  current.send({type:'ping',nonce:'closed'})
  await current.end(4401)
  expect(current.frames.some(m=>m.type==='pong')).toBe(false)
  const restored=await sql`SELECT c.epoch,s.revoked_at IS NOT NULL AS revoked
    FROM feishu_admin.doc_content c JOIN feishu_admin.login_session s ON s.tenant_id=c.tenant_id
    WHERE c.resource_id=${id} AND s.id=${viewer.webId}`
  assertLarkApiData('docVersionRestore','WS reset epoch matches persisted restore and the rejected viewer session is revoked',
    restored.map(row=>({epoch:Number(row.epoch),revoked:Number(row.revoked)})),[{epoch:newDoc.epoch,revoked:1}])
},65000)

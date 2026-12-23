import { createHash,randomBytes,randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { request } from 'node:http'
import { it,expect,vi } from 'vitest'
import { realtimeFixture,type RealtimeTestActor } from '../helpers/messenger-realtime-fixture'
import { auditedFetch,assertLarkApiData,recordLarkEvidence } from '../helpers/lark-evidence'
import { messengerSocketPath,messengerProtocol } from '../../server/utils/lark/messenger-ws-commands'

const fixture=realtimeFixture(true,true)
const sha=(text:Buffer)=>createHash('sha256').update(text).digest('hex')
async function call(actor:RealtimeTestActor,operation:string,body:object,key:string=randomUUID()){
  const entry=fixture.release.manifest.http.find(e=>e.origin.operationId===operation)!
  const response=await auditedFetch(fixture.base+entry.path,{method:'POST',headers:{...actor.cookie,
    'Content-Type':'application/json','Idempotency-Key':key},body:JSON.stringify(body)})
  expect(response.status).toBe(200)
  const json=await response.json()
  expect(json).toMatchObject({ok:true})
  return json.data
}
it('TC-MSG-REALTIME-ARTIFACT: distributed Node web role serves the reviewed 14-frame WebSocket release and the corresponding HTTP and SQL state',async()=>{
  const {manifest}=fixture.release
  const actual=JSON.parse((await readFile('server/assets/lark/ws/messenger.json')).toString())
  expect(manifest.assets.find(a=>a.path==='ws/messenger.json')).toMatchObject({
    kind:'websocket',module:'messenger',sha256:sha(await readFile('server/assets/lark/ws/messenger.json')),
  })
  expect(actual.frames).toHaveLength(14)
  for(const frame of actual.frames) {
    expect(manifest.assets.find(a=>a.path===frame.contract)).toMatchObject({
      kind:'contract',module:'messenger',sha256:sha(await readFile('server/assets/lark/'+frame.contract)),
    })
  }
  recordLarkEvidence('documentation',{releaseId:manifest.releaseId,manifest:sha(await readFile('server/assets/lark/manifest.json')),
    artifactEntry:sha(await readFile('.output/server/index.mjs')),protocol:actual.protocol,frameCount:actual.frames.length})
  const sql=fixture.database.admin
  const owner=await fixture.actor(),reader=await fixture.actor(owner.t)
  const [identity]=await sql`SELECT t.public_id AS tenant_id,m.public_id AS member_id FROM feishu_admin.tenant t JOIN feishu_admin.member m ON m.tenant_id=t.id WHERE t.id=${owner.t} AND m.id=${reader.m}`
  const {id}=await call(owner,'groupCreate',{name:'Packaged realtime',member_ids:[identity]})
  const [row]=await sql`SELECT c.id,c.next_event_seq,p.id AS pid,p.membership_version FROM feishu_admin.msg_conversation c JOIN feishu_admin.msg_participant p ON p.conversation_id=c.id WHERE c.public_id=${id} AND p.member_id=${reader.m}`
  const cid=String(row!.id),pid=String(row!.pid),epoch=String(row!.membership_version)
  const target={conversation_id:id,membership_version:epoch,after_event_seq:'0'}
  const sync=await call(reader,'syncBatch',{targets:[target]})
  assertLarkApiData('syncBatch','SQL snapshot and current device offered watermark match',sync.results[0].scanned_through_seq,(BigInt(String(row!.next_event_seq))-1n).toString())
  target.after_event_seq=sync.results[0].scanned_through_seq
  const nativeTicket=await fixture.minted(owner,true)
  const writer=await fixture.authenticate(nativeTicket,owner.device)
  const client=await fixture.authenticate(await fixture.minted(reader),reader.browser)
  expect(writer.frame.type).toBe('session.ready')
  expect(client.frame.type).toBe('session.ready')
  const duplicate=await fixture.authenticate(nativeTicket,owner.device)
  expect(duplicate.frame).toMatchObject({type:'error',payload:{code:'TICKET_ALREADY_CONSUMED'}})
  await vi.waitFor(()=>expect(duplicate.closed()).toBe(4401))
  const command={type:'text',client_message_id:randomUUID(),content:{schema_version:1,blocks:[{node_id:'p',type:'paragraph',children:[{node_id:'s',type:'text',text:'packaged'}]}]}}
  const messageKey=writer.send('message.send',{conversation_id:id,command})
  const ack=await writer.receive(1)
  expect(ack).toMatchObject({type:'message.persisted',request_id:messageKey,payload:{status:'persisted',version:1,conversation_id:id,seq:'1',client_message_id:command.client_message_id}})
  const [stored]=await sql`SELECT m.public_id,m.seq,m.body_json,m.client_message_id,e.public_id AS event_id,e.event_seq FROM feishu_admin.msg_message m JOIN feishu_admin.msg_event e ON e.message_id=m.id WHERE m.conversation_id=${cid}`
  const replay=await call(owner,'messageSend',{...command,conversation_id:id},messageKey)
  assertLarkApiData('messageSend','Node HTTP replay, committed WS acknowledgement and one persistent MySQL event agree',stored,
    {public_id:replay.id,seq:ack.payload.seq,body_json:command.content,client_message_id:command.client_message_id,
      event_id:stored!.event_id,event_seq:ack.payload.event_seq})
  expect(replay.id).toBe(ack.payload.message_id)
  client.send('session.resume',{targets:[target],active_conversations:[id]})
  const event=await client.receive(1)
  expect(event).toMatchObject({type:'event',payload:{event_seq:stored!.event_seq,event_id:stored!.event_id,resource_id:stored!.public_id,conversation_id:id}})
  const delivery={conversation_id:id,device_id:reader.browser,membership_version:epoch,delivered_event_seq:stored!.event_seq}
  const deliveryKey=client.send('delivery.ack',delivery)
  const pulse=client.send('ping',{nonce:'committed'})
  expect(await client.receive(2)).toEqual({type:'pong',request_id:pulse,payload:{nonce:'committed'}})
  const response=await call(reader,'deliveryAck',delivery,deliveryKey)
  const [cursor]=await sql`SELECT device_id,delivered_event_seq,offered_event_seq,row_version FROM feishu_admin.msg_device_cursor WHERE participant_id=${pid}`
  assertLarkApiData('deliveryAck','Confirmed delivery cursor belongs to this authenticated device',cursor,
    {device_id:reader.browser,delivered_event_seq:stored!.event_seq,offered_event_seq:stored!.event_seq,row_version:String(response.version)})
  const read={membership_version:epoch,ranges:[{start_seq:'1',end_seq:'1'}]}
  const readKey=client.send('read.update',{conversation_id:id,command:read})
  const receipt=await client.receive(3)
  expect(receipt).toMatchObject({type:'read.state',payload:{conversation_id:id,ranges:read.ranges,last_read_seq:'1',unread_count:0}})
  const current=await call(reader,'readUpdate',{conversation_id:id,...read},readKey)
  expect(current).toEqual(receipt.payload)
  assertLarkApiData('readUpdate','HTTP and WS exact ranges equal current MySQL epoch',await sql`SELECT start_seq,end_seq FROM feishu_admin.msg_read_range WHERE participant_id=${pid} AND membership_version=${epoch}`,current.ranges)
  const recovered=await fixture.authenticate(await fixture.minted(reader),reader.browser)
  recovered.send('session.resume',{targets:[target],active_conversations:[]})
  expect(await recovered.receive(1)).toMatchObject({type:'conversation.changed',payload:{conversation_id:id,membership_version:epoch}})
  recovered.send('session.resume',{targets:[{...target,after_event_seq:'9223372036854775807'}],active_conversations:[id]})
  expect(await recovered.receive(2)).toMatchObject({type:'sync.required',payload:{code:'SYNC_REQUIRED',reason:'expired'}})
},45000)

it('TC-MSG-REALTIME-UPGRADE: rejects URL credentials, mixed account headers, wrong Origin and foreign subprotocols before upgrade',async()=>{
  async function reject(path:string,headers:Record<string,string>) {
    const code=await new Promise<number>((resolve,reject)=>{
      const req=request(fixture.base+path,{headers:{
        Connection:'Upgrade',Upgrade:'websocket','Sec-WebSocket-Version':'13','Sec-WebSocket-Key':randomBytes(16).toString('base64'),
        'Sec-WebSocket-Protocol':messengerProtocol,...headers,
      }},res=>{res.resume();resolve(res.statusCode!)})
      req.once('upgrade',(_,sock)=>{sock.destroy();resolve(101)})
      req.once('error',reject)
      req.setTimeout(3000,()=>req.destroy(new Error('Upgrade timed out')))
      req.end()
    })
    recordLarkEvidence('websocket',{direction:'upgrade',status:code})
    return code
  }
  expect(await reject(messengerSocketPath+'?ticket=not-a-credential',{})).toBe(400)
  expect(await reject(messengerSocketPath,{'X-Account-Context':randomUUID()})).toBe(400)
  expect(await reject(messengerSocketPath,{'Sec-WebSocket-Protocol':'unsupported'})).toBe(400)
  expect(await reject(messengerSocketPath,{Origin:'https://untrusted.example.invalid'})).toBe(403)
})

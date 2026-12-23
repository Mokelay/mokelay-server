import { randomUUID } from 'node:crypto'
import { expect,it } from 'vitest'
import { auditedFetch,assertLarkApiData,recordLarkEvidence } from '../helpers/lark-evidence'
import { realtimeFixture,type RealtimeTestActor as Actor } from '../helpers/messenger-realtime-fixture'
import { pushRelease } from '../helpers/messenger-push-release'
import { messengerTicketRelease } from '../helpers/messenger-ticket-release'

const f=realtimeFixture(true,false,()=>process.env.LARK_MESSENGER_RELEASE?pushRelease():messengerTicketRelease(true,true))
const entry=(name:string)=>f.release.manifest.http.find(x=>x.origin.operationId===name)!
async function group(owner:Actor,reader:Actor) {
  const sql=f.database.admin
  const [identity]=await sql`SELECT t.public_id AS tenant_id,m.public_id AS member_id FROM feishu_admin.tenant t JOIN feishu_admin.member m ON m.tenant_id=t.id WHERE t.id=${reader.t} AND m.id=${reader.m}`
  const result=await auditedFetch(f.base+entry('groupCreate').path,{method:'POST',headers:{...owner.cookie,'Content-Type':'application/json','Idempotency-Key':randomUUID()},
    body:JSON.stringify({name:'Private discovery title',member_ids:[identity]})})
  const body=await result.json()
  expect(body).toMatchObject({ok:true})
  return body.data.id as string
}
async function snapshot(a:Actor,limit=100,cursor?:string) {
  const query=new URLSearchParams({limit:String(limit),...(cursor?{cursor}:{})})
  const result=await auditedFetch(f.base+entry('syncSnapshot').path+'?'+query,{headers:a.cookie})
  const body=await result.json()
  expect(body).toMatchObject({ok:true})
  return body.data
}
async function socket(a:Actor,native=false) {
  const client=await f.authenticate(await f.minted(a,native),native?a.device:a.browser)
  expect(client.frame.type).toBe('session.ready')
  return client
}
const resume=(discovery_cursor:string)=>({discovery_cursor,active_conversations:[],targets:[]})
it('TC-MSG-REALTIME-DISCOVERY-001: HTTP snapshot and empty WS subscriptions bridge new conversations, lost wakeups and reconnect without granting offers',async()=>{
  const owner=await f.actor(),reader=await f.actor(owner.t),sql=f.database.admin
  const start=await snapshot(reader,3)
  expect(start).toMatchObject({discovery_seq:'0',has_more:false,conversations:[]})
  const first=await group(owner,reader)
  const client=await socket(reader)
  const request_id=client.send('session.resume',resume(start.cursor))
  const one=await client.receive(1)
  expect(one).toMatchObject({type:'conversation.changed',request_id,payload:{conversation_id:first,membership_version:'1'}})
  const second=await group(owner,reader)
  const two=await client.receive(2)
  expect(two).toMatchObject({type:'conversation.changed',payload:{conversation_id:second,membership_version:'1'}})
  client.ws.close()
  const next=await socket(reader)
  next.send('session.resume',resume(start.cursor))
  expect((await next.receive(1)).payload).toEqual(one.payload)
  expect((await next.receive(2)).payload).toEqual(two.payload)
  expect(JSON.stringify(next.frames)).not.toContain('Private discovery title')
  const events=await sql`SELECT e.discovery_seq,e.conversation_public_id,e.membership_version,p.last_member_event_seq FROM feishu_admin.msg_account_event e JOIN feishu_admin.msg_account_conversation p
   ON p.identity_tenant_id=e.identity_tenant_id AND p.member_id=e.member_id AND p.conversation_public_id=e.conversation_public_id
   WHERE e.identity_tenant_id=${reader.t} AND e.member_id=${reader.m} ORDER BY e.discovery_seq`
  assertLarkApiData('syncSnapshot','WS changes start strictly beyond the frozen account discovery sequence and replay from SQL',events,
    [one,two].map((h,i)=>({discovery_seq:String(i+1),conversation_public_id:h.payload.conversation_id,membership_version:h.payload.membership_version,last_member_event_seq:h.payload.event_seq})))
  expect(await sql`SELECT id FROM feishu_admin.msg_device_cursor WHERE device_id=${reader.browser}`).toHaveLength(0)
  next.send('ping',{nonce:'done'})
  expect((await next.receive(3)).type).toBe('pong')
})


type Client=Awaited<ReturnType<typeof socket>>
async function invalid(client:Client,cursor:string) {
  const index=client.frames.length
  const request_id=client.send('session.resume',resume(cursor))
  expect(await client.receive(index)).toEqual({type:'sync.required',request_id,payload:{code:'SYNC_REQUIRED',reason:'expired'}})
}

it('TC-MSG-REALTIME-DISCOVERY-002: forged, incomplete, expired and different browser or native session cursors cannot authorize a pull',async()=>{
  const owner=await f.actor(),reader=await f.actor(owner.t),sql=f.database.admin
  await group(owner,reader)
  await group(owner,reader)
  const first=await snapshot(reader,1)
  expect(first.has_more).toBe(true)
  const complete=await snapshot(reader,1,first.cursor)
  expect(complete.has_more).toBe(false)
  // An independent live page size exercises authenticated key selection and
  // verifies that exactly one valid size is chosen, without trusting a hint.
  const second=await snapshot(reader,5)
  expect(second.discovery_seq).toBe(complete.discovery_seq)
  await snapshot(owner,1)
  const current=await socket(reader)
  const changed=await group(owner,reader)
  const midpoint=Math.floor(complete.cursor.length/2)
  const forged=complete.cursor.slice(0,midpoint)+(complete.cursor[midpoint]==='Z'?'Y':'Z')+complete.cursor.slice(midpoint+1)
  for(const cursor of [forged,first.cursor,'invalid','',second.discovery_seq])await invalid(current,cursor)
  const foreign=await socket(owner),native=await socket(reader,true)
  await invalid(foreign,complete.cursor)
  await invalid(native,complete.cursor)
  for(const client of [current,foreign,native])expect(client.frames.some(frame=>frame.type==='conversation.changed')).toBe(false)
  const validIndex=current.frames.length
  current.send('session.resume',resume(complete.cursor))
  expect(await current.receive(validIndex)).toMatchObject({type:'conversation.changed',payload:{conversation_id:changed}})
  await sql`UPDATE feishu_admin.msg_list_snapshot SET snapshot_at=now()-interval '16 minutes',expires_at=now()-interval '1 minute' WHERE session_id=${reader.webId}`
  await invalid(current,second.cursor)
  const [proof]=await sql`SELECT COUNT(*) AS n FROM feishu_admin.msg_device_cursor d JOIN feishu_admin.msg_participant p ON p.id=d.participant_id JOIN feishu_admin.msg_conversation c ON c.id=p.conversation_id WHERE c.public_id=${changed}`
  expect(proof!.n).toBe('0')
  recordLarkEvidence('database',{proof,sessionScoped:true})
},60000)

it.each(['gap','expired','removed','epoch','projection'] as const)('TC-MSG-REALTIME-DISCOVERY-003: %s refuses a partial catch-up and discloses no conversation',async reason=>{
  const owner=await f.actor(),reader=await f.actor(owner.t),sql=f.database.admin
  const start=await snapshot(reader)
  const id=await group(owner,reader)
  if(reason==='gap')await sql`DELETE FROM feishu_admin.msg_account_event WHERE member_id=${reader.m} AND conversation_public_id=${id}`
  if(reason==='expired')await sql`UPDATE feishu_admin.msg_account_event SET expires_at=now()-interval '1 second' WHERE member_id=${reader.m} AND conversation_public_id=${id}`
  if(reason==='removed')await sql`UPDATE feishu_admin.msg_participant SET state='removed',left_at=now() WHERE member_id=${reader.m}`
  if(reason==='epoch')await sql`UPDATE feishu_admin.msg_account_event SET membership_version=membership_version+1 WHERE member_id=${reader.m} AND conversation_public_id=${id}`
  if(reason==='projection')await sql`UPDATE feishu_admin.msg_account_conversation SET state='removed' WHERE member_id=${reader.m} AND conversation_public_id=${id}`
  const before=await sql`SELECT row_version,next_discovery_seq FROM feishu_admin.msg_account_sync_state WHERE member_id=${reader.m}`
  const client=await socket(reader)
  await invalid(client,start.cursor)
  expect(JSON.stringify(client.frames)).not.toContain(id)
  expect(await sql`SELECT row_version,next_discovery_seq FROM feishu_admin.msg_account_sync_state WHERE member_id=${reader.m}`).toEqual(before)
  expect(await sql`SELECT id FROM feishu_admin.msg_device_cursor WHERE device_id=${reader.browser}`).toHaveLength(0)
  recordLarkEvidence('database',{reason,before})
},30000)

it('TC-MSG-REALTIME-DISCOVERY-004: 17 conversations drain across two pages despite no wakeup; full-window disconnect and reconnect retain event order',async()=>{
  const owner=await f.actor(),reader=await f.actor(owner.t),sql=f.database.admin
  const start=await snapshot(reader,7)
  const created:string[]=[]
  for(let i=0;i<17;i++)created.push(await group(owner,reader))
  const events=await sql`SELECT conversation_public_id,discovery_seq FROM feishu_admin.msg_account_event WHERE member_id=${reader.m} ORDER BY discovery_seq`
  expect(events).toEqual(created.map((conversation_public_id,i)=>({conversation_public_id,discovery_seq:String(i+1)})))
  for(let attempt=0;attempt<2;attempt++){
    const client=await socket(reader)
    client.send('session.resume',resume(start.cursor))
    await client.receive(17)
    const hints=client.frames.slice(1)
    expect(hints.map(frame=>frame.type)).toEqual(Array(17).fill('conversation.changed'))
    expect(hints.map(frame=>frame.payload.conversation_id)).toEqual(created)
    client.ws.close()
  }
  expect(await sql`SELECT id FROM feishu_admin.msg_device_cursor WHERE device_id=${reader.browser}`).toHaveLength(0)
  recordLarkEvidence('database',{events})
},90000)


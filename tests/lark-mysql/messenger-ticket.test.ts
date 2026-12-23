import {randomUUID} from 'node:crypto'
import {expect,it,vi} from 'vitest'
import {messengerProtocol,messengerSocketPath} from '../../server/utils/lark/messenger-ws-commands'
import {realtimeFixture,type RealtimeTestActor as Actor} from '../helpers/messenger-realtime-fixture'

const fixture=realtimeFixture()
const {actor,issue,minted,snapshot,connect,authenticate,faults}=fixture

for(const native of [false,true])it('TC-MSG-REALTIME / '+(native?'Bearer':'Cookie')+' ticket and session.ready, verified pong and no credential replay',async()=>{
  const p=await actor(),key=randomUUID(),ticket=await minted(p,native,key)
  const before=await snapshot(p)
  expect(await issue(p,native,key)).toMatchObject({ok:false,error:{code:'TICKET_ALREADY_ISSUED'}})
  expect(await snapshot(p)).toEqual(before)
  const peer=await authenticate(ticket,native?p.device:p.browser)
  expect(peer.frame).toMatchObject({type:'session.ready',payload:{heartbeat_seconds:20,protocol:messengerProtocol}})
  const consumed=await snapshot(p)
  expect(consumed.tickets[0]).toMatchObject({row_version:'2',consumed_at:expect.anything()})
  expect(consumed.receipts).toEqual(before.receipts)
  const request_id=peer.send('ping',{nonce:'echo'})
  expect(await peer.receive(1)).toEqual({type:'pong',request_id,payload:{nonce:'echo'}})
  expect(await snapshot(p)).toEqual(consumed)
},15000)

it('rejects device mismatch, untrusted context, missing Cookie and invalid CSRF without minting or recording a receipt',async()=>{
  const p=await actor()
  for(const [body,headers,code] of [
    [{device_id:p.device},p.cookie,'DEVICE_MISMATCH'],
    [{device_id:p.browser,tenant_id:p.t},p.cookie,'VALIDATION_FAILED'],
    [{device_id:p.browser},{},'SESSION_REVOKED'],
    [{device_id:p.browser},{...p.cookie,'x-csrf-token':'x'},'CSRF_INVALID'],
  ] as const) {
    expect(await issue(p,false,randomUUID(),body,headers)).toMatchObject({ok:false,error:{code}})
    expect(await snapshot(p)).toEqual({tickets:[],receipts:[]})
  }
})

it('concurrent authentication commits once and the loser observes an already consumed ticket',async()=>{
  const p=await actor(),ticket=await minted(p,true)
  const peers=await Promise.all([authenticate(ticket,p.device),authenticate(ticket,p.device)])
  expect(peers.map(peer=>peer.frame.type).sort()).toEqual(['error','session.ready'])
  expect(peers.find(peer=>peer.frame.type==='error')!.frame.payload.code).toBe('TICKET_ALREADY_CONSUMED')
  expect((await snapshot(p)).tickets).toEqual([expect.objectContaining({consumed_at:expect.anything(),row_version:'2'})])
})

it('wrong device and unauthenticated envelope cannot consume a ticket',async()=>{
  const p=await actor(),ticket=await minted(p),before=await snapshot(p)
  const wrong=await authenticate(ticket,p.device)
  expect(wrong.frame).toMatchObject({type:'error',payload:{code:'DEVICE_MISMATCH'}})
  const tampered=await authenticate(ticket.slice(0,10)+(ticket[10]==='a'?'b':'a')+ticket.slice(11),p.browser)
  expect(tampered.frame).toMatchObject({type:'error',payload:{code:'UNAUTHENTICATED'}})
  expect(await snapshot(p)).toEqual(before)
})

it('expires by database time and does not consume an expired ticket',async()=>{
  const p=await actor(),ticket=await minted(p)
  await fixture.database.admin.unsafe('UPDATE feishu_admin.msg_connection_ticket SET expires_at=NOW(6)-INTERVAL 1 SECOND WHERE identity_tenant_id=?',[p.t])
  const before=await snapshot(p)
  expect((await authenticate(ticket,p.browser)).frame).toMatchObject({type:'error',payload:{code:'TICKET_EXPIRED'}})
  expect(await snapshot(p)).toEqual(before)
})

it('withholds session.ready and the new ticket version until commit',async()=>{
  const p=await actor(),ticket=await minted(p)
  let unblock!:()=>void, paused=false
  const wait=new Promise<void>(resolve=>{unblock=resolve})
  faults.beforeCommit=async()=>{paused=true;await wait}
  const client=await connect()
  client.send('authenticate',{ticket,device_id:p.browser})
  try {
    await vi.waitFor(()=>expect(paused).toBe(true),{timeout:3000})
    expect(client.frames).toEqual([])
    expect((await snapshot(p)).tickets[0]).toMatchObject({consumed_at:null,row_version:'1'})
  } finally {unblock()}
  expect(await client.receive()).toMatchObject({type:'session.ready'})
  expect((await snapshot(p)).tickets[0]).toMatchObject({consumed_at:expect.anything(),row_version:'2'})
},10000)

it('a database failure after consume rolls back and a retry still succeeds',async()=>{
  const p=await actor(),ticket=await minted(p),before=await snapshot(p)
  faults.beforeCommit=async()=>{throw new Error('synthetic private transaction failure')}
  const failed=await authenticate(ticket,p.browser)
  expect(failed.frame).toMatchObject({type:'error',payload:{code:'INTERNAL_ERROR'}})
  expect(JSON.stringify(failed.frame)).not.toContain('synthetic')
  expect(await snapshot(p)).toEqual(before)
  faults.beforeCommit=undefined
  expect((await authenticate(ticket,p.browser)).frame.type).toBe('session.ready')
})

for(const [name,change] of [
  ['session',async(p:Actor)=>fixture.database.admin`UPDATE feishu_admin.login_session SET revoked_at=now() WHERE id=${p.webId}`],
  ['account epoch',async(p:Actor)=>fixture.database.admin`UPDATE feishu_admin.tenant_account SET auth_version=auth_version+1 WHERE id=${p.a}`],
  ['browser',async(p:Actor)=>fixture.database.admin`UPDATE feishu_admin.browser_session SET revoked_at=now() WHERE id=${p.browserId}`],
  ['session family',async(p:Actor)=>fixture.database.admin`UPDATE feishu_admin.login_session SET token_family_id=${randomUUID()} WHERE id=${p.webId}`],
] as const) it('rejects a ticket after revocation of '+name,async()=>{
  const p=await actor(),ticket=await minted(p),before=await snapshot(p)
  await change(p)
  const result=await authenticate(ticket,p.browser)
  expect(result.frame).toMatchObject({type:'error',payload:{code:'SESSION_REVOKED'}})
  expect(await snapshot(p)).toEqual(before)
})

it('revalidates an established socket after credential refresh and closes on session revocation',async()=>{
  const p=await actor(),ticket=await minted(p)
  const client=await authenticate(ticket,p.browser)
  expect(client.frame.type).toBe('session.ready')
  const before=await snapshot(p)
  await fixture.database.admin`UPDATE feishu_admin.login_session SET generation=generation+1 WHERE id=${p.webId}`
  client.send('ping',{nonce:'after-refresh'})
  expect((await client.receive(1)).type).toBe('pong')
  await fixture.database.admin`UPDATE feishu_admin.login_session SET revoked_at=now() WHERE id=${p.webId}`
  expect(await client.receive(2)).toMatchObject({type:'error',payload:{code:'SESSION_REVOKED'}})
  await vi.waitFor(()=>expect(client.closed()).toBe(4401))
  expect(await snapshot(p)).toEqual(before)
})

it('withdrawal invalidates an upgraded connection before consuming the ticket',async()=>{
  const p=await actor(),ticket=await minted(p),before=await snapshot(p)
  const client=await connect()
  fixture.release.manifest.status='withdrawn'
  client.send('authenticate',{ticket,device_id:p.browser})
  expect(await client.receive()).toMatchObject({type:'sync.required',payload:{reason:'server_restart'}})
  await vi.waitFor(()=>expect(client.closed()).toBe(1012))
  expect(await snapshot(p)).toEqual(before)
})

it('rejects binary opcodes even when the bytes contain a valid authenticate frame',async()=>{
  const p=await actor(),ticket=await minted(p),before=await snapshot(p),client=await connect()
  client.ws.send(Buffer.from(JSON.stringify({type:'authenticate',request_id:randomUUID(),payload:{ticket,device_id:p.browser}})))
  await vi.waitFor(()=>expect(client.closed()).toBe(1003))
  expect(client.frames).toHaveLength(0)
  expect(await snapshot(p)).toEqual(before)
})

it('enforces the 192 KiB frame limit in the WebSocket parser',async()=>{
  const client=await connect()
  client.ws.send('X'.repeat(196609))
  await vi.waitFor(()=>expect(client.closed()).toBe(1009),{timeout:3000})
  expect(client.frames).toHaveLength(0)
})

it('rejects a pre-authentication ping and expires idle unauthenticated sockets in five seconds',async()=>{
  const [invalid,waiting]=await Promise.all([connect(),connect()])
  invalid.send('ping',{nonce:'pre-auth'})
  expect(await invalid.receive()).toMatchObject({type:'error',payload:{code:'VALIDATION_FAILED'}})
  await vi.waitFor(()=>expect(invalid.closed()).toBe(4401))
  await vi.waitFor(()=>expect(waiting.closed()).toBe(4401),{timeout:6000})
  expect(waiting.frames).toHaveLength(0)
},8000)

it('bounds queued commands while a commit is outstanding and never leaks an early ACK',async()=>{
  const p=await actor(),ticket=await minted(p),client=await connect()
  let unblock!:()=>void,paused=false
  const wait=new Promise<void>(resolve=>{unblock=resolve})
  faults.beforeCommit=async()=>{paused=true;await wait}
  client.send('authenticate',{ticket,device_id:p.browser})
  try {
    await vi.waitFor(()=>expect(paused).toBe(true),{timeout:2500})
    for(let i=0;i<257;i++)client.send('ping',{nonce:String(i)})
    await vi.waitFor(()=>expect(client.closed()).toBe(4429),{timeout:2000})
    expect(client.frames).toEqual([])
    expect((await snapshot(p)).tickets[0]).toMatchObject({row_version:'1',consumed_at:null})
  } finally {unblock()}
},8000)

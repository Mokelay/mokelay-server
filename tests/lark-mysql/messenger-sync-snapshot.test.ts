import { expect,it } from 'vitest'
import { assertLarkApiData } from '../helpers/lark-evidence'
import { db, request, group, ok, denied } from '../helpers/messenger-read-fixture'

it('TC-MSG-RECOVERY-SNAPSHOT: a trusted snapshot bridges expired logs for exactly one device and can resume after its high watermark', async()=>{
  const {reader,owner,command,cid,state,start}=await group()
  await db.admin`UPDATE feishu_admin.msg_event SET expires_at=now()-interval '1 second' WHERE conversation_id=${cid}`
  const initial={targets:[{...command,after_event_seq:'0'}]}
  expect(ok(await request(reader,'syncBatch',initial)).results[0].state).toBe('sync_required')
  const before=await state()
  const snapshot=ok(await request(reader,'syncSnapshot',{}))
  const through=String(start+11)
  expect(snapshot).toMatchObject({has_more:false,conversations:[{id:command.conversation_id}],
    high_watermarks:[{...command,after_event_seq:through}]})
  const frozen=await db.admin`SELECT h.discovery_seq,i.conversation_public_id,i.membership_version,i.event_seq,
    h.page_size,h.session_id FROM feishu_admin.msg_list_snapshot h JOIN feishu_admin.msg_list_snapshot_item i ON h.id=i.snapshot_id WHERE h.member_id=${reader.member} AND h.identity_tenant_id=${reader.tenant}`
  assertLarkApiData('syncSnapshot','header and immutable vector correspond to the authenticated session and actual retained event high watermark',
    frozen,[{discovery_seq:snapshot.discovery_seq,conversation_public_id:command.conversation_id,membership_version:command.membership_version,
      event_seq:through,page_size:'100',session_id:reader.session}])
  const after=await state()
  assertLarkApiData('syncSnapshot','only the verified device was offered the baseline, without read or delivery side effects',
    [after.devices.map(d=>[d.device_id,d.offered_event_seq,d.delivered_event_seq]),after.personal,after.ranges,after.receipts],
    [[[reader.webDevice,through,'0']],before.personal,before.ranges,before.receipts])
  expect(snapshot.discovery_lag_ms).toBeGreaterThanOrEqual(0)
  denied(await request(reader,'deliveryAck',{...command,device_id:reader.nativeDevice,delivered_event_seq:through},true),'ACK_OUT_OF_RANGE')
  ok(await request(reader,'deliveryAck',{...command,device_id:reader.webDevice,delivered_event_seq:through}))
  ok(await request(owner,'readUpdate',{...command,mark_all_up_to_seq:'4'}))
  const resumed=ok(await request(reader,'syncBatch',{targets:snapshot.high_watermarks}))
  expect(resumed.results[0]).toMatchObject({state:'ok',events:[],has_more:false,scanned_through_seq:String(start+12)})
  const terminal=ok(await request(reader,'syncSnapshot',{cursor:snapshot.cursor}))
  expect(terminal).toMatchObject({has_more:false,conversations:[],high_watermarks:[],discovery_seq:snapshot.discovery_seq})
  assertLarkApiData('syncSnapshot','terminal cursor replay does not roll back a more recent offer',
    (await state()).devices[0]!.offered_event_seq,String(start+12))
},45000)

it('TC-MSG-RECOVERY-FENCE: page identity, endpoint namespace, size, expiry and current authorization fence the second page',async()=>{
  const {reader,owner}=await group()
  const add=(name:string)=>request(owner,'groupCreate',{name,member_ids:[{tenant_id:reader.tenantPublic,member_id:reader.memberPublic}]})
  ok(await add('Second'))
  const first=ok(await request(reader,'syncSnapshot',{limit:1}))
  expect(first.has_more).toBe(true)
  const next={limit:1,cursor:first.cursor}
  const list=ok(await request(reader,'conversationList',{limit:1}))
  denied(await request(reader,'syncSnapshot',{limit:1,cursor:list.next_cursor}),'SYNC_REQUIRED')
  denied(await request(reader,'conversationList',next),'CURSOR_INVALID')
  denied(await request(reader,'syncSnapshot',{...next,limit:2}),'SYNC_REQUIRED')
  denied(await request(reader,'syncSnapshot',next,true),'SYNC_REQUIRED')
  denied(await request(owner,'syncSnapshot',next),'SYNC_REQUIRED')
  denied(await request(reader,'syncSnapshot',{...next,cursor:'bad-token'}),'SYNC_REQUIRED')
  ok(await add('Must be outside the snapshot'))
  const rows=await db.admin`SELECT i.conversation_public_id,i.participant_id,i.membership_version,i.event_seq FROM feishu_admin.msg_list_snapshot_item i
    JOIN feishu_admin.msg_list_snapshot h ON i.snapshot_id=h.id WHERE h.session_id=${reader.session} ORDER BY h.id,i.ordinal LIMIT 2`
  const prior=rows[1]!
  const page=ok(await request(reader,'syncSnapshot',next))
  assertLarkApiData('syncSnapshot','pagination retains the exact original two SQL records and excludes late conversations',
    [...first.high_watermarks,...page.high_watermarks],
    rows.map(row=>({conversation_id:row.conversation_public_id,membership_version:row.membership_version,after_event_seq:row.event_seq})))
  expect(page.discovery_seq).toBe(first.discovery_seq)
  expect(page.has_more).toBe(false)
  await db.admin`UPDATE feishu_admin.msg_participant SET state='left',left_at=now() WHERE id=${prior.participant_id}`
  const replay=ok(await request(reader,'syncSnapshot',next))
  assertLarkApiData('syncSnapshot','a revoked participant can no longer recover a historical projection or watermark',
    [replay.conversations,replay.high_watermarks,replay.has_more],[[],[],false])
  await db.admin`UPDATE feishu_admin.msg_list_snapshot SET snapshot_at=now()-interval '16 minutes',expires_at=now()-interval '1 minute' WHERE session_id=${reader.session}`
  denied(await request(reader,'syncSnapshot',next),'SYNC_REQUIRED')
},45000)

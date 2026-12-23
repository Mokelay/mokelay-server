import { randomUUID } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import { blobs, digest, scannerCalls, objectReads } from '../helpers/messenger-m2-storage'
import { login } from '../helpers/messenger-m2-login'
import { assertLarkApiData, auditedFetch, recordLarkEvidence } from '../helpers/lark-evidence'
import { assertLarkFileBytes } from '../helpers/lark-file-evidence'
import { startLarkWorker, stopLarkProcess } from '../helpers/lark-process'
import { realtimeFixture, type RealtimeTestActor } from '../helpers/messenger-realtime-fixture'

// Sender uses the actual password login protocol. The recipient and a
// non-member exercise distinct seeded native/web sessions.
const fixture = realtimeFixture(true, true)
function route(operation: string) {
  const entry = fixture.release.manifest.http.find(e => e.origin.operationId === operation)
  if (!entry) throw new Error('Missing released binding ' + operation)
  return fixture.base + entry.path
}
async function post(user: {cookie: Record<string,string>}, operation: string, body: object, key: string = randomUUID()) {
  const res = await auditedFetch(route(operation), { method: 'POST', headers: { ...user.cookie,
    'Content-Type': 'application/json', 'Idempotency-Key': key }, body: JSON.stringify(body) })
  expect(res.status).toBe(200)
  return res.json()
}
function success(body: any) {
  expect(body, JSON.stringify(body)).toMatchObject({ ok: true })
  return body.data
}
async function group() {
  const sql = fixture.database.admin
  const owner = await login(sql, fixture.base, route), reader = await fixture.actor(owner.t), stranger = await fixture.actor(owner.t)
  const [recipient] = await sql`SELECT t.public_id AS tenant_id,m.public_id AS member_id FROM feishu_admin.tenant t
    JOIN feishu_admin.member m ON m.tenant_id=t.id WHERE t.id=${owner.t} AND m.id=${reader.m}`
  const { id } = success(await post(owner, 'groupCreate', { name: 'Attachments', member_ids: [recipient] }))
  const [row] = await sql`SELECT c.public_id AS id,c.next_event_seq,p.membership_version FROM feishu_admin.msg_conversation c
    JOIN feishu_admin.msg_participant p ON p.conversation_id=c.id WHERE c.public_id=${id} AND p.member_id=${reader.m}`
  assertLarkApiData('groupCreate', 'The peer is a current member of the new conversation', row,
    { id, membership_version: '1', next_event_seq: row!.next_event_seq })
  const target = { conversation_id: id, membership_version: row!.membership_version, after_event_seq: (BigInt(String(row!.next_event_seq)) - 1n).toString() }
  return { owner, reader, stranger, sql, target, id }
}

it('MSG-M2-PIPELINE-001: upload, scan worker, HTTP send, live WS, recipient Range download, then recall denies download', async () => {
  const { owner, reader, stranger, sql, target, id } = await group()
  const bytes = Buffer.from('Attachment for two real sessions. 渠道'), sha256 = digest(bytes)
  const intent = success(await post(owner, 'fileUploadCreate', { purpose: 'messenger', target_id: id,
    name: 'message.txt', mime_type: 'text/plain', bytes: bytes.length, sha256 }))
  const upload_id = intent.upload_id, object_id = intent.object.object_id
  const state = async () => {
    const [row] = await sql`SELECT f.state AS file_state,f.public_id AS upload_id,f.target_public_id AS target,
      m.state AS msg_state,m.storage_key,f.uploader_member_id,s.public_id AS object_id,s.version_key,s.object_key,
      s.size_bytes,s.sha256,s.object_state,s.scan_state,s.scan_version FROM feishu_admin.file_upload f
      JOIN feishu_admin.stored_object s ON s.id=f.stored_object_id AND s.tenant_id=f.tenant_id
      JOIN feishu_admin.msg_upload m ON m.public_id=f.public_id AND m.owner_tenant_id=f.tenant_id
      WHERE f.public_id=${upload_id} AND f.tenant_id=${owner.t}`
    expect(row).toBeDefined()
    return row!
  }
  const issued = await state()
  assertLarkApiData('fileUploadCreate', 'Intent and owned Messenger projection are bound to this conversation',
    [issued.file_state, issued.upload_id, issued.target, issued.msg_state, issued.uploader_member_id, issued.object_id],
    [intent.state, upload_id, id, 'uploading', owner.m, object_id])
  const put = await auditedFetch(route('fileUploadContent') + '?upload_id=' + upload_id, {
    method: 'PUT', headers: { ...owner.cookie, 'Idempotency-Key': randomUUID(), 'content-type': 'application/octet-stream' },
    body: new Blob([new Uint8Array(bytes)]) })
  const uploaded = success(await put.json()), stored = await state()
  expect(uploaded).toMatchObject({ upload_id, state: 'uploaded', object: { object_id, bytes: bytes.length } })
  expect(stored.file_state).toBe('uploaded')
  const immutable = blobs.get('/private-files/' + stored.object_key)!
  const dbMeta = { size_bytes: String(stored.size_bytes), sha256: String(stored.sha256), version_key: String(stored.version_key) }
  assertLarkFileBytes('fileUploadContent', 'actual private byte version', immutable.bytes, dbMeta, { bytes, versionKey: immutable.version })
  const completed = success(await post(owner, 'fileUploadComplete', { upload_id, sha256 }))
  expect(completed).toMatchObject({ upload_id, state: 'scanning', object: { object_id, scan_state: 'scanning' } })
  const scanning = await state()
  const jobs = await sql`SELECT public_id,state,payload FROM feishu_admin.platform_job WHERE tenant_id=${owner.t}
    AND kind='files.scan' AND JSON_UNQUOTE(JSON_EXTRACT(payload,'$.object_id'))=${object_id}`
  assertLarkApiData('fileUploadComplete', 'one scan job holds exactly this immutable original',
    [scanning.file_state, scanning.msg_state, scanning.version_key, scanning.scan_state, jobs.map(j => [j.state, j.payload])],
    ['scanning', 'scanning', immutable.version, 'scanning', [['pending', { object_id, scan_version: '2' }]]])
  const cmd = { type: 'file', conversation_id: id, attachment_ids: [upload_id], client_message_id: randomUUID() }
  const key = randomUUID()
  expect(await post(owner, 'messageSend', cmd, key)).toMatchObject({ ok: false, error: { code: 'ATTACHMENT_NOT_READY' } })
  expect(await state()).toEqual(scanning)
  expect(await sql`SELECT id FROM feishu_admin.msg_message WHERE client_message_id=${cmd.client_message_id}`).toEqual([])
  const workerEnv: NodeJS.ProcessEnv = { ...process.env, LARK_WORKER_DATABASE_URL: fixture.database.workerUrl }
  delete workerEnv.LARK_ASSET_DIR
  const worker = await startLarkWorker(workerEnv)
  try {
    await vi.waitFor(async () => expect(await state()).toMatchObject({ file_state: 'ready', msg_state: 'ready',
      object_state: 'ready', scan_state: 'clean', storage_key: stored.object_key, sha256 }), { timeout: 12000, interval: 150 })
    const job = jobs[0]!.public_id
    const results = await sql`SELECT j.public_id,j.state,j.attempts,j.lease_token,r.consumer,r.resource_version FROM feishu_admin.platform_job j
      JOIN feishu_admin.platform_consumer_receipt r ON r.source_event_id LIKE CONCAT(j.public_id,':%')
      WHERE j.public_id=${job} AND j.tenant_id=${owner.t}`
    expect(results).toEqual([{ public_id: job, state: 'succeeded', attempts: 1, lease_token: null, consumer: 'files.scan', resource_version: '2' }])
    expect(scannerCalls).toEqual(['inspect', 'scan'])
    recordLarkEvidence('worker', { job, results, calls: scannerCalls, scope: 'controlled loopback scan, packaged Worker, immutable private bytes' })
  } finally { await stopLarkProcess(worker.child) }
  const socket = await fixture.authenticate(await fixture.minted(reader), reader.browser)
  expect(socket.frame.type).toBe('session.ready')
  const snapshot = success(await post(reader, 'syncBatch', { targets: [{ ...target, after_event_seq: '0' }] }))
  expect(snapshot.results[0]).toMatchObject({ state: 'ok', scanned_through_seq: target.after_event_seq })
  socket.send('session.resume', { targets: [target], active_conversations: [id] })
  const sent = success(await post(owner, 'messageSend', cmd, key))
  expect(sent.attachments).toHaveLength(1)
  const attachment = sent.attachments[0]
  expect(attachment).toMatchObject({ state: 'available', file_name: 'message.txt', size_bytes: bytes.length, media_kind: 'file' })
  const binding = () => sql`SELECT m.public_id AS message_id,m.seq,m.status,a.public_id AS attachment,a.state,
      o.public_id AS object_id,r.removed_at,e.public_id AS event_id,e.event_seq FROM feishu_admin.msg_message m
      JOIN feishu_admin.msg_event e ON e.message_id=m.id AND e.event_type='message.created'
      JOIN feishu_admin.msg_attachment a ON a.message_id=m.id
      JOIN feishu_admin.stored_object o ON o.id=a.stored_object_id
      JOIN feishu_admin.file_reference r ON r.binding_public_id=a.public_id AND r.resource_public_id=m.public_id
      AND r.stored_object_id=o.id AND r.resource_kind='message' WHERE m.client_message_id=${cmd.client_message_id}`
  const event = await socket.receive(1)
  expect(event).toMatchObject({ type: 'event', payload: { event_seq: sent.event_seq, resource_id: sent.id, conversation_id: id, type: 'message.created' } })
  const rows = await binding()
  assertLarkApiData('messageSend', 'WS event, Files reference, physical object and message agree exactly', rows,
    [{ message_id: sent.id, seq: sent.seq, status: 'active', attachment: attachment.id, state: 'available',
      object_id, removed_at: null, event_id: event.payload.event_id, event_seq: sent.event_seq }])
  expect(success(await post(owner, 'messageSend', cmd, key))).toEqual(sent)
  expect(await binding()).toEqual(rows)
  const page = success(await post(reader, 'syncBatch', { targets: [target] })).results[0]
  assertLarkApiData('syncBatch', 'recipient sees the committed attachment in the event, without private storage keys',
    page.events.map((item: any) => [item.event_id, item.message.id, item.message.attachments]),
    [[rows[0]!.event_id, rows[0]!.message_id, [attachment]]])
  expect(JSON.stringify(page)).not.toMatch(/object_key|version_key|private-files|storage_key|sha256/)
  const query = new URLSearchParams({ object_id, resource_kind: 'message', resource_id: sent.id })
  const download = (user: RealtimeTestActor, range?: string) =>
    auditedFetch(route('fileObjectContent') + '?' + query, { headers: { ...user.bearer, ...(range ? { range } : {}) } })
  async function deny(user: RealtimeTestActor) {
    const before = objectReads(), res = await download(user)
    expect(res.status).toBe(404)
    expect(await res.json()).toMatchObject({ ok: false, error: { code: 'FILE_UNAVAILABLE' } })
    expect(objectReads()).toBe(before)
  }
  await deny(stranger)
  for (const range of [undefined, 'bytes=2-11']) {
    const res = await download(reader, range)
    expect(res.status).toBe(range ? 206 : 200)
    if (range) expect(res.headers.get('content-range')).toBe('bytes 2-11/' + bytes.length)
    assertLarkFileBytes('fileObjectContent', 'recipient obtains the immutable bytes after current ACL check',
      Buffer.from(await res.arrayBuffer()), dbMeta, { bytes, versionKey: immutable.version }, range ? { start: 2, end: 11 } : undefined)
  }
  expect(await binding()).toEqual(rows)
  const removed = success(await post(owner, 'messageRecall', { message_id: sent.id, expected_version: 1 }))
  expect(removed).toMatchObject({ id: sent.id, status: 'recalled' })
  const after = await binding()
  assertLarkApiData('messageRecall', 'recall retires the reference and the exact same attachment',
    after.map(row => [row.status, row.attachment, row.state, row.removed_at !== null]),
    [['recalled', attachment.id, 'unavailable', true]])
  await deny(reader)
  expect(await binding()).toEqual(after)
}, 110000)

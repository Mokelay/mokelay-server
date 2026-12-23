import { isDeepStrictEqual } from 'node:util'
import { sha, type Actor, type Fixture, type Group } from './fixture'
import { command, type Ledger } from './realtime'

// Snapshot model-specific authority independently from responses. No raw session
// tokens, device IDs, credentials, request bodies or DB URLs are written out.
export async function authority(fixture: Fixture) {
  const sql = fixture.db.admin
  const members = await sql`SELECT p.conversation_id,p.member_id,p.membership_version,p.state,p.role,p.row_version,
    m.valid_from_version,m.valid_to_version FROM feishu_admin.msg_participant p
    JOIN feishu_admin.msg_membership_epoch m ON m.participant_id=p.id ORDER BY p.id,m.id`
  const ranges = await sql`SELECT conversation_id,participant_id,membership_version,start_seq,end_seq
    FROM feishu_admin.msg_read_range ORDER BY id`
  const cursors = await sql`SELECT d.conversation_id,p.member_id,d.membership_version,d.device_id,d.delivered_event_seq,d.offered_event_seq
    FROM feishu_admin.msg_device_cursor d JOIN feishu_admin.msg_participant p ON p.id=d.participant_id ORDER BY d.id`
  const controls = await sql`SELECT
    (SELECT COUNT(*) FROM feishu_admin.msg_message) AS messages,
    (SELECT COUNT(*) FROM feishu_admin.msg_event) AS events,
    (SELECT COUNT(*) FROM feishu_admin.msg_event WHERE event_type='message.created') AS created,
    (SELECT COUNT(*) FROM feishu_admin.msg_consumer_checkpoint) AS checkpoints,
    (SELECT COUNT(*) FROM feishu_admin.msg_delivery_job) AS deliveries`
  const jobs = await sql`SELECT kind,state,COUNT(*) AS total FROM feishu_admin.platform_job GROUP BY kind,state ORDER BY kind,state`
  return {
    authority: {
      members: members.length, membershipSha256: sha(JSON.stringify(members)),
      readRanges: ranges.length, readRangesSha256: sha(JSON.stringify(ranges)), cursors: cursors.length,
      messages: Number(controls[0].messages), events: Number(controls[0].events), created: Number(controls[0].created),
      checkpoints: Number(controls[0].checkpoints), deliveries: Number(controls[0].deliveries), jobs,
    }, cursors,
  }
}

export async function verify(fixture: Fixture, ledger: Ledger, groups: Group[], control: Actor,
                             before: Awaited<ReturnType<typeof authority>>) {
  const sql = fixture.db.admin
  const first = await authority(fixture)
  let badRows = 0, checked = 0, badCursors = 0, badVersions = 0, replays = 0
  const all = [...ledger.attempts.values()]
  const checks: object[] = []
  for (const group of groups) {
    const sample = all.find(a => a.phase === 'load' && a.group === group && a.ack)
    if (!sample?.ack) continue
    try {
      const replay = await fixture.post(sample.sender, 'messageSend',
        {conversation_id: group.id, ...command(sample.clientId)}, sample.key)
      if (replay.id === sample.ack.id && replay.seq === sample.ack.seq && replay.event_seq === sample.ack.eventSeq &&
          replay.version === 1 && replay.conversation_id === group.id) replays++
    } catch {
      // Still verify the stored messages, sequence and delivery cursors. A
      // failed replay fails the gate even when every stored row is correct.
      ledger.error('http_replay_failed')
    }
  }

  const after = await authority(fixture)
  const [outside] = await sql`SELECT
    (SELECT COUNT(*) FROM feishu_admin.msg_account_event WHERE member_id=${control.id}) AS notifications,
    (SELECT COUNT(*) FROM feishu_admin.msg_participant WHERE member_id=${control.id}) AS memberships,
    (SELECT COUNT(*) FROM feishu_admin.msg_device_cursor WHERE device_id=${control.browser}) AS cursors`
  for (const g of groups) {
    const [state] = await sql`SELECT member_set_version,next_seq,next_event_seq,active_member_count
      FROM feishu_admin.msg_conversation WHERE id=${g.cid}`
    const current = all.filter(a => a.group === g)
    const expectedSeq = BigInt(g.startSeq) + BigInt(current.length)
    const lastEvent = BigInt(g.startEvent) + BigInt(current.length)
    if (state.member_set_version !== g.memberVersion || Number(state.active_member_count) !== g.users.length ||
        BigInt(state.next_seq) !== expectedSeq || BigInt(state.next_event_seq) !== lastEvent + 1n) badVersions++
    for (const a of g.users) {
      const found = after.cursors.filter(c => String(c.conversation_id) === g.cid && String(c.member_id) === a.id)
      if (found.length !== 1 || found[0].device_id !== a.browser || String(found[0].membership_version) !== g.epoch.get(a.index) ||
          String(found[0].delivered_event_seq) !== lastEvent.toString() || String(found[0].offered_event_seq) !== lastEvent.toString()) badCursors++
    }
    const received = new Set<string>()
    let high = '0'
    for (;;) {
      const page = await sql`SELECT m.id,m.public_id,m.seq,m.body_json,m.client_message_id,m.message_type,m.status,m.row_version,
          m.created_event_seq,m.member_set_version,m.recipient_count,p.member_id,e.event_type,e.resource_version,
          e.public_id AS event_id,e.event_seq
        FROM feishu_admin.msg_message m LEFT JOIN feishu_admin.msg_event e ON e.message_id=m.id AND e.conversation_id=m.conversation_id
        LEFT JOIN feishu_admin.msg_participant p ON p.id=m.sender_participant_id AND p.conversation_id=m.conversation_id
        WHERE m.conversation_id=${g.cid} AND m.id>${high} ORDER BY m.id LIMIT 200`
      if (!page.length) break
      for (const row of page) {
        const a = ledger.attempts.get(row.client_message_id)
        if (!a || a.group !== g || !a.ack || !a.event || received.has(a.clientId) || row.public_id !== a.ack.id ||
            row.public_id !== a.event.resource || row.seq !== a.ack.seq || row.seq !== a.event.seq || row.event_id !== a.event.id ||
            row.event_seq !== a.ack.eventSeq || row.event_seq !== a.event.eventSeq || row.created_event_seq !== row.event_seq ||
            row.event_type !== 'message.created' || Number(row.resource_version) !== 1 || Number(row.row_version) !== 1 ||
            row.member_set_version !== g.memberVersion || Number(row.recipient_count) !== g.users.length - 1 ||
            row.member_id !== a.sender.id || row.message_type !== 'text' || row.status !== 'active' ||
            !isDeepStrictEqual(row.body_json, command(a.clientId).content)) badRows++
        received.add(row.client_message_id)
        checked++
      }
      high = String(page[page.length - 1].id)
    }
    checks.push({ group: g.id, version: state.member_set_version, expected: current.length,
      distinctMessages: received.size, lastEvent: String(BigInt(state.next_event_seq) - 1n) })
    if (received.size !== current.length) badRows++
  }
  const stable = before.authority.membershipSha256 === after.authority.membershipSha256 &&
    before.authority.readRangesSha256 === after.authority.readRangesSha256
  const countFields = ['messages', 'events', 'created'] as const
  const exact = countFields.every(k => Number(first.authority[k]) - Number(before.authority[k]) === all.length &&
      Number(after.authority[k]) === Number(first.authority[k]))
  const outsideUntouched = Object.values(outside).every(n => Number(n) === 0)
  return {
    before: before.authority, preReplay: first.authority, after: after.authority, groups: checks, checked, badRows,
    badCursors, badVersions, exact, stable, outsideUntouched, replays,
    ok: !badRows && !badCursors && !badVersions && stable && exact && outsideUntouched &&
      replays === groups.length && checked === all.length,
  }
}

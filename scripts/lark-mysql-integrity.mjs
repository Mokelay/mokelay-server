import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

/** Structural probes against a disposable complete MySQL model, not API evidence. */
export async function mysqlIntegrityProbes(db, connectPeer) {
  const cases = []
  const query = async (sql, params = []) => (await db.query(sql, params))[0]
  const insert = async (table, fields) => {
    const keys = Object.keys(fields)
    const result = await query('INSERT INTO `' + table + '` (' + keys.map(k => '`' + k + '`').join(',') + ') VALUES (' + keys.map(() => '?').join(',') + ')', Object.values(fields))
    return String(result.insertId)
  }
  const rejected = async (sql, params, code) => {
    try { await query(sql, params) }
    catch (error) { assert.equal(error.code, code, error.sqlMessage); return }
    assert.fail('Database accepted a forbidden state')
  }
  async function probe(id, run) {
    try { await run(); cases.push({ id, status: 'passed' }) }
    catch (error) { cases.push({ id, status: 'failed', code: error.code, message: error.sqlMessage ?? error.message }); error.probeCases = cases; throw error }
  }
  const tenant = await insert('tenant', { code: randomUUID(), name: 'Controlled MySQL tenant' })
  const other = await insert('tenant', { code: randomUUID(), name: 'Other controlled tenant' })
  const member = await insert('member', { tenant_id: tenant, public_id: randomUUID(), display_name: 'MySQL member', account_status: 'active' })
  const department = await insert('department', { tenant_id: tenant, code: randomUUID(), name: 'MySQL department' })
  const otherDepartment = await insert('department', { tenant_id: other, code: randomUUID(), name: 'Foreign department' })
  await probe('MYSQL-MODEL-UUID-01', async () => {
    const [row] = await query('SELECT public_id FROM tenant WHERE id=?', [tenant])
    assert.match(row.public_id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    const [upper] = await query('SELECT id FROM tenant WHERE public_id=?', [row.public_id.toUpperCase()])
    assert.equal(String(upper.id), tenant)
  })
  await probe('MYSQL-MODEL-TENANT-FK-01', async () => {
    await rejected('INSERT INTO member_department(tenant_id,member_id,department_id) VALUES (?,?,?)', [tenant, member, otherDepartment], 'ER_NO_REFERENCED_ROW_2')
    await insert('member_department', { tenant_id: tenant, member_id: member, department_id: department, is_primary: true })
  })
  await probe('MYSQL-MODEL-PRIMARY-01', async () => {
    const another = await insert('department', { tenant_id: tenant, code: randomUUID(), name: 'Second department' })
    await rejected('INSERT INTO member_department(tenant_id,member_id,department_id,is_primary) VALUES (?,?,?,true)', [tenant, member, another], 'ER_DUP_ENTRY')
    await insert('member_department', { tenant_id: tenant, member_id: member, department_id: another, is_primary: false })
  })
  await probe('MYSQL-MODEL-CAS-01', async () => {
    await db.beginTransaction()
    const changed = await query("UPDATE member SET display_name='Candidate' WHERE id=? AND row_version=1", [member])
    assert.equal(changed.affectedRows, 1)
    const stale = await query("UPDATE member SET display_name='Stale' WHERE id=? AND row_version=1", [member])
    assert.equal(stale.affectedRows, 0)
    await db.rollback()
    const [row] = await query('SELECT display_name,row_version FROM member WHERE id=?', [member])
    assert.equal(row.display_name, 'MySQL member'); assert.equal(String(row.row_version), '1')
  })
  await probe('MYSQL-MODEL-ACTIVE-ASSIGNMENT-01', async () => {
    const role = await insert('admin_role', { tenant_id: tenant, code: randomUUID(), name: 'Role' })
    const assignment = await insert('admin_assignment', { tenant_id: tenant, role_id: role, member_id: member })
    await rejected('INSERT INTO admin_assignment(tenant_id,role_id,member_id) VALUES (?,?,?)', [tenant, role, member], 'ER_DUP_ENTRY')
    await query('UPDATE admin_assignment SET revoked_at=NOW(6) WHERE id=?', [assignment])
    await insert('admin_assignment', { tenant_id: tenant, role_id: role, member_id: member })
  })
  await probe('MYSQL-MODEL-ORGANIZATION-GRANT-01', async () => {
    const account = await insert('tenant_account', { tenant_id: tenant, member_id: member, status: 'active' })
    const browser = await insert('browser_session', { binding_hash: randomUUID(), display_name: 'Organization grant probe', expires_at: new Date(Date.now() + 300000) })
    const flow = await insert('auth_flow', { browser_session_id: browser, intent: 'step_up', return_path: '/', target_tenant_id: tenant, target_account_id: account, expires_at: new Date(Date.now() + 300000) })
    const fields = { flow_id: flow, browser_session_id: browser, target_tenant_id: tenant, target_account_id: account, purpose: 'organization_admin', token_hash: randomUUID(), payload_hash: randomUUID(), auth_version: 1, expires_at: new Date(Date.now() + 300000) }
    const grant = await insert('auth_grant', fields)
    await query('UPDATE auth_grant SET consumed_at=NOW(6) WHERE id=?', [grant])
    assert.equal((await query('SELECT purpose,consumed_at FROM auth_grant WHERE id=?', [grant]))[0].purpose, 'organization_admin')
    await rejected("UPDATE auth_grant SET purpose='unregistered_purpose' WHERE id=?", [grant], 'ER_SIGNAL_EXCEPTION')
    await rejected("INSERT INTO auth_grant(flow_id,browser_session_id,target_tenant_id,target_account_id,purpose,token_hash,payload_hash,auth_version,expires_at) VALUES (?,?,?,?,'unregistered_purpose',?,?,1,?)", [flow, browser, tenant, account, randomUUID(), randomUUID(), fields.expires_at], 'ER_SIGNAL_EXCEPTION')
    assert.equal((await query('SELECT id FROM auth_grant WHERE flow_id=?', [flow])).length, 1)
  })
  await probe('MYSQL-MODEL-ORGANIZATION-IMPORT-FILE-01', async () => {
    const resource = await insert('managed_resource', { tenant_id: tenant, kind: 'file', external_key: randomUUID(), title: 'Controlled import', owner_member_id: member })
    const object = await insert('stored_object', { tenant_id: tenant, resource_id: resource, provider: 'controlled', bucket: 'private', object_key: randomUUID(), content_type: 'text/csv', size_bytes: 2097152 })
    const fields = { tenant_id: tenant, stored_object_id: object, uploader_tenant_id: tenant, uploader_member_id: member, purpose: 'organization_import', expected_sha256: 'a'.repeat(64), expected_bytes: 2097152, idempotency_key: randomUUID(), request_hash: 'b'.repeat(64), expires_at: new Date(Date.now() + 300000) }
    // Exercise INSERT rejection before the valid row occupies stored_object_id.
    const keys = Object.keys(fields), sql = 'INSERT INTO file_upload (' + keys.join(',') + ',target_public_id) VALUES (' + keys.map(() => '?').join(',') + ',?)'
    await rejected(sql, [...Object.values(fields), randomUUID()], 'ER_SIGNAL_EXCEPTION')
    await rejected(sql, [...Object.values({ ...fields, expected_bytes: 2097153 }), null], 'ER_SIGNAL_EXCEPTION')
    await rejected(sql, [...Object.values({ ...fields, purpose: 'unregistered' }), null], 'ER_SIGNAL_EXCEPTION')
    const upload = await insert('file_upload', fields)
    await query("UPDATE file_upload SET state='ready' WHERE id=?", [upload])
    await rejected('UPDATE file_upload SET target_public_id=? WHERE id=?', [randomUUID(), upload], 'ER_SIGNAL_EXCEPTION')
    await rejected('UPDATE file_upload SET expected_bytes=2097153 WHERE id=?', [upload], 'ER_SIGNAL_EXCEPTION')
    await rejected("UPDATE file_upload SET purpose='unregistered' WHERE id=?", [upload], 'ER_SIGNAL_EXCEPTION')
    const [persisted] = await query('SELECT purpose,target_public_id,expected_bytes,state FROM file_upload WHERE id=?', [upload])
    assert.deepEqual(persisted, { purpose: 'organization_import', target_public_id: null, expected_bytes: '2097152', state: 'ready' })
    const reference = await insert('file_reference', { tenant_id: tenant, stored_object_id: object, resource_kind: 'organization_import', resource_public_id: randomUUID(), binding_public_id: randomUUID() })
    await query('UPDATE file_reference SET removed_at=NOW(6) WHERE id=?', [reference])
    await rejected("UPDATE file_reference SET resource_kind='unregistered' WHERE id=?", [reference], 'ER_SIGNAL_EXCEPTION')
    await rejected("INSERT INTO file_reference(tenant_id,stored_object_id,resource_kind,resource_public_id,binding_public_id) VALUES (?,?,'unregistered',?,?)", [tenant, object, randomUUID(), randomUUID()], 'ER_SIGNAL_EXCEPTION')
    const [retained] = await query('SELECT resource_kind,removed_at FROM file_reference WHERE id=?', [reference])
    assert.equal(retained.resource_kind, 'organization_import'); assert.ok(retained.removed_at)
    assert.equal((await query('SELECT id FROM file_upload WHERE stored_object_id=?', [object])).length, 1)
    assert.equal((await query('SELECT id FROM file_reference WHERE stored_object_id=?', [object])).length, 1)
  })
  await probe('MYSQL-MODEL-FIELD-VALUES-01', async () => {
    for (const value of [false, 0, null, { nested: ['value'] }]) {
      const field = await insert('field_definition', { tenant_id: tenant, entity_type: 'member', code: randomUUID(), label: 'Typed value', data_type: 'json', category: 'work' })
      await insert('member_field_value', { tenant_id: tenant, member_id: member, field_id: field, value: JSON.stringify(value) })
      const [row] = await query('SELECT value FROM member_field_value WHERE member_id=? AND field_id=?', [member, field])
      assert.deepEqual(row.value, value)
    }
    const field = await insert('field_definition', { tenant_id: tenant, entity_type: 'member', code: randomUUID(), label: 'Sensitive value', data_type: 'text', category: 'work', sensitive: true })
    await rejected('INSERT INTO member_field_value(tenant_id,member_id,field_id,value,value_ciphertext,key_ref) VALUES (?,?,?,CAST(? AS JSON),?,?)', [tenant, member, field, '"plaintext"', Buffer.from([0, 1, 255]), 'controlled-test-key'], 'ER_SIGNAL_EXCEPTION')
    await insert('member_field_value', { tenant_id: tenant, member_id: member, field_id: field, value_ciphertext: Buffer.from([0, 1, 255]), key_ref: 'controlled-test-key' })
    const [row] = await query('SELECT value,value_ciphertext FROM member_field_value WHERE field_id=?', [field])
    assert.equal(row.value, null); assert.deepEqual(row.value_ciphertext, Buffer.from([0, 1, 255]))
  })
  await probe('MYSQL-MODEL-AUDIT-01', async () => {
    const id = await insert('audit_event', { tenant_id: tenant, actor_member_id: member, action: 'controlled.probe', object_type: 'member', object_key: member, outcome: 'success', request_id: randomUUID() })
    await rejected("UPDATE audit_event SET action='changed' WHERE id=?", [id], 'ER_SIGNAL_EXCEPTION')
    await rejected('DELETE FROM audit_event WHERE id=?', [id], 'ER_SIGNAL_EXCEPTION')
    assert.equal((await query('SELECT action FROM audit_event WHERE id=?', [id]))[0].action, 'controlled.probe')
  })
  await probe('MYSQL-MODEL-PUBLISHED-POLICY-01', async () => {
    const scope = await insert('scope_set', { tenant_id: tenant, name: 'Frozen scope', base_mode: 'all' })
    const policy = await insert('security_policy', { tenant_id: tenant, code: randomUUID(), name: 'Published policy', kind: 'login' })
    const version = await insert('security_policy_version', { tenant_id: tenant, policy_id: policy, version: 1, rules: '{}' })
    const binding = await insert('policy_binding', { tenant_id: tenant, policy_version_id: version, subject_scope_id: scope })
    await query("UPDATE security_policy_version SET published_at=NOW(6),published_by_id=?,rules_hash='controlled' WHERE id=?", [member, version])
    await rejected("UPDATE security_policy_version SET rules='{}' WHERE id=?", [version], 'ER_SIGNAL_EXCEPTION')
    await rejected('DELETE FROM policy_binding WHERE id=?', [binding], 'ER_SIGNAL_EXCEPTION')
    await rejected("UPDATE scope_set SET base_mode='none' WHERE id=?", [scope], 'ER_SIGNAL_EXCEPTION')
    await rejected('INSERT INTO scope_member(tenant_id,scope_id,target_id) VALUES (?,?,?)', [tenant, scope, member], 'ER_SIGNAL_EXCEPTION')
  })
  await probe('MYSQL-MODEL-BOOKING-01', async () => {
    const calendar = await insert('cal_calendar', { public_id: randomUUID(), tenant_id: tenant, owner_tenant_id: tenant, owner_member_id: member, kind: 'primary', name: 'Probe calendar', timezone: 'Asia/Singapore' })
    const event = await insert('cal_event', { public_id: randomUUID(), tenant_id: tenant, calendar_id: calendar, organizer_tenant_id: tenant, organizer_member_id: member, title: 'Probe meeting', description_ast: '{}', time_kind: 'timed', timezone: 'Asia/Singapore', start_at: '2026-12-04 01:00:00', end_at: '2026-12-04 02:00:00' })
    const room = await insert('cal_room', { public_id: randomUUID(), tenant_id: tenant, code: randomUUID(), name: 'Probe room', building: 'B', floor: '1', capacity: 10, equipment: '[]', timezone: 'Asia/Singapore', opening_hours: '{}', allowed_members: '{}' })
    async function occurrence(key) { return insert('cal_occurrence', { public_id: randomUUID(), tenant_id: tenant, event_id: event, original_key: key, time_kind: 'timed', timezone: 'Asia/Singapore', start_at: '2026-12-04 01:00:00', end_at: '2026-12-04 02:00:00', snapshot_title: 'Probe meeting', materialized_at: '2026-12-03 01:00:00' }) }
    const first = await occurrence('probe-a'), second = await occurrence('probe-b')
    const booking = await insert('cal_booking', { public_id: randomUUID(), tenant_id: tenant, room_id: room, occurrence_id: first, start_at: '2026-12-04 01:00:00', end_at: '2026-12-04 02:00:00', state: 'confirmed', schedule_version: 1, attempt_key: randomUUID(), decided_at: '2026-12-03 01:00:00' })
    await rejected("INSERT INTO cal_booking(public_id,tenant_id,room_id,occurrence_id,start_at,end_at,state,schedule_version,attempt_key,decided_at) VALUES (?,?,?,?,?,?,'confirmed',1,?,NOW(6))", [randomUUID(), tenant, room, second, '2026-12-04 01:30:00', '2026-12-04 02:30:00', randomUUID()], 'ER_SIGNAL_EXCEPTION')
    const adjacent = await insert('cal_booking', { public_id: randomUUID(), tenant_id: tenant, room_id: room, occurrence_id: second, start_at: '2026-12-04 02:00:00', end_at: '2026-12-04 03:00:00', state: 'confirmed', schedule_version: 1, attempt_key: randomUUID(), decided_at: '2026-12-03 01:00:00' })
    await rejected("UPDATE cal_booking SET start_at='2026-12-04 01:30:00' WHERE id=?", [adjacent], 'ER_SIGNAL_EXCEPTION')
    await query("UPDATE cal_booking SET end_at='2026-12-04 01:45:00' WHERE id=?", [booking])
    await db.beginTransaction()
    await query("UPDATE cal_booking SET state='released' WHERE id=?", [booking])
    assert.equal(Number((await query('SELECT COUNT(*) AS n FROM _mokelay_cal_booking_exclusion WHERE booking_id=?', [booking]))[0].n), 0)
    await db.rollback()
    assert.equal(Number((await query('SELECT COUNT(*) AS n FROM _mokelay_cal_booking_exclusion WHERE booking_id=?', [booking]))[0].n), 1)
    const third = await occurrence('probe-c'), fourth = await occurrence('probe-d')
    await probe('MYSQL-MODEL-BOOKING-CONCURRENCY-01', async () => {
      const peer = await connectPeer()
      try {
        await db.beginTransaction()
        await peer.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ')
        await peer.query('START TRANSACTION WITH CONSISTENT SNAPSHOT')
        const parameters = id => [randomUUID(), tenant, room, id, '2026-12-04 04:00:00', '2026-12-04 05:00:00', randomUUID()]
        const sql = "INSERT INTO cal_booking(public_id,tenant_id,room_id,occurrence_id,start_at,end_at,state,schedule_version,attempt_key,decided_at) VALUES (?,?,?,?,?,?,'confirmed',1,?,NOW(6))"
        await query(sql, parameters(third))
        // The second transaction holds a snapshot predating the first commit.
        // Its current locking read must still reject the committed overlap.
        const contender = peer.query(sql, parameters(fourth)).then(() => ({ accepted: true }), error => ({ accepted: false, code: error.code }))
        await db.commit()
        const result = await contender
        assert.deepEqual(result, { accepted: false, code: 'ER_SIGNAL_EXCEPTION' })
        await peer.rollback()
        const [rows] = await query('SELECT COUNT(*) AS n FROM cal_booking WHERE occurrence_id IN (?,?)', [third, fourth])
        assert.equal(Number(rows.n), 1)
        const [indexRows] = await query('SELECT COUNT(*) AS n FROM _mokelay_cal_booking_exclusion WHERE room_id=? AND start_at=?', [room, '2026-12-04 04:00:00'])
        assert.equal(Number(indexRows.n), 1)
      } finally { await db.rollback(); await peer.rollback(); await peer.end() }
    })
  })
  return cases
}

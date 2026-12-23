import { randomUUID } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest'
import { createExecutionContext } from 'mokelay-server-core/utils/execution-context'
import { executeDatasourceTransaction, initializeTransactionContext, useDatasourceConnection } from 'mokelay-server-core/utils/db'
import { createLarkMysqlTestDatabase } from '../helpers/lark-mysql'
import { MysqlWorkerDatabase } from '../../server/utils/lark/mysql-worker-database'
import { recordLarkEvidence } from '../helpers/lark-evidence'

// Database-role tests. Trusted principals are host fixtures, not fabricated
// claims of successful HTTP login. The packaged Messenger tests prove login,
// snapshot DSL, actual cursor authentication and per-item authorization.
let db: Awaited<ReturnType<typeof createLarkMysqlTestDatabase>>
let worker: MysqlWorkerDatabase
beforeAll(async () => { db = await createLarkMysqlTestDatabase(); worker = await MysqlWorkerDatabase.open(db.workerUrl, 1) }, 120_000)
afterAll(async () => { await worker?.end(); await db?.close() })
afterEach(async () => {
  if (!db) return
  recordLarkEvidence('database', { scope: 'Snapshot metadata role isolation; not HTTP authentication',
    snapshots: await db.admin`SELECT public_id,identity_tenant_id,member_id,account_id,session_id,candidate_count,item_count FROM feishu_admin.msg_list_snapshot ORDER BY id`,
    items: await db.admin`SELECT snapshot_id,ordinal,conversation_public_id,membership_version FROM feishu_admin.msg_list_snapshot_item ORDER BY snapshot_id,ordinal` })
})
const context = (session = '9007199254740995', account = '9007199254740993', tenant = '9001', member = '9002', credentialKind: 'cookie' | 'bearer' = 'cookie') => createExecutionContext({ principal: { tenantId: tenant, memberId: member, accountId: account, sessionId: session, credentialKind } })
const options = (c = context()) => ({ context: c, rls: true, retries: 0 })
async function fixture(expired = false) {
  const publicId = randomUUID()
  const [header] = await db.admin`INSERT INTO feishu_admin.msg_list_snapshot(public_id,identity_tenant_id,member_id,account_id,session_id,context_id,auth_version,filter_hash,page_size,snapshot_at,expires_at,candidate_count,item_count,discovery_seq)
    VALUES(${publicId},9001,9002,9007199254740993,9007199254740995,${randomUUID()},1,${'a'.repeat(64)},20,${expired ? '2000-01-01 00:00:00.000000' : '2099-01-01 00:00:00.000000'},${expired ? '2000-01-02 00:00:00.000000' : '2100-01-02 00:00:00.000000'},2,1,0) RETURNING id`
  // Historical/future timestamps are direct DB fixtures, not a production clock override.
  const id = String(header!.id)
  await db.admin`INSERT INTO feishu_admin.msg_list_snapshot_item(public_id,identity_tenant_id,member_id,account_id,session_id,snapshot_id,ordinal,conversation_id,conversation_public_id,participant_id,membership_version,pinned,pin_order,event_seq)
    VALUES(${randomUUID()},9001,9002,9007199254740993,9007199254740995,${id},2,4001,${randomUUID()},5001,1,false,0,0)`
  return { id, publicId }
}
it.each(['cookie', 'bearer'] as const)('MSG-SNAPSHOT-RLS-001: same-member different-session/account SQL visibility is rejected (%s)', async kind => {
  const f = await fixture()
  await executeDatasourceTransaction('Lark', async execute => {
    expect((await execute(sql`SELECT id FROM msg_list_snapshot WHERE public_id=${f.publicId}`)).rows).toHaveLength(1)
    expect((await execute(sql`SELECT id FROM msg_list_snapshot_item WHERE snapshot_id=${f.id}`)).rows).toHaveLength(1)
  }, options(context(undefined, undefined, undefined, undefined, kind)))
  for (const other of [context('9007199254740996'), context(undefined, '9007199254740994'), context(undefined, undefined, '9003'), context(undefined, undefined, undefined, '9004')]) {
    await executeDatasourceTransaction('Lark', async execute => {
      expect((await execute(sql`SELECT id FROM msg_list_snapshot WHERE public_id=${f.publicId}`)).rows).toEqual([])
      expect((await execute(sql`SELECT id FROM msg_list_snapshot_item WHERE snapshot_id=${f.id}`)).rows).toEqual([])
    }, options(other))
  }
})
it('MSG-SNAPSHOT-RLS-002: a forged child owner/session is refused by write guard and composite FK', async () => {
  const f = await fixture()
  const insert = sql`INSERT INTO msg_list_snapshot_item(public_id,identity_tenant_id,member_id,account_id,session_id,snapshot_id,ordinal,conversation_id,conversation_public_id,participant_id,membership_version,pinned,pin_order,event_seq) VALUES(${randomUUID()},9001,9002,9007199254740993,9007199254740995,${f.id},1,4002,${randomUUID()},5002,1,false,0,0)`
  await expect(executeDatasourceTransaction('Lark', execute => execute(insert), options(context('9007199254740996')))).rejects.toBeDefined()
  await expect(db.admin`INSERT INTO feishu_admin.msg_list_snapshot_item(public_id,identity_tenant_id,member_id,account_id,session_id,snapshot_id,ordinal,conversation_id,conversation_public_id,participant_id,membership_version,pinned,pin_order,event_seq) VALUES(${randomUUID()},9001,9002,9007199254740993,9007199254740996,${f.id},1,4002,${randomUUID()},5002,1,false,0,0)`).rejects.toMatchObject({code:'ER_NO_REFERENCED_ROW_2'})
  expect(await db.admin`SELECT ordinal FROM feishu_admin.msg_list_snapshot_item WHERE snapshot_id=${f.id}`).toEqual([{ordinal:'2'}])
})
it('MSG-SNAPSHOT-RLS-003: metadata is immutable and ordinary Web cannot delete it', async () => {
  const f = await fixture()
  await executeDatasourceTransaction('Lark', async execute => {
    await expect(execute(sql`UPDATE msg_list_snapshot SET page_size=1 WHERE id=${f.id}`)).rejects.toMatchObject({code:'ER_TABLEACCESS_DENIED_ERROR'})
    await expect(execute(sql`DELETE FROM msg_list_snapshot_item WHERE snapshot_id=${f.id}`)).rejects.toMatchObject({code:'ER_TABLEACCESS_DENIED_ERROR'})
  }, options())
  expect(await db.admin`SELECT page_size,item_count FROM feishu_admin.msg_list_snapshot WHERE id=${f.id}`).toEqual([{page_size:'20',item_count:'1'}])
})
it('MSG-SNAPSHOT-RLS-004: neutral Worker only sees/deletes expired entries and has no create/update grant', async () => {
  const live = await fixture(), old = await fixture(true)
  await worker.transaction(async tx => {
    await initializeTransactionContext(tx.execute, { rls: true, context: createExecutionContext({entrypoint:'worker',databaseScope:{worker:true}}) }, 'Lark')
    expect((await tx.query('SELECT NULLIF(@mokelay_app_account_id,\'\') AS account,NULLIF(@mokelay_app_session_id,\'\') AS session')).rows).toEqual([{account:null,session:null}])
    expect((await tx.query('SELECT id FROM msg_list_snapshot WHERE id IN (?,?) ORDER BY id',[live.id,old.id])).rows).toEqual([{id:old.id}])
    expect((await tx.query('SELECT id FROM msg_list_snapshot_item WHERE snapshot_id=?',[live.id])).rows).toEqual([])
    expect((await tx.query('DELETE FROM msg_list_snapshot_item WHERE snapshot_id=?',[live.id])).affectedRows).toBe(0)
    await expect(tx.query('UPDATE msg_list_snapshot SET item_count=0 WHERE id=?',[old.id])).rejects.toMatchObject({code:'ER_TABLEACCESS_DENIED_ERROR'})
    await expect(tx.query('INSERT INTO msg_list_snapshot(public_id) VALUES(?)',[randomUUID()])).rejects.toMatchObject({code:'ER_TABLEACCESS_DENIED_ERROR'})
    expect((await tx.query('DELETE FROM msg_list_snapshot_item WHERE snapshot_id=?',[old.id])).affectedRows).toBe(1)
    expect((await tx.query('DELETE FROM msg_list_snapshot WHERE id=?',[old.id])).affectedRows).toBe(1)
  })
  expect(await db.admin`SELECT id FROM feishu_admin.msg_list_snapshot WHERE id=${old.id}`).toEqual([])
  expect(await db.admin`SELECT id FROM feishu_admin.msg_list_snapshot WHERE id=${live.id}`).toHaveLength(1)
  expect(await db.admin`SELECT id FROM feishu_admin.msg_list_snapshot_item WHERE snapshot_id=${live.id}`).toHaveLength(1)
})
it('MSG-SNAPSHOT-RLS-005: controlled scope cannot replace actor account/session, and a neutral scope clears them', async () => {
  await executeDatasourceTransaction('Lark', async execute => {
    const scoped = createExecutionContext({principal:context().principal,databaseScope:{subject:{tenantId:'9010',memberId:'9011'}}})
    await initializeTransactionContext(execute, {context:scoped,rls:true}, 'Lark')
    expect((await execute(sql`SELECT @mokelay_app_tenant_id AS tenant,@mokelay_app_member_id AS member,@mokelay_app_account_id AS account,@mokelay_app_session_id AS session`)).rows).toEqual([{tenant:'9010',member:'9011',account:'9007199254740993',session:'9007199254740995'}])
    await initializeTransactionContext(execute, {context:createExecutionContext({databaseScope:{worker:true},entrypoint:'worker'}),rls:true}, 'Lark')
    expect((await execute(sql`SELECT NULLIF(@mokelay_app_account_id,'') AS account,NULLIF(@mokelay_app_session_id,'') AS session`)).rows).toEqual([{account:null,session:null}])
  }, options())
})
it('MSG-SNAPSHOT-RLS-006: retry and pooled commit/rollback never leave account/session markers', async () => {
  let attempts=0
  await executeDatasourceTransaction('Lark', async execute => {
    attempts++
    expect((await execute(sql`SELECT @mokelay_app_account_id AS account,@mokelay_app_session_id AS session`)).rows).toEqual([{account:'9007199254740993',session:'9007199254740995'}])
    if(attempts===1)throw Object.assign(new Error('controlled lock retry'),{code:'ER_LOCK_DEADLOCK'})
  }, {...options(),retries:1})
  expect(attempts).toBe(2)
  await expect(executeDatasourceTransaction('Lark',async()=>{throw new Error('controlled rollback')},options())).rejects.toThrow('controlled rollback')
  const connection=useDatasourceConnection('Lark');if(connection.databaseType!=='mysql')throw new Error('Expected MySQL')
  const clients=await Promise.all(Array.from({length:5},()=>connection.client.getConnection()))
  try{for(const client of clients){const[rows]=await client.query('SELECT @mokelay_app_account_id AS account,@mokelay_app_session_id AS session');expect(rows).toEqual([{account:null,session:null}])}}
  finally{clients.forEach(client=>client.release())}
})
it('MSG-SNAPSHOT-RLS-007: Web can insert its immutable metadata and sees the exact persisted owner/session', async () => {
  const publicId=randomUUID(),contextId=randomUUID(),conversation=randomUUID()
  await executeDatasourceTransaction('Lark',async execute=>{
    await execute(sql`INSERT INTO msg_list_snapshot(public_id,identity_tenant_id,member_id,account_id,session_id,context_id,auth_version,filter_hash,page_size,snapshot_at,expires_at,candidate_count,item_count,discovery_seq) VALUES(${publicId},9001,9002,9007199254740993,9007199254740995,${contextId},1,${'b'.repeat(64)},20,CURRENT_TIMESTAMP(6),CURRENT_TIMESTAMP(6)+INTERVAL 15 MINUTE,1,1,0)`)
    const rows=(await execute(sql`SELECT id FROM msg_list_snapshot WHERE public_id=${publicId}`)).rows
    expect(rows).toHaveLength(1)
    const id=String(rows[0]!.id)
    await execute(sql`INSERT INTO msg_list_snapshot_item(public_id,identity_tenant_id,member_id,account_id,session_id,snapshot_id,ordinal,conversation_id,conversation_public_id,participant_id,membership_version,pinned,pin_order,event_seq) VALUES(${randomUUID()},9001,9002,9007199254740993,9007199254740995,${id},1,4001,${conversation},5001,1,false,0,0)`)
  },options())
  expect(await db.admin`SELECT identity_tenant_id,member_id,account_id,session_id,context_id,item_count FROM feishu_admin.msg_list_snapshot WHERE public_id=${publicId}`).toEqual([{identity_tenant_id:'9001',member_id:'9002',account_id:'9007199254740993',session_id:'9007199254740995',context_id:contextId,item_count:'1'}])
  expect(await db.admin`SELECT ordinal,conversation_public_id,membership_version FROM feishu_admin.msg_list_snapshot_item WHERE conversation_public_id=${conversation}`).toEqual([{ordinal:'1',conversation_public_id:conversation,membership_version:'1'}])
})

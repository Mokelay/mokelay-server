import { afterAll, beforeAll, expect, it } from 'vitest'
import { randomUUID } from 'node:crypto'
import { createLarkMysqlTestDatabase } from '../helpers/lark-mysql'

let database: Awaited<ReturnType<typeof createLarkMysqlTestDatabase>>
beforeAll(async () => { database = await createLarkMysqlTestDatabase() }, 120_000)
afterAll(async () => { await database?.close() })

it('MYSQL-FIXTURE-001: executes typed fixture reads/writes and returning values on the complete private lark database', async () => {
  const db=database.admin
  const [tenant]=await db`INSERT INTO feishu_admin.tenant(code,name) VALUES (${randomUUID()},'Controlled fixture') RETURNING id,public_id,name`
  expect(tenant!.id).toMatch(/^[1-9]\d*$/);expect(tenant!.public_id).toMatch(/^[a-f0-9-]{36}$/)
  const [member]=await db`INSERT INTO feishu_admin.member(public_id,tenant_id,display_name,account_status) VALUES (${randomUUID()},${tenant!.id},'Before','active') RETURNING id,row_version`
  const updated=await db`UPDATE feishu_admin.member SET display_name='After' WHERE id=${member!.id} RETURNING display_name,row_version`
  expect(updated).toEqual([{display_name:'After',row_version:'2'}])
  await expect(db.begin(async tx=>{await tx`UPDATE feishu_admin.member SET display_name='Rolled back' WHERE id=${member!.id}`;throw Error('abort')})).rejects.toThrow('abort')
  expect(await db`SELECT display_name FROM feishu_admin.member WHERE id=${member!.id}`).toEqual([{display_name:'After'}])
  expect((await db`SELECT count(*)::int AS total FROM feishu_admin.member`)[0]!.total).toBe(1)
})

it('MYSQL-FIXTURE-002: installs real controlled failure triggers and resets only its private process data', async () => {
  const db=database.admin
  await db.unsafe("CREATE FUNCTION feishu_admin.fixture_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.name='fail' THEN RAISE EXCEPTION 'controlled failure'; END IF; RETURN NEW; END $$; CREATE TRIGGER fixture_failure BEFORE INSERT ON feishu_admin.tenant FOR EACH ROW EXECUTE FUNCTION feishu_admin.fixture_failure()")
  try {await expect(db`INSERT INTO feishu_admin.tenant(code,name) VALUES (${randomUUID()},'fail')`).rejects.toMatchObject({code:'ER_SIGNAL_EXCEPTION'})}
  finally{await db.unsafe('DROP TRIGGER fixture_failure ON feishu_admin.tenant; DROP FUNCTION feishu_admin.fixture_failure()')}
  await db`TRUNCATE feishu_admin.tenant RESTART IDENTITY CASCADE`
  expect(await db`SELECT id FROM feishu_admin.tenant`).toEqual([])
  expect(await db`SELECT id FROM feishu_admin.member`).toEqual([])
  expect((await db`SELECT count(*)::int AS total FROM feishu_admin.permission`)[0]!.total).toBe(44)
})

it('MYSQL-FIXTURE-003: preserves microseconds, text values, aggregate types and lock timeout restoration', async () => {
  const db = database.admin, at = '2030-01-01T00:00:00.123456Z'
  const [tenant] = await db`INSERT INTO feishu_admin.tenant(code,name) VALUES (${randomUUID()},${at}) RETURNING id,name`
  expect(tenant!.name).toBe(at)
  await db`INSERT INTO feishu_admin.audit_event(tenant_id,request_id,action,object_type,object_key,outcome,occurred_at,changes) VALUES (${tenant!.id},${randomUUID()},'fixture','fixture','fixture','success',${at}::text::timestamptz,'{}')`
  expect(await db`SELECT to_char(occurred_at,'US') AS fraction FROM feishu_admin.audit_event WHERE tenant_id=${tenant!.id}`).toEqual([{ fraction: '123456' }])
  expect(await db`SELECT count(occurred_at)::int AS present FROM feishu_admin.audit_event WHERE tenant_id=${tenant!.id}`).toEqual([{ present: 1 }])
  await db.begin(async tx => { await tx`SET LOCAL lock_timeout='100ms'`; await tx`SELECT id FROM feishu_admin.tenant WHERE id=${tenant!.id} FOR UPDATE NOWAIT` })
  await expect(db.begin(async () => { throw Error('original error') })).rejects.toThrow('original error')
  expect(await db.unsafe('SELECT n FROM generate_series(1,3)')).toEqual([{ n: 1 }, { n: 2 }, { n: 3 }])
})

it('MYSQL-FIXTURE-004: default truncation retains identity allocation across independently scoped rate buckets', async () => {
  const db = database.admin
  const [first] = await db`INSERT INTO feishu_admin.browser_session(binding_hash,display_name,expires_at) VALUES (${randomUUID()},'Fixture browser',now()+interval '1 hour') RETURNING id`
  await db`TRUNCATE feishu_admin.browser_session CASCADE`
  const [second] = await db`INSERT INTO feishu_admin.browser_session(binding_hash,display_name,expires_at) VALUES (${randomUUID()},'Fixture browser',now()+interval '1 hour') RETURNING id`
  expect(BigInt(second!.id)).toBeGreaterThan(BigInt(first!.id))
  await db`TRUNCATE feishu_admin.browser_session CASCADE`
  const [third] = await db`INSERT INTO feishu_admin.browser_session(binding_hash,display_name,expires_at) VALUES (${randomUUID()},'Fixture browser',now()+interval '1 hour') RETURNING id`
  expect(BigInt(third!.id)).toBeGreaterThan(BigInt(second!.id))
})

import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { createLarkMysqlTestDatabase } from '../helpers/lark-mysql'
import { roleProbe } from '../helpers/lark-role-probe'

let db: Awaited<ReturnType<typeof createLarkMysqlTestDatabase>>
let worker: Awaited<ReturnType<typeof roleProbe>>, web: Awaited<ReturnType<typeof roleProbe>>
beforeAll(async () => { db = await createLarkMysqlTestDatabase(); worker = await roleProbe(db.workerUrl); web = await roleProbe() }, 120000)
afterAll(async () => { await worker?.close(); await web?.close(); await db?.close() })
async function fixture() {
  const tenants = [], members = []
  for (const name of ['source', 'owner', 'unrelated']) {
    const [tenant] = await db.admin`INSERT INTO feishu_admin.tenant(code,name) VALUES(${randomUUID()},${name}) RETURNING id`
    const [member] = await db.admin`INSERT INTO feishu_admin.member(tenant_id,public_id,display_name) VALUES(${tenant!.id},${randomUUID()},${name}) RETURNING id,public_id`
    tenants.push(tenant!.id); members.push(member!)
  }
  await worker.context('tenant_id', tenants[0]!); await worker.context('worker_scope', '1')
  await web.context('tenant_id', tenants[0]!); await web.context('worker_scope', '1')
  return { source: tenants[0]!, owner: tenants[1]!, unrelated: tenants[2]!, members }
}
async function denied(action: PromiseLike<unknown>) {
  await expect(action).rejects.toMatchObject({ code: 'ER_SIGNAL_EXCEPTION' })
}
it('MYSQL-PEER-SECURITY-001: routing facts expose only the source participant, never foreign write authority or Web access', async () => {
  const f = await fixture(), [source, owner, unrelated] = f.members
  const [task] = await db.admin`INSERT INTO feishu_admin.task_item(tenant_id,public_id,creator_tenant_id,creator_member_id,title,description_ast) VALUES(${f.owner},${randomUUID()},${f.owner},${owner!.id},'Owner task',${db.admin.json({})}) RETURNING id`
  const [calendar] = await db.admin`INSERT INTO feishu_admin.cal_calendar(tenant_id,public_id,owner_tenant_id,owner_member_id,kind,name,timezone) VALUES(${f.owner},${randomUUID()},${f.owner},${owner!.id},'shared','Calendar','UTC') RETURNING id`
  const [event] = await db.admin`INSERT INTO feishu_admin.cal_event(tenant_id,public_id,calendar_id,organizer_tenant_id,organizer_member_id,title,description_ast,time_kind,timezone,start_at,end_at) VALUES(${f.owner},${randomUUID()},${calendar!.id},${f.owner},${owner!.id},'Meeting',${db.admin.json({})},'timed','UTC','2030-01-01 00:00:00','2030-01-01 01:00:00') RETURNING id`
  const [space] = await db.admin`INSERT INTO feishu_admin.doc_space(tenant_id,kind,name,owner_member_id) VALUES(${f.owner},'shared','Documents',${owner!.id}) RETURNING id`
  const [managed] = await db.admin`INSERT INTO feishu_admin.managed_resource(tenant_id,kind,external_key,title,owner_member_id) VALUES(${f.owner},'doc',${randomUUID()},'Document',${owner!.id}) RETURNING id`
  const [resource] = await db.admin`INSERT INTO feishu_admin.doc_resource(tenant_id,managed_resource_id,space_id,kind,title,owner_member_id) VALUES(${f.owner},${managed!.id},${space!.id},'document','Document',${owner!.id}) RETURNING id`
  const ids: Record<string,string> = {}
  for (const [tenant, member] of [[f.source,source!],[f.unrelated,unrelated!]] as const) {
    const [assignment] = await db.admin`INSERT INTO feishu_admin.task_assignment(tenant_id,public_id,task_id,assignee_tenant_id,assignee_member_id) VALUES(${f.owner},${randomUUID()},${task!.id},${tenant},${member.id}) RETURNING id`
    const [attendee] = await db.admin`INSERT INTO feishu_admin.cal_attendee(tenant_id,public_id,event_id,attendee_tenant_id,attendee_member_id) VALUES(${f.owner},${randomUUID()},${event!.id},${tenant},${member.id}) RETURNING id`
    const [acl] = await db.admin`INSERT INTO feishu_admin.doc_acl(tenant_id,resource_id,principal_kind,principal_tenant_id,principal_public_id,role) VALUES(${f.owner},${resource!.id},'member',${tenant},${member.public_id},'viewer') RETURNING id`
    const [ticket] = await db.admin`INSERT INTO feishu_admin.doc_ticket(tenant_id,resource_id,member_id,ticket_hash,epoch,expires_at) VALUES(${f.owner},${resource!.id},${member.id},${randomUUID().replaceAll('-','').padEnd(64,'0')},1,now()+interval '30 seconds') RETURNING id`
    if (tenant === f.source) Object.assign(ids,{task_assignment:assignment!.id,cal_attendee:attendee!.id,doc_acl:acl!.id,doc_ticket:ticket!.id})
  }
  const beforeTicket = await db.admin`SELECT expires_at FROM feishu_admin.doc_ticket WHERE id=${ids.doc_ticket}`
  for (const [table,id] of Object.entries(ids)) {
    expect(await worker.read('SELECT id FROM feishu_admin.'+table+' WHERE tenant_id=?',[f.owner])).toEqual([{id}])
    await web.context('worker_scope', '0')
    const webBaseline = await web.read('SELECT id FROM feishu_admin.'+table+' WHERE tenant_id=?',[f.owner])
    expect(webBaseline).toEqual(table === 'cal_attendee' ? [{id}] : [])
    await web.context('worker_scope', '1')
    expect(await web.read('SELECT id FROM feishu_admin.'+table+' WHERE tenant_id=?',[f.owner])).toEqual(webBaseline)
  }
  await denied(worker.read('UPDATE feishu_admin.task_assignment SET revoked_at=now() WHERE id=?',[ids.task_assignment]))
  await denied(worker.read('UPDATE feishu_admin.cal_attendee SET left_at=now() WHERE id=?',[ids.cal_attendee]))
  await denied(worker.read('DELETE FROM feishu_admin.doc_acl WHERE id=?',[ids.doc_acl]))
  await denied(worker.read('UPDATE feishu_admin.doc_ticket SET expires_at=now() WHERE id=?',[ids.doc_ticket]))
  expect(await db.admin`SELECT revoked_at FROM feishu_admin.task_assignment WHERE id=${ids.task_assignment}`).toEqual([{revoked_at:null}])
  expect(await db.admin`SELECT left_at FROM feishu_admin.cal_attendee WHERE id=${ids.cal_attendee}`).toEqual([{left_at:null}])
  expect(await db.admin`SELECT id FROM feishu_admin.doc_acl WHERE id=${ids.doc_acl}`).toEqual([{id:ids.doc_acl}])
  expect(await db.admin`SELECT expires_at FROM feishu_admin.doc_ticket WHERE id=${ids.doc_ticket}`).toEqual(beforeTicket)
})
it('MYSQL-PEER-SECURITY-002: only an active durable handoff enables the peer tenant lock, never tenant mutation', async () => {
  const f = await fixture(), source = f.members[0]!
  const [job] = await db.admin`INSERT INTO feishu_admin.admin_job(tenant_id,kind,requested_by_id,idempotency_key,status,parameters) VALUES(${f.source},'transfer',${source.id},${randomUUID()},'running',${db.admin.json({peer_tenant_id:f.owner})}) RETURNING id`
  const [receiver] = await db.admin`INSERT INTO feishu_admin.member(tenant_id,public_id,display_name) VALUES(${f.source},${randomUUID()},'Receiver') RETURNING id`
  const [handoff] = await db.admin`INSERT INTO feishu_admin.org_offboarding(tenant_id,member_id,receiver_member_id,initiated_by_id,job_id,state) VALUES(${f.source},${source.id},${receiver!.id},${source.id},${job!.id},'running') RETURNING id`
  expect(await worker.read('SELECT id FROM feishu_admin.tenant WHERE id=? FOR UPDATE',[f.owner])).toEqual([{id:f.owner}])
  expect(await worker.read('SELECT id FROM feishu_admin.tenant WHERE id=?',[f.unrelated])).toEqual([])
  expect(await web.read('SELECT id FROM feishu_admin.tenant WHERE id=?',[f.owner])).toEqual([])
  await denied(worker.read('UPDATE feishu_admin.tenant SET id=id WHERE id=?',[f.owner]))
  await db.admin`UPDATE feishu_admin.org_offboarding SET state='completed',docs_state='completed',messenger_state='completed',tasks_state='completed',calendar_state='completed',files_state='completed',completed_at=now() WHERE id=${handoff!.id}`
  expect(await worker.read('SELECT id FROM feishu_admin.tenant WHERE id=? FOR UPDATE',[f.owner])).toEqual([])
})

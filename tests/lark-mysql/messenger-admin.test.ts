import { randomUUID } from 'node:crypto'
import { expect, it } from 'vitest'
import type { ApplicationRelease } from 'mokelay-server-core/utils/application-release'
import { grantMessengerAdmin } from '../helpers/messenger-admin'
import { larkCandidateRelease } from '../helpers/lark-candidate-release'
import { pushRelease } from '../helpers/messenger-push-release'
import { messengerM1ErrorMap } from '../helpers/messenger-m1-release'
import { realtimeFixture, type RealtimeTestActor as Actor } from '../helpers/messenger-realtime-fixture'
import { auditedFetch, assertLarkApiData } from '../helpers/lark-evidence'

const routes = {
  adminGroupList: ['f14249e2-f60d-5ea3-b4c4-3da6b8150577','GET','groups','group_list'],
  adminGroupUpdate: ['783585d5-92ab-5fdf-84f2-8c296424838c','PATCH','groups/{conversation_id}','group_update'],
  adminPolicyGet: ['b77be924-2d1c-5ae9-a949-7053bd3fcb35','GET','policy','policy_get'],
  adminPolicyUpdate: ['2dc64f83-5f57-55ae-a336-f813f5ab51db','PUT','policy','policy_update'],
} as const
type Name = keyof typeof routes
const path = (name:Name) => '/api/lark/'+routes[name][0]
async function candidate() {
  if (process.env.LARK_MESSENGER_RELEASE) return pushRelease()
  const names = Object.keys(routes) as Name[]
  const entries:ApplicationRelease['http'] = names.map(name => {
    const [uuid, method, suffix] = routes[name]
    return {uuid, module:'messenger', method:method==='GET'?'GET':'POST', path:path(name), auth:'session',
      credentialKinds:['cookie'], transport:'json', errorMap:messengerM1ErrorMap,
      origin:{operationId:name, method, path:'/api/messenger/v1/admin/'+suffix}}
  })
  return larkCandidateRelease(entries, Object.fromEntries(names.map(name=>[routes[name][0],
    'apis/messenger_admin_'+routes[name][3]+'.json'])), 'messenger-admin-test', [],
    names.flatMap(name=>['request','response'].map(k=>'contracts/messenger/admin-'+routes[name][3].replace('_','-')+'.'+k+'.json')))
}
const f=realtimeFixture(false,false,candidate)
async function administrator(resource:'policy'|'group') {
  const a=await grantMessengerAdmin(f,await f.actor(),'messenger.'+resource+'.read')
  const sql=f.database.admin
  await sql`INSERT INTO feishu_admin.admin_role_grant(tenant_id,role_id,permission_id,scope_id)
    SELECT g.tenant_id,g.role_id,p.id,g.scope_id FROM feishu_admin.admin_role_grant g
    JOIN feishu_admin.permission p ON p.code=${'messenger.'+resource+'.manage'} WHERE g.tenant_id=${a.t}`
  return a
}
async function get(a:Actor, name:Name, query='', bearer=false) {
  return (await auditedFetch(f.base+path(name)+query,{headers:bearer?a.bearer:a.cookie})).json()
}
async function post(a:Actor, name:Name, body:object, key:string=randomUUID()) {
  return (await auditedFetch(f.base+path(name),{method:'POST',headers:{...a.cookie,
    'content-type':'application/json','Idempotency-Key':key},body:JSON.stringify(body)})).json()
}
async function group(a:Actor,name:string,department:string|null=null) {
  const id=randomUUID()
  await f.database.admin`INSERT INTO feishu_admin.msg_conversation(public_id,owner_tenant_id,owner_member_id,kind,name,
    governance_kind,department_id,next_seq,next_event_seq,member_limit,settings,active_member_count)
    VALUES(${id},${a.t},${a.m},'group',${name},${department?'department':'normal'},${department},10,8,100,
    '{"description":"existing","speak":"managers","searchable":false}',3)`
  return id
}
it('TC-MSG-ADMIN-POLICY-001 tenant defaults, live policy, replay, immutable retention, CAS and one audit',async()=>{
  const a=await administrator('policy'),sql=f.database.admin
  const initial=await get(a,'adminPolicyGet')
  expect(initial).toMatchObject({ok:true,data:{version:1,group_limit:500,retention_days:null,member_export_allowed:false}})
  const policy={...initial.data,edit_window_seconds:0,edit_allowed:false,member_export_allowed:true,group_limit:120}
  const key=randomUUID(),cmd={expected_version:1,policy}
  const send=(body:object,id?:string)=>post(a,'adminPolicyUpdate',body,id)
  expect(await send({...cmd,policy:{...policy,retention_days:30}})).toMatchObject({ok:false,error:{code:'RETENTION_PREVIEW_REQUIRED'}})
  const saved=await send(cmd,key)
  expect(saved).toMatchObject({ok:true,data:{...policy,version:2}})
  expect((await send(cmd,key)).data).toEqual(saved.data)
  expect(await send({...cmd,policy:initial.data},key)).toMatchObject({ok:false,error:{code:'IDEMPOTENCY_CONFLICT'}})
  expect(await send(cmd)).toMatchObject({ok:false,error:{code:'VERSION_CONFLICT'}})
  const [proof]=await sql`SELECT p.row_version,p.group_limit,p.retention_days,a.actor_member_id,a.action FROM feishu_admin.msg_policy p
    JOIN feishu_admin.msg_audit a ON a.tenant_id=p.tenant_id WHERE p.tenant_id=${a.t}`
  assertLarkApiData('adminPolicyUpdate','Policy version and actor audit on the owning tenant',proof,
    {row_version:'2',group_limit:'120',retention_days:null,actor_member_id:a.m,action:'policy.update'})
  const actual=await get(a,'adminPolicyGet')
  expect(actual.data).toEqual(saved.data)
  const [row]=await sql`SELECT row_version,group_limit,edit_window_seconds,member_export_allowed FROM feishu_admin.msg_policy WHERE tenant_id=${a.t}`
  assertLarkApiData('adminPolicyGet','Returned policy matches committed values including zero and false',
    [String(actual.data.version),String(actual.data.group_limit),String(actual.data.edit_window_seconds),actual.data.member_export_allowed],
    [row!.row_version,row!.group_limit,row!.edit_window_seconds,!!Number(row!.member_export_allowed)])
  expect(await get(a,'adminPolicyGet','',true)).toMatchObject({ok:false})
  expect(await get(await f.actor(a.t),'adminPolicyGet')).toMatchObject({ok:false})
})
it('TC-MSG-ADMIN-SCOPE-001 owner filtering, no private data, cursor binding, version race and event ordering',async()=>{
  const a=await administrator('group'),sql=f.database.admin
  const first=await group(a,'Team A'),second=await group(a,'Team B'),other=await group(await f.actor(),'Team outsider')
  const page=await get(a,'adminGroupList','?q=Team&limit=1')
  expect(page).toMatchObject({ok:true,data:{items:[{id:second,version:1}],next_cursor:expect.any(String)}})
  const token=encodeURIComponent(page.data.next_cursor)
  const next=await get(a,'adminGroupList','?q=Team&limit=1&cursor='+token)
  expect(next).toMatchObject({ok:true,data:{items:[{id:first}],next_cursor:null}})
  expect(JSON.stringify(next)).not.toMatch(/unread|private|description|speak/)
  expect(await get(a,'adminGroupList','?q=Other&limit=1&cursor='+token)).toMatchObject({ok:false,error:{code:'CURSOR_INVALID'}})
  const rows=await sql`SELECT public_id FROM feishu_admin.msg_conversation WHERE owner_tenant_id=${a.t} ORDER BY id DESC`
  assertLarkApiData('adminGroupList','Scope-limited pagination equals the owning tenant SQL order',
    [...page.data.items,...next.data.items].map(x=>x.id),rows.map(x=>x.public_id))
  const cmd={conversation_id:first,expected_version:1,member_limit:55,searchable:true}
  const send=(body:object,id?:string)=>post(a,'adminGroupUpdate',body,id)
  expect(await send({...cmd,conversation_id:other})).toMatchObject({ok:false})
  expect(await send({...cmd,member_limit:2})).toMatchObject({ok:false,error:{code:'GROUP_FULL'}})
  const key=randomUUID(),r=await Promise.all([send(cmd,key),send(cmd)])
  const success=r.find(x=>x.ok)
  expect(r).toContainEqual(expect.objectContaining({ok:true}))
  expect(success.data).toMatchObject({id:first,member_limit:55,searchable:true,version:2})
  expect(r.find(x=>!x.ok)).toMatchObject({error:{code:'VERSION_CONFLICT'}})
  if (r[0].ok) expect((await send(cmd,key)).data).toEqual(success.data)
  const proof=await sql`SELECT c.row_version,c.member_limit,c.next_event_seq,e.event_seq,e.event_type,a.actor_member_id
    FROM feishu_admin.msg_conversation c JOIN feishu_admin.msg_event e ON e.conversation_id=c.id
    JOIN feishu_admin.msg_audit a ON a.conversation_id=c.id WHERE c.public_id=${first}`
  assertLarkApiData('adminGroupUpdate','Single CAS winner, one audit and one durable event',proof,
    [{row_version:'2',member_limit:'55',next_event_seq:'9',event_seq:'8',event_type:'group.settings_updated',actor_member_id:a.m}])
  const [settings]=await sql`SELECT settings FROM feishu_admin.msg_conversation WHERE public_id=${first}`
  expect(JSON.stringify(settings)).toContain('existing')
  expect(JSON.stringify(settings)).toContain('managers')
})

it('TC-MSG-ADMIN-SCOPE-002 role scope is evaluated against the department on the group and rechecked for replay',async()=>{
  const a=await administrator('group'),sql=f.database.admin
  const dept=async()=>{
    const [row]=await sql`INSERT INTO feishu_admin.department(tenant_id,code,name)
      VALUES(${a.t},${randomUUID()},'Admin scope') RETURNING id,public_id`
    return row!
  }
  const allowed=await dept(),excluded=await dept()
  const [scope]=await sql`SELECT scope_id FROM feishu_admin.admin_role_grant WHERE tenant_id=${a.t} LIMIT 1`
  await sql`UPDATE feishu_admin.scope_set SET base_mode='selected' WHERE id=${scope!.scope_id}`
  await sql`INSERT INTO feishu_admin.scope_department(tenant_id,scope_id,target_id,effect,include_descendants)
    VALUES(${a.t},${scope!.scope_id},${allowed.id},'include',false)`
  const visible=await group(a,'Scoped A',allowed.id), hidden=await group(a,'Scoped B',excluded.id), normal=await group(a,'Scoped C')
  const list=await get(a,'adminGroupList')
  expect(list).toMatchObject({ok:true,data:{items:[{id:visible,department_id:allowed.public_id}]}})
  const change=(id:string,key:string=randomUUID())=>post(a,'adminGroupUpdate',{conversation_id:id,member_limit:60,expected_version:1},key)
  for (const id of [hidden,normal]) expect(await change(id)).toMatchObject({ok:false,error:{code:'FORBIDDEN'}})
  expect(await post(a,'adminGroupUpdate',{conversation_id:visible,expected_version:1,searchable:true})).toMatchObject({ok:false,error:{code:'FORBIDDEN'}})
  const key=randomUUID()
  expect(await change(visible,key)).toMatchObject({ok:true,data:{member_limit:60,version:2,searchable:false}})
  expect(await change(visible,key)).toMatchObject({ok:true,data:{member_limit:60,version:2}})
  await sql`DELETE FROM feishu_admin.scope_department WHERE scope_id=${scope!.scope_id}`
  expect(await change(visible,key)).toMatchObject({ok:false,error:{code:'FORBIDDEN'}})
  const rows=await sql`SELECT public_id,row_version,member_limit FROM feishu_admin.msg_conversation WHERE owner_tenant_id=${a.t} ORDER BY id`
  assertLarkApiData('adminGroupUpdate','Excluded and unbound groups unchanged, revoked scope cannot replay',
    rows,[{public_id:visible,row_version:'2',member_limit:'60'},{public_id:hidden,row_version:'1',member_limit:'100'},
      {public_id:normal,row_version:'1',member_limit:'100'}])
})

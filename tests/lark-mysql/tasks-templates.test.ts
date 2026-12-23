import {randomUUID} from 'node:crypto'
import {expect,it} from 'vitest'
import {tasksFixture,type TasksActor} from '../helpers/tasks-fixture'
import {assertLarkApiData} from '../helpers/lark-evidence'
const ops=['templateList','templatePreview','templateInstantiate']
const f=tasksFixture(ops),request=f.request
const ok=(v:any)=>{expect(v,JSON.stringify(v)).toMatchObject({ok:true});return v.data}
const denied=(v:any,code:string)=>expect(v,JSON.stringify(v)).toMatchObject({ok:false,error:{code}})
async function templates(a:TasksActor){return ok(await request(a,'templateList'))}
it('AC-TASK-TEMPLATE-CATALOG: scoped defaults, current tenant revision, disabled template, read-only preview',async()=>{
 const a=await f.actor(),b=await f.actor(),sql=f.database.admin,defaults=await templates(a)
 expect(defaults).toMatchObject({total_visible:3,next_cursor:'',items:[{code:'project',name:'项目管理'},{code:'meeting',name:'会议待办'},{code:'onboarding',name:'新员工入职'}]})
 expect(await templates(a)).toEqual(defaults)
 const other=await templates(b)
 expect(other.items[0].id).not.toBe(defaults.items[0].id)
 denied(await request(b,'templatePreview',{template_id:defaults.items[0].id}),'FORBIDDEN')
 for(const entry of defaults.items)expect(ok(await request(a,'templatePreview',{template_id:entry.id}))).toEqual(entry)
 const project=randomUUID(),structure={groups:[{name:'待办',sample_titles:['确认项目']}],fields:[]}
 await sql`INSERT INTO feishu_admin.task_template(public_id,tenant_id,code,name,template_version,structure,enabled)
   VALUES(${project},${a.t},'project','项目变体',2,${JSON.stringify(structure)},1),(${randomUUID()},${a.t},'meeting','已停用',1,${JSON.stringify(structure)},0)`
 const changed=await templates(a),preview=ok(await request(a,'templatePreview',{template_id:project}))
 expect(changed).toMatchObject({total_visible:2,items:[{id:project,version:2,name:'项目变体'},{code:'onboarding'}]})
 denied(await request(a,'templatePreview',{template_id:defaults.items[1].id}),'FORBIDDEN')
 expect(await templates(b)).toEqual(other)
 const live=await sql`SELECT public_id AS id,template_version AS version FROM feishu_admin.task_template WHERE tenant_id=${a.t} AND enabled=1`
 assertLarkApiData('templateList','Tenant override from current enabled row, disabled row suppresses built-in',live,[{id:changed.items[0].id,version:2}])
 assertLarkApiData('templatePreview','Preview uses registered structure, never creates business data',
  {preview,lists:await sql`SELECT id FROM feishu_admin.task_list WHERE tenant_id=${a.t}`},
  {preview:{id:project,version:2,code:'project',name:'项目变体',groups:['待办'],sample_titles:['确认项目']},lists:[]})
},30000)
it('AC-TASK-TEMPLATE-CREATE / BLANK: clone all three templates, isolated IDs and owner-only samples, omit samples explicitly',async()=>{
 const a=await f.actor(),sql=f.database.admin,page=await templates(a)
 for(const tpl of page.items){
   const body={template_id:tpl.id,name:'新建'+tpl.name},key=randomUUID()
   const l=ok(await request(a,'templateInstantiate',body,{key}))
   expect(l.groups.map((g:any)=>g.name)).toEqual(tpl.groups)
   expect(ok(await request(a,'templateInstantiate',body,{key}))).toEqual(l)
   denied(await request(a,'templateInstantiate',{...body,keep_sample_data:false},{key}),'IDEMPOTENCY_CONFLICT')
   const blank=ok(await request(a,'templateInstantiate',{...body,keep_sample_data:false}))
   expect(blank.id).not.toBe(l.id)
   expect(blank.groups.map((g:any)=>g.id)).not.toEqual(l.groups.map((g:any)=>g.id))
   const samples=await sql`SELECT t.title,t.creator_member_id,c.assignee_member_id FROM feishu_admin.task_item t
    JOIN feishu_admin.task_list_item i ON i.task_id=t.id JOIN feishu_admin.task_list l ON l.id=i.list_id JOIN feishu_admin.task_assignment c ON c.task_id=t.id
    WHERE l.public_id=${l.id} ORDER BY t.id`
   const fields=await sql`SELECT d.public_id,l.public_id AS list_id,d.name FROM feishu_admin.task_field d JOIN feishu_admin.task_field_mount m ON m.field_id=d.id JOIN feishu_admin.task_list l ON l.id=m.list_id WHERE l.public_id IN (${l.id},${blank.id}) ORDER BY d.id`
   const fullFields=fields.filter((d:any)=>d.list_id===l.id),blankFields=fields.filter((d:any)=>d.list_id===blank.id)
   expect(fullFields.length).toBeGreaterThan(0)
   expect(fullFields.map((d:any)=>d.name)).toEqual(blankFields.map((d:any)=>d.name))
   expect(new Set(fields.map((d:any)=>d.public_id)).size).toBe(fields.length)
   const without=await sql`SELECT i.task_id FROM feishu_admin.task_list_item i JOIN feishu_admin.task_list l ON l.id=i.list_id WHERE l.public_id=${blank.id}`
   assertLarkApiData('templateInstantiate','Synthetic samples assigned once to the creator, no blank list tasks: '+tpl.code,
    {samples,without},{samples:tpl.sample_titles.map((title:string)=>({title,creator_member_id:a.m,assignee_member_id:a.m})),without:[]})
 }
 expect(await sql`SELECT id FROM feishu_admin.task_notification WHERE tenant_id=${a.t}`).toEqual([])
 expect(await sql`SELECT id FROM feishu_admin.task_grant WHERE tenant_id=${a.t}`).toEqual([])
 expect(await sql`SELECT id FROM feishu_admin.task_subscription WHERE tenant_id=${a.t}`).toEqual([])
},30000)
it('AC-TASK-TEMPLATE-ROLLBACK: failed sample assignment removes earlier group, field and idempotency writes',async()=>{
 const a=await f.actor(),sql=f.database.admin,p=await templates(a),body={name:'事务验收',template_id:p.items[0].id},key=randomUUID()
 await sql.unsafe("CREATE TRIGGER test_template_failure BEFORE INSERT ON task_assignment FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='ROLLBACK'")
 try{expect(await request(a,'templateInstantiate',body,{key})).toMatchObject({ok:false})}
 finally{await sql.unsafe('DROP TRIGGER test_template_failure')}
 for(const table of ['task_item','task_list','task_group','task_assignment','task_field','task_idempotency'])expect(await sql.unsafe('SELECT id FROM '+table+' WHERE tenant_id='+a.t)).toEqual([])
 expect(ok(await request(a,'templateInstantiate',body,{key}))).toMatchObject({name:body.name})
},30000)

import {randomUUID} from 'node:crypto'
import {expect,it} from 'vitest'
import {tasksFixture,type TasksActor} from '../helpers/tasks-fixture'
import {assertLarkApiData} from '../helpers/lark-evidence'
const ops=['listCreate','listGet','taskGet','fieldList','fieldCreate','fieldUpdate','fieldMount','fieldValueSet','fieldOptionRemove']
const f=tasksFixture(ops),request=f.request
const ok=(v:any)=>{expect(v,JSON.stringify(v)).toMatchObject({ok:true});return v.data}
const denied=(v:any,code:string)=>expect(v,JSON.stringify(v)).toMatchObject({ok:false,error:{code}})
const match=(version:number,key=randomUUID())=>({ifMatch:'"'+version+'"',key})
async function list(a:TasksActor){return ok(await request(a,'listCreate',{name:'成员清单'}))}
const options=[{label:'高',color:'#FF2222'},{label:'中',color:'#AAFF33'},{label:'低',color:'#01BA22'}]
const field=(list_id:string)=>({list_id,name:'优先级',kind:'single',options})
async function task(a:TasksActor,lists:string[]) {
 const sql=f.database.admin
 const [row]=await sql`INSERT INTO feishu_admin.task_item(public_id,tenant_id,creator_tenant_id,creator_member_id,title,description_ast)
   VALUES(${randomUUID()},${a.t},${a.t},${a.m},'发布','[]') RETURNING id,public_id`
 for(const id of lists) {
   const [l]=await sql`SELECT id FROM feishu_admin.task_list WHERE public_id=${id}`
   await sql`INSERT INTO feishu_admin.task_list_item(public_id,tenant_id,list_id,task_id) VALUES(${randomUUID()},${a.t},${l!.id},${row!.id})`
 }
 return {task_id:row!.public_id,id:row!.id}
}
it('AC-TASK-FIELD: metadata, immutable type, mount and detach without leaking the second list',async()=>{
 const a=await f.actor(),b=await f.actor(a.t),first=await list(a),second=await list(a),sql=f.database.admin
 const k=match(1),body=field(first.id),value=ok(await request(a,'fieldCreate',body,k))
 expect(value).toMatchObject({name:body.name,kind:body.kind,version:1,mounted_list_ids:[first.id],options})
 expect(ok(await request(a,'fieldCreate',body,k))).toEqual(value)
 assertLarkApiData('fieldCreate','Option identities and positions belong to the one committed field',await sql`SELECT o.public_id,o.label,o.color FROM feishu_admin.task_field_option o JOIN feishu_admin.task_field d ON o.field_id=d.id WHERE d.public_id=${value.id} ORDER BY o.position`,value.options.map((o:any)=>({public_id:o.id,label:o.label,color:o.color})))
 const ids={list_id:first.id},definition={field_id:value.id}
 const page=ok(await request(a,'fieldList',ids))
 expect(page).toEqual({items:[value],total_visible:1,next_cursor:''})
 denied(await request(b,'fieldList',ids),'LIST_UNAVAILABLE')
 assertLarkApiData('fieldList','Only the requested mount is projected',await sql`SELECT l.public_id FROM feishu_admin.task_field_mount m JOIN feishu_admin.task_list l ON m.list_id=l.id WHERE l.public_id=${first.id}`,
   page.items[0].mounted_list_ids.map((public_id:string)=>({public_id})))
 const update={...definition,name:'风险级别'}
 denied(await request(a,'fieldUpdate',{...update,kind:'date'},match(1)),'TYPE_IMMUTABLE')
 expect(ok(await request(a,'fieldUpdate',update,match(1)))).toMatchObject({version:2,name:update.name})
 assertLarkApiData('fieldUpdate','Name revision and original kind persisted',await sql`SELECT name,kind,row_version FROM feishu_admin.task_field WHERE public_id=${value.id}`,[{name:update.name,kind:'single',row_version:'2'}])
 const mount={...definition,list_id:second.id,mounted:true,confirm_audience_expansion:true}
 denied(await request(a,'fieldMount',{...mount,confirm_audience_expansion:false},match(1)),'FORBIDDEN')
 ok(await request(a,'fieldMount',mount,match(1)))
 expect(ok(await request(a,'fieldList',{list_id:second.id})).items).toMatchObject([{id:value.id,mounted_list_ids:[second.id]}])
 ok(await request(a,'fieldMount',{...mount,mounted:false},match(2)))
 assertLarkApiData('fieldMount','Detach leaves the original mount and field intact',await sql`SELECT l.public_id FROM feishu_admin.task_field_mount m JOIN feishu_admin.task_list l ON m.list_id=l.id WHERE l.tenant_id=${a.t}`,[{public_id:first.id}])
},30000)
it('AC-TASK-FIELD-VALUE: task CAS controls a unique value, option must belong to this definition',async()=>{
 const a=await f.actor(),sql=f.database.admin,l=await list(a),d=ok(await request(a,'fieldCreate',field(l.id),match(1))),t=await task(a,[l.id])
 const body={task_id:t.task_id,field_id:d.id,value:{kind:'single',option_id:d.options[0].id}}
 denied(await request(a,'fieldValueSet',{...body,value:{kind:'single',option_id:randomUUID()}},match(1)),'FIELD_VALUE_INVALID')
 denied(await request(a,'fieldValueSet',{...body,value:{kind:'text',text:'绕过'}},match(1)),'FIELD_VALUE_INVALID')
 const key=match(1)
 expect(ok(await request(a,'fieldValueSet',body,key))).toMatchObject({id:t.task_id,version:2,replayed:false})
 expect(ok(await request(a,'fieldValueSet',body,key))).toMatchObject({version:2,replayed:true})
 const next={...body,value:{...body.value,option_id:d.options[1].id}}
 denied(await request(a,'fieldValueSet',next,match(1)),'VERSION_CONFLICT')
 ok(await request(a,'fieldValueSet',next,match(2)))
 assertLarkApiData('fieldValueSet','Second value replaces the first by task + field, advances task revision once',
   await sql`SELECT v.value,t.row_version FROM feishu_admin.task_field_value v JOIN feishu_admin.task_item t ON v.task_id=t.id WHERE t.id=${t.id}`,[{value:next.value,row_version:'3'}])
},30000)

it('AC-TASK-FIELD-OPTION: reject, replace and clear all references, rollback when a former task is no longer editable',async()=>{
 const a=await f.actor(),b=await f.actor(a.t),sql=f.database.admin,l=await list(a)
 const d=ok(await request(a,'fieldCreate',{...field(l.id),kind:'multi'},match(1)))
 const [high,mid,low]=d.options.map((o:any)=>o.id),one=await task(a,[l.id]),two=await task(b,[l.id])
 const ref={field_id:d.id,option_id:high}
 for (const target of [one,two])ok(await request(a,'fieldValueSet',{field_id:d.id,task_id:target.task_id,value:{kind:'multi',option_ids:[high,mid]}},match(1)))
 const replace={...ref,strategy:'replace',replacement_id:mid}
 denied(await request(a,'fieldOptionRemove',{...ref,strategy:'reject_if_used'},match(1)),'OPTION_IN_USE')
 denied(await request(a,'fieldOptionRemove',{...replace,replacement_id:high},match(1)),'FIELD_VALUE_INVALID')
 const [link]=await sql`SELECT list_id FROM feishu_admin.task_list_item WHERE task_id=${two.id}`
 await sql`DELETE FROM feishu_admin.task_list_item WHERE task_id=${two.id}`
 denied(await request(a,'fieldOptionRemove',replace,match(1)),'FORBIDDEN')
 const values=()=>sql`SELECT v.value,t.row_version FROM feishu_admin.task_item t JOIN feishu_admin.task_field_value v ON v.task_id=t.id WHERE t.tenant_id=${a.t} ORDER BY t.id`
 expect(await values()).toEqual([one,two].map(()=>({value:{kind:'multi',option_ids:[high,mid]},row_version:'2'})))
 await sql`INSERT INTO feishu_admin.task_list_item(public_id,tenant_id,list_id,task_id) VALUES(${randomUUID()},${a.t},${link!.list_id},${two.id})`
 const k=match(1)
 expect(ok(await request(a,'fieldOptionRemove',replace,k))).toMatchObject({version:2,replayed:false})
 expect(ok(await request(a,'fieldOptionRemove',replace,k))).toMatchObject({version:2,replayed:true})
 assertLarkApiData('fieldOptionRemove','Every referencing task advanced exactly once; replacement never duplicated',await values(),[one,two].map(()=>({value:{kind:'multi',option_ids:[mid]},row_version:'3'})))
 ok(await request(a,'fieldOptionRemove',{...ref,option_id:mid,strategy:'clear'},match(2)))
 expect(await values()).toEqual([])
 const remaining=ok(await request(a,'fieldList',{list_id:l.id}))
 expect(remaining.items[0]).toMatchObject({version:3,options:[{id:low}]})
},30000)


it('AC-TASK-FIELD-READ: visible mounts authorize one value, final detach redacts without destroying data',async()=>{
 const a=await f.actor(),b=await f.actor(a.t),sql=f.database.admin,first=await list(a),second=await list(a)
 const d=ok(await request(a,'fieldCreate',{list_id:first.id,name:'阶段',kind:'text'},match(1)))
 const mount={...{field_id:d.id},list_id:second.id,mounted:true,confirm_audience_expansion:true}
 ok(await request(a,'fieldMount',mount,match(1)))
 const {task_id,id}=await task(a,[first.id,second.id]),body={task_id,field_id:d.id,value:{kind:'text',text:'私有'}},visible=[{field_id:d.id,value:body.value}]
 ok(await request(a,'fieldValueSet',body,match(1)))
 const get=async(p:TasksActor)=>ok(await request(p,'taskGet',{task_id})).fields
 expect(await get(a)).toEqual(visible)
 await sql`INSERT INTO feishu_admin.task_follower(tenant_id,public_id,task_id,follower_tenant_id,follower_member_id) VALUES(${a.t},${randomUUID()},${id},${b.t},${b.m})`
 expect(await get(b)).toBeUndefined()
 const [l]=await sql`SELECT id FROM feishu_admin.task_list WHERE public_id=${second.id}`
 await sql`INSERT INTO feishu_admin.task_grant(public_id,tenant_id,list_id,subject_kind,subject_tenant_id,subject_member_id,role,grantor_tenant_id,grantor_member_id)
   VALUES(${randomUUID()},${a.t},${l!.id},'member',${b.t},${b.m},'viewer',${a.t},${a.m})`
 expect(await get(b)).toEqual(visible)
 ok(await request(a,'fieldMount',{...mount,mounted:false},match(2)))
 expect(await get(b)).toBeUndefined()
 expect(await get(a)).toEqual(visible)
 assertLarkApiData('fieldMount','Redacted after last visible detach, shared task value preserved once',await sql`SELECT value FROM feishu_admin.task_field_value WHERE task_id=${id}`,[{value:body.value}])
},30000)


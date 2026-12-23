import { randomUUID } from 'node:crypto'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest'
import { createExecutionContext } from 'mokelay-server-core/utils/execution-context'
import { executeFragmentCommand } from 'mokelay-server-core/utils/orchestration'
import { createLarkTestDatabase } from '../helpers/lark-postgres'
import { recordLarkEvidence } from '../helpers/lark-evidence'
let db:Awaited<ReturnType<typeof createLarkTestDatabase>>
beforeAll(async()=>{db=await createLarkTestDatabase()},120000)
beforeEach(async()=>{await db.admin`TRUNCATE feishu_admin.tenant CASCADE`})
afterEach(async()=>{recordLarkEvidence('database',{members:await db.admin`SELECT tenant_id,id,display_name,row_version FROM feishu_admin.member ORDER BY id`,preferences:await db.admin`SELECT tenant_id,member_id,allow_requests FROM feishu_admin.ct_preferences ORDER BY id`})})
afterAll(async()=>{if(db)await db.close()})
const e=(p:string)=>({template:'{{'+p+'}}'})
const fragment=(uuid:string,blocks:any[]=[],extra:any={})=>({schemaVersion:2,module:'people',uuid,fragment:true,params:[],blocks:[{uuid:'starter',nextBlock:blocks[0]?.uuid??null},...blocks],response:{ok:true},...extra})
const call=(uuid:string,target:string,nextBlock:string|null=null)=>({uuid,functionName:'executeFragment',inputs:{fragmentUuid:target,params:{}},outputs:['result'],nextBlock})
async function fixture(){
 async function person(name:string){const[t]=await db.admin`INSERT INTO feishu_admin.tenant(code,name) VALUES (${randomUUID()},${name}) RETURNING id`,[m]=await db.admin`INSERT INTO feishu_admin.member(tenant_id,public_id,display_name,account_status) VALUES (${t!.id},${randomUUID()},${name},'active') RETURNING id,public_id`;await db.admin`INSERT INTO feishu_admin.ct_preferences(tenant_id,member_id,public_id,allow_requests) VALUES (${t!.id},${m!.id},${randomUUID()},${name==='A'})`;return{tenant:t!.id as string,member:m!.id as string,publicId:m!.public_id as string}}
 const a=await person('A'),b=await person('B')
 const read={uuid:'members',functionName:'page',inputs:{datasource:'Lark',table:'feishu_admin.member',fields:['id','tenant_id','display_name'],conditions:[],page:1,pageSize:100},outputs:['datas','total'],nextBlock:null}
 const write={uuid:'write',functionName:'update',inputs:{datasource:'Lark',table:'feishu_admin.member',fields:{display_name:'Changed A'},conditions:[{group:false,fieldName:'id',conditionType:'EQ',fieldValue:e('identity.memberId')}]},outputs:['affected'],nextBlock:'members'}
 const apis:Record<string,any>={root:fragment('root',[{...call('scope','child','write'),inputs:{fragmentUuid:'child',params:{},readScope:{fragmentUuid:'resolver',params:{}}}},write,read],{transaction:{datasource:'Lark'},response:{child:e('blocks.scope.outputs.result'),members:e('blocks.members.outputs.datas')}}),resolver:fragment('resolver',[],{response:{tenantId:b.tenant,memberId:b.member}}),child:fragment('child',[{...read,nextBlock:'preferences'},{uuid:'preferences',functionName:'read',inputs:{datasource:'Lark',table:'feishu_admin.ct_preferences',fields:['tenant_id','member_id','allow_requests'],conditions:[{group:false,fieldName:'member_id',conditionType:'EQ',fieldValue:e('subject.memberId')}]},outputs:['data'],nextBlock:null}],{response:{actor:e('identity'),subject:e('subject'),members:e('blocks.members.outputs.datas'),preferences:e('blocks.preferences.outputs.data')}})}
 const grant={fragments:['child'],blocks:['read','page','assert','executeFragment'],datasources:{Lark:{read:['feishu_admin.member','feishu_admin.ct_preferences'],functions:[]}}},policy={blocks:['read','page','update','assert','executeFragment'],modules:['people'],readScopes:{resolver:grant},datasources:{Lark:{read:['feishu_admin.member','feishu_admin.ct_preferences','feishu_admin.tenant_account'],write:['feishu_admin.member','feishu_admin.ct_preferences']}}}
 const context=createExecutionContext({principal:{tenantId:a.tenant,memberId:a.member,memberPublicId:a.publicId},databaseScope:{authFlow:'pre_auth'}})
 const options={context,resolveCapabilities:()=>policy,loadApiJson:async(id:string)=>apis[id]}
 return{a,b,apis,grant,policy,options,write,run:()=>executeFragmentCommand({fragmentUuid:'root',params:{}},options)}
}
it('LARK-MYSQL-READ-SCOPE-001: one restricted-role transaction reads the approved subject and then writes only the unchanged actor tenant',async()=>{
 const f=await fixture(),result:any=(await f.run()).data;expect(result.child).toEqual({actor:f.options.context.principal,subject:{tenantId:f.b.tenant,memberId:f.b.member},members:[{id:f.b.member,tenant_id:f.b.tenant,display_name:'B'}],preferences:{tenant_id:f.b.tenant,member_id:f.b.member,allow_requests:false}});expect(result.members).toEqual([{id:f.a.member,tenant_id:f.a.tenant,display_name:'Changed A'}]);expect(await db.admin`SELECT display_name FROM feishu_admin.member ORDER BY id`).toEqual([{display_name:'Changed A'},{display_name:'B'}])
 const next=fragment('ordinary',[{...f.apis.child.blocks[1],nextBlock:null}],{transaction:{datasource:'Lark'},response:{members:e('blocks.members.outputs.datas')}});const reused:any=(await executeFragmentCommand({fragmentUuid:'ordinary',params:{}},{...f.options,loadApiJson:async()=>next})).data;expect(reused.members).toEqual(result.members)
})
it('LARK-MYSQL-READ-SCOPE-002: read-scope writes and tables outside the host intersection fail before earlier parent writes',async()=>{
 const f=await fixture();f.apis.root.blocks=[{uuid:'starter',nextBlock:'write'},{...f.write,nextBlock:'scope'},f.apis.root.blocks[1]];f.apis.root.blocks[2].nextBlock=null;f.apis.root.response={ok:true}
 for(const block of [{...f.write,nextBlock:null},{uuid:'private',functionName:'read',inputs:{datasource:'Lark',table:'feishu_admin.tenant_account',fields:['id'],conditions:[]},outputs:['data'],nextBlock:null}]){f.apis.child=fragment('child',[block]);await expect(f.run()).rejects.toMatchObject({data:{code:'RUNTIME_CAPABILITY_DENIED'}});expect(await db.admin`SELECT display_name FROM feishu_admin.member ORDER BY id`).toEqual([{display_name:'A'},{display_name:'B'}])}
})
it('LARK-MYSQL-READ-SCOPE-003: child savepoint recovery restores actor RLS before the parent error branch commits',async()=>{
 const f=await fixture();f.apis.child=fragment('child',[{...f.apis.child.blocks[1],nextBlock:'fail'},{uuid:'fail',functionName:'assert',inputs:{condition:false,code:'BLOCK_UNIQUE_CONFLICT',message:'fixture failure',statusCode:409},nextBlock:null}],{transaction:{datasource:'Lark',mode:'savepoint'}});f.apis.root.blocks[1].errorNextBlock='write';f.apis.root.response={members:e('blocks.members.outputs.datas')};expect((await f.run()).data).toEqual({members:[{id:f.a.member,tenant_id:f.a.tenant,display_name:'Changed A'}]});expect(await db.admin`SELECT display_name FROM feishu_admin.member WHERE id=${f.b.member}`).toEqual([{display_name:'B'}])
})
it('LARK-MYSQL-READ-SCOPE-004: SQL failure in the subject rolls back preceding actor writes and does not contaminate a reused connection',async()=>{
 const f=await fixture();f.apis.root.blocks=[{uuid:'starter',nextBlock:'write'},{...f.write,nextBlock:'scope'},{...f.apis.root.blocks[1],nextBlock:null}];f.apis.root.response={ok:true};f.apis.child=fragment('child',[{uuid:'bad',functionName:'read',inputs:{datasource:'Lark',table:'feishu_admin.member',fields:['no_such_column'],conditions:[]},outputs:['data'],nextBlock:null}]);await expect(f.run()).rejects.toBeDefined();expect(await db.admin`SELECT display_name FROM feishu_admin.member ORDER BY id`).toEqual([{display_name:'A'},{display_name:'B'}])
 const api=fragment('ordinary',[{uuid:'read',functionName:'page',inputs:{datasource:'Lark',table:'feishu_admin.member',fields:['id','tenant_id'],conditions:[],page:1,pageSize:100},outputs:['datas','total'],nextBlock:null}],{transaction:{datasource:'Lark'},response:{rows:e('blocks.read.outputs.datas')}})
 for(const person of [f.a,f.b,f.a])expect((await executeFragmentCommand({fragmentUuid:'ordinary',params:{}},{...f.options,context:createExecutionContext({principal:{tenantId:person.tenant,memberId:person.member}}),loadApiJson:async()=>api})).data).toEqual({rows:[{id:person.member,tenant_id:person.tenant}]})
})

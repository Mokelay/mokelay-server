import { randomUUID } from 'node:crypto'
import { afterAll,afterEach,beforeAll,beforeEach,expect,it } from 'vitest'
import { createExecutionContext } from 'mokelay-server-core/utils/execution-context'
import { executeFragmentCommand } from 'mokelay-server-core/utils/orchestration'
import { createLarkTestDatabase } from '../helpers/lark-postgres'
import { recordLarkEvidence } from '../helpers/lark-evidence'
let db:Awaited<ReturnType<typeof createLarkTestDatabase>>
beforeAll(async()=>{db=await createLarkTestDatabase()},120000)
beforeEach(async()=>{await db.admin`TRUNCATE feishu_admin.tenant CASCADE`})
afterEach(async()=>{recordLarkEvidence('database',{requests:await db.admin`SELECT public_id,state,row_version FROM feishu_admin.ct_request ORDER BY id`,preferences:await db.admin`SELECT member_id,allow_requests FROM feishu_admin.ct_preferences ORDER BY id`})})
afterAll(async()=>{if(db)await db.close()})
const e=(p:string)=>({template:'{{'+p+'}}'}),eq=(fieldName:string,fieldValue:unknown)=>({group:false,fieldName,fieldValue,conditionType:'EQ'})
const call=(uuid:string,fragmentUuid:string,nextBlock:string|null=null)=>({uuid,functionName:'executeFragment',inputs:{fragmentUuid,params:{}},outputs:['result'],nextBlock})
const fragment=(uuid:string,blocks:any[]=[],extra:any={})=>({schemaVersion:2,module:'contacts',uuid,fragment:true,params:[],blocks:[{uuid:'starter',nextBlock:blocks[0]?.uuid??null},...blocks],response:{ok:true},...extra})
const page=(uuid:string,table:string,fields:string[],nextBlock:string|null=null)=>({uuid,functionName:'page',inputs:{datasource:'Lark',table:'feishu_admin.'+table,fields,conditions:[],page:1,pageSize:100,orderBy:[{fieldName:'id',direction:'ASC'}]},outputs:['datas'],nextBlock})
async function fixture(){
 async function person(name:string,tenant?:string){const tenantId=tenant??(await db.admin`INSERT INTO feishu_admin.tenant(code,name) VALUES (${randomUUID()},${name}) RETURNING id`)[0]!.id;const [member]=await db.admin`INSERT INTO feishu_admin.member(tenant_id,public_id,display_name,account_status) VALUES (${tenantId},${randomUUID()},${name},'active') RETURNING id,public_id`;await db.admin`INSERT INTO feishu_admin.ct_preferences(tenant_id,member_id,public_id,allow_requests) VALUES (${tenantId},${member!.id},${randomUUID()},true)`;return{tenant:tenantId as string,member:member!.id as string}}
 const a=await person('actor'),b=await person('same tenant',a.tenant),c=await person('peer'),d=await person('foreign')
 async function pending(left:typeof a,right:typeof a){const [pair]=await db.admin`INSERT INTO feishu_admin.ct_pair(public_id,left_tenant_id,left_member_id,right_tenant_id,right_member_id,state) VALUES (${randomUUID()},${left.tenant},${left.member},${right.tenant},${right.member},'pending') RETURNING id`;return(await db.admin`INSERT INTO feishu_admin.ct_request(public_id,pair_id,sender_tenant_id,sender_member_id,state) VALUES (${randomUUID()},${pair!.id},${left.tenant},${left.member},'pending') RETURNING public_id`)[0]!.public_id}
 const own=await pending(a,c),same=await pending(b,c),foreign=await pending(c,d)
 const read=page('requests','ct_request',['public_id','state','row_version'])
 const change={uuid:'update',functionName:'update',inputs:{datasource:'Lark',table:'feishu_admin.ct_request',fields:{state:'invalidated',decided_at:'2026-12-04T00:00:00.000Z'},increments:{row_version:1},conditions:[eq('state','pending')]},outputs:['affected'],nextBlock:'private'}
 const apis:Record<string,any>={root:fragment('root',[{...call('scope','child','requests'),inputs:{fragmentUuid:'child',params:{},writeScope:{fragmentUuid:'proof',params:{}}}},read],{transaction:{datasource:'Lark'},response:{child:e('blocks.scope.outputs.result'),actor:e('identity'),rows:e('blocks.requests.outputs.datas')}}),proof:fragment('proof',[],{response:{tenantId:a.tenant}}),child:fragment('child',[change,page('private','ct_preferences',['member_id']),],{response:{changed:e('blocks.update.outputs.affected'),actor:e('identity'),subject:e('subject'),preferences:e('blocks.private.outputs.datas')}})}
 const grant:any={partition:'tenant',fragments:['child'],blocks:['read','page','update','assert'],datasources:{Lark:{read:['feishu_admin.ct_pair','feishu_admin.ct_request','feishu_admin.ct_preferences'],write:['feishu_admin.ct_request']}}}
 const policy:any={blocks:['read','page','update','assert','executeFragment'],modules:['contacts'],writeScopes:{proof:grant},datasources:{Lark:{read:['feishu_admin.ct_pair','feishu_admin.ct_request','feishu_admin.ct_preferences'],write:['feishu_admin.ct_request']}}}
 const context=createExecutionContext({principal:{tenantId:a.tenant,memberId:a.member},databaseScope:{authFlow:'pre_auth'}})
 const options={context,resolveCapabilities:()=>policy,loadApiJson:async(id:string)=>apis[id]}
 return{a,b,c,d,own,same,foreign,apis,grant,policy,context,options,read,run:()=>executeFragmentCommand({fragmentUuid:'root',params:{}},options)}
}
it('LARK-MYSQL-TENANT-SCOPE-001: approved tenant mutation covers another member while ordinary and private reads retain actor isolation',async()=>{
 const f=await fixture(),data:any=(await f.run()).data
 expect(data.child).toEqual({changed:2,actor:f.context.principal,subject:{tenantId:f.a.tenant,partition:'tenant'},preferences:[{member_id:f.a.member}]})
 expect(data.rows).toEqual([{public_id:f.own,state:'invalidated',row_version:'2'}]);expect(data.actor).toEqual(f.context.principal)
 expect(await db.admin`SELECT public_id,state,row_version FROM feishu_admin.ct_request ORDER BY id`).toEqual([{public_id:f.own,state:'invalidated',row_version:'2'},{public_id:f.same,state:'invalidated',row_version:'2'},{public_id:f.foreign,state:'pending',row_version:'1'}])
 expect(f.context.databaseScope).toEqual({authFlow:'pre_auth'})
})
it('LARK-MYSQL-TENANT-SCOPE-002: resolver cannot select a foreign tenant or supply a client partition/member',async()=>{
 const f=await fixture()
 for(const response of[{tenantId:f.c.tenant},{tenantId:f.a.tenant,memberId:f.b.member},{tenantId:f.a.tenant,partition:'tenant'}]){f.apis.proof.response=response;await expect(f.run()).rejects.toMatchObject({data:{code:'RUNTIME_CONTEXT_INVALID'}})}
 expect((await db.admin`SELECT state FROM feishu_admin.ct_request`).every(r=>r.state==='pending')).toBe(true)
})
it('LARK-MYSQL-TENANT-SCOPE-003: tenant selection requires the exact host grant and cannot access ungranted tables',async()=>{
 const f=await fixture();delete f.grant.partition;await expect(f.run()).rejects.toMatchObject({data:{code:'RUNTIME_CONTEXT_INVALID'}})
 f.grant.partition='tenant';f.apis.child.blocks[1].inputs.table='feishu_admin.ct_preferences';f.apis.child.blocks[1].inputs.fields={allow_requests:false};await expect(f.run()).rejects.toMatchObject({data:{code:'RUNTIME_CAPABILITY_DENIED'}})
 expect((await db.admin`SELECT state FROM feishu_admin.ct_request`).every(r=>r.state==='pending')).toBe(true)
 expect((await db.admin`SELECT allow_requests FROM feishu_admin.ct_preferences`).every(r=>r.allow_requests)).toBe(true)
})
it('LARK-MYSQL-TENANT-SCOPE-004: rollback and pooled connection reuse clear the scope for ordinary member and peer reads',async()=>{
 const f=await fixture();f.apis.child.blocks[2].nextBlock='bad';f.apis.child.blocks.push({uuid:'bad',functionName:'read',inputs:{datasource:'Lark',table:'feishu_admin.ct_request',fields:['no_column'],conditions:[]},outputs:['data'],nextBlock:null});await expect(f.run()).rejects.toBeDefined()
 f.apis.ordinary=fragment('ordinary',[f.read],{transaction:{datasource:'Lark'},response:{rows:e('blocks.requests.outputs.datas')}})
 for(const [person,ids]of [[f.a,[f.own]],[f.b,[f.same]],[f.d,[f.foreign]],[f.a,[f.own]]]as const){const result:any=(await executeFragmentCommand({fragmentUuid:'ordinary',params:{}},{...f.options,context:createExecutionContext({principal:{tenantId:person.tenant,memberId:person.member}})})).data;expect(result.rows).toEqual(ids.map(public_id=>({public_id,state:'pending',row_version:'1'})))}
})
it('LARK-MYSQL-TENANT-SCOPE-005: SAVEPOINT recovery restores actor visibility and rolls back the entire bulk update',async()=>{
 const f=await fixture();f.apis.child.transaction={datasource:'Lark',mode:'savepoint'};f.apis.child.blocks[2].nextBlock='fail';f.apis.child.blocks.push({uuid:'fail',functionName:'assert',inputs:{condition:false,code:'BLOCK_UNIQUE_CONFLICT',message:'Controlled savepoint failure',statusCode:409},nextBlock:null});f.apis.root.blocks[1].errorNextBlock='requests';f.apis.root.response={rows:e('blocks.requests.outputs.datas')}
 expect((await f.run()).data).toEqual({rows:[{public_id:f.own,state:'pending',row_version:'1'}]})
 expect((await db.admin`SELECT state FROM feishu_admin.ct_request`).every(r=>r.state==='pending')).toBe(true)
})

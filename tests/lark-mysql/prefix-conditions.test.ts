import { randomUUID } from 'node:crypto'
import { afterAll,beforeAll,expect,it } from 'vitest'
import { executeFragmentCommand } from 'mokelay-server-core/utils/orchestration'
import { createExecutionContext } from 'mokelay-server-core/utils/execution-context'
import { createLarkMysqlTestDatabase } from '../helpers/lark-mysql'
import { recordLarkEvidence } from '../helpers/lark-evidence'
let db:Awaited<ReturnType<typeof createLarkMysqlTestDatabase>>,tenantA:string,tenantB:string
beforeAll(async()=>{
 db=await createLarkMysqlTestDatabase()
 for(const index of [0,1]){
  const[t]=await db.admin`INSERT INTO feishu_admin.tenant(code,name) VALUES (${randomUUID()},'Prefix test') RETURNING id`;if(index===0)tenantA=String(t!.id);else tenantB=String(t!.id)
  const[m]=await db.admin`INSERT INTO feishu_admin.member(tenant_id,public_id,display_name) VALUES (${t!.id},${randomUUID()},${'Admin_%!\\Test'}) RETURNING id`
  for(const action of index===0?['auth.a_%!\\test','auth.aXY!\\test','xxauth.a_%!\\test','AUTH.A_%!\\TEST']:['auth.a_%!\\foreign'])await db.admin`INSERT INTO feishu_admin.audit_event(tenant_id,actor_member_id,action,object_type,object_key,outcome,request_id) VALUES (${t!.id},${m!.id},${action},'prefix_test',${randomUUID()},'success',${randomUUID()})`
 }
},120000)
afterAll(async()=>{await db?.close()})
async function query(tenant:string,prefix:string,joined=false){
 const definition={schemaVersion:2,module:'componenttest',uuid:'prefix_test',fragment:true,params:[],transaction:{datasource:'Lark'},blocks:[{uuid:'starter',nextBlock:'rows'},{uuid:'rows',functionName:'page',inputs:{datasource:'Lark',table:'feishu_admin.audit_event',fields:['public_id','action'],conditions:[{group:false,fieldName:joined?'actor.display_name':'action',conditionType:'STARTSWITH',fieldValue:prefix}],page:1,pageSize:20,orderBy:[{fieldName:'id',direction:'ASC'}],...(joined?{relations:[{type:'inner',table:'feishu_admin.member',alias:'actor',localField:'actor_member_id',foreignField:'id',fields:[{field:'public_id',as:'actor_id'}]}]}:{})},outputs:['datas','total'],nextBlock:null}],response:{rows:{template:'{{blocks.rows.outputs.datas}}'},total:{template:'{{blocks.rows.outputs.total}}'}}}
 return await executeFragmentCommand({fragmentUuid:definition.uuid,params:{}},{context:createExecutionContext({entrypoint:'worker',principal:{tenantId:tenant}}),loadApiJson:async()=>definition,resolveCapabilities:()=>({blocks:['page'],modules:['componenttest'],datasources:{Lark:{read:['feishu_admin.audit_event','feishu_admin.member'],write:[]}}})})
}
it('MYSQL-PREFIX-001: actual MySQL treats wildcard and escape bytes literally and matches prefixes case-insensitively',async()=>{
 const result=await query(tenantA,'auth.a_%!\\');expect(result.data.total).toBe(2);expect((result.data.rows as Record<string,unknown>[]).map(r=>r.action)).toEqual(['auth.a_%!\\test','AUTH.A_%!\\TEST']);recordLarkEvidence('database',{result:result.data,literalPrefix:'auth.a_%!\\',source:await db.admin`SELECT action FROM feishu_admin.audit_event WHERE tenant_id=${tenantA} ORDER BY id`})
})
it('MYSQL-PREFIX-002: joined page data and counts agree and reused connections preserve tenant isolation',async()=>{
 for(const[tenant,total]of [[tenantA,4],[tenantB,1],[tenantA,4]]as const){const result=await query(tenant,'admin_%!\\',true);expect(result.data.total).toBe(total);expect(result.data.rows).toHaveLength(total);expect(new Set((result.data.rows as Record<string,unknown>[]).map(r=>r.actor_id)).size).toBe(1);recordLarkEvidence('database',{tenant,result:result.data})}
})
it('MYSQL-PREFIX-003: SQL-looking prefixes cannot inject or broaden a query',async()=>{
 const result=await query(tenantA,"auth.' OR 1=1 --");expect(result.data).toEqual({rows:[],total:0});expect(await db.admin`SELECT id FROM feishu_admin.audit_event`).toHaveLength(5);recordLarkEvidence('database',{result:result.data,unchangedRows:5})
})

import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest'
import { executeFragmentCommand } from 'mokelay-server-core/utils/orchestration'
import { createExecutionContext } from 'mokelay-server-core/utils/execution-context'
import { createLarkMysqlTestDatabase } from '../helpers/lark-mysql'
import { recordLarkEvidence } from '../helpers/lark-evidence'
let db:Awaited<ReturnType<typeof createLarkMysqlTestDatabase>>,tenants:string[]=[],members:string[]=[],targets:string[]=[],ids:string[]=[]
const table='feishu_admin.ct_personal'
beforeAll(async()=>{
 db=await createLarkMysqlTestDatabase()
 for(let i=0;i<2;i++){
  const[t]=await db.admin`INSERT INTO feishu_admin.tenant(code,name) VALUES (${randomUUID()},'Atomic update tenant') RETURNING id`
  const[m]=await db.admin`INSERT INTO feishu_admin.member(tenant_id,public_id,display_name,account_status) VALUES (${t!.id},${randomUUID()},'Increment test owner','active') RETURNING id`
  tenants.push(t!.id as string);members.push(m!.id as string)
  if(i===0)for(let j=0;j<2;j++){const[target]=await db.admin`INSERT INTO feishu_admin.member(tenant_id,public_id,display_name,account_status) VALUES (${t!.id},${randomUUID()},'Increment test target','active') RETURNING id`;targets.push(target!.id as string)}
 }
},120000)
beforeEach(async()=>{
 await db.admin`DELETE FROM feishu_admin.ct_personal`;ids=[]
 for(const[i,v]of [[0,'12'],[0,'42'],[1,'80']]as const){const[row]=await db.admin`INSERT INTO feishu_admin.ct_personal(tenant_id,member_id,target_tenant_id,target_member_id,public_id,nickname,row_version) VALUES (${tenants[i]},${members[i]},${tenants[0]},${targets[ids.length%2]},${randomUUID()},'held',${v}) RETURNING id`;ids.push(row!.id as string)}
})
afterAll(async()=>{if(db)await db.close()})
const condition=(id:string)=>({group:false,fieldName:'id',conditionType:'EQ',fieldValue:id})
async function mutate(inputs:Record<string,unknown>,options:{tenant?:string,fail?:boolean,firstWrite?:boolean}={}){
 const root={schemaVersion:2,module:'componenttest',uuid:'update_increment_test',fragment:true,params:[],transaction:{datasource:'Lark'},blocks:[{uuid:'starter',nextBlock:options.firstWrite?'first':'update'},
  ...(options.firstWrite?[{uuid:'first',functionName:'update',inputs:{datasource:'Lark',table,fields:{nickname:'released'},conditions:[condition(ids[0]!)]},outputs:['affected'],nextBlock:'update'}]:[]),
  {uuid:'update',functionName:'update',inputs:{datasource:'Lark',table,...inputs},outputs:['affected'],nextBlock:options.fail?'rollback':null},
  ...(options.fail?[{uuid:'rollback',functionName:'assert',inputs:{condition:false,code:'REQUEST_INVALID_BODY',message:'controlled rollback'},outputs:[],nextBlock:null}]:[])],response:{affected:{template:'{{blocks.update.outputs.affected}}'}}}
 const result=await executeFragmentCommand({fragmentUuid:root.uuid,params:{}},{context:createExecutionContext({entrypoint:'worker',principal:{tenantId:options.tenant??tenants[0],memberId:members[tenants.indexOf(options.tenant??tenants[0]!)]}}),loadApiJson:async()=>root,resolveCapabilities:()=>({blocks:['update','assert'],modules:['componenttest'],datasources:{Lark:{read:[table],write:[table]}}})})
 recordLarkEvidence('database',{result,rows:await db.admin`SELECT tenant_id,id,row_version,nickname FROM feishu_admin.ct_personal ORDER BY id`});return result
}
it('MYSQL-UPDATE-001: increments values above 2^53 exactly without converting counters through JavaScript',async()=>{
 await db.admin`UPDATE feishu_admin.ct_personal SET row_version=9007199254740993 WHERE id=${ids[0]}`
 const result=await mutate({increments:{row_version:'1'},conditions:[condition(ids[0]!)]});expect(result.ok).toBe(true)
 expect((await db.admin`SELECT row_version FROM feishu_admin.ct_personal WHERE id=${ids[0]}`)[0]!.row_version).toBe('9007199254740994')
})
it('MYSQL-UPDATE-002: mixed assignment changes each matched row from its own current version and preserves unmatched tenants',async()=>{
 const result=await mutate({fields:{nickname:'released'},increments:{row_version:'-1'},conditions:[{group:false,fieldName:'nickname',conditionType:'EQ',fieldValue:'held'}]});expect(result).toMatchObject({ok:true,data:{affected:2}})
 expect(await db.admin`SELECT row_version,nickname FROM feishu_admin.ct_personal ORDER BY id`).toEqual([{row_version:'11',nickname:'released'},{row_version:'41',nickname:'released'},{row_version:'80',nickname:'held'}])
})
it('MYSQL-UPDATE-003: concurrent transactions never lose an increment',async()=>{
 const results=await Promise.all(Array.from({length:12},()=>mutate({increments:{row_version:'1'},conditions:[condition(ids[0]!)]})));expect(results.every(r=>r.ok)).toBe(true)
 expect((await db.admin`SELECT row_version FROM feishu_admin.ct_personal WHERE id=${ids[0]}`)[0]!.row_version).toBe('24')
})
it('MYSQL-UPDATE-004: a later DSL failure rolls back all increments and literal assignments',async()=>{
 await expect(mutate({fields:{nickname:'released'},increments:{row_version:'1'},conditions:[{group:false,fieldName:'nickname',conditionType:'EQ',fieldValue:'held'}]},{fail:true})).rejects.toThrow('controlled rollback')
 expect(await db.admin`SELECT row_version,nickname FROM feishu_admin.ct_personal ORDER BY id`).toEqual([{row_version:'12',nickname:'held'},{row_version:'42',nickname:'held'},{row_version:'80',nickname:'held'}])
})
it('MYSQL-UPDATE-005: signed overflow rolls back an entire statement and its earlier transactional write',async()=>{
 await db.admin`UPDATE feishu_admin.ct_personal SET row_version=9223372036854775807 WHERE id=${ids[1]}`
 await expect(mutate({increments:{row_version:'1'},conditions:[{group:false,fieldName:'tenant_id',conditionType:'EQ',fieldValue:tenants[0]}]},{firstWrite:true})).rejects.toThrow(/out of range/i)
 expect(await db.admin`SELECT row_version,nickname FROM feishu_admin.ct_personal ORDER BY id`).toEqual([{row_version:'12',nickname:'held'},{row_version:'9223372036854775807',nickname:'held'},{row_version:'80',nickname:'held'}])
})
it('MYSQL-UPDATE-006: literal assignment conflicts are rejected during full preflight before the first write',async()=>{
 await expect(mutate({fields:{row_version:1},increments:{row_version:'1'},conditions:[condition(ids[0]!)]},{firstWrite:true})).rejects.toThrow('同时')
 expect((await db.admin`SELECT nickname FROM feishu_admin.ct_personal WHERE id=${ids[0]}`)[0]!.nickname).toBe('held')
})
it('MYSQL-UPDATE-007: increment-only updates retain the effective-WHERE guard',async()=>{
 await expect(mutate({increments:{row_version:'1'},conditions:[]})).rejects.toThrow('有效过滤条件')
 expect((await db.admin`SELECT row_version FROM feishu_admin.ct_personal WHERE id=${ids[0]}`)[0]!.row_version).toBe('12')
})
it('MYSQL-UPDATE-008: trusted tenant context still isolates reused connections and forged foreign row IDs',async()=>{
 expect(await mutate({increments:{row_version:'1'},conditions:[condition(ids[0]!)]},{tenant:tenants[1]})).toMatchObject({ok:true,data:{affected:0}})
 expect(await mutate({increments:{row_version:'1'},conditions:[condition(ids[2]!)]},{tenant:tenants[1]})).toMatchObject({ok:true,data:{affected:1}})
 expect(await mutate({increments:{row_version:'1'},conditions:[condition(ids[0]!)]})).toMatchObject({ok:true,data:{affected:1}})
 expect((await db.admin`SELECT row_version FROM feishu_admin.ct_personal ORDER BY id`).map(r=>r.row_version)).toEqual(['13','42','81'])
})

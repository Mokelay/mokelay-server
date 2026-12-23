import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest'
import { executeFragmentCommand } from 'mokelay-server-core/utils/orchestration'
import { createExecutionContext } from 'mokelay-server-core/utils/execution-context'
import { createLarkMysqlTestDatabase } from '../helpers/lark-mysql'
import { recordLarkEvidence } from '../helpers/lark-evidence'
import { fileErrors } from '../../server/utils/lark/file-errors'

// Creation/idempotency/quota transaction composition only. The owning target's
// authorization, HTTP adapter and subsequent storage/Jobs have separate suites.
let db: Awaited<ReturnType<typeof createLarkMysqlTestDatabase>>
type Person = { tenant: string; member: string; scope: string }
const tables=['tenant','member','department','member_department','scope_set','scope_member','scope_group','scope_department','user_group','user_group_member','quota_rule','quota_reservation','stored_object','managed_resource','file_upload','file_reference'].map(n=>'feishu_admin.'+n)
beforeAll(async()=>{db=await createLarkMysqlTestDatabase()},120000)
afterAll(async()=>{await db?.close()})
async function person():Promise<Person>{
 const [t]=await db.admin`INSERT INTO feishu_admin.tenant(code,name) VALUES(${randomUUID()},'File creation') RETURNING id`
 const [m]=await db.admin`INSERT INTO feishu_admin.member(tenant_id,public_id,display_name,account_status) VALUES(${t!.id},${randomUUID()},'Upload creator','active') RETURNING id`
 const [s]=await db.admin`INSERT INTO feishu_admin.scope_set(tenant_id,name,base_mode) VALUES(${t!.id},'Shared file quota','all') RETURNING id`
 return{tenant:String(t!.id),member:String(m!.id),scope:String(s!.id)}
}
async function quota(p:Person,code='storage.bytes',limit='100'){
 await db.admin`INSERT INTO feishu_admin.quota_rule(tenant_id,scope_id,quota_code,period,limit_value,priority,enforcement) VALUES(${p.tenant},${p.scope},${code},'total',${limit},100,'block')`
}
async function snapshot(){return{
 resources:await db.admin`SELECT id,tenant_id,public_id,owner_member_id,title,size_bytes,status FROM feishu_admin.managed_resource ORDER BY id`,
 objects:await db.admin`SELECT id,tenant_id,public_id,resource_id,size_bytes,sha256,bytes_committed_at,object_state FROM feishu_admin.stored_object ORDER BY id`,
 uploads:await db.admin`SELECT id,tenant_id,public_id,stored_object_id,uploader_tenant_id,uploader_member_id,purpose,target_public_id,expected_bytes,expected_sha256,state,idempotency_key,request_hash,expires_at FROM feishu_admin.file_upload ORDER BY id`,
 reservations:await db.admin`SELECT id,tenant_id,stored_object_id,member_id,quota_rule_id,quota_code_snapshot,period_snapshot,quantity,status FROM feishu_admin.quota_reservation ORDER BY id`,
}}
afterEach(async()=>{recordLarkEvidence('database',{scope:'Files internal atomic creation, not public operation acceptance',...await snapshot()})})
function parameters(p:Person,bytes=40){return{input:{purpose:'task',target_id:null as string|null,name:'report.txt',bytes,mime_type:'text/plain',sha256:'a'.repeat(64)},owner_tenant_id:p.tenant,owner_member_id:p.member,key:randomUUID(),request_hash:'b'.repeat(64),bucket:'private-files'}}
async function create(p:Person,params:ReturnType<typeof parameters>,failAfter=false){
 const root={schemaVersion:2,module:'files',uuid:'files__create_test',fragment:true,params:[],transaction:{datasource:'Lark',isolationLevel:'read committed',retries:0},blocks:[{uuid:'starter',nextBlock:'create'},{uuid:'create',functionName:'executeFragment',inputs:{fragmentUuid:'files__upload_create_reserved',params},outputs:['result'],nextBlock:failAfter?'fail':null},...(failAfter?[{uuid:'fail',functionName:'assert',inputs:{condition:false,code:'FILE_UNAVAILABLE'},outputs:[],nextBlock:null}]:[])],response:{template:'{{blocks.create.outputs.result}}'}}
 const result=await executeFragmentCommand({fragmentUuid:root.uuid,params:{}},{context:createExecutionContext({entrypoint:'internal',releaseId:'files-create-candidate',principal:{tenantId:p.tenant,memberId:p.member}}),
 loadApiJson:async id=>id===root.uuid?root:JSON.parse(await readFile(resolve('server/assets/lark/apis/fragment',id+'.json'),'utf8')),
 limits:{maxItems:1000,maxSteps:100000,maxDepth:40},resolveCapabilities:()=>({errors:{...fileErrors,...Object.fromEntries(['QUOTA_RULE_AMBIGUOUS','POLICY_UNAVAILABLE','QUOTA_EXCEEDED','ACCOUNT_OUTSIDE_PROOF'].map(code=>[code,{statusCode:409,message:code}]))},blocks:['executeFragment','assert','read','page','treeQuery','aggregate','create','update','randomId','currentTime'],modules:['files','platformadministration','organization'],datasources:{Lark:{read:tables,write:tables}}})})
 return result.data
}
it('FILES-CREATE-001: exact storage rows and one shared capacity reservation commit together; replay does not allocate again',async()=>{
 const p=await person();await quota(p);const params=parameters(p),before=await snapshot(),first=await create(p,params),saved=await snapshot()
 expect(first.created).toBe(true);expect(saved.resources.length-before.resources.length).toBe(1);expect(saved.objects.length-before.objects.length).toBe(1);expect(saved.uploads.length-before.uploads.length).toBe(1);expect(saved.reservations.length-before.reservations.length).toBe(1)
 const object=saved.objects.at(-1)!,upload=saved.uploads.at(-1)!,hold=saved.reservations.at(-1)!
 expect(object).toMatchObject({tenant_id:p.tenant,public_id:first.object_id,size_bytes:'0',sha256:null,bytes_committed_at:null,object_state:'uploading'})
 expect(upload).toMatchObject({tenant_id:p.tenant,public_id:first.upload_id,stored_object_id:object.id,uploader_tenant_id:p.tenant,uploader_member_id:p.member,purpose:'task',target_public_id:null,expected_bytes:'40',expected_sha256:params.input.sha256,state:'issued',idempotency_key:params.key,request_hash:params.request_hash})
 expect(hold).toMatchObject({tenant_id:p.tenant,stored_object_id:object.id,member_id:p.member,quota_code_snapshot:'storage.bytes',period_snapshot:'total',quantity:'40.000000',status:'held'})
 expect(await create(p,params)).toEqual({...first,created:false});expect(await snapshot()).toEqual(saved)
})
it('FILES-CREATE-002: concurrent same-key calls replay one exact allocation without losing-attempt orphan rows',async()=>{
 const p=await person();await quota(p);const params=parameters(p),before=await snapshot(),results=await Promise.all([create(p,params),create(p,params)]),after=await snapshot()
 expect(results.filter(r=>r.created)).toHaveLength(1);expect(results[0]!.upload_id).toBe(results[1]!.upload_id);expect(results[0]!.object_id).toBe(results[1]!.object_id)
 for(const key of ['resources','objects','uploads','reservations']as const)expect(after[key].length-before[key].length).toBe(1)
})
it('FILES-CREATE-003: same-key changed request rejects without changing any persisted row',async()=>{
 const p=await person();await quota(p);const params=parameters(p);await create(p,params);const before=await snapshot()
 await expect(create(p,{...params,input:{...params.input,bytes:41},request_hash:'c'.repeat(64)})).rejects.toMatchObject({data:{code:'IDEMPOTENCY_CONFLICT'}});expect(await snapshot()).toEqual(before)
})
it('FILES-CREATE-004: second Docs metric failure and later parent failure roll back resources, uploads and all holds',async()=>{
 const p=await person();await quota(p);await quota(p,'docs.bytes','20');const params=parameters(p);params.input.purpose='docs';params.input.target_id=randomUUID();const before=await snapshot()
 await expect(create(p,params)).rejects.toMatchObject({data:{code:'QUOTA_EXCEEDED'}});expect(await snapshot()).toEqual(before)
 await expect(create(p,parameters(p),true)).rejects.toMatchObject({data:{code:'FILE_UNAVAILABLE'}});expect(await snapshot()).toEqual(before)
})
it('FILES-CREATE-005: concurrent distinct uploads cannot overbook a shared quota; loser leaves no storage rows',async()=>{
 const p=await person();await quota(p,'storage.bytes','60');const before=await snapshot(),results=await Promise.allSettled([create(p,parameters(p)),create(p,parameters(p))]),after=await snapshot()
 expect(results.filter(r=>r.status==='fulfilled')).toHaveLength(1);expect(results.find(r=>r.status==='rejected')).toMatchObject({reason:{data:{code:'QUOTA_EXCEEDED'}}})
 for(const key of ['resources','objects','uploads','reservations']as const)expect(after[key].length-before[key].length).toBe(1)
})
it('FILES-CREATE-006: separate actors can reuse a key; fabricated owner and invalid declaration cannot write',async()=>{
 const p=await person(),other=await person(),params=parameters(p),peer={...parameters(other),key:params.key};await create(p,params);await create(other,peer);const before=await snapshot()
 await expect(create(p,{...parameters(other),request_hash:'c'.repeat(64)})).rejects.toThrow();await expect(create(p,parameters(p,52428801))).rejects.toMatchObject({data:{code:'FILE_LIMIT_EXCEEDED'}});expect(await snapshot()).toEqual(before)
})

import {randomUUID} from 'node:crypto'
import {afterAll,beforeAll,expect,it} from 'vitest'
import {executeFragmentCommand} from 'mokelay-server-core/utils/orchestration'
import {createExecutionContext} from 'mokelay-server-core/utils/execution-context'
import {createLarkTestDatabase} from '../helpers/lark-postgres'
import {recordLarkEvidence} from '../helpers/lark-evidence'
// Same assertions run on the default isolated complete MySQL model and an
// explicitly selected PostgreSQL compatibility fixture. No HTTP/Job claim.
let db:Awaited<ReturnType<typeof createLarkTestDatabase>>
const first=9007199254740990n,seq=(offset:number)=>(first+BigInt(offset)).toString()
type Fixture={tenant:string;member:string;conversation:string;participant:string}
let a:Fixture,b:Fixture
async function fixture():Promise<Fixture>{
 const[t]=await db.admin`INSERT INTO feishu_admin.tenant(code,name) VALUES(${randomUUID()},'Correlated ranges') RETURNING id`,tenant=String(t!.id)
 const[m]=await db.admin`INSERT INTO feishu_admin.member(tenant_id,public_id,display_name,account_status) VALUES(${tenant},${randomUUID()},'Reader','active') RETURNING id`,member=String(m!.id)
 const[c]=await db.admin`INSERT INTO feishu_admin.msg_conversation(public_id,owner_tenant_id,owner_member_id,kind,name,next_seq,member_limit,settings,member_set_version,active_member_count) VALUES(${randomUUID()},${tenant},${member},'group','Read ranges',${seq(10)},100,'{}',2,1) RETURNING id`,conversation=String(c!.id)
 const[p]=await db.admin`INSERT INTO feishu_admin.msg_participant(public_id,conversation_id,identity_tenant_id,member_id,role,history_from_seq,joined_at,membership_version) VALUES(${randomUUID()},${conversation},${tenant},${member},'owner',${seq(0)},clock_timestamp(),2) RETURNING id`,participant=String(p!.id)
 // Both fixtures use UTC sessions; these timestamp fields use SQL DATETIME(6)
 // literals so MySQL does not receive an unsupported RFC3339 Z suffix.
 for(const version of ['1','2'])await db.admin`INSERT INTO feishu_admin.msg_membership_epoch(public_id,conversation_id,participant_id,membership_version,valid_from_version,valid_to_version,history_from_seq,unread_from_seq,joined_at,left_at) VALUES(${randomUUID()},${conversation},${participant},${version},${version},${version==='1'?'2':null},${seq(0)},${seq(0)},${version==='1'?'2025-01-01 00:00:00.000000':'2026-01-01 00:00:00.000000'},${version==='1'?'2026-01-01 00:00:00.000000':null})`
 for(let i=0;i<10;i++)await db.admin`INSERT INTO feishu_admin.msg_message(public_id,conversation_id,sender_participant_id,client_message_id,request_hash,seq,message_type,body_json,plain_text,sent_at,member_set_version,recipient_count,created_event_seq) VALUES(${randomUUID()},${conversation},${participant},${randomUUID()},${'a'.repeat(64)},${seq(i)},'text','{}','fixture',clock_timestamp(),2,0,${seq(i)})`
 for(const[start,end,version]of [[1,2,'2'],[2,3,'2'],[5,6,'2'],[0,9,'1']]as const)await db.admin`INSERT INTO feishu_admin.msg_read_range(public_id,conversation_id,participant_id,membership_version,start_seq,end_seq) VALUES(${randomUUID()},${conversation},${participant},${version},${seq(start)},${seq(end)})`
 return{tenant,member,conversation,participant}
}
beforeAll(async()=>{db=await createLarkTestDatabase();a=await fixture();b=await fixture()},120000)
afterAll(async()=>{await db?.close()})
const eq=(fieldName:string,fieldValue:unknown)=>({group:false,fieldName,conditionType:'EQ',fieldValue})
function ranges(f:Fixture,negate=true){return{table:'feishu_admin.msg_read_range',localFields:['conversation_id'],foreignFields:['conversation_id'],negate,conditions:[eq('participant_id',f.participant),eq('membership_version','2')],correlations:[{localField:'seq',foreignField:'start_seq',operator:'GE'},{localField:'seq',foreignField:'end_seq',operator:'LE'}]}}
async function count(f:Fixture,exists:unknown[],conditions:unknown[]=[],allowed=['feishu_admin.msg_message','feishu_admin.msg_read_range']){
 const definition={schemaVersion:2,module:'querytest',uuid:'correlation_query',fragment:true,params:[],transaction:{datasource:'Lark'},blocks:[{uuid:'starter',nextBlock:'query'},{uuid:'query',functionName:'aggregate',inputs:{datasource:'Lark',table:'feishu_admin.msg_message',metrics:[{operation:'count',as:'count'},{operation:'min',field:'seq',as:'first'},{operation:'max',field:'seq',as:'last'}],conditions,exists},outputs:['datas'],nextBlock:null}],response:{rows:{template:'{{blocks.query.outputs.datas}}'}}}
 return(await executeFragmentCommand({fragmentUuid:definition.uuid,params:{}},{context:createExecutionContext({entrypoint:'internal',principal:{tenantId:f.tenant,memberId:f.member}}),loadApiJson:async()=>definition,resolveCapabilities:()=>({blocks:['aggregate'],modules:['querytest'],datasources:{Lark:{read:allowed,write:[]}}})})).data
}
it('AGGREGATE-CORRELATION-001: real restricted SQL preserves large int64 inclusive endpoints, holes, overlapping ranges and epoch boundaries',async()=>{
 const unread=await count(a,[ranges(a)]),read=await count(a,[ranges(a,false)])
 expect(unread).toEqual({rows:[{count:'5',first:seq(0),last:seq(9)}]});expect(read).toEqual({rows:[{count:'5',first:seq(1),last:seq(6)}]})
 const facts=await db.admin`SELECT membership_version,start_seq,end_seq FROM feishu_admin.msg_read_range WHERE conversation_id=${a.conversation} ORDER BY membership_version,start_seq`
 expect(facts).toHaveLength(4);recordLarkEvidence('database',{dialect:db.dialect,component:'aggregate.correlations',unread,read,source: facts})
})
it('AGGREGATE-CORRELATION-002: connection reuse never mixes tenants and a foreign participant predicate proves no read facts',async()=>{
 expect(await count(b,[ranges(b)])).toEqual({rows:[{count:'5',first:seq(0),last:seq(9)}]})
 expect(await count(a,[ranges({...a,participant:b.participant})])).toEqual({rows:[{count:'10',first:seq(0),last:seq(9)}]})
 expect(await count(a,[ranges(a)])).toEqual({rows:[{count:'5',first:seq(0),last:seq(9)}]})
})
it('AGGREGATE-CORRELATION-003: literal injection and SQL NULL comparisons never become expressions or null-safe equality',async()=>{
 expect(await count(a,[],[eq('request_hash',"a' OR 1=1 --")])).toEqual({rows:[{count:'0',first:null,last:null}]})
 const nullable={table:'feishu_admin.msg_message',localFields:['conversation_id'],foreignFields:['conversation_id'],correlations:[{localField:'reply_to_id',foreignField:'reply_to_id',operator:'EQ'}]}
 expect(await count(a,[nullable])).toEqual({rows:[{count:'0',first:null,last:null}]})
})
it('AGGREGATE-CORRELATION-004: correlated table capability is mandatory before database execution',async()=>{
 await expect(count(a,[ranges(a)],[],['feishu_admin.msg_message'])).rejects.toMatchObject({data:{code:'RUNTIME_CAPABILITY_DENIED'}})
 expect((await db.admin`SELECT count(*) AS n FROM feishu_admin.msg_message WHERE conversation_id=${a.conversation}`)[0]!.n.toString()).toBe('10')
})

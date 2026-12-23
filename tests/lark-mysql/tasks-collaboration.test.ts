import { randomUUID } from 'node:crypto'
import { expect,it } from 'vitest'
import { tasksFixture,type TasksActor } from '../helpers/tasks-fixture'
import { assertLarkApiData } from '../helpers/lark-evidence'

import { readFileSync } from 'node:fs'
import type { ApplicationRelease } from 'mokelay-server-core/utils/application-release'
import { blobs,digest } from '../helpers/messenger-m2-storage'
import { auditedFetch } from '../helpers/lark-evidence'
import { assertLarkFileBytes } from '../helpers/lark-file-evidence'

const current=JSON.parse(readFileSync('server/assets/lark/manifest.json','utf8')) as ApplicationRelease
const entries=current.http.filter(e=>['fileObjectContent'].includes(e.origin.operationId!))
const f=tasksFixture(['commentCreate','commentList','commentDelete','commentUpdate','attachmentBind','attachmentRemove','attachmentList','attachmentDownload'],{entries})
async function fixture(){
 const db=f.database, actor=await f.actor(),task_id=randomUUID()
 const [row]=await db.admin`INSERT INTO feishu_admin.task_item(public_id,tenant_id,creator_tenant_id,creator_member_id,title,description_ast) VALUES(${task_id},${actor.t},${actor.t},${actor.m},'Discussion','{}') RETURNING id`
 return {db,actor,task_id,id:String(row!.id)}
}
async function publicIdentity(actor:TasksActor) {
 const [row]=await f.database.admin`SELECT t.public_id AS tenant_id,m.public_id AS member_id FROM feishu_admin.member m JOIN feishu_admin.tenant t ON t.id=m.tenant_id WHERE m.id=${actor.m} AND t.id=${actor.t}`
 return row!
}
it('TASK-COM-01 · comment create, mention authorization, replay, search, version conflict and soft delete',async()=>{
 const {db,actor,task_id,id}=await fixture(),outsider=await f.actor(actor.t),mention=await publicIdentity(actor)
 const key=randomUUID(),body={task_id,body:'认真核对 quoted % and _',mentions:[mention]}
 const result=await f.request(actor,'commentCreate',body,{key})
 expect(result,result.error?.code).toMatchObject({ok:true,data:{author:mention,...body,version:1}})
 const comment_id=result.data.id as string
 expect(await f.request(actor,'commentCreate',body,{key})).toEqual(result)
 const persisted=await db.admin`SELECT c.public_id,c.author_member_id,c.body,c.row_version,m.target_member_id,n.event_key,n.state FROM feishu_admin.task_comment c JOIN feishu_admin.task_comment_mention m ON m.comment_id=c.id JOIN feishu_admin.task_notification n ON n.task_id=c.task_id AND n.recipient_member_id=m.target_member_id WHERE c.task_id=${id} AND c.deleted_at IS NULL`
 assertLarkApiData('commentCreate','Single authored comment, authorized mention and durable recipient notification on replay',persisted,
   [{public_id:comment_id,author_member_id:actor.m,body:body.body,row_version:'1',target_member_id:actor.m,event_key:comment_id,state:'pending'}])
 expect(await f.request(actor,'commentCreate',{...body,mentions:[await publicIdentity(outsider)]})).toMatchObject({ok:false,error:{code:'MENTION_FORBIDDEN'}})
 expect(await f.request(actor,'commentCreate',{...body,body:'changed'},{key})).toMatchObject({ok:false,error:{code:'IDEMPOTENCY_CONFLICT'}})
 expect(await f.request(outsider,'commentList',{task_id})).toMatchObject({ok:false,error:{code:'TASK_UNAVAILABLE'}})
 const visible=await f.request(actor,'commentList',{task_id,search:'认真'})
 expect(visible,visible.error?.code).toMatchObject({ok:true,data:{items:[result.data],total_visible:1,next_cursor:''}})
 assertLarkApiData('commentList','Only matching live rows, failed mention and conflict rolled back',await db.admin`SELECT public_id,body FROM feishu_admin.task_comment WHERE task_id=${id}`,[{public_id:comment_id,body:body.body}])
 const changed=await f.request(actor,'commentUpdate',{comment_id,body:'Edited'},{ifMatch:'"1"'})
 expect(changed).toMatchObject({ok:true,data:{id:comment_id,version:2,body:'Edited',mentions:[mention]}})
 expect(await f.request(actor,'commentUpdate',{comment_id,body:'Conflicted'},{ifMatch:'"1"'})).toMatchObject({ok:false,error:{code:'VERSION_CONFLICT'}})
 assertLarkApiData('commentUpdate','Only winning CAS edits the text',await db.admin`SELECT public_id,body,row_version FROM feishu_admin.task_comment WHERE task_id=${id}`,[{public_id:comment_id,body:'Edited',row_version:'2'}])
 const options={key:randomUUID(),ifMatch:'"2"'}
 expect(await f.request(actor,'commentDelete',{comment_id},options)).toMatchObject({ok:true,data:{id:comment_id,version:3,replayed:false}})
 expect(await f.request(actor,'commentDelete',{comment_id},options)).toMatchObject({ok:true,data:{id:comment_id,version:3,replayed:true}})
 expect(await f.request(actor,'commentList',{task_id})).toMatchObject({ok:true,data:{items:[],total_visible:0}})
 assertLarkApiData('commentDelete','Tombstone survives replay without additional modifications',await db.admin`SELECT public_id,row_version FROM feishu_admin.task_comment WHERE task_id=${id} AND deleted_at IS NOT NULL`,[{public_id:comment_id,row_version:'3'}])
})
async function scannedFile(actor:TasksActor,taskId:string) {
 const db=f.database,bytes=Buffer.from('精确下载校验 🗒'),hash=digest(bytes),version=randomUUID(),key='lark/'+actor.t+'/objects/'+randomUUID(),object_id=randomUUID()
 const [resource]=await db.admin`INSERT INTO feishu_admin.managed_resource(tenant_id,kind,external_key,title,owner_member_id,status) VALUES(${actor.t},'file',${randomUUID()},'Task reference',${actor.m},'active') RETURNING id`
 const [record]=await db.admin`INSERT INTO feishu_admin.stored_object(tenant_id,resource_id,public_id,provider,bucket,object_key,version_key,sha256,content_type,original_name,size_bytes,object_state,scan_state,expires_at)
 VALUES(${actor.t},${resource!.id},${object_id},'s3','private-files',${key},${version},${hash},'text/plain','附件.txt',${String(bytes.length)},'ready','clean',now()+interval '1 day') RETURNING id`
 await db.admin`INSERT INTO feishu_admin.file_upload(tenant_id,stored_object_id,uploader_tenant_id,uploader_member_id,purpose,target_public_id,expected_sha256,expected_bytes,idempotency_key,request_hash,state,expires_at)
 VALUES(${actor.t},${record!.id},${actor.t},${actor.m},'task',${taskId},${hash},${String(bytes.length)},${randomUUID()},${hash},'ready',now()+interval '1 day')`
 blobs.set('/private-files/'+key,{bytes,version})
 return{bytes,hash,version,object_id,pk:String(record!.id)}
}
it('TASK-ATT-01 · bind scanned file, dedupe, live list, download, revoke, CAS release and new binding',async()=>{
 const {db,actor,task_id,id}=await fixture(),outsider=await f.actor(actor.t)
 const file=await scannedFile(actor,task_id),body={task_id,object_id:file.object_id,display_name:'测试.txt'},options={key:randomUUID(),ifMatch:'"1"'}
 const first=await f.request(actor,'attachmentBind',body,options)
 expect(first,first.error?.code).toMatchObject({ok:true,data:{version:1,name:body.display_name,bytes:file.bytes.length,scan_state:'clean',object_id:file.object_id}})
 const attachment_id=first.data.id
 expect(await f.request(actor,'attachmentBind',body,options)).toEqual(first)
 expect(await f.request(actor,'attachmentBind',body,{ifMatch:'"2"'})).toEqual(first)
 const active=await db.admin`SELECT t.row_version,a.public_id,a.stored_object_id,a.display_name,r.resource_public_id FROM feishu_admin.task_item t JOIN feishu_admin.task_attachment a ON a.task_id=t.id
 JOIN feishu_admin.file_reference r ON r.binding_public_id=a.public_id AND r.stored_object_id=a.stored_object_id WHERE a.task_id=${id} AND r.resource_kind='task' AND r.removed_at IS NULL AND a.removed_at IS NULL`
 assertLarkApiData('attachmentBind','One active task binding with matching physical object reference, one version increment',active,
    [{row_version:'2',public_id:attachment_id,stored_object_id:file.pk,display_name:body.display_name,resource_public_id:task_id}])
 expect(await f.request(actor,'attachmentList',{task_id})).toEqual({ok:true,data:{items:[first.data],total_visible:1,next_cursor:''}})
 expect(await f.request(outsider,'attachmentDownload',{attachment_id})).toMatchObject({ok:false,error:{code:'TASK_UNAVAILABLE'}})
 await db.admin`UPDATE feishu_admin.stored_object SET scan_state='scanning',object_state='processing' WHERE id=${file.pk}`
 expect(await f.request(actor,'attachmentList',{task_id})).toMatchObject({ok:true,data:{items:[],total_visible:0}})
 expect(await f.request(actor,'attachmentDownload',{attachment_id})).toMatchObject({ok:false,error:{code:'ATTACHMENT_REJECTED'}})
 assertLarkApiData('attachmentList','Unclean object no longer counted though a reference still exists',await db.admin`SELECT o.public_id,o.scan_state FROM feishu_admin.stored_object o JOIN feishu_admin.task_attachment a ON a.stored_object_id=o.id WHERE a.task_id=${id} AND a.removed_at IS NULL`,
   [{public_id:file.object_id,scan_state:'scanning'}])
 await db.admin`UPDATE feishu_admin.stored_object SET scan_state='clean',object_state='ready' WHERE id=${file.pk}`
 const download=await f.request(actor,'attachmentDownload',{attachment_id})
 expect(download,download.error?.code).toMatchObject({ok:true,data:{route:entries.find(e=>e.origin.operationId==='fileObjectContent')!.path+'?object_id='+file.object_id+'&resource_kind=task&resource_id='+task_id}})
 const path=f.base+download.data.route
 const stream=await auditedFetch(path,{headers:actor.cookie})
 expect(stream.status).toBe(200)
 const bytes=Buffer.from(await stream.arrayBuffer())
 const [row]=await db.admin`SELECT size_bytes,sha256,version_key FROM feishu_admin.stored_object WHERE id=${file.pk}`
 assertLarkApiData('attachmentDownload','Byte count, SHA-256 and frozen object version round trip through published Files adapter',row,{size_bytes:String(bytes.length),sha256:digest(bytes),version_key:file.version})
 assertLarkFileBytes('fileObjectContent','Download via re-authorized Tasks reference',bytes,row as {size_bytes:string,sha256:string,version_key:string|null},{bytes:file.bytes,versionKey:file.version})
 expect(await f.request(actor,'attachmentRemove',{attachment_id},{ifMatch:'"2"'})).toMatchObject({ok:false,error:{code:'VERSION_CONFLICT'}})
 const cmd={key:randomUUID(),ifMatch:'"1"'}
 expect(await f.request(actor,'attachmentRemove',{attachment_id},cmd)).toMatchObject({ok:true,data:{id:attachment_id,version:2,replayed:false}})
 expect(await f.request(actor,'attachmentRemove',{attachment_id},cmd)).toMatchObject({ok:true,data:{id:attachment_id,version:2,replayed:true}})
 expect((await auditedFetch(path,{headers:actor.cookie})).status).toBe(404)
 assertLarkApiData('attachmentRemove','Task and reference deactivated together while scanned bytes remain',await db.admin`SELECT t.row_version,o.object_state,a.row_version AS binding_version,r.row_version AS reference_version FROM feishu_admin.task_item t JOIN feishu_admin.task_attachment a ON a.task_id=t.id JOIN feishu_admin.stored_object o ON o.id=a.stored_object_id JOIN feishu_admin.file_reference r ON r.binding_public_id=a.public_id WHERE a.task_id=${id} AND r.removed_at IS NOT NULL AND a.removed_at IS NOT NULL`,
   [{row_version:'3',object_state:'ready',binding_version:'2',reference_version:'2'}])
 const again=await f.request(actor,'attachmentBind',body,{ifMatch:'"3"'})
 expect(again).toMatchObject({ok:true,data:{version:3}})
 expect(again.data.id).not.toEqual(attachment_id)
 expect(await f.request(actor,'attachmentDownload',{attachment_id})).toMatchObject({ok:false,error:{code:'TASK_UNAVAILABLE'}})
},30000)

it('TASK-COM-02 · cross-tenant viewer author can create, list and edit own comment until grant removed',async()=>{
 const {db,actor,task_id,id}=await fixture(),external=await f.actor()
 const [grant]=await db.admin`INSERT INTO feishu_admin.task_grant(public_id,tenant_id,task_id,subject_kind,subject_tenant_id,subject_member_id,role,grantor_tenant_id,grantor_member_id)
 VALUES(${randomUUID()},${actor.t},${id},'member',${external.t},${external.m},'viewer',${actor.t},${actor.m}) RETURNING id`
 const key=randomUUID(),body={task_id,body:'External review'}
 const created=await f.request(external,'commentCreate',body,{key})
 expect(created,JSON.stringify(created.error)).toMatchObject({ok:true,data:{...body,mentions:[],author:await publicIdentity(external)}})
 const comment_id=created.data.id
 expect(await f.request(actor,'commentList',{task_id})).toMatchObject({ok:true,data:{items:[created.data]}})
 expect(await f.request(external,'commentList',{task_id})).toMatchObject({ok:true,data:{items:[created.data]}})
 expect(await f.request(actor,'commentUpdate',{comment_id,body:'not authorized'},{ifMatch:'"1"'})).toMatchObject({ok:false,error:{code:'FORBIDDEN'}})
 expect(await f.request(external,'commentUpdate',{comment_id,body:'Edited'},{ifMatch:'"1"'})).toMatchObject({ok:true,data:{version:2}})
 await db.admin`UPDATE feishu_admin.task_grant SET revoked_at=now() WHERE id=${grant!.id}`
 expect(await f.request(external,'commentCreate',body,{key})).toMatchObject({ok:false,error:{code:'TASK_UNAVAILABLE'}})
 expect(await f.request(external,'commentDelete',{comment_id},{ifMatch:'"2"'})).toMatchObject({ok:false,error:{code:'TASK_UNAVAILABLE'}})
 const current=await db.admin`SELECT tenant_id,author_tenant_id,author_member_id,body,deleted_at,row_version FROM feishu_admin.task_comment WHERE task_id=${id}`
 assertLarkApiData('commentUpdate','Cross-tenant authorship and immutable owner tenant survive revocation and delete denial',current,[{tenant_id:actor.t,author_tenant_id:external.t,author_member_id:external.m,body:'Edited',deleted_at:null,row_version:'2'}])
},30000)


it('TASK-COM-03 · scoped pagination, stale cursor, invalid mentions and blank input are enforced',async()=>{
 const {db,actor,task_id,id}=await fixture(),identity=await publicIdentity(actor)
 const post=(body:string)=>f.request(actor,'commentCreate',{task_id,body})
 expect(await post(' \t　\n')).toMatchObject({ok:false,error:{code:'VALIDATION'}})
 expect(await f.request(actor,'commentCreate',{task_id,body:'duplicate',mentions:[identity,identity]})).toMatchObject({ok:false,error:{code:'VALIDATION'}})
 const head=await post('head'),tail=await post('tail')
 const page=await f.request(actor,'commentList',{task_id,limit:1})
 expect(page,JSON.stringify(page.error)).toMatchObject({ok:true,data:{items:[head.data],total_visible:2}})
 const cursor=page.data.next_cursor
 expect(cursor.length).toBeGreaterThan(8)
 expect(await f.request(actor,'commentList',{task_id,limit:1,cursor})).toMatchObject({ok:true,data:{items:[tail.data],total_visible:2,next_cursor:''}})
 expect(await f.request(actor,'commentList',{task_id,limit:1,cursor,search:'tail'})).toMatchObject({ok:false,error:{code:'CURSOR_STALE'}})
 expect(await post('new')).toMatchObject({ok:true})
 expect(await f.request(actor,'commentList',{task_id,limit:1,cursor})).toMatchObject({ok:false,error:{code:'CURSOR_STALE'}})
 assertLarkApiData('commentList','Stable insertion ordering and cursor invalidation after a new comment',await db.admin`SELECT body FROM feishu_admin.task_comment WHERE task_id=${id} ORDER BY created_at,id`,[{body:'head'},{body:'tail'},{body:'new'}])
},30000)


import { randomUUID } from 'node:crypto'
import { expect,it } from 'vitest'
import { calendarFixture,type CalendarActor } from '../helpers/calendar-fixture'
import { assertLarkApiData } from '../helpers/lark-evidence'

import { readFileSync } from 'node:fs'
import type { ApplicationRelease } from 'mokelay-server-core/utils/application-release'
import { blobs,digest } from '../helpers/messenger-m2-storage'
import { auditedFetch } from '../helpers/lark-evidence'
import { assertLarkFileBytes } from '../helpers/lark-file-evidence'

const current=JSON.parse(readFileSync('server/assets/lark/manifest.json','utf8')) as ApplicationRelease
const entries=current.http.filter(e=>['fileObjectContent'].includes(e.origin.operationId!))
const f=calendarFixture(['attachmentBind','attachmentGet','attachmentRemove'],{entries})
async function fixture() {
 const db=f.database,actor=await f.actor(),event_id=randomUUID()
 const [cal]=await db.admin`INSERT INTO feishu_admin.cal_calendar(public_id,tenant_id,owner_tenant_id,owner_member_id,kind,name,color,timezone)
    VALUES(${randomUUID()},${actor.t},${actor.t},${actor.m},'shared','Calendar','#0055cc','Asia/Shanghai') RETURNING id`
 const [row]=await db.admin`INSERT INTO feishu_admin.cal_event(public_id,tenant_id,organizer_tenant_id,organizer_member_id,calendar_id,title,description_ast,time_kind,timezone,start_at,end_at)
    VALUES(${event_id},${actor.t},${actor.t},${actor.m},${cal!.id},'Meeting','[]','timed','Asia/Shanghai',now()+interval '1 day',now()+interval '2 days') RETURNING id`
 return {db,actor,event_id,id:String(row!.id)}
}
async function scannedFile(actor:CalendarActor,eventId:string) {
 const db=f.database,bytes=Buffer.from('精确下载校验 🗒'),hash=digest(bytes),version=randomUUID(),key='lark/'+actor.t+'/objects/'+randomUUID(),object_id=randomUUID()
 const [resource]=await db.admin`INSERT INTO feishu_admin.managed_resource(tenant_id,kind,external_key,title,owner_member_id,status) VALUES(${actor.t},'file',${randomUUID()},'Calendar reference',${actor.m},'active') RETURNING id`
 const [record]=await db.admin`INSERT INTO feishu_admin.stored_object(tenant_id,resource_id,public_id,provider,bucket,object_key,version_key,sha256,content_type,original_name,size_bytes,object_state,scan_state,expires_at)
 VALUES(${actor.t},${resource!.id},${object_id},'s3','private-files',${key},${version},${hash},'text/plain','附件.txt',${String(bytes.length)},'ready','clean',now()+interval '1 day') RETURNING id`
 await db.admin`INSERT INTO feishu_admin.file_upload(tenant_id,stored_object_id,uploader_tenant_id,uploader_member_id,purpose,target_public_id,expected_sha256,expected_bytes,idempotency_key,request_hash,state,expires_at)
 VALUES(${actor.t},${record!.id},${actor.t},${actor.m},'calendar',${eventId},${hash},${String(bytes.length)},${randomUUID()},${hash},'ready',now()+interval '1 day')`
 blobs.set('/private-files/'+key,{bytes,version})
 return{bytes,hash,version,object_id,pk:String(record!.id)}
}
it('AC-CAL-ATTACHMENT-BIND · bind scanned file, dedupe, live list, download, revoke, CAS release and new binding',async()=>{
 const {db,actor,event_id,id}=await fixture(),outsider=await f.actor(actor.t)
 const file=await scannedFile(actor,event_id),body={event_id,object_id:file.object_id},options={key:randomUUID(),ifMatch:'"1"'}
 const first=await f.request(actor,'attachmentBind',body,options)
 expect(first,JSON.stringify(first.error)).toMatchObject({ok:true,data:{version:1,name:'附件.txt',bytes:file.bytes.length,scan_state:'clean',object_id:file.object_id}})
 const attachment_id=first.data.id
 expect(await f.request(actor,'attachmentBind',body,options)).toEqual(first)
 expect(await f.request(actor,'attachmentBind',body,{ifMatch:'"2"'})).toEqual(first)
 const active=await db.admin`SELECT t.row_version,a.public_id,a.stored_object_id,a.display_name,r.resource_public_id FROM feishu_admin.cal_event t JOIN feishu_admin.cal_attachment a ON a.event_id=t.id
 JOIN feishu_admin.file_reference r ON r.binding_public_id=a.public_id AND r.stored_object_id=a.stored_object_id WHERE a.event_id=${id} AND r.resource_kind='calendar' AND r.removed_at IS NULL AND a.removed_at IS NULL`
 assertLarkApiData('attachmentBind','One active calendar binding with matching physical object reference, one version increment',active,
    [{row_version:'2',public_id:attachment_id,stored_object_id:file.pk,display_name:'附件.txt',resource_public_id:event_id}])
 expect(await f.request(outsider,'attachmentGet',{attachment_id})).toMatchObject({ok:false,error:{code:'EVENT_UNAVAILABLE'}})
 await db.admin`UPDATE feishu_admin.stored_object SET scan_state='scanning',object_state='processing' WHERE id=${file.pk}`
 expect(await f.request(actor,'attachmentGet',{attachment_id})).toMatchObject({ok:false,error:{code:'FILE_NOT_READY'}})
 await db.admin`UPDATE feishu_admin.stored_object SET scan_state='clean',object_state='ready' WHERE id=${file.pk}`
 const download=await f.request(actor,'attachmentGet',{attachment_id})
 expect(download,download.error?.code).toMatchObject({ok:true,data:{route:entries.find(e=>e.origin.operationId==='fileObjectContent')!.path+'?object_id='+file.object_id+'&resource_kind=calendar&resource_id='+event_id}})
 const path=f.base+download.data.route
 const stream=await auditedFetch(path,{headers:actor.cookie})
 expect(stream.status).toBe(200)
 const bytes=Buffer.from(await stream.arrayBuffer())
 const [row]=await db.admin`SELECT size_bytes,sha256,version_key FROM feishu_admin.stored_object WHERE id=${file.pk}`
 assertLarkApiData('attachmentGet','Byte count, SHA-256 and frozen object version round trip through published Files adapter',row,{size_bytes:String(bytes.length),sha256:digest(bytes),version_key:file.version})
 assertLarkFileBytes('fileObjectContent','Download via re-authorized Calendar reference',bytes,row as {size_bytes:string,sha256:string,version_key:string|null},{bytes:file.bytes,versionKey:file.version})
 expect(await f.request(actor,'attachmentRemove',{attachment_id},{ifMatch:'"2"'})).toMatchObject({ok:false,error:{code:'VERSION_CONFLICT'}})
 const cmd={key:randomUUID(),ifMatch:'"1"'}
 expect(await f.request(actor,'attachmentRemove',{attachment_id},cmd)).toMatchObject({ok:true,data:{id:attachment_id,version:2,replayed:false}})
 expect(await f.request(actor,'attachmentRemove',{attachment_id},cmd)).toMatchObject({ok:true,data:{id:attachment_id,version:2,replayed:true}})
 expect((await auditedFetch(path,{headers:actor.cookie})).status).toBe(404)
 assertLarkApiData('attachmentRemove','Event and reference deactivated together while scanned bytes remain',await db.admin`SELECT t.row_version,o.object_state,a.row_version AS binding_version,r.row_version AS reference_version FROM feishu_admin.cal_event t JOIN feishu_admin.cal_attachment a ON a.event_id=t.id JOIN feishu_admin.stored_object o ON o.id=a.stored_object_id JOIN feishu_admin.file_reference r ON r.binding_public_id=a.public_id WHERE a.event_id=${id} AND r.removed_at IS NOT NULL AND a.removed_at IS NOT NULL`,
   [{row_version:'3',object_state:'ready',binding_version:'2',reference_version:'2'}])
 const again=await f.request(actor,'attachmentBind',body,{ifMatch:'"3"'})
 expect(again).toMatchObject({ok:true,data:{version:3}})
 expect(again.data.id).not.toEqual(attachment_id)
 expect(await f.request(actor,'attachmentGet',{attachment_id})).toMatchObject({ok:false,error:{code:'EVENT_UNAVAILABLE'}})
},30000)
it('AC-CAL-ATTACHMENT-DENIED · size accounting under event lock and stale upload rejection',async()=>{
 const {db,actor,event_id,id}=await fixture()
 const bind=async(object_id:string,version:number)=>f.request(actor,'attachmentBind',{event_id,object_id},{ifMatch:'"'+version+'"'})
 const resize=async(pk:string,bytes:number)=>{
   await db.admin`UPDATE feishu_admin.stored_object SET size_bytes=${bytes} WHERE id=${pk}`
   await db.admin`UPDATE feishu_admin.file_upload SET expected_bytes=${bytes} WHERE stored_object_id=${pk}`
 }
 const file=await scannedFile(actor,event_id)
 await db.admin`UPDATE feishu_admin.stored_object SET scan_state='scanning',object_state='processing' WHERE id=${file.pk}`
 expect(await bind(file.object_id,1)).toMatchObject({ok:false,error:{code:'FILE_NOT_READY'}})
 await db.admin`UPDATE feishu_admin.stored_object SET scan_state='clean',object_state='ready' WHERE id=${file.pk}`
 await resize(file.pk,26214401)
 expect(await bind(file.object_id,1)).toMatchObject({ok:false,error:{code:'LIMIT_EXCEEDED'}})
 for(let i=1;i<=4;i++){
    const item=await scannedFile(actor,event_id)
    await resize(item.pk,26214400)
    const result=await bind(item.object_id,i)
    expect(result,JSON.stringify(result.error)).toMatchObject({ok:true,data:{bytes:26214400}})
 }
 await resize(file.pk,1)
 expect(await bind(file.object_id,5)).toMatchObject({ok:false,error:{code:'LIMIT_EXCEEDED'}})
 assertLarkApiData('attachmentBind','Only four 25 MiB metadata fixtures are committed. A further byte does not advance the event or create a reference',
   await db.admin`SELECT a.public_id,e.row_version FROM feishu_admin.cal_event e LEFT JOIN feishu_admin.cal_attachment a ON a.event_id=e.id AND a.stored_object_id=${file.pk} WHERE e.id=${id}`,
   [{public_id:null,row_version:'5'}])
},30000)

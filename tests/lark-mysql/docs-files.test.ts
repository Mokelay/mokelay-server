import { randomUUID } from 'node:crypto'
import { expect,it } from 'vitest'
import { docsFixture,type DocsActor } from '../helpers/docs-fixture'
import { assertLarkApiData } from '../helpers/lark-evidence'

import { readFileSync } from 'node:fs'
import type { ApplicationRelease } from 'mokelay-server-core/utils/application-release'
import { blobs,digest } from '../helpers/messenger-m2-storage'
import { auditedFetch } from '../helpers/lark-evidence'
import { assertLarkFileBytes } from '../helpers/lark-file-evidence'

const current=JSON.parse(readFileSync('server/assets/lark/manifest.json','utf8')) as ApplicationRelease
const entries=current.http.filter(e=>['fileObjectContent'].includes(e.origin.operationId!))
const f=docsFixture(['docFileBind','docFileUnbind','docFileVersionCreate','docFileVersionRestore','docFileVersionList','docCardResolve'],{entries})
async function scannedFile(actor:DocsActor,resourceId:string) {
 const db=f.database,bytes=Buffer.from('精确下载校验 🗒'),hash=digest(bytes),version=randomUUID(),key='lark/'+actor.t+'/objects/'+randomUUID(),object_id=randomUUID()
 const [resource]=await db.admin`INSERT INTO feishu_admin.managed_resource(tenant_id,kind,external_key,title,owner_member_id,status) VALUES(${actor.t},'file',${randomUUID()},'Docs reference',${actor.m},'active') RETURNING id`
 const [record]=await db.admin`INSERT INTO feishu_admin.stored_object(tenant_id,resource_id,public_id,provider,bucket,object_key,version_key,sha256,content_type,original_name,size_bytes,object_state,scan_state,expires_at)
 VALUES(${actor.t},${resource!.id},${object_id},'s3','private-files',${key},${version},${hash},'text/plain','附件.txt',${String(bytes.length)},'ready','clean',now()+interval '1 day') RETURNING id`
 await db.admin`INSERT INTO feishu_admin.file_upload(tenant_id,stored_object_id,uploader_tenant_id,uploader_member_id,purpose,target_public_id,expected_sha256,expected_bytes,idempotency_key,request_hash,state,expires_at)
 VALUES(${actor.t},${record!.id},${actor.t},${actor.m},'docs',${resourceId},${hash},${String(bytes.length)},${randomUUID()},${hash},'ready',now()+interval '1 day')`
 blobs.set('/private-files/'+key,{bytes,version})
 return{bytes,hash,version,object_id,pk:String(record!.id)}
}

it('TC-DOC-EXTRA-CARD-RESOLVE-SAFE · existing ACL, revoked ACL and unknown UUID on the actual route', async()=>{
 const {db,resource_id,title,editor,editorGrant,outsider}=await f.seed()
 const visible=await f.request(editor,'docCardResolve',{resource_id})
 expect(visible,visible.error?.code).toMatchObject({ok:true,data:{available:true,id:resource_id,title,kind:'document',route:'/docs/'+resource_id}})
 await db.admin`DELETE FROM feishu_admin.doc_acl WHERE id=${editorGrant.id}`
 const revoked=await f.request(editor,'docCardResolve',{resource_id})
 expect(revoked).toMatchObject({ok:true,data:{available:false,id:resource_id,title:null,route:'',updated_at:null}})
 const missing=await f.request(outsider,'docCardResolve',{resource_id:randomUUID()})
 expect({...missing.data,id:resource_id}).toEqual(revoked.data)
 assertLarkApiData('docCardResolve','Deleted direct editor ACL does not disclose the authoritative title on subsequent read',
   await db.admin`SELECT r.title,a.id AS grant_id FROM feishu_admin.doc_resource r LEFT JOIN feishu_admin.doc_acl a ON a.resource_id=r.id AND a.id=${editorGrant.id} WHERE r.public_id=${resource_id}`,
   [{title,grant_id:null}])
},30000)
it('TC-DOC-UPLOAD-01/02 · target, scan, author, byte authorization, reference lifetime and replay',async()=>{
 const {db,resource_id,id,owner,editor,viewer}=await f.seed()
 const file=await scannedFile(editor,resource_id),body={resource_id,object_id:file.object_id,usage:'attachment'},options={key:randomUUID()}
 expect(await f.request(owner,'docFileBind',body)).toMatchObject({ok:false,error:{code:'FILE_INVALID'}})
 expect(await f.request(viewer,'docFileBind',body)).toMatchObject({ok:false,error:{code:'FORBIDDEN'}})
 await db.admin`UPDATE feishu_admin.stored_object SET object_state='processing',scan_state='scanning' WHERE id=${file.pk}`
 expect(await f.request(editor,'docFileBind',body,options)).toMatchObject({ok:false,error:{code:'FILE_NOT_READY'}})
 await db.admin`UPDATE feishu_admin.stored_object SET object_state='ready',scan_state='clean' WHERE id=${file.pk}`
 const first=await f.request(editor,'docFileBind',body,options)
 expect(first,first.error?.code).toMatchObject({ok:true,data:{...body,file_version:0,version:1}})
 expect(await f.request(editor,'docFileBind',body,options)).toEqual(first)
 const binding_id=first.data.id
 assertLarkApiData('docFileBind','Exactly one binding with matching Files reference, event, audit and resource revision',
   await db.admin`SELECT b.public_id,b.stored_object_id,r.row_version,o.resource_public_id FROM feishu_admin.doc_file_binding b
    JOIN feishu_admin.doc_resource r ON r.id=b.resource_id JOIN feishu_admin.file_reference o ON b.public_id=o.binding_public_id AND b.stored_object_id=o.stored_object_id
    JOIN feishu_admin.doc_event e ON e.resource_id=b.resource_id AND e.event_type='docFileBind'
    JOIN feishu_admin.audit_event a ON a.object_key=r.public_id AND a.action='docFileBind' WHERE b.resource_id=${id} AND b.removed_at IS NULL AND o.removed_at IS NULL`,
   [{public_id:binding_id,stored_object_id:file.pk,row_version:'2',resource_public_id:resource_id}])
 const url=f.base+entries[0]!.path+'?resource_kind=doc&resource_id='+resource_id+'&object_id='+file.object_id
 const stream=await auditedFetch(url,{headers:viewer.cookie})
 expect(stream.status).toBe(200)
 const bytes=Buffer.from(await stream.arrayBuffer())
 const [row]=await db.admin`SELECT size_bytes,sha256,version_key FROM feishu_admin.stored_object WHERE id=${file.pk}`
 assertLarkFileBytes('fileObjectContent','Authorized Docs byte read through Files',bytes,row as {size_bytes:string,sha256:string,version_key:string|null},{bytes:file.bytes,versionKey:file.version})
 const command={resource_id,binding_id},cas={key:randomUUID(),ifMatch:'"1"'}
 expect(await f.request(editor,'docFileUnbind',command,{ifMatch:'"2"'})).toMatchObject({ok:false,error:{code:'VERSION_CONFLICT'}})
 await db.admin`UPDATE feishu_admin.doc_content SET render_json=${JSON.stringify({schema_version:1,blocks:[{binding_id}]})} WHERE resource_id=${id}`
 expect(await f.request(editor,'docFileUnbind',command,cas)).toMatchObject({ok:false,error:{code:'REFERENCE_IN_USE'}})
 await db.admin`UPDATE feishu_admin.doc_content SET render_json='{"schema_version":1,"blocks":[]}' WHERE resource_id=${id}`
 const done=await f.request(editor,'docFileUnbind',command,cas)
 expect(done).toMatchObject({ok:true,data:{ok:true,version:2}})
 expect(await f.request(editor,'docFileUnbind',command,cas)).toEqual(done)
 expect((await auditedFetch(url,{headers:viewer.cookie})).status).toBe(404)
 assertLarkApiData('docFileUnbind','Both references retired atomically, object preserved pending GC',
   await db.admin`SELECT b.public_id,b.row_version,r.row_version AS reference_version,o.object_state FROM feishu_admin.doc_file_binding b
    JOIN feishu_admin.file_reference r ON b.public_id=r.binding_public_id JOIN feishu_admin.stored_object o ON o.id=b.stored_object_id
    WHERE b.resource_id=${id} AND b.removed_at IS NOT NULL AND r.removed_at IS NOT NULL`,
   [{public_id:binding_id,row_version:'2',reference_version:'2',object_state:'ready'}])
},45000)
it('TC-DOC-IMPORT-02 · file versions are append-only, cursor authenticated, restore uses manager CAS',async()=>{
 const {db,resource_id,id,owner,editor,viewer}=await f.seed({kind:'file'})
 const file=await scannedFile(editor,resource_id),file2=await scannedFile(editor,resource_id)
 const create=async(object_id:string)=>f.request(editor,'docFileVersionCreate',{resource_id,object_id})
 const one=await create(file.object_id),two=await create(file2.object_id)
 expect(one,one.error?.code).toMatchObject({ok:true,data:{resource_id,object_id:file.object_id,file_version:1,usage:'content'}})
 expect(two,two.error?.code).toMatchObject({ok:true,data:{file_version:2}})
 const versions=()=>db.admin`SELECT b.public_id,b.file_version,b.stored_object_id FROM feishu_admin.doc_file_binding b JOIN feishu_admin.file_reference r ON b.public_id=r.binding_public_id WHERE b.resource_id=${id} AND r.removed_at IS NULL ORDER BY b.file_version`
 const expected=[{public_id:one.data.id,file_version:1,stored_object_id:file.pk},{public_id:two.data.id,file_version:2,stored_object_id:file2.pk}]
 assertLarkApiData('docFileVersionCreate','Both original object references survive a version advance',await versions(),expected)
 const list=async(cursor?:string)=>f.request(editor,'docFileVersionList',{resource_id,cursor,limit:1})
 const page=await list()
 expect(page,page.error?.code).toMatchObject({ok:true,data:{items:[two.data],has_more:true}})
 const second=await list(page.data.next_cursor)
 expect(second).toMatchObject({ok:true,data:{items:[one.data],has_more:false,next_cursor:null}})
 expect(await list(page.data.next_cursor+'x')).toMatchObject({ok:false})
 expect(await f.request(viewer,'docFileVersionList',{resource_id})).toMatchObject({ok:false,error:{code:'FORBIDDEN'}})
 assertLarkApiData('docFileVersionList','Distinct signed pages match exact database ordering',(await versions()).map(x=>x.public_id),[second.data.items[0].id,page.data.items[0].id])
 const request={resource_id,binding_id:one.data.id},cas={key:randomUUID(),ifMatch:'"3"'}
 expect(await f.request(editor,'docFileVersionRestore',request,cas)).toMatchObject({ok:false,error:{code:'FORBIDDEN'}})
 expect(await f.request(owner,'docFileVersionRestore',request,{ifMatch:'"2"'})).toMatchObject({ok:false,error:{code:'VERSION_CONFLICT'}})
 const restored=await f.request(owner,'docFileVersionRestore',request,cas)
 expect(restored,restored.error?.code).toMatchObject({ok:true,data:{file_version:3,object_id:file.object_id}})
 expect(await f.request(owner,'docFileVersionRestore',request,cas)).toEqual(restored)
 assertLarkApiData('docFileVersionRestore','Historical bytes re-referenced exactly once in an additional immutable revision',await versions(),
   [...expected,{public_id:restored.data.id,file_version:3,stored_object_id:file.pk}])
 expect(await db.admin`SELECT row_version,current_file_version FROM feishu_admin.doc_resource WHERE id=${id}`).toEqual([{row_version:'4',current_file_version:3}])
},45000)


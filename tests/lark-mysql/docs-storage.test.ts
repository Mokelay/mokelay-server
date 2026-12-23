import {randomUUID} from 'node:crypto'
import {expect,it} from 'vitest'
import {docsFixture} from '../helpers/docs-fixture'
import {assertLarkApiData} from '../helpers/lark-evidence'
const f=docsFixture(['docStorageGet'])
it('TC-DOC-QUOTA-02 · total Docs quota held and used bytes, personal restriction and revoked global grant',async()=>{
 const {db,owner,editor,resource_id}=await f.seed(),t=owner.t
 const [s]=await db.admin`INSERT INTO feishu_admin.scope_set(tenant_id,name,base_mode) VALUES(${t},'Storage team','all') RETURNING id`
 const [r]=await db.admin`INSERT INTO feishu_admin.quota_rule(tenant_id,scope_id,quota_code,period,limit_value,priority)
   VALUES(${t},${s!.id},'docs.bytes','total',1000,1) RETURNING id`
 const [role]=await db.admin`INSERT INTO feishu_admin.admin_role(tenant_id,code,name) VALUES(${t},${randomUUID()},'Storage') RETURNING id`
 await db.admin`INSERT INTO feishu_admin.admin_role_grant(tenant_id,role_id,permission_id,scope_id)
   SELECT ${t},${role!.id},id,${s!.id} FROM feishu_admin.permission WHERE code='docs.storage.read'`
 await db.admin`INSERT INTO feishu_admin.admin_assignment(tenant_id,role_id,member_id) VALUES(${t},${role!.id},${owner.m})`
 for(const [actor,amount,held] of [[owner,20,false],[editor,30,false],[editor,40,true]] as const){
   const [resource]=await db.admin`INSERT INTO feishu_admin.managed_resource(tenant_id,kind,external_key,title,owner_member_id,status)
    VALUES(${t},'file',${randomUUID()},'Storage',${actor.m},'active') RETURNING id`
   const [file]=await db.admin`INSERT INTO feishu_admin.stored_object(tenant_id,resource_id,provider,bucket,object_key,sha256,content_type,original_name,size_bytes,object_state,scan_state,expires_at)
     VALUES(${t},${resource!.id},'s3','private-files',${randomUUID()},${'b'.repeat(64)},'text/plain','quota.txt',${held?0:amount},'ready','clean',now()+interval '1 day') RETURNING id`
   await db.admin`INSERT INTO feishu_admin.file_upload(tenant_id,stored_object_id,uploader_tenant_id,uploader_member_id,purpose,target_public_id,expected_sha256,expected_bytes,idempotency_key,request_hash,state,expires_at)
     VALUES(${t},${file!.id},${t},${actor.m},'docs',${resource_id},${'b'.repeat(64)},${amount},${randomUUID()},${'b'.repeat(64)},'ready',now()+interval '1 day')`
   if(held)await db.admin`INSERT INTO feishu_admin.quota_reservation(tenant_id,quota_rule_id,stored_object_id,quota_code_snapshot,period_snapshot,member_id,idempotency_key,window_start,quantity,status,expires_at)
    VALUES(${t},${r!.id},${file!.id},'docs.bytes','total',${actor.m},${randomUUID()},now(),${amount},'held',now()+interval '1 day')`
 }
 const own=await f.request(editor,'docStorageGet')
 expect(own,own.error?.code).toMatchObject({ok:true,data:{used_bytes:30,reserved_bytes:40,quota_bytes:1000,trash_included:true}})
 const total=await f.request(owner,'docStorageGet')
 expect(total,total.error?.code).toMatchObject({ok:true,data:{used_bytes:50,reserved_bytes:40,quota_bytes:1000,trash_included:true}})
 const [verification]=await db.admin`SELECT q.limit_value,sum(r.quantity) AS reserved,(SELECT sum(o.size_bytes) FROM feishu_admin.stored_object o WHERE o.tenant_id=${t}) AS used
   FROM feishu_admin.quota_rule q JOIN feishu_admin.quota_reservation r ON r.quota_rule_id=q.id WHERE q.id=${r!.id} GROUP BY q.limit_value`
 assertLarkApiData('docStorageGet','Tenant summary reconciles physical Files objects and active reservations',
   [total.data.used_bytes,total.data.reserved_bytes,total.data.quota_bytes],[Number(verification!.used),Number(verification!.reserved),Number(verification!.limit_value)])
 await db.admin`UPDATE feishu_admin.admin_assignment SET revoked_at=now() WHERE tenant_id=${t} AND member_id=${owner.m}`
 expect(await f.request(owner,'docStorageGet')).toMatchObject({ok:true,data:{used_bytes:20,reserved_bytes:0}})
},45000)

it('TC-DOC-QUOTA-01 · no matching rule keeps personal and tenant byte meters scoped',async()=>{
 const {db,owner,editor,resource_id}=await f.seed(),t=owner.t
 const [scope]=await db.admin`INSERT INTO feishu_admin.scope_set(tenant_id,name,base_mode)
   VALUES(${t},'No quota','all') RETURNING id`
 const [role]=await db.admin`INSERT INTO feishu_admin.admin_role(tenant_id,code,name)
   VALUES(${t},${randomUUID()},'Storage') RETURNING id`
 await db.admin`INSERT INTO feishu_admin.admin_role_grant(tenant_id,role_id,permission_id,scope_id)
   SELECT ${t},${role!.id},id,${scope!.id} FROM feishu_admin.permission WHERE code='docs.storage.read'`
 await db.admin`INSERT INTO feishu_admin.admin_assignment(tenant_id,role_id,member_id)
   VALUES(${t},${role!.id},${owner.m})`
 for(const [actor,size] of [[owner,12],[editor,19]] as const){
   const [resource]=await db.admin`INSERT INTO feishu_admin.managed_resource(tenant_id,kind,external_key,title,owner_member_id,status)
     VALUES(${t},'file',${randomUUID()},'Document',${actor.m},'active') RETURNING id`
   const [file]=await db.admin`INSERT INTO feishu_admin.stored_object(tenant_id,resource_id,provider,bucket,object_key,sha256,content_type,original_name,size_bytes,object_state,scan_state,expires_at)
     VALUES(${t},${resource!.id},'s3','private-files',${randomUUID()},${'c'.repeat(64)},'text/plain','document.txt',${size},'ready','clean',now()+interval '1 day') RETURNING id`
   await db.admin`INSERT INTO feishu_admin.file_upload(tenant_id,stored_object_id,uploader_tenant_id,uploader_member_id,purpose,target_public_id,expected_sha256,expected_bytes,idempotency_key,request_hash,state,expires_at)
     VALUES(${t},${file!.id},${t},${actor.m},'docs',${resource_id},${'c'.repeat(64)},${size},${randomUUID()},${'c'.repeat(64)},'ready',now()+interval '1 day')`
 }
 const member=await f.request(editor,'docStorageGet'),global=await f.request(owner,'docStorageGet')
 expect(member,member.error?.code).toMatchObject({ok:true,data:{used_bytes:19,reserved_bytes:0,quota_bytes:0,trash_included:true}})
 expect(global,global.error?.code).toMatchObject({ok:true,data:{used_bytes:31,reserved_bytes:0,quota_bytes:0,trash_included:true}})
 const [meter]=await db.admin`SELECT SUM(o.size_bytes) AS total,
   SUM(CASE WHEN m.owner_member_id=${editor.m} THEN o.size_bytes ELSE 0 END) AS personal,
   (SELECT COUNT(*) FROM feishu_admin.quota_rule WHERE tenant_id=${t}) AS rules
   FROM feishu_admin.stored_object o JOIN feishu_admin.managed_resource m ON m.id=o.resource_id WHERE o.tenant_id=${t}`
 assertLarkApiData('docStorageGet','Both byte meters match Files without inventing a quota rule',
   [member.data.used_bytes,global.data.used_bytes,0],[Number(meter!.personal),Number(meter!.total),Number(meter!.rules)])
},45000)

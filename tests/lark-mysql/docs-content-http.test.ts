import {randomUUID,createHash} from 'node:crypto'
import {it,expect} from 'vitest'
import * as Y from 'yjs'
import {docsFixture} from '../helpers/docs-fixture'
import {assertLarkApiData} from '../helpers/lark-evidence'

const f=docsFixture(['docContentGet','docSync','docUpdateAppend','docUpdatesGet','docVersionList','docVersionGet','docVersionCreate','docVersionRestore','docEventsGet','docTicketCreate','docFileBind','docFileUnbind'])
const success=(v:any)=>{expect(v,JSON.stringify(v)).toMatchObject({ok:true});return v.data}
const error=(v:any,code:string)=>expect(v,JSON.stringify(v)).toMatchObject({ok:false,error:{code}})
const b64=(data:Uint8Array)=>Buffer.from(data).toString('base64')
function payload(text:string){
  const y=new Y.Doc()
  y.getArray('blocks').push([{id:randomUUID(),type:'paragraph',text}])
  return b64(Y.encodeStateAsUpdate(y))
}

it('docContentGet / docUpdateAppend / docSync commit Yjs snapshot, replay, recovery, reject obsolete epoch',async()=>{
  const {db,editor,viewer,owner,outsider,id,resource_id}=await f.seed()
  const sql=db.admin
  const initial=success(await f.request(viewer,'docContentGet',{resource_id}))
  const [seed]=await sql`SELECT epoch,head_seq,TO_BASE64(state_data) AS state_update,TO_BASE64(state_vector) AS state_vector,render_json AS document
       FROM feishu_admin.doc_content WHERE resource_id=${id}`
  assertLarkApiData('docContentGet','Current Yjs snapshot and exact binary watermarks',
    initial,{...seed,epoch:1,head_seq:0})
  error(await f.request(outsider,'docContentGet',{resource_id}),'RESOURCE_UNAVAILABLE')
  const write={resource_id,epoch:1,update_id:randomUUID(),payload:payload('Hello')}
  error(await f.request(viewer,'docUpdateAppend',write),'FORBIDDEN')
  error(await f.request(editor,'docUpdateAppend',{...write,epoch:2}),'EPOCH_MISMATCH')
  const key=randomUUID()
  const ack=success(await f.request(editor,'docUpdateAppend',write,{key}))
  expect(success(await f.request(editor,'docUpdateAppend',write,{key}))).toEqual(ack)
  expect(success(await f.request(editor,'docUpdateAppend',write))).toEqual(ack)
  error(await f.request(editor,'docUpdateAppend',{...write,payload:payload('retry conflict')}),'IDEMPOTENCY_CONFLICT')
  const stored=await sql`SELECT u.public_id AS request_id,u.payload_hash,u.seq,c.head_seq,c.block_count,c.body_bytes,
     JSON_UNQUOTE(JSON_EXTRACT(c.render_json,'$.blocks[0].text')) AS body,e.event_type
     FROM feishu_admin.doc_update u JOIN feishu_admin.doc_content c ON c.resource_id=u.resource_id AND c.epoch=u.epoch
     JOIN feishu_admin.doc_event e ON e.resource_id=u.resource_id WHERE u.resource_id=${id} AND u.actor_member_id=${editor.m}`
  assertLarkApiData('docUpdateAppend','Single append commits increment, event, payload SHA256 and canonical projection',
    stored.map(r=>({...r,body_bytes:Number(r.body_bytes)})),
    [{request_id:ack.request_id,payload_hash:createHash('sha256').update(Buffer.from(write.payload,'base64')).digest('hex'),seq:'1',head_seq:'1',block_count:1,
      body_bytes:Buffer.byteLength(JSON.stringify((success(await f.request(owner,'docContentGet',{resource_id}))).document)),body:'Hello',event_type:'content'}])
  expect(ack).toMatchObject({update_id:write.update_id,persisted:true,epoch:1,seq:1})
  const full=success(await f.request(owner,'docSync',{resource_id,epoch:2}))
  expect(full.reset_required).toBe(true)
  const diff=success(await f.request(owner,'docSync',{resource_id,epoch:1,state_vector:full.content.state_vector,last_seq:1}))
  const [{head}]=await sql`SELECT event_head AS head FROM feishu_admin.doc_policy WHERE tenant_id=${owner.t}`
  assertLarkApiData('docSync','Same vector produces empty diff at the committed tenant watermark',
    {id:diff.resource.id,state_update:diff.content.state_update,head:diff.watermark,reset:diff.reset_required},
    {id:resource_id,state_update:'AAA=',head:Number(head),reset:false})
},45000)

it('docVersions and docUpdatesGet / authorized immutable history, retained deltas, restore saves backup and advances epoch',async()=>{
 const {db,id,resource_id,editor,viewer,owner}=await f.seed(),sql=db.admin
 const append=async(text:string)=>success(await f.request(editor,'docUpdateAppend',{resource_id,payload:payload(text),epoch:1,update_id:randomUUID()}))
 await append('first')
 const key=randomUUID()
 const freeze=()=>f.request(editor,'docVersionCreate',{resource_id,name:'First'},{key})
 const named=success(await freeze())
 expect(success(await freeze())).toEqual(named)
 const [v]=await sql`SELECT v.public_id,v.epoch,v.seq,v.name,m.public_id AS actor_id,TO_BASE64(v.state_data) AS state
   FROM feishu_admin.doc_version v JOIN feishu_admin.member m ON v.actor_member_id=m.id
   WHERE v.public_id=${named.id} AND v.resource_id=${id} AND v.reason='manual'`
 assertLarkApiData('docVersionCreate','Named immutable state anchored to the editor',
   {...v,state:!!v?.state},{public_id:named.id,epoch:'1',seq:'1',name:'First',actor_id:named.actor_id,state:true})
 await append('second')
 const list=success(await f.request(editor,'docVersionList',{resource_id,limit:1}))
 assertLarkApiData('docVersionList','Ordered metadata across version page',list.items[0],named)
 error(await f.request(viewer,'docVersionList',{resource_id}),'FORBIDDEN')
 const source={resource_id,version_id:named.id}
 const old=success(await f.request(editor,'docVersionGet',source))
 assertLarkApiData('docVersionGet','Historical snapshot stays at the first edit after new content',
    {state_update:old.state_update,epoch:old.epoch,head:old.head_seq},{state_update:String(v!.state).replace(/\s/g,''),epoch:1,head:1})
 error(await f.request(viewer,'docVersionGet',source),'FORBIDDEN')
 const query={resource_id,after_seq:0,epoch:1,limit:1}
 const first=success(await f.request(viewer,'docUpdatesGet',query))
 const next=success(await f.request(viewer,'docUpdatesGet',{...query,cursor:first.next_cursor}))
 const log=await sql`SELECT update_id,seq,TO_BASE64(payload) AS payload FROM feishu_admin.doc_update WHERE resource_id=${id} ORDER BY seq`
 assertLarkApiData('docUpdatesGet','Signed keyset cursor and exact persisted payloads',
   [...first.items,...next.items].map(({update_id,seq,payload})=>({update_id,seq,payload})),
   log.map(r=>({...r,seq:Number(r.seq),payload:String(r.payload).replace(/\s/g,'')})))
 const [r]=await sql`SELECT row_version FROM feishu_admin.doc_resource WHERE id=${id}`
 const restoreKey=randomUUID()
 const request={...source,confirm:true}
 const restoreOpts={ifMatch:'"'+r!.row_version+'"',key:restoreKey}
 error(await f.request(editor,'docVersionRestore',request,restoreOpts),'FORBIDDEN')
 error(await f.request(owner,'docVersionRestore',request,{ifMatch:'"1"'}),'VERSION_CONFLICT')
 const restored=success(await f.request(owner,'docVersionRestore',request,restoreOpts))
 expect(success(await f.request(owner,'docVersionRestore',request,restoreOpts))).toEqual(restored)
 expect(restored.state_update).not.toEqual(old.state_update)
 expect(restored.document).toEqual(old.document)
 const backup=await sql`SELECT c.epoch,c.head_seq,v.epoch AS prior_epoch,v.seq AS prior_seq FROM feishu_admin.doc_content c
    JOIN feishu_admin.doc_version v ON c.resource_id=v.resource_id AND v.reason='pre_restore' WHERE c.resource_id=${id}`
 assertLarkApiData('docVersionRestore','Restoring regenerates clocks, protects prior epoch as independent pre_restore snapshot',
    backup,[{epoch:'2',head_seq:'0',prior_epoch:'1',prior_seq:'2'}])
 error(await f.request(viewer,'docUpdatesGet',query),'EPOCH_MISMATCH')
 error(await f.request(editor,'docUpdateAppend',{resource_id,payload:payload('old'),epoch:1,update_id:randomUUID()}),'EPOCH_MISMATCH')
},55000)

it('docTicketCreate / docEventsGet / replay protected single ticket, authorized durable scan and cursor revocation',async()=>{
 const {db,id,resource_id,editor,viewer,outsider,viewerGrant}=await f.seed(),sql=db.admin
 const key=randomUUID(),issue=()=>f.request(viewer,'docTicketCreate',{resource_id},{key})
 const issued=success(await issue())
 expect(success(await issue())).toEqual(issued)
 expect(issued.websocket_url).toBe(f.base.replace('http:','ws:')+'/api/docs/v1/realtime')
 error(await f.request(outsider,'docTicketCreate',{resource_id}),'RESOURCE_UNAVAILABLE')
 const tickets=await sql`SELECT ticket_hash,epoch,TIMESTAMPDIFF(SECOND,created_at,expires_at) AS ttl,used_at
     FROM feishu_admin.doc_ticket WHERE resource_id=${id} AND member_id=${viewer.m}`
 assertLarkApiData('docTicketCreate','Only opaque ticket digest persisted with a 60-second lease',
    tickets.map(t=>({...t,ttl:Number(t.ttl)})),
    [{epoch:'1',ticket_hash:createHash('sha256').update(issued.ticket).digest('hex'),ttl:60,used_at:null}])
 for(const text of ['one','two']){
   success(await f.request(editor,'docUpdateAppend',{resource_id,payload:payload(text),epoch:1,update_id:randomUUID()}))
 }
 const query={after_seq:0,limit:1}
 const visible=success(await f.request(viewer,'docEventsGet',query))
 expect(visible.has_more).toBe(true)
 const [first]=await sql`SELECT public_id,seq,resource_version FROM feishu_admin.doc_event WHERE resource_id=${id} ORDER BY seq LIMIT 1`
 assertLarkApiData('docEventsGet','Authorized page uses durable sequence, public resource ID and content head only',
    visible.items,[{id:first!.public_id,seq:Number(first!.seq),resource_id,type:'content',epoch:1,content_seq:1,version:Number(first!.resource_version)}])
 await sql`DELETE FROM feishu_admin.doc_acl WHERE id=${viewerGrant.id}`
 const hidden=success(await f.request(viewer,'docEventsGet',{...query,cursor:visible.next_cursor}))
 expect(hidden.items).toEqual([])
 expect(hidden.next_cursor).toBeTruthy()
 expect(hidden.next_cursor).not.toEqual(visible.next_cursor)
 error(await issue(),'RESOURCE_UNAVAILABLE')
},45000)

it('TC-DOC-VERSION / frozen attachment owns an independent active Files reference and invalid append rolls back',async()=>{
 const {owner,id,resource_id,db}=await f.seed(),sql=db.admin
 const object_id=randomUUID(),hash='a'.repeat(64)
 const [file]=await sql`INSERT INTO feishu_admin.managed_resource(tenant_id,kind,external_key,title,owner_member_id,status)
   VALUES(${owner.t},'file',${randomUUID()},'Version attachment',${owner.m},'active') RETURNING id`
 const [object]=await sql`INSERT INTO feishu_admin.stored_object(tenant_id,resource_id,public_id,provider,bucket,object_key,version_key,sha256,content_type,original_name,size_bytes,object_state,scan_state,expires_at)
   VALUES(${owner.t},${file!.id},${object_id},'s3','private-files',${randomUUID()},${randomUUID()},${hash},'text/plain','pin.txt',1,'ready','clean',now()+interval '1 day') RETURNING id`
 await sql`INSERT INTO feishu_admin.file_upload(tenant_id,stored_object_id,uploader_tenant_id,uploader_member_id,purpose,target_public_id,expected_sha256,expected_bytes,idempotency_key,request_hash,state,expires_at)
    VALUES(${owner.t},${object!.id},${owner.t},${owner.m},'docs',${resource_id},${hash},1,${randomUUID()},${hash},'ready',now()+interval '1 day')`
 const bind=success(await f.request(owner,'docFileBind',{resource_id,object_id,usage:'attachment'}))
 const put=(binding_id:string)=>{
   const d=new Y.Doc()
   d.getArray('blocks').push([{type:'file',id:randomUUID(),binding_id}])
   return f.request(owner,'docUpdateAppend',{resource_id,epoch:1,update_id:randomUUID(),payload:b64(Y.encodeStateAsUpdate(d))})
 }
 error(await put(randomUUID()),'CONTENT_INVALID')
 expect(success(await put(bind.id)).seq).toBe(1)
 const version=success(await f.request(owner,'docVersionCreate',{resource_id,name:'v1'}))
 const pins=await sql`SELECT b.public_id,v.public_id AS version_id,r.stored_object_id FROM feishu_admin.doc_file_binding b
   JOIN feishu_admin.doc_version v ON v.id=b.version_id JOIN feishu_admin.file_reference r ON r.binding_public_id=b.public_id
   WHERE b.resource_id=${id} AND b.usage='version' AND b.removed_at IS NULL AND r.removed_at IS NULL`
 expect(pins).toHaveLength(1)
 expect(pins[0]).toMatchObject({version_id:version.id,stored_object_id:String(object!.id)})
 expect(pins[0]!.public_id).not.toBe(bind.id)
 error(await f.request(owner,'docFileUnbind',{resource_id,binding_id:bind.id},{ifMatch:'"1"'}),'REFERENCE_IN_USE')
},45000)

it('TC-DOC-COLLAB / concurrent writers serialize sequences and discard invalid CRDT candidates',async()=>{
 const {db,id,resource_id,owner,editor}=await f.seed(),sql=db.admin
 const write=(text:string)=>({resource_id,epoch:1,update_id:randomUUID(),payload:payload(text)})
 const cmds=[write('one'),write('two'),write('three')]
 const responses=await Promise.all(cmds.map((item,n)=>f.request(n===1?editor:owner,'docUpdateAppend',item)))
 const replies=responses.map(success)
 expect(replies.map(a=>a.seq).sort()).toEqual([1,2,3])
 const untouched=success(await f.request(owner,'docContentGet',{resource_id}))
 const unsafe=write('<script>blocked</script>')
 const denied=await f.request(editor,'docUpdateAppend',unsafe)
 expect(denied).toMatchObject({ok:false,error:{code:'CONTENT_INVALID'}})
 expect(success(await f.request(owner,'docContentGet',{resource_id}))).toEqual(untouched)
 const order=await sql`SELECT u.update_id,u.seq,e.seq AS event_seq FROM feishu_admin.doc_update u JOIN feishu_admin.doc_event e ON e.resource_id=u.resource_id
   AND JSON_UNQUOTE(JSON_EXTRACT(e.payload,'$.update_id'))=u.update_id WHERE u.resource_id=${id} ORDER BY u.seq`
 assertLarkApiData('docUpdateAppend','Concurrent accepted deltas and tenant event sequence match actual commits. Invalid draft is absent',
   order,replies.sort((a,b)=>a.seq-b.seq).map(v=>({update_id:v.update_id,seq:String(v.seq),event_seq:String(v.seq)})))
},45000)

it('TC-DOC-MENTION / only a live authorized contact can become a new mention, replay does not emit duplicates',async()=>{
 const {db,owner,editor,outsider,resource_id,id}=await f.seed(),sql=db.admin
 async function put(target:typeof owner){
   const d=new Y.Doc()
   d.getArray('blocks').push([{type:'mention',id:randomUUID(),target_id:(await f.identity(target)).member_id}])
   return f.request(owner,'docUpdateAppend',{resource_id,epoch:1,update_id:randomUUID(),payload:b64(Y.encodeStateAsUpdate(d))})
 }
 error(await put(outsider),'FORBIDDEN')
 expect(success(await put(editor)).seq).toBe(1)
 success(await f.request(owner,'docUpdateAppend',{resource_id,epoch:1,update_id:randomUUID(),payload:payload('after mention')}))
 const rows=await sql`SELECT seq,JSON_UNQUOTE(JSON_EXTRACT(payload,'$.mention_ids[0]')) AS target FROM feishu_admin.doc_event
    WHERE resource_id=${id} AND event_type='content' ORDER BY seq`
 expect(rows).toEqual([{seq:'1',target:(await f.identity(editor)).member_id},{seq:'2',target:null}])
},45000)

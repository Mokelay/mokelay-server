import {randomUUID} from 'node:crypto'
import {expect,it} from 'vitest'
import {docsFixture} from '../helpers/docs-fixture'
import {assertLarkApiData,recordLarkEvidence} from '../helpers/lark-evidence'
import {DslWorker} from '../../server/utils/lark/worker'
import {MysqlWorkerDatabase} from '../../server/utils/lark/mysql-worker-database'

const f=docsFixture(['docRename','docNotificationRead','docNotificationList','docSearch'],{jobs:['jobs/docs.search.json','jobs/docs.notify.json']})
async function project(){
 const sql=await MysqlWorkerDatabase.open(f.database.workerUrl),events:any[]=[]
 const worker=new DslWorker(sql,'docs-index',()=>f.app.snapshot(),f.app.runtime,e=>{events.push(e);recordLarkEvidence('worker',e)})
 try{
  for(let i=0;i<50&&await worker.runOnce();i++){
    const event=events.at(-1)
    if(['docs.notify','docs.search'].includes(event?.kind))expect(event,JSON.stringify(event)).toMatchObject({event:'completed'})
  }
  expect(events.filter(e=>e.event==='completed').map(e=>e.kind)).toEqual(expect.arrayContaining(['docs.notify','docs.search']))
 }finally{await worker.stop();await sql.end()}
}
it('TC-DOC-SEARCH-02/EXTRA-SEARCH-COUNT and TC-DOC-NOTIFY-01/02 · durable index and delivery replay, ACL revocation, recipient-only read',async()=>{
 const {db,owner,editor,viewer,viewerGrant,outsider,id,resource_id,title}=await f.seed(),tenant=owner.t
 const member=(await f.identity(editor)).member_id,mention=(await f.identity(viewer)).member_id
 const event_id=randomUUID(),payload={event_id,resource_id:id,seq:'1'}
 const body='内部计划与中文关键词 🎁'
 const ast={schema_version:1,blocks:[{id:randomUUID(),type:'paragraph',text:body}]}
 await db.admin`UPDATE feishu_admin.doc_content SET render_json=${JSON.stringify(ast)},head_seq=1,block_count=1 WHERE resource_id=${id}`
 const event=await db.admin`INSERT INTO feishu_admin.doc_event(tenant_id,resource_id,public_id,seq,event_type,resource_version,payload,actor_member_id)
  VALUES(${tenant},${id},${event_id},1,'comment',1,${JSON.stringify({mention_ids:[member,member,mention]})},${owner.m}) RETURNING id`
 await db.admin`INSERT INTO feishu_admin.doc_personal(tenant_id,resource_id,member_id,watching) VALUES(${tenant},${id},${editor.m},true)`
 await db.admin`DELETE FROM feishu_admin.doc_acl WHERE id=${viewerGrant.id}`
 for(const kind of ['docs.notify','docs.search'])await db.admin`INSERT INTO feishu_admin.platform_job(tenant_id,kind,dedupe_key,source_event_id,payload,max_attempts)
   VALUES(${tenant},${kind},${kind+':'+event_id+':1'},${event_id},${JSON.stringify(payload)},5)`
 await project()
 expect(await db.admin`SELECT j.kind,j.state FROM feishu_admin.platform_job j JOIN feishu_admin.platform_consumer_receipt r
 ON r.consumer=j.kind AND r.source_event_id LIKE CONCAT(j.public_id,':%') WHERE j.source_event_id=${event_id} ORDER BY j.kind`).toEqual([{kind:'docs.notify',state:'succeeded'},{kind:'docs.search',state:'succeeded'}])
 const command={q:' 中文关键 ',limit:3}
 const hit=await f.request(editor,'docSearch',command)
 expect(hit,hit.error?.code).toMatchObject({ok:true,data:{items:[{resource:{id:resource_id,title},snippet:body}],next_cursor:null,has_more:false}})
 assertLarkApiData('docSearch','Authoritative epoch, sequence and text match the freshly indexed Chinese body',
    await db.admin`SELECT s.title,s.epoch,s.seq,s.body_text FROM feishu_admin.doc_search s JOIN feishu_admin.doc_content c ON c.resource_id=s.resource_id AND s.epoch=c.epoch AND s.seq=c.head_seq WHERE s.resource_id=${id}`,
    [{title,epoch:'1',seq:'1',body_text:body}])
 const hidden=await f.request(viewer,'docSearch',command)
 expect(hidden).toEqual(await f.request(viewer,'docSearch',{q:'不存在的搜索词'}))
 expect(hidden.data).toEqual({items:[],next_cursor:null,has_more:false})
 expect(await f.request(editor,'docSearch',{q:'%'})).toMatchObject({ok:true,data:{items:[]}})
 expect(await f.request(editor,'docSearch',{q:'  '})).toMatchObject({ok:false,error:{code:'VALIDATION'}})
 await db.admin`UPDATE feishu_admin.doc_content SET head_seq=2 WHERE resource_id=${id}`
 expect(await f.request(editor,'docSearch',command)).toMatchObject({ok:true,data:{items:[]}})
 const feed=await f.request(editor,'docNotificationList')
 expect(feed,feed.error?.code).toMatchObject({ok:true,data:{items:[{resource_id,read:false,summary:title,event_type:'comment'}],has_more:false,next_cursor:null}})
 const notification_id=feed.data.items[0].id
 assertLarkApiData('docNotificationList','Exactly one delivery despite duplicate mentions and watching, revoked recipient suppressed',
   await db.admin`SELECT recipient_member_id,state FROM feishu_admin.doc_notification WHERE event_id=${event[0]!.id} ORDER BY recipient_member_id`,
   [{recipient_member_id:editor.m,state:'delivered'},{recipient_member_id:viewer.m,state:'suppressed'}])
 expect(await f.request(viewer,'docNotificationList')).toMatchObject({ok:true,data:{items:[]}})
 const cmd={notification_id},key=randomUUID()
 expect(await f.request(outsider,'docNotificationRead',cmd)).toMatchObject({ok:false,error:{code:'RESOURCE_UNAVAILABLE'}})
 const seen=await f.request(editor,'docNotificationRead',cmd,{key})
 expect(seen).toMatchObject({ok:true,data:{ok:true,version:2}})
 expect(await f.request(editor,'docNotificationRead',cmd,{key})).toEqual(seen)
 expect(await f.request(editor,'docNotificationRead',cmd)).toEqual(seen)
 assertLarkApiData('docNotificationRead','Read timestamp set once, only for the recipient',
   await db.admin`SELECT recipient_member_id,row_version FROM feishu_admin.doc_notification WHERE event_id=${event[0]!.id} AND read_at IS NOT NULL`,
   [{recipient_member_id:editor.m,row_version:'2'}])
 await db.admin`DELETE FROM feishu_admin.doc_acl WHERE resource_id=${id}`
 expect(await f.request(editor,'docNotificationList')).toMatchObject({ok:true,data:{items:[{resource_id,read:true,summary:'资源不可用',event_type:'unavailable'}]}})
},60000)

it('TC-DOC-SEARCH-01 · HTTP rename schedules both jobs with the committed event and fresh search title',async()=>{
 const {owner,db,editor,resource_id,id}=await f.seed()
 const title='同步标题 '+randomUUID(),meta={ifMatch:'"1"',key:randomUUID()}
 await db.admin`INSERT INTO feishu_admin.doc_personal(tenant_id,resource_id,member_id,watching) VALUES(${owner.t},${id},${editor.m},true)`
 const rename=await f.request(owner,'docRename',{title,resource_id},meta)
 expect(rename,rename.error?.code).toMatchObject({ok:true,data:{title,version:2}})
 expect(await f.request(owner,'docRename',{title,resource_id},meta)).toEqual(rename)
 expect(await db.admin`SELECT j.kind,j.state FROM feishu_admin.platform_job j JOIN feishu_admin.doc_event e ON e.public_id=j.source_event_id WHERE e.resource_id=${id} ORDER BY j.kind`)
  .toEqual([{kind:'docs.notify',state:'pending'},{kind:'docs.search',state:'pending'}])
 await project()
 expect(await f.request(editor,'docSearch',{q:title})).toMatchObject({ok:true,data:{items:[{resource:{title,id:resource_id}}]}})
 expect(await f.request(editor,'docNotificationList')).toMatchObject({ok:true,data:{items:[{resource_id,summary:title,read:false}]}})
 assertLarkApiData('docSearch','One durable rename event projected by two distinct completed jobs',
    await db.admin`SELECT j.kind,j.state FROM feishu_admin.platform_job j JOIN feishu_admin.doc_event e ON e.public_id=j.source_event_id WHERE e.resource_id=${id} ORDER BY j.kind`,
    [{kind:'docs.notify',state:'succeeded'},{kind:'docs.search',state:'succeeded'}])
},60000)

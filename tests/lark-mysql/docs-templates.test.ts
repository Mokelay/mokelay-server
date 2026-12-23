import {randomUUID} from 'node:crypto'
import {expect,it} from 'vitest'
import {processorExecutors} from 'mokelay-server-core/utils/processors/index'
import {docsFixture} from '../helpers/docs-fixture'
import {assertLarkApiData} from '../helpers/lark-evidence'

const f=docsFixture(['docTemplateCreate','docTemplateList','docTemplateUse'])
it('TC-DOC-TEMPLATE-01 and EXTRA-TEMPLATE-SOURCE · immutable snapshot, private filter, new Y.Doc, replay and revoked copy rights',async()=>{
 const {db,owner,editor,viewer,editorGrant,resource_id,space_id,id}=await f.seed()
 const block=randomUUID()
 const input={schema_version:1,blocks:[{id:block,type:'paragraph',text:'冻结模板'}, {id:randomUUID(),type:'mention',target_id:randomUUID()}]}
 const source=await processorExecutors.crdt_reset!({value:input,params:[],label:'source'}) as any
 await db.admin`UPDATE feishu_admin.doc_content SET state_data=${Buffer.from(source.state_data,'base64')},state_vector=${Buffer.from(source.state_vector,'base64')},
   render_json=${JSON.stringify(source.render_json)},body_bytes=${source.body_bytes},block_count=2 WHERE resource_id=${id}`
 const form={resource_id,name:'  团队周报  ',visibility:'tenant',category:'周报'},key=randomUUID()
 expect(await f.request(editor,'docTemplateCreate',form)).toMatchObject({ok:false,error:{code:'FORBIDDEN'}})
 const created=await f.request(owner,'docTemplateCreate',form,{key})
 expect(created,created.error?.code).toMatchObject({ok:true,data:{name:'团队周报',visibility:'tenant',category:'周报'}})
 expect(await f.request(owner,'docTemplateCreate',form,{key})).toEqual(created)
 const template_id=created.data.id
 assertLarkApiData('docTemplateCreate','Pinned source content and original public version generated once',
   await db.admin`SELECT t.public_id,v.public_id AS version_id,v.render_json FROM feishu_admin.doc_template t
   JOIN feishu_admin.doc_version v ON v.id=t.version_id AND v.resource_id=t.source_resource_id WHERE t.source_resource_id=${id}`,
   [{public_id:template_id,version_id:created.data.version_id,render_json:input}])
 const privateTemplate=await f.request(owner,'docTemplateCreate',{resource_id,name:'本人模板',visibility:'private'})
 expect(privateTemplate).toMatchObject({ok:true,data:{category:'通用'}})
 const list=await f.request(editor,'docTemplateList')
 expect(list,list.error?.code).toMatchObject({ok:true,data:{items:[created.data],has_more:false,next_cursor:null}})
 expect(await f.request(owner,'docTemplateList',{category:'周报'})).toMatchObject({ok:true,data:{items:[created.data]}})
 assertLarkApiData('docTemplateList','Editor only sees the shared template, private source excluded',
   await db.admin`SELECT public_id FROM feishu_admin.doc_template WHERE visibility='tenant' AND tenant_id=${owner.t}`,
   list.data.items.map((r:any)=>({public_id:r.id})))
 await db.admin`UPDATE feishu_admin.doc_content SET render_json='{"schema_version":1,"blocks":[]}',state_data=${Buffer.from([0,0])},state_vector=${Buffer.from([0])},body_bytes=32,block_count=0 WHERE resource_id=${id}`
 const body={template_id,space_id,title:'独立副本'},opts={key:randomUUID()}
 const used=await f.request(owner,'docTemplateUse',body,opts)
 expect(used,used.error?.code).toMatchObject({ok:true,data:{space_id,title:body.title,kind:'document',version:1}})
 expect(await f.request(owner,'docTemplateUse',body,opts)).toEqual(used)
 const [copy]=await db.admin`SELECT c.render_json,c.block_count,LENGTH(c.state_data) AS bytes,
   (SELECT count(*) FROM feishu_admin.doc_acl acl WHERE acl.resource_id=r.id) AS grant_count
   FROM feishu_admin.doc_resource r JOIN feishu_admin.doc_content c ON c.resource_id=r.id WHERE r.public_id=${used.data.id}`
 const cloned=copy!.render_json as any
 assertLarkApiData('docTemplateUse','Copy retains the frozen paragraph with fresh block identity, no member mentions or inherited source ACL',
    [copy!.block_count,cloned.blocks[0].text,cloned.blocks[0].id!==block,Number(copy!.bytes)>2,Number(copy!.grant_count)],[1,'冻结模板',true,true,0])
 await db.admin`DELETE FROM feishu_admin.doc_acl WHERE id=${editorGrant.id}`
 expect(await f.request(editor,'docTemplateList')).toMatchObject({ok:true,data:{items:[]}})
 expect(await f.request(editor,'docTemplateUse',body)).toMatchObject({ok:false,error:{code:'RESOURCE_UNAVAILABLE'}})
 expect(await f.request(viewer,'docTemplateUse',{...body,template_id:privateTemplate.data.id})).toMatchObject({ok:false,error:{code:'RESOURCE_UNAVAILABLE'}})
 expect(await db.admin`SELECT public_id FROM feishu_admin.doc_resource WHERE tenant_id=${owner.t} AND title=${body.title}`).toEqual([{public_id:used.data.id}])
},60000)

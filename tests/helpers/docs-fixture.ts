import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { beforeAll,vi } from 'vitest'
import type { ApplicationRelease } from 'mokelay-server-core/utils/application-release'
import { larkCandidateRelease } from './lark-candidate-release'
import { realtimeFixture, type RealtimeTestActor } from './messenger-realtime-fixture'
import { auditedFetch, recordTestRelease } from './lark-evidence'
import { observeDocsProducers } from './docs-producers'

export type DocsActor=RealtimeTestActor
type Entry=ApplicationRelease['http'][number]
type CandidateOptions={entries?:ApplicationRelease['http'], extraContracts?:string[], jobs?:string[],internalNames?:string[],realtime?:boolean,links?:boolean}
type Operation={module:string,operationId:string,canonicalOperation:string,reservedDslUuid:string,targetAssetFile:string,target:{method:'GET'|'POST',path:string}}
export const docsErrorMap={
  SESSION_EXPIRED:'SESSION_REVOKED',UNAUTHENTICATED:'SESSION_REVOKED',TENANT_FROZEN:'FORBIDDEN',
  BLOCK_DUPLICATE_RECORD:'VERSION_CONFLICT',PROCESSOR_VALIDATION_FAILED:'VALIDATION',INVALID_ARGUMENT:'VALIDATION',
  REQUEST_INVALID_BODY:'VALIDATION',REQUEST_PARAMETER_MISSING:'VALIDATION',FRAGMENT_PARAMETER_MISSING:'VALIDATION',
}
export async function docsRelease(operationIds:readonly string[],options:CandidateOptions={}) {
  if(process.env.LARK_DOCS_RELEASE) {
    const readAsset=(path:string)=>readFile('server/assets/lark/'+path,'utf8')
    const bytes=await readAsset('manifest.json')
    const manifest=JSON.parse(bytes) as ApplicationRelease
    if(manifest.releaseId!==process.env.LARK_DOCS_RELEASE)throw new Error('Docs release ID mismatch')
    recordTestRelease(manifest.releaseId,createHash('sha256').update(bytes).digest('hex'))
    return {manifest,readAsset}
  }
  const path=resolve(process.env.LARK_SPEC_ROOT??'../../../mokelay-lark-workspace','design/platform/dsl/operation-manifest.json')
  const {operations}=JSON.parse(await readFile(path,'utf8')) as {operations:Operation[]}
  const paths:Record<string,string>={}
  const entries:ApplicationRelease['http']=operationIds.map(operationId=>{
    const op=operations.find(x=>x.module==='docs'&&x.operationId===operationId)
    if(!op)throw new Error('Unknown Docs operation '+operationId)
    const uuid=op.reservedDslUuid
    paths[uuid]=op.targetAssetFile.replace(/^server\/assets\/lark\//,'')
    const [method,original]=op.canonicalOperation.split(' ')
    return options.entries?.find(x=>x.uuid===uuid)??{uuid,module:'docs',...op.target,transport:'json',credentialKinds:['cookie'],
      auth:'session',errorMap:docsErrorMap,origin:{method:method as Entry['origin']['method'],path:original!,operationId}}
  })
  for(const entry of options.entries??[])if(!entries.some(e=>e.uuid===entry.uuid))entries.push(entry)
  return larkCandidateRelease(entries,paths,'docs-candidate',options.jobs,options.extraContracts,options.internalNames,
    options.realtime?['ws/docs.json']:[],[...(options.realtime?[{name:'docs.realtime.route',module:'docs',fragmentUuid:'docs__socket_route'}]:[]),
       ...(options.links?[{name:'docs.link.route',module:'docs',fragmentUuid:'docs__link_route'}]:[])])
}
export function docsFixture(operationIds:readonly string[],options:CandidateOptions={}) {
  beforeAll(()=>{vi.stubEnv('LARK_DOCS_CURSOR_KEY_B64',randomBytes(32).toString('base64'))})
  const f=realtimeFixture(false,false,()=>docsRelease(operationIds,options))
  const observe=observeDocsProducers(f)
  const request=async(actor:DocsActor,operationId:string,body:Record<string,unknown>={},requestOptions:{
    key?:string,ifMatch?:string,headers?:Record<string,string>}={})=>{
    const e=f.release.manifest.http.find(x=>x.module==='docs'&&x.origin.operationId===operationId)
    if(!e)throw new Error('Missing Docs candidate '+operationId)
    const url=new URL(e.path,f.base)
    const headers:Record<string,string>={...actor.cookie}
    if(e.method==='GET'){
      for(const [k,v] of Object.entries(body))if(v!==undefined)url.searchParams.set(k,String(v))
    }else{
      headers['Content-Type']='application/json'
      if (!['docMovePreview','docSync','docLinkExchange'].includes(operationId) || requestOptions.key) headers['Idempotency-Key']=requestOptions.key??randomUUID()
      if (requestOptions.ifMatch!==undefined)headers['If-Match']=requestOptions.ifMatch
    }
    const res=await auditedFetch(url,{method:e.method,headers:{...headers,...requestOptions.headers},
      ...(e.method==='GET'?{}:{body:JSON.stringify(body)})})
    if(res.status!==200)throw new Error('Expected Mokelay JSON wrapper for '+operationId+' status='+res.status)
    const result=await res.json()
    if(result.ok)observe?.(operationId,body,result.data)
    return result
  }

  async function identity(actor:DocsActor){
    const [row]=await f.database.admin`SELECT m.public_id AS member_id,t.public_id AS tenant_id
      FROM feishu_admin.member m JOIN feishu_admin.tenant t ON t.id=m.tenant_id WHERE m.id=${actor.m} AND t.id=${actor.t}`
    return {member_id:String(row!.member_id),tenant_id:String(row!.tenant_id)}
  }
  async function resource(owner:DocsActor,opts:{kind?:'document'|'folder'|'file',spaceId?:string,parent?:string,title?:string,content?:boolean}={}){
    const db=f.database,kind=opts.kind??'document',title=opts.title??'Private document',publicId=randomUUID()
    await db.admin`INSERT INTO feishu_admin.doc_policy(tenant_id) VALUES(${owner.t}) ON CONFLICT(tenant_id) DO NOTHING`
    const [space]=opts.spaceId?await db.admin`SELECT id,public_id FROM feishu_admin.doc_space WHERE tenant_id=${owner.t} AND id=${opts.spaceId}`
      :await db.admin`INSERT INTO feishu_admin.doc_space(tenant_id,kind,name,owner_member_id) VALUES(${owner.t},'shared','Docs test',${owner.m}) RETURNING id,public_id`
    const spaceId=String(space!.id),spacePublicId=String(space!.public_id)
    const [managed]=await db.admin`INSERT INTO feishu_admin.managed_resource(tenant_id,kind,external_key,title,owner_member_id)
      VALUES(${owner.t},'doc',${'docs:'+publicId},${title},${owner.m}) RETURNING id`
    const [row]=await db.admin`INSERT INTO feishu_admin.doc_resource(public_id,tenant_id,managed_resource_id,space_id,parent_id,kind,title,owner_member_id)
      VALUES(${publicId},${owner.t},${managed!.id},${spaceId},${opts.parent??null},${kind},${title},${owner.m}) RETURNING id`
    const id=String(row!.id)
    // Empty Yjs v1 document and state vector. Nonempty fixtures must use the
    // actual collaboration processor for both update and render projection.
    if(kind==='document'&&opts.content!==false)await db.admin`INSERT INTO feishu_admin.doc_content(tenant_id,resource_id,state_data,state_vector,render_json,body_bytes,block_count)
      VALUES(${owner.t},${id},${Buffer.from([0,0])},${Buffer.from([0])},'{"schema_version":1,"blocks":[]}',32,0)`
    return {owner,kind,id,publicId,resource_id:publicId,spaceId,spacePublicId,space_id:spacePublicId,title,managedId:String(managed!.id)}
  }
  async function grant(doc:{owner:DocsActor;id:string},actor:DocsActor,role:'viewer'|'editor'|'manager'='viewer'){
    if(doc.owner.t!==actor.t)throw new Error('Use explicit contact provenance for an external ACL fixture')
    const user=await identity(actor)
    const [row]=await f.database.admin`INSERT INTO feishu_admin.doc_acl(tenant_id,resource_id,principal_kind,principal_tenant_id,principal_public_id,role)
       VALUES(${doc.owner.t},${doc.id},'member',${actor.t},${user.member_id},${role}) RETURNING id,public_id`
    return {id:String(row!.id),publicId:String(row!.public_id)}
  }
  async function seed(opts:Parameters<typeof resource>[1]={}){
    const owner=await f.actor(),editor=await f.actor(owner.t),viewer=await f.actor(owner.t),outsider=await f.actor(owner.t)
    const doc=await resource(owner,opts)
    const editorGrant=await grant(doc,editor,'editor'),viewerGrant=await grant(doc,viewer)
    return {...doc,editor,viewer,outsider,editorGrant,viewerGrant,db:f.database}
  }
  return Object.assign(f,{request,identity,resource,grant,seed})
}

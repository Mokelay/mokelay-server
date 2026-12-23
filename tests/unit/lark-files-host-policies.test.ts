import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { assertBlockCapability } from 'mokelay-server-core/utils/orchestration-compiler'
import { parseApiJson } from 'mokelay-server-core/utils/orchestration-schema'
import { blockDefinitions } from 'mokelay-server-core/utils/blocks/index'
import { expect, it } from 'vitest'
import { createExecutionContext, type ExecutionContext } from 'mokelay-server-core/utils/execution-context'
import { loadApplicationRelease } from 'mokelay-server-core/utils/application-release'
import { larkCapabilities } from '../../server/utils/lark/application'
import { larkServicePolicy } from '../../server/utils/lark/service-config'
import { larkCandidateRelease } from '../helpers/lark-candidate-release'

const modules=['files','platformjobs','platformadministration','messenger','organization','auth','audit','contacts','docs','calendar','tasks']
const job=(kind:string,phase:'reserve'|'prepare'|'commit',global=false)=>createExecutionContext({entrypoint:'worker',releaseId:'files-host-policy',
  ...(!global?{principal:{tenantId:'1'}}:{}),databaseScope:{worker:true},job:{publicId:'00000000-0000-4000-8000-000000000001',token:'00000000-0000-4000-8000-000000000002',owner:'worker',kind,workerRole:'default',phase,attempt:1}})
it('production Files policies reject mixed Worker/member, wrong entrypoint, maintenance role and bootstrap scopes without ordinary fallback',()=>{
  for(const [kind,phase]of [['files.gc','reserve'],['files.scan','commit'],['files.retention_recheck','commit'],['messenger.media','commit']]as const){
    const context=job(kind,phase)
    expect(larkCapabilities('files',context).blocks.length).toBeGreaterThan(0)
    const invalid:ExecutionContext[]=[
      {...context,entrypoint:'http'},
      {...context,principal:{tenantId:'1',memberId:'2',accountId:'3'}},
      {...context,databaseScope:{worker:true,authFlow:'pre_auth'}},
      {...context,job:{...context.job!,workerRole:'auth_retention'}},
    ]
    for(const value of invalid)for(const module of modules)expect(larkCapabilities(module,value).blocks,kind+'/'+module).toEqual([])
  }
})
it('production global candidate sweep cannot inherit tenant/member scopes or unrelated module writes',()=>{
  const context=job('files.candidate_sweep','commit',true)
  expect(larkCapabilities('platformjobs',context).datasources.Lark!.write).toEqual(['feishu_admin.platform_job'])
  for(const module of modules.filter(m=>m!=='platformjobs'))expect(larkCapabilities(module,context).blocks).toEqual([])
  for(const extra of [{principal:{tenantId:'1'}},{browser:{id:'1',publicId:'00000000-0000-4000-8000-000000000003'}},{databaseScope:{worker:true,authFlow:'pre_auth' as const}}]){
    expect(larkCapabilities('platformjobs',{...context,...extra}).blocks).toEqual([])
  }
})
it('production normal members have no media callback/Worker proof or global physical delete authority',()=>{
  const context=createExecutionContext({entrypoint:'http',principal:{tenantId:'1',memberId:'2',accountId:'3'}})
  expect(larkCapabilities('files',context).blocks).not.toContain('deleteObject')
  expect(larkCapabilities('messenger',context).routingFragments??[]).not.toContain('messenger__media_route')
  expect(larkCapabilities('platformjobs',context).datasources.Lark!.write).not.toContain('feishu_admin.platform_consumer_receipt')
  expect(larkCapabilities('files',context).datasources.Lark!.write).not.toContain('feishu_admin.msg_media_variant')
})
it('production service registration binds media proof to the immutable operation, UUID and JSON transport',()=>{
  const entry={uuid:'a592492e-8091-53c0-b01a-8b7becd693ae',module:'messenger',method:'POST',path:'/api/lark/a592492e-8091-53c0-b01a-8b7becd693ae',auth:'service',transport:'json',servicePolicy:'messenger.media.result',origin:{method:'POST',path:'/internal/media/result',operationId:'mediaResult'}} as const
  expect(larkServicePolicy(entry).binding).toBe('messenger.media.result')
  for(const patch of [{uuid:'other'},{module:'files'},{path:'/api/lark/other'},{auth:'session'},{transport:'protocol'},{origin:{...entry.origin,operationId:'other'}}])expect(()=>larkServicePolicy({...entry,...patch}as any)).toThrow()
})
it('preflights all Files background closures using the actual host composition and registered contracts',async()=>{
  const candidate=await larkCandidateRelease([],{},'files-host-jobs-candidate',['jobs/files.scan.json','jobs/files.gc.json','jobs/files.candidate_sweep.json','jobs/files.retention_recheck.json','jobs/messenger.media.json'])
  const release=await loadApplicationRelease(candidate.manifest,candidate.readAsset,{resolveCapabilities:larkCapabilities,limits:{maxItems:5000,maxSteps:300000,maxDepth:48}})
  expect(release.jobDefinitions().map(j=>j.kind).sort()).toEqual(['files.candidate_sweep','files.gc','files.retention_recheck','files.scan','messenger.media'])
})

it('Core denies PlatformAdministration object writes for session, scan, media, GC and mTLS identities while Files retains its lock',()=>{
  const mtls=(binding:string)=>createExecutionContext({entrypoint:'http',databaseScope:{service:'mtls'},service:{id:'files-policy-test',authentication:'mtls',binding,providers:[]}})
  const contexts:[string,ExecutionContext][]=[
    ['session',createExecutionContext({entrypoint:'http',principal:{tenantId:'1',memberId:'2',accountId:'3'}})],
    ['scan prepare',job('files.scan','prepare')],['scan commit',job('files.scan','commit')],
    ['media reserve',job('messenger.media','reserve')],['media prepare',job('messenger.media','prepare')],['media commit',job('messenger.media','commit')],
    ['gc reserve',job('files.gc','reserve')],['gc commit',job('files.gc','commit')],
    ['scan callback',mtls('files.scan.result')],['media callback',mtls('messenger.media.result')],
  ]
  const api=(module:string)=>parseApiJson(module+'__owner_guard',{schemaVersion:2,module,uuid:module+'__owner_guard',fragment:true,params:[],blocks:[{uuid:'starter',nextBlock:null}],response:{ok:true}})
  for(const[label,context]of contexts){
    const policy=larkCapabilities('platformadministration',context)
    expect(policy.datasources.Lark?.write??[],label).not.toContain('feishu_admin.stored_object')
    for(const name of ['create','update','delete']as const){
      const inputs={datasource:'Lark',table:'feishu_admin.stored_object',fields:{object_state:'purged'},conditions:[{group:false,fieldName:'id',conditionType:'EQ',fieldValue:'1'}]}
      let denied:unknown
      try{assertBlockCapability(api('platformadministration'),name,blockDefinitions[name]!,inputs,{resolveCapabilities:larkCapabilities},context)}catch(error){denied=error}
      expect(denied,label+'/'+name).toMatchObject({data:{code:'RUNTIME_CAPABILITY_DENIED'}})
    }
    // This asserts the owning module grant, not Worker prepare admission.
    // Prepare roots remain read-only and are covered by release preflight.
    if(!label.endsWith('prepare'))expect(()=>assertBlockCapability(api('files'),'read',blockDefinitions.read!,{datasource:'Lark',table:'feishu_admin.stored_object',fields:['id'],lock:'update'},{resolveCapabilities:larkCapabilities},context),label+'/Files lock').not.toThrow()
    if(['session','media commit','gc reserve','gc commit','media callback'].includes(label))expect(policy.modules,label+'/delegation').toContain('files')
  }
})

it('all eight quota object locks delegate to the Files owner without changing predicates, lock order or mutation ownership',async()=>{
  const names=['file_gc_release','file_quota_cancel','file_quota_commit','file_quota_hold','file_quota_release','file_quota_reserve','media_quota_hold','media_quota_reserve']
  for(const name of names){
    const api=JSON.parse(await readFile(resolve('server/assets/lark/apis/fragment/platformadministration__'+name+'.json'),'utf8'))
    const node=api.blocks.find((b:any)=>b.uuid==='object')
    expect(node.functionName,name).toBe('executeFragment')
    expect(node.inputs,name).toEqual({fragmentUuid:'files__quota_object_lock',params:{tenant_id:{template:'{{params.tenant_id}}'},object_id:{template:'{{params.object_id}}'}}})
    expect(node.outputs,name).toEqual(['result'])
    expect(node.nextBlock,name).toBe(name==='file_quota_cancel'?'found':'object_exists')
    for(const block of api.blocks)expect(block.inputs?.table==='feishu_admin.stored_object'&&!!block.inputs?.lock,name).toBe(false)
    expect(JSON.stringify(api),name).not.toContain('blocks.object.outputs.data')
  }
  const owner=JSON.parse(await readFile(resolve('server/assets/lark/apis/fragment/files__quota_object_lock.json'),'utf8'))
  expect(owner.module).toBe('files');expect(owner.fragment).toBe(true)
  expect(owner.transaction).toEqual({datasource:'Lark',isolationLevel:'read committed',retries:0})
  const read=owner.blocks.find((b:any)=>b.uuid==='object')
  expect(read.functionName).toBe('read');expect(read.inputs.lock).toBe('update')
  expect(read.inputs.conditions).toEqual([{group:false,fieldName:'public_id',fieldValue:{template:'{{params.object_id}}'},conditionType:'EQ'},{group:false,fieldName:'tenant_id',fieldValue:{template:'{{params.tenant_id}}'},conditionType:'EQ'}])
  expect(read.inputs.fields).toEqual(['id','resource_id','content_type','object_state','size_bytes','bytes_committed_at'])
  expect(owner.blocks.filter((b:any)=>b.functionName).map((b:any)=>b.functionName)).toEqual(['read'])
})

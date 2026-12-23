import { afterEach, expect, it, vi } from 'vitest'
import { readFile } from 'node:fs/promises'
import { assertBlockCapability, compileExecution } from 'mokelay-server-core/utils/orchestration-compiler'
import { parseApiJson } from 'mokelay-server-core/utils/orchestration-schema'
import { blockDefinitions } from 'mokelay-server-core/utils/blocks/index'
import { processorExecutors } from 'mokelay-server-core/utils/processors/index'
import { augmentMessengerM1Capabilities } from '../../server/utils/lark/messenger-m1-capabilities'
import { createExecutionContext, type ExecutionContext } from 'mokelay-server-core/utils/execution-context'
import { larkCapabilities, resolveLarkCredential } from '../../server/utils/lark/application'
const principal={tenantId:'1',memberId:'2',accountId:'3',sessionId:'4',credentialKind:'cookie' as const}
const ordinary=createExecutionContext({entrypoint:'http',principal})
const jobContext=createExecutionContext({entrypoint:'worker',databaseScope:{worker:true},job:{publicId:'job',kind:'messenger.list_snapshot_gc',owner:'worker',token:'claim',attempt:1,phase:'commit',workerRole:'default'}})
const load=async(uuid:string)=>JSON.parse(await readFile('server/assets/lark/apis/fragment/'+uuid+'.json','utf8'))
afterEach(()=>vi.unstubAllEnvs())
it('the dedicated Messenger cursor key is usable only by an authenticated member session and is independent of organization keys',async()=>{
 vi.stubEnv('LARK_MESSENGER_CURSOR_KEY_B64',Buffer.alloc(32,42).toString('base64'))
 vi.stubEnv('LARK_ORGANIZATION_CURSOR_KEY_B64',Buffer.alloc(32,24).toString('base64'))
 expect(await resolveLarkCredential('lark.messenger.cursor','encrypt','messenger',ordinary)).toEqual(Buffer.alloc(32,42))
 expect(await resolveLarkCredential('lark.messenger.cursor','decrypt','messenger',ordinary)).toEqual(Buffer.alloc(32,42))
 await expect(resolveLarkCredential('lark.messenger.cursor','hmac','messenger',ordinary)).rejects.toMatchObject({data:{code:'RUNTIME_CAPABILITY_DENIED'}})
 await expect(resolveLarkCredential('lark.messenger.cursor','encrypt','organization',ordinary)).rejects.toMatchObject({data:{code:'RUNTIME_CAPABILITY_DENIED'}})
 const invalid:ExecutionContext[]=[
  {...ordinary,entrypoint:'worker'}, {...ordinary,entrypoint:'websocket'}, {...ordinary,principal:undefined},
  {...ordinary,principal:{...principal,sessionId:undefined}}, {...ordinary,principal:{...principal,accountId:undefined}},
  {...ordinary,job:{publicId:'job',kind:'messenger.media',owner:'worker',token:'claim',attempt:1,phase:'commit'}},
  {...ordinary,service:{id:'media',authentication:'mtls',binding:'messenger.media.result',providers:[]}},
  {...ordinary,operator:{id:'operator',policy:'platform.jobs.retry'}}, {...ordinary,protocol:{binding:'files.download'}},
  {...ordinary,databaseScope:{authFlow:'pre_auth'}}, {...ordinary,databaseScope:{worker:true}},
 ]
 for(const context of invalid)await expect(resolveLarkCredential('lark.messenger.cursor','encrypt','messenger',context)).rejects.toMatchObject({data:{code:'RUNTIME_CAPABILITY_DENIED'}})
})
it('production policy resolves snapshot cleanup before ordinary Messenger augmentation and never grants a user cleanup capability',async()=>{
 expect(larkCapabilities('messenger',jobContext).datasources.Lark?.read).toEqual(['feishu_admin.msg_list_snapshot','feishu_admin.msg_list_snapshot_item'])
 expect(larkCapabilities('messenger',jobContext).blocks).not.toContain('create')
 const m1=augmentMessengerM1Capabilities('messenger',{blocks:[],modules:[],datasources:{}},ordinary)
 expect(m1.datasources.Lark?.write).toEqual(expect.arrayContaining(['feishu_admin.msg_list_snapshot','feishu_admin.msg_list_snapshot_item']))
 expect(m1.blocks).not.toContain('delete')

 // Other Messenger commands legitimately delete domain data. Compile the actual
 // scheduled cleanup with the complete host policy, including its lease guard.
 const cleanup=JSON.parse(await readFile('server/assets/lark/jobs/messenger.list_snapshot_gc.json','utf8'))
 expect(cleanup).toMatchObject({kind:jobContext.job!.kind,fragmentUuid:'messenger__list_snapshot_expired_cleanup',trigger:'scan'})
 const compile=async(context:ExecutionContext)=>compileExecution(
  parseApiJson(cleanup.fragmentUuid,await load(cleanup.fragmentUuid)),load,blockDefinitions,new Set(Object.keys(processorExecutors)),
  {context,limits:{maxItems:1000,maxSteps:10000,maxDepth:48},resolveCapabilities:larkCapabilities,loadApiJson:load},context)
 const plan=await compile(jobContext)
 expect(plan.apis.has(cleanup.fragmentUuid)).toBe(true)
 expect(plan.apis.has('platformjobs__messenger_snapshot_gc_frame')).toBe(true)
 expect(plan.apis.has('messenger__snapshot_gc_delete_items')).toBe(true)
 // The ordinary context does not register the worker-only lease error.
 expect(larkCapabilities('platformjobs',ordinary).errors ?? {}).not.toHaveProperty('LIST_SNAPSHOT_GC_INVALID')
 await expect(compile(ordinary)).rejects.toMatchObject({data:{code:'API_JSON_INVALID_SCHEMA'}})
 expect(larkCapabilities('messenger',{...jobContext,principal})).toEqual({blocks:[],modules:[],datasources:{}})
})

async function writePermission(uuid:string, action:'delete'|'create', table:string) {
 const api=parseApiJson(uuid,await load(uuid))
 const block=api.blocks.find(item=>'functionName' in item && item.functionName===action && item.inputs.table===table)
 if (!block || !('inputs' in block)) throw new Error('Missing '+action+' block for '+table)
 return (context:ExecutionContext,name:string=action) =>
  assertBlockCapability(api,name,blockDefinitions[name]!,block.inputs,{resolveCapabilities:larkCapabilities},context)
}

for (const [table,creator,cleanup] of [
 ['feishu_admin.msg_list_snapshot','messenger__list_snapshot_create','messenger__snapshot_gc_header'],
 ['feishu_admin.msg_list_snapshot_item','messenger__snapshot_insert_batch','messenger__snapshot_gc_delete_items'],
] as const) it('ordinary sessions can create but cannot modify or remove rows in '+table,async()=>{
 const insert=await writePermission(creator,'create',table)
 const remove=await writePermission(cleanup,'delete',table)
 expect(()=>insert(ordinary)).not.toThrow()
 expect(()=>remove(jobContext)).not.toThrow()
 for (const action of ['delete','update','upsert']) {
  expect(()=>remove(ordinary,action)).toThrow(expect.objectContaining({data:expect.objectContaining({code:'RUNTIME_CAPABILITY_DENIED'})}))
 }
})

it('ordinary pin removal keeps its existing table permission',async()=>{
 const remove=await writePermission('messenger__pin_delete','delete','feishu_admin.msg_pin')
 expect(()=>remove(ordinary)).not.toThrow()
})

import { readFile, readdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import { expect, it } from 'vitest'
import type { CapabilityPolicy } from 'mokelay-server-core/utils/execution-context'
import { createExecutionContext } from 'mokelay-server-core/utils/execution-context'
import { assertBlockCapability, assertWriteScopeCapability, compileExecution } from 'mokelay-server-core/utils/orchestration-compiler'
import { mokelayErrorCodes } from 'mokelay-server-core/utils/mokelay-error'
import { parseApiJson } from 'mokelay-server-core/utils/orchestration-schema'
import { blockDefinitions } from 'mokelay-server-core/utils/blocks/index'
import { processorExecutors } from 'mokelay-server-core/utils/processors/index'
import { larkCapabilities } from '../../server/utils/lark/application'
import { augmentFilesDomainCapabilities } from '../../server/utils/lark/files-domain-capabilities'
import { augmentFilesRuntimeCapabilities } from '../../server/utils/lark/files-runtime-capabilities'
const empty:CapabilityPolicy={blocks:[],modules:[],datasources:{}}
const combined=(module:string)=>augmentFilesRuntimeCapabilities(module,augmentFilesDomainCapabilities(module,larkCapabilities(module)))
function freeze(value:any):any{if(value&&typeof value==='object'){Object.freeze(value);for(const item of Object.values(value))freeze(item)}return value}
it('preserves frozen existing retention/import capabilities and sources, merges exact scope roots, and is idempotent',()=>{
 const base=freeze({
  "blocks": [
    "upsert"
  ],
  "modules": [
    "files",
    "legacy"
  ],
  "errors": {
    "OLD": {
      "statusCode": 409,
      "message": "old"
    }
  },
  "routingFragments": [
    "files__old_route"
  ],
  "datasources": {
    "Lark": {
      "read": [
        "feishu_admin.retention_hold"
      ],
      "write": [
        "feishu_admin.resource_transfer"
      ],
      "functions": [
        "feishu_admin.old_read"
      ],
      "writeFunctions": [
        "feishu_admin.old_write"
      ],
      "rls": false
    },
    "Legacy": {
      "read": [
        "old"
      ],
      "write": []
    }
  },
  "readScopes": {
    "files__upload_subject": {
      "fragments": [
        "old_read"
      ],
      "blocks": [
        "read"
      ],
      "datasources": {
        "Lark": {
          "read": [
            "old_file"
          ]
        }
      }
    }
  },
  "writeScopes": {
    "files__upload_subject": {
      "partition": "tenant",
      "fragments": [
        "old_write"
      ],
      "blocks": [
        "update"
      ],
      "datasources": {
        "Lark": {
          "read": [
            "old_file"
          ],
          "write": [
            "old_file"
          ]
        }
      }
    }
  }
}) as CapabilityPolicy
 const original=JSON.stringify(base),p=augmentFilesRuntimeCapabilities('files',base)
 expect(JSON.stringify(base)).toBe(original);expect(p).not.toBe(base);expect(p.routingFragments).toEqual(base.routingFragments);expect(p.errors!.OLD).toEqual(base.errors!.OLD);expect(p.datasources.Legacy).toEqual({...base.datasources.Legacy,functions:[],writeFunctions:[]});expect(p.datasources.Lark!.rls).toBe(false)
 expect(p.datasources.Lark!.read).toContain('feishu_admin.retention_hold');expect(p.datasources.Lark!.write).toContain('feishu_admin.resource_transfer');expect(p.modules).toContain('legacy');expect(p.readScopes!.files__upload_subject!.fragments).toContain('old_read');expect(p.writeScopes!.files__upload_subject!.partition).toBe('tenant');expect(p.writeScopes!.files__upload_subject!.fragments).toContain('old_write');expect(augmentFilesRuntimeCapabilities('files',p)).toEqual(p)
 expect(augmentFilesRuntimeCapabilities('unrelated',base)).toBe(base)
})
it('adds no ordinary Files cross-module write permission, worker receipt mutation, wildcard or direct credential environment access',()=>{
 const p=augmentFilesRuntimeCapabilities('files',empty)
 expect(p.datasources.Lark!.write).toEqual(['feishu_admin.stored_object','feishu_admin.managed_resource','feishu_admin.file_upload','feishu_admin.file_reference'])
 for(const grant of Object.values({...p.readScopes,...p.writeScopes}))expect(grant.fragments).not.toContain('*')
 expect(p.writeScopes!.files__upload_subject!.fragments).not.toContain('files__upload_write_commit')
 expect(p.writeScopes!.files__upload_subject!.blocks).not.toContain('httpRequest');expect(p.writeScopes!.files__upload_subject!.blocks).not.toContain('putObject')
 expect(augmentFilesRuntimeCapabilities('platformjobs',empty).datasources.Lark!.write).not.toContain('feishu_admin.platform_consumer_receipt')
 expect(p.blocks).not.toContain('env_value');expect(p.datasources.Lark!.functions).toContain('feishu_admin.current_database_time')
})
const definitions=new Map<string,any>()
async function load(directory:string){for(const entry of await readdir(directory,{withFileTypes:true})){const path=resolve(directory,entry.name);if(entry.isDirectory())await load(path);else if(entry.name.endsWith('.json')){const value=JSON.parse(await readFile(path,'utf8'));if(value.uuid)definitions.set(value.uuid,value)}}}
await load(resolve('server/assets/lark/apis'))
for(const filename of ['files_upload_create','files_upload_get','files_upload_cancel','files_upload_complete','files_upload_content','files_object_get','files_object_content','files__retention_create','files__retention_release'])it('preflights complete real Files HTTP dependency closure using production policies: '+filename,async()=>{
 const api=JSON.parse(await readFile(resolve('server/assets/lark/apis',filename.includes('__')?'fragment':'',filename+'.json'),'utf8'))
 const context=createExecutionContext({entrypoint:'http',traceId:'files-production-preflight',principal:{tenantId:'1',memberId:'1',accountId:'1'}})
 const options={context,limits:{maxItems:5000,maxSteps:300000,maxDepth:48},resolveCapabilities:combined,loadApiJson:async(uuid:string)=>{const json=definitions.get(uuid);if(!json)throw Error('Missing '+uuid);for(const block of json.blocks??[]){if(block.functionName==='assert'&&!(mokelayErrorCodes as readonly string[]).includes(block.inputs.code)&&!combined(json.module).errors?.[block.inputs.code])throw Error('Unregistered '+json.module+'/'+uuid+': '+block.inputs.code)}return json}}
 const result=await compileExecution(parseApiJson(api.uuid,api),options.loadApiJson,blockDefinitions,new Set(Object.keys(processorExecutors)),options,context)
 expect(result.apis.has(api.uuid)).toBe(true)
})

it('cross-module scope lists do not let Files bypass owner policy or issue external I/O under database locks',()=>{
 const api=parseApiJson('files__scope_boundary',{schemaVersion:2,module:'files',uuid:'files__scope_boundary',fragment:true,params:[],blocks:[{uuid:'starter',nextBlock:null}],response:{ok:true}})
 const context=createExecutionContext({entrypoint:'internal',principal:{tenantId:'1',memberId:'1'}}),p=combined('files')
 expect(()=>assertBlockCapability(api,'create',blockDefinitions.create!,{datasource:'Lark',table:'feishu_admin.platform_job',fields:{kind:'files.gc'}},{resolveCapabilities:combined},context)).toThrow()
 expect(()=>assertWriteScopeCapability('putObject',blockDefinitions.putObject!,{},p.writeScopes!.files__upload_subject!)).toThrow()
 for(const module of ['auth','organization','contacts','messenger']){
  const base=larkCapabilities(module),result=augmentFilesRuntimeCapabilities(module,base)
  expect(result.blocks).toBe(base.blocks);expect(result.datasources).toBe(base.datasources);expect(result.modules).toBe(base.modules)
 }
})

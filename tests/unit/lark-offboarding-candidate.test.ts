import { readFile, readdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import { expect, it } from 'vitest'
import { compileExecution } from 'mokelay-server-core/utils/orchestration-compiler'
import { parseApiJson } from 'mokelay-server-core/utils/orchestration-schema'
import { blockDefinitions } from 'mokelay-server-core/utils/blocks/index'
import { processorExecutors } from 'mokelay-server-core/utils/processors/index'
import { createExecutionContext } from 'mokelay-server-core/utils/execution-context'
import { createLarkApplication, larkCapabilities } from '../../server/utils/lark/application'
const definitions=new Map<string,any>()
async function load(directory:string){for(const entry of await readdir(directory,{withFileTypes:true})){const path=resolve(directory,entry.name);if(entry.isDirectory())await load(path);else if(entry.name.endsWith('.json')){const value=JSON.parse(await readFile(path,'utf8'));if(value.uuid)definitions.set(value.uuid,value)}}}
const directory=resolve(process.env.LARK_TEST_ASSET_DIR??'server/assets/lark')
await load(resolve(directory,'apis'))
it('validates the complete offboarding release, HTTP bindings, Job contracts and dependency closure',async()=>{const snapshot=await createLarkApplication({readAsset:path=>readFile(resolve(directory,path))}).snapshot();expect(snapshot.jobDefinitions().filter(job=>job.kind.startsWith('organization.offboarding')).map(job=>job.kind).sort()).toEqual(['organization.offboarding','organization.offboarding_peer','organization.offboarding_watch']);expect(snapshot.manifest.http.filter(entry=>['offboardingCreate','offboardingRetry'].includes(entry.origin.operationId))).toHaveLength(2)},60000)
for(const name of ['organization__offboarding_create','organization__offboarding_retry','organization__offboarding_commit','organization__offboarding_watch'])it('preflights full owned offboarding closure: '+name,async()=>{
 const worker=name.endsWith('_commit')||name.endsWith('_watch'),context=createExecutionContext({traceId:'offboarding-preflight',entrypoint:worker?'worker':'http',principal:{tenantId:'1'},...(worker?{databaseScope:{worker:true},job:{kind:name.endsWith('_watch')?'organization.offboarding_watch':'organization.offboarding',publicId:'3ec016c2-ded5-4acb-bcbc-76eb5b8328b9',owner:'preflight',token:'lease',attempt:1,phase:'commit' as const}}:{})})
 const options={context,limits:{maxItems:512,maxSteps:100000,maxDepth:24},resolveCapabilities:larkCapabilities,loadApiJson:async(uuid:string)=>{if(!definitions.has(uuid))throw new Error('Missing '+uuid);return definitions.get(uuid)}}
 const result=await compileExecution(parseApiJson(name,definitions.get(name)),options.loadApiJson,blockDefinitions,new Set(Object.keys(processorExecutors)),options,context).catch(error=>{throw new Error(name+': '+JSON.stringify(error.data),{cause:error})});expect(result.apis.has(name)).toBe(true)
})

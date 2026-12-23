import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { expect,it } from 'vitest'
import { compileExecution } from 'mokelay-server-core/utils/orchestration-compiler'
import { parseApiJson } from 'mokelay-server-core/utils/orchestration-schema'
import { blockDefinitions } from 'mokelay-server-core/utils/blocks/index'
import { processorExecutors } from 'mokelay-server-core/utils/processors/index'
import { mokelayErrorCodes } from 'mokelay-server-core/utils/mokelay-error'
import { createExecutionContext } from 'mokelay-server-core/utils/execution-context'
import { larkCapabilities } from '../../server/utils/lark/application'
const context=createExecutionContext({entrypoint:'http',traceId:'m2-static',principal:{tenantId:'1',memberId:'2',accountId:'3',sessionId:'4'}})
const capabilities=(module:string)=>larkCapabilities(module,context)
const cache=new Map<string,any>()
async function load(uuid:string){if(cache.has(uuid))return cache.get(uuid);const path=resolve('server/assets/lark/apis/fragment',uuid+'.json'),api=JSON.parse(await readFile(path,'utf8'));if(api.uuid!==uuid)throw new Error('Asset identity mismatch '+uuid);cache.set(uuid,api);for(const block of api.blocks??[])if(block.functionName==='assert'&&!(mokelayErrorCodes as readonly string[]).includes(block.inputs.code)&&!capabilities(api.module).errors?.[block.inputs.code])throw new Error('Unregistered '+api.module+'/'+uuid+': '+block.inputs.code);return api}
for(const name of ['message_send','message_list','message_edit','message_recall','message_forward'])it('static M2 complete dependency and capability closure: '+name,async()=>{
 const api=JSON.parse(await readFile(resolve('server/assets/lark/apis/messenger_'+name+'.json'),'utf8'))
 const result=await compileExecution(parseApiJson(api.uuid,api),load,blockDefinitions,new Set(Object.keys(processorExecutors)),{context,limits:{maxItems:5000,maxSteps:300000,maxDepth:48},resolveCapabilities:capabilities,loadApiJson:load},context)
 expect(result.apis.has(api.uuid)).toBe(true)
})

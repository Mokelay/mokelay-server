import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { expect, it } from 'vitest'
import { compileExecution } from 'mokelay-server-core/utils/orchestration-compiler'
import { parseApiJson } from 'mokelay-server-core/utils/orchestration-schema'
import { blockDefinitions } from 'mokelay-server-core/utils/blocks/index'
import { processorExecutors } from 'mokelay-server-core/utils/processors/index'
import { createExecutionContext } from 'mokelay-server-core/utils/execution-context'
import { larkCapabilities } from '../../server/utils/lark/application'
import { isMessengerAttachmentEntry, larkFileProtocolPolicy } from '../../server/utils/lark/file-protocol'
import { attachmentEntries } from '../helpers/messenger-m2-attachments'
const cache = new Map<string, any>()
for (const entry of attachmentEntries) it('M2 strict caller, transport and full release closure ' + entry.origin.operationId, async () => {
  const context = createExecutionContext({entrypoint:'http',traceId:'m2-static',
    principal:{tenantId:'1',memberId:'2',accountId:'3',sessionId:'4'},
    ...(entry.protocolPolicy ? {protocol:{binding:entry.protocolPolicy}} : {})})
  const capabilities = (module:string) => larkCapabilities(module, context)
  async function load(uuid:string) {
    if(cache.has(uuid)) return cache.get(uuid)
    const path=resolve('server/assets/lark/apis/fragment',uuid+'.json')
    const def=JSON.parse(await readFile(path,'utf8'))
    expect(def.uuid).toBe(uuid)
    cache.set(uuid,def)
    return def
  }
  expect(isMessengerAttachmentEntry(entry)).toBe(true)
  for (const invalid of [{...entry,uuid:attachmentEntries.find(other=>other.uuid!==entry.uuid)!.uuid},
    {...entry, module:'files'}, {...entry, path:entry.path+'/'}, {...entry, protocolPolicy:'arbitrary'}]) {
    expect(isMessengerAttachmentEntry(invalid)).toBe(false)
    expect(() => larkFileProtocolPolicy(invalid)).toThrow()
  }
  if(entry.protocolPolicy) expect(larkFileProtocolPolicy(entry).uuid).toBe(entry.uuid)
  const name=entry.origin.operationId.replace(/[A-Z]/g,s=>'_'+s.toLowerCase())
  const api=JSON.parse(await readFile(resolve('server/assets/lark/apis/messenger_'+name+'.json'),'utf8'))
  expect(api.uuid).toBe(entry.uuid)
  expect(api.method).toBe(entry.method)
  for (const [key, suffix] of [['inputSchema','request'],['resultSchema','response']] as const) {
    const path=resolve('server/assets/lark/contracts/messenger/m2-'+name.replaceAll('_','-')+'.'+suffix+'.json')
    expect(api[key]).toEqual(JSON.parse(await readFile(path,'utf8')))
  }
  const result=await compileExecution(parseApiJson(api.uuid,api),load,blockDefinitions,new Set(Object.keys(processorExecutors)),
    { context,limits:{maxItems:5000,maxSteps:300000,maxDepth:48},resolveCapabilities:capabilities,loadApiJson:load },context)
  expect(result.apis.has(api.uuid)).toBe(true)
})

it('digest-only capability cannot become a write, cross actor, cross object or leave the upload protocol', async () => {
  const { randomBytes, createHmac, randomUUID } = await import('node:crypto')
  const { createFileAccessAuthority } = await import('../../server/utils/lark/file-access')
  const { createFileObjectOperations } = await import('../../server/utils/lark/file-storage')
  const authority = createFileAccessAuthority(randomBytes(32))
  const policy = createFileObjectOperations(authority, () => { throw new Error('verification cannot touch storage') })
  const actor = { tenantId:'1',memberId:'2',accountId:'3',sessionId:'4' }
  const base = { entrypoint:'http' as const, releaseId:'candidate', traceId:randomUUID(), principal:actor, protocol:{binding:'files.upload'} }
  const context = createExecutionContext(base), key = 'lark/1/objects/'+randomUUID()
  const subject = { subject:{tenantId:'1',memberId:'2'} }
  const scoped = createExecutionContext({...base,databaseScope:subject})
  const proof = createHmac('sha256',authority.resolveCredential('lark.files.verify','hmac','files',scoped)).update(key).digest('base64url')
  const ref = 'lark.files.verify:1:2:'+proof
  const sink = await policy.resolveObjectWriter(ref,key,'files',context)
  const stream = new ReadableStream<Uint8Array>({start(controller){controller.enqueue(new Uint8Array([1]));controller.close()}})
  await expect(sink.write(stream,{sizeBytes:1,sha256:'0'.repeat(64)},new AbortController().signal)).resolves.toEqual({etag:null,versionKey:null})
  for (const changed of [
    {...base,principal:{...actor,memberId:'42'}}, {...base,traceId:randomUUID()}, {...base,protocol:{binding:'files.download'}},
  ]) await expect(policy.resolveObjectWriter(ref,key,'files',createExecutionContext(changed))).rejects.toThrow()
  await expect(policy.resolveObjectWriter(ref.replace('.verify:','.write:'),key,'files',context)).rejects.toThrow()
  await expect(policy.resolveObjectWriter(ref,'lark/1/objects/'+randomUUID(),'files',context)).rejects.toThrow()
  await expect(policy.resolveObjectWriter(ref,key,'messenger',context)).rejects.toThrow()
})

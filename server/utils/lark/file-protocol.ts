import { docsExportBinding, isDocsExportEntry } from './docs-extras'
import type { H3Event } from 'h3'
import type { ApplicationRelease } from 'mokelay-server-core/utils/application-release'
import type { OrchestrationHandlerOptions } from 'mokelay-server-core/utils/orchestration-schema'
import { assertExecutionActive, type ExecutionContext } from 'mokelay-server-core/utils/execution-context'
import { mokelayError } from 'mokelay-server-core/utils/mokelay-error'
import { requestByteSource, BinaryTransportError } from '../binary-transport'

const bindings = {
 'files.upload': { uuid:'2a348009-3c1e-5526-b1ec-28e4133000b8',operationId:'fileUploadContent',method:'PUT',fields:['upload_id'] },
 'files.download': { uuid:'1889a3c5-83e8-52a6-abea-48022886a100',operationId:'fileObjectContent',method:'GET',fields:['object_id','resource_kind','resource_id'] },
} as const
type Binding = keyof typeof bindings
type Entry = ApplicationRelease['http'][number]
const messengerBindings = {
 'files.upload': { uuid:'5f374f2a-770d-5a62-88ff-c02dbd355838', operationId:'uploadContent', method:'PUT', fields:['upload_id'] },
 'files.download': { uuid:'48db0ffb-80ae-5d2a-851a-c6e2359e8705', operationId:'attachmentGet', method:'GET', fields:['attachment_id'] },
} as const
const messengerJson = [
 { uuid:'48e2fead-9bdf-567c-9abc-323547662859', operationId:'uploadCreate', method:'POST' },
 { uuid:'be552d3c-364b-54d8-b962-b61db0af823a', operationId:'uploadComplete', method:'POST' },
 { uuid:'70da5d69-6ca2-5291-b309-b8e968753f45', operationId:'uploadStatus', method:'GET' },
] as const
const invalid = (): never => { throw new BinaryTransportError('BINARY_REQUEST_INVALID',400) }
export function isLarkFileProtocolPath(path:string) {
 return [...Object.values(bindings), ...Object.values(messengerBindings), docsExportBinding].some(binding=>path==='/api/lark/'+binding.uuid)
}

/** The host may provision the Files transport only for the pinned Messenger
 * façade. DSL still checks both membership and the concrete upload/binding. */
export function isMessengerAttachmentEntry(entry: Entry): boolean {
 const binding = entry.transport === 'protocol' && entry.protocolPolicy && Object.hasOwn(messengerBindings, entry.protocolPolicy)
   ? messengerBindings[entry.protocolPolicy as Binding]
   : entry.transport === 'json' && !entry.protocolPolicy ? messengerJson.find(item => item.uuid === entry.uuid) : undefined
 return !!binding && entry.module === 'messenger' && entry.auth === 'session'
   && entry.uuid === binding.uuid && entry.path === '/api/lark/' + binding.uuid
   && entry.method === binding.method && entry.origin?.operationId === binding.operationId
   && !entry.routing && !entry.servicePolicy && !entry.staffPolicy && !entry.accountContext
   && !!entry.credentialKinds && [...entry.credentialKinds].sort().join(',') === 'bearer,cookie'
}

/** Fixed release bindings select transport only; the ordinary session adapter
 * authenticates the actor and the owning DSL authorizes every current resource. */
export function larkFileProtocolPolicy(entry:ApplicationRelease['http'][number]) {
 if(isDocsExportEntry(entry))return docsExportBinding
 if(entry.transport==='protocol'&&isMessengerAttachmentEntry(entry))return messengerBindings[entry.protocolPolicy as Binding]
 const policy=bindings[entry.protocolPolicy as Binding]
 if(!policy||entry.transport!=='protocol'||entry.auth!=='session'||entry.module!=='files'
    ||entry.uuid!==policy.uuid||entry.path!=='/api/lark/'+policy.uuid||entry.method!==policy.method
    ||entry.origin?.operationId!==policy.operationId||entry.routing||entry.servicePolicy||entry.staffPolicy||entry.accountContext
    ||!entry.credentialKinds||[...entry.credentialKinds].sort().join(',')!=='bearer,cookie') {
  throw mokelayError('APPLICATION_RELEASE_INVALID','文件协议绑定与固定入口不一致。',503)
 }
 return policy
}

function checkedQuery(event:H3Event,fields:readonly string[]) {
 const url=event.node.req.url??'',text=url.includes('?')?url.slice(url.indexOf('?')+1):''
 if(Buffer.byteLength(text)>2048||/%(?![a-f0-9]{2})/i.test(text))return invalid()
 try {for(const item of text.split('&'))for(const part of item.split('='))decodeURIComponent(part.replace(/\+/g,' '))}
 catch{return invalid()}
 const values:Record<string,string>=Object.create(null)
 for(const[key,value]of new URLSearchParams(text)){
  if(!fields.includes(key)||Object.hasOwn(values,key)||!value)return invalid()
  values[key]=value
 }
 if(fields.some(key=>!values[key]))return invalid()
 for(const key of fields.filter(key=>key.endsWith('_id')))if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(values[key]!))return invalid()
 if(values.resource_kind&&!['message','task','calendar','doc','organization_import'].includes(values.resource_kind))return invalid()
 return values
}

/** A binary PUT's bytes never enter readBody/JSON variables. H3 sees an empty
 * normalized JSON envelope, while putObject gets the untouched one-use stream. */
export function prepareLarkFileProtocol(event:H3Event,entry:ApplicationRelease['http'][number],context:ExecutionContext) {
 const policy=larkFileProtocolPolicy(entry)
 assertExecutionActive(context)
 if(event.method!==policy.method||(event.node.req.url??'').split('?')[0]!==entry.path
    ||context.entrypoint!=='http'||context.protocol?.binding!==entry.protocolPolicy
    ||!context.principal?.accountId||!context.principal.memberId||context.databaseScope?.authFlow
    ||context.service||context.staff||context.operator||context.job||context.databaseScope?.subject)return invalid()
 const query=checkedQuery(event,policy.fields)
 if(policy.method==='GET'){
  if(event.node.req.headers['transfer-encoding']||event.node.req.headers['content-encoding']
     ||!['0',undefined].includes(event.node.req.headers['content-length']))return invalid()
  return {query}
 }
 if(event._requestBody!==undefined||event.node.req.readableFlowing===true)return invalid()
 const source=requestByteSource(event,104857600)
 event._requestBody='{}'
 const resolveByteSource:NonNullable<OrchestrationHandlerOptions['resolveByteSource']>=async(reference,module,execution)=>{
  assertExecutionActive(execution)
  if(reference!=='lark.files.upload.body'||module!=='files'||execution.traceId!==context.traceId
     ||execution.releaseId!==context.releaseId||execution.protocol?.binding!=='files.upload'
     ||execution.entrypoint!=='http'||execution.databaseScope?.subject||execution.databaseScope?.authFlow
     ||execution.service||execution.staff||execution.operator||execution.job
     ||JSON.stringify(execution.principal)!==JSON.stringify(context.principal)) {
   throw mokelayError('RUNTIME_CAPABILITY_DENIED','当前执行上下文不能消费该上传字节源。',403)
  }
  return source
 }
 return {query,resolveByteSource}
}

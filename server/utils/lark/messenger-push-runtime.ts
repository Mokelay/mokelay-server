import { hkdfSync } from 'node:crypto'
import { augmentPushRevocation } from './messenger-push-revocation'
import type { ApplicationRelease } from 'mokelay-server-core/utils/application-release'
import { assertExecutionActive, type CapabilityPolicy, type ExecutionContext } from 'mokelay-server-core/utils/execution-context'
import { mokelayError } from 'mokelay-server-core/utils/mokelay-error'
import type { OrchestrationHandlerOptions } from 'mokelay-server-core/utils/orchestration-schema'

const pushErrors = {
  PUSH_SOURCE_INVALID: { statusCode:409, message:'推送来源与当前通知不匹配。' },
  PUSH_PROVIDER_UNAVAILABLE: { statusCode:503, message:'未配置可用的推送通道。' },
  PUSH_RESULT_INVALID: { statusCode:502, message:'推送服务未返回有效回执。' },
  PUSH_TARGET_INVALID: { statusCode:409, message:'设备推送绑定已发生变化。' },
  DEVICE_MISMATCH: { statusCode:403, message:'设备与当前登录会话不匹配。' },
  VERSION_CONFLICT: { statusCode:409, message:'版本已变化。' },
  IDEMPOTENCY_CONFLICT: { statusCode:409, message:'同一幂等键对应不同请求。' },
}
const denied:CapabilityPolicy = {blocks:[],modules:[],datasources:{}}
function allow(base:CapabilityPolicy,modules:string[],blocks:string[],read:string[]=[],write:string[]=[],functions:string[]=[]):CapabilityPolicy {
  const grant=base.datasources.Lark
  const union=(a:readonly string[]=[],b:string[]=[])=>[...new Set([...a,...b])]
  const table=(s:string)=>'feishu_admin.'+s
  return {...base,blocks:union(base.blocks,blocks),modules:union(base.modules,modules),errors:{...base.errors,...pushErrors},
    datasources:{...base.datasources,Lark:{...grant,read:union(grant?.read,read.map(table)),write:union(grant?.write,write.map(table)),
      functions:union(grant?.functions,functions.map(table))}}}
}
function ordinary(c:ExecutionContext) {
  const scope=c.databaseScope
  return !c.staff&&!c.service&&!c.operator&&!c.protocol&&!scope?.staff&&!scope?.service&&!scope?.operator
    &&!scope?.authFlow&&!scope?.routingTenantId&&!scope?.subject
}
const web=(c:ExecutionContext)=>!c.job&&!c.databaseScope?.worker&&((c.entrypoint==='internal'&&!c.principal)
  || (c.entrypoint==='http'&&!!c.principal?.memberId&&!!c.principal.accountId&&!!c.principal.sessionId))
const worker=(c:ExecutionContext)=>c.entrypoint==='worker'&&!!c.job&&(c.job.workerRole??'default')==='default'&&c.databaseScope?.worker===true
  &&!c.principal?.accountId&&!c.principal?.memberId&&!c.browser

export function augmentMessengerPushEnqueueCapabilities(module:string,base:CapabilityPolicy,context?:ExecutionContext) {
  if(!context||!ordinary(context)||!(web(context)||(worker(context)&&context.job?.kind==='messenger.notification'&&context.job.phase==='commit')))return base
  if(module==='messenger')return allow(base,['messenger','platformjobs'],['read','assert','executeFragment'],['msg_notification','msg_participant'])
  if(module==='platformjobs')return allow(base,['platformjobs'],['randomId','upsert'],[],['platform_job'])
  return base
}


const commands=new Map([
  ['0e8e5232-93cb-5cce-8713-4678589a43f1','devicePushRegister'],
  ['5adae544-edfa-54e3-a32e-3d0d2d016a5c','devicePushDelete'],
])
export function isMessengerPushEntry(e:ApplicationRelease['http'][number]) {
  return e.module==='messenger'&&e.method==='POST'&&e.path==='/api/lark/'+e.uuid&&e.auth==='session'&&e.transport==='json'
    &&commands.get(e.uuid)===e.origin.operationId&&e.credentialKinds?.length===1&&e.credentialKinds[0]==='bearer'
    &&!e.routing&&!e.protocolPolicy&&!e.servicePolicy&&!e.staffPolicy&&!e.accountContext
}

export const messengerPushTenantPolicies = {
  'messenger.push.recipient': { module:'messenger',kind:'messenger.push_dispatch',fragmentUuid:'messenger__push_dispatch_route',
    commandFragmentUuid:'messenger__push_dispatch' },
}
export function augmentMessengerPushCapabilities(module:string,base:CapabilityPolicy,context?:ExecutionContext):CapabilityPolicy {
  base=augmentPushRevocation(module,base,context)
  if(!context||!ordinary(context))return base
  const previous=augmentMessengerPushEnqueueCapabilities(module,base,context)
  if(!web(context)||module!=='messenger')return previous
  return allow(previous,['messenger','auth'],['read','assert','executeFragment','create','randomId','update','upsert','secretCrypto','callDbFunction'],
    ['msg_device_push','msg_idempotency'],['msg_device_push','msg_idempotency'],['current_database_time'])
}

export function resolveMessengerPushCapabilities(module:string,context?:ExecutionContext):CapabilityPolicy|undefined {
  if(!context?.job||!['messenger.push','messenger.push_dispatch'].includes(context.job.kind))return
  if(!ordinary(context)||!worker(context))return denied
  const {kind,phase}=context.job
  const common=['assert','executeFragment','read','callDbFunction']
  const facts=['msg_participant','msg_event','msg_notification','msg_conversation']
  if(kind==='messenger.push_dispatch') {
    if(phase==='identity'&&module==='messenger')return allow(denied,['messenger'],common,facts)
    if(phase!=='commit')return denied
    if(module==='platformjobs')return allow(denied,['platformjobs'],['upsert','randomId'],[],['platform_job'])
    if(module==='messenger')return allow(denied,['messenger','platformjobs'],[...common,'list','upsert','randomId'],
      [...facts,'msg_device_push','msg_delivery_job'],['msg_delivery_job'],['current_database_time'])
    return denied
  }
  if(phase!=='prepare'&&phase!=='commit')return denied
  const prepare=phase==='prepare'
  if(module==='auth')return allow(denied,['auth'],['callDbFunction'],[],[],['read_push_binding_session'])
  if(module==='platformjobs')return allow(denied,['platformjobs'],common,['platform_job'],[],['current_database_time'])
  if(module==='messenger')return allow(denied,['messenger','auth','platformjobs'],
    [...common,...(prepare?['secretCrypto','httpRequest']:['update'])],
    [...facts,'msg_message','msg_device_push','msg_delivery_job'],prepare?[]:['msg_device_push','msg_delivery_job'],['current_database_time'])
  return denied
}
function forbidden():never {throw mokelayError('RUNTIME_CAPABILITY_DENIED','推送服务未授权。',403)}
const providerStage=(context:ExecutionContext)=>ordinary(context)&&worker(context)&&context.job?.kind==='messenger.push'
  &&context.job.phase==='prepare'&&!!context.principal?.tenantId
const key=()=>{
  const encoded=process.env.LARK_MESSENGER_PUSH_KEY_B64, bytes=Buffer.from(encoded??'','base64')
  return bytes.length===32&&bytes.toString('base64')===encoded?bytes:undefined
}
export const resolveMessengerPushCredential:NonNullable<OrchestrationHandlerOptions['resolveCredential']>=
  async (reference,operation,module,context,source)=>{
    assertExecutionActive(context)
    if(module!=='messenger'||!ordinary(context)||reference!=='lark.messenger.push.v1'||!source)return forbidden()
    const register=web(context)&&context.entrypoint==='http'&&context.principal?.credentialKind==='bearer'
      &&source.apiUuid==='messenger__push_register_apply'&&source.blockUuid==='seal'&&operation==='encrypt'
    const send=providerStage(context)&&source.apiUuid==='messenger__push_prepare'&&source.blockUuid==='open'&&operation==='decrypt'
    if(!register&&!send)return forbidden()
    const master=key()
    if(!master)throw mokelayError('RUNTIME_CONTEXT_INVALID','推送加密密钥未配置。',503)
    return new Uint8Array(hkdfSync('sha256',master,'mokelay.push.v1',reference,32))
  }
// Only channel names are visible to the DSL. Each pair owns a dedicated
// credential, preventing a sandbox request from using production authority.
const channelPattern=/^(apns|fcm|huawei|xiaomi|oppo|vivo):(sandbox|production)$/
function provider(channel:string) {
  if(!channelPattern.test(channel))return
  const prefix='LARK_PUSH_'+channel.replace(':','_').toUpperCase()
  const url=process.env[prefix+'_URL'], token=process.env[prefix+'_API_TOKEN']
  if(!url||!token||!/^[-._~+\/=a-zA-Z0-9]{16,1024}$/.test(token))return
  try {
    const parsed=new URL(url)
    const local=parsed.protocol==='http:'&&parsed.hostname==='127.0.0.1'&&channel.endsWith(':sandbox')
    if((parsed.protocol!=='https:'&&!local)||parsed.username||parsed.password||parsed.hash||parsed.search)return
    return {url:parsed.href,token}
  } catch {return}
}
export function larkPushChannels() {
  if(!key())return []
  return ['apns','fcm','huawei','xiaomi','oppo','vivo'].flatMap(name=>[name+':sandbox', name+':production']).filter(c=>provider(c))
}
export const resolveMessengerPushTarget:NonNullable<OrchestrationHandlerOptions['resolveHttpTarget']>=async(reference,module,context)=>{
  assertExecutionActive(context)
  if(module!=='messenger'||!providerStage(context)||!reference.startsWith('lark.push:'))return forbidden()
  const channel=reference.slice('lark.push:'.length)
  const target=provider(channel)
  if(!target)throw mokelayError('RUNTIME_CONTEXT_INVALID','推送目标未配置。',503)
  return {url:target.url,method:'POST',headers:{authorization:'Bearer '+target.token,'x-mokelay-channel':channel},
    maxResponseBytes:4096,timeoutMs:5000}
}


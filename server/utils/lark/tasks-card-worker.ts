import { createHash, X509Certificate } from 'node:crypto'
import { request } from 'node:https'
import { Readable } from 'node:stream'
import { assertExecutionActive, type CapabilityPolicy, type ExecutionContext } from 'mokelay-server-core/utils/execution-context'
import type { OrchestrationHandlerOptions } from 'mokelay-server-core/utils/orchestration-schema'
import { mokelayError } from 'mokelay-server-core/utils/mokelay-error'
import { parseServiceRegistry } from '../service-identity'
import { calendarServiceBindings,calendarBookingBinding,calendarReminderBinding } from './calendar-collaboration'
import { ingestBinding, messengerIngestActor } from './messenger-m2-ingest'

const kind = 'tasks.card_delivery'
const calendarKind = 'calendar.card_delivery'
const denied: CapabilityPolicy = {blocks:[],modules:[],datasources:{}}
function worker(ctx:ExecutionContext,allowSubscription=false,calendar=false) {
  const scope=ctx.databaseScope
  return ctx.entrypoint==='worker' && (calendar?(ctx.job?.kind===calendarKind||ctx.job?.kind==='calendar.reminder'||ctx.job?.kind==='calendar.booking'):(ctx.job?.kind===kind||(allowSubscription&&ctx.job?.kind==='tasks.subscription'))) && (ctx.job?.workerRole??'default')==='default'
    && scope?.worker===true && !scope.staff && !scope.service && !scope.operator && !scope.authFlow && !scope.subject
    && !scope.routingTenantId && !ctx.protocol && !ctx.browser && !ctx.staff && !ctx.service && !ctx.operator
    && !ctx.principal?.memberId && !ctx.principal?.accountId
}
function grant(modules:string[],blocks:string[],read:string[],write:string[]=[]):CapabilityPolicy {
  const qualified=(names:string[])=>names.map(n=>'feishu_admin.'+n)
  const errors={
    CARD_JOB_INVALID:{statusCode:409,message:'投递任务或领取凭据已失效。'},
    SERVICE_FORBIDDEN:{statusCode:403,message:'服务身份或会话不可用。'},
    VERSION_CONFLICT:{statusCode:409,message:'卡片投递状态已变化。'},
  }
  return {blocks,modules,errors,datasources:{Lark:{read:qualified(read),write:qualified(write),functions:qualified(['current_database_time'])}}}
}
export function resolveTasksCardCapabilities(module:string,ctx?:ExecutionContext):CapabilityPolicy|undefined {
  if(ctx?.job?.kind!==kind)return
  if(!worker(ctx)||!['prepare','commit'].includes(ctx.job.phase??''))return denied
  const prepare=ctx.job.phase==='prepare'
  const shared=['read','list','assert','executeFragment','callDbFunction']
  if(module==='tasks')return grant(['tasks','messenger','platformjobs','organization'],[...shared,prepare?'httpRequest':'update'],
    ['task_card_delivery','task_item','task_list','task_activity','task_assignment','task_list_item','task_grant'],prepare?[]:['task_card_delivery'])
  if(module==='messenger')return grant(['messenger'],shared,['msg_inbox','msg_message','msg_conversation','msg_participant','msg_membership_epoch'])
  if(module==='organization')return grant([],['read','assert'],['member','tenant'])
  if(module==='platformjobs')return grant([],shared,['platform_job'])
  return denied
}

function registration(tenantId?:string,provider='mokelay.tasks') {
  if(!tenantId||!process.env.LARK_SERVICE_REGISTRY_JSON||!process.env.LARK_MESSENGER_SERVICE_MEMBERS_JSON)return
  const matches=parseServiceRegistry(process.env.LARK_SERVICE_REGISTRY_JSON).services
    .filter(s=>s.bindings.includes(ingestBinding))
    .map(s=>({certificateSha256:s.certificateSha256,actor:messengerIngestActor({id:s.id,providers:s.providers,binding:ingestBinding,authentication:'mtls'})}))
    .filter(s=>s.actor.tenantId===tenantId&&s.actor.provider===provider)
  return matches.length===1?matches[0]:undefined
}
export function tasksCardMember(tenantId?:string){
  try { return registration(tenantId)?.actor.memberId??'' }
  catch { return '' }
}
export function calendarCardMember(tenantId?:string){
  try { return registration(tenantId,'mokelay.calendar')?.actor.memberId??'' }
  catch { return '' }
}
function scheduler(tenantId:string|undefined,binding:string){
  const registry=parseServiceRegistry(process.env.LARK_SERVICE_REGISTRY_JSON)
  const actors=calendarServiceBindings(registry)
  const matches=registry.services.filter(s=>s.bindings.includes(binding)&&actors.get(s.id)?.tenantId===tenantId)
  return matches.length===1?{actor:{serviceId:matches[0]!.id},certificateSha256:matches[0]!.certificateSha256}:undefined
}
function deny():never {
  throw mokelayError('RUNTIME_CAPABILITY_DENIED','卡片投递身份未授权。',403)
}
const ingestPath='/api/lark/fa1eeec5-c5e5-5642-96a4-2696b5c0e702'
/** No endpoint, certificate, key, trust root or HTTP method comes from job JSON. */
export const resolveTasksCardTarget:NonNullable<OrchestrationHandlerOptions['resolveHttpTarget']>=async (reference,module,context)=>{
  assertExecutionActive(context)
  const calendar=module==='calendar'
  if(!worker(context,true,calendar)||context.job?.phase!=='prepare'||(!calendar&&module!=='tasks'))return deny()
  const reminder=context.job.kind==='calendar.reminder',booking=context.job.kind==='calendar.booking'
  const expected=reminder?'lark.calendar.reminderDispatch':booking?'lark.calendar.bookingRollForward':calendar?'lark.calendar.messengerIngest':'lark.tasks.messengerIngest'
  if(reference!==expected)return deny()
  const registered=reminder||booking?scheduler(context.principal?.tenantId,reminder?calendarReminderBinding:calendarBookingBinding)
    :registration(context.principal?.tenantId,calendar?'mokelay.calendar':'mokelay.tasks')
  const prefix=reminder||booking?'LARK_CALENDAR_SERVICE_':calendar?'LARK_CALENDAR_CARD_':'LARK_TASKS_CARD_'
  if(!registered)return deny()
  let endpoint:URL,credentials:unknown
  try {
    endpoint=new URL(process.env[prefix+'BASE_URL']??'')
    credentials=JSON.parse(process.env[prefix+'CLIENTS_JSON']??'')
  } catch {return deny()}
  const ca=process.env[prefix+'SERVER_CA']
  if(endpoint.protocol!=='https:'||endpoint.username||endpoint.password||endpoint.search||endpoint.hash||endpoint.pathname!=='/'
    ||!Array.isArray(credentials)||!ca||credentials.length>128)return deny()
  const matches=credentials.filter(x=>x?.serviceId===registered.actor.serviceId)
  if(matches.length!==1 || typeof matches[0].key!=='string'||typeof matches[0].cert!=='string')return deny()
  const {key,cert}=matches[0]
  try {if(createHash('sha256').update(new X509Certificate(cert).raw).digest('hex')!==registered.certificateSha256)return deny()}
  catch {return deny()}
  const path=reminder?'/api/lark/5480c687-332a-53bc-89f8-3ffc9ec903a3':booking?'/api/lark/4bc0e94a-f209-5c67-aa37-f44fa6ba4782':ingestPath
  const url=new URL(path,endpoint).href
  return {url,method:'POST',timeoutMs:10000,maxResponseBytes:32768,
    transport:async(address,init)=>{
      assertExecutionActive(context)
      if(address.href!==url||init.method!=='POST'||init.redirect!=='error'||typeof init.body!=='string'||!init.signal)return deny()
      const headers=new Headers(init.headers),body=init.body,signal=init.signal
      headers.set('content-length',String(Buffer.byteLength(body)))
      return new Promise<Response>((resolve,reject)=>{
        const call=request(address,{agent:false,method:'POST',cert,key,ca,rejectUnauthorized:true,signal,headers:Object.fromEntries(headers)},res=>{
          const status=res.statusCode??0
          if(status<200||status>599||status===204||status===205||status===304) {
            res.destroy()
            reject(new Error('Card service response missing'))
            return
          }
          resolve(new Response(Readable.toWeb(res) as ReadableStream<Uint8Array>,{status}))
        })
        call.once('error',reject)
        call.end(body)
      })
    }}
}

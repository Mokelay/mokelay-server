import type { CapabilityPolicy, ExecutionContext } from 'mokelay-server-core/utils/execution-context'
import { fileScanErrors } from './file-scanner'

const denied:CapabilityPolicy=Object.freeze({blocks:[],modules:[],datasources:{}})
const tables=(names:string[])=>names.map(name=>'feishu_admin.'+name)
const errors={...fileScanErrors,JOB_RECEIPT_CONFLICT:{statusCode:409,message:'已登记的扫描结果与本次结果不同。'}}
const own=tables(['stored_object','file_upload','managed_resource'])
/** Only dedicated scan execution contexts are handled here. Returning undefined
 * leaves unrelated roles to their own policy; malformed scan roles return a
 * denial rather than falling through to normal member capabilities. */
export function resolveFilesScanCapabilities(module:string,context?:ExecutionContext):CapabilityPolicy|undefined {
 const scanJob=context?.job?.kind==='files.scan',scanService=context?.service?.binding==='files.scan.result'
 if(!scanJob&&!scanService)return undefined
 const scope=context!.databaseScope
 if(scanJob){
  const job=context!.job!
  if(context!.entrypoint!=='worker'||(job.workerRole??'default')!=='default'||!['prepare','commit'].includes(job.phase??'')
   ||scope?.worker!==true||scope.authFlow||scope.routingTenantId||scope.subject||scope.service||scope.staff||scope.operator
   ||context!.service||context!.staff||context!.operator||context!.protocol||context!.browser
   ||context!.principal?.accountId||context!.principal?.memberId)return denied
  if(job.phase==='prepare')return module==='files'?{errors,blocks:['read','assert','executeFragment','currentTime','httpRequest'],modules:['files'],datasources:{Lark:{read:[...own,'feishu_admin.platform_job'],write:[]}}}:denied
 }else if(context!.entrypoint!=='http'||context!.service?.authentication!=='mtls'||scope?.service!=='mtls'
  ||context!.job||context!.principal||context!.browser||context!.staff||context!.operator||context!.protocol
  ||scope.authFlow||scope.worker||scope.subject||scope.staff||scope.operator)return denied
 if(module==='files')return {errors,modules:['files','platformjobs','messenger','audit'],
  blocks:['read','update','assert','executeFragment','currentTime','randomId','callDbFunction',...(scanService?['httpRequest']:[])],
  ...(scanService?{routingFragments:['files__scan_route']}:{}),
  datasources:{Lark:{read:[...own,...tables(['tenant','platform_job'])],write:own,functions:['feishu_admin.current_database_time',...(scanService?['feishu_admin.resolve_file_scan_owner','feishu_admin.resolve_messenger_scan_object']:[])]}},
 }
 if(module==='platformjobs')return {errors,modules:['platformjobs'],blocks:['read','update','create','assert','executeFragment','callDbFunction'],datasources:{Lark:{read:tables(['platform_job','platform_consumer_receipt']),write:tables(['platform_job','platform_consumer_receipt','outbox_event']),functions:['feishu_admin.current_database_time']}}}
 if(module==='messenger')return {errors,modules:['messenger','files'],blocks:['read','update','assert','executeFragment'],datasources:{Lark:{read:tables(['msg_upload','msg_conversation']),write:tables(['msg_upload'])}}}
 if(module==='audit')return {errors,modules:['audit'],blocks:['create'],datasources:{Lark:{read:[],write:tables(['audit_event'])}}}
 return denied
}

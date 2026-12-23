import {assertExecutionActive} from 'mokelay-server-core/utils/execution-context'
import {mokelayError} from 'mokelay-server-core/utils/mokelay-error'
import type {OrchestrationHandlerOptions} from 'mokelay-server-core/utils/orchestration-schema'
import {parseFileScannerConfiguration} from './file-scanner'
import {larkObjectStorageConfiguration} from './object-storage'

/** The converter and independent scanner have different credentials. They
 * must honor the immutable tenant, job and claim headers and use only their
 * own private object-storage profile. A DSL document cannot select a URL. */
export const resolveDocsConversionTarget:NonNullable<OrchestrationHandlerOptions['resolveHttpTarget']>=async(reference,module,context)=>{
 assertExecutionActive(context)
 const job=context.job,scope=context.databaseScope,tenant=context.principal?.tenantId
 const scan=reference==='lark.docs.scan'
 if(context.entrypoint!=='worker'||!job||job.phase!=='prepare'||(job.workerRole??'default')!=='default'||!tenant
   ||!/^[1-9]\d{0,18}$/.test(tenant)||context.principal?.memberId||context.principal?.accountId||context.staff||context.browser
   ||context.service||context.protocol||context.operator||!scope?.worker||scope.subject||scope.authFlow||scope.routingTenantId||scope.service
   ||scope.staff||scope.operator||!job.token||!job.publicId||!context.releaseId
   ||(scan?module!=='files'||job.kind!=='docs.export':module!=='docs'||reference!=='lark.docs.convert'||!['docs.export','docs.import'].includes(job.kind))){
   throw mokelayError('RUNTIME_CAPABILITY_DENIED','当前上下文没有文档处理授权。',403)
 }
 const c=parseFileScannerConfiguration(scan?process.env.LARK_FILES_SCANNER_CONFIG:process.env.LARK_DOCS_CONVERTER_CONFIG)
 if(c.bucket!==larkObjectStorageConfiguration().bucket)throw mokelayError('RUNTIME_CONTEXT_INVALID','文档处理与对象存储配置不一致。',503)
 return {url:c.url,method:'POST',timeoutMs:Math.min(15000,c.timeoutMs!),maxResponseBytes:scan?32768:2*1024*1024,
   headers:{authorization:'Bearer '+c.token,'x-mokelay-profile':scan?'scan':job.kind,
    'x-mokelay-tenant':tenant,'x-mokelay-source':'worker','x-mokelay-job':job.publicId,'x-mokelay-lease':job.token,
    'x-mokelay-storage-profile':c.storageProfile,'x-mokelay-storage-bucket':c.bucket}}
}

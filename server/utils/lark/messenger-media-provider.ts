import { createHmac, timingSafeEqual } from 'node:crypto'
import { mokelayError } from 'mokelay-server-core/utils/mokelay-error'
import { assertExecutionActive, type ExecutionContext } from 'mokelay-server-core/utils/execution-context'
import type { ApprovedHttpTarget, CredentialInvocationSource } from 'mokelay-server-core/utils/orchestration-schema'
import { parseFileScannerConfiguration, type FileScannerConfiguration } from './file-scanner'

const id = /^[1-9][0-9]{0,18}$/
const referencePattern = /^lark\.media(\.report)?:([1-9][0-9]{0,18}):([A-Za-z0-9_-]{43}):([A-Za-z0-9_-]{43})$/
const denied = (): never => { throw mokelayError('RUNTIME_CAPABILITY_DENIED', '媒体处理请求的来源证明无效。', 403) }

/** Generic provider authorization: the fixed Files scope signs the digest of a
 * DB-derived immutable source/output selection. The HTTP transport verifies the
 * exact canonical JSON digest before sending bytes; neither callback nor DSL
 * body fields may replace the approved keys or owner/lease headers. */
export function createMessengerMediaAuthority(rawKey: Uint8Array, configuration: () => FileScannerConfiguration) {
  if (!(rawKey instanceof Uint8Array) || rawKey.length !== 32) throw mokelayError('RUNTIME_CONTEXT_INVALID', '媒体处理能力密钥配置无效。', 503)
  const key = Buffer.from(rawKey)
  function identity(context: ExecutionContext, ownerHint?: string) {
    assertExecutionActive(context)
    const scope=context.databaseScope
    if (context.browser || context.staff || context.operator || context.protocol || context.principal?.accountId || context.principal?.memberId
      || scope?.authFlow || scope?.staff || scope?.operator || scope?.subject) return denied()
    if (context.entrypoint==='worker') {
      if(context.job?.kind!=='messenger.media'||context.job.phase!=='prepare'||(context.job.workerRole??'default')!=='default'
        ||!context.principal?.tenantId||!id.test(context.principal.tenantId)||(ownerHint!==undefined&&ownerHint!==context.principal.tenantId)||scope?.worker!==true||scope.service||scope.routingTenantId||context.service)return denied()
      return {owner:context.principal.tenantId,mode:'media',binding:[context.job.publicId,context.job.token,context.job.owner]}
    }
    if(context.entrypoint!=='http'||context.service?.authentication!=='mtls'||context.service.binding!=='messenger.media.result'
      ||scope?.service!=='mtls'||scope.worker||context.principal||context.job)return denied()
    const owner=scope.routingTenantId??ownerHint
    if(!owner||!id.test(owner)||(ownerHint!==undefined&&ownerHint!==owner))return denied()
    return {owner,mode:'media-report',binding:[context.service.id,context.service.binding]}
  }
  function derived(context: ExecutionContext, ownerHint?: string) {
    const actor=identity(context,ownerHint)
    if(!context.releaseId)return denied()
    return createHmac('sha256',key).update(JSON.stringify(['lark.messenger.media.proof.v1',context.traceId,context.releaseId,actor.mode,actor.owner,...actor.binding])).digest()
  }
  return {
    resolveCredential(reference:string,operation:string,module:string,context:ExecutionContext,source?:CredentialInvocationSource):Uint8Array {
      identity(context)
      if(reference!=='lark.messenger.media.proof'||operation!=='hmac'||module!=='files'
        ||source?.apiUuid!=='files__media_provider_grant'||source.blockUuid!=='proof')return denied()
      return derived(context)
    },
    async resolveTarget(reference:string,module:string,context:ExecutionContext):Promise<ApprovedHttpTarget> {
      const match=referencePattern.exec(reference)
      if(!match||module!=='messenger')return denied()
      const actor=identity(context,match[2]!),bodyDigest=Buffer.from(match[3]!,'base64url'),mac=Buffer.from(match[4]!,'base64url')
      if(Boolean(match[1])!==(actor.mode==='media-report')||bodyDigest.length!==32||bodyDigest.toString('base64url')!==match[3])return denied()
      const digest=bodyDigest.toString('hex'),expected=createHmac('sha256',derived(context,actor.owner)).update(digest,'utf8').digest()
      if(mac.length!==32||mac.toString('base64url')!==match[4]||!timingSafeEqual(mac,expected))return denied()
      const c=parseFileScannerConfiguration(configuration())
      return {url:c.url,method:'POST',timeoutMs:c.timeoutMs!,maxResponseBytes:32768,bodySha256:digest,
        headers:{authorization:'Bearer '+c.token,'x-mokelay-profile':actor.mode,'x-mokelay-tenant':actor.owner,'x-mokelay-request-sha256':digest,
          'x-mokelay-storage-profile':c.storageProfile,'x-mokelay-storage-bucket':c.bucket,
          ...(context.job?{'x-mokelay-job':context.job.publicId,'x-mokelay-lease':context.job.token}:{'x-mokelay-service-id':context.service!.id,'x-mokelay-service-binding':context.service!.binding})}}
    },
  }
}
export const messengerMediaErrors = {
  MEDIA_UNAVAILABLE:{statusCode:503,message:'视频处理服务暂不可用。'},
  MEDIA_RESULT_INVALID:{statusCode:502,message:'视频处理报告无效或与当前候选不一致。'},
  MEDIA_OBSOLETE:{statusCode:409,message:'视频处理版本、对象状态或任务领取已失效。'},
}

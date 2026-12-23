import { createHmac, timingSafeEqual } from 'node:crypto'
import { mokelayError } from 'mokelay-server-core/utils/mokelay-error'
import { assertExecutionActive, type ExecutionContext } from 'mokelay-server-core/utils/execution-context'

const intents = ['read', 'head', 'write', 'verify'] as const
type Intent = typeof intents[number]
const positive = /^[1-9][0-9]{0,18}$/
const objectPattern = /^lark\/([1-9][0-9]{0,18})\/objects\/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const refPattern = /^lark\.files\.(read|head|write|verify):([1-9][0-9]{0,18}):([1-9][0-9]{0,18}):([A-Za-z0-9_-]{43})$/
const denied = (): never => { throw mokelayError('RUNTIME_CAPABILITY_DENIED', '当前请求未获该对象操作授权。', 403) }
/** A host-owned request capability authority. Business authorization, ownership
 * and candidate reservation are performed by pinned DSL before issuing a MAC
 * inside its approved member scope. The capability never changes actor identity.
 * It authorizes one operation on one immutable key for one execution only. */
export function createFileAccessAuthority(rawKey: Uint8Array) {
 if (!(rawKey instanceof Uint8Array) || rawKey.length !== 32) throw mokelayError('RUNTIME_CONTEXT_INVALID', '文件能力密钥配置无效。', 503)
 const key = Buffer.from(rawKey)
 function actor(module: string, context: ExecutionContext, intent: Intent) {
  assertExecutionActive(context)
  const p = context.principal
  if (module !== 'files' || context.entrypoint !== 'http' || !p?.accountId || !p.memberId || !context.releaseId
    || !positive.test(p.tenantId) || !positive.test(p.memberId) || !positive.test(p.accountId)
    || context.service || context.staff || context.operator || context.job
    || context.databaseScope?.authFlow || context.databaseScope?.worker || context.databaseScope?.routingTenantId
    || context.databaseScope?.service || context.databaseScope?.staff || context.databaseScope?.operator
    || ((intent === 'write' || intent === 'verify') && context.protocol?.binding !== 'files.upload')
    || (context.protocol && !['files.upload','files.download'].includes(context.protocol.binding))) return denied()
  return p
 }
 function derive(module: string, context: ExecutionContext, intent: Intent, ownerTenant: string, ownerMember: string) {
  const p = actor(module,context,intent)
  if (!positive.test(ownerTenant) || !positive.test(ownerMember)) return denied()
  return createHmac('sha256',key).update(JSON.stringify(['lark.files.access.v1',context.traceId,context.releaseId,
   p.tenantId,p.memberId,p.accountId,p.authVersion??null,intent,ownerTenant,ownerMember])).digest()
 }
 return {
  /** Only a host-approved, transaction-bound owner proof can issue this key.
   * SecretCrypto consumes the key internally; JSON contains only the resulting
   * MAC. Resolver output cannot carry an arbitrary partition or extra fields. */
  resolveCredential(reference: string, operation: string, module: string, context: ExecutionContext): Uint8Array {
   const intent=reference.replace(/^lark\.files\./,'') as Intent,subject=context.databaseScope?.subject
   if (!intents.includes(intent) || reference!=='lark.files.'+intent || operation!=='hmac' || !subject
      || Object.keys(subject).sort().join(',')!=='memberId,tenantId' || !subject.memberId) return denied()
   return derive(module,context,intent,subject.tenantId,subject.memberId)
  },
  /** The provider never trusts a client-selected storage owner or a previously
   * issued MAC from another request, operation, release or actor. */
  verifyProviderRef(reference: string, objectKey: string, operation: Intent, module: string, context: ExecutionContext) {
   if (typeof reference!=='string'||reference.length>128||typeof objectKey!=='string'||objectKey.length>1024) return denied()
   const ref=refPattern.exec(reference),object=objectPattern.exec(objectKey)
   if (!ref||!object||ref[1]!==operation||ref[2]!==object[1]) return denied()
   const expected=createHmac('sha256',derive(module,context,operation,ref[2]!,ref[3]!)).update(objectKey).digest()
   const supplied=Buffer.from(ref[4]!,'base64url')
   if (supplied.length!==32 || supplied.toString('base64url')!==ref[4]
      || !timingSafeEqual(supplied,expected)) return denied()
   return Object.freeze({ownerTenantId:ref[2]!,ownerMemberId:ref[3]!,objectKey,operation})
  },
 }
}

import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3'
import { ObjectReadError } from 'mokelay-server-core/utils/blocks/getObject'
import type { OrchestrationHandlerOptions } from 'mokelay-server-core/utils/orchestration-schema'
import { mokelayError } from 'mokelay-server-core/utils/mokelay-error'

export type StorageConfiguration = { endpoint: string; region: string; bucket: string; accessKeyId: string; secretAccessKey: string; sessionToken?: string; versioning?: 'unversioned' }
/** Host configuration only; never returned through DSL variables or diagnostics. */
export function larkObjectStorageConfiguration(): StorageConfiguration {
  try {
    const raw = process.env.LARK_FILES_S3_CONFIG
    if (!raw || raw.length > 16384) throw new Error()
    const value: unknown = JSON.parse(raw)
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error()
    const c = value as Record<string, unknown>, keys = ['endpoint', 'region', 'bucket', 'accessKeyId', 'secretAccessKey', 'sessionToken', 'versioning']
    if (Object.keys(c).some(key => !keys.includes(key)) || keys.slice(0, 5).some(key => typeof c[key] !== 'string' || !(c[key] as string).length || (c[key] as string).length > 4096)
      || (c.sessionToken !== undefined && (typeof c.sessionToken !== 'string' || !c.sessionToken || c.sessionToken.length > 4096))
      || (c.versioning !== undefined && c.versioning !== 'unversioned')) throw new Error()
    if (/[\u0000-\u0020\u007f]/.test(c.endpoint as string)) throw new Error()
    const url = new URL(c.endpoint as string)
    if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))) || url.username || url.password || url.search || url.hash || url.pathname !== '/') throw new Error()
    if (!/^[a-z0-9-]{1,64}$/.test(c.region as string) || !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(c.bucket as string) || (c.bucket as string).includes('..')) throw new Error()
    return { ...(c as StorageConfiguration), endpoint: url.href }
  } catch { throw mokelayError('RUNTIME_CONTEXT_INVALID', '私有对象存储配置缺失或无效。', 503) }
}

export const resolveLarkObjectReader: NonNullable<OrchestrationHandlerOptions['resolveObjectReader']> = async (reference, objectKey, versionKey, module, context) => {
  const tenant = context.principal?.tenantId
  const http = context.entrypoint === 'http' && context.principal?.accountId && context.principal?.memberId && !context.job
  const worker = context.entrypoint === 'worker' && context.job?.kind === 'organization.member_import' && context.job.phase === 'prepare'
  if (reference !== 'lark.files.private' || module !== 'files' || !tenant || !/^[1-9][0-9]*$/.test(tenant) || !(http || worker) || context.service || context.staff || context.operator
    || !new RegExp('^lark/' + tenant + '/objects/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$').test(objectKey)
    || (versionKey !== undefined && (typeof versionKey !== 'string' || !versionKey.length || versionKey.length > 200 || /[\x00-\x1f\x7f]/.test(versionKey)))) throw mokelayError('RUNTIME_CAPABILITY_DENIED', '当前执行上下文无权读取该私有对象。', 403)
  const c = larkObjectStorageConfiguration()
  return { timeoutMs: 10000, maxBytes: 8 * 1024 * 1024, read: async signal => {
    const client = new S3Client({ endpoint: c.endpoint, region: c.region, forcePathStyle: true, maxAttempts: 1, credentials: { accessKeyId: c.accessKeyId, secretAccessKey: c.secretAccessKey, ...(c.sessionToken ? { sessionToken: c.sessionToken } : {}) } })
    try {
      const object = await client.send(new GetObjectCommand({ Bucket: c.bucket, Key: objectKey, ...(versionKey ? { VersionId: versionKey } : {}) }), { abortSignal: signal })
      if (!object.Body) throw new ObjectReadError('OBJECT_UNAVAILABLE')
      const reader = object.Body.transformToWebStream().getReader()
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          try { const item = await reader.read(); if (item.done) { client.destroy(); reader.releaseLock(); controller.close() } else controller.enqueue(item.value) }
          catch { client.destroy(); controller.error(new ObjectReadError('OBJECT_UNAVAILABLE')) }
        },
        async cancel(reason) { try { await reader.cancel(reason) } finally { reader.releaseLock(); client.destroy() } },
      })
      return { body, sizeBytes: object.ContentLength, versionKey: object.VersionId ?? null }
    } catch (error) {
      client.destroy()
      const e = error as { name?: string; $metadata?: { httpStatusCode?: number } }
      throw new ObjectReadError(e.$metadata?.httpStatusCode === 404 || e.name === 'NoSuchKey' || e.name === 'NoSuchVersion' ? 'OBJECT_NOT_FOUND' : 'OBJECT_UNAVAILABLE')
    }
  } }
}

import { hkdfSync } from 'node:crypto'
import type { OrchestrationHandlerOptions } from 'mokelay-server-core/utils/orchestration-schema'
import { mokelayError } from 'mokelay-server-core/utils/mokelay-error'

/** Only the two signing nodes and the sealed route proof can access these keys.
 * Lookup and route encryption use disjoint HKDF domains. */
export const resolveMessengerGroupCredential: NonNullable<OrchestrationHandlerOptions['resolveCredential']> =
  async (reference, operation, module, context, source) => {
    const { principal } = context
    const issuing = source?.apiUuid === 'messenger__invite_create'
    const opening = source?.apiUuid === 'messenger__invite_proof'
    const route = reference === 'lark.messenger.invite.routing' && (
      (issuing && source?.blockUuid === 'seal' && operation === 'encrypt')
      || (opening && source?.blockUuid === 'open' && operation === 'decrypt'))
    const lookup = reference === 'lark.messenger.invite.lookup' && source?.blockUuid === 'mac' && operation === 'hmac'
      && (issuing || source?.apiUuid === 'messenger__join_apply')
    if (module !== 'messenger' || context.entrypoint !== 'http' || !principal?.memberId || !principal.tenantId
      || !principal.accountId || !principal.sessionId || !['cookie', 'bearer'].includes(principal.credentialKind ?? '')
      || (!route && !lookup) || context.protocol || context.staff || context.job || context.service || context.operator
      || (context.databaseScope && Object.keys(context.databaseScope).length)) {
      throw mokelayError('RUNTIME_CAPABILITY_DENIED', '邀请密钥仅允许已认证的签发与兑换流程使用。', 403)
    }
    const encoded = process.env.LARK_MESSENGER_INVITE_KEY_B64
    const key = Buffer.from(encoded ?? '', 'base64')
    if (key.length !== 32 || key.toString('base64') !== encoded) {
      throw mokelayError('RUNTIME_CONTEXT_INVALID', '未配置有效群邀请密钥。', 503)
    }
    return new Uint8Array(hkdfSync('sha256', key, 'mokelay.messenger.invite.v1', reference, 32))
  }

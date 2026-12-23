import { hkdfSync } from 'node:crypto'
import type { OrchestrationHandlerOptions } from 'mokelay-server-core/utils/orchestration-schema'
import { mokelayError } from 'mokelay-server-core/utils/mokelay-error'

/** The two derived keys are disjoint. The control plane never sees a raw ticket key. */
export const resolveMessengerTicketCredential: NonNullable<OrchestrationHandlerOptions['resolveCredential']> =
  async (reference, operation, module, context, source) => {
    const { principal } = context
    const issuing = context.entrypoint === 'http' && principal?.memberId && principal.accountId && principal.sessionId
      && ['cookie', 'bearer'].includes(principal.credentialKind ?? '')
      && source?.apiUuid === 'messenger__realtime_ticket'
    const routing = context.entrypoint === 'websocket' && !principal && !context.browser
      && source?.apiUuid === 'messenger__realtime_ticket_route'
    const seal = reference === 'lark.messenger.ticket.route'
      && ((issuing && source?.blockUuid === 'seal' && operation === 'encrypt')
      || (routing && source?.blockUuid === 'open' && operation === 'decrypt'))
    const mac = reference === 'lark.messenger.ticket.hash' && operation === 'hmac' && source?.blockUuid === 'hash'
    if (module !== 'messenger' || (!issuing && !routing) || (!seal && !mac)
      || context.protocol || context.staff || context.job || context.service || context.operator
      || (context.databaseScope && Object.keys(context.databaseScope).length)) {
      throw mokelayError('RUNTIME_CAPABILITY_DENIED', '连接票据密钥仅允许签发与认证路由使用。', 403)
    }
    const encoded = process.env.LARK_MESSENGER_TICKET_KEY_B64
    const key = Buffer.from(encoded ?? '', 'base64')
    if (key.length !== 32 || key.toString('base64') !== encoded) {
      throw mokelayError('RUNTIME_CONTEXT_INVALID', '未配置有效连接票据密钥。', 503)
    }
    return new Uint8Array(hkdfSync('sha256', key, 'mokelay.messenger.v1.json', reference, 32))
  }

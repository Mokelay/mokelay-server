import type { CapabilityPolicy, ExecutionContext } from 'mokelay-server-core/utils/execution-context'

const tables = (...names: string[]) => names.map(name => 'feishu_admin.' + name)
const union = (left: readonly string[] = [], right: readonly string[] = []) => [...new Set([...left, ...right])]
const errors = {
  FORWARD_SOURCE_UNAVAILABLE: { statusCode: 409, message: '转发源或附件当前不可用。' },
  ROLE_FORBIDDEN: { statusCode: 403, message: '当前角色不能撤回该消息。' },
  EDIT_WINDOW_EXPIRED: { statusCode: 403, message: '已超出消息编辑时限。' },
  RECALL_WINDOW_EXPIRED: { statusCode: 403, message: '已超出消息撤回时限。' },
  CONTENT_INVALID: { statusCode: 422, message: '正文长度或结构不合法。' },
  UNSUPPORTED_CONTENT_VERSION: { statusCode: 422, message: '不支持的内容协议版本。' },
  ATTACHMENT_NOT_READY: { statusCode: 409, message: '附件尚未通过扫描。' },
  ATTACHMENT_REJECTED: { statusCode: 422, message: '文件超限或扫描、完整性校验失败。' },
  MENTION_FORBIDDEN: { statusCode: 403, message: '当前身份不能提及该成员。' },
  SPEAK_FORBIDDEN: { statusCode: 403, message: '当前身份无法在此会话发言。' },
}

export function augmentMessengerM2Capabilities(module: string, base: CapabilityPolicy, context?: ExecutionContext): CapabilityPolicy {
  if (!context || !['http', 'internal', 'websocket'].includes(context.entrypoint) || (context.entrypoint === 'websocket' && context.principal?.credentialKind !== 'realtime') || context.databaseScope?.worker
    || context.databaseScope?.service || context.databaseScope?.staff || context.databaseScope?.operator
    || context.service || context.job || context.operator || context.staff || context.databaseScope?.authFlow
    || (!context.principal?.memberId && context.entrypoint !== 'internal')) return base
  if (context.protocol) {
    if (context.entrypoint !== 'http' || !context.principal?.accountId) return base
    if (context.protocol.binding === 'files.upload' && module === 'files') {
      const rows = base.writeScopes?.files__upload_subject
      if (!rows) return base
      return { ...base, writeScopes: { ...base.writeScopes, files__upload_subject: {
        ...rows, fragments: union(rows.fragments, ['files__messenger_retry_intent']),
      } } }
    }
    if (context.protocol.binding === 'files.download' && module === 'messenger') {
      const owner = base.writeScopes?.messenger__files_read_subject
      if (!owner) return base
      return { ...base, writeScopes: { ...base.writeScopes, messenger__files_read_subject: {
        ...owner, fragments: union(owner.fragments, ['files__messenger_bound_object']),
      } } }
    }
    return base
  }
  if (module === 'files') {
    const upload = base.writeScopes?.files__upload_subject
    if (!upload) return base
    const scope = upload.datasources.Lark
    return { ...base, errors: { ...base.errors, ATTACHMENT_NOT_READY: errors.ATTACHMENT_NOT_READY, ATTACHMENT_REJECTED: errors.ATTACHMENT_REJECTED },
      writeScopes: { ...base.writeScopes, files__upload_subject: {
        ...upload, fragments: union(upload.fragments, ['files__messenger_prepare_scoped', 'files__messenger_reference_scoped']),
        datasources: { ...upload.datasources, Lark: { ...scope, write: union(scope?.write, tables('file_reference')) } },
      } },
    }
  }
  if (module !== 'messenger') return base
  const old = base.datasources.Lark
  return {
    ...base,
    errors: { ...base.errors, ...errors },
    modules: union(base.modules, ['files']),
    blocks: union(base.blocks, ['delete']),
    datasources: {
      ...base.datasources,
      Lark: { ...old, read: union(old?.read, tables('msg_mention', 'msg_revision', 'msg_forward_item', 'msg_pin')), write: union(old?.write, tables('msg_mention', 'msg_revision', 'msg_forward_item', 'msg_pin', 'msg_message', 'msg_attachment', 'msg_upload')) },
    },
    readScopes: {
      ...base.readScopes,
      messenger__message_owner_subject: {
        fragments: ['messenger__message_windows'], blocks: ['read'],
        datasources: { Lark: { read: tables('msg_policy') } },
      },
      messenger__message_sender_subject: {
        fragments: ['organization__messenger_participant_label'], blocks: ['read', 'assert'],
        datasources: { Lark: { read: tables('tenant', 'member') } },
      },
    },
    writeScopes: {
      ...base.writeScopes,
      messenger__message_owner_subject: {
        fragments: ['messenger__message_owner_lock', 'messenger__message_commit', 'files__messenger_public_object', 'messenger__message_event_advance', 'files__messenger_release', 'files__messenger_forward_reference'],
        blocks: ['read', 'assert', 'update', 'executeFragment', 'create'],
        datasources: { Lark: {
          read: tables('msg_conversation', 'stored_object', 'managed_resource', 'file_reference'),
          write: tables('msg_conversation', 'stored_object', 'managed_resource', 'file_reference'),
        } },
      },
    },
  }
}

import type { CapabilityPolicy } from 'mokelay-server-core/utils/execution-context'

/** Docs state transitions live in DSL; shared ownership projections are written through Files. */
export function docsCapabilities(shared: CapabilityPolicy['errors']): CapabilityPolicy {
  const tables = (names: string[]) => names.map(name => 'feishu_admin.' + name)
  const writable = tables(['doc_space', 'doc_resource', 'doc_transfer', 'doc_policy', 'doc_event', 'doc_acl', 'doc_space_member', 'doc_ticket', 'doc_personal', 'doc_notification', 'doc_access_request', 'doc_link_session'])
  return { errors: shared,
    blocks: ['read', 'page', 'count', 'update', 'create', 'assert', 'executeFragment', 'randomId', 'delete'],
    modules: ['docs', 'files', 'platformjobs', 'audit'],
    datasources: { Lark: { read: [...writable, ...tables(['doc_share_link'])], write: writable } },
  }
}

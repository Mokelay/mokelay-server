import type { CapabilityPolicy, ReadScopeGrant, WriteScopeGrant } from 'mokelay-server-core/utils/execution-context'
import { fileErrors } from './file-errors'
import { fileScanErrors } from './file-scanner'

const tables = (names: readonly string[]) => names.map(name => `feishu_admin.${name}`)
const files = tables(['stored_object', 'managed_resource', 'file_upload', 'file_reference'])
const quota = tables(['tenant', 'member', 'department', 'member_department', 'scope_set', 'scope_member', 'scope_group', 'scope_department', 'user_group', 'user_group_member', 'quota_rule', 'quota_reservation'])
const messenger = tables(['msg_conversation', 'msg_participant', 'msg_upload'])
const lifecycle = tables(['audit_event', 'outbox_event', 'platform_job'])
const databaseClock = ['feishu_admin.current_database_time']
const scopedRead = [...files, ...quota, ...messenger, ...lifecycle]
// A locked read also requires write permission; the called module's own table
// policy still applies, so Files cannot write Audit/Jobs/Quota/Messenger tables.
const scopedWrite = [...files.filter(name => name !== 'feishu_admin.file_reference'), ...tables(['tenant', 'quota_rule', 'quota_reservation']), ...messenger, ...lifecycle]
const errors = { ...fileErrors, ...fileScanErrors,
  QUOTA_RULE_AMBIGUOUS: { statusCode: 409, message: '存在同优先级的冲突配额规则。' },
  QUOTA_EXCEEDED: { statusCode: 409, message: '文件字节数超出当前共享配额。' },
}
const extensions: Readonly<Record<string, CapabilityPolicy>> = {
  files: {
    errors,
    blocks: ['read', 'list', 'page', 'count', 'treeQuery', 'create', 'update', 'assert', 'executeFragment', 'randomId', 'currentTime', 'callDbFunction', 'secretCrypto', 'httpRequest', 'putObject', 'getObject'],
    modules: ['files', 'auth', 'organization', 'tasks', 'calendar', 'messenger', 'docs', 'platformadministration', 'platformjobs', 'audit'],
    datasources: { Lark: {
      read: files, write: files,
      functions: ['feishu_admin.resolve_file_upload_owner', 'feishu_admin.resolve_file_object_uploader_owner', ...databaseClock],
      writeFunctions: ['feishu_admin.lock_file_upload_tenant'],
    } },
    readScopes: {
      files__upload_subject: { fragments: ['files__upload_write_context'], blocks: ['read', 'assert'], datasources: { Lark: { read: tables(['file_upload']) } } },
    },
    writeScopes: {
      files__target_subject: {
        fragments: ['files__upload_create_scoped'],
        blocks: ['aggregate', 'assert', 'callDbFunction', 'create', 'currentTime', 'executeFragment', 'page', 'randomId', 'read', 'treeQuery'],
        datasources: { Lark: { read: scopedRead, write: scopedWrite, functions: databaseClock } },
      },
      files__upload_subject: {
        fragments: ['files__upload_cancel_scoped', 'files__upload_get_scoped', 'files__upload_complete_prepare_scoped', 'files__upload_complete_commit_scoped', 'files__upload_write_grant', 'files__upload_write_finish_scoped'],
        blocks: ['aggregate', 'assert', 'callDbFunction', 'create', 'executeFragment', 'page', 'randomId', 'read', 'secretCrypto', 'treeQuery', 'update'],
        datasources: { Lark: { read: scopedRead, write: scopedWrite, functions: databaseClock } },
      },
      files__object_read_subject: {
        fragments: ['files__object_bound_selection', 'files__bound_object_read_lock', 'organization__files_subject_tenant_lock'],
        blocks: ['read', 'assert', 'secretCrypto'],
        datasources: { Lark: { read: tables(['stored_object', 'managed_resource', 'tenant']), write: tables(['stored_object', 'managed_resource', 'tenant']) } },
      },
      files__object_uploader_subject: {
        fragments: ['organization__files_subject_tenant_lock', 'files__object_draft_rows'],
        blocks: ['read', 'count', 'assert', 'currentTime'],
        datasources: { Lark: { read: [...files, ...tables(['tenant'])], write: tables(['stored_object', 'managed_resource', 'file_upload', 'tenant']) } },
      },
    },
  },
  platformadministration: {
    errors, blocks: ['read', 'page', 'aggregate', 'treeQuery', 'create', 'update', 'assert', 'executeFragment'],
    modules: ['platformadministration', 'organization', 'files'],
    datasources: { Lark: { read: [...files, ...quota], write: tables(['quota_rule', 'quota_reservation']) } },
  },
  audit: {
    errors, blocks: ['create', 'randomId'], modules: ['audit'],
    datasources: { Lark: { read: [], write: tables(['audit_event']) } },
  },
  platformjobs: {
    errors, blocks: ['read', 'create', 'randomId', 'assert', 'executeFragment'], modules: ['platformjobs'],
    datasources: { Lark: { read: tables(['platform_job', 'outbox_event', 'admin_job']), write: tables(['platform_job', 'outbox_event']) } },
  },
}

const union = (left: readonly string[] = [], right: readonly string[] = []) => [...new Set([...left, ...right])]
function sources(base: CapabilityPolicy['datasources'], extra: CapabilityPolicy['datasources']): CapabilityPolicy['datasources'] {
  return Object.fromEntries(union(Object.keys(base), Object.keys(extra)).map(name => {
    const a = base[name], b = extra[name]
    return [name, { ...a, ...b, read: union(a?.read, b?.read), write: union(a?.write, b?.write), functions: union(a?.functions, b?.functions), writeFunctions: union(a?.writeFunctions, b?.writeFunctions) }]
  }))
}
function readScopes(base: CapabilityPolicy['readScopes'] = {}, extra: CapabilityPolicy['readScopes'] = {}): CapabilityPolicy['readScopes'] {
  const merged: Record<string, ReadScopeGrant> = { ...base }
  for (const [key, b] of Object.entries(extra)) {
    const a = base[key]
    const datasources = Object.fromEntries(union(Object.keys(a?.datasources ?? {}), Object.keys(b.datasources)).map(name => {
      const left = a?.datasources[name], right = b.datasources[name]
      return [name, { ...left, ...right, read: union(left?.read, right?.read), functions: union(left?.functions, right?.functions) }]
    }))
    merged[key] = { ...a, ...b, fragments: union(a?.fragments, b.fragments), blocks: union(a?.blocks, b.blocks), datasources }
  }
  return merged
}
function writeScopes(base: CapabilityPolicy['writeScopes'] = {}, extra: CapabilityPolicy['writeScopes'] = {}): CapabilityPolicy['writeScopes'] {
  const merged: Record<string, WriteScopeGrant> = { ...base }
  for (const [key, b] of Object.entries(extra)) {
    const a = base[key]
    merged[key] = { ...a, ...b, fragments: union(a?.fragments, b.fragments), blocks: union(a?.blocks, b.blocks), datasources: sources(a?.datasources ?? {}, b.datasources) }
  }
  return merged
}

/** Ordinary authenticated Files business only. The host chooses this policy
 * after protocol authentication; service/operator/Worker policies are separate.
 * No context or application import is needed for release preflight. Existing
 * offboarding, retention and import capabilities are preserved without mutation. */
export function augmentFilesRuntimeCapabilities(module: string, base: CapabilityPolicy): CapabilityPolicy {
  const extra = extensions[module]
  if (module === 'organization' || module === 'auth') return { ...base, errors: { ...base.errors, FILE_UNAVAILABLE: fileErrors.FILE_UNAVAILABLE } }
  if (module === 'messenger') return { ...base, errors: { ...base.errors, FILE_SCAN_OBSOLETE: fileScanErrors.FILE_SCAN_OBSOLETE } }
  if (module === 'contacts') return { ...base, errors: { ...base.errors, EXTERNAL_RELATION_REQUIRED: { statusCode: 403, message: '需要已建立的外部联系关系。' } } }
  if (!extra) return base
  return { ...base, errors: { ...base.errors, ...extra.errors }, blocks: union(base.blocks, extra.blocks), modules: union(base.modules, extra.modules),
    datasources: sources(base.datasources, extra.datasources), readScopes: readScopes(base.readScopes, extra.readScopes), writeScopes: writeScopes(base.writeScopes, extra.writeScopes) }
}

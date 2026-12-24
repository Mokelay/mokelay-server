import { requestSource } from '../local-development'
import { messengerContentError } from './messenger-content-error'
import { isCalendarBookingEntry, resolveCalendarBookingCapabilities, isCalendarEventEntry, augmentCalendarEventCapabilities } from './calendar-event-runtime'
import { isCalendarCollaborationEntry, augmentCalendarCollaborationCapabilities, isCalendarEventsEntry, resolveCalendarCollaborationCapabilities, calendarServiceActor } from './calendar-collaboration'
import { isCalendarDeviceEntry, calendarDeviceActor, resolveCalendarDeviceCapabilities } from './calendar-room-devices'
import { isCalendarRoomEntry, augmentCalendarRoomCapabilities } from './calendar-rooms-runtime'
import { isCalendarBaseEntry, augmentCalendarBaseCapabilities } from './calendar-base'
import { isTasksTemplateEntry, augmentTasksTemplateCapabilities } from './tasks-templates-runtime'
import { isTasksFieldEntry, augmentTasksFieldCapabilities } from './tasks-fields-runtime'
import { isTasksSubscriptionEntry, augmentTasksSubscriptionCapabilities, isTasksSyncEntry, resolveTasksSubscriptionCapabilities, tasksEventActor } from './tasks-subscriptions'
import { isTasksGrantEntry, augmentTasksGrantCapabilities } from './tasks-grants-runtime'
import { resolveTasksCardCapabilities, resolveTasksCardTarget, tasksCardMember, calendarCardMember } from './tasks-card-worker'
import { isTasksSettingsEntry, augmentTasksSettings } from './tasks-settings'
import { isTasksCollaborationEntry, augmentTasksCollaborationCapabilities } from './tasks-collaboration'
import { isMessengerOrganizationEntry, resolveMessengerOrganizationCapabilities, verifyMessengerOrganizationEvent } from './messenger-organization-runtime'
import { isMessengerAdminEntry, augmentMessengerAdminCapabilities } from './messenger-admin-runtime'
import { isMessengerScanEntry } from './messenger-m2-scan'
import { isMessengerBulletinEntry, isMessengerCsvEntry, isMessengerCsvPath, messengerBulletinContext, augmentMessengerBulletinCapabilities, sendMessengerCsv, failMessengerCsv } from './messenger-bulletin-runtime'
import { isMessengerRetentionEntry, isMessengerRetentionServiceEntry, augmentMessengerRetentionCapabilities, resolveMessengerRetentionCapabilities } from './messenger-retention-runtime'
import { resolveMessengerGroupCredential } from './messenger-group-credential'
import { isMessengerIngestEntry, resolveMessengerIngestCapabilities, messengerIngestActor } from './messenger-m2-ingest'
import { isMessengerGroupEntry } from './messenger-group-entry'
import { augmentMessengerGroupCapabilities } from './messenger-group-capabilities'
import { isMessengerPushEntry, augmentMessengerPushCapabilities, resolveMessengerPushCapabilities, resolveMessengerPushCredential, resolveMessengerPushTarget, messengerPushTenantPolicies, larkPushChannels } from './messenger-push-runtime'
import { isMessengerAlertEntry } from './messenger-alert-entry'
import { augmentMessengerAlertCapabilities, resolveMessengerAlertJobCapabilities } from './messenger-alert-capabilities'
import { augmentMessengerM3Capabilities } from './messenger-m3-capabilities'
import { resolveMessengerTicketCredential } from './messenger-m3-credential'
import { isMessengerM4SessionEntry } from './messenger-m4-entry'
import { augmentMessengerM4Capabilities } from './messenger-m4-capabilities'
import { isMessengerM2SessionEntry } from './messenger-m2-entry'
import { isMessengerM3SessionEntry } from './messenger-m3-entry'
import { augmentMessengerM2Capabilities } from './messenger-m2-capabilities'
import { isMessengerReadEntry, augmentMessengerReadCapabilities } from './messenger-read-runtime'
import { augmentMessengerM1Capabilities } from './messenger-m1-capabilities'
import { wakeMessenger } from './messenger-wakeup'
import { isMessengerM1SessionEntry } from './messenger-m1-entry'
import { resolveMessengerListSnapshotCapabilities } from './messenger-list-snapshot-capabilities'
import { fileJobRetryCapabilities } from './file-job-retry-capabilities'
import { larkContactsAdapters } from './contacts-adapters'
import { resolveDocsExtrasCapabilities, isDocsExtrasEntry, isDocsExportEntry, augmentDocsExtrasCapabilities } from './docs-extras'
import { resolveDocsConversionTarget } from './docs-conversion'
import { resolveDocsCompactCapabilities, isDocsContentEntry, augmentDocsContentCapabilities } from './docs-content-runtime'
import { isDocsResourceEntry, augmentDocsResourceCapabilities, resolveDocsPurgeCapabilities } from './docs-resources'
import { isDocsLinkEntry, isDocsPublicEntry, handleDocsPublic, resolveDocsLinkCapabilities, augmentDocsLinkCapabilities } from './docs-links'
import { isDocsBaseEntry, augmentDocsBaseCapabilities } from './docs-base'
import { docsCapabilities } from './docs-runtime'
import { contactsCapabilities, contactsErrors } from './contacts-runtime'
import { tasksCapabilities, isTasksListEntry, augmentTasksListCapabilities } from './tasks-runtime'
import { isTasksCommandEntry, augmentTasksCommandCapabilities } from './tasks-command-runtime'
import { calendarCapabilities } from './calendar-runtime'
import { messengerCapabilities } from './messenger-runtime'
import { organizationCapabilities, organizationErrors, resolveOrganizationDns } from './organization-runtime'
import { resolveLarkObjectReader, larkObjectStorageConfiguration } from './object-storage'
import { isMessengerAttachmentEntry, larkFileProtocolPolicy, prepareLarkFileProtocol, isLarkFileProtocolPath } from './file-protocol'
import { failLarkFileProtocol } from './file-errors'
import { augmentFilesDomainCapabilities } from './files-domain-capabilities'
import { augmentFilesRuntimeCapabilities } from './files-runtime-capabilities'
import { resolveFilesScanCapabilities } from './files-scan-capabilities'
import { createFileGcObjectRemover } from './file-gc-storage'
import { fileGcCapabilities } from './file-gc-capabilities'
import { fileCandidateSweepCapabilities } from './file-candidate-sweep-capabilities'
import { resolveFileRetentionRecheckCapabilities, augmentFileRetentionRecheckEnqueueCapabilities } from './file-retention-recheck-capabilities'
import { resolveMessengerMediaCapabilities } from './messenger-media-capabilities'
import { resolveLarkFileCredential, resolveLarkFileHttpTarget, resolveLarkMediaCredential, resolveLarkMediaHttpTarget, resolveLarkFileObjectMetadata, resolveLarkFileObjectWriter, checkedFileDownloadSelection, sendLarkFileDownload } from './file-host'
import { ensureLarkMysqlRuntime } from './mysql-runtime'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { createHash, createHmac, hkdfSync, randomUUID, timingSafeEqual } from 'node:crypto'
import { approvedAuthProvider, resolveLarkTotp } from './credentials'
import { resolveLarkFederationProfile, resolveLarkSsoMaterial } from './federation'
import { larkSsoProtocolPolicy, prepareLarkSsoCallback, finishLarkSsoCallback } from './sso-protocol'
import { larkServicePolicy, larkServiceRegistry } from './service-config'
import { verifyServiceRequest } from '../service-identity'
import { handleLarkPreflight, isLarkApi } from './cors'
import { larkApiOrigin, larkPublicOrigins } from './origins'
import { larkStaffConfiguration, larkStaffPolicy } from './staff-config'
import { verifyStaffRequest } from '../staff-event'
import { defineEventHandler, getCookie, getHeader, getQuery, readBody, getRouterParam, setResponseHeader, setResponseStatus } from 'h3'
import { assetDigest, loadApplicationRelease, type ApplicationSnapshot } from 'mokelay-server-core/utils/application-release'
import { createExecutionContext, type CapabilityPolicy, type ExecutionContext } from 'mokelay-server-core/utils/execution-context'
import { executeApiJson, executeFragmentCommand } from 'mokelay-server-core/utils/orchestration'
import { mokelayError, moduleError, toMokelayErrorResponse } from 'mokelay-server-core/utils/mokelay-error'
import type { OrchestrationHandlerOptions } from 'mokelay-server-core/utils/orchestration-schema'

/** Node artifacts use Nitro's bundled raw assets; local tests can inject their asset reader. */
export async function readLarkAsset(path: string): Promise<string | Uint8Array> {
  if (!/^(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_.-]+\.json$/.test(path) || path.split('/').includes('..')) throw mokelayError('APPLICATION_RELEASE_INVALID', '资产路径无效。', 503)
  if (process.env.LARK_ASSET_DIR) return await readFile(resolve(process.env.LARK_ASSET_DIR, path))
  let runtime: { useStorage?: (base: string) => { getItemRaw: (key: string) => Promise<unknown> } } | undefined
  try { runtime = await import('nitropack/runtime') as unknown as typeof runtime } catch { /* Outside Nitro: source checkout. */ }
  if (runtime?.useStorage) {
    const value = await runtime.useStorage('assets:server').getItemRaw(`lark/${path}`)
    if (typeof value === 'string' || value instanceof Uint8Array) return value
    throw mokelayError('APPLICATION_RELEASE_INVALID', '发布资产缺失。', 503)
  }
  return await readFile(resolve(process.cwd(), 'server/assets/lark', path))
}

// Host policy is deliberately separate from mutable DSL and client input.
export const authErrors = {
  SSO_NOT_AVAILABLE: { statusCode: 503, message: '当前企业单点登录不可用。' },
  SSO_CONFIGURATION_UNVERIFIED: { statusCode: 409, message: '身份源当前配置尚未通过实际协议验证。' },
  INVALID_SSO_RESPONSE: { statusCode: 400, message: '身份源响应验证失败。' },
  SSO_REPLAYED: { statusCode: 409, message: '协议响应已消费。' },
  FEDERATED_ACCOUNT_NOT_FOUND: { statusCode: 403, message: '此身份源主体没有可用的既有账号绑定。' },
  SSO_TRANSACTION_EXPIRED: { statusCode: 410, message: '单点登录事务已到期或取消。' },
  SSO_TEST_NOT_VERIFIED: { statusCode: 409, message: '没有当前身份源配置的有效测试结果。' },
  INVALID_TEST_ACCOUNT: { statusCode: 403, message: '测试账号不在当前允许范围或没有有效绑定。' },
  FEDERATED_BINDING_CONFLICT: { statusCode: 409, message: '联邦主体或成员已有归属，不能覆盖。' },
  INVALID_PROVIDER_CONFIGURATION: { statusCode: 400, message: '身份源配置不符合协议契约。' },
  UNSAFE_IDP_ENDPOINT: { statusCode: 403, message: '身份源端点或凭据未获宿主批准。' },
  PROVIDER_NOT_VISIBLE: { statusCode: 404, message: '身份源不存在或不在当前管理范围。' },
  SSO_REDIRECT_UNAVAILABLE: { statusCode: 409, message: '跳转凭据仅返回一次，请创建新的认证事务。' },
  INVALID_STAFF_PROOF: { statusCode: 401, message: '工作人员身份、会话或新鲜 MFA 无效。' },
  SUPPORT_ACCESS_DENIED: { statusCode: 403, message: '当前工作人员没有有效恢复审核权限。' },
  TRUSTED_VERIFICATION_REQUIRED: { statusCode: 403, message: '需要有效的工单授权及独立核验。' },
  RECOVERY_WORK_CASE_UNAVAILABLE: { statusCode: 503, message: '受控恢复工单服务暂不可用。' },
  RECOVERY_STATE_INVALID: { statusCode: 409, message: '恢复申请当前不能执行此操作。' },
  RECOVERY_EXPIRED: { statusCode: 410, message: '恢复申请已到期。' },
  RECOVERY_NOT_APPROVED: { statusCode: 403, message: '恢复申请尚未取得当前所需的有效独立批准。' },
  REVIEW_ALREADY_STARTED: { statusCode: 409, message: '审签开始后不能改变恢复目标或动作。' },
  DUPLICATE_REVIEW: { statusCode: 409, message: '同一审核人员不能重复审签。' },
  RECOVERY_LOOKUP_UNAVAILABLE: { statusCode: 409, message: '查询秘密只返回一次，请保管原响应。', detailsSchema: { type: 'object', properties: { request_id: { type: 'string', format: 'uuid' } }, required: ['request_id'], additionalProperties: false } },
  RECOVERY_GRANT_UNAVAILABLE: { statusCode: 409, message: '恢复授权秘密只返回一次，请重新验证联系渠道后领取。', detailsSchema: { type: 'object', properties: { grant_id: { type: 'string', format: 'uuid' } }, required: ['grant_id'], additionalProperties: false } },
  NATIVE_UNAVAILABLE: { statusCode: 503, message: '原生客户端认证暂未配置。' },
  NATIVE_REQUEST_NOT_VISIBLE: { statusCode: 404, message: '原生授权事务不可见。' },
  NATIVE_CODE_UNAVAILABLE: { statusCode: 409, message: '单次授权码已签发，请重新发起原生授权。' },
  INVALID_NATIVE_GRANT: { statusCode: 400, message: '授权码、PKCE 或刷新凭据无效。' },
  NATIVE_APPROVAL_REQUIRED: { statusCode: 403, message: '需要当前浏览器的新鲜认证和明确批准。' },
  DEVICE_BLOCKED: { statusCode: 403, message: '当前设备不可用于登录。' },
  DEVICE_LIMIT_REACHED: { statusCode: 409, message: '有效设备会话已达策略上限。' },
  INVALID_ARGUMENT: { statusCode: 400, message: '请求参数不符合接口契约。' },
  QR_SECRET_UNAVAILABLE: { statusCode: 409, message: '二维码秘密仅显示一次，请重新创建。', detailsSchema: { type: 'object', properties: { challenge_id: { type: 'string', format: 'uuid' } }, required: ['challenge_id'], additionalProperties: false } },
  QR_UNAVAILABLE: { statusCode: 503, message: '扫码登录暂未配置。' },
  QR_NOT_APPROVED: { statusCode: 409, message: '二维码尚未获当前账号批准。' },
  QR_ALREADY_CONSUMED: { statusCode: 409, message: '二维码已消费或不再允许修改。' },
  INVITATION_UNAVAILABLE: { statusCode: 404, message: '邀请不可用。' },
  INVALID_INVITATION_SCOPE: { statusCode: 403, message: '邀请的成员或部门范围无效。' },
  MEMBER_OWNERSHIP_CONFLICT: { statusCode: 409, message: '成员已有其他登录归属，不能覆盖。' },
  DIRECTED_IDENTITY_MISMATCH: { statusCode: 403, message: '已验证身份与定向邀请不匹配。' },
  INVALID_REQUEST_STATE: { statusCode: 409, message: '加入申请当前不能执行此操作。' },
  REQUEST_NOT_VISIBLE: { statusCode: 404, message: '加入申请不可见。' },
  INVITATION_SECRET_UNAVAILABLE: { statusCode: 409, message: '邀请秘密仅返回一次，请撤销后重新创建。', detailsSchema: { type: 'object', properties: { invitation_id: { type: 'string', format: 'uuid' } }, required: ['invitation_id'], additionalProperties: false } },
  NEW_CHANNEL_NOT_VERIFIED: { statusCode: 403, message: '新渠道尚未在当前流程完成相应用途的验证。' },
  CONTACT_EDIT_FORBIDDEN: { statusCode: 403, message: '当前角色权限及范围不允许修改此成员的联系方式。' },
  FORBIDDEN: { statusCode: 403, message: '当前权限及管理范围不允许访问此资源。' },
  RECOVERY_ADMIN_NOT_VERIFIED: { statusCode: 409, message: '恢复管理员尚未完成当前独立密码和 TOTP 的有效演练。' },
  ACCOUNT_CLOSED: { statusCode: 403, message: '已关闭账号不能通过安全锁定接口恢复。' },
  INVALID_ACCOUNT_STATE: { statusCode: 409, message: '当前账号状态不允许此安全锁定操作。' },
  PRIVILEGE_ESCALATION_DENIED: { statusCode: 403, message: '不能管理权限层级高于自己的账号。' },
  SESSION_NOT_VISIBLE: { statusCode: 404, message: '设备会话不属于当前账号。' },
  INVALID_REVOKE_SCOPE: { statusCode: 400, message: '退出范围与设备参数不匹配。' },
  INVALID_CURSOR: { statusCode: 400, message: '游标无效、过期或不属于当前查询。' },
  CONTACT_NOT_VERIFIED: { statusCode: 409, message: '账号绑定的通知渠道暂不可验证。' },
  SESSION_REVOKED: { statusCode: 401, message: '会话已撤销。' },
  SESSION_EXPIRED: { statusCode: 401, message: '会话已到期。' },
  TOKEN_REUSE_DETECTED: { statusCode: 401, message: '检测到过期令牌复用，此凭据所属的账号会话已撤销。' },
  ACCOUNT_RESTRICTED: { statusCode: 403, message: '当前账号不可用于登录。' },
  ADMIN_ACCESS_DENIED: { statusCode: 403, message: '当前账号没有有效管理员任职。' },
  METHOD_NOT_ALLOWED: { statusCode: 403, message: '当前策略不允许此认证方式。' },
  SSO_REQUIRED: { statusCode: 403, message: '当前账号需要使用企业单点登录。' },
  INVALID_CREDENTIALS: { statusCode: 400, message: '账号或密码不正确。' },
  SOURCE_COOLDOWN: { statusCode: 429, message: '此账号来源暂处于冷却期。' },
  POLICY_STATE_INVALID: { statusCode: 500, message: '策略状态校验失败。' },
  INVALID_POLICY: { statusCode: 400, message: '策略规则或作用范围无效。' },
  PUBLISHED_VERSION_IMMUTABLE: { statusCode: 409, message: '已发布的策略版本不可修改。' },
  PREVIEW_STALE: { statusCode: 409, message: '预览已失效，请重新计算。' },
  POLICY_WOULD_LOCK_OUT: { statusCode: 409, message: '策略会使认证或恢复路径不可用。' },
  POLICY_UNAVAILABLE: { statusCode: 409, message: '当前认证策略暂不可安全计算。' },
  PROOF_REQUIRED: { statusCode: 403, message: '需要有效认证证明。' },
  ACCOUNT_OUTSIDE_PROOF: { statusCode: 403, message: '账号不在当前证明范围内。' },
  INVALID_FLOW_STATE: { statusCode: 409, message: '当前认证流程不允许此操作。' },
  INVALID_VERIFICATION: { statusCode: 400, message: '验证未通过。' },
  MFA_REQUIRED: { statusCode: 403, message: '需要当前策略要求的独立认证因子。' },
  MFA_REQUIRED_BY_POLICY: { statusCode: 403, message: '当前企业策略或恢复管理员职责要求保留 MFA。' },
  FACTOR_REPLAYED: { statusCode: 409, message: '此认证因子已被消费。' },
  INVALID_ENROLLMENT_STATE: { statusCode: 409, message: '绑定凭证不属于当前流程或状态不允许此操作。' },
  ENROLLMENT_IN_PROGRESS: { statusCode: 409, message: '已有待完成的认证器绑定。' },
  ENROLLMENT_EXPIRED: { statusCode: 410, message: '认证器绑定已到期。' },
  RECOVERY_BATCH_STALE: { statusCode: 409, message: '恢复码批次已失效。' },
  VAULT_UNAVAILABLE: { statusCode: 503, message: '认证密钥服务暂不可用。' },
  ONE_TIME_RESULT_UNAVAILABLE: { statusCode: 409, message: '一次性凭据无法重新展示，请按当前流程重新验证。', detailsSchema: { type: 'object', required: ['batch_id', 'next_action'], additionalProperties: false, properties: { batch_id: { type: 'string', format: 'uuid' }, next_action: { const: 'ACK_RECOVERY_CODES' } } } },
  PASSWORD_ALREADY_SET: { statusCode: 409, message: '账号已设置密码，请使用改密流程。' },
  PASSWORD_POLICY_REJECTED: { statusCode: 400, message: '密码不符合长度或泄露口令检查要求。' },
  PASSWORD_SCREEN_UNAVAILABLE: { statusCode: 503, message: '密码安全检查暂不可用。' },
  PROOF_STALE: { statusCode: 403, message: '认证证明已到期或版本发生变化。' },
  PURPOSE_MISMATCH: { statusCode: 409, message: '授权用途、目标或参数与当前流程不符。' },
  GRANT_EXPIRED: { statusCode: 410, message: '一次性授权已到期。' },
  GRANT_CONSUMED: { statusCode: 409, message: '一次性授权已消费。' },
  UNSUPPORTED_REGION: { statusCode: 400, message: '此联系方式不支持自主注册。' },
  RATE_LIMITED: { statusCode: 429, message: '发送次数已达上限。', detailsSchema: { type: 'object', required: ['retry_at'], additionalProperties: false, properties: { retry_at: { type: 'string', format: 'date-time' } } } },
  RESEND_TOO_EARLY: { statusCode: 429, message: '尚未到重发时间。', detailsSchema: { type: 'object', required: ['retry_at'], additionalProperties: false, properties: { retry_at: { type: 'string', format: 'date-time' } } } },
  CHALLENGE_NOT_VISIBLE: { statusCode: 404, message: '验证码挑战不可见。' },
  CHALLENGE_CONSUMED: { statusCode: 409, message: '验证码已经消费。' },
  ACCOUNT_LIMIT_REACHED: { statusCode: 409, message: '账号候选超过支持的上限。' },
  CHALLENGE_EXPIRED: { statusCode: 410, message: '验证码挑战已到期。' },
  CONSENT_REQUIRED: { statusCode: 409, message: '当前用途需要主动协议确认。' },
  AGREEMENT_VERSION_CHANGED: { statusCode: 409, message: '协议版本已变化，请读取后重新确认。' },
  INVALID_SERVICE_SIGNATURE: { statusCode: 401, message: '服务身份或供应商签名无效。' },
  INVALID_EVENT_TIME: { statusCode: 400, message: '供应商事件时间超出有效窗口。' },
  UNKNOWN_PROVIDER_MESSAGE: { statusCode: 409, message: '供应商消息尚未登记，请重试回执。' },
  DELIVERY_EXPIRED: { statusCode: 410, message: '投递或其认证流程已失效。' },
  INVALID_DELIVERY_STATE: { statusCode: 409, message: '只有失败投递允许人工重试。' },
  DELIVERY_PAYLOAD_UNAVAILABLE: { statusCode: 409, message: '投递载荷已清理，不能重新发送。' },
  DELIVERY_NOT_VISIBLE: { statusCode: 404, message: '认证投递记录不可见。' },
  DELIVERY_PAYLOAD_INVALID: { statusCode: 400, message: '认证投递候选结果无效。' },
  DELIVERY_LEASE_LOST: { statusCode: 409, message: '投递任务领取已失效。' },
  DELIVERY_RETRIES_EXHAUSTED: { statusCode: 409, message: '投递已达到五次尝试上限。' },
  UNAUTHENTICATED: { statusCode: 401, message: '浏览器或账号凭证无效。' },
  INVALID_ACCOUNT_HINT: { statusCode: 400, message: '账号提示无效或已到期。' },
  QR_NOT_VISIBLE: { statusCode: 404, message: '二维码挑战不可见。' },
  QR_EXPIRED: { statusCode: 410, message: '二维码挑战已到期。' },
  VERSION_CONFLICT: { statusCode: 409, message: '版本已变化，请重新读取。' },
  CSRF_INVALID: { statusCode: 403, message: 'CSRF 证明或请求来源无效。' },
  FLOW_NOT_VISIBLE: { statusCode: 404, message: '认证流程不可见。' },
  FLOW_EXPIRED: { statusCode: 410, message: '认证流程已到期。' },
  IDEMPOTENCY_CONFLICT: { statusCode: 409, message: '同一幂等键对应不同请求。' },
  OPERATION_IN_PROGRESS: { statusCode: 409, message: '同键操作尚未完成。' },
} as const
const authTables = ['account_recovery_request', 'account_recovery_review', 'account_recovery_execution', 'auth_policy_preview', 'native_auth_request', 'managed_device', 'tenant_account_identifier', 'security_policy', 'security_policy_version', 'policy_binding', 'sso_auth_transaction', 'auth_flow_account', 'auth_rate_limit_bucket', 'login_identifier', 'auth_consent', 'browser_session', 'auth_flow', 'auth_grant', 'auth_challenge', 'auth_idempotency', 'qr_login_challenge', 'auth_delivery', 'auth_delivery_receipt', 'native_access_token', 'session_refresh_token', 'login_session', 'tenant_account', 'account_notification_preference', 'account_consent'].map(table => `feishu_admin.${table}`)
const larkBaseCapabilities = (module: string, context?: ExecutionContext): CapabilityPolicy => {
  if (context?.operator) {
    if (context.entrypoint !== 'internal' || context.operator.policy !== 'platform.jobs.retry') return { blocks: [], modules: [], datasources: {} }
    const failures = {
      JOB_NOT_FOUND: { statusCode: 404, message: '任务不存在。' },
      JOB_RETRY_CONFLICT: { statusCode: 409, message: '任务版本已变化。' },
      JOB_RETRY_NOT_DEAD: { statusCode: 409, message: '仅可恢复死信任务。' },
      JOB_RETRY_LIMIT: { statusCode: 409, message: '人工恢复次数已达上限。' },
      JOB_RETRY_UNSUPPORTED: { statusCode: 400, message: '此任务须使用所属模块的恢复流程。' },
      JOB_RETRY_EXPIRED: { statusCode: 410, message: '原始业务请求已过期。' },
      JOB_RETRY_DOMAIN_STATE: { statusCode: 409, message: '当前业务状态不允许恢复此任务。' },
      JOB_RETRY_KEY_CONFLICT: { statusCode: 409, message: '同一恢复键对应不同参数或操作者。' },
    }
    const filePolicy = fileJobRetryCapabilities(module, context)
    if (filePolicy) return filePolicy
    const shared = { errors: { ...authErrors, ...failures }, modules: ['platformjobs', 'auth', 'audit', 'files', 'messenger'] }
    if (module === 'platformjobs') return { ...shared, blocks: ['read', 'create', 'update', 'currentTime', 'assert', 'executeFragment'],
      datasources: { Lark: { read: ['feishu_admin.platform_job', 'feishu_admin.platform_consumer_receipt'], write: ['feishu_admin.platform_job', 'feishu_admin.platform_consumer_receipt'] } } }
    if (module === 'auth') return { ...shared, modules: ['auth'], blocks: ['read', 'update', 'assert', 'executeFragment', 'currentTime'],
      datasources: { Lark: { read: ['feishu_admin.account_recovery_request'], write: ['feishu_admin.account_recovery_request'] } } }
    if (module === 'audit') return { ...shared, modules: ['audit'], blocks: ['create', 'randomId'],
      datasources: { Lark: { read: [], write: ['feishu_admin.auth_event'] } } }
    return { blocks: [], modules: [], datasources: {} }
  }
  if (context?.job?.workerRole && context.job.workerRole !== 'default') {
    const denied = { blocks: [], modules: [], datasources: {} }
    if (context.entrypoint !== 'worker' || context.job.workerRole !== 'auth_retention' || context.job.kind !== 'auth.retention' || context.job.phase !== 'commit') return denied
    const shared = { errors: authErrors, modules: ['auth', 'audit'] }
    if (module === 'auth') return { ...shared, blocks: ['list', 'update', 'currentTime', 'assert', 'executeFragment'],
      datasources: { Lark: { read: ['feishu_admin.auth_delivery', 'feishu_admin.account_recovery_request'], write: ['feishu_admin.auth_delivery', 'feishu_admin.account_recovery_request'] } } }
    if (module === 'audit') return { ...shared, modules: ['audit'], blocks: ['list', 'delete', 'currentTime', 'assert', 'executeFragment'],
      datasources: { Lark: { read: ['feishu_admin.auth_event'], write: ['feishu_admin.auth_event'] } } }
    return denied
  }
  if (context?.job?.kind === 'contacts.channel_sync') {
    const denied = { blocks: [], modules: [], datasources: {} }
    if (context.entrypoint !== 'worker' || context.job.phase !== 'commit') return denied
    const errors = { ...authErrors, ...organizationErrors, ...contactsErrors }
    if (module === 'contacts') return { errors, blocks: ['read', 'create', 'update', 'currentTime', 'randomId', 'assert', 'executeFragment'],
      modules: ['contacts', 'auth', 'organization'], datasources: { Lark: { read: ['feishu_admin.ct_verified_channel'], write: ['feishu_admin.ct_verified_channel'] } } }
    if (module === 'auth') return { errors, blocks: ['read', 'callDbFunction', 'assert', 'executeFragment'], modules: ['auth'],
      datasources: { Lark: { read: ['feishu_admin.tenant_account'], write: [], functions: ['feishu_admin.read_contact_account_channels'] } } }
    if (module === 'organization') return { errors, blocks: ['read', 'assert', 'executeFragment'], modules: ['organization'],
      datasources: { Lark: { read: ['feishu_admin.tenant'], write: [] } } }
    return denied
  }
  if (context?.protocol) {
    const tables = (names: string[]) => names.map(name => `feishu_admin.${name}`)
    if (!['auth.sso.oidc', 'auth.sso.saml'].includes(context.protocol.binding)) return { blocks: [], modules: [], datasources: {} }
    const shared = { errors: authErrors, modules: ['auth', 'organization', 'audit'] }
    if (module === 'auth') return { ...shared, routingFragments: ['auth__sso_callback_route'],
      blocks: ['read', 'page', 'count', 'create', 'update', 'delete', 'currentTime', 'randomId', 'assert', 'executeFragment', 'secretCrypto', 'callDbFunction', 'federationVerify'],
      datasources: { Lark: { read: tables(['identity_provider', 'sso_auth_transaction', 'sso_replay_record', 'member_federated_identity', 'auth_flow', 'auth_flow_account', 'tenant_account']), write: tables(['sso_auth_transaction', 'sso_replay_record', 'auth_flow', 'auth_flow_account']), functions: ['feishu_admin.resolve_sso_state_route', 'feishu_admin.current_app_tenant_id'] } } }
    if (module === 'organization') return { ...shared, modules: ['organization'], blocks: ['read', 'page', 'count', 'treeQuery', 'assert', 'executeFragment', 'currentTime'],
      datasources: { Lark: { read: tables(['tenant', 'member', 'department', 'member_department', 'user_group', 'user_group_member', 'scope_set', 'scope_member', 'scope_department', 'scope_group']), write: [] } } }
    if (module === 'audit') return { ...shared, modules: ['audit'], blocks: ['create', 'randomId'], datasources: { Lark: { read: [], write: tables(['auth_event']) } } }
    return { blocks: [], modules: [], datasources: {} }
  }
  if (context?.staff) {
    const tables = (names: string[]) => names.map(name => `feishu_admin.${name}`)
    const shared = { errors: authErrors, modules: ['auth', 'organization', 'audit', 'platformjobs'] }
    if (module === 'auth') return { ...shared,
      routingFragments: ['auth__recovery_target_route', 'auth__recovery_support_request_route'],
      blocks: ['read', 'page', 'count', 'create', 'update', 'upsert', 'delete', 'currentTime', 'randomId', 'assert', 'executeFragment', 'secretCrypto', 'httpRequest', 'callDbFunction'],
      datasources: { Lark: { read: tables(['support_reviewer', 'account_recovery_request', 'account_recovery_review', 'auth_recovery_admin', 'tenant_account', 'tenant_account_identifier', 'login_identifier', 'auth_idempotency', 'auth_delivery']),
        write: tables(['account_recovery_request', 'account_recovery_review', 'auth_idempotency', 'auth_delivery']), functions: ['feishu_admin.resolve_recovery_target_route'] } } }
    if (module === 'organization') return { ...shared, modules: ['organization'], blocks: ['read', 'page', 'count', 'assert', 'executeFragment', 'currentTime'],
      datasources: { Lark: { read: tables(['tenant', 'member', 'tenant_owner', 'admin_role', 'admin_assignment']), write: [] } } }
    if (module === 'audit') return { ...shared, modules: ['audit'], blocks: ['create', 'randomId'], datasources: { Lark: { read: [], write: tables(['auth_event']) } } }
    if (module === 'platformjobs') return { ...shared, modules: ['platformjobs'], blocks: ['create'], datasources: { Lark: { read: [], write: tables(['platform_job']) } } }
    return { blocks: [], modules: [], datasources: {} }
  }
  if (context?.job?.phase === 'reserve') {
    if (context.job.kind !== 'auth.delivery') return { blocks: [], modules: [], datasources: {} }
    if (module === 'auth') return { errors: authErrors, blocks: ['read', 'update', 'currentTime', 'assert', 'executeFragment'], modules: ['auth', 'platformjobs'],
      datasources: { Lark: { read: ['auth_delivery', 'auth_flow', 'auth_challenge'].map(name => `feishu_admin.${name}`), write: ['feishu_admin.auth_delivery'] } } }
    if (module === 'platformjobs') return { errors: authErrors, blocks: ['read', 'assert'], modules: ['platformjobs'],
      datasources: { Lark: { read: ['feishu_admin.platform_job'], write: [] } } }
    return { blocks: [], modules: [], datasources: {} }
  }
  if (context?.service) {
    const shared = { errors: authErrors, modules: ['auth', 'audit', 'platformjobs'] }
    const tables = (names: string[]) => names.map(name => `feishu_admin.${name}`)
    if (module === 'auth') {
      const owned = tables(['auth_delivery', 'auth_delivery_receipt', 'auth_challenge', 'auth_flow', 'auth_idempotency'])
      return { ...shared, blocks: ['currentTime', 'executeFragment', 'read', 'count', 'create', 'update', 'upsert', 'delete', 'randomId', 'assert'],
        datasources: { Lark: { read: owned, write: owned } } }
    }
    if (module === 'audit') return { ...shared, modules: ['audit'], blocks: ['create', 'randomId'],
      datasources: { Lark: { read: [], write: tables(['auth_event']) } } }
    if (module === 'platformjobs') return { ...shared, modules: ['platformjobs'], blocks: ['read', 'count', 'create', 'currentTime', 'assert', 'randomId'],
      datasources: { Lark: { read: tables(['platform_job']), write: tables(['platform_job']) } } }
    return { blocks: [], modules: [], datasources: {} }
  }
  if (module === 'platformjobs') return { errors: { ...authErrors, ...organizationErrors }, blocks: ['create', 'read', 'update', 'upsert', 'page', 'count', 'assert', 'currentTime', 'randomId', 'executeFragment'], modules: ['platformjobs'], datasources: { Lark: { read: ['feishu_admin.platform_job', 'feishu_admin.outbox_event', 'feishu_admin.admin_job', 'feishu_admin.admin_job_item'], write: ['feishu_admin.platform_job', 'feishu_admin.outbox_event', 'feishu_admin.admin_job', 'feishu_admin.admin_job_item'] } } }
  if (module === 'audit') return { blocks: ['create', 'randomId', 'count', 'currentTime', 'read', 'page', 'executeFragment', 'assert'], modules: ['audit'], datasources: { Lark: { read: ['feishu_admin.auth_event', 'feishu_admin.audit_event', 'feishu_admin.login_event'], write: ['feishu_admin.auth_event', 'feishu_admin.login_event', 'feishu_admin.audit_event'] } } }
  if (module === 'tasks') return tasksCapabilities({ ...authErrors, ...organizationErrors })
  if (module === 'contacts') return contactsCapabilities({ ...authErrors, ...organizationErrors })
  if (module === 'calendar') return calendarCapabilities({ ...authErrors, ...organizationErrors })
  if (module === 'messenger') return messengerCapabilities({ ...authErrors, ...organizationErrors })
  if (module === 'docs') return docsCapabilities({ ...authErrors, ...organizationErrors })
  if (module === 'files') return {
    errors: { ...authErrors, ...organizationErrors },
    blocks: ['read', 'page', 'create', 'update', 'upsert', 'currentTime', 'randomId', 'assert', 'executeFragment', 'getObject'],
    modules: ['files', 'organization', 'docs', 'audit'],
    datasources: { Lark: { read: ['feishu_admin.stored_object', 'feishu_admin.file_upload', 'feishu_admin.file_reference', 'feishu_admin.managed_resource', 'feishu_admin.retention_hold', 'feishu_admin.resource_transfer', 'feishu_admin.resource_transfer_item'], write: ['feishu_admin.file_reference', 'feishu_admin.retention_hold', 'feishu_admin.managed_resource', 'feishu_admin.resource_transfer', 'feishu_admin.resource_transfer_item'] } },
  }
  if (module === 'organization') return organizationCapabilities(authErrors)
  if (module === 'platformadministration') return {
    errors: { ...authErrors, ...organizationErrors },
    blocks: ['read', 'page', 'count', 'aggregate', 'assert', 'executeFragment', 'currentTime', 'create', 'update', 'upsert', 'randomId'],
    modules: ['platformadministration', 'organization'],
    datasources: { Lark: { read: ['feishu_admin.quota_rule', 'feishu_admin.quota_reservation', 'feishu_admin.helpdesk'], write: ['feishu_admin.quota_rule', 'feishu_admin.helpdesk'] } },
  }
  if (module !== 'auth') return { blocks: [], modules: [], datasources: {} }
  return {
    errors: authErrors,
    routingFragments: ['auth__sso_browser_route', 'auth__sso_tenant_route', 'auth__sso_callback_route', 'auth__recovery_browser_route', 'auth__grant_route', 'auth__proof_route', 'auth__password_route', 'auth__session_credential_route', 'auth__registration_route', 'auth__invitation_route', 'auth__join_status_route', 'auth__qr_route', 'auth__native_code_route', 'auth__native_refresh_route'],
    blocks: ['federationCheck', 'federationAuthorize', 'federationVerify', 'count', 'page', 'httpRequest', 'callDbFunction', 'currentTime', 'executeFragment', 'readCookie', 'readCookies', 'setCookie', 'read', 'create', 'update', 'upsert', 'delete', 'randomId', 'secretCrypto', 'verifyTotp', 'assert'],
    modules: ['auth', 'audit', 'organization', 'platformjobs'], datasources: { Lark: { read: [...authTables, 'feishu_admin.sso_replay_record', 'feishu_admin.support_reviewer', 'feishu_admin.member_federated_identity', 'feishu_admin.auth_recovery_admin', 'feishu_admin.managed_device', 'feishu_admin.agreement_version', 'feishu_admin.identity_provider', 'feishu_admin.tenant_account_credential', 'feishu_admin.mfa_recovery_code'], write: [...authTables, 'feishu_admin.identity_provider', 'feishu_admin.member_federated_identity', 'feishu_admin.sso_replay_record', 'feishu_admin.tenant_account_credential', 'feishu_admin.mfa_recovery_code', 'feishu_admin.auth_recovery_admin'], functions: ['feishu_admin.resolve_sso_browser_route', 'feishu_admin.resolve_sso_tenant_route', 'feishu_admin.resolve_sso_state_route', 'feishu_admin.resolve_native_access_route', 'feishu_admin.resolve_native_refresh_route', 'feishu_admin.resolve_web_credential_route', 'feishu_admin.resolve_web_session_route', 'feishu_admin.resolve_identifier_bindings', 'feishu_admin.count_identifier_accounts', 'feishu_admin.current_app_tenant_id'], writeFunctions: ['feishu_admin.reserve_tenant_identity'] } },
  }
}

/** Member business and protocol transports share the same pinned domain
 * permissions. Special service/Worker/operator policies never acquire these
 * extensions, and the actual execution retains its original protocol/actor. */
const isFileEntry = (entry: ApplicationSnapshot['manifest']['http'][number]) =>
  entry.module === 'files' || isDocsExportEntry(entry) || isMessengerAttachmentEntry(entry)

function docsSocketUrl(origin:string|undefined) {
  if(!origin||!larkPublicOrigins().includes(origin))throw moduleError('CSRF_INVALID', authErrors.CSRF_INVALID)
  const url=new URL('/api/docs/v1/realtime',larkApiOrigin() ?? origin)
  if(url.protocol==='https:')url.protocol='wss:'
  else if(url.protocol==='http:'&&['127.0.0.1','localhost','[::1]'].includes(url.hostname))url.protocol='ws:'
  else throw moduleError('CSRF_INVALID', authErrors.CSRF_INVALID)
  return url.href
}
const isDocsSessionEntry = (entry: ApplicationSnapshot['manifest']['http'][number]) =>
  isDocsContentEntry(entry) || isDocsLinkEntry(entry) || isDocsBaseEntry(entry) || isDocsResourceEntry(entry) || isDocsExtrasEntry(entry)
const isCalendarSessionEntry = (entry: ApplicationSnapshot['manifest']['http'][number]) =>
  isCalendarEventEntry(entry) || isCalendarRoomEntry(entry) || isCalendarCollaborationEntry(entry) || isCalendarBaseEntry(entry)
const isTasksSessionEntry = (entry: ApplicationSnapshot['manifest']['http'][number]) =>
  isTasksSubscriptionEntry(entry) || isTasksTemplateEntry(entry) || isTasksFieldEntry(entry) || isTasksGrantEntry(entry) || isTasksSettingsEntry(entry) || isTasksListEntry(entry) || isTasksCommandEntry(entry) || isTasksCollaborationEntry(entry)
const isMessengerSessionEntry = (entry: ApplicationSnapshot['manifest']['http'][number]) =>
  isMessengerM1SessionEntry(entry) || isMessengerM2SessionEntry(entry) || isMessengerM3SessionEntry(entry) || isMessengerM4SessionEntry(entry) || isMessengerReadEntry(entry) || isMessengerAlertEntry(entry) || isMessengerGroupEntry(entry) || isMessengerAdminEntry(entry) || isMessengerBulletinEntry(entry) || isMessengerRetentionEntry(entry) || isMessengerPushEntry(entry)

export const larkCapabilities = (module: string, rawContext?: ExecutionContext): CapabilityPolicy => {
  const organization = resolveMessengerOrganizationCapabilities(module, rawContext)
  if (organization) return organization
  const context = messengerBulletinContext(rawContext)
  const retention = resolveMessengerRetentionCapabilities(module, context)
  if (retention) return retention
  const ingest = resolveMessengerIngestCapabilities(module, context)
  if (ingest) return ingest
  const links = resolveDocsLinkCapabilities(module, context)
  if (links) return links
  const docsWorker = resolveDocsExtrasCapabilities(module, context)
  if (docsWorker) return docsWorker
  const compact = resolveDocsCompactCapabilities(module, context)
  if (compact) return compact
  const purge = resolveDocsPurgeCapabilities(module, context)
  if (purge) return purge
  const booking = resolveCalendarBookingCapabilities(module, context)
  if (booking) return booking
  const calendarDevices = resolveCalendarDeviceCapabilities(module, context)
  if (calendarDevices) return calendarDevices
  const calendars = resolveCalendarCollaborationCapabilities(module, context)
  if (calendars) return calendars
  const subscription = resolveTasksSubscriptionCapabilities(module, context)
  if (subscription) return subscription
  const card = resolveTasksCardCapabilities(module, context)
  if (card) return card
  const push = resolveMessengerPushCapabilities(module, context)
  if (push) return push
  const notification = resolveMessengerAlertJobCapabilities(module, context)
  if (notification) return notification
  const snapshotCleanup = resolveMessengerListSnapshotCapabilities(module, context)
  if (snapshotCleanup !== undefined) return snapshotCleanup
  const media = resolveMessengerMediaCapabilities(module, context)
  if (media !== undefined) return media
  const scan = resolveFilesScanCapabilities(module, context)
  if (scan !== undefined) return scan
  if (context?.job?.kind === 'files.gc') return fileGcCapabilities(module, context) ?? { blocks: [], modules: [], datasources: {} }
  if (context?.job?.kind === 'files.candidate_sweep') return fileCandidateSweepCapabilities(module, context)
  const recheck = resolveFileRetentionRecheckCapabilities(module, context)
  if (recheck !== undefined) return recheck
  const fileProtocol = context?.protocol && ['files.upload', 'files.download'].includes(context.protocol.binding)
  if (fileProtocol && (context.entrypoint !== 'http' || !context.principal?.accountId || !context.principal.memberId
    || context.databaseScope?.authFlow || context.service || context.staff || context.operator || context.job)) {
    return { blocks: [], modules: [], datasources: {} }
  }
  const base = larkBaseCapabilities(module, fileProtocol ? { ...context, protocol: undefined } : context)
  if (context?.service || context?.staff || context?.operator || context?.job || (context?.protocol && !fileProtocol)) return base
  const files = augmentFileRetentionRecheckEnqueueCapabilities(module, augmentFilesRuntimeCapabilities(module, augmentFilesDomainCapabilities(module, base)))
  const docs = augmentDocsExtrasCapabilities(module, augmentDocsBaseCapabilities(module,files,context), context)
  const docsResources = augmentDocsResourceCapabilities(module, augmentDocsLinkCapabilities(module, docs, context), context)
  const docsContent = augmentDocsContentCapabilities(module, docsResources, context)
  const calendar = augmentCalendarBaseCapabilities(module, docsContent, context)
  const events = augmentCalendarEventCapabilities(module, calendar, context)
  const rooms = augmentCalendarRoomCapabilities(module, events, context)
  const calendarsShared = augmentCalendarCollaborationCapabilities(module, rooms, context)
  const lists = augmentTasksListCapabilities(module, calendarsShared, context)
  const tasks = augmentTasksCommandCapabilities(module, lists, context)
  const collaboration = augmentTasksCollaborationCapabilities(module, tasks, context)
  const subscriptions = augmentTasksSubscriptionCapabilities(module, collaboration, context)
  const grants = augmentTasksGrantCapabilities(module, subscriptions, context)
  const fields = augmentTasksFieldCapabilities(module, grants, context)
  const templates = augmentTasksTemplateCapabilities(module, fields, context)
  const settings = augmentTasksSettings(module, templates, context)
  const messenger = augmentMessengerM1Capabilities(module, settings, context)
  const messages = augmentMessengerM2Capabilities(module, messenger, context)
  const realtime = augmentMessengerM3Capabilities(module, messages, context)
  const personal = augmentMessengerM4Capabilities(module, realtime, context)
  const read = augmentMessengerReadCapabilities(module, personal, context)
  const alerts = augmentMessengerAlertCapabilities(module, read, context)
  const groups = augmentMessengerGroupCapabilities(module, alerts, context)
  const devices = augmentMessengerPushCapabilities(module, groups, context)
  const retained = augmentMessengerRetentionCapabilities(module, devices, context)
  return augmentMessengerAdminCapabilities(module, augmentMessengerBulletinCapabilities(module, retained, rawContext), context)
}

export const resolveLarkCredential: NonNullable<OrchestrationHandlerOptions['resolveCredential']> = async (reference, operation, module, context, source) => {
  if (reference.startsWith('lark.messenger.invite.')) return resolveMessengerGroupCredential(reference, operation, module, context, source)
  if (reference.startsWith('lark.messenger.push.')) return resolveMessengerPushCredential(reference, operation, module, context, source)
  if (reference.startsWith('lark.messenger.ticket.')) return resolveMessengerTicketCredential(reference, operation, module, context, source)
  if (reference.startsWith('lark.messenger.media.')) return resolveLarkMediaCredential(reference, operation, module, context, source)
  if (reference.startsWith('lark.files.')) return resolveLarkFileCredential(reference, operation, module, context)
  if (reference === 'lark.docs.link') {
    const actor = context.principal
    const member = actor?.credentialKind === 'cookie' && actor.sessionId && actor.accountId && actor.memberId && actor.tenantId && !context.protocol
    const share = context.protocol?.binding === 'docs.public' && !!actor?.tenantId
      && (!actor.memberId || (actor.credentialKind === 'cookie' && actor.sessionId && actor.accountId && context.browser))
    if (context.entrypoint !== 'http' || (!member && !share) || context.service || context.staff || context.operator || context.job) {
      throw mokelayError('RUNTIME_CAPABILITY_DENIED', '当前身份不能使用文档分享密钥。', 403)
    }
  }
  const docsSocket=reference==='lark.docs.cursor'&&context.entrypoint==='websocket'
  if (reference==='lark.docs.ticket') {
    const member=context.principal
    const issue=context.entrypoint==='http'&&member?.credentialKind==='cookie'&&member.sessionId&&member.accountId&&member.memberId&&member.tenantId
    const bootstrap=context.entrypoint==='websocket'&&!member&&operation==='decrypt'
      &&context.databaseScope?.authFlow==='pre_auth'&&Object.keys(context.databaseScope).length===1
    if ((!issue&&!bootstrap)||(!bootstrap&&context.databaseScope)||context.protocol||context.service||context.staff||context.operator||context.job) {
      throw mokelayError('RUNTIME_CAPABILITY_DENIED','当前身份不能使用协作票据。',403)
    }
  }
  if ((reference === 'lark.tasks.cursor' || reference === 'lark.calendar.cursor' || reference === 'lark.docs.cursor') && ((!docsSocket && context.entrypoint !== 'http') || context.principal?.credentialKind !== 'cookie'
    || !context.principal.tenantId || !context.principal.memberId || !context.principal.accountId || !context.principal.sessionId
    || context.job || context.service || context.staff || context.operator || context.protocol || context.databaseScope?.authFlow
    || context.databaseScope?.worker || context.databaseScope?.service || context.databaseScope?.staff || context.databaseScope?.operator)) {
    throw mokelayError('RUNTIME_CAPABILITY_DENIED', '任务游标仅允许已认证的浏览器成员会话使用。', 403)
  }
  if (reference === 'lark.messenger.cursor' && (!['http', 'internal', 'websocket'].includes(context.entrypoint)
    || (context.entrypoint === 'websocket' && context.principal?.credentialKind !== 'realtime')
    || !context.principal?.tenantId || !context.principal.memberId || !context.principal.accountId || !context.principal.sessionId
    || context.job || context.service || context.staff || context.operator || context.protocol || context.databaseScope?.authFlow
    || context.databaseScope?.worker || context.databaseScope?.service || context.databaseScope?.staff || context.databaseScope?.operator)) {
    throw mokelayError('RUNTIME_CAPABILITY_DENIED', '会话列表游标仅允许当前已认证成员会话使用。', 403)
  }
  if (context.operator) throw mokelayError('RUNTIME_CAPABILITY_DENIED', '维护身份不能取得凭据或密钥。', 403)
  if (context.job?.workerRole === 'auth_retention') throw mokelayError('RUNTIME_CAPABILITY_DENIED', '保留清理角色不能取得密钥。', 403)
  if (context.protocol && !(module === 'docs' && context.protocol.binding === 'docs.public' && reference === 'lark.docs.link' && operation === 'hmac')
    && !(module === 'auth' && (operation === 'federation' || (reference === 'lark.auth.lookup' && operation === 'hmac')))) throw mokelayError('RUNTIME_CAPABILITY_DENIED', '协议回调不能取得其他认证密钥能力。', 403)
  if (context.service) throw mokelayError('RUNTIME_CAPABILITY_DENIED', '投递服务不能取得账号凭据或认证密钥。', 403)
  if (context.staff && !(module === 'auth' && ({
    'lark.auth.lookup': ['hmac'], 'lark.auth.recovery.request': ['decrypt'], 'lark.auth.cursor': ['encrypt', 'decrypt'],
    'lark.auth.identifier': ['decrypt'], 'lark.auth.delivery': ['encrypt'],
  } as Record<string, string[]>)[reference]?.includes(operation))) throw mokelayError('RUNTIME_CAPABILITY_DENIED', '工作人员不能取得未批准的认证密钥能力。', 403)
  if (module === 'auth' && operation === 'federation') return resolveLarkSsoMaterial(reference, context)
  if (module === 'auth' && operation === 'verifyTotp') return resolveLarkTotp(reference, context)
  const keys: Record<string, { env: string, operations: string[], module?: string }> = {
    'lark.contacts.receipt.v1': { env: 'LARK_CONTACTS_RECEIPT_KEY_B64', module: 'contacts', operations: ['encrypt', 'decrypt'] },
    'lark.contacts.discovery.v1': { env: 'LARK_CONTACTS_DISCOVERY_KEY_B64', module: 'contacts', operations: ['encrypt', 'decrypt'] },
    'lark.contacts.share.v1': { env: 'LARK_CONTACTS_SHARE_KEY_B64', module: 'contacts', operations: ['hmac', 'verifyHmac'] },
    'lark.organization.domain': { env: 'LARK_ORGANIZATION_DOMAIN_KEY_B64', module: 'organization', operations: ['hmac'] },
    'lark.organization.cursor': { env: 'LARK_ORGANIZATION_CURSOR_KEY_B64', module: 'organization', operations: ['encrypt', 'decrypt'] },
    'lark.docs.link': { env: 'LARK_DOCS_LINK_KEY_B64', module: 'docs', operations: ['hmac'] },
    'lark.docs.ticket': { env: 'LARK_DOCS_CURSOR_KEY_B64', module: 'docs', operations: ['encrypt','decrypt'] },
    'lark.docs.cursor': { env: 'LARK_DOCS_CURSOR_KEY_B64', module: 'docs', operations: ['encrypt','decrypt'] },
    'lark.calendar.cursor': { env: 'LARK_CALENDAR_CURSOR_KEY_B64', module: 'calendar', operations: ['encrypt','decrypt'] },
    'lark.tasks.cursor': { env: 'LARK_TASKS_CURSOR_KEY_B64', module: 'tasks', operations: ['encrypt','decrypt'] },
    'lark.messenger.cursor': { env: 'LARK_MESSENGER_CURSOR_KEY_B64', module: 'messenger', operations: ['encrypt', 'decrypt'] },
    'lark.organization.contact': { env: 'LARK_ORGANIZATION_CONTACT_KEY_B64', module: 'organization', operations: ['encrypt', 'decrypt', 'hmac', 'verifyHmac'] },
    'lark.organization.scope': { env: 'LARK_ORGANIZATION_SCOPE_KEY_B64', module: 'organization', operations: ['encrypt', 'decrypt'] },
    'lark.organization.fields': { env: 'LARK_ORGANIZATION_FIELD_KEY_B64', module: 'organization', operations: ['encrypt', 'decrypt'] },
    'lark.auth.lookup': { env: 'LARK_AUTH_LOOKUP_KEY_B64', operations: ['hmac', 'verifyHmac'] },
    'lark.auth.otp': { env: 'LARK_AUTH_OTP_KEY_B64', operations: ['hmac', 'verifyHmac'] },
    'lark.auth.recovery': { env: 'LARK_AUTH_RECOVERY_KEY_B64', operations: ['hmac', 'verifyHmac'] },
    'lark.auth.recovery.request': { env: 'LARK_AUTH_RECOVERY_REQUEST_KEY_B64', operations: ['encrypt', 'decrypt'] },
    'lark.auth.identifier': { env: 'LARK_AUTH_IDENTIFIER_KEY_B64', operations: ['encrypt', 'decrypt', 'hmac', 'verifyHmac'] },
    'lark.auth.csrf': { env: 'LARK_AUTH_CSRF_KEY_B64', operations: ['hmac', 'verifyHmac'] },
    'lark.auth.delivery': { env: 'LARK_AUTH_DELIVERY_KEY_B64', operations: ['encrypt', 'decrypt'] },
    'lark.auth.cursor': { env: 'LARK_AUTH_CURSOR_KEY_B64', operations: ['encrypt', 'decrypt'] },
    'lark.auth.session': { env: 'LARK_AUTH_SESSION_KEY_B64', operations: ['encrypt', 'decrypt'] },
    'lark.auth.hint': { env: 'LARK_AUTH_HINT_KEY_B64', operations: ['encrypt', 'decrypt'] },
  }
  const approved = keys[reference]
  if (!approved || module !== (approved.module ?? 'auth') || !approved.operations.includes(operation)) throw mokelayError('RUNTIME_CAPABILITY_DENIED', '密钥引用未获授权。', 403)
  const encoded = process.env[approved.env]
  if (!encoded || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) throw mokelayError('RUNTIME_CONTEXT_INVALID', '尚未配置所需认证密钥。', 503)
  const bytes = Buffer.from(encoded, 'base64')
  if (bytes.length !== 32 || bytes.toString('base64') !== encoded) throw mokelayError('RUNTIME_CONTEXT_INVALID', '认证密钥格式无效。', 503)
  if(reference==='lark.docs.ticket')return Buffer.from(hkdfSync('sha256',bytes,Buffer.alloc(0),'docs.wss.ticket.v1',32))
  return bytes
}

export const resolveLarkHttpTarget: NonNullable<OrchestrationHandlerOptions['resolveHttpTarget']> = async (reference, module, context) => {
  if (reference === 'lark.docs.scan' || reference === 'lark.docs.convert') return resolveDocsConversionTarget(reference, module, context)
  if (reference === 'lark.tasks.messengerIngest' || reference === 'lark.calendar.messengerIngest'
    || reference === 'lark.calendar.reminderDispatch' || reference === 'lark.calendar.bookingRollForward') return resolveTasksCardTarget(reference, module, context)
  if (reference.startsWith('lark.push:')) return resolveMessengerPushTarget(reference, module, context)
  if (reference.startsWith('lark.media')) return resolveLarkMediaHttpTarget(reference, module, context)
  if (reference.startsWith('lark.files.')) return resolveLarkFileHttpTarget(reference, module, context)
  if (context.staff) {
    if (reference === 'lark.auth.recoveryCase' && module === 'auth') return approvedAuthProvider('LARK_AUTH_RECOVERY_CASE_URL', 'LARK_AUTH_RECOVERY_CASE_API_TOKEN', 128 * 1024)
    throw mokelayError('RUNTIME_CAPABILITY_DENIED', '工作人员仅能调用已登记的恢复核验服务。', 403)
  }
  if (reference === 'lark.auth.recoveryCaseRegister' && module === 'auth' && context.entrypoint === 'worker' && context.job?.kind === 'auth.recovery_case') return approvedAuthProvider('LARK_AUTH_RECOVERY_CASE_REGISTER_URL', 'LARK_AUTH_RECOVERY_CASE_API_TOKEN', 4096)
  if (reference === 'lark.auth.recoveryExecution' && module === 'auth' && context.entrypoint === 'http' && context.browser && !context.principal) return approvedAuthProvider('LARK_AUTH_RECOVERY_EXECUTION_URL', 'LARK_AUTH_RECOVERY_CASE_API_TOKEN', 32 * 1024)
  if (reference === 'lark.auth.ssoVaultCreate' && module === 'auth' && context.entrypoint === 'http' && context.browser && !context.protocol) return approvedAuthProvider('LARK_AUTH_SSO_VAULT_CREATE_URL', 'LARK_AUTH_VAULT_API_TOKEN', 4096)
  if (reference === 'lark.auth.ssoVaultDelete' && module === 'auth' && context.entrypoint === 'worker' && context.job?.kind === 'auth.sso_cleanup') return approvedAuthProvider('LARK_AUTH_VAULT_DELETE_URL', 'LARK_AUTH_VAULT_API_TOKEN', 4096)
  if (reference === 'lark.auth.vaultCreate' && module === 'auth' && context.entrypoint === 'http') return approvedAuthProvider('LARK_AUTH_VAULT_CREATE_URL', 'LARK_AUTH_VAULT_API_TOKEN')
  if (reference === 'lark.auth.vaultDelete' && module === 'auth' && context.entrypoint === 'worker' && context.job?.kind === 'auth.vault_cleanup') return approvedAuthProvider('LARK_AUTH_VAULT_DELETE_URL', 'LARK_AUTH_VAULT_API_TOKEN')
  if (reference === 'lark.auth.passwordScreen' && module === 'auth') return approvedAuthProvider('LARK_AUTH_PASSWORD_SCREEN_URL', 'LARK_AUTH_PASSWORD_SCREEN_API_TOKEN', 512 * 1024)
  if (reference !== 'lark.auth.delivery' || module !== 'auth' || context.entrypoint !== 'worker' || context.job?.kind !== 'auth.delivery') throw mokelayError('RUNTIME_CAPABILITY_DENIED', '供应商目标仅供已领取的认证投递任务调用。', 403)
  return { ...approvedAuthProvider('LARK_AUTH_DELIVERY_URL', 'LARK_AUTH_DELIVERY_API_TOKEN', 65536), timeoutMs: 10000 }
}

/** A configured method is advertised only when its complete path exists in the
 * request's pinned release. Account-specific policy remains in the Auth DSL. */
export function larkPublishedAuthMethods(manifest: ApplicationSnapshot['manifest'], configured: string[]): string[] {
  const operations = new Set(manifest.http.filter(entry => entry.module === 'auth').map(entry => entry.origin?.operationId))
  const includes = (names: string[]) => names.every(name => operations.has(name))
  if (!includes(['AUTH_FLOW_CREATE', 'AUTH_FLOW_GET', 'AUTH_FLOW_CANCEL', 'AUTH_ACCOUNTS', 'AUTH_ACCOUNT_SELECT', 'AUTH_COMPLETE'])) return []
  const otp = includes(['AUTH_OTP_SEND', 'AUTH_OTP_STATUS', 'AUTH_OTP_VERIFY'])
    && manifest.assets.some(asset => asset.kind === 'job' && asset.module === 'auth' && asset.path === 'jobs/auth.delivery.json')
  const complete: Record<string, boolean> = {
    phone_otp: otp, email_otp: otp,
    password: includes(['AUTH_PASSWORD_VERIFY']),
    qr: includes(['QR_CREATE', 'QR_STATUS', 'QR_CANCEL', 'QR_SCAN', 'QR_APPROVE', 'QR_REJECT', 'QR_CONSUME']),
    sso: includes(['SSO_START', 'SSO_CANCEL', 'SSO_OIDC_CALLBACK', 'SSO_SAML_CALLBACK']),
  }
  return configured.filter(method => complete[method])
}

/** Host-registered frontend destination. Never derive an authorization URL from request headers. */
export function larkQrAuthorizeUrl(): string | null {
  const value = process.env.LARK_AUTH_QR_AUTHORIZE_URL
  if (!value) return null
  try {
    const url = new URL(value)
    if (value.length > 1024 || url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) throw new Error('Invalid QR destination')
    return url.href
  } catch { throw mokelayError('RUNTIME_CONTEXT_INVALID', 'LARK_AUTH_QR_AUTHORIZE_URL 必须为不带查询或片段的可信 HTTPS 授权页地址。', 503) }
}

/** Host-owned share page; the one-time secret is appended only as a fragment. */
export function larkContactsShareUrl(): string | null {
  const value = process.env.LARK_CONTACTS_SHARE_URL
  if (!value) return null
  try {
    const url = new URL(value)
    if (value.length > 1500 || url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) throw new Error('Invalid Contacts destination')
    return url.href
  } catch { throw mokelayError('RUNTIME_CONTEXT_INVALID', 'LARK_CONTACTS_SHARE_URL 必须为不带查询或片段的可信 HTTPS 分享页地址。', 503) }
}

export type LarkNativeClient = { client_id: string, platform: 'ios' | 'android', redirect_uris: string[] }
/** Public registration data only. Client identity does not authenticate a user. */
export function larkNativeConfiguration(): { clients: LarkNativeClient[], authorizeUrl: string | null } {
  const raw = process.env.LARK_AUTH_NATIVE_CLIENTS, destination = process.env.LARK_AUTH_NATIVE_AUTHORIZE_URL
  if (!raw && !destination) return { clients: [], authorizeUrl: null }
  try {
    const clients: unknown = JSON.parse(raw ?? 'null'), authorize = new URL(destination ?? '')
    const validUrl = (value: unknown): value is string => {
      if (typeof value !== 'string' || value.length > 1024 || /[\u0000-\u0020\u007f]/u.test(value)) return false
      const url = new URL(value), keys = [...url.searchParams.keys()]
      return url.protocol === 'https:' && !url.username && !url.password && !url.hash
        && new Set(keys).size === keys.length && !keys.some(key => ['code', 'state'].includes(key.toLowerCase()))
    }
    if (!validUrl(destination) || authorize.search || !Array.isArray(clients) || clients.length < 1 || clients.length > 32) throw new Error('Invalid native registration')
    const ids = new Set<string>()
    for (const client of clients) {
      if (!client || typeof client !== 'object' || Array.isArray(client) || Object.keys(client).sort().join(',') !== 'client_id,platform,redirect_uris'
        || typeof client.client_id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(client.client_id) || ids.has(client.client_id)
        || !['ios', 'android'].includes(client.platform) || !Array.isArray(client.redirect_uris) || !client.redirect_uris.length || client.redirect_uris.length > 16
        || !client.redirect_uris.every(validUrl) || new Set(client.redirect_uris).size !== client.redirect_uris.length) throw new Error('Invalid native client')
      ids.add(client.client_id)
    }
    return { clients: clients as LarkNativeClient[], authorizeUrl: authorize.href }
  } catch { throw mokelayError('RUNTIME_CONTEXT_INVALID', '原生客户端须登记唯一客户端、平台、精确 HTTPS 回跳及授权入口。', 503) }
}

export function createLarkApplication(options: {
  readAsset?: typeof readLarkAsset
  runtime?: Pick<OrchestrationHandlerOptions, 'executeSql' | 'executeTransaction' | 'resolveCredential' | 'resolveHttpTarget' | 'resolveFederationProfile' | 'resolveObjectReader' | 'resolveCapabilities' | 'limits'>
} = {}) {
  const readAsset = options.readAsset ?? readLarkAsset
  const native = larkNativeConfiguration()
  const qrAuthorizeUrl = larkQrAuthorizeUrl()
  const delivery = process.env.LARK_AUTH_DELIVERY_URL
    ? approvedAuthProvider('LARK_AUTH_DELIVERY_URL', 'LARK_AUTH_DELIVERY_API_TOKEN', 65536) : null
  const configuredMethods = [...(delivery ? ['phone_otp', 'email_otp'] : []), 'password', ...(qrAuthorizeUrl ? ['qr'] : []), ...(process.env.LARK_AUTH_IDP_EGRESS_JSON ? ['sso'] : [])]
  // Capabilities describe host scope only. Membership, ACLs and revocations
  // still come from the business transaction. Never share a policy across
  // contexts, including a child that narrowed its database scope.
  const byExecution = new WeakMap<ExecutionContext, Map<string, CapabilityPolicy>>()
  function freezePolicy(value: unknown) {
    if (!value || typeof value !== 'object' || Object.isFrozen(value)) return
    Object.freeze(value)
    for (const child of Object.values(value)) freezePolicy(child)
  }
  function capabilities(module: string, context: ExecutionContext) {
    if (!context || !Object.isFrozen(context)) return larkCapabilities(module, context)
    let modules = byExecution.get(context)
    if (!modules) {
      modules = new Map()
      byExecution.set(context, modules)
    }
    let policy = modules.get(module)
    if (policy === undefined) {
      policy = structuredClone(larkCapabilities(module, context))
      freezePolicy(policy)
      modules.set(module, policy)
    }
    return policy
  }
  const runtime: OrchestrationHandlerOptions = {
    // Complete Files domain authorization and shared quota evaluation include
    // bounded membership/ancestor traversals. Release preflight and runtime
    // use the same ceiling; every DSL loop retains its narrower own limit.
    limits: { maxItems: 5000, maxSteps: 300_000, maxDepth: 48 },
    resolveCapabilities: capabilities,
    workerTenantPolicies: { ...messengerPushTenantPolicies, 'organization.offboarding.peer': { module: 'organization', kind: 'organization.offboarding_peer', fragmentUuid: 'organization__offboarding_peer_route', commandFragmentUuid: 'organization__offboarding_peer_commit' } },
    resolveCredential: resolveLarkCredential,
    resolveDnsTarget: resolveOrganizationDns,
    resolveHttpTarget: resolveLarkHttpTarget,
    resolveObjectReader: resolveLarkObjectReader,
    resolveObjectMetadata: resolveLarkFileObjectMetadata,
    resolveObjectWriter: resolveLarkFileObjectWriter,
    resolveObjectRemover: createFileGcObjectRemover(larkObjectStorageConfiguration),
    resolveFederationProfile: resolveLarkFederationProfile,
    publicConfig: { larkPushChannels: larkPushChannels(), runtimeTzdbVersion: process.versions.tz ?? '', authSamlEntityId: process.env.LARK_AUTH_SAML_ENTITY_ID ?? '', authNativeClients: native.clients, authNativeAuthorizeUrl: native.authorizeUrl, authAvailableMethods: [], authRegistrationRegions: ['CN'], authQrAuthorizeUrl: qrAuthorizeUrl, contactsShareUrl: larkContactsShareUrl(), contactsAdapters: larkContactsAdapters(), larkPublishedOperations: [] },
    ...options.runtime,
  }
  const manifests = new WeakMap<ApplicationSnapshot, ApplicationSnapshot['manifest']>()
  const versions = new Map<string, string>()
  let cached: { bytes: string | Buffer, digest: string, snapshot: Promise<ApplicationSnapshot> } | undefined
  async function snapshot() {
    // Read the authoritative status for every invocation, including cache hits.
    const bytes = await readAsset('manifest.json')
    // An identical manifest was already parsed and accepted. Compare the
    // complete bytes, even when the reader reuses a mutable backing buffer.
    if (cached && (typeof bytes === 'string'
      ? cached.bytes === bytes
      : typeof cached.bytes !== 'string' && cached.bytes.equals(bytes))) return await cached.snapshot
    const raw = JSON.parse(typeof bytes === 'string' ? bytes : Buffer.from(bytes).toString('utf8'))
    if (raw.status !== 'published') throw mokelayError('APPLICATION_RELEASE_INVALID', 'Lark 发布未生效或已撤回。', 503)
    const digest = assetDigest(bytes)
    const previous = versions.get(raw.releaseId)
    if (previous && previous !== digest) throw mokelayError('APPLICATION_RELEASE_INVALID', '已使用的 releaseId 不可修改，请创建新版本。', 503)
    if (cached?.digest === digest) return await cached.snapshot
    // Pin the exact promise this invocation selected, even if another release is
    // loaded concurrently. Reserve the ID during preflight to reject racing edits.
    versions.set(raw.releaseId, digest)
    const pending = loadApplicationRelease(raw, readAsset, runtime).then(release => {
      // Core hands out detached copies. Keep one private view per immutable
      // snapshot, never shared with the DSL or returned to callers.
      const manifest = release.manifest
      // Core verifies DSL identity and route uniqueness. Lark also pins the
      // filename, including binary, callback and private service endpoints.
      for (const asset of manifest.assets) {
        if (asset.kind !== 'endpoint') continue
        if (!asset.uuid || !/^[a-z][a-z0-9_]*$/.test(asset.uuid) || !isLarkApi(asset.uuid)
          || asset.path !== `apis/${asset.uuid}.json`) {
          throw mokelayError('APPLICATION_RELEASE_INVALID', `Lark 接口标识必须与业务文件名一致：${asset.path}`, 503)
        }
      }
      for (const entry of manifest.http) {
        if (entry.path !== `/api/lark/${entry.uuid}`) throw mokelayError('APPLICATION_RELEASE_INVALID', 'Lark 路径与接口标识不一致。', 503)
        if (entry.transport === 'protocol' && !isMessengerCsvEntry(entry) && !isDocsPublicEntry(entry)) isFileEntry(entry) ? larkFileProtocolPolicy(entry) : larkSsoProtocolPolicy(entry)
        if (entry.auth === 'service') larkServicePolicy(entry)
        if (entry.auth === 'staff') larkStaffPolicy(entry)
      }
      if (manifest.http.some(isDocsPublicEntry) && !manifest.internal?.some(entry =>
        entry.name === 'docs.link.route' && entry.module === 'docs' && entry.fragmentUuid === 'docs__link_route')) {
        throw mokelayError('APPLICATION_RELEASE_INVALID', '文档分享入口缺少租户路由。', 503)
      }
      if (manifest.http.some(entry => entry.auth === 'browser' || (entry.auth === 'session' && (entry.credentialKinds ?? ['cookie']).includes('cookie'))) && !manifest.internal?.some(entry => entry.name === 'auth.browser.identity' && entry.module === 'auth' && entry.fragmentUuid === 'auth__browser_identity')) {
        throw mokelayError('APPLICATION_RELEASE_INVALID', '浏览器入口缺少已登记的身份适配 Fragment。', 503)
      }
      if (manifest.http.some(entry => entry.auth === 'session' && (entry.credentialKinds ?? ['cookie']).includes('cookie'))) {
        for (const [name, fragmentUuid] of [['auth.session.route', 'auth__session_route'], ['auth.session.identity', 'auth__session_identity']]) {
          if (!manifest.internal?.some(entry => entry.name === name && entry.module === 'auth' && entry.fragmentUuid === fragmentUuid)) throw mokelayError('APPLICATION_RELEASE_INVALID', '会话入口缺少已登记的身份适配 Fragment。', 503)
        }
      }
      if (manifest.http.some(entry => entry.credentialKinds?.includes('bearer'))) {
        for (const [name, fragmentUuid] of [['auth.native.route', 'auth__native_access_route'], ['auth.native.identity', 'auth__native_identity']]) {
          if (!manifest.internal?.some(entry => entry.name === name && entry.module === 'auth' && entry.fragmentUuid === fragmentUuid)) throw mokelayError('APPLICATION_RELEASE_INVALID', 'Bearer 入口缺少已登记的身份适配 Fragment。', 503)
        }
      }
      manifests.set(release, manifest)
      return release
    })
    cached = { bytes: typeof bytes === 'string' ? bytes : Buffer.from(bytes), digest, snapshot: pending }
    try { return await pending }
    catch (error) {
      if (cached?.snapshot === pending) cached = undefined
      if (!previous && versions.get(raw.releaseId) === digest) versions.delete(raw.releaseId)
      throw error
    }
  }
  const handler = defineEventHandler(async event => {
    setResponseHeader(event, 'Cache-Control', 'no-store')
    const traceId = randomUUID()
    setResponseHeader(event, 'X-Request-Id', traceId)
    let messageWrite = false
    let errorMap: Record<string, string> | undefined
    const fileProtocol = isLarkFileProtocolPath((event.node.req.url ?? '').split('?')[0]!)
    let authorizedSize: number | undefined
    try {
      const release = await snapshot()
      const uuid = getRouterParam(event, 'apiJsonUuid')
      const manifest = manifests.get(release)!
      const entry = manifest.http.find(item => item.uuid === uuid)
      if (!entry) throw mokelayError('API_JSON_NOT_FOUND', '此发布没有登记该 HTTP 入口。', 404)
      const staffConfiguration = entry.auth === 'staff' ? larkStaffConfiguration() : undefined
      if (handleLarkPreflight(event, entry, staffConfiguration?.allowedOrigins)) return ''
      await ensureLarkMysqlRuntime()
      if (isDocsPublicEntry(entry)) return await handleDocsPublic(event, entry, release, runtime, traceId, larkPublicOrigins())
      if (entry.transport === 'protocol' && !isFileEntry(entry) && !isMessengerCsvEntry(entry)) {
        larkSsoProtocolPolicy(entry)
        try {
          await prepareLarkSsoCallback(event, entry)
          const context = createExecutionContext({ traceId, entrypoint: 'http', releaseId: release.releaseId,
            protocol: { binding: entry.protocolPolicy! }, databaseScope: { authFlow: 'pre_auth' },
            requestSource: requestSource(event.node.req.socket.remoteAddress) })
          await executeApiJson(event, await release.loadApiJson(entry.uuid), { ...runtime, context, loadApiJson: release.loadApiJson })
        } catch { /* Protocol errors are stored by the owning DSL when the state is valid. */ }
        return finishLarkSsoCallback(event)
      }
      errorMap = entry.errorMap
      messageWrite = entry.module === 'messenger' && ['messageSend','messageEdit'].includes(entry.origin.operationId)
      if (!['public', 'browser', 'session', 'service', 'staff'].includes(entry.auth) || !(entry.module === 'auth'
        || (['organization', 'contacts'].includes(entry.module) && entry.auth === 'session' && !entry.routing && !entry.protocolPolicy)
        || isCalendarBookingEntry(entry) || isCalendarDeviceEntry(entry) || isCalendarEventsEntry(entry) || isDocsSessionEntry(entry) || isCalendarSessionEntry(entry) || isTasksSessionEntry(entry) || isTasksSyncEntry(entry) || isMessengerSessionEntry(entry) || isMessengerOrganizationEntry(entry) || isMessengerScanEntry(entry) || isMessengerIngestEntry(entry) || isMessengerRetentionServiceEntry(entry)
        || (entry.module === 'messenger' && entry.auth === 'service' && entry.servicePolicy === 'messenger.media.result'
          && entry.uuid === 'messenger_media_result' && entry.origin.operationId === 'mediaResult'
          && !entry.routing && !entry.protocolPolicy && !entry.staffPolicy && !entry.accountContext)
        || (isFileEntry(entry) && !entry.routing && !entry.staffPolicy && !entry.accountContext && (entry.auth === 'session' || entry.auth === 'service')))) throw mokelayError('RUNTIME_CAPABILITY_DENIED', '此入口尚未装配身份适配器。', 403)
      let context = createExecutionContext({ traceId, entrypoint: 'http', releaseId: release.releaseId, requestSource: requestSource(event.node.req.socket.remoteAddress), databaseScope: { authFlow: 'pre_auth' } })
      let calendarActor: ReturnType<typeof calendarServiceActor> | undefined
      let deviceActor: ReturnType<typeof calendarDeviceActor> | undefined
      let tasksActor: ReturnType<typeof tasksEventActor> | undefined
      let ingestActor: ReturnType<typeof messengerIngestActor> | undefined
      if (entry.auth === 'service') {
        const service = await verifyServiceRequest(event, larkServicePolicy(entry), larkServiceRegistry())
        const organizationTenant = isMessengerOrganizationEntry(entry) ? await verifyMessengerOrganizationEvent(event, service) : undefined
        if (isCalendarEventsEntry(entry) || isCalendarBookingEntry(entry)) calendarActor = calendarServiceActor(service)
        if (isCalendarDeviceEntry(entry)) deviceActor = calendarDeviceActor(service)
        if (isTasksSyncEntry(entry)) tasksActor = tasksEventActor(service)
        if (isMessengerIngestEntry(entry)) ingestActor = messengerIngestActor(service)
        context = createExecutionContext({ traceId, entrypoint: 'http', releaseId: release.releaseId,
          requestSource: context.requestSource, service, databaseScope: { service: 'mtls',
            ...(organizationTenant ? { routingTenantId: organizationTenant } : {}),
            ...(calendarActor ? { routingTenantId: calendarActor.tenantId } : {}),
            ...(deviceActor ? { routingTenantId: deviceActor.tenantId } : {}),
            ...(tasksActor ? { routingTenantId: tasksActor.tenantId } : {}),
            ...(ingestActor ? { routingTenantId: ingestActor.tenantId } : {}) } })
      }
      if (staffConfiguration) {
        larkStaffPolicy(entry)
        const configuration = staffConfiguration
        try {
          const staff = await verifyStaffRequest(event.node.req, configuration.verify, configuration.introspect, configuration.allowedOrigins)
          context = createExecutionContext({ traceId, entrypoint: 'http', releaseId: release.releaseId, requestSource: context.requestSource,
            staff, databaseScope: { staff: 'workforce' } })
        } catch { throw moduleError('INVALID_STAFF_PROOF', authErrors.INVALID_STAFF_PROOF) }
      }
      const authorization = getHeader(event, 'authorization')
      const credentialKinds = entry.credentialKinds ?? ['cookie']
      const bearer = entry.auth === 'session' && authorization !== undefined
      if (bearer) {
        // A browser selector or Cookie cannot alter a Bearer-bound identity.
        if (!credentialKinds.includes('bearer') || getHeader(event, 'cookie') || getHeader(event, 'x-account-context')
          || !/^Bearer nat_[A-Za-z0-9_-]{43}$/.test(authorization!)) throw moduleError('UNAUTHENTICATED', authErrors.UNAUTHENTICATED)
        const key = await runtime.resolveCredential!('lark.auth.lookup', 'hmac', 'auth', context)
        const params = { token_hash: createHmac('sha256', key).update(`lark.auth.native.access.v1:${authorization!.slice(7)}`).digest('base64url') }
        const route = await executeFragmentCommand({ fragmentUuid: 'auth__native_access_route', params }, { ...runtime, context, loadApiJson: release.loadApiJson })
        const routingContext = createExecutionContext({ ...context, principal: route.data as { tenantId: string } })
        const verified = await executeFragmentCommand({ fragmentUuid: 'auth__native_identity', params }, { ...runtime, context: routingContext, loadApiJson: release.loadApiJson })
        context = createExecutionContext({ ...context, principal: verified.data as NonNullable<typeof context.principal> })
      } else if ((entry.auth === 'session' && !credentialKinds.includes('cookie')) || (entry.auth === 'browser' && authorization !== undefined)) throw moduleError('UNAUTHENTICATED', authErrors.UNAUTHENTICATED)
      if (entry.auth === 'browser' || (entry.auth === 'session' && !bearer)) {
        const cookieHeader = getHeader(event, 'cookie') ?? ''
        const secret = getCookie(event, '__Host-auth_browser')
        if (!secret || !/^[A-Za-z0-9_-]{43}$/.test(secret)
          || cookieHeader.split(';').filter(part => part.trim().startsWith('__Host-auth_browser=')).length !== 1) {
          throw moduleError('UNAUTHENTICATED', authErrors.UNAUTHENTICATED)
        }
        if (!['GET', 'HEAD', 'OPTIONS'].includes(event.method)) {
          // Origins come from deployment configuration, never Host/X-Forwarded-Host.
          const allowed = larkPublicOrigins()
          const origin = getHeader(event, 'origin'), supplied = getHeader(event, 'x-csrf-token') ?? ''
          if (!origin || !allowed.includes(origin) || getHeader(event, 'sec-fetch-site') === 'cross-site' || !/^[A-Za-z0-9_-]{43}$/.test(supplied)) {
            throw moduleError('CSRF_INVALID', authErrors.CSRF_INVALID)
          }
          const key = await runtime.resolveCredential!('lark.auth.csrf', 'verifyHmac', 'auth', context)
          const expected = createHmac('sha256', key).update(`lark.auth.csrf.v1:${secret}`).digest('base64url')
          if (!timingSafeEqual(Buffer.from(supplied), Buffer.from(expected))) throw moduleError('CSRF_INVALID', authErrors.CSRF_INVALID)
        }
        const identity = await executeFragmentCommand({ fragmentUuid: 'auth__browser_identity', params: { bindingHash: createHash('sha256').update(secret).digest('hex') } },
          { ...runtime, context, loadApiJson: release.loadApiJson })
        context = createExecutionContext({ ...context, browser: identity.data as { id: string, publicId: string } })
      }
      // The selector is not a credential. A matching, unique account cookie and
      // browser binding route to a partition; DSL validates the authoritative rows.
      const selectedContext = getHeader(event, 'x-account-context')
      if ((entry.auth === 'session' && !bearer) || (entry.auth === 'browser' && entry.accountContext !== 'deferred' && selectedContext !== undefined)) {
        if (!selectedContext || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(selectedContext)) throw moduleError('UNAUTHENTICATED', authErrors.UNAUTHENTICATED)
        const contextId = selectedContext.toLowerCase(), cookieName = `__Host-auth_${contextId}`
        const secret = getCookie(event, cookieName)
        const occurrences = (getHeader(event, 'cookie') ?? '').split(';').filter(part => part.trim().startsWith(`${cookieName}=`))
        if (!secret || !/^[A-Za-z0-9_-]{43}$/.test(secret) || occurrences.length !== 1) throw moduleError('UNAUTHENTICATED', authErrors.UNAUTHENTICATED)
        const params = { contextId, tokenHash: createHash('sha256').update(secret).digest('hex') }
        const route = await executeFragmentCommand({ fragmentUuid: 'auth__session_route', params }, { ...runtime, context, loadApiJson: release.loadApiJson })
        const routingContext = createExecutionContext({ ...context, principal: route.data as { tenantId: string } })
        const verified = await executeFragmentCommand({ fragmentUuid: 'auth__session_identity', params }, { ...runtime, context: routingContext, loadApiJson: release.loadApiJson })
        context = createExecutionContext({ ...context, principal: { ...(verified.data as NonNullable<typeof context.principal>), credentialKind: 'cookie', clientKind: 'web' } })
      }
      if (entry.routing) {
        if (entry.routing.fragmentUuid !== 'auth__flow_route') throw mokelayError('RUNTIME_CAPABILITY_DENIED', '预认证路由未获宿主授权。', 403)
        const source = entry.routing.location === 'query' ? getQuery(event) : await readBody(event)
        const route = await executeFragmentCommand({ fragmentUuid: entry.routing.fragmentUuid, params: { flow_id: source?.[entry.routing.parameter] } }, { ...runtime, context, loadApiJson: release.loadApiJson })
        const tenantId = (route.data as { tenantId: string | null }).tenantId
        if (tenantId && context.principal && context.principal.tenantId !== tenantId) throw moduleError('FLOW_NOT_VISIBLE', authErrors.FLOW_NOT_VISIBLE)
        context = createExecutionContext({ ...context, databaseScope: { ...context.databaseScope, routingTenantId: tenantId ?? undefined } })
      }
      if (isDocsSessionEntry(entry) || isCalendarSessionEntry(entry) || isTasksSessionEntry(entry) || isMessengerSessionEntry(entry)) {
        // Authentication above established this exact Cookie/Bearer principal.
        // End pre-auth routing before ordinary business SQL; no client field
        // can manufacture the trusted identity or extend the command budget.
        context = createExecutionContext({ ...context, databaseScope: undefined,
          ...(isMessengerCsvEntry(entry) ? { protocol: { binding: entry.protocolPolicy! } } : {}),
          deadline: Math.min(context.deadline ?? Infinity, Date.now() + (isMessengerCsvEntry(entry) ? 120_000 : 30_000)) })
      }
      let fileRuntime: Partial<OrchestrationHandlerOptions> = {}
      if (isFileEntry(entry) && entry.auth === 'session') {
        // The entire authenticated Files command has a shorter budget than a
        // newly persisted five-minute candidate cleanup window. putObject also
        // limits its own network operation to sixty seconds and obeys this
        // execution deadline before consuming the one-use request body.
        context = createExecutionContext({ ...context, databaseScope: undefined,
          deadline: Math.min(context.deadline ?? Infinity, Date.now() + 120_000),
          ...(entry.transport === 'protocol' ? { protocol: { binding: entry.protocolPolicy! } } : {}) })
        fileRuntime.limits = options.runtime?.limits ?? { maxItems: 5000, maxSteps: 300_000, maxDepth: 48 }
        if (entry.transport === 'protocol') {
          const prepared = prepareLarkFileProtocol(event, entry, context)
          if (prepared.resolveByteSource) fileRuntime.resolveByteSource = prepared.resolveByteSource
        }
        if (entry.origin?.operationId === 'fileUploadCreate' || (isMessengerAttachmentEntry(entry) && entry.origin?.operationId === 'uploadCreate')) {
          // The provider location is host-owned. Request JSON cannot select a
          // bucket, endpoint or credential; only the non-secret bucket label is
          // exposed to the pinned creation DSL for its storage metadata row.
          fileRuntime.publicConfig = { larkFilesStorageBucket: larkObjectStorageConfiguration().bucket }
        }
      }
      const response = await executeApiJson(event, await release.loadApiJson(entry.uuid), { ...runtime, ...fileRuntime, context, loadApiJson: release.loadApiJson,
        publicConfig: { ...runtime.publicConfig, ...fileRuntime.publicConfig,
          ...(isDocsContentEntry(entry) && entry.origin.operationId==='docTicketCreate'
            ? { larkDocsSocketUrl:docsSocketUrl(getHeader(event,'origin')) } : {}),
          ...(isDocsExtrasEntry(entry) && ['docExportCreate','docJobRetry'].includes(entry.origin.operationId!)
            ? { larkFilesStorageBucket: larkObjectStorageConfiguration().bucket } : {}),
          ...(entry.module === 'calendar' ? { larkCalendarCardMember: calendarCardMember(context.principal?.tenantId) } : {}),
          ...(calendarActor ? { larkCalendarServiceActor: calendarActor } : {}),
          ...(deviceActor ? { larkCalendarDeviceActor: deviceActor } : {}),
          ...(entry.module === 'tasks' ? { larkTasksCardMember: tasksCardMember(context.principal?.tenantId) } : {}),
          ...(tasksActor ? { larkTasksSyncActor: tasksActor } : {}),
          ...(ingestActor ? { larkMessengerIngestActor: ingestActor } : {}), authAvailableMethods: larkPublishedAuthMethods(manifest, configuredMethods),
          // Facts from the pinned release; DSL combines these with current
          // authorization and adapter registration to compute capability hints.
          larkPublishedOperations: manifest.http.flatMap(entry => entry.origin?.operationId ? [entry.module + ':' + entry.origin.operationId] : []) } })
      if (entry.module === 'messenger' && entry.origin.operationId === 'messageSend' &&
          response && typeof response === 'object' && response.ok) wakeMessenger(runtime, response.data)
      if (isMessengerCsvEntry(entry)) return sendMessengerCsv(event, typeof response === 'object' ? response?.data : undefined)
      if (isFileEntry(entry) && entry.protocolPolicy === 'files.download') {
        if (!response || typeof response !== 'object') throw mokelayError('RUNTIME_CONTEXT_INVALID', '文件下载缺少有效选择结果。', 500)
        const selection = checkedFileDownloadSelection(response.data)
        authorizedSize = selection.sizeBytes
        return await sendLarkFileDownload(event, selection, context)
      }
      return response
    } catch (error) {
      if (isMessengerCsvPath((event.node.req.url ?? '').split('?')[0]!)) return failMessengerCsv(event, error, errorMap)
      if (fileProtocol) return failLarkFileProtocol(event, error, authorizedSize, errorMap)
      setResponseStatus(event, 200)
      const response = toMokelayErrorResponse(error)
      const retryAt = (response.error.details as { retry_at?: unknown } | undefined)?.retry_at
      if (typeof retryAt === 'string' && Number.isFinite(Date.parse(retryAt))) setResponseHeader(event, 'Retry-After', Math.min(86400, Math.max(1, Math.ceil((Date.parse(retryAt) - Date.now()) / 1000))))
      if (response.error.code === 'OPERATION_IN_PROGRESS') setResponseHeader(event, 'Retry-After', 1)
      const detail = messageWrite ? messengerContentError(response.error, 'http') : response.error
      return { ...response, error: { ...detail, code: errorMap?.[detail.code] ?? detail.code } }
    }
  })
  return { handler, snapshot, runtime }
}

export const larkApplication = createLarkApplication()

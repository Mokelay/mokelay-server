import type { CapabilityPolicy } from 'mokelay-server-core/utils/execution-context'

export const contactsErrors = {
  "SESSION_REVOKED": {
    "statusCode": 401,
    "message": "登录已失效，请重新登录"
  },
  "CONTACT_UNAVAILABLE": {
    "statusCode": 404,
    "message": "联系人或资源不可用"
  },
  "VALIDATION": {
    "statusCode": 422,
    "message": "请检查输入"
  },
  "CURSOR_STALE": {
    "statusCode": 409,
    "message": "列表已更新，请重新搜索"
  },
  "EXTERNAL_DISABLED": {
    "statusCode": 403,
    "message": "当前不允许对外联系"
  },
  "IDEMPOTENCY_CONFLICT": {
    "statusCode": 409,
    "message": "请求键已用于不同内容"
  },
  "UNAVAILABLE": {
    "statusCode": 503,
    "message": "暂时不可用，请重试"
  },
  "VERSION_CONFLICT": {
    "statusCode": 409,
    "message": "内容已更新，请重新载入"
  },
  "RATE_LIMITED": {
    "statusCode": 429,
    "message": "操作频繁，请稍后重试",
    detailsSchema: { type: "object", properties: { retry_at: { type: "string", format: "date-time" } }, required: ["retry_at"], additionalProperties: false }
  },
  "INCOMING_REQUEST_EXISTS": {
    "statusCode": 409,
    "message": "对方已向你申请，请前往新的联系人处理",
    detailsSchema: { type: "object", properties: { request_id: { type: "string", format: "uuid" } }, required: ["request_id"], additionalProperties: false }
  },
  "ALREADY_CONNECTED": {
    "statusCode": 409,
    "message": "已是外部联系人"
  },
  "REQUEST_CLOSED": {
    "statusCode": 409,
    "message": "申请已被处理"
  },
  "SECRET_NOT_REPLAYABLE": {
    "statusCode": 409,
    "message": "分享秘密不可重放，请撤销后重新生成",
    detailsSchema: { type: "object", properties: { resource_id: { type: "string", format: "uuid" } }, required: ["resource_id"], additionalProperties: false }
  },
  "SHARE_UNAVAILABLE": {
    "statusCode": 410,
    "message": "分享链接已失效"
  },
  "INVALID_TARGET": {
    "statusCode": 422,
    "message": "不能选择自己或群组"
  },
  "CHANNEL_NOT_VERIFIED": {
    "statusCode": 409,
    "message": "该联系渠道尚未验证"
  },
  "ADMIN_REQUIRED": {
    "statusCode": 403,
    "message": "没有管理权限"
  },
  "MFA_REQUIRED": {
    "statusCode": 403,
    "message": "请完成后台安全验证"
  },
  "SCOPE_FORBIDDEN": {
    "statusCode": 403,
    "message": "超出可管理范围"
  },
  "MEMBER_DUPLICATE": {
    "statusCode": 409,
    "message": "工号已存在"
  },
  "LAST_ADMIN": {
    "statusCode": 409,
    "message": "请保留至少一个有效超级管理员"
  },
  "INVALID_STATE": {
    "statusCode": 409,
    "message": "当前状态不支持此操作"
  },
  "DEPARTMENT_DUPLICATE": {
    "statusCode": 409,
    "message": "部门编码已存在"
  },
  "INVALID_LEADER": {
    "statusCode": 422,
    "message": "负责人必须在该部门有效任职"
  },
  "DEPARTMENT_CYCLE": {
    "statusCode": 409,
    "message": "不能移动到自身或子部门"
  },
  "DEPARTMENT_NOT_EMPTY": {
    "statusCode": 409,
    "message": "请先处理子部门和成员"
  },
  "RECEIPT_KEY_UNAVAILABLE": {
    "statusCode": 503,
    "message": "幂等响应暂不可读取，请稍后使用同一请求键重试。"
  }
} as const
const ownedTables = ["ct_member_profile", "ct_pair", "ct_request", "ct_external_identity", "ct_personal", "ct_preferences", "ct_verified_channel", "ct_share_token", "ct_directory_policy", "ct_field_policy_key", "ct_rate_limit", "ct_visibility_rule", "ct_idempotency"]
export function contactsCapabilities(shared: CapabilityPolicy['errors']): CapabilityPolicy {
 return { errors: { ...shared, ...contactsErrors }, readScopes: {"contacts__connected_subject": {"fragments": ["contacts__subject_external_eligibility"], "blocks": ["assert", "executeFragment", "page", "read", "treeQuery"], "datasources": {"Lark": {"read": ["feishu_admin.ct_directory_policy", "feishu_admin.ct_preferences", "feishu_admin.ct_visibility_rule", "feishu_admin.department", "feishu_admin.member_department", "feishu_admin.msg_policy", "feishu_admin.scope_department", "feishu_admin.scope_group", "feishu_admin.scope_member", "feishu_admin.scope_set", "feishu_admin.user_group", "feishu_admin.user_group_member"], "functions": []}}}, "contacts__connected_pair_subject": {"fragments": ["contacts__subject_card"], "blocks": ["assert", "executeFragment", "page", "read", "treeQuery"], "datasources": {"Lark": {"read": ["feishu_admin.ct_directory_policy", "feishu_admin.ct_preferences", "feishu_admin.ct_visibility_rule", "feishu_admin.department", "feishu_admin.member_department", "feishu_admin.msg_policy", "feishu_admin.scope_department", "feishu_admin.scope_group", "feishu_admin.scope_member", "feishu_admin.scope_set", "feishu_admin.user_group", "feishu_admin.user_group_member", "feishu_admin.tenant", "feishu_admin.member", "feishu_admin.tenant_account"], "functions": []}}}, "contacts__request_peer_subject": {"fragments": ["contacts__subject_card"], "blocks": ["assert", "executeFragment", "page", "read", "treeQuery"], "datasources": {"Lark": {"read": ["feishu_admin.ct_directory_policy", "feishu_admin.ct_preferences", "feishu_admin.ct_visibility_rule", "feishu_admin.department", "feishu_admin.member_department", "feishu_admin.msg_policy", "feishu_admin.scope_department", "feishu_admin.scope_group", "feishu_admin.scope_member", "feishu_admin.scope_set", "feishu_admin.user_group", "feishu_admin.user_group_member", "feishu_admin.tenant", "feishu_admin.member", "feishu_admin.tenant_account"], "functions": []}}}, "contacts__request_list_subject": {"fragments": ["contacts__subject_card"], "blocks": ["assert", "executeFragment", "page", "read", "treeQuery"], "datasources": {"Lark": {"read": ["feishu_admin.ct_directory_policy", "feishu_admin.ct_preferences", "feishu_admin.ct_visibility_rule", "feishu_admin.department", "feishu_admin.member_department", "feishu_admin.msg_policy", "feishu_admin.scope_department", "feishu_admin.scope_group", "feishu_admin.scope_member", "feishu_admin.scope_set", "feishu_admin.user_group", "feishu_admin.user_group_member", "feishu_admin.tenant", "feishu_admin.member", "feishu_admin.tenant_account"], "functions": []}}}, "contacts__discovery_subject": {"fragments": ["contacts__subject_card"], "blocks": ["assert", "executeFragment", "page", "read", "treeQuery"], "datasources": {"Lark": {"read": ["feishu_admin.ct_directory_policy", "feishu_admin.ct_preferences", "feishu_admin.ct_visibility_rule", "feishu_admin.department", "feishu_admin.member_department", "feishu_admin.msg_policy", "feishu_admin.scope_department", "feishu_admin.scope_group", "feishu_admin.scope_member", "feishu_admin.scope_set", "feishu_admin.user_group", "feishu_admin.user_group_member", "feishu_admin.tenant", "feishu_admin.member", "feishu_admin.tenant_account"], "functions": []}}}, "contacts__share_subject": {"fragments": ["contacts__subject_card"], "blocks": ["assert", "executeFragment", "page", "read", "treeQuery"], "datasources": {"Lark": {"read": ["feishu_admin.ct_directory_policy", "feishu_admin.ct_preferences", "feishu_admin.ct_visibility_rule", "feishu_admin.department", "feishu_admin.member_department", "feishu_admin.msg_policy", "feishu_admin.scope_department", "feishu_admin.scope_group", "feishu_admin.scope_member", "feishu_admin.scope_set", "feishu_admin.user_group", "feishu_admin.user_group_member", "feishu_admin.tenant", "feishu_admin.member", "feishu_admin.tenant_account"], "functions": []}}}}, writeScopes: {"contacts__lifecycle_member_subject": { fragments: ["contacts__invalidate_member_requests"], blocks: ["count", "assert", "currentTime", "update"], datasources: { Lark: { read: ["feishu_admin.ct_pair", "feishu_admin.ct_request"], write: ["feishu_admin.ct_request"] } } }, "contacts__policy_tenant_subject": { partition: "tenant", fragments: ["contacts__invalidate_tenant_requests"], blocks: ["count", "assert", "currentTime", "update"], datasources: { Lark: { read: ["feishu_admin.ct_pair", "feishu_admin.ct_request"], write: ["feishu_admin.ct_request"] } } }, "contacts__accepted_peer_subject": {"fragments": ["contacts__accept_peer"], "blocks": ["assert", "executeFragment", "read", "create", "update", "randomId"], "datasources": {"Lark": {"read": ["feishu_admin.external_organization", "feishu_admin.external_contact", "feishu_admin.member_external_contact", "feishu_admin.ct_external_identity"], "write": ["feishu_admin.external_organization", "feishu_admin.external_contact", "feishu_admin.member_external_contact", "feishu_admin.ct_external_identity"]}}}, "contacts__removed_peer_subject": {"fragments": ["contacts__remove_peer"], "blocks": ["assert", "executeFragment", "read", "update"], "datasources": {"Lark": {"read": ["feishu_admin.ct_external_identity", "feishu_admin.ct_personal"], "write": ["feishu_admin.ct_personal", "feishu_admin.member_external_contact"]}}}, "contacts__pair_subject_proof": {"fragments": ["organization__contacts_lock_subject"], "blocks": ["read", "assert"], "datasources": {"Lark": {"read": ["feishu_admin.tenant"], "write": ["feishu_admin.tenant"]}}}}, blocks: ['read','list','page','count','create','update','upsert','delete','assert','executeFragment','currentTime','randomId','secretCrypto','callDbFunction'], modules: ['contacts','auth','organization','audit','platformjobs','messenger','platformadministration'], datasources: { Lark: { read: [...ownedTables.map(table=>'feishu_admin.'+table),'feishu_admin.tenant','feishu_admin.member','feishu_admin.member_department','feishu_admin.field_definition','feishu_admin.field_presentation_rule','feishu_admin.scope_set'], functions: ['feishu_admin.read_contact_discovery_candidates','feishu_admin.read_contact_discovery_identity','feishu_admin.read_contact_share_identity','feishu_admin.read_contact_request_identity','feishu_admin.read_contact_pair_identity','feishu_admin.read_contact_personal_identity'], writeFunctions: ['feishu_admin.lock_contact_discovery_tenant','feishu_admin.lock_contact_share_tenant','feishu_admin.lock_contact_request_tenant','feishu_admin.lock_contact_tenant_shared','feishu_admin.lock_contact_tenant_exclusive'], write: ownedTables.filter(table=>table!=='ct_verified_channel').map(table=>'feishu_admin.'+table) } } }
}

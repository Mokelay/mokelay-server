import type { CapabilityPolicy, ExecutionContext } from 'mokelay-server-core/utils/execution-context'
import { mokelayError } from 'mokelay-server-core/utils/mokelay-error'
import type { ApprovedDnsTarget } from 'mokelay-server-core/utils/orchestration-schema'
import { normalizeDomain } from 'mokelay-server-core/utils/processors/domain-name'

export const organizationErrors = {
  INVALID_LEADER: { statusCode:422, message:'负责人必须在该部门有效任职。' },
  MEMBER_INACTIVE: { statusCode:409, message:'成员或组织账号当前状态不允许继续交接。' },
  OFFBOARDING_EXECUTION_FAILED: { statusCode:503, message:'离职交接批次暂未完成，将按任务策略重试。' },
  SERVICE_FORBIDDEN: { statusCode:403, message:'该内部操作需要有效的后台任务上下文。' },
  IMPORT_SOURCE_UNAVAILABLE: { statusCode:503, message:'导入文件存储暂不可用，请稍后重试。' },
  IMPORT_EXECUTION_FAILED: { statusCode:503, message:'导入批次暂未完成，将按任务策略重试。' },
  RETENTION_ALREADY_RELEASED: { statusCode:409, message:'保留锁已解除。' },
  ASSIGNMENT_ALREADY_ACTIVE: { statusCode:409, message:'该成员已持有同一角色的有效任职。' },
  ASSIGNMENT_REVOKED: { statusCode:409, message:'该管理员任职已撤销。' },
  ROLE_CODE_CONFLICT: { statusCode:409, message:"角色编码已在当前企业使用。" },
  SCOPE_DOMAIN_INCOMPATIBLE: { statusCode:422, message:"范围对象域与权限资源类型不兼容。" },
  SUPER_ROLE_CORE_PROTECTED: { statusCode:409, message:"超级管理员已有核心权限及范围不可移除或替换。" },
  QUOTA_RULE_AMBIGUOUS: {statusCode:409,message:'同一配额维度存在重复规则，请先修复数据。'},
  GROUP_NAME_CONFLICT: {statusCode:409,message:'用户组名称已被占用。'},
  GROUP_STATIC_REQUIRED: {statusCode:409,message:'仅静态组可手动维护成员。'},
  GROUP_RULE_NOT_COMPUTED: {statusCode:409,message:'规则尚未生成可用成员快照。'},
  FIELD_CODE_CONFLICT: {statusCode:409,message:"该实体字段编码已被占用。"},
  DEPARTMENT_CODE_CONFLICT: {statusCode:409,message:"部门编码已被占用。"},
  DOMAIN_IN_USE: {statusCode:409,message:"域名仍被启用中的SSO身份源绑定。"},
  DOMAIN_DNS_UNAVAILABLE: {statusCode:503,message:"DNS查询暂不可用或响应超出验证预算。"},
  "SESSION_REVOKED": {
    "statusCode": 401,
    "message": "登录会话已失效或已被管理员吊销"
  },
  "ADMIN_PERMISSION_REQUIRED": {
    "statusCode": 403,
    "message": "缺少当前操作所需的管理员权限点"
  },
  "SCOPE_FORBIDDEN": {
    "statusCode": 403,
    "message": "目标对象超出当前管理员被授予的数据范围"
  },
  "PRIVILEGE_ESCALATION_DENIED": {
    "statusCode": 403,
    "message": "子管理员不可授予超出自身范围或角色的权限"
  },
  "OWNER_REQUIRED": {
    "statusCode": 403,
    "message": "仅当前企业创建人可执行此操作"
  },
  "STEP_UP_REQUIRED": {
    "statusCode": 403,
    "message": "高危治理操作须提供5分钟内有效的Auth二次验证凭据"
  },
  "RESOURCE_NOT_FOUND": {
    "statusCode": 404,
    "message": "目标组织资源不存在或不在当前租户"
  },
  "VERSION_CONFLICT": {
    "statusCode": 409,
    "message": "对象版本已变更，请重新读取最新row_version后重试"
  },
  "IDEMPOTENCY_CONFLICT": {
    "statusCode": 409,
    "message": "相同Idempotency-Key携带了不同的请求参数"
  },
  "DOMAIN_ALREADY_EXISTS": {
    "statusCode": 409,
    "message": "该域名与用途已在当前租户登记"
  },
  "DEPARTMENT_CYCLE": {
    "statusCode": 409,
    "message": "移动部门将形成父子环路或超过15层上限"
  },
  "DEPARTMENT_NOT_EMPTY": {
    "statusCode": 409,
    "message": "待归档部门或其子部门仍存在在职成员，请先指定迁移目标部门"
  },
  "EMPLOYEE_NO_CONFLICT": {
    "statusCode": 409,
    "message": "工号已被租户内其他成员占用"
  },
  "REPORTING_CYCLE": {
    "statusCode": 409,
    "message": "上下级汇报关系存在自环或传递环路"
  },
  "LAST_SUPER_ADMIN": {
    "statusCode": 409,
    "message": "不允许冻结、离职或撤销租户最后一位活跃超级管理员或企业创建人"
  },
  "GROUP_IN_USE": {
    "statusCode": 409,
    "message": "用户组仍被安全策略或权限范围引用，禁止直接删除"
  },
  "SCOPE_FROZEN_BY_POLICY": {
    "statusCode": 409,
    "message": "该范围集合已被已发布安全策略绑定冻结，请新建范围集合"
  },
  "FILE_NOT_READY": {
    "statusCode": 409,
    "message": "导入源文件尚未通过病毒扫描或不可用"
  },
  "VALIDATION_FAILED": {
    "statusCode": 422,
    "message": "字段格式、枚举、主部门约束或接收人状态不合法"
  },
  "DICTIONARY_ITEM_DISABLED": {
    "statusCode": 422,
    "message": "所选组织字典项已停用"
  },
  "PRIMARY_DEPARTMENT_INVALID": {
    "statusCode": 422,
    "message": "每名成员必须且只能指定一个主部门"
  },
  "IMPORT_LIMIT_EXCEEDED": {
    "statusCode": 422,
    "message": "单批导入超过2000行上限"
  },
  "RECEIVER_INVALID": {
    "statusCode": 422,
    "message": "资产接收人必须为同租户活跃且非本人的成员"
  },
  "TARGET_NOT_SUPER_ADMIN": {
    "statusCode": 422,
    "message": "企业创建人只能转移给同租户活跃超级管理员"
  },
  "RETENTION_HELD": {
    "statusCode": 423,
    "message": "目标资源处于有效法务保留锁保护期，禁止清理"
  },
  "RATE_LIMITED": {
    "statusCode": 429,
    "message": "管理操作频率超限"
  }
} as const
const ownedTables = ["tenant", "tenant_domain", "tenant_owner", "tenant_setting", "org_dictionary", "org_dictionary_item", "member", "department", "member_department", "department_leader", "member_reporting_line", "user_group", "user_group_member", "field_definition", "field_option", "member_field_value", "department_field_value", "field_presentation_rule", "member_invitation", "member_lifecycle_event", "scope_set", "scope_member", "scope_department", "scope_group", "permission", "admin_role", "admin_role_grant", "admin_assignment", "scope_room", "external_organization", "external_contact", "member_external_contact", "member_join_request", "invitation_redemption", "org_offboarding", "org_idempotency"]
export function organizationCapabilities(shared: CapabilityPolicy['errors']): CapabilityPolicy {
 return { errors: { ...shared, ...organizationErrors, OFFBOARDING_PEER_FAILED: { statusCode: 409, message: '外部资源关系清理失败，请检查交接任务后重试。' } }, blocks: ['aggregate', 'count', 'callDbFunction', 'read', 'list', 'page', 'treeQuery', 'assert', 'executeFragment', 'currentTime', 'update', 'upsert', 'delete', 'secretCrypto', 'create', 'randomId', 'dnsLookup'], modules: ['organization', 'auth', 'audit', 'platformjobs', 'docs', 'calendar', 'messenger', 'tasks', 'platformadministration', 'files'], datasources: { Lark: { read: [...ownedTables.map(t => 'feishu_admin.' + t), 'feishu_admin.cal_room'], write: ownedTables.map(t => 'feishu_admin.' + t), functions: ['feishu_admin.read_offboarding_peer_lock_tenants', 'feishu_admin.resolve_invitation_route', 'feishu_admin.resolve_join_request_route'] } } }
}
export async function resolveOrganizationDns(reference: string, name: string, module: string, context: ExecutionContext): Promise<ApprovedDnsTarget> {
 if (module !== 'organization' || reference !== 'lark.organization.domain_txt' || context.entrypoint !== 'http' || !context.principal?.memberId || context.service || context.staff || context.operator || context.job) throw mokelayError('RUNTIME_CAPABILITY_DENIED', 'DNS 解析能力未获授权。', 403)
 const prefix = '_mokelay-verification.'
 if (!name.startsWith(prefix) || normalizeDomain(name.slice(prefix.length)) !== name.slice(prefix.length)) throw mokelayError('RUNTIME_CAPABILITY_DENIED', 'DNS 名称不属于登记的验证用途。', 403)
 let servers: string[] | undefined
 try { if (process.env.LARK_ORGANIZATION_DNS_SERVERS_JSON) { const configured: unknown = JSON.parse(process.env.LARK_ORGANIZATION_DNS_SERVERS_JSON); if (!Array.isArray(configured) || configured.length < 1 || configured.length > 3 || configured.some(x => typeof x !== 'string' || x.length > 255)) throw new Error(); servers = configured } }
 catch { throw mokelayError('RUNTIME_CONTEXT_INVALID', 'DNS 解析器部署配置无效。', 503) }
 return { servers, timeoutMs: 2000, maxRecords: 20, maxResponseBytes: 4096 }
}

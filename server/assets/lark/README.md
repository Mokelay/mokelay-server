# Lark 服务端 Git 资产

本目录的 `manifest.json` 是应用执行入口与依赖版本的权威清单。`published` 表示此本地发布制品可被运行时装载，不表示已部署生产。

当前发布 `lark-mysql-api-names-v159` 登记 497 个 HTTP 入口。API 文件名去掉 `.json` 后就是 DSL 的 `uuid` 和 URL 末段。例如 `apis/tasks_task_list.json` 使用 `tasks_task_list`，通过 `GET /api/lark/tasks_task_list` 调用。旧 UUID 地址已停用，不提供别名或重定向。WSS 和 Job 保留原有入口。

全部入口、所属模块和测试证据见 Lark 工作区的 `design/platform/dsl/coverage.html`。旧地址按原方法调用时，检查响应体中的 `ok: false` 和 `error.code: API_JSON_NOT_FOUND`。普通 JSON 仍可能返回 HTTP 200。生产环境的第三方回调登记与内部签名路径需要一起切换。

## 历史模块验收

下文按版本记录的测试结果和当时的开发进度仅适用于对应的历史发布。

本地测试使用 MySQL 的 `lark` 数据库，完整 229 张业务表和受限运行身份已建好。Auth 在 `lark-mysql-auth-v44` 上完成 87 个 HTTP 操作及 6 类 Job 的 MySQL 验收：46 个测试文件、452 项测试通过，零失败、零跳过；另对同一打包制品复验全部 24 项文档调用用例，补齐 Job 载荷、租约释放和收据的数据断言。复验不重复计入 452 项覆盖数。

可浏览报告位于 Lark 文档工作区 `design/platform/dsl/validation-mysql-auth.html`，对应 JSON 记录发布、制品和数据库摘要。已验证的 Node 制品归档在 `artifacts/releases/lark-mysql-auth-v44.node.tar.gz`。历史 PostgreSQL 证据和失败尝试独立保留，不计入本次 MySQL 通过数。

Organization 在 `lark-mysql-organization-v69` 完成 56 项 HTTP 和 5 类 Job 验收：35 个测试文件、423 项测试通过，零失败、零跳过。包含全部 56 条实际文档调用与 MySQL 数据断言、2,000 行导入、真实 Web／Worker 离职交接、跨租户并发与受限身份检查；6 项离职交接 IDE 保存重载另行通过。报告见 `design/platform/dsl/validation-mysql-organization.html`，对应制品归档为 `artifacts/releases/lark-mysql-organization-v69.node.tar.gz`。本模块没有单独声明 WS 协议，其他模块的 WS 和公共 HTTP 仍按原计划实施。

Contacts 在 `lark-mysql-contacts-v121` 已完成全部 46 个 HTTP 与 2 类 Job 的整批验收：50 个完整测试文件、634 项通过、零失败、零跳过。报告见 `design/platform/dsl/validation-mysql-contacts.html`，归档为 `artifacts/releases/lark-mysql-contacts-v121.node.tar.gz`。下述 v74、v75 内容保留为历史开发批次记录，其当时的待办数量不代表当前完成状态。

历史记录：Contacts 的 v74 开发批次在上述能力上加入隐私更新，共 11 项 HTTP。79 项去重检查通过：70 项接口 MySQL 检查、8 项通用增量 MySQL 检查和 1 项宿主配置检查；15 项 IDE 往返通过。每个接口执行生成 curl 并核对数据库，Cookie 与真实密码／TOTP／PKCE Bearer 均验证。批量作废覆盖 125 条来信，旧 Auth 绑定或失效索引不能授权发现。一次组合测试修正为先断言隐私关闭时分享被拒绝、再显式开启；6 项相关测试复跑通过，重复执行不计入覆盖数。报告为 `design/platform/dsl/validation-mysql-contacts-foundation-v74-packaged.html`，归档为 `artifacts/releases/lark-mysql-contacts-v74.foundation.tar.gz`。其余 35 项 Contacts 操作及后台闭环继续实施，未标为模块完成。

历史记录：Contacts 的 v75 批次完成渠道同步 Job 的四个 Auth 生产入口、受限证明读取和索引提交。149 项 MySQL 检查通过：原 11 个接口的 70 项、Job 的 14 项，以及 Auth 绑定／注册／邀请／恢复的 65 项回归；20 项 IDE 往返通过。包含旧领取结果拒绝、重复／乱序任务、人工死信恢复、打包 Worker 崩溃回滚与新领取恢复。MySQL 0019 已应用且重复校验通过，无业务数据迁移。报告见 `design/platform/dsl/validation-mysql-contacts-channel-v75-packaged.html`，归档 `artifacts/releases/lark-mysql-contacts-v75.channel.tar.gz`。其余 35 个 Contacts HTTP 和完整模块验收继续实施；未增加完整模块通过数。

通用 `csv_parse` 已补充到Core与IDE：显式静态行数/列数/字段码点/输入及输出字节预算，保留原始字符串与行号，拒绝重复或未批准表头。它不负责文件授权或业务写入；成员导入已接入并通过上述MySQL验收。

查询条件 `STARTSWITH` 表示不区分大小写的字面前缀；`%`、`_`、`!` 会转义后作为绑定参数使用。必填前缀不能为空，可选空值可忽略。它与既有 `LIKE` 模糊包含语义分别保留，IDE 提供同名条件选项。

| 原 operationId | 实际入口 | Fragment |
|---|---|---|
| AUTH_BOOTSTRAP | `GET /api/lark/auth_bootstrap` | `auth__bootstrap` |
| AGREEMENTS_LIST | `GET /api/lark/auth_agreements_list` | `auth__agreements` |
| AUTH_FLOW_CANCEL | `POST /api/lark/auth_flow_cancel` | `auth__flow_cancel` |
| NOTIFICATION_PREFERENCES | `POST /api/lark/auth_notification_preferences` | `auth__notification_preferences` |
| AUTH_FLOW_CREATE | `POST /api/lark/auth_flow_create` | `auth__flow_create` |
| QR_CANCEL | `POST /api/lark/auth_qr_cancel` | `auth__qr_cancel` |
| QR_STATUS | `GET /api/lark/auth_qr_status` | `auth__qr_status` |
| AGREEMENT_CONSENT | `POST /api/lark/auth_agreement_consent` | `auth__consent` |
| AUTH_OTP_STATUS | `GET /api/lark/auth_otp_status` | `auth__otp_status` |
| AUTH_OTP_SEND | `POST /api/lark/auth_otp_send` | `auth__otp_send` |
| AUTH_OTP_VERIFY | `POST /api/lark/auth_otp_verify` | `auth__otp_verify` |
| AUTH_ACCOUNTS | `GET /api/lark/auth_accounts` | `auth__accounts` |
| AUTH_PASSWORD_VERIFY | `POST /api/lark/auth_password_verify` | `auth__password_verify` |
| AUTH_ACCOUNT_SELECT | `POST /api/lark/auth_account_select` | `auth__account_select` |
| AUTH_MFA_VERIFY | `POST /api/lark/auth_mfa_verify` | `auth__mfa_verify` |
| PASSWORD_INITIAL | `POST /api/lark/auth_password_initial` | `auth__password_initial` |
| MFA_ENROLL_START | `POST /api/lark/auth_mfa_enroll_start` | `auth__mfa_enroll_start` |
| MFA_ENROLL_CONFIRM | `POST /api/lark/auth_mfa_enroll_confirm` | `auth__mfa_enroll_confirm` |
| MFA_ENROLL_CANCEL | `POST /api/lark/auth_mfa_enroll_cancel` | `auth__mfa_enroll_cancel` |
| MFA_CODES_ACK | `POST /api/lark/auth_mfa_codes_ack` | `auth__mfa_codes_ack` |
| MFA_FLOW_CODES_REGENERATE | `POST /api/lark/auth_mfa_flow_codes_regenerate` | `auth__mfa_flow_codes_regenerate` |
| SESSION_REFRESH | `POST /api/lark/auth_session_refresh` | `auth__session_refresh` |
| AUTH_COMPLETE | `POST /api/lark/auth_complete` | `auth__complete` |
| SESSION_CONTEXTS | `GET /api/lark/auth_session_contexts` | `auth__session_contexts` |
| DEVICES_LIST | `GET /api/lark/auth_devices_list` | `auth__devices_list` |
| SESSION_REVOKE | `POST /api/lark/auth_session_revoke` | `auth__session_revoke` |
| PASSWORD_RESET | `POST /api/lark/auth_password_reset` | `auth__password_reset` |
| ACCOUNT_SECURITY_GET | `GET /api/lark/auth_account_security_get` | `auth__security_overview` |
| AUTH_GRANT_CREATE | `POST /api/lark/auth_grant_create` | `auth__grant_create` |
| ACCOUNT_PASSWORD_CHANGE | `POST /api/lark/auth_account_password_change` | `auth__password_change` |
| MFA_DISABLE | `POST /api/lark/auth_mfa_disable` | `auth__mfa_disable` |
| MFA_CODES_REGENERATE | `POST /api/lark/auth_mfa_codes_regenerate` | `auth__account_codes_regenerate` |
| ACCOUNT_CODES_ACK | `POST /api/lark/auth_account_codes_ack` | `auth__account_codes_ack` |
| AUTH_FLOW_GET | `GET /api/lark/auth_flow_get` | `auth__flow_get` |
| BINDING_CHANGE | `POST /api/lark/auth_binding_change` | `auth__binding_change` |
| ADMIN_EFFECTIVE_POLICY | `GET /api/lark/auth_admin_effective_policy` | `auth__admin_effective_policy` |
| ADMIN_RECOVERY_ADMINS | `GET /api/lark/auth_admin_recovery_admins` | `auth__admin_recovery_admins` |
| ADMIN_RECOVERY_ADMIN_REGISTER | `POST /api/lark/auth_admin_recovery_admin_register` | `auth__admin_recovery_admin_register` |
| ADMIN_ACCOUNT_RESTRICT | `POST /api/lark/auth_admin_account_restrict` | `auth__admin_account_restrict` |
| ONBOARDING_TENANT_CREATE | `POST /api/lark/auth_onboarding_tenant_create` | `auth__registration` |
| ADMIN_INVITATION_CREATE | `POST /api/lark/auth_admin_invitation_create` | `auth__admin_invitation_create` |
| INVITATION_PREVIEW | `POST /api/lark/auth_invitation_preview` | `auth__invitation_preview` |
| ADMIN_INVITATION_REVOKE | `POST /api/lark/auth_admin_invitation_revoke` | `auth__admin_invitation_revoke` |
| ADMIN_INVITATION_LIST | `GET /api/lark/auth_admin_invitation_list` | `auth__admin_invitations_list` |
| ADMIN_JOIN_LIST | `GET /api/lark/auth_admin_join_list` | `auth__admin_requests_list` |
| ADMIN_JOIN_DECIDE | `POST /api/lark/auth_admin_join_decide` | `auth__admin_join_decide` |
| INVITATION_JOIN | `POST /api/lark/auth_invitation_join` | `auth__invitation_join` |
| JOIN_STATUS | `GET /api/lark/auth_join_status` | `auth__join_status` |
| QR_CREATE | `POST /api/lark/auth_qr_create` | `auth__qr_create` |
| QR_SCAN | `POST /api/lark/auth_qr_scan` | `auth__qr_scan` |
| QR_APPROVE | `POST /api/lark/auth_qr_approve` | `auth__qr_approve` |
| QR_REJECT | `POST /api/lark/auth_qr_reject` | `auth__qr_reject` |
| QR_CONSUME | `POST /api/lark/auth_qr_consume` | `auth__qr_consume` |
| NATIVE_AUTH_START | `POST /api/lark/auth_native_auth_start` | `auth__native_start` |
| NATIVE_AUTH_AUTHORIZE | `GET /api/lark/auth_native_auth_authorize` | `auth__native_authorize` |
| NATIVE_AUTH_APPROVE | `POST /api/lark/auth_native_auth_approve` | `auth__native_approve` |
| NATIVE_TOKEN | `POST /api/lark/auth_native_token` | `auth__native_token` |
| NATIVE_SESSION_GET | `GET /api/lark/auth_native_session_get` | `auth__native_session_get` |
| NATIVE_SESSION_REVOKE | `POST /api/lark/auth_native_session_revoke` | `auth__native_session_revoke` |
| ADMIN_POLICY_DRAFT | `POST /api/lark/auth_admin_policy_draft` | `auth__policy_draft` |
| ADMIN_POLICY_UPDATE | `POST /api/lark/auth_admin_policy_update` | `auth__policy_update` |
| ADMIN_POLICY_PREVIEW | `POST /api/lark/auth_admin_policy_preview` | `auth__policy_preview` |
| ADMIN_POLICY_PUBLISH | `POST /api/lark/auth_admin_policy_publish` | `auth__policy_publish` |
| ADMIN_POLICY_LIST | `GET /api/lark/auth_admin_policy_list` | `auth__policy_list` |
| ADMIN_AUDIT_LIST | `GET /api/lark/auth_admin_audit_list` | `auth__audit_list` |
| DELIVERY_RECEIPT | `POST /api/lark/auth_delivery_receipt`（mTLS） | `auth__delivery_receipt` |
| DELIVERY_RETRY | `POST /api/lark/auth_delivery_retry`（mTLS） | `auth__delivery_retry` |
| RECOVERY_SUBMIT | `POST /api/lark/auth_recovery_submit` | `auth__recovery_submit` |
| RECOVERY_STATUS | `POST /api/lark/auth_recovery_status` | `auth__recovery_status` |
| SUPPORT_RECOVERY_LIST | `GET /api/lark/auth_support_recovery_list`（工作人员 SSO） | `auth__recovery_list` |
| SUPPORT_RECOVERY_DETAIL | `GET /api/lark/auth_support_recovery_detail`（工作人员 SSO） | `auth__recovery_detail` |
| SUPPORT_RECOVERY_PREPARE | `POST /api/lark/auth_support_recovery_prepare`（工作人员 SSO） | `auth__recovery_prepare` |
| SUPPORT_RECOVERY_DECIDE | `POST /api/lark/auth_support_recovery_decide`（工作人员 SSO） | `auth__recovery_decide` |
| RECOVERY_GRANT | `POST /api/lark/auth_recovery_grant` | `auth__recovery_grant` |
| RECOVERY_EXECUTE | `POST /api/lark/auth_recovery_execute` | `auth__recovery_execute` |
| ADMIN_PROVIDER_LIST | `GET /api/lark/auth_admin_provider_list` | `auth__provider_list` |
| ADMIN_PROVIDER_CREATE | `POST /api/lark/auth_admin_provider_create` | `auth__provider_create` |
| ADMIN_PROVIDER_UPDATE | `POST /api/lark/auth_admin_provider_update` | `auth__provider_update` |
| ADMIN_PROVIDER_TEST | `POST /api/lark/auth_admin_provider_test` | `auth__provider_test` |
| ADMIN_PROVIDER_TEST_START | `POST /api/lark/auth_admin_provider_test_start` | `auth__provider_test_start` |
| ADMIN_PROVIDER_ENABLE | `POST /api/lark/auth_admin_provider_enable` | `auth__provider_enable` |
| ADMIN_PROVIDER_DISABLE | `POST /api/lark/auth_admin_provider_disable` | `auth__provider_disable` |
| ADMIN_FEDERATED_BIND | `POST /api/lark/auth_admin_federated_bind` | `auth__provider_bind` |
| SSO_START | `POST /api/lark/auth_sso_start` | `auth__sso_start` |
| SSO_CANCEL | `POST /api/lark/auth_sso_cancel` | `auth__sso_cancel` |
| SSO_OIDC_CALLBACK | `GET /api/lark/auth_sso_oidc_callback`（协议回调，固定 303） | `auth__sso_callback` |
| SSO_SAML_CALLBACK | `POST /api/lark/auth_sso_saml_callback`（协议回调，固定 303） | `auth__sso_callback` |
| tenantGet | `GET /api/lark/organization_tenant_get` | `organization__tenant_read` |
| tenantUpdate | `POST /api/lark/organization_tenant_update` | `organization__tenant_update` |
| orgContextGet | `GET /api/lark/organization_org_context_get` | `organization__context` |
| tenantSettingPut | `POST /api/lark/organization_tenant_setting_put` | `organization__setting_put` |
| dictionaryItemUpsert | `POST /api/lark/organization_dictionary_item_upsert` | `organization__dictionary_item_upsert` |
| dictionaryList | `GET /api/lark/organization_dictionary_list` | `organization__dictionary_list` |
| domainCreate | `POST /api/lark/organization_domain_create` | `organization__domain_create` |
| domainList | `GET /api/lark/organization_domain_list` | `organization__domain_list` |
| domainDelete | `POST /api/lark/organization_domain_delete` | `organization__domain_delete` |
| domainVerify | `POST /api/lark/organization_domain_verify` | `organization__domain_verify` |
| departmentTree | `GET /api/lark/organization_department_tree` | `organization__department_tree` |
| departmentCreate | `POST /api/lark/organization_department_create` | `organization__department_create` |
| departmentUpdate | `POST /api/lark/organization_department_update` | `organization__department_update` |
| departmentLeadersSet | `POST /api/lark/organization_department_leaders_set` | `organization__department_leaders` |
| departmentMove | `POST /api/lark/organization_department_move` | `organization__department_move` |
| departmentArchive | `POST /api/lark/organization_department_archive` | `organization__department_archive` |
| customFieldCreate | `POST /api/lark/organization_custom_field_create` | `organization__field_create` |
| customFieldUpdate | `POST /api/lark/organization_custom_field_update` | `organization__field_update` |
| customFieldList | `GET /api/lark/organization_custom_field_list` | `organization__field_list` |
| permissionCatalogList | `GET /api/lark/organization_permission_catalog_list` | `organization__permission_catalog` |

协议接口可选 query：`purpose=register|join|reconfirm`（默认 register）、`locale`（默认 zh-CN）。重复、空串和未知参数拒绝执行。JSON 响应使用 `{ok:true,data}` / `{ok:false,error:{code,message,details?}}`，同时返回服务端生成的 `X-Request-Id` 和 `Cache-Control: no-store`。

取消接口 body 为 `{"flow_id":"<UUID>"}`，需要浏览器绑定 Cookie、`X-CSRF-Token`、受信 `Origin` 与 16–128 字符的 `Idempotency-Key`。浏览器在业务事务内再次验证；流程、证明撤销、幂等结果和 Audit 所属 Fragment 的审计共同提交。重复完成返回既有结果；等待行锁后用当前时钟复验到期。

Auth 的 87 项 HTTP 配置及 6 类 Job 配置已通过上述本地 MySQL 验收，每项接口关联实际调用文档与数据库证据，覆盖拒绝后的无副作用、幂等和事务回滚。外部供应商使用受控测试服务，供应商沙箱联调和架构规模负载验收仍需单列。扫码入口仅在宿主配置可信授权页后开放。现有报销示例独立于本次迁移；Auth 不声明业务 WS 帧。


## 构建与本地验证

从 `mokelay-workspace` 运行 `npm run sync:server-core`，构建并安装当前本地 Core；此步骤不发布 npm 包。随后进入 `submodule/mokelay-server`：

```sh
npm run typecheck
npm run test:unit
npm run test:api
npm run test:lark
```

按模块完整验收可执行 `npm run test:lark -- --module=auth`；它要求该模块的全部规范操作均已绑定，运行所有 Auth 测试文件和共享 Worker/数据测试。通过后，在 Lark 工作区执行 `python3 scripts/record-dsl-validation.py --module auth` 登记证据。记录器要求每条成功调用关联同一 MySQL 权限版本的数据证据，并将结果保存为独立的 `validation-mysql-auth.json/html`，保留历史 PostgreSQL 报告。

`test:lark` 默认使用本机 MySQL 二进制，为每个测试文件创建独立实例，数据库名为 `lark`，装载完整 229 张业务表、权限种子和受限视图。夹具清理只作用于测试实例；现有本地 `lark` 不被 TRUNCATE。通过 `DSL_TEST_MYSQL_BIN` 指定 `mysqld` 路径，默认 `/opt/homebrew/bin/mysqld`；`LARK_SPEC_ROOT` 指向 `mokelay-lark-workspace`。默认串行执行测试文件；专用测试机可通过 `LARK_TEST_WORKERS` 显式提高并发；报告固定并核对 DSL、Core、构建制品及 MySQL 模型/权限/种子摘要。当前迁移未通过的测试仍会报错，不能把局部批次结果当作全量结果。

本地现有库的完整模型由 `scripts/install-lark-mysql-model.mjs` 安装；先执行 `scripts/validate-lark-mysql-schema.mjs` 验证同一份 DDL。隔离视图与受限身份分别通过 `scripts/validate-lark-mysql-security.mjs`、`scripts/install-lark-mysql-runtime.mjs` 验证和安装，目录种子由 `scripts/seed-lark-mysql.mjs` 追加。脚本只接受明确配置的本地 MySQL `lark`，保留既有报销表和数据。`db:lark:init` 仍仅初始化报销示例，不代表完成七模块模型安装。

本地运行凭据保存在 `artifacts/lark-mysql-local.env`（权限 0600），不能写入 JSON DSL、文档或报告。Web/Worker 使用 `lark_runtime` 中的受限视图访问底层 `lark`；`LARK_MYSQL_VIEWS_SCHEMA` 和 `LARK_MYSQL_SECURITY_SHA256` 必须与安装结果一致。现有安装的排序规则修复通过 `scripts/migrate-lark-mysql-security.mjs` 执行显式迁移；仅更新已登记的 15 个权限对象，不修改业务数据。清理与人工重试的数据库限制由 `scripts/migrate-lark-mysql-maintenance.mjs` 显式迁移，已通过受限身份的到期删除、密文清空和状态转换检查。完整 Job/操作员验收仍在进行；本地常规凭据文件只配置 Web/Worker，专项测试使用独立专用身份。


结果位于 `artifacts/lark-validation.json` 与 `.html`。报告绑定发布摘要、所有资产、Core 包和整个 Node 制品摘要。失败、跳过和未运行不能登记为完成。

## 常驻角色

先用 `npm run build:lark` 构建，再执行 `node .output/server/index.mjs`。角色与连接均由进程环境配置，不能来自请求或 DSL：

| 环境变量 | 用途 |
|---|---|
| `LARK_SERVICE_HOST / LARK_SERVICE_PORT` | 独立 mTLS 监听地址与端口；启用服务入口时必须配置 |
| `LARK_SERVICE_TLS_CERT / LARK_SERVICE_TLS_KEY / LARK_SERVICE_CLIENT_CA` | 服务端证书、私钥和客户端 CA 的 PEM 内容 |
| `LARK_SERVICE_REGISTRY_JSON` | 服务证书指纹、binding、供应商范围与供应商签名密钥的宿主登记 |
| `LARK_RUN_ROLE=web` | 启动时预检发布和凭据，提供 HTTP 入口 |
| `Lark_DATABASE_URL` | 专用 Web 登录身份；MySQL 必须通过受限视图身份与权限检查；PostgreSQL 使用 `mokelay_app` |
| `LARK_AUTH_CSRF_KEY_B64` | 恰好 32 随机字节的规范 Base64；只能通过批准的凭据引用使用 |
| `LARK_AUTH_LOOKUP_KEY_B64` | 32 字节 Base64；标识索引、因子收据和请求摘要 HMAC |
| `LARK_AUTH_OTP_KEY_B64` | 32 字节 Base64；OTP 校验摘要 |
| `LARK_AUTH_RECOVERY_KEY_B64` | 32 字节 Base64；账号与批次绑定的恢复码摘要 |
| `LARK_AUTH_IDENTIFIER_KEY_B64` | 32 字节 Base64；登录标识加解密 |
| `LARK_ORGANIZATION_CONTACT_KEY_B64` | 32 字节 Base64；仅 Organization 可使用的成员电话加密/HMAC，与 Auth 标识密钥隔离 |
| `LARK_AUTH_SESSION_KEY_B64` | 32 字节 Base64；5 秒刷新后继缓存加密 |
| `LARK_AUTH_CURSOR_KEY_B64` | 32 字节 Base64；账号、会话与页大小绑定的设备游标 |
| `LARK_AUTH_HINT_KEY_B64` | 32 字节 Base64；浏览器绑定的账号提示 |
| `LARK_AUTH_DELIVERY_KEY_B64` | 32 字节 Base64；认证投递载荷加解密 |
| `LARK_AUTH_VAULT_RESOLVE_URL / LARK_AUTH_VAULT_API_TOKEN` | 受控 TOTP 保险库读取服务及 Bearer 凭据；非回环目标必须 HTTPS，测试服务不代表真实供应商联调 |
| `LARK_AUTH_VAULT_CREATE_URL / LARK_AUTH_VAULT_DELETE_URL` | 待绑定密钥创建与 Worker 删除服务；共享保险库 Bearer 凭据 |
| `LARK_AUTH_PASSWORD_SCREEN_URL / LARK_AUTH_PASSWORD_SCREEN_API_TOKEN` | 受控泄露口令桶查询服务及 Bearer 凭据；只发送 SHA-256 前 5 位，不发送口令或完整摘要 |
| `LARK_PUBLIC_ORIGINS` | 逗号分隔的可信完整 Origin，不含路径；浏览器写接口在 Web 启动时要求配置 |
| `LARK_RUN_ROLE=worker` | 提供 Worker 与 `/health`，拒绝业务 HTTP 请求 |
| `LARK_WORKER_DATABASE_URL` | 独立受限 Worker 登录身份；MySQL 仅持有已授权视图/过程权限，覆盖 Worker 的 Lark 数据源 |
| `LARK_WORKER_ID` | 可选，最长 100 字符；默认自动生成 |
| `NITRO_HOST` / `NITRO_PORT` | 监听地址与端口；Web/Worker 分别配置 |
| `LARK_ASSET_DIR` | 可选测试资产目录；默认使用制品内打包资产 |

`GET /health` 在发布预校验、凭据检查和角色装配完成前返回 503，状态为 `starting`；成功后返回 200、`ready`。初始化失败持续返回 503、`failed`，关闭期间为 `stopping`。非就绪状态不处理业务请求；Worker 即使就绪也不开放业务 HTTP。部署与测试应等待真实就绪后，再计算任务执行时限。

浏览器绑定 Cookie 带 Secure/HttpOnly/SameSite，真实浏览器联调需要 HTTPS。没有内置生产凭据或默认密钥。

Worker 只领取当前发布登记的类型。可选 reserve Fragment 在业务行锁之后校验有效租约，预留物理尝试次数，单独提交但不完成任务或生成完成收据；禁止外部副作用。准备 Fragment 可执行受控供应商调用和短只读事务；提交 Fragment 使用同连接 RLS 事务，把业务写入、任务状态和收据共同提交。默认租约 60 秒、20 秒续租由任务配置声明；旧 token 不能续租或提交。自动重试不包含事务内外部副作用。Auth 投递人工重试通过持久新代次 Job 实现；其余业务任务、Outbox 调度、保留清理和完整故障/负载验收继续实施。

## 修改、验证与文档同步

修改 JSON 后需生成新 `releaseId` 并更新文件 SHA-256；同一进程拒绝用不同内容重用已装载版本。依赖缺失、摘要不同、未发布或撤回均拒绝执行。`internal` 登记身份适配等宿主调用根；登记不会创建 HTTP 路由。请求固定使用一个完整快照，Fragment 不自动获得公网入口。

在 Lark 工作区维护 `design/platform/dsl/acceptance-map.json`，执行实际服务测试后运行：

```sh
python3 scripts/record-dsl-validation.py
python3 design/platform/contract.py auth api
python3 scripts/build-dsl-operation-manifest.py
python3 scripts/build-dsl-operation-manifest.py --check
python3 design/auth/tech-doc/api/verify.py
```

文档生成需要 `design/auth/tech-doc/api/requirements.txt` 中的依赖。`operation-manifest.json` 记录原方法、路径、operationId 及当前文件名标识；已验证地址由生成链投影，未完成接口继续标为待实现。规格校验结果与真实服务报告分开，原始 UI 用例不因后端子断言通过而被标记通过。

TOTP 保险库接收 `POST {reference,tenant_id}`，仅返回相同引用、租户及规范 Base64 的 `secret_base64`（16–64 字节）。引用格式为 `vault://lark/auth/totp/<UUID>`。宿主拒绝重定向，设置 5 秒和 4 KiB 响应上限；密钥不进入 DSL 变量。TOTP 校验组件仅返回匹配结果与时间步，时间步及恢复码的防重放由事务内 JSON DSL 更新负责。

密码安全目录接收 `POST {algorithm:"sha256",prefix:"<5 hex>"}`，返回相同 algorithm/prefix、`complete:true`、非空 `catalog_version` 和最多 4096 个规范小写 59 位 SHA-256 后缀 `suffixes`。响应上限 512 KiB，5 秒超时，拒绝重定向；缺失、截断或无效桶均拒绝设密。控制测试目录不代表真实泄露库联调。

绑定开始先提交 pending 引用及到期清理任务，再调用保险库；同键重试的 `otpauth_uri` 为 null。创建服务接收 `{reference,tenant_id,account_label,expires_at}`，首次返回 201 与 `{reference,tenant_id,created:true,otpauth_uri}`。URI 采用 SHA1/6 位/30 秒、20 随机字节的 Base32 密钥。创建幂等键为凭证 UUID，重复调用不能再次披露 seed。

`auth.vault_cleanup` 仅删除 revoked 或已过期待绑定密钥，跳过 enabled。删除接收 `{reference,tenant_id}`，以 `vault-delete:<UUID>` 为幂等键，返回 200 与 `{reference,tenant_id,deleted:true}`。服务必须永久记录引用删除墓碑，即使密钥尚未创建，以阻止取消与创建并发时重新产生孤立密钥。pending 到期不等于启用密钥的自动 TTL。

MFA 确认提升账号安全版本，使旧会话失效。当前原流程凭版本绑定的审计证明续办 ACK/重生成，使用原浏览器 Cookie 与 CSRF，并移除已失效的 `X-Account-Context`；这不会续期旧会话。恢复码仅首次响应展示；同键重试返回 `ONE_TIME_RESULT_UNAVAILABLE` 与批次引用，需新的 TOTP 时间步重生成。

生成的 `design/auth/tech-doc/api/dsl-calls.sh` 可通过 `LARK_RESPONSE_HEADERS` 保存响应头到一个尚不存在的私有文件（权限 0600，建议置于 mktemp -d 目录）。从 Set-Cookie 提取动态账号 Cookie 供后续调用；秘密不在 JSON 中返回。每次调用使用不同头文件，使用后删除。

账号安全操作：AUTH_GRANT_CREATE 把规范化完整请求、用途、账号、浏览器、来源会话与安全版本绑定，秘密只展示一次。改密/重置复用同一摘要规则，外部密码检查与哈希计算不持有业务事务。成功会撤销旧会话；改密的同键重试可使用原 Cookie 与原授权秘密取回结果，但该 Cookie 不恢复业务访问。auth.delivery 同时承担新设备与密码变更的必要安全通知。

管理接口使用当前权限与范围、可信后台会话及敏感写授权；运行语义见 [administration.md](contracts/auth/administration.md)。

| 原 operationId | 实际入口 | Fragment |
|---|---|---|
| ADMIN_EFFECTIVE_POLICY | `GET /api/lark/auth_admin_effective_policy` | `auth__admin_effective_policy` |
| ADMIN_RECOVERY_ADMINS | `GET /api/lark/auth_admin_recovery_admins` | `auth__admin_recovery_admins` |
| ADMIN_RECOVERY_ADMIN_REGISTER | `POST /api/lark/auth_admin_recovery_admin_register` | `auth__admin_recovery_admin_register` |
| ADMIN_ACCOUNT_RESTRICT | `POST /api/lark/auth_admin_account_restrict` | `auth__admin_account_restrict` |

企业注册：`POST /api/lark/auth_onboarding_tenant_create` → `auth__registration`。执行约束及通用组件升级见 `contracts/auth/onboarding.md`；需先完成 register Flow、当前协议确认与手机号 OTP，注册后继续首次设密、TOTP 和恢复码确认。

邀请创建、预览、列表、撤销、审批及加入：8 项实际入口与事务规则见 [invitations.md](contracts/auth/invitations.md)。同版本报告通过后才更新验证计数。

## 扫码登录绑定

| 原 operationId | 实际入口 | Fragment |
|---|---|---|
| QR_CREATE | `POST /api/lark/auth_qr_create` | `auth__qr_create` |
| QR_SCAN | `POST /api/lark/auth_qr_scan` | `auth__qr_scan` |
| QR_APPROVE | `POST /api/lark/auth_qr_approve` | `auth__qr_approve` |
| QR_REJECT | `POST /api/lark/auth_qr_reject` | `auth__qr_reject` |
| QR_CONSUME | `POST /api/lark/auth_qr_consume` | `auth__qr_consume` |

`LARK_AUTH_QR_AUTHORIZE_URL` 必须显式配置为可信 HTTPS 授权页，不含用户名、查询参数或片段；不从请求 Host 推导。前端页面不在本次后端交付范围。二维码秘密只在 URL 片段首次返回，数据库仅存摘要。授权端支持真实 H5 Cookie 或 Native Bearer 会话，禁止混用凭据；消费端仍是原始浏览器。详细生命周期见 `contracts/auth/qr.md`。

## Native 入口与调用

| 原 operationId | 实际入口 | Fragment |
|---|---|---|
| NATIVE_AUTH_START | `POST /api/lark/auth_native_auth_start` | `auth__native_start` |
| NATIVE_AUTH_AUTHORIZE | `GET /api/lark/auth_native_auth_authorize` | `auth__native_authorize` |
| NATIVE_AUTH_APPROVE | `POST /api/lark/auth_native_auth_approve` | `auth__native_approve` |
| NATIVE_TOKEN | `POST /api/lark/auth_native_token` | `auth__native_token` |
| NATIVE_SESSION_GET | `GET /api/lark/auth_native_session_get` | `auth__native_session_get` |
| NATIVE_SESSION_REVOKE | `POST /api/lark/auth_native_session_revoke` | `auth__native_session_revoke` |

客户端注册、PKCE、Cookie/Bearer 选择、撤销与 Worker 边界见 [native.md](contracts/auth/native.md)。文档工作区生成的 `dsl-calls.sh` 使用 `LARK_NATIVE_ACCESS_TOKEN`；双入口操作通过 `LARK_AUTH_MODE=cookie|bearer` 选择一种凭据。

## 策略编辑与发布

本批五项配置的完成状态以同版本执行证据为准。

| operationId | 实际调用 | 业务 Fragment |
|---|---|---|
| ADMIN_POLICY_DRAFT | `POST /api/lark/auth_admin_policy_draft` | `auth__policy_draft` |
| ADMIN_POLICY_UPDATE | `POST /api/lark/auth_admin_policy_update` | `auth__policy_update` |
| ADMIN_POLICY_PREVIEW | `POST /api/lark/auth_admin_policy_preview` | `auth__policy_preview` |
| ADMIN_POLICY_PUBLISH | `POST /api/lark/auth_admin_policy_publish` | `auth__policy_publish` |
| ADMIN_POLICY_LIST | `GET /api/lark/auth_admin_policy_list` | `auth__policy_list` |

新注册租户在创建事务内获得可编辑的 `auth.default` 发布基线。修改范围、新旧有效版本覆盖范围、CAS、幂等重放、300 秒预览、独立恢复路径及同事务撤销/审计/Outbox 由 DSL 完成。预认证路由只设置 RLS 分区，发布使用批准的路由租户与 grant 校验账号，不能伪造可信身份。预算、协议及限制见 [策略契约](contracts/auth/policy.md)。

整批服务测试通过 `npm run test:lark` 执行。每个用例可能包含多个真实 HTTP 请求、密码散列及数据库断言，默认场景总时限为 30 秒；Auth 每个文件创建完整 229 表、受限角色并完成发布预校验的初始化阶段单独允许 120 秒；包含 Worker 启动或真实 TOTP 时间步的用例显式声明更长时限。此时限不修改运行时单请求 deadline、事务预算、Worker 领取规则或任务处理等待上限。报告记录测试并发数及场景时限，负载目标仍须独立验证。

认证审计实际入口：`GET /api/lark/auth_admin_audit_list`，调用 `auth__audit_list`。需要当前后台会话及 `auth.audit.read`；按目标成员权限裁剪两个租户日志源，游标与会话、筛选条件绑定。详细分页、公开字段、时间精度及事务投影规则见 [审计契约](contracts/auth/audit.md)。

SSO 调用、固定回调地址、宿主 IdP 白名单、凭据保险库及材料清理契约见 Lark 工作区 `design/auth/tech-doc/api/sso-runtime.json`。回调 303 本身不证明登录成功；原浏览器继续领取流程。管理员 SSO 仍需本地 TOTP。

Auth 增加独立 `auth.retention` 周期 Worker；每表 100 行，清理与领取收据共同提交。部署身份和物理清理延迟约束见 Lark 文档 `maintenance-runtime.json`。私有人工死信恢复命令已包含在上述v44的MySQL与打包Worker验收中，见 `job-retry.sh` 与 `maintenance-runtime.json`；操作员身份不能读取生产密钥或扩大业务有效期。

原生认证共享出口仅记录风险审计；安装/证明/稳定会话预算独立。Auth 的 6 类业务 Job 已在v44完成MySQL生产、处理、终态和恢复证据绑定；后续开发版本的回归结果按版本另行记录；外部供应商沙箱及架构规模负载独立登记。

Calendar 内部交接在 v64 增加 35 个按业务命名的 Fragment，入口 `calendar.offboarding.batch` 仅供内部调用。完整 MySQL 模型为 229 表；0008/0009 已校验及应用。12 项内部配置与数据测试、2 项闭包/所有权检查、7 项现有离职查询 HTTP 复验、2 项 IDE 往返通过。详情见 `design/platform/dsl/validation-mysql-calendar-foundation-v64.html`；尚未增加公开 Calendar 接口、WS 或离职 Job 完成数。

Messenger 内部交接在 v65 增加 22 个业务命名 Fragment，包含跨租户锁计划、任期关闭/重建、群主继任与持久发现事件；0010 Worker权限迁移已验证及应用。15项Messenger数据/配置测试、12项Calendar回归、2项闭包/所有权、7项现有HTTP复验及2项IDE测试通过。报告见 `design/platform/dsl/validation-mysql-messenger-foundation-v65.html`；完整离职Job及Messenger公开HTTP/WS仍待完成。

Tasks 内部基础在 v66 增加47个业务命名Fragment，覆盖同租户交接、完成重算、循环、提醒、通知及审计同事务。0011列级Worker权限迁移已验证、应用并重复检查。50项配置/数据/既有HTTP检查与2项IDE测试通过；跨租户关系、完整离职Job与公开Tasks API仍待完成，见 `design/platform/dsl/validation-mysql-tasks-foundation-v66.html`。

Docs/Files 内部交接在 v67 增加12个业务命名Fragment；所有权、共享投影、交接明细、精确事件序号、审计/Outbox共同提交。61项配置/数据/既有HTTP检查与2项IDE往返通过。完整离职Job、公开API/WSS及文件处理任务仍待完成，见 `design/platform/dsl/validation-mysql-docs-files-foundation-v67.html`。

离职创建与重试已加入 v69 的业务命名 JSON，并登记 `organization.offboarding`、`organization.offboarding_watch`、`organization.offboarding_peer`。v68 的生成 curl、独立 Web/Worker、五模块交接与外部关系清理已完成专项验证；上述 v69 整模块验收已通过并归档。v69 修正未建立策略行时的默认外联行为，并保留显式拒绝。MySQL 0012–0015 安全迁移不修改业务数据；对应回归覆盖只读路由、越权写拒绝、租约回滚、全部相关租户的有序锁与策略复验。

Contacts v78：新增服务台列表和详情，按实时成员／部门／用户组范围过滤后分页，返回公开描述与已登记适配器状态。18 项 MySQL 场景和 2 项宿主配置检查、25 项 IDE 往返通过；包含两条文档 curl 的打包 Web 调用和全部 13 条 Contacts 入口的真实 PKCE Bearer／撤权校验。修复空查询参数与升序游标重复行，两次失败尝试保留在报告中。报告 `design/platform/dsl/validation-mysql-contacts-discovery-v78-packaged.html`；归档 `artifacts/releases/lark-mysql-contacts-v78.discovery.tar.gz`。Contacts 还剩 33 项 HTTP，完整模块验收数未增加。

Contacts v81：新增可信上下文，能力由固定发布清单、已登记适配器、当前策略及有效权限计算。25 项独立 MySQL 场景通过（7 项上下文、12 项服务台、6 项策略与 Native 回归），29 项 IDE 往返通过。文档 curl 覆盖上下文、服务台列表／详情和策略；Native 覆盖现有 14 条入口。管理员任职撤销、过期或角色禁用时沿用 Auth 的明确拒绝，不返回管理数据。报告 `design/platform/dsl/validation-mysql-contacts-context-v81-packaged.html`，归档 `artifacts/releases/lark-mysql-contacts-v81.context.tar.gz`。Contacts 余下 32 项 HTTP 继续实施，完整模块通过数不变。

Contacts v83：新增当前群组列表，按不可变创建记录分类、实时成员资格过滤后分页，并按顺序锁定源租户与群属主租户、复验候选结果。37 项独立 MySQL 场景、36 项 IDE 往返通过；文档 curl 覆盖群组、上下文、服务台列表／详情和策略，Native 覆盖现有 15 条入口。本地 lark 数据库已应用并验证 0020 受限锁过程迁移，重复执行无改动，229 张表模型不变。报告 `design/platform/dsl/validation-mysql-contacts-groups-v83-packaged.html`，归档 `artifacts/releases/lark-mysql-contacts-v83.groups.tar.gz`。Contacts 余下 31 项 HTTP 继续实施，完整模块通过数不变。

Contacts v86：新增本人申请撤回，按顺序锁定两端租户，再复验身份、锁定关系与申请，CAS 状态和版本、审计、Outbox、加密回执共同提交。21 项 MySQL 场景通过，包含真实密码／TOTP／PKCE Bearer、打包 Web 文档 curl、并发、整体回滚、锁等待撤权及旧回执不影响后来申请。新增 7 个 IDE 图在 v86 复验通过，v85 全部 43 个图通过。本地 lark 已迁移并复验 0021 两个受限身份／锁过程，未改业务数据或表模型。报告 `design/platform/dsl/validation-mysql-contacts-withdraw-v86-packaged.html`；归档 `artifacts/releases/lark-mysql-contacts-v86.withdraw.tar.gz`。Contacts 现有 16／46 项 HTTP 配置，剩余 30 项继续实施，完整模块验收数不变。

Contacts v88：新增通讯录管理范围创建，由 Organization Fragment 写入范围及成员／部门选择项。MFA 与当前范围授权、显式排除项检查、加密回执及跨模块审计回滚均由 DSL 表达。18 项 MySQL 场景、9 个新增 IDE 图往返通过，含 100 个成员加 100 个部门的完整数据断言、打包 Web 文档 curl 与现有 17 条入口的真实 Native 回归。本批无需数据库 DDL，继续使用已安装的 229 张表及 0021 权限版本。报告 `design/platform/dsl/validation-mysql-contacts-scopes-v88-packaged.html`；归档 `artifacts/releases/lark-mysql-contacts-v88.scopes.tar.gz`。Contacts 现有 17／46 项 HTTP 配置，剩余 29 项继续实施，完整模块验收数不变。

Contacts v90：新增范围列表，先检查当前授权及完整选择项，再进行分页；排除角色授权范围和无法完整表示的范围，支持字面量搜索及绑定当前权限／数据的游标。17 项 MySQL 场景全部通过，包含打包 Web 文档 curl 与 18 条入口的真实 Native 回归；10 个新增 IDE 图已在 v89 完成往返，v90 仅修复入口错误映射，图未变。本批无需 DDL。报告 `design/platform/dsl/validation-mysql-contacts-scope-list-v90-packaged.html`；归档 `artifacts/releases/lark-mysql-contacts-v90.scope-list.tar.gz`。Contacts 现有 18／46 项 HTTP 配置，剩余 28 项继续实施，完整模块验收数不变。

Contacts v92：新增部门创建和空部门归档。Organization Fragment 持有写入，Contacts DSL 负责当前权限、幂等与审计；父部门投影使用 Contacts 授权，归档保留历史且不级联删除。23 项 MySQL 场景和 10 个 IDE 图往返通过，含打包 Web 文档 curl、并发 CAS、跨模块失败回滚及现有 20 条入口的真实 Native 回归。本批无需 DDL。报告 `design/platform/dsl/validation-mysql-contacts-departments-v92-packaged.html`；归档 `artifacts/releases/lark-mysql-contacts-v92.departments.tar.gz`。Contacts 现有 20／46 项 HTTP 配置，剩余 26 项继续实施，完整模块验收数不变。

Contacts v95：新增字段展示规则写入与列表。一个逻辑规则原子维护 Organization 的 profile/search/api 三个场景，保持当前权限、双侧范围、CAS、目录版本和审计事件一致。26 项 MySQL 场景与 32 个唯一 IDE 图往返通过，包含 100 条完整返回、复合游标、数据库失败回滚、打包 Web 文档 curl 和 22 条真实 Native 路由。本批无需 DDL。报告 `design/platform/dsl/validation-mysql-contacts-fields-v95-packaged.html`；归档 `artifacts/releases/lark-mysql-contacts-v95.fields.tar.gz`。Contacts 现有 22／46 项 HTTP 配置，剩余 24 项继续实施；完整模块验收数不变。

Contacts v97：新增部门更新与移动。有效任职负责人、整棵子树及受影响成员授权、循环与深度检查、版本 CAS、加密幂等结果和审计事件由同一事务完成；员工目录可见人数独立于管理权限。27 项 MySQL 验收及 15 个 IDE 图往返通过，含 125 人精确统计、20 名负责人完整写入、并发防环、回滚、文档 curl 和 24 条真实 Native 路由。本批无 DDL。报告 `design/platform/dsl/validation-mysql-contacts-department-edit-v97-packaged.html`；归档 `artifacts/releases/lark-mysql-contacts-v97.department-edit.tar.gz`。Contacts 现有 24／46 项 HTTP 配置，剩余 22 项继续实施；完整模块验收数不变。

Contacts v99：新增可见部门列表，先按员工目录权限过滤再分页，管理权限不扩大可见集合；游标绑定身份、查询、策略版本和可见数据，人数按 MySQL 有效任职精确统计。21 项 MySQL 验收及 13 个唯一 IDE 图往返通过，含 100 部门完整返回、125 人统计、文字搜索、旧游标拒绝、撤权、文档 curl 和 25 条真实 Native 路由；文档重新生成后摘要保持一致。本批无 DDL。报告 `design/platform/dsl/validation-mysql-contacts-directory-v99-packaged.html`；归档 `artifacts/releases/lark-mysql-contacts-v99.directory.tar.gz`。Contacts 现有 25／46 项 HTTP 配置，剩余 21 项继续实施；完整模块验收数不变。

Contacts v102：新增成员创建与修改，Organization 持有写入；50 部门任职、工号唯一性、手机号兼容加密、可选字段清空、展示/编辑权限、幂等重放复验、CAS 并发与审计失败回滚通过。24 项 MySQL 验收、27 条真实 Native 路由、2 条文档 curl 及 35 个唯一 IDE 图往返通过。object_merge 运行时与 IDE 同步，Core 473 项通过（8 项可选 PG 跳过，不计入 MySQL）。无新增 DDL；229 表完整模型。报告 design/platform/dsl/validation-mysql-contacts-members-v102-packaged.html；归档 artifacts/releases/lark-mysql-contacts-v102.members.tar.gz。Contacts 27／46 HTTP，余 19 项；完整模块验收统计不变。

Contacts v104：新增成员管理列表，管理范围先于分页、姓名字面搜索、离职状态显式选择、字段脱敏及签名游标；100 成员与 50 任职完整返回，读取不产生业务写入。19 项 MySQL 验收、28 条真实 Native 路由、文档 curl 及 12 个 IDE 图往返通过。报告 design/platform/dsl/validation-mysql-contacts-member-list-v104-packaged.html；归档 artifacts/releases/lark-mysql-contacts-v104.member-list.tar.gz。Contacts 28／46 HTTP，余 18 项；完整模块验收统计不变。

Contacts v107：新增批量任职，50 成员 × 50 部门在全局／受限管理范围均通过；逐成员有序锁、全批 CAS、精确主部门、履历、审计、Outbox 与加密收据同事务。通用 create rows 采用参数化批量插入，保持 10000 节点预算。105 项真实 MySQL 验收（99 业务／6 组件）、29 条 Native 路由、文档 curl、12 个相关 DSL 图及 2 个批量组件 IDE 往返通过。报告 design/platform/dsl/validation-mysql-contacts-membership-v107-packaged.html；归档 artifacts/releases/lark-mysql-contacts-v107.membership.tar.gz。Contacts 29／46 HTTP，完整模块统计仍为 Auth＋Organization。

Contacts v109：新增可见范围例外保存／删除；现时 MFA、新旧范围权限、100 条同类规则上限、全局策略计数派生 CAS、防删除重建旧版本复用、加密幂等回放重新授权、deny 优先及整体回滚完成。22 项 MySQL 验收、31 条 Native 路由、文档 curl 和 9 个 DSL 图 IDE 往返通过。报告 design/platform/dsl/validation-mysql-contacts-visibility-v109-packaged.html；归档 artifacts/releases/lark-mysql-contacts-v109.visibility.tar.gz。Contacts 31／46 HTTP，完整模块统计仍为 Auth＋Organization。

Contacts v112：动作解析复核本租户权限、外部联系双方现时策略／偏好／范围、群成员和服务台权限。通用 readScope 保留调用者身份，以只读权限交集切换数据库对象范围并恢复；尚未发布的 Messenger 依赖保持不可用。43 项唯一 MySQL 场景、3 项宿主配置检查、32 条 Native 路由、文档 curl、19 个 DSL 图和 3 项通用 IDE 配置检查通过；解析前后核对业务表无副作用。Contacts 32／46 HTTP，完整模块统计仍为 Auth＋Organization。报告 design/platform/dsl/validation-mysql-contacts-actions-v112-packaged.html。

Contacts v114：部门成员名片按现时目录权限与字段规则投影，支持直属／后代任职去重、本人备注、字面及姓名全拼搜索、签名分页和目标管理能力；严格投影授权祖先字段。23 项 MySQL 场景、33 条 Native 路由、打包文档调用、38 个 DSL 图和 3 项 Processor IDE 检查通过。100 人完整返回，超过候选预算明确拒绝；大型目录与负载验收仍待完成。Contacts 33／46 HTTP，完整模块统计仍为 Auth＋Organization。报告 design/platform/dsl/validation-mysql-contacts-cards-v114-packaged.html。

Contacts v115：联系人详情、外部联系人、本人星标和统一检索共用实时授权名片，跨租户只读取当前关系证明后的最小主体投影。46 项独立 MySQL 场景、37 条 Native 路由、四个打包文档调用与35个 DSL 图通过；101 个混合身份跨页与真实数据一致。Contacts37／46 HTTP；大型目录、完整模块及其他模块仍待继续，完整模块统计保持 Auth＋Organization。报告 design/platform/dsl/validation-mysql-contacts-read-model-v115-packaged.html。

Contacts v116：审计查询在 SQL 中先执行租户、域和当前目标管理范围过滤，再按插入ID游标分页；不返回私有变化载荷，后台无成员主体保留null。22 项 MySQL 场景、38 条 Native 路由、打包文档调用及14个 DSL 图通过，205条历史与125条拒绝事件过滤已验收。Contacts38／46 HTTP，完整模块统计仍为 Auth＋Organization。报告 design/platform/dsl/validation-mysql-contacts-audit-v116-packaged.html。

Contacts v117：申请决定与解除关系由 DSL 在同一事务处理双方映射、星标清理、真实主体审计、Outbox 和加密幂等回执；受控 writeScope 保留调用者身份。73 项 MySQL 场景全部通过，40 条 Native 路由和两项文档 POST 验收，27 个唯一 DSL 图往返通过。Contacts40／46 HTTP，完整模块统计仍为 Auth＋Organization。报告 design/platform/dsl/validation-mysql-contacts-relationships-v117-packaged.html。

Contacts v118：申请收发件箱只返回当前成员作为端点的最小身份和记录；按当前策略派生失效，不在 GET 修改历史。创建时间／ID 复合游标保留 MySQL 微秒精度。47 项 MySQL 验收通过，含205条历史、100个待处理目标、41条 Native 路由、文档 GET 及14个 IDE 图。Contacts41／46 HTTP，完整模块统计仍为 Auth＋Organization。报告 design/platform/dsl/validation-mysql-contacts-request-list-v118-packaged.html。

Contacts v119：精确渠道发现、分享预览与发起申请共同使用最小身份及当前策略证明。10次/分钟持久限流、5分钟账号/会话绑定证明、并发申请唯一结果、审计/事件/幂等同事务；102项 MySQL 验收通过，包含44条 Native 路由和真实 Web/Worker 文档调用链。38个 IDE 图通过。Contacts44／46 HTTP；完整模块计数仍为 Auth＋Organization。详见 design/platform/dsl/validation-mysql-contacts-external-discovery-v119-packaged.html。

Contacts v120：目录策略发布使用全租户管理授权、统一版本CAS及宿主限定的申请写入范围；关闭外联原子失效全部pending申请，保持私有成员范围。130项 MySQL 验收、45条 Native 路由、真实文档调用与现有 Worker 回归通过；5个新增图及7项通用范围 IDE 测试通过。系统接口列表支持业务文件名与固定UUID映射；424项 Server 单元/API 回归通过。Contacts45／46 HTTP，完整模块验收仍待成员生命周期完成。

Contacts v121候选验收：46项 HTTP及2类Job均已绑定业务文件名；成员冻结、恢复、离职与持久清理的31项 MySQL场景、23个图的IDE往返已通过。已补齐独立运维角色的离职Job重试权限，完整打包制品与模块验收尚待执行；完成模块统计保持Auth与Organization。

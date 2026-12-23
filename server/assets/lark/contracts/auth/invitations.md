# Auth 邀请、审批与加入执行契约

本批复用现有通用 CRUD、受控数据库函数、加密、随机数、分支和集合 Controller；业务规则、数据所有权和事务留在 JSON Fragment。前端 Block/Action/Processor、后端通用组件和 IDE 不需新增类型。

- 管理入口要求当前 admin_mfa、有效任职，以及同一个角色上的权限和数据范围；创建和变更按目标部门及预导入成员复验。列表只扫描一页再逐项过滤，空页仍可有 next_cursor；游标绑定租户、账号、会话、集合、筛选和 limit，15 分钟有效。
- 邀请秘密采用 32 字节随机值，只保存 SHA-256 摘要。创建首次响应显示秘密；同键同参重试返回 INVITATION_SECRET_UNAVAILABLE 和 invitation_id。通用邀请不能指定目标身份或成员；定向邀请必须有精确目标标识且仅一次。
- Organization 拥有邀请、加入申请、兑换记录和成员初始化；Auth 拥有证明、账号、绑定和协议。路由函数只返回租户 ID，Web 在独立事务内重新验证秘密、状态、配额和可信身份；Worker 不获准调用路由函数。
- 加入要求当前浏览器的 live join Flow 与完全匹配的 consumed OTP challenge。未经验证的邮箱/手机号不能作为登录归属；不按姓名或通讯录字段合并账号。已有真实成员不增加消费，预导入成员不得已有其他凭证或绑定。
- 待审批只登记申请和 WAIT_APPROVAL，不创建账号或业务会话。申请有效期与邀请一致；原 Flow 到期后，相同标识的新已验证 Flow 可续查并履行原请求。批准返回 CREATE_OR_JOIN，必须重新调用加入命令。拒绝不允许换 Flow 自动重提。
- 新成员名字去首尾空白后为 1–50 个 Unicode 字符，禁止控制字符。新账号需当前主动协议确认；初始密码及 MFA 按已有安全流程推进。加入不签发 Cookie，也不赋予管理员角色。
- 事务按租户安全锁、浏览器/Flow、全局标识、邀请/申请的次序执行。账号上限、邀请次数、成员、账号、绑定、协议、兑换、审计和幂等结果共同提交。取消与加入在同一锁后重查；审批本身不消耗名额。审批重放保持原决定响应。
- 无新增 WS 协议或 Job 类型。验证码通过 auth.delivery 持久任务和受限 Worker 投递，使用已有租约/重试/收据机制；控制供应商测试不代表真实供应商联调。

| operationId | 实际入口 | Fragment |
|---|---|---|
| ADMIN_INVITATION_CREATE | `POST /api/lark/a8b22321-31c8-5582-815e-af4e032a75a9` | `auth__admin_invitation_create` |
| INVITATION_PREVIEW | `POST /api/lark/2979b23d-50dd-550f-abdd-b9ff52c641de` | `auth__invitation_preview` |
| ADMIN_INVITATION_REVOKE | `POST /api/lark/ca96151e-eb5f-5437-9568-705e2c3773e3` | `auth__admin_invitation_revoke` |
| ADMIN_INVITATION_LIST | `GET /api/lark/d7cd8e3a-1e2f-52d1-beda-5bd596aa3747` | `auth__admin_invitations_list` |
| ADMIN_JOIN_LIST | `GET /api/lark/e8b516ad-d11f-5db1-8ceb-4ca8ff10b797` | `auth__admin_requests_list` |
| ADMIN_JOIN_DECIDE | `POST /api/lark/0f6c6b72-9901-51ec-9e8c-d316284990b0` | `auth__admin_join_decide` |
| INVITATION_JOIN | `POST /api/lark/9a730d77-3684-50b7-ad29-b7e6dffc6b68` | `auth__invitation_join` |
| JOIN_STATUS | `GET /api/lark/c797eeec-815d-553a-8e73-589384dac2f6` | `auth__join_status` |

验收用例：`tests/lark/auth-invitations.test.ts` 和 `LARK-DOC-016`（打包 Web/Worker + 文档 curl）。通过状态以同版本、同摘要的完整运行报告为准；仅配置落盘不计通过。

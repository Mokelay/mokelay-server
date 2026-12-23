# 企业注册 DSL

`ONBOARDING_TENANT_CREATE` 使用固定入口 `POST /api/lark/d1dffac2-0948-5c3e-8794-d8e45d10d9e6`，调用 `auth__registration`。JSON 为权威资产；生成后的实际请求见 Lark Auth `dsl-calls.sh`，原 operationId 不变。

浏览器 Cookie、CSRF、register Flow、精确已消费的 +86 手机证明及当前协议缺一不可。企业名去首尾空白后 2–100 个 Unicode 字符，创建人 1–50 个字符，拒绝控制字符。资料规范化后计算幂等摘要；同键同参返回已建企业/账号和当前 Flow，同键异参拒绝，成功后新键不能重复创建。客户端不能传内部租户 ID 或身份。

`auth__registration_reserve` 先验证浏览器和 Flow，仅在尚无目标租户时调用批准的 `reserve_tenant_identity` 分配序号。该数据库函数为 SECURITY INVOKER，不写业务表；Worker 无 EXECUTE 权限。`auth__registration_route` 只读，根据已存在目标或服务端预留 ID 决定 RLS 分区。业务事务从 `current_app_tenant_id` 读取真实分区，不使用请求的租户 ID。并发请求在 Flow 锁后发现已指向另一分区时不写入，退出后只重新路由一次。回滚允许序号空洞。

业务事务共享浏览器、Flow、手机号标识锁。持锁后复查手机号、挑战和协议，统计绑定的未注销账号（含 pending/locked），上限 30。Organization Fragment 创建租户、成员、所有者、根部门及主部门、超级管理员及任职、全部权限目录的 all scope 和最小品牌设置；Auth 创建独立账号、渠道绑定、Flow 候选及协议固化；Audit 登记不可变事件，最后提交幂等回执。所有业务写入受同连接事务级 RLS 约束，审计失败整体回滚。

初始成员与绑定处于 active，账号强制 password_required 与 mfa_enabled。active 表示绑定已生效，不是已认证；此操作没有业务 Cookie。现有密码/MFA/完成 Fragment 继续要求首次设密、TOTP 绑定、恢复码确认，满足全部因子后才可签发会话。后台访问另需管理员认证级别。

组件差异：复用 CRUD、executeFragment、assert、for_each、secretCrypto、条件/结构校验及规范化 Processor。升级 create 的 PostgreSQL `overrideSystemValue`（默认 false，必须显式提供 idField，RLS 不变），升级 callDbFunction 的 `mode=write` 和宿主独立 writeFunctions 白名单；默认只读、动态 mode 及路由写入均拒绝。两项均有 IDE 配置和保存重载测试。前端 Block/Processor/Action、服务端 Controller/Processor 无新增。

初始权限查询与迭代上限 512，超过则拒绝提交，宿主总节点预算仍为 10000。此流程复用 auth.delivery、MFA vault cleanup，不新增 WS 帧或宣称其他模块实时协议已实现。集成用例 `LARK-AUTH-ONBOARD-001` 至 `009` 使用完整 PostgreSQL 模型和受限角色，`LARK-DOC-015` 执行生成的 curl 与打包 Web/Worker；短信、密码筛查和密钥库均为受控测试供应商。

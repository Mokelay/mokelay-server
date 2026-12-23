# 账号换绑实现边界

`BINDING_CHANGE` 复用旧账号的绑定授权，另核对新渠道的已消费 OTP。按标识 ID 排序加锁后检查手机号最多 30 个非注销账号；受限计数函数不返回账号明细。显式同步通过 Organization 的 `member.contact.update` 权限与同一授权记录的范围交集，成员、部门和当前组代次的排除规则生效；无权限时整体回滚。

电话密文的关联数据为 `organization.contact.v1:<tenant_id>:<member_id>`，使用独立固定版本引用 `lark.organization.contact`，由 `LARK_ORGANIZATION_CONTACT_KEY_B64` 提供。更换密钥需要迁移现有密文，不能直接覆盖环境值。Auth 无此密钥的读取权限，也不直接写成员资料。

变更后清除旧 Cookie 并返回新的 Session/Cookie；安全通知发往旧渠道。相同绑定不增版本、不重发 Cookie。使用相同幂等键重试时，保留原 `X-Account-Context`、请求及授权秘密，并携带成功响应的新 Cookie，可读取公开结果；若首次响应丢失，仅旧 Cookie 无法重放新秘密，返回 `ONE_TIME_RESULT_UNAVAILABLE`。后续业务调用使用新的 `context_id`。

本批复用后端 CRUD、受控数据库函数、密钥运算、事务 Fragment、集合迭代和纯计算 Processor，没有新增业务 Block、Controller 或 Processor。前端 Block、Action、Processor 无变更。已有 API IDE 通用配置入口承载本批 JSON；本批没有新增编辑器组件。

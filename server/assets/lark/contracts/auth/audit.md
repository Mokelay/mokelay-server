# Auth 租户审计查询

`ADMIN_AUDIT_LIST` 使用 `GET /api/lark/auth_admin_audit_list`。Auth API 文档生成器提供对应的 curl 示例。需要有效的 `admin_mfa` Cookie 会话、`X-Account-Context` 和当前 `auth.audit.read` 权限。身份、租户与成员来自宿主认证，不接受查询参数构造。

查询参数：`limit` 默认 20、最大 100；`from` 包含起点，`to` 排除终点；可按 `outcome`、`request_id` 筛选。两个时间同时提供时必须满足 `from < to`。`cursor` 与当前账号、会话、租户、全部筛选条件和页大小绑定，15 分钟过期。修改条件需要从第一页重新开始。

只读取 Audit 所有的 `login_event` 和明确登记为认证活动的 `audit_event`，不从身份域 `auth_event` 提供租户查询。账号事件按目标账号所属成员授权，不按操作人授权；没有目标成员的租户级事件需要一个完整租户范围的读取授权。每一页重新检查当前授权，历史游标不能保留已撤销的范围。因权限过滤而没有可见记录的页仍可能带有下一页游标，调用方应继续使用游标，不能把空数组当作结束标志。

公开字段只有 `event_id`、`request_id`、`event_type`、`account_id`、`outcome`、`reason_code`、`occurred_at`。每条日志独立生成随机事件 UUID，同一请求产生的多条日志不会共用事件 ID。内部 ID、原始变更内容、IP、账号标识密文、OTP、密码与密钥均不返回。原因只允许登记的公开错误码，其他值归一化为空。审计的 `denied` 映射为 `blocked`，登录的 `challenge` 映射为 `pending`。

两类日志按事件时间降序、来源、随机事件 ID 排序。内部游标保留 PostgreSQL 微秒精度；公开时间以既有 UTC 时间格式输出。第一页在租户事务锁后固定两个日志源的 ID 水位，后续新记录不插入这一轮分页。并发写入需要遵循相同的租户锁序；该水位不是脱离锁协议的数据库全局提交序号。

已知租户内的密码变更、初始密码、密码重置、MFA、绑定、Native 会话和会话族撤销，在保留身份域证据的同时，向租户审计追加最小投影。业务写入、投影与已有事件记录共同提交；审计失败整体回滚。未知或尚未确定租户的第一因子尝试仍仅属于身份域，不挂入任意租户。会话族撤销只在首次状态转换追加记录，幂等重放不重复追加。

本接口没有新增 Auth WS 帧或 Job 类型。认证日志保留清理、全量运营指标和架构目标负载需要各自的后台流程与验收，不能由查询用例替代。现有 UI 用例保持独立状态。

数据库生成源为两个日志表增加随机 `public_id` 和查询索引；保持单库 229 张表。当前数据库交付契约为新系统完整初始化；已有实例的在线迁移与回填不在本批测试结果中。

本批复用 `read/page/create/executeFragment`、`if_controller/switch_controller/for_each_controller` 和现有集合处理器；新增的是业务 Fragment，没有按接口新增原生 Block。升级的通用 Processor 为 `array_sort`、`compare`、`datetime_diff`：保留原参数与返回类型，带时区文本保留最多 9 位小数，`Date` 保持其毫秒精度；日历不存在的日期、越界时区和超过精度的文本明确拒绝，不再接受 JavaScript 的日期自动修正。差值先精确相减，再按整秒向下取整。前端 Block、Action、Processor 无业务改造；API IDE 使用共享纯计算源码，同步可视编辑与预览。

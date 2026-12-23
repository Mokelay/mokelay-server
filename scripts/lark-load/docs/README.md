# Docs 协作负载验证

从 `mokelay-server` 根目录运行。脚本使用已构建的 `.output`、隔离的本机 MySQL `lark` 和两个独立的 Node 进程。执行前确认 `.output` 已对应当前发布，且已安装工作区的 Node 依赖和本机 MySQL。脚本读取已打包的清单并比对 Git 资产的原始字节，不会重新构建或改写发布文件。可用 `LARK_DOCS_RELEASE` 固定预期版本。

## 快速检查

```sh
./node_modules/.bin/vitest run --config scripts/lark-load/docs/vitest.config.mjs --maxWorkers=1
```

默认模式登录 3 个账号，其中有 2 名编辑者和 1 名观察者。两人轮流提交 8 次更新，观察者中途断网并用新票据补拉。此模式检查流程和数据完整性，`acceptance` 固定为 `not_run`。

驱动器有独立的离线校验，覆盖 2 MiB 文档预算、计时取整、性能计数器差值，以及断线前已发出但尚未送达的更新重放。这条命令不会启动数据库或 Web，也不生成验收证据。

```sh
node --import tsx --test scripts/lark-load/docs/offline.test.mjs
```

## 分段诊断

```sh
LARK_DOCS_LOAD=diagnostic ./node_modules/.bin/vitest run --config scripts/lark-load/docs/vitest.config.mjs --maxWorkers=1
```

诊断使用 20 个账号，其中 2 人可编辑，18 人可查看。建连过程在 0、1、5、10、20 个实际在线连接时分别暂停。每档先留出 1 秒稳定时间，再保持 4 秒无主动业务请求，记录服务轮询、后台任务和数据库活动。随后依次做 3 轮 TCP 建连、HTTP `/health`、首位编辑者的业务 `ping` 往返、观察者的 `docList`。零连接档跳过 `ping`。最后以 1 次/秒运行 8 次实际更新，含一次断线补拉，仍执行与冒烟相同的数据断言。诊断 `acceptance` 固定为 `not_run`，探测结果独立列示，不进入正式负载分位数。

| 报告字段 | 解释 |
|---|---|
| `diagnostics.joinMs` | 每次获取票据、建连、等待初次 `sync` 的总时间与结果 |
| `diagnostics.stages[].idle` | 每档无主动业务请求时的资源、队列和 SQL 差值。含长连接轮询、自然心跳和 Worker 活动 |
| `diagnostics.stages[].probes.rounds` | 原始耗时和成功标记。TCP 反映本机连接与客户端调度，健康检查包含 Web 路由调度，业务 ping 还包含套接字排队及权限复验，列表包含会话、授权与数据库查询 |
| `sql.accounts` | 受限 Web、Worker 用户的语句数、每秒语句数、提交与回滚、检查与返回行数、语句耗时及表锁耗时。仅统计 `statement/sql/%`，同一语句可以嵌套过程，累计时长可重叠 |
| `sql.tables` | 选定 Lark 表的读写和 I/O 时间，按库聚合，含管理连接采样 |
| `sql.global.innodb` | 专用实例中行锁等待次数、毫秒和死锁数的增量，含 Web 和 Worker |
| `idleWaitSamples`、`blockedEdges` | 每秒抽取当时存在的等待关系，按目标表统计。采样可能重复或遗漏，不代表实际发生次数 |
| `sqlTrafficWithDrain` | 所有模式在实际发压及收尾窗口的 SQL 差值，取样安排在正式计时窗口之外 |
| `ms.uninterruptedPeers` | 排除故障目标后的其他接收端延迟。原始 `onlineVisibility` 仍包含断网前发出、断网后才补回的帧，并用于全部判定 |

计数器读不到或在窗口内重置时，相应类别标为 `null`。每档仅 3 轮探测，建议对照空闲档和发压窗口确定进一步排查方向。不能靠耗时相减直接推断单次 SQL、网络或锁等待。

## 独立运行正式负载

```sh
LARK_DOCS_LOAD=full ./node_modules/.bin/vitest run --config scripts/lark-load/docs/vitest.config.mjs --maxWorkers=1
```

请在独占测试时间窗运行，避免其他测试、开发服务或并行构建干扰。完整模式按 `design/docs/tech-doc/architecture/architecture.json` 和 `design/docs/tech-doc/tests/cases.json` 中的 `TC-DOC-NFR-01` 执行。启动、登录、创建文档、准备权限和建连耗时单列，计量窗口为 20 分钟，结束后最多再等待 60 秒收齐在途更新。整条测试的超时为 60 分钟。服务启动等待可通过 `LARK_TEST_BOOT_TIMEOUT_MS` 指定，默认 180 秒，不改写业务超时。

| 项目 | 执行与测量方法 | 正式目标 |
|---|---|---|
| 身份与连接 | 仅在专用 MySQL 内初始化合成测试账号，服务端口固定绑定回环地址。每个账号完成密码认证、领票、WebSocket 认证。所有人加入同一文档 | 100 人在线，含 20 个编辑者 |
| 文档与写入 | 通过 `docUpdateAppend` 分批写入 1984 KiB 合成文本作为起点。每人独立改动一个 Y.Text，每次增加一字节。按单调时钟每 50 毫秒安排一次发送，无需等待上一条 ACK | 正文不超过 2 MiB，20 更新/秒，合计 24,000 条 |
| 持久 ACK | 从调用 WebSocket 发送到收到对应 `persisted=true` 的 ACK。校验请求 ID、更新 ID、序号及落库内容摘要 | p95 ≤ 300 毫秒 |
| 在线可见 | 对发送时在线的每个其他会话，测到收到匹配的 content 帧并把 updateV1 应用到该端 Yjs 副本的耗时，断网期间的补拉单列 | p95 ≤ 1,000 毫秒 |
| 列表 | 观察者每秒发送一次 `docList`，读取共享资源并校验结果 ID。从请求开始计时到响应体解析完毕 | p95 ≤ 500 毫秒 |
| 故障恢复 | 窗口中途切断观察者的 TCP 转发，重新取票、认证，从最后确认的序号补拉。核对所有副本状态向量和 MySQL 的 update、event、audit、正文头部及版本 | 至少一次实际断线和补拉，无已确认数据丢失 |
| 网络 | 对本机 Web 监听端口执行 TCP 建连采样，含客户端调度延迟 | 全部样本 ≤ 20 毫秒 |

## 正式运行的判定细节

### 准备进度

`preparation` 逐项记录 `password_login`、`document_grants`、`seed_updates` 和 `connect`。每条仅保存序号、能否完成及耗时，建连额外记录当时在线数。每 10 次尝试及阶段切换时写入进度，失败时也保存最后一次尝试。正式模式必须有 100 名不同成员、99 项授权、17 次正文初始化，以及从第 1 个到第 100 个不断增加的实际在线连接。已经建连的会话若中途掉线，准备失败。登录、授权和建连的用时不进入正式发压窗口。

### 发送节奏

`sendRate.actualPerSecond` 以窗口起点的单调时钟为基准，按实际调用 WebSocket 发送并成功返回的时刻统计，首秒包含第 0 毫秒、不含第 1000 毫秒。完整运行必须连续 1200 个一秒窗口各有 20 次发送，窗口外发送数必须为零。即使总数为 24,000，某秒只有 19 次、下一秒补到 21 次也会失败。`under`、`over` 和 `outside` 分别列出不足秒数、超额秒数和超出时间窗口的发送次数。运行中尚未抵达的秒暂记为零，最终只读取 `status` 已结束的报告。

`ms.generatorLag` 继续测量开始生成增量前的调度延迟。`sendRate.sendLagMs` 测到实际发送前，含增量生成和编码。比预计时刻至少晚一个发送间隔的次数另列为 `lateSlots`，供排查同一秒内的突发。一个发送间隔在完整模式下为 50 毫秒。

### 断线和补拉

`clients.reconnect.missed` 与 `replayed` 按最后已接收序号和重连首次握手返回的服务端序号核对。旧连接上发出、重连后才送达的更新既需补回，也保留在线可见延迟。断网时刻至服务端确认恢复游标期间发出的更新单列为 `ms.reconnectDelivery`。恢复游标已获确认、旧帧尚未补齐时发出的新更新计入 `ms.onlineVisibility`，另列子集 `ms.onlineDuringReplay`。每条更新发给其他接收端的投递只计一次。`actual.deliveries` 给出三类应收和实收，在线与离线合计必须等于实际发送数乘以其他接收端数。

历史报告按断线操作结束时刻区分在线和离线。为便于逐版比对，`ms.priorOnlineVisibility` 和 `ms.priorReconnectDelivery` 继续使用该口径。正式判定同时检查新旧在线可见延迟，两项 p95 均须不超过 1 秒。

## 结果与适用范围

报告在 `artifacts/lark-load/docs/`，每次运行独立命名。`.json` 可机器读取，`.html` 可浏览。`release` 记录清单、打包入口与 Nitro 主运行文件的 SHA-256，启动与结束时分别检查。`mode` 和 `profile` 标明实际规模，`target` 保留正式目标，`status` 描述本次检查，`acceptance` 只在全量模式下可能为 `passed`。`issues` 列出失败计数。`errors` 最多保留 10 个异常样本，每个仅含运行阶段、错误标识、错误类型与脚本内文件行列位置。`ms` 以最近秩计算分位数，向上取到 0.1 毫秒，含实际样本数量。`actual.onlineDeliveries` 对比应收与实收，`mysql` 记录逐条比对后的计数和有序摘要。没有原始正文、票据、Cookie 或密钥。压测期间每分钟保存一次进度，运行中的文件不能登记为通过。

`resources` 给出宿主 CPU、可用内存、Web 与 Worker 的 RSS 和 CPU 抽样、MySQL 全局行锁统计、索引进度、到期队列和死信量。进程采样需要本机 `ps`，不可用时标为 `null`。无法直接归因到单次 Yjs 合并的 CPU、堆内存及单个 content 行锁等待分位数，不能依据全局指标宣称这些专项指标达标。

测量使用本机 MySQL 和回环 HTTP、WebSocket，不含公网、TLS 终止、浏览器绘制、云端 PostgreSQL 和真实供应商。结果只适用于报告注明的环境。列表请求频率、初始合成文本大小、每次输入量和单个观察者故障为本脚本的测试选择，可在 `profile` 核对。脚本只执行协作负载，备份恢复和导出容量需另行验收。


# Messenger 首发容量验收

本目录对应 `TC-MSG-SCALE-LOAD` 和 `AC-MSG-SCALE-LOAD`。规格位于 Lark 工作区的 `design/messenger/prd/spec.json` 与 `design/messenger/tech-doc/tests/cases.json`。

## 运行

在 `mokelay-server` 根目录执行。使用 Node 25.6、现有依赖、OpenSSL、`/bin/ps` 和本地 MySQL。`DSL_TEST_MYSQL_BIN` 默认为 `/opt/homebrew/bin/mysqld`。默认查找相邻工作区 `../../../mokelay-lark-workspace`，也可用 `LARK_SPEC_ROOT` 指定。需要允许仅绑定回环地址、启动子进程、读取这些子进程的资源统计，以及在系统临时目录创建独立实例。

使用已构建的 `.output/server/index.mjs`，脚本只读构建产物。启动前校验内置发布清单与当前 Git 资产逐字节一致，检查 WS 协议和契约入口。脚本自建 Web、Worker 和 MySQL，复用已校验快照。每次启动独立测试库 `lark`，应用使用临时受限账户。测试身份、证书、密钥随实例生成，客户端验证私有 CA。运行前取消 `LARK_EVIDENCE_DIR`，保留 TLS 验证。勿与其他集成套件并跑正式容量验收。

默认只跑短测。3 台设备在一个群组内预热 1 秒，每秒发送 1 条持续 3 秒，恢复 6 秒。另计进程启动、验证和销毁时间。

```sh
./node_modules/.bin/vitest run --config scripts/lark-load/messenger/vitest.config.ts --no-file-parallelism --maxWorkers=1
```

正式运行需明确指定两个环境变量。预留超过 30 分钟的独占时间。

```sh
LARK_MESSENGER_LOAD_PROFILE=baseline \
LARK_MESSENGER_LOAD_CONFIRM=TC-MSG-SCALE-LOAD \
./node_modules/.bin/vitest run --config scripts/lark-load/messenger/vitest.config.ts --no-file-parallelism --maxWorkers=1
```

独立检查脚本类型。

```sh
./node_modules/.bin/tsc --noEmit --strict --target es2022 --module esnext --moduleResolution bundler --skipLibCheck --types node,vitest/globals scripts/lark-load/messenger/*.ts
```

## 负载与判定

- 总计量时长 30 分钟，另有准备和验后重放。测试账号使用记住登录的浏览器会话，数据库有效期和空闲上限设为一小时。普通登录的 30 分钟空闲上限会在恢复期间到期。保留实际策略校验，全程不续期。重放失败仍核对已存消息、事件、设备水位，整轮记为失败。
- 预置同租户 100 个合成账号，各有真实的浏览器会话和 1 条 WSS 连接。额外 1 个离线对照账号不入群。HTTPS 按清单路由调用 `groupCreate`、`syncBatch`、`realtimeTicket` 和 `messageSend`。逐个设备检查初始水位，完成 WSS 认证、订阅和心跳后开始计时。没有持久化推送设备或真实供应商调用。
- 100 个发送人按 20 人分为 5 组，每组另加下一组的首位成员。每条消息所属群组共 21 人，除发送方自身外正好 20 台接收设备。发送人按群和成员轮换。正文的文本节点是公开测试 UUID 加 ASCII 填充，恰好 2,048 个 UTF-8 字节，JSON 和协议头另计。
- 规格未约定预热速率，采用每秒 1 条持续 600 秒。随后按单调时钟每 50 毫秒调度一次 `message.send`，600 秒共 12,000 条，期望 240,000 次接收。发送不等待上一条 ACK。最后 600 秒保持连接、心跳、事件消费和 `delivery.ack`，停止创建新消息。初始同步后使用服务端原生推送节奏，不发送高频轮询。每条连接每次收到一批后约 250 毫秒合并上报设备水位。
- 以客户端投递时间为起点，到关联 `message.persisted` 记录 ACK 延迟，到每台目标设备收到并核对完整正文、消息标识和发送人记录在线可见延迟。指标不含 UI 绘制时间。两者使用同一进程的单调时钟。p95 按排序后最近秩计算，缺失样本单独计错，发送人回显单独验证。`load.errorRate` 为未完整成功的计划发送比例，`load.visibilityErrorRate` 为缺少的接收比例。迟到、重复、越权、协议错误和连接断开均单独计错。
- 每约 5 秒采集 Web、Worker、MySQL 和驱动器的 CPU 与常驻内存，同时记录主机负载和到同一 TLS 监听端口的 TCP 握手耗时。这是本机网络 RTT 的近似观测，包含驱动调度开销。WSS 心跳往返另计，包含服务端排队和数据库处理。
- 恢复后先用心跳确认各设备水位提交，按群从实测阶段选取一条已确认的 WSS 发送，以原客户端消息 ID 和原幂等键经 HTTPS 重放，检查两种入口返回同一结果。MySQL 分页复核所有正文、事件、序号、成员集合版本、发送者、收件数、每台设备的送达水位、成员任期、精确阅读区间、对照账号和重放前后行数。记录通知任务、投递表和消费检查点数量。异步供应商送达另有独立用例。
- 正式运行要求全程 100 在线、实测每秒各 20 条、TCP RTT 样本最大值不超过 20ms、ACK p95 不超过 300ms、在线可见 p95 不超过 1,000ms。还检查资源观测覆盖、零丢失、零协议错误及全部数据核对通过。条件不符退出非零。只有 `profile=baseline` 且 `acceptance=passed` 代表此项通过。短测仅判断完整性、在线人数和观测是否可用，`acceptance` 永远为 `not_run`。未来 10 万在线、每秒 1 万条及 5,000 人热点群独立列为未执行。

## 查看证据

每次运行打印独立目录 `artifacts/lark-load/messenger/<profile>-<timestamp>-<suffix>/`，不会覆盖旧报告。

| 文件 | 内容 |
|---|---|
| `index.html` 与 `report.json` | 发布、构建与脚本摘要，数据库及主机版本，执行状态、错误、分位数、每秒发送量及数据库证明 |
| `progress.json` | 最近一次资源采样时所处阶段、连接数、已发送和已接收计数 |
| `samples.ndjson` | 各阶段原始资源与网络采样 |
| `messages.ndjson` | 逐条计划时间、实际发送时间、ACK、关联事件、设备编号及可见延迟。设备编号为本轮合成账号序号。计算接收分位数时排除与 sender 对应的一条回显 |

初始化失败时可用文件取决于失败阶段。仅有进度或部分样本不能计为通过。报告排除 Cookie、票据、认证密钥、数据库地址及消息原文。


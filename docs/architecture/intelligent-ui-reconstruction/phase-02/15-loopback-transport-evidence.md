# 15 · 真实本地 HTTP / SSE / TCP 回环传输与多层字节审计证据

服务端与客户端实现：[`src/server/loopbackServer.ts`](../../../../packages/intelligent-ui-compiler/src/server/loopbackServer.ts)。
基准脚本：[`run_loopback_transport.mjs`](../../../../scripts/intelligent-ui-reconstruction/phase-02/src/run_loopback_transport.mjs)。
原始报告：[`loopback-transport-report.json`](../../../../scripts/intelligent-ui-reconstruction/phase-02/results/loopback-transport-report.json)。

## 1. 五层真实字节计量口径（严禁将 `JSON.stringify` 冒充 TCP 字节）

回环服务监听本地真实 `node:http` TCP 套接字（`127.0.0.1` 随机空闲端口），客户端同时挂载 `GET /sessions/:id/events`（`text/event-stream` 长连接）并逐分片发送 `POST /sessions/:id/push`，分别独立计量五个网络协议层级：

1. **`sourceInputBytes`**：上游推入的原始 UTF-8 模型输出字节。
2. **`corePatchJsonBytes`**：`BlockPatchEnvelope` 纯 UTF-8 JSON 负载字节。
3. **`sseFramingOverheadBytes`**：SSE 协议帧包装字节（`id: <seq>\nevent: patch\ndata: <json>\n\n`，每帧约 `30–35 B`）。
4. **`httpBodyReceivedBytes`**：客户端 HTTP 响应体实际接收字节（严格满足 `corePatchJsonBytes + sseFramingOverheadBytes === httpBodyReceivedBytes`）。
5. **`clientTcpSocketBytesRead` / `serverTcpSocketBytesWritten`**：直接从操作系统底层 `net.Socket.bytesRead` / `bytesWritten` 读取的**真实 TCP 传输字节**（额外包含 HTTP/1.1 响应头与 `Transfer-Encoding: chunked` 十六进制块长前缀 `<hex>\r\n...\r\n`）。

## 2. `1KiB` – `256KiB` 回环实测传输表（`1024B` 流式分片）

| 规模 | 源输入字节 | SSE 信封数 | 核心补丁 JSON 字节 | SSE 帧头开销字节 | HTTP Body 接收字节 | 客户端实测 TCP 读取字节 | 回放 AST 等价 |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | :---: |
| **`1KiB`** | `1,024` | `5` | `73,372` | `135` | `73,507` | **`75,886`** | `true` |
| **`4KiB`** | `4,096` | `5` | `251,989` | `135` | `252,124` | **`254,514`** | `true` |
| **`16KiB`** | `16,384` | `17` | `1,013,944` | `467` | `1,014,411` | **`1,016,916`** | `true` |
| **`64KiB`** | `65,536` | `66` | `2,261,041` | `1,839` | `2,262,880` | **`2,265,781`** | `true` |
| **`256KiB`** | `262,144` | `260` | `3,231,968` | `7,432` | `3,239,400` | **`3,243,857`** | `true` |

**协议开销与增长趋势解释**：
- 在 `1KiB`–`16KiB` 区间，卡片数量按 `10 → 42 → 170` 线性增长，每张 `<Card key="..." title="..."><Text>...</Text></Card>` 包含 4 个 AST 节点及一次性发送的 `INSERT_NODE`（携带完整 `SourceSpan`、层次化 `IdentityInfo`、属性元数据）与 `ComponentInstruction` 描述符，因此结构元数据占比固定。
- 在 `16KiB → 64KiB → 256KiB` 区间，客户端 TCP 读取倍率为 `2.228x` 与 `1.432x`（对数拟合指数 **`0.4184 < 1.0`**），证实**已提交历史节点与历史文本零重传**，彻底消除了 Phase 00 Baseline A 随分片数二次放大的全树重传缺陷。

## 3. 流中提前交付证明与 `1B` 有界合并验证

1. **`32B` 步进式实时流提前交付（`paced32ByteStream`，共 `1,232 B` / `39` 个分片）**：
   - 第 `0` 分片：客户端通过 SSE 收到首个可预览结构。
   - **第 `3` 分片**：客户端收到 `resourcePrefetchDelta`（`catalog.snapshot` 预取声明）。
   - **第 `6` 分片**：客户端收到首个完整 `<Button onClick={...}>` 的可执行 `event_handler` 程序片段（**比第 38 分片流结束早 32 个分片**）。
2. **`1B` 逐字节流 `64B` 有界合并（`singleByteWith64BCoalescing`）**：
   - `1,232` 次 `1B` `pushBytes` 在 `minCoalesceBytes = 64` 策略下合并为 **`62` 个 SSE 信封**（而非等待全文结束只发 1 个信封，也不是无合并发送 1,233 个信封），且遇到程序提交与资源预取时立即冲刷，最终客户端回放 AST 与无合并流 **100% 深度一致**。

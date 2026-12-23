# GenUI Ω Rebuild · Phase 05 验收报告

> **分支**：`codex/genui-rebuild-phase-05`（堆叠自 PR `#149` 提交 `b5e8db97`）  
> **日期**：2026-12-22

---

## 1. 启动与配置说明

```bash
cd genui
npm ci
npm run build
npm run start           # 访问 http://127.0.0.1:4192/?view=chat（对话式工作台）或 /（Phase 03-04 实验室）
```

真实模型环境变量（仅服务端读取，绝不发送至浏览器）：

| 环境变量 | 说明 |
|---|---|
| `GENUI_LLM_API_KEY` / `DEEPSEEK_API_KEY` / `OPENAI_API_KEY` / `LLM_API_KEY` | 授权模型 API Key |
| `GENUI_LLM_BASE_URL` / `DEEPSEEK_BASE_URL` / `OPENAI_BASE_URL` / `LLM_BASE_URL` | OpenAI 兼容端点（非回环须 HTTPS） |
| `GENUI_LLM_MODEL` / `DEEPSEEK_MODEL` / `OPENAI_MODEL` / `LLM_MODEL` | 模型名称（如 `deepseek-chat`、`gpt-4o-mini`） |

> 未注入授权 Key 时，Live 模式返回 HTTP 503 + `PROVIDER_UNCONFIGURED`，**绝不静默降级为模拟回答**。

---

## 2. 实际验证结果（严格区分模拟 Provider 与真实模型）

| 检查项 | 层级 / 命令 | 结果 |
|---|---|---|
| TypeScript 类型检查 | `build` · `npm run typecheck` | **PASS**（0 错误） |
| 单元与 HTTP/SSE 集成测试 | `unit/integration` · `npm test` | **PASS**（12 文件 / **89 测试**，含前置 81 项 + Phase 05 新增 8 项） |
| 零 Babel 生产构建 | `build` · `npm run build` | **PASS**（1.05s，`index.js` `99.18 kB` / `29.98 kB` gzip） |
| Phase 05 真实 Chromium E2E（**`mock-test` Provider**） | `e2e` · `python genui/e2e/phase05_e2e.py` | **PASS**（**13/13**，0 `consoleErrors`，0 `pageErrors`） |
| **真实外部大模型评测** | `live` · `npm run eval:phase05:live` | **`NOT_RUN`**（当前 shell 环境无授权 API Key，未伪造任何数据） |
| Phase 04 组件实例状态回归 | `e2e` · `python genui/e2e/instance_state_e2e.py` | **PASS**（**6/6**，含不同父容器同 `key="sku1"` 与 100 实例隔离） |
| Phase 04 协调器场景 A–I 回归 | `e2e` · `python genui/e2e/phase04_e2e.py` | **PASS**（**9/9**，Scenario B `-94.0%` 线传输、`100/100` 行 DOM 复用） |
| 240 次流式点击回归 | `e2e` · `python genui/e2e/click_race_e2e.py` | **PASS**（**10×24 = 240/240** 零丢失零重复） |
| 30 次温标转换回归 | `e2e` · `python genui/e2e/race_stress_e2e.py` | **PASS**（**30/30**） |
| 流式合帧与传输基准（**`mock-test`**） | `bench` · `npm run bench:phase05` | **PASS**（产物见 `var/verify/genui-rebuild-phase-05` / `phase05-benchmarks.json`） |
| 仓库静态与 DDD 门禁 | `static` · `python -X utf8 scripts/verify-release.py` | **PASS**（502 Java 源码 / 236 SQL / 0 错误） |

---

## 3. 真实 Chromium Phase 05 E2E 场景结果（全部显式标记 `MOCK TEST`）

| 场景 | 核心断言 | 结果 |
|---|---|---|
| 未配置 Live 防护 | 徽章显示 `UNCONFIGURED`，拒绝静默降级返回 `PROVIDER_UNCONFIGURED` | **PASS** |
| Scenario A（宿舍预算） | 徽章明确 `MOCK TEST`；流中可点 `Add Lamp (1) → (2)`；调试面板含源码 | **PASS** |
| Scenario G（双计算器+图表） | `Coffee: 2` 且 `Notebook: 1` 独立计数，联动柱状图正常渲染 | **PASS** |
| Scenario H（普通文本问答） | `interactiveControls=0`，未强制生成 UI 组件 | **PASS** |
| 网络故障：中途断开 + 续传 | `Resumed ×1`，断点续传至 `COMPLETED`（单测断言上游模型仅调用 **1 次**） | **PASS** |
| 网络故障：重复 SSE 帧 | 客户端按 `transportSeq` 精确去重（`dupDropped >= 1`） | **PASS** |
| 网络故障：缺失增量 delta | 触发缺口重连恢复并完整到达 `COMPLETED` | **PASS** |
| 语法错误 + 有界自修复 | 触发 1 次 `repair_attempt`（重算 `deltaHash`），最终渲染 `Recovered Calculator` | **PASS** |
| 安全拒绝防绕过 | `eval()` 触发 `COMPILER_SECURITY_REJECT`，**`Repairs = 0`**（严禁重试绕过） | **PASS** |
| 429 限流与超时 | 分别明确呈现 `PROVIDER_RATE_LIMITED` / `PROVIDER_TIMEOUT` | **PASS** |
| 用户主动 Stop / Cancel | 立即中止上游慢流并进入终态 `CANCELLED` | **PASS** |
| 突发 Token 合帧 + 调试面板隔离 | 正常完成且调试面板可独立展开/收起 | **PASS** |

截图证据：[`01-chat-workbench-dorm-budget.png`](screenshots/01-chat-workbench-dorm-budget.png)、[`02-chat-dual-calc-chart.png`](screenshots/02-chat-dual-calc-chart.png)、[`03-chat-mid-disconnect-resumed.png`](screenshots/03-chat-mid-disconnect-resumed.png)、[`04-chat-debug-and-history.png`](screenshots/04-chat-debug-and-history.png)。

---

## 4. 合帧与背压实测基准（`DeterministicMockStreamProvider`）

| 场景 | 原始 Token 块 | 编译次数 | 合并块数 | 程序更新 | SSE 字节 | 首 Token / 首次编译 / 总耗时 (ms) | 峰值 RSS |
|---|---:|---:|---:|---:|---:|---|---:|
| `dorm_normal_coalesced` (`40ms`) | 48 | 27 | 22 | 18 | 77,201 B | `2 / 5 / 1505` | 102.42 MB |
| `burst_uncoalesced` (`0ms`) | 305 | **306** | 0 | **69** | **412,816 B** | `0 / 0 / 3238` | 122.42 MB |
| `burst_coalesced_40ms` (`40ms`) | 305 | **83 (-72.9%)** | 223 | **26 (-62.3%)** | **219,349 B (-46.9%)** | `0 / 0 / 3754` | 122.77 MB |
| `slow_stream` (`plain_qa`) | 23 | 24 | 0 | 24 | 49,263 B | `0 / 0 / 2136`（`firstUI=null`） | 114.50 MB |
| `mid_disconnect_resume` | 35 | 19 | 17 | 9 | 48,913 B | `0 / 0 / 1076`（`reconnects=1`） | 114.11 MB |

> 注：以上全部为显式 `mock-test` Provider 实测数据，用于验证流控、合帧与断线重连；真实外部大模型 TTFT、首字/首 UI 延迟、首次生成成功率与修复成功率待注入授权 Key 后运行 `npm run eval:phase05:live` 独立采集。

---

## 5. OpenAI 公开架构一致性与剩余差距

- **一致点**：自然语言自主决定纯文本 vs 交互 UI、服务端增量编译与流式传输、浏览器零 Babel 沙箱执行、增量协调局部更新、用户交互不阻塞生成流、推理与最终响应分离。
- **剩余差距**：
  1. 真实外部大模型（DeepSeek / OpenAI）端到端评测为 `NOT_RUN`（无授权 env key）；
  2. 浏览器内真实网络代理/弱网限速与长时间多会话 GC 曲线尚未量化；
  3. Phase 06 视觉设计体系与组件完善、商城主站业务受控接入均按边界留待后续阶段。

---

## 6. PR #150 独立审查整改记录（P1×2 + P2×1）

按 TDD 顺序先新增复现套件 [`genui/tests/phase05-review-fixes.test.ts`](../../../genui/tests/phase05-review-fixes.test.ts)（修复前 **5/5 失败**），随后完成根因修复：

| 级别 | 问题 | 修复前（复现结果） | 修复后（验证结果） |
|---|---|---|---|
| **P1-1** | 上游异常断流误判成功（`genui/server/providers.ts`） | 仅输出部分 `content` 后 EOF（无 `finish_reason`、无 `[DONE]`）仍伪造 `done(stop)` -> `COMPLETED` | 区分 `[DONE]` 哨兵（`finishReason: null`）与显式 `finish_reason`；无终止信号 EOF -> `FAILED` / `PROVIDER_NETWORK_ERROR`；`finish_reason: 'length'` + `[DONE]` -> `FAILED` / `PROVIDER_TRUNCATED`；兼容仅 `finish_reason: 'stop'`、仅 `[DONE]` 与两者兼有 |
| **P1-2** | 超出 Replay Buffer 后的恢复失败（`generationService.ts` / `generationClient.ts` / `sessionProtocol.ts`） | 330 分片完成后，`afterSeq=0` 报错 `NETWORK_DISCONNECT`；运行中超窗订阅无 `resync_snapshot` | 不扩大有界缓冲（保持 `maxReplayEvents=256`、`maxReplayBytes=1MB`、`maxReconnects=4`）。`missedReplayFloor \|\| alreadyPastTerminal` 均发出 `resync_snapshot`（内嵌 `terminal` 与 `lastSnapshotDelta`，同步源码/推理/状态/Token）；`COMPLETED`/`FAILED`（含无快照）/`CANCELLED` 终态回调**精确触发 1 次**；运行中会话继续接收后续增量；全程上游 `provider.callCount === 1` |
| **P2** | SSE 慢消费者背压控制（`generationService.ts` / `sessionProtocol.ts`） | 忽略 `res.write()` 返回值；慢消费者无挂起上限且未清理监听器 | 新增 `detachSubscriber` / `flushSubscriberDrain` / `writeToSubscriber`，处理 `write() === false`、`drain`、`close`、`error`；新增单订阅者挂起上限 `maxSubscriberPendingBytes=128KB`、`maxSubscriberPendingEvents=64` 与指标 `backpressurePauses` / `slowConsumerDrops`；超限仅安全断开慢消费者（`destroyed=true`）不影响健康订阅者，未超限时按序 `drain` 刷完再 `end()` |

> 同时更新 [`genui/tests/phase05-generation.test.ts`](../../../genui/tests/phase05-generation.test.ts#L58-L62) 断言，使 `[DONE]` 严格校验为 `finishReason: null`，并显式断言 `finish_reason: 'stop'` 返回 `'stop'`。

### 整改后实测汇总

| 检查项 | 层级 | 结果 |
|---|---|---|
| TDD 复现套件（`phase05-review-fixes.test.ts`） | `unit/integration` | **PASS**（修复前 **0/5** → 修复后 **5/5**） |
| 全量测试（`npm test`） | `unit/integration` | **PASS**（13 文件 / **94 测试**，含原 89 项 + 新增 5 项） |
| TypeScript 类型检查（`npm run typecheck`） | `build` | **PASS**（0 错误） |
| 生产构建（`npm run build`） | `build` | **PASS**（1.38s，零 Babel） |
| 真实 Chromium E2E（`python genui/e2e/phase05_e2e.py`） | `e2e` | **PASS**（**13/13**，0 `consoleErrors`，0 `pageErrors`；`mock-test` Provider） |
| 静态与 DDD 边界门禁（`scripts/verify-release.py`） | `static` | **PASS**（502 Java 源码 / 236 SQL / 0 错误） |
| 真实外部大模型评测 | `live` | **`NOT_RUN`**（当前 shell 无授权 API Key） |

> 备注：本次仅更新 PR `#150` 整改提交，未新建 PR，未自动合并，未进入 Phase 06。

---

## 7. PR #150 第二轮整改记录（P1：历史回放与 SSE 背压冲突）

- **根因**：`attachSubscriber()` 同步 `for` 循环遍历 `rec.replay` 并连续调用 `writeToSubscriber()`。在真实 Node HTTP Socket（默认 `highWaterMark`）下，回放约 230 个分片时 `res.write()` 返回 `false` 后循环未暂停，而是继续同步把剩余分片压入 `sub.pending`，在事件循环有机会触发 `'drain'` 前即超出 `maxSubscriberPendingEvents=64` 并将健康客户端误杀为慢消费者（`slowConsumerDrops` 递增，重连 4 次后 `NETWORK_DISCONNECT`、`source.length=0`）。同时 `generationClient.ts` 在解析出终态/重连标记后未立即退出读取循环，可能继续挂起在 `reader.read()` 上。
- **修复方案**（未扩大回放缓冲、未提高队列上限、未增加重试次数、未削弱背压保护）：
  1. [`genui/server/generationService.ts`](../../../genui/server/generationService.ts)：将历史回放重构为基于 `replayCursor` + `needsResync` + `pumpSubscriber()` 的拉取式（pull-based）背压状态机。`res.write()` 返回 `false` 时立即暂停，待 `'drain'` 触发后从 `replayCursor` 继续拉取；回放期间若游标被淘汰则无缝升级为单帧 `resync_snapshot`；回放期间新产生的实时增量不重复压入 `sub.pending`，并增设 `liveEventsWhileDraining` / `liveBytesWhileDraining` 守卫防止真正停滞的慢消费者长期占资源（每次 `'drain'` 清零）。
  2. [`genui/server/generationClient.ts`](../../../genui/server/generationClient.ts)：当帧处理触发 `terminalReached || needsImmediateReconnect` 时立即退出帧解析与读取循环，并以非阻塞方式 `void reader.cancel().catch(() => {})` 释放读取器（避免 Node `undici` `await reader.cancel()` 死锁，且不影响 `event: cancelled` 接收）。
  3. [`genui/tests/phase05-replay-backpressure.test.ts`](../../../genui/tests/phase05-replay-backpressure.test.ts)：新增真实 Node HTTP + 默认 `GenerationClient` 集成测试套件（不使用 `FakeSseResponse`）。

### 修复前后真实 HTTP 对比证据

| 测试项（默认背压限额 & 默认重试） | 修复前 | 修复后 |
|---|---|---|
| 230 分片 `COMPLETED` 后 `afterSeq=0` | `NETWORK_DISCONNECT: fetch failed (drops=5, srcLen=0)` | **PASS**（`39ms`，`srcLen=5857`，`done=1`，`pausesDelta=5`，`drops=0`，`callCount=1`） |
| 230 分片 `COMPLETED` 后 `afterSeq=1` | `NETWORK_DISCONNECT`（误杀为慢消费者） | **PASS**（`12ms`，`srcLen=5857`，`done=1`，`pausesDelta=5`，`drops=0`） |
| 100 / 180 / 230 / 255 / 256 / 257 / 330 × 7 个 `afterSeq` 边界（49 次真实 HTTP 回放） | `count=100, afterSeq=0` 即失败（`drops=5`） | **PASS**（49/49，`962ms`，`drops=0`，超窗自动切换 `resync_snapshot`） |
| 回放期间并发生成新内容（210 回放 + 25 实时尾块） | `NETWORK_DISCONNECT: fetch failed` | **PASS**（`dupCount=0`，`transportSeq` 严格递增，完整收到全部尾块，`drops=0`） |
| 正常客户端 + 暂停读取真实 HTTP Socket 并发 | 未受影响但无回归护栏 | **PASS**（正常客户端完整收到 220 块 + `done=1`，`callCount=1`） |

### 整改后全量验证结果

| 检查项 | 层级 | 结果 |
|---|---|---|
| `npm run typecheck` | `build` | **PASS**（0 错误） |
| `npm test` | `unit/integration` | **PASS**（14 文件 / **98 测试**，原 94 + 新增 4 真实 HTTP 测试；`phase05-generation.test.ts` 两处多场景串行用例显式标注 `15_000ms` 超时，未改任何断言） |
| `npm run build` | `build` | **PASS**（1.67s，零 Babel） |
| `python e2e/phase05_e2e.py` | `e2e` | **PASS**（**13/13**，0 `consoleErrors`，0 `pageErrors`；`mock-test` Provider） |
| 真实外部大模型评测 | `live` | **`NOT_RUN`**（当前 shell 无授权 API Key） |

> 备注：本次仅更新 PR `#150`，未新建 PR，未自动合并，未进入 Phase 06。

---

## 8. PR #150 第三轮整改记录（中间序号冷恢复缺少程序基线）

- **根因**：新建 `GenerationClient` 仅携带 `startAfterSeq > 0`（无本地程序基线）连接服务端时，仍走普通增量回放，收到的 `delta` 均带有 `baseVersion > 0`。遇到 `gap_missing_base` 后客户端仅推进 `lastTransportSeq` 重连而未请求快照，导致：230 分片 `coalesceMs=50` 跳过全部增量却假报 `COMPLETED`（`onProgram` 触发 **0** 次）；110 分片 `coalesceMs=0` 重试 4 次耗尽后报错 `NETWORK_DISCONNECT`。
- **修复方案**（保留已有拉取式回放、背压、去重与终态机制，不重构传输架构，不增加重试次数，不重复调用模型）：
  1. [`genui/server/generationService.ts`](../../../genui/server/generationService.ts#L627-L670) & [`genui/server/index.ts`](../../../genui/server/index.ts#L282-L290)：`attachSubscriber` 支持可选 `{ forceSnapshot?: boolean }`，路由层解析 `?resync=1` 并触发权威 `resync_snapshot` 下发（同步完整源码、推理、快照与可选终态；运行中会话随后无缝切换实时增量）。
  2. [`genui/server/generationClient.ts`](../../../genui/server/generationClient.ts)：显式区分**热重连**（`hasProgramBaseline === true` 且无 `gap_missing_base`，继续增量回放）与**冷恢复**（`startAfterSeq > 0` 无本地基线，或遭遇 `gap_missing_base` / 快照缺失，主动携带 `&resync=1` 请求完整快照）；若快照应用失败，或服务端宣称 `COMPLETED` 且 `programVersion > 0` 但缺失快照，诚实调用 `onError`（绝不假报 `onDone`）。
  3. [`genui/tests/phase05-cold-recovery.test.ts`](../../../genui/tests/phase05-cold-recovery.test.ts)：新增真实 Node HTTP 集成测试（4 项），覆盖 110/230/330 × `coalesceMs=0/50` × 运行中/已完成、`gap_missing_base` 主动请求 `&resync=1`、缺失快照诚实报错、以及将恢复程序加载进真实 `QuickJsSandboxHost` 并点击按钮验证 `COUNT=42 → COUNT=43`。

### 修复前后真实 HTTP 对比证据

| 场景 | 修复前 | 修复后 |
|---|---|---|
| 230 分片 `coalesceMs=50`，新客户端 `startAfterSeq=100`（`COMPLETED`） | `onProgramCalls=0`（假报完成） | **PASS**（`onProgram >= 1`，源码一致，`done=1`，`callCount=1`，QuickJS 点击 `42→43`） |
| 110 分片 `coalesceMs=0`，新客户端 `startAfterSeq=100` | `NETWORK_DISCONNECT`（重试耗尽） | **PASS**（`err=0`，`done=1`，源码一致，`callCount=1`） |
| 110 / 230 / 330 × `coalesceMs=0/50` × 运行中/已完成 | `running 110/0` 即失败（`err=1`） | **PASS**（全矩阵 12 组全通过，最终编译代码一致，`drops=0`，`callCount=1`） |
| 遇到 `gap_missing_base` | 未请求 `resync=1` | **PASS**（主动携带 `resync=1` 恢复，`onProgram=1`，`done=1`） |
| 已提交程序（`programVersion=3`）但快照缺失 | 误调用 `onDone` | **PASS**（`doneCount=0`，`errCount=1`） |

### 整改后全量验证结果

| 检查项 | 层级 | 结果 |
|---|---|---|
| `npm run typecheck` | `build` | **PASS**（0 错误） |
| `npm test` | `unit/integration` | **PASS**（15 文件 / **102 测试**，原 98 + 新增 4） |
| `npm run build` | `build` | **PASS**（1.06s，零 Babel） |
| `python e2e/phase05_e2e.py` | `e2e` | **PASS**（**13/13**，0 `consoleErrors`，0 `pageErrors`；`mock-test` Provider） |
| 真实外部大模型评测 | `live` | **`NOT_RUN`**（当前 shell 无授权 API Key） |

> 备注：本次仅更新 PR `#150`，未新建 PR，未自动合并，未进入 Phase 06。

---

## 9. PR #150 第四轮整改记录（超长无分段 Markdown 文本安全拆分与恢复渲染报错）

- **根因**：`PROTOCOL_LIMITS.maxStringLen = 4096` 保护协议层安全边界不变；但 `genui/reference/compiler/markdown.ts` 将整段无空行 Markdown 文本编译为单个 `__h("Text", ..., { text: ... })`。当内容达到 5749 字符时触发 `INVALID_PROP_VALUE`，且 `genui/demo/ChatWorkbench.vue` 仅将 `applyProgramUpdate` 异常写入调试日志，在收到 `onDone` 后仍显示 `COMPLETED` 误导用户。
- **修复方案**（保留 `PROTOCOL_LIMITS.maxStringLen = 4096` 与 `protocol/validator.ts` 安全校验不变，零截断、零丢字）：
  1. [`genui/reference/compiler/markdown.ts`](../../../genui/reference/compiler/markdown.ts)：新增 `splitSafeTextChunks` 与 `splitInterpolatedSource`，按 `<= 4096` UTF-16 码元安全无损拆分（严禁拆分 Emoji 代理对，优先就近空白换行边界，不破坏 `{expr}` 表达式边界与安全拒绝）。`<= 4096` 时保持原单节点输出；`> 4096` 时以 `Stack(gap: 0)` 包裹有序子节点，覆盖 `paragraph`、`list`、`blockquote`、`code`、`html` 与默认文本分支；完整生成、增量生成、历史回放与冷恢复均生成语义等价树。
  2. [`genui/demo/ChatWorkbench.vue`](../../../genui/demo/ChatWorkbench.vue)：当 `resync_snapshot` 后的 `applyProgramUpdate` 或 `GenUiHost` 抛错时，明确设置 `turn.status = 'FAILED'`、`turn.errorCode` 与 `turn.errorMessage`（`onDone` 不再覆盖回 `COMPLETED`）；同时抽离 `buildStreamCallbacks` 并支持 `?resumeSession=<id>&afterSeq=<n>` 以便真实浏览器端到端验证同 `sessionId` 冷/热恢复。
  3. 新增单元/集成测试 [`genui/tests/phase05-long-text.test.ts`](../../../genui/tests/phase05-long-text.test.ts) 与真实 Chromium E2E [`genui/e2e/phase05_long_text_e2e.py`](../../../genui/e2e/phase05_long_text_e2e.py)。

### 全量验证结果

| 检查项 | 层级 | 结果 |
|---|---|---|
| `npm run typecheck` | `build` | **PASS**（0 错误） |
| `npm test` | `unit/integration` | **PASS**（16 文件 / **106 测试**，含原 102 + 新增 4 项；显式 JSX `<Text text={...4097} />` 仍报 `INVALID_PROP_VALUE`，长文本内 `{eval("1")}` 仍抛 `COMPILER_SECURITY_REJECT`） |
| `npm run build` | `build` | **PASS**（1.07s，零 Babel） |
| `python e2e/phase05_long_text_e2e.py` | `e2e` | **PASS**（**6 场景 × 2 偏移 = 12/12**，含 `4095-en`、`4096-zh`、`4097-emoji`、`5750-rev` 230 连续片段、`10000-zh`、`5750-seg`；全部 `fullTextMatched=true`、`clicked42To43=true`、`errBanners=0`、`providerCalls=1`、`consoleErrors=[]`、`pageErrors=[]`） |
| `python e2e/phase05_e2e.py` | `e2e` | **PASS**（**13/13**，0 `consoleErrors` / 0 `pageErrors`，`mock-test` Provider） |
| 真实外部大模型评测 | `live` | **`NOT_RUN`**（当前 shell 无授权 API Key） |

> 备注：本次仅更新 PR `#150`，未新建 PR，未自动合并，未进入 Phase 06。

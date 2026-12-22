# 04 · Phase 01+ 关键架构决策建议（ADR 草案）与增量传输边界

> **文档日期**：2026-12-22｜**适用阶段**：Phase 00.1 整改补充（仅供架构评审，**本阶段禁止修改生产 CSP、Java 交易代码或数据库**）
> **前置基线**：[01 官方架构与能力矩阵](01-openai-architecture-and-capability-matrix.md) · [02 现有实现审计与资产清单](02-legacy-audit-and-asset-disposition.md) · [03 技术选型、目标架构与威胁模型](03-tech-selection-target-architecture-and-threat-model.md)

---

## 1. ADR-P01-1：WASM 所需 CSP 的最小授权边界

### 背景与冲突
`campus-shopping` 现行生产 CSP 严格遵守 `script-src 'self'`（严禁 `'unsafe-eval'` 与 `v-html`）。QuickJS-NG WASM 在浏览器中通过 `WebAssembly.instantiate` 编译执行字节码，标准浏览器要求 `script-src` 包含 `'wasm-unsafe-eval'`（W3C CSP3 标准指令）。

### 建议策略（最小权限授权）
1. **严禁放开 `'unsafe-eval'`**：`'wasm-unsafe-eval'` 仅允许编译与实例化 WebAssembly 模块，**绝不**放开宿主 JS 的 `eval()`、`new Function()`、`setTimeout(string)` 或内联脚本。
2. **优先按 Worker 响应头作用域隔离**：将 QuickJS-NG WASM 严格限定在独立 Web Worker 脚本（`sandbox.worker.js`）内加载；在生产反向代理/Spring 静态资源层，优先探索仅对 Worker 脚本与导购页路径下发 `Content-Security-Policy: default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'`，其余后台/支付/登录页维持零 WASM 权限的 `script-src 'self'`。
3. **无 `'wasm-unsafe-eval'` 环境的降级路径**：若最终安全审批不允许在任何页面启用 `'wasm-unsafe-eval'`，则不能使用前端 QuickJS-WASM，须降级为独立源 `sandbox="allow-scripts"` iframe（失去毫秒级确定性中断）或退回 Route B（`@openuidev/lang-core` AST 解释器，接受表达力受限）。

---

## 2. ADR-P01-2：Worker 与 WASM 内存高水位回收策略

### 实测事实
在 Phase 00 的 40 轮同步创建/销毁压测中，所有 QuickJS Handle 与 Runtime 均正常释放（`activeIsolatesAfter = 0`），但 Emscripten 单个 WASM 实例的线性内存高水位不会主动归还操作系统（进程 RSS 从 `153.09 MB` 升至 `188.09 MB`）。

### Phase 01 回收设计
1. **单 Isolate 硬上限**：每个 `messageId` 的 `QuickJSRuntime` 默认强制 `memoryLimitBytes = 16 MB`、`stackSizeBytes = 512 KB`、`cpuBudgetMs = 150 ms`。
2. **Worker 空闲轮转回收（Graceful Recycle）**：
   - 记录每个 Worker 的 `cumulativeIsolatesCreated` 与 `activeIsolateCount`。
   - 当 `activeIsolateCount === 0` 且满足以下任一条件时，主动调用 `worker.terminate()` 释放整段 WASM 线性内存，并在下一次请求时按需冷启动新 Worker（实测冷启动仅 `~53–64 ms`）：
     - 累计创建过 `>= 50` 个 Isolate；或
     - Worker 空闲超过 `60 s`；或
     - 任一 Isolate 发生 `MEMORY_LIMIT_EXCEEDED` / `EXECUTION_TIMEOUT`。
3. **长会话活跃消息迁移（Phase 02）**：若会话中存在多个长期活跃的交互消息导致 `activeIsolateCount > 0`，可在 Worker 轮转前将非活跃历史消息的可序列化 `__state` 快照持久化到宿主内存 Map，并释放对应 Isolate（用户再次点击历史消息时按需按 `messageId + programVersion` 冷恢复状态）。

---

## 3. ADR-P01-3：QuickJS Runtime 与共享 WASM 模块的隔离边界

### 必须清晰区分的两个层次
- **已由当前架构保证的隔离**：每个 `messageId` 拥有独立的 `QuickJSRuntime` 与 `QuickJSContext`（独立 JS Realm、独立全局对象、独立 `__state` 表、独立原型链并已 `Object.freeze(Object.prototype/Array.prototype)`）。正常 JS 代码（含 `constructor.constructor`、`Reflect`、`Proxy`）无法跨 `messageId` 读取或污染其他消息的状态，也无法访问宿主 DOM/Cookie/Storage/网络。
- **当前单 Worker 共享 WASM 模块的真实边界限制**：多个 `QuickJSRuntime` 实例虽各自拥有独立 JS 堆边界，但底层**共享同一个 Emscripten WASM 线性内存空间（`WebAssembly.Memory`）与同一个 Web Worker 线程**。
  - 若 QuickJS-NG C/WASM 引擎自身存在内存越界（0-day 内存破坏漏洞），理论上同 Worker 内其他消息的线性内存处于同一地址空间；但依然被浏览器的 WASM 线性内存边界与 Web Worker 隔离在宿主页面内存之外（且宿主敏感凭据在 HttpOnly Cookie 中，浏览器 JS/Worker 均不可读）。
- **Phase 01/02 强化边界**：按会话或按信任域分配 Worker，严禁将来自不同认证身份/租户的不可信程序放入同一 Worker 实例。

---

## 4. ADR-P01-4：单个 Worker 故障对其他消息的影响范围与恢复策略

### 诚实影响面分析
在当前 Phase 00/00.1 原型中，一个浏览器标签页默认复用 **1 个 Dedicated Web Worker**：
- **可恢复软件异常（编译错误、JS 抛出异常、宿主树校验拒绝）**：由 QuickJS 原子回滚（`abortStaged()`）处理，**仅影响当前消息，不影响同 Worker 内其他消息**。
- **QuickJS 字节码级中断（普通 `while(true){}`）与 Isolate OOM**：由 QuickJS `setInterruptHandler` / `setMemoryLimit` 在 Worker 内干净终止并墓碑化单个中毒消息，**同 Worker 内其他消息保持完好**（已在 `tests/versioning-and-lifecycle.test.ts` 与浏览器故障隔离 E2E 实证）。
- **Worker 级硬故障（Watchdog 触发 `worker.terminate()`、WASM Trap 或浏览器 OOM 杀死 Worker）**：**会同时终止该 Worker 内承载的所有活跃消息！** 当前 `workerClient.ts` 在 `resetWorker()` 时将原 Worker 内全部活跃消息标记为 `disposed`（墓碑），防止旧事件误打到新 Worker，并自动按需拉起新一任 Worker（`workerGeneration + 1`，已在 Phase 00.1 浏览器 E2E 实测通过）。

### Phase 01 演进缓解方案
- 对历史已稳定消息采用“休眠状态快照 + 按需唤醒”，同时最多仅让“当前正在流式生成的消息”独占一个临时流式 Worker，流式稳定后再迁移至常驻交互 Worker，从而把不可信新代码引发 Worker 级崩溃的爆炸半径收敛到 **1 条消息**。

---

## 5. ADR-P01-5：未来业务能力调用（Capability Broker）的权限与授权边界

严格遵守 `campus-shopping` 的核心红线（**AI 零直接交易写权限 + 100% Java/MySQL 实时复验**）：

| 能力分级 | 示例 | 沙箱内权限 | 鉴权与复验要求 |
|---|---|---|---|
| **Tier 0：纯函数只读工具** | `formatCny`、单位换算、日期格式化 | 白名单同步调用（默认拒绝未注册名） | 无外部 I/O，入参经 `validateSafePropValue` 校验 |
| **Tier 1：受控只读业务查询** | 读取本轮会话已授权的 `authority.itemsBySku`、商品详情只读摘要 | 仅通过预取 `AsyncResource` 或只读投影注入，**禁止沙箱直接发起任意 HTTP/SQL** | 复用 Java `AuthorityMetadata` 商户/可见性权限范围，零内部知识外发 |
| **Tier 2：声明式交易意图（不可自动提交）** | `requestConfirmProposal(selectedItems)`、`requestAddToCartDraft` | 沙箱**不能**直接写购物车或下单，仅能向宿主发射受限意图事件 | 必须由**真实用户点击宿主原生确认区**（不可由模型代码静默触发）→ 携带 HttpOnly Session + CSRF Token → Java `ProposalConfirmationCaseImpl` 按 SDD-DDD-11 锁序实时复验 MySQL 价格、`quoteVersion`、库存与经营资格 |
| **Tier 3：高危/管理/外部写操作** | 直接支付、改价、删单、跨商户读、任意 `fetch` | **永久禁止注册** | 默认拒绝（`CAPABILITY_DENIED`）并记安全审计日志 |

---

## 6. ADR-P01-6：程序版本、资源版本与消息身份契约（已在 Phase 00.1 原型落地）

1. **三元组身份与信封强校验**：所有 `ProgramUpdate`、`EventDispatch`、`AsyncResourcePatch` 必须通过 `protocolVersion === "iui-rebuild-v0.1"`、`messageId` 正则格式（`^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`）与正整数 `programVersion >= 1` 校验。
2. **程序版本单调性与幂等/冲突矩阵**：
   - `incoming < active` → 拒绝 `VERSION_REGRESSION`，零执行、保留最后有效状态；
   - `incoming === active && codeHash === activeCodeHash` → 显式幂等重放（`idempotentReplay: true`，零重执行）；
   - `incoming === active && codeHash !== activeCodeHash` → 拒绝 `VERSION_CONTENT_CONFLICT`，零执行；
   - `incoming > active + 1` → 按策略执行：`allow_monotonic_with_warning`（默认，适配流式合并并记录 `skippedVersions`）或 `strict_sequential`（拒绝 `VERSION_GAP_REJECTED`）。
3. **原子两阶段提交（Stage → Validate → Commit/Abort）**：QuickJS 内先快照 `__state` 并试运行，宿主校验通过后才调用 `commitStaged()`；任一环节失败则 `abortStaged()` 回滚状态并保持旧版本与旧事件表有效；不可恢复超时/OOM 则显式终止并写入墓碑。
4. **墓碑生命周期（Tombstone）**：`disposeMessage(messageId)` 将该 `messageId` 永久写入 `disposedMessages`；迟到的程序更新、事件派发或异步资源补丁一律拒绝（`MESSAGE_DISPOSED`），禁止隐式复活。重建会话必须分配全新 `messageId`（并分配递增 `instanceId`）。
5. **异步资源版本契约**：`AsyncResourcePatch` 携带 `(messageId, resourceId, resourceVersion, minProgramVersion)`；过期或冲突的 `resourceVersion` 拒绝为 `STALE_ASYNC_RESOURCE`。

---

## 7. ADR-P01-7：Java 提案范围（`Proposal.items`）与可展示 SKU 范围的衔接

### `#144` 审计确认的历史根因
见 [02 现有实现审计](02-legacy-audit-and-asset-disposition.md#q8-购物提案与模型选择的-sku-是否存在范围差异)：Python 传给 LLM `max(8, solved)` 个候选，Java 把全量候选注水进 `itemsBySku` 渲染成可勾选卡片，但持久化 `Proposal.items` 仅含求解器 1–3 个 SKU；用户若仅勾选 LLM 展示的备选 SKU，前端静默丢弃用户选择并回退确认求解器默认 SKU（数量 1），且 `ShoppingAiTurnCoordinator.java:245` 遗漏 `COMP_OMEGA_UI` 历史对账。

### Phase 01 对齐设计（不改交易强一致不变量）
1. **显式区分两层 SKU 集合**：
   - `displayableCandidateSkus`：本轮经 Java MySQL 实时报价快照与商户可见性过滤后的合法候选池（允许模型自由对比、评分、排序与分 Tab 展示）；
   - `confirmableProposalSkus`：持久化在 `Proposal` 中的允许确认 SKU 集合——扩展为本轮经 Java 实时复验并记录 `quoteVersion` 的**本轮合法候选快照集**（附 `defaultSelectedSkuIds` 标明求解器默认推荐项），或对用户选中的备选 SKU 在确认前走显式“基于最新快照刷新提案并二次确认”路径。
2. **严禁前端静默篡改用户选择**：若用户勾选集合与可确认提案范围存在差集，宿主确认条必须显式提示不可确认原因或触发受控重报价，**绝不允许**静默回退提交 `defaultSkuIds`。
3. **统一历史消息对账**：`ShoppingAiTurnCoordinator.messages()` 历史回放对所有包含提案绑定的块类型（含新 Intelligent UI 块）统一执行 `reconcileProposalBlocks()`。

---

## 8. P1-03：增量编译与传输能力边界及 Phase 02 / Phase 04 演进路线

### 当前（Phase 00 / 00.1）准确能力边界（严禁夸大为端到端差量执行）

| 流水线阶段 | 当前真实状态 | 实测依据（`var/verify/genui-rebuild-phase00-1/incremental-boundaries.json`） |
|---|---|---|
| **服务端块扫描与 Babel AST 编译** | **真块级增量缓存（$O(\Delta)$）** | 已闭合 Markdown / `:::js:::` / JSX 块只编一次；30 状态 / 120 组件（11.5 KB 源码）时，语义块尾块编译稳定在 **`0.265 ms`**（全量重编 `11.376 ms`）。 |
| **服务端程序装配与网络传输** | **整包拼接重传（非差量传输）** | `compiler/index.ts` 每次 `push()` 仍将全部缓存块重新拼接为完整 `ProgramUpdate.code` 下发。语义块切片传输放大 `5.79×`–`31.1×`；随机切片 `27.27×`–`233.45×`；未合帧单字符切片（945 片）放大 **`598.39×`**（累计 `1.68 MB` 传输 `2.8 KB` 终态程序）。 |
| **客户端 QuickJS 程序加载** | **全量重加载 + 持久状态保持** | 每次版本升级重新 `evalCode` 完整 `ProgramUpdate.code`，同时跨版本保留 `__state` 命名状态表。 |
| **宿主协调器与 Vue 渲染** | **已算差量 `PatchOp[]`，宿主仍传完整 `tree`** | `shared/reconciler.ts` 已计算最小 `PatchOp[]`，但 `IuiMessageHost.vue` 当前将完整验证后的 `VNode` 交给 Vue 3 Keyed 渲染，未直接按 `PatchOp[]` 做细粒度指令应用。 |

### 分阶段演进计划
- **Phase 02（服务端帧合并 + 块级差量传输协议）**：
  1. 在服务端 SSE 出口增加**流式合帧器（Frame Coalescer）**：按块闭合事件或 `50–80 ms` 时间窗合并字符流，消除单字符切片的 `O(N^2)` 传输放大；
  2. 升级线上传输协议为 **`BlockDeltaUpdate`**（仅传输新增/脏块的 `{ blockId, op: 'upsert'|'remove', code }`），客户端 Worker 在本地维护 `Map<blockId, compiledFragment>` 再装配，将传输复杂度从 $O(N^2)$ 降至 $O(N)$。
- **Phase 04（端到端差量执行与 `PatchOp` 驱动渲染）**：
  1. QuickJS 运行时按块/组件级函数表增量热替换单个变更块，避免每次流式帧重新解析整段程序字节码；
  2. 宿主渲染层改为维护扁平 `Map<nodeId, ReactiveNode>`，直接消费 `RenderInstruction.patches`（`UPDATE_PROPS` / `INSERT_CHILD` / `REMOVE_CHILD` / `REORDER_CHILDREN`），彻底消除大组件树下的全树 VNode 传输与深层响应式开销。

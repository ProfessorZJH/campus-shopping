# 13 — 全量架构与工程风险登记册（P0 / P1 / P2 Risk Register）

> **登记标准**：严格依据第 15.17 节与第 19 节要求，对本次审计与实验暴露出的全部高、中、低优先级问题记录**严重程度、精确源码位置、触发条件、实际行为、预期行为、影响范围、可复现步骤与推荐处置阶段**（`[Cat-D]`）。

---

## 1. P0 级阻断性架构风险（共 5 项 — 直接破坏冻结核心能力或清空用户状态）

### `RISK-P0-01`：`event: done` 流结束消息块换 Key 重挂载导致流中用户交互状态 100% 清零
- **严重程度**：`P0`（影响 `IUI-ARCH-006`、`IUI-ARCH-008`）
- **源码位置**：`frontend/src/pages/Guide.vue:1839–1883, 2062–2086`；`campus-shopping-case/.../AgentTurnOrchestrator.java:890–915`
- **触发条件**：用户在 UI 流式生成期间（`event: artifact_delta`）调整任意滑块、步进器或输入框，随后服务端流正常结束发出 `event: done`。
- **实际行为**：流式期间块 ID 为 `blk-iui-${draftId}`；`done` 到达后 `Guide.vue` 切换为持久化消息块 `art-1` 并执行 `loadHistory(true)`，导致 Vue 销毁 `OpenUiHost` 与 React Root 并新建 `createStore()`，用户刚调至 `165` 的滑块瞬间跳回初始值 `100`。
- **预期行为**：同一轮回复的流式态与持久化态必须共享稳定不变的 `(turnId, instanceId)` 组件身份与状态存储，流结束过渡零卸载、零闪烁、100% 保留用户已修改值与输入焦点。
- **影响范围**：当前正式主线（Baseline B）与 PR `#171`（Baseline C）全部流式提前交互场景（`D01`、`D02`、`D03`）。
- **复现步骤**：执行正式未修改 `Guide.vue` 页面测试 `python scripts/intelligent-ui-reconstruction/phase-00/verify_formal_guide_d01.py`（见 `results/v2/formal_guide_d01.json`：`mounts=2, unmounts=1, 165->100`），以及 L1 宿主故障注入模拟 `run_deterministic_benchmarks.py`。
- **推荐处置阶段**：**Phase 04 / Phase 06**。

### `RISK-P0-02`：全栈单块状态机锁死导致多 UI Block 回答 100% 泄露原始 DSL 代码
- **严重程度**：`P0`（影响 `IUI-ARCH-001`）
- **源码位置**：`ai-service/app/intelligent_ui.py`（`SingleStreamInterleavedSplitter`，B `L490–L590` / C `L515–L615`）；`AgentTurnOrchestrator.java:890–915`；`frontend/src/pages/Guide.vue:490`；`frontend/src/services/guide-conversation.js:232`
- **触发条件**：模型按自然教学/对比节奏在同一回答中输出两个或以上 UI 块（`文本1 -> UI 1 -> 文本2 -> UI 2 -> 文本3`）。
- **实际行为**：首个 `:::end` 后 `self.phase` 永久锁定为 `"tail"`，第二个 `:::iui ... :::end` 被原样作为 `tail_md` 发送并写入数据库，前端 `GENUI_DIRECTIVE_BLOCK_RE` 漏匹配 `:::iui` 导致原始代码直接裸露在用户聊天界面。
- **预期行为**：流式编译器与前后端消息模型原生支持任意数量 `[MarkdownBlock, UiBlock, MarkdownBlock, UiBlock, ...]` 有序块序列，每个 UI 块拥有独立 `instanceId`。
- **影响范围**：Baseline A、Baseline B、Baseline C 全部三套基线（`P00-01`、`B01–B04`、`H02` 全部 FAIL）。
- **复现步骤**：执行 `python scripts/intelligent-ui-reconstruction/phase-00/reproduce_p00_issues.py`（5 种分片模式 100% 复现）。
- **推荐处置阶段**：**Phase 01 / Phase 02**。

### `RISK-P0-03`：OpenUI Lang 无函数/循环/闭包且 `Slider` 无 `onChange`，封死自主交互程序能力
- **严重程度**：`P0`（影响 `IUI-ARCH-002`、`IUI-ARCH-005`）
- **源码位置**：`@openuidev/lang-core@1.4.2` 语法器；`@openuidev/intelligent-ui-library@0.0.7` `Slider` Schema；`frontend/src/genui/openui/reactIsland.ts`
- **触发条件**：用户提出需要多变量约束求解（如 `C01` 三滑块锁定比例分配总预算 200 元）、历史状态栈（`C03` 撤销/重做）或 `@Each` 动态目标状态更新（`@Set(r.target, 2)`）的交互需求。
- **实际行为**：`Slider` 仅支持单向写单个 `$var`（无 `onChange` 触发其他未锁定变量重算），拖动任一滑块直接破坏总预算恒等式（`C01_baseline-c_sum_invariant_broken.png`）；无法维护可变历史栈。
- **预期行为**：模型可在受控隔离 JS Runtime（QuickJS-NG WASM）内自主编写状态变换函数、循环求解器与历史栈（如 Baseline A 在 `C01`、`C03` 中实测通过的行为）。
- **影响范围**：Baseline B 与 Baseline C 的全部非固定公式类算法交互任务。
- **复现步骤**：执行 `python scripts/intelligent-ui-reconstruction/phase-00/run_deterministic_benchmarks.py`（对照 `C01`、`C03` 三基线输出）。
- **推荐处置阶段**：**Phase 01 / Phase 03**。

### `RISK-P0-04`：流式编译与解析全链路 $O(N^2)$–$O(N^3)$ 伪增量性能退化
- **严重程度**：`P0`（影响 `IUI-ARCH-003`）
- **源码位置**：Baseline A `genui-engine/compiler/scanner.ts:508–521` & `session.ts:587–747`；Baseline B/C `ai-service/app/agent_fast_lane.py:634`、`agent_loop.py:1262`、`@openuidev/lang-core` `sp.set()`
- **触发条件**：长回答或含丰富表格/SVG 路径的流式生成（`16KB–256KB`）。
- **实际行为**：Baseline A 在未闭合根 `<Stack>` 下经 `scanner.ts:498-509` × `analyzeJsxFragment` 循环结构与操作计数实证为 $\Theta(N^3/(B\cdot c))$，`64KB`/`256KB` 分别在第 `99`/`96` 片触及 `12s` 夹具安全中止（`HARNESS_12S_SAFETY_ABORT_NOT_BROWSER_FREEZE_OR_CRASH`），闭合多块 `256KB` 进程内累计序列化 JSON 达 `351.45MB`（与实测回环 TCP 字节严格区分）；Baseline B/C 在 `256KB` 下 Python `"".join` 放大 `1,679.31x`（`286.6M` 字符），前端 `sp.set()` 扫描 `91.5M` 字符耗时 `2,488ms`。
- **预期行为**：游标式词法/语法机单帧仅扫描新增分片 $O(\Delta n)$，网络层仅传输新增块/AST 补丁（`256KB` 全流累计传输 $< 512\text{KB}$，总编译耗时 $< 60\text{ms}$）。
- **影响范围**：所有复杂长图文与多商品深度对比场景的 CPU、内存、带宽与掉帧率。
- **复现步骤**：执行 `python scripts/intelligent-ui-reconstruction/phase-00/reproduce_p00_issues.py`（见 `results/v2/p00_reproductions_v2.json`）。
- **推荐处置阶段**：**Phase 02**。

### `RISK-P0-05`：Baseline A QuickJS 超时/OOM 永久墓碑化与正式宿主漏接因果队列
- **严重程度**：`P0`（若直接恢复旧代码将导致线上僵尸 UI 与流中丢点击，影响 `IUI-ARCH-005`、`IUI-ARCH-008`、`IUI-ARCH-014`）
- **源码位置**：Baseline A `genui-engine/runtime/quickjsSandbox.ts:1092–1096`、`scheduler.ts:655–656`、`frontend/src/genui/iui/IntelligentUiBlock.vue:448–584`
- **触发条件**：(1) 某个非关键按钮触发 `>150ms` 计算或 `>16MB` 分配（`F04`）；(2) 流式版本从 `vK` 升至 `vK+1` 瞬间用户点击控件。
- **实际行为**：(1) `handleIsolateError` 将整条消息永久标记 `MESSAGE_DISPOSED`，界面停留在屏幕上但所有健康控件点击全部静默失效；(2) `IntelligentUiBlock.vue` 未接入 `MessageCausalQueue` 与 `eventBinding.ts`，在途事件因 `REVOKED_EVENT_VERSION` 被直接丢弃；(3) `scheduler.ts:656` 将所有流式消息永久锁死在 `streaming` Worker。
- **预期行为**：超时/OOM 自动回滚至最近健康检查点并保持其余控件鲜活可交互；正式宿主强制通过 `MessageCausalQueue` 串行化因果屏障并在 `completed: true` 时迁移至 `interactive` Worker。
- **影响范围**：Phase 03 重构 QuickJS 运行时与 Phase 06 端到端接线必须首要攻克的阻断项。
- **复现步骤**：执行 `python scripts/intelligent-ui-reconstruction/phase-00/run_deterministic_benchmarks.py`（检查 `F04` `baseline-a=FAIL` 记录）。
- **推荐处置阶段**：**Phase 03 / Phase 06**。

---

## 2. P1 级高优先级风险（共 6 项 — 局部功能失真、状态串用或诊断黑盒）

| 风险 ID | 问题摘要与源码位置 | 触发条件与实际行为 | 预期行为与处置阶段 |
| :--- | :--- | :--- | :--- |
| **`RISK-P1-01`** | **首帧三重误判与流结束空白界面**<br/>`ai-service/app/intelligent_ui.py:27` (`_OPENUI_ROOT_RE`)、`OpenUiHost.vue:105` | `root = Col(` 与 `root = Col([])` 被正则误判为有效首帧，流结束 `OpenUiHost` 无条件发 `@ready` 撤除骨架屏展示 **0px 空白框**；合法 `root = Row([Text("x")])` 反被服务端正则封杀（`P00-03`） | 废除组件名硬编码正则，服务端校验非空可见 AST 节点，客户端仅在真实绘制出非空可见像素时解除骨架屏（**Phase 02 / 06**） |
| **`RISK-P1-02`** | **流式期间按钮被强制 `disabled` 阻断提前交互**<br/>`@openuidev/intelligent-ui-library` `Button` + `OpenUiHost.vue` | `isStreaming=true` 期间所有 OpenUI `Button` 渲染为 `<button disabled>`（`H04` FAIL），用户无法在流未结束前点击展开详情或切换视图 | 已完成绑定闭合的按钮在流式期间立即可点击；仅回调引用尚未到达代码块时局部标记 pending（**Phase 05 / 06**） |
| **`RISK-P1-03`** | **异父同 Key 状态串用、重复 SKU 渲染死循环与位置下标 `key={i}`**<br/>`campusMicroTools.ts:273,420,874`；`@openuidev/react-lang` `renderDeep` `L1104`；Baseline A `reconciler.ts:218` | Baseline B 同页渲染两个相同 `skuId` 的 `CampusProductRow` 点击 `+` 触发 React 渲染不稳定/死循环超时（R1 v2 `D04` 实测）；`renderDeep` 用 `key={i}` 导致重排或前插兄弟节点时输入框失焦 | 采用层次化 `ScopedNodeId = ParentScope / Tag : Key` 隔离状态与 DOM 身份，兄弟重排采用 LIS 移动（**Phase 04**） |
| **`RISK-P1-04`** | **Java `AiEnginePort` 硬编码抹除全部模型诊断与降级记录**<br/>`AiEnginePort.java:1086`；`ai-service/app/main.py:133–200` | `toAgentTurnResponse` 传入 `diagnostics = null`，导致 `effectiveModel`、`iuiFailoverUsed`、Token 与耗时在入库和发往前端前 100% 丢失；Python `meta_sink.clear()` 清空失败计数（`P00-07`） | 打通 Python -> Java DTO -> MySQL / SSE `done` 完整诊断透传，强制记录上游真实返回的 `response.model` 与累计重试次数（**Phase 09**） |
| **`RISK-P1-05`** | **Baseline B 多行语句终帧截断为空容器**<br/>Baseline B `ai-service/app/iui_authority_guard.py` (`verify_and_hotpatch_openui_program`) | 当前线上 `main` 对多行 `root = Col([\n  Text("A"),\n  Text("B")\n])` 逐行补全括号，流结束瞬间热修补为 `root = Col([])`，清空已渲染内容（`P00-05`） | 在新编译器切换前避免多行逐行截断，新架构彻底取消改变源码前缀的终帧字符串覆盖机制（**Phase 02**） |
| **`RISK-P1-06`** | **QuickJS `vm.newString` 异常路径句柄泄漏与权威快照恢复回退**<br/>Baseline A `quickjsSandbox.ts:1445,1630,1722,1870`；`scheduler.ts:729–756` | 逼近 16MB 内存上限抛错时未包裹 `try/finally` 的句柄泄漏 C 堆引用；`setAuthority` 更新价格后若发生 Worker 恢复会回退至初始旧价格 | 所有 QuickJS 句柄分配强制使用 `using` / `try-finally` 包装；`ManagedMessageRecord` 实时同步最新 `effectiveAuthority`（**Phase 03**） |
| **`RISK-P1-07`** | **Baseline C 250 层异常嵌套触发 React 渲染器主线程超时**<br/>Baseline C `@openuidev/react-lang` 渲染层（Sample `#67` 实测） | 第 67 条样本含 250 层嵌套 `Col→Box×250`，`@openuidev/lang-core` 仅需 `1.43–8.77ms` 即完成解析，但隔离 Chromium 在 `67A/67B/67D` 全部触及 20s OS 看门狗 `BROWSER_TIMEOUT` | 新架构编译器与渲染器双向实施 `maxDepth <= 32` 硬门控并在超限时优雅局部降级（**Phase 02 / 11**） |

---

## 3. P2 级中低优先级风险（共 4 项 — 包体、供应链卫生与边缘交互细节）

| 风险 ID | 问题摘要与源码位置 | 实际影响与推荐处置 |
| :--- | :--- | :--- |
| **`RISK-P2-01`** | **Vue 3 + React 19 双框架运行时并存与第三方包遥测/外链隐患**<br/>`frontend/package.json`（`@openuidev/*`, `react@19`） | 额外增加 React 19 + Zustand 客户端包体开销；`@openuidev/lang-core` 含 PostHog `postinstall` 脚本，`@openuidev/devtools` 含开发态 `cdn.jsdelivr.net` 加载代码。**Phase 00–11 严禁提前删除**，待 **Phase 12** 综合独立验收获批后评估退役 |
| **`RISK-P2-02`** | **历史卡片折叠/展开（`v-if`）未回灌用户状态快照**<br/>`frontend/src/genui/iui/IntelligentUiBlock.vue:676–770` | 用户修改卡片控件后将其折叠再展开，`v-if` 销毁并重建渲染树且未传入 `initialState`，导致用户修改丢失。**Phase 04** 接入宿主级 `StateIdentity` 状态快照自动恢复 |
| **`RISK-P2-03`** | **Baseline A 跨消息全局 HTML `id` 属性重名与 `onErrorCaptured` 不自愈**<br/>Baseline A `GenUiNodeRenderer.vue:53–68` | `:id="node.id"` 在多轮对话中产生重复 DOM `id="blk-1:Button:0.0"`（影响无障碍 `aria-labelledby`）；`localError` 捕获单帧异常后无 `watch` 自动复位。**Phase 05** 加消息作用域前缀并支持新版本自动自愈 |
| **`RISK-P2-04`** | **主线遗留 `#143` 历史选型孤立目录**<br/>`experiments/genui-engine-eval/`、`docs/genui-omega/phase-00-5/` | 无运行时危害，但容易误导后续开发者混淆历史废弃实验与当前权威架构规范。**Phase 12** 后统一归档清理 |

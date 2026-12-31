# 01 · 与 OpenAI Intelligent UI 公开架构对齐及认识论归属

本文严格对照 OpenAI 官方技术博文 [How we built Intelligent UI](https://openai.com/index/how-we-built-intelligent-ui/) 的公开架构原则，并逐项标注认识论类别：

- `OFFICIAL_FACT`：OpenAI 官方公开披露的架构事实。
- `ENGINEERING_INFERENCE`：由公开架构约束与计算机科学原理推导出的必然工程性质。
- `PROJECT_DECISION`：本项目（`campus-shopping`）自主制定的具体语法、IR、协议及性能门槛选型（**绝不宣称为 OpenAI 官方内部源码或官方指标**）。
- `UNVERIFIED_HYPOTHESIS`：需待后续阶段（如 Phase 03/07 真实沙箱与真实模型评测）实证的假设。

## 1. 三层架构职责边界对齐

| 架构层次 | OpenAI 公开职责（`OFFICIAL_FACT`） | Phase 02 落地边界与约束 |
| :--- | :--- | :--- |
| **模型生成层** | 模型自然混排文本、受控逻辑与原子组件（类 MDX 模式），针对具体问题现场编写交互算法 | 继承 Phase 01 冻结 `iui-lang/1.0`（Markdown + `:::js` + PascalCase JSX），支持无换行连续流与多块混排（`PROJECT_DECISION`） |
| **服务端增量编译器** | 服务端随流式输入为每条回答增量构建 JavaScript 程序；对未完成 JSX 自动闭合以渐进预览；暂缓未完成可执行代码；提前发现并预取图片等异步资源；经优化将服务端编译 CPU 开销降至个位数百分比 | 由 [`packages/intelligent-ui-compiler`](../../../../packages/intelligent-ui-compiler/src/index.ts) 实现：零服务端 JS 执行、词法感知 LIFO 自动闭合、完整静态语义门控、生成 `iui-program/1.0` 与 `BlockPatchEnvelope` 增量补丁（`OFFICIAL_FACT` + `PROJECT_DECISION`） |
| **客户端隔离 Runtime** | 在受控隔离沙箱中管理程序执行、响应式状态与事件交互，禁止直接访问任意外网/DOM，仅通过受控 Host bridge 通信 | 本阶段**严禁提前实现**，仅输出 [`17-phase-03-runtime-contract.md`](17-phase-03-runtime-contract.md) 与 8 份真实编译产物供 Phase 03 QuickJS-NG WASM 接入 |
| **自定义 Reconciler 与原生渲染器** | 增量协调程序演进，保留用户已修改交互状态（如滑块值）；最终映射至 Web / iOS / Android 平台原生组件 | 本阶段输出平台无关 `BlockPatchEnvelope` 与零 DOM/Vue/React 依赖的非执行型消费者 [`blockPatchConsumer.ts`](../../../../packages/intelligent-ui-compiler/src/consumer/blockPatchConsumer.ts)，生产 Reconciler 与 Vue 3 组件库归属 Phase 04/05 |

## 2. 关键技术决策的认识论归属表

| 决策项 | 认识论标签 | 说明 |
| :--- | :---: | :--- |
| 服务端随流构建 JS 程序、JSX 开始标签到达后临时闭合预览、未完成 JS 暂缓执行、资源提前预取、服务端不重置客户端用户状态 | `OFFICIAL_FACT` | 直接源自 OpenAI 官方博文 *How ChatGPT renders an answer* / *The server-side compiler builds a program for each response* / *The client runtime manages execution, state, and interaction* |
| 流式编译不能在每个新增 token 上重扫或重解析整篇不断增长的历史文档，否则会产生 $\Omega(n^2)$ 甚至 $\Theta(n^3)$ 服务端 CPU 放大 | `ENGINEERING_INFERENCE` | 由流式 token 到达频率与服务端低 CPU 开销目标直接推出，且已被本仓 Phase 00 Baseline A/B 历史故障实证 |
| 状态初始化在流式程序增量追加期间必须满足“同语义状态槽位仅初始化一次”（`INIT_ONCE_PRESERVE_USER_STATE`），只读派生求值需写屏障，事件回调需异常回滚事务 | `ENGINEERING_INFERENCE` | 否则后续分片或第二个 UI 块到达时会覆盖用户已拖动的滑块或留下半更新脏状态 |
| `:::js` 逻辑围栏语法、`state()` / `derived()` / `resource()` 原语、`ProgramManifest`（`iui-program/1.0`）、`BlockPatchEnvelope`（`iui-patch/1.0`）、5 元组 `StateIdentity` 与 FNV-1a 哈希校验 | `PROJECT_DECISION` | 本项目自主设计的语法、IR 与传输协议，不代表 OpenAI 官方内部协议格式 |
| `256KiB` 未闭合大 JSX 根负载（`1KiB` 分片）预热后 `p50 < 60.0ms` 性能验收线 | `PROJECT_DECISION` | 本项目 Phase 00/02 冻结的工程验收口径，非 OpenAI 官方公布耗时数值 |
| `state()/derived()` 响应式原语相较 React `useState` 在真实商用模型上的一次生成成功率优势 | `UNVERIFIED_HYPOTHESIS` | 保持 Phase 01 `HYP-01` 标注，留待 Phase 07 真实模型盲测实证 |

## 3. 历史 Baseline A / B / C 资产审计结论继承

对照 [`../phase-00/12-reuse-rebuild-retire.md`](../phase-00/12-reuse-rebuild-retire.md)：

1. **复用并加固的设计思想**：5 元组状态身份（`conversationId, turnId, instanceId, componentKey, stateNamespace`）与层次化 `(parentScopePath, localKey)` 局部组件寻址。
2. **彻底替换的历史缺陷实现**：
   - 淘汰 Baseline A `scanner.ts` 在未闭合 `<Stack>` 内逐行重复调用 `analyzeJsxFragment` 导致的 $\Theta(N^3/(B\cdot c))$ 退化（64KB 12s 超时）与全量 JSON 重复序列化。
   - 淘汰 Baseline A `measureJsxDepth` 不理解引号/表达式导致 `{a > b}` 误截断标签的粗糙扫描。
   - 淘汰 Baseline B/C Python `SingleStreamInterleavedSplitter` 在 UI 区死等 `\n` 换行符及逐行 `''.join` 历史全串（256KB 1679.31x 放大）的反模式。
   - 淘汰 Baseline B `_OPENUI_ROOT_RE` 将空容器 `Col([])` 误判为可见首帧的粗糙正则。

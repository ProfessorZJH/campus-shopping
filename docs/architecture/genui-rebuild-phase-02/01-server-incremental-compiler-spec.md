# GenUI Ω Rebuild · Phase 02 服务端增量编译器与等价性规范

> **前置基线**：PR `#146`（`codex/genui-rebuild-phase-01`，提交 `3d304cb0`，全 CI 绿灯）  
> **最高优先级架构依据**：Andrew Chen & Ethan Kay, [*How we built Intelligent UI in ChatGPT*](https://openai.com/index/how-we-built-intelligent-ui/)（OpenAI, 2026-12-18）

---

## 1. 与 OpenAI 公开架构对照（严格区分事实与自主设计）

| 能力域 | OpenAI 官方公开事实（2026-12-18） | Phase 02 自主工程实现（**不宣称为 OpenAI 内部实现**） |
|---|---|---|
| **服务端编译职责** | 服务端在 Token 流式抵达期间将混合响应编译为可执行 JS 程序；不向客户端下发原始解析器逻辑 | `genui/server/index.ts`（Node 22 原生 HTTP/SSE）运行 `IncrementalCompilerSession`，**浏览器客户端零 Babel / 零 `marked`**（主包 JS 从 `852 kB` 降至 `57.64 kB`） |
| **流式隐式闭合** | 起始 JSX 标签完成即补齐隐式结束标签，使组件在子节点流式输出时立即可见 | `genui/compiler/scanner.ts` 维护跨分片词法状态、LIFO JSX 自动闭合、未闭合 Markdown 代码围栏补齐、半属性/未闭合字符串/模板字符串/未闭合 JS 延迟安全处理 |
| **跨更新状态保持** | 用户在流式生成期间拖动滑块或点击按钮后，后续更新不能将状态重置 | 继承 Phase 01 五维 `StateIdentity` 与语义 `var:<name>` 状态键，QuickJS 隔离区内跨 `ProgramUpdate` 持久保持状态；Vue Keyed 渲染保留输入框值与 DOM 焦点 |
| **服务端零执行** | 模型代码仅在隔离沙箱执行，服务端仅做编译 | `IncrementalCompilerSession` 仅调用 Babel AST 解析、静态安全校验与代码生成（`/api/health` 明确 `executesModelJs: false`） |
| **差量传输协议** | 官方未公开内部线上传输协议与分块格式 | 本项目自行设计 `BlockDeltaUpdate`（`genui/compiler/delta.ts`），仅传输新增/变更块片段，由客户端零依赖 `BlockDeltaAssembler` 按序拼接 |

---

## 2. 四层“增量”能力诚实边界（严禁混淆）

| 层次 | Phase 02 真实状态 | 实现依据 |
|---|---|---|
| **增量解析（Incremental Parsing）** | **已实现** | `scanIncrementalTail()` 仅扫描 `fullSource.slice(committedOffset)` 脏尾部，已闭合历史块绝不重扫 |
| **增量编译（Incremental Compiling）** | **已实现** | `IncrementalCompilerSession` 按会话隔离缓存已闭合块编译结果，仅对脏尾部/新块执行 Babel AST 转换 |
| **增量传输（Incremental Transport）** | **已实现（SSE 可选模式）** | `BlockDeltaUpdate` 仅下发发生变更的 `blockId` 片段；`large_jsx` 下累计线上传输从 `2.11 MB` 降至 `185 KB`（**-91.2%**） |
| **增量执行（Incremental Execution）** | **未实现（留待后续阶段）** | 客户端 QuickJS-NG 仍对装配后的 `__program` 执行求值（但持久保留 `__state` 与事件绑定，避免重置用户状态） |

---

## 3. 增量与全量编译等价性验证

`genui/tests/incremental-compiler.test.ts` 对同一份 Bake sale 完整源码执行 5 种分片策略并送入真实 QuickJS-NG WASM 核验：

- 一次性输入（`once`）
- 单字符输入（`single_char`）
- 确定性随机分片（`random`）
- 真实模型风格分片（`model_style`）
- 人为切断语法边界（`syntax_boundary_cut`：切在 `<Stack`、`padding={`、`onClick={() => `、`useState(`、`:::`、中文词内）

**结果**：全部 5 种分片模式下，`BlockDeltaAssembler` 装配代码与完整单次编译结果**逐字节一致**，QuickJS 渲染输出树完全等价。另独立验证 UTF-8 单字节切分（3 字节中文 + 4 字节 Emoji）零乱码、零 `\uFFFD`。

---

## 4. 可复现性能基准（Node v22.16.0，实测无伪造）

运行命令：`cd genui && npm run bench`（原始数据：`var/verify/genui-rebuild-phase02/benchmarks.json`）。

| 规模 | 块数 / 字符 / 分片 | 模式 | 总耗时 (ms) | P50 / P95 / P99 (ms) | 累计重解析字符 | 累计传输字节 | 缓存复用率 |
|---|---|---|---|---|---|---|---|
| `short` | 4 / 1,232 / 39 | Phase 01 全量 | 100.72 | 2.191 / 5.026 / 9.699 | 24,944 | 110,716 | 0% |
| `short` | 4 / 1,232 / 39 | Phase 02 增量 + 全量传输 | 21.26 | 0.503 / 1.204 / 3.148 | 5,710 | 112,325 | 88.89% |
| `short` | 4 / 1,232 / 39 | Phase 02 增量 + Delta 传输 | **12.50** | **0.309 / 0.597 / 0.688** | **5,710** | **44,405** | **88.89%** |
| `medium` | 12 / 3,668 / 92 | Phase 01 全量 | 280.83 | 2.585 / 6.523 / 13.816 | 171,108 | 558,154 | 0% |
| `medium` | 12 / 3,668 / 92 | Phase 02 增量 + Delta 传输 | **25.49** | **0.264 / 0.412 / 2.529** | **14,117** | **113,706** | **96.00%** |
| `long` | 24 / 7,412 / 74 | Phase 01 全量 | 323.55 | 4.026 / 8.454 / 14.075 | 276,830 | 819,993 | 0% |
| `long` | 24 / 7,412 / 74 | Phase 02 增量 + Delta 传输 | **30.31** | **0.353 / 0.552 / 2.263** | **18,997** | **112,085** | **97.96%** |
| `large_jsx` | 40 / 12,404 / 120 | Phase 01 全量 | 677.55 | 5.688 / 10.408 / 13.053 | 747,810 | 2,110,093 | 0% |
| `large_jsx` | 40 / 12,404 / 120 | Phase 02 增量 + 全量传输 | 52.20 | 0.369 / 0.752 / 2.233 | 31,789 | 2,111,048 | 98.77% |
| `large_jsx` | 40 / 12,404 / 120 | Phase 02 增量 + Delta 传输 | **52.80** | **0.362 / 0.906 / 2.112** | **31,789** | **185,106** | **98.77%** |

- **并发会话资源释放**：50 个并发 `IncrementalCompilerSession` 创建并编译后全部 `dispose()`，50/50 确认释放（基准进程 RSS `83.23 MB → 193.32 MB` 包含同时加载 4 组完整压测与 50 个会话后尚未触发 GC 的堆高水位）。
- **结论**：随着文档从 `short` 增至 `large_jsx`，Phase 01 全量重编译的累计重解析字符呈 $O(n^2)$ 增长（`24,944 → 747,810`），而 Phase 02 增量编译的每批 P50 恒定维持在 **`0.26–0.37 ms`**，Delta 线上传输减少 **91.2%**。

---

## 5. 已知限制

1. **增量执行留待后续阶段**：客户端 QuickJS-NG 仍重新执行装配后的 `__program` 函数（状态通过 `__state` 保持）。
2. **生产级流式传输治理留待 Phase 05**：当前 Node SSE 服务为单机独立参考服务，尚未接入断线续传、分布式会话路由、背压队列与限流熔断。
3. **浏览器主包零 Babel，服务端使用 Babel 8**：当前服务端吞吐满足单机实时流式需求；更高并发下的 SWC / Rust 编译器加速与 Worker 池化分别评估于后续阶段。
4. **未接入商城主站与真实 LLM**：按阶段边界，Phase 02 保持独立于 `campus-shopping` Java/Vue 业务；因当前环境未注入授权 API Key，真实模型流式评测标记为 `NOT_RUN`。

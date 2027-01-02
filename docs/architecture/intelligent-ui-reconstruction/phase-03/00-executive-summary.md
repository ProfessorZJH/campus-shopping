# Phase 03 执行摘要 — 隔离 JavaScript Runtime（QuickJS-NG WASM）

## 1. 阶段交付结论

Phase 03（`Isolated JavaScript Runtime`）已完成独立客户端隔离运行时包 `@campus-shopping/intelligent-ui-runtime`、零业务逻辑真实浏览器验收宿主、Playwright + Chromium 端到端行为与性能验证套件、安全边界与故障注入测试、20 项反作弊变异测试以及完整架构证据链交付。

- **阶段授权与基线**：基于已通过外部独立技术审查的 Phase 02 冻结提交 `68afa008b9c7bbf9ad79dde192e16e5e5e0ca6e3`（PR `#174`）创建 stacked 分支 `feat/intelligent-ui-reconstruction-phase-03-isolated-runtime`。
- **对应长期架构能力**：
  - `IUI-ARCH-005`（客户端隔离 JavaScript Runtime）：`NOT_STARTED` -> **`IMPLEMENTED`**（待 Phase 06/09/11/12 正式商城切流与红队压测闭环后升级 `VERIFIED`）。
  - `IUI-ARCH-002`（模型自主编写受控交互程序）：保持 **`PARTIAL`**（Phase 01 语言规范 + Phase 02 增量编译器 + Phase 03 QuickJS-NG WASM 隔离执行与 `C01`–`C04`/`H03`/`F04` 真实浏览器验收已完成；Phase 07 真实商用模型生成评测待执行）。
  - `IUI-ARCH-014`（局部异常恢复与真实诊断）：保持 **`PARTIAL`**（Phase 03 已通过 `HealthyRuntimeCheckpoint` 彻底根治 Baseline A 的 `F04` 超时僵尸 UI 缺陷；Phase 09 Java `AiEnginePort` 诊断透传与 Phase 11 弱网压测待执行）。
- **正式商城生产隔离红线**：`frontend/`、`ai-service/`、`campus-shopping-*` 生产代码保持 **0 改动**，未替换默认 OpenUI 引擎，未删除 React 兼容路径，未触碰任何数据库或真实交易写接口。

---

## 2. 认知归因分层声明

- **`[OPENAI_PUBLIC_FACT]`**：OpenAI 在 *How we built Intelligent UI* 中公开披露的核心架构方向包括：模型自由穿插生成 Markdown、JSX 与受控 JavaScript；服务端编译器增量编译输出部分程序；客户端在隔离运行时中执行模型生成程序并维护交互状态；模型代码仅能通过受限 Host bridge 与外界通信；运行时向渲染层输出安全结构化 UI 描述，由平台原生组件渲染；用户已发生的交互状态不因后续流式生成而丢失。
- **`[ENGINEERING_INFERENCE]`**：为防止不可信模型脚本阻塞主线程、耗尽内存、越权访问网络/存储或因单次异常摧毁整条会话消息，客户端隔离运行时必须在独立线程内的真实字节码沙箱中执行，配套只读写屏障、两阶段原子事件事务、单调版本异步资源绑定以及仅在提交成功后推进的可恢复健康检查点。
- **`[PROJECT_DECISION]`**：本仓库自主选型采用 `Browser Runtime Host -> Dedicated Web Worker -> QuickJS-NG 0.12.1 WASM`（`@jitl/quickjs-ng-wasmfile-release-sync@0.32.0` + `quickjs-emscripten-core@0.32.0`，本地同源交付 `528,551` B WASM 二进制）、5 元组 `StateIdentity` 状态槽隔离协议、冻结资源配额（QuickJS VM Heap `<= 16 MiB`、JS 调用栈 `<= 512 KiB`［WASM 影子栈实配 `256 KiB`］、单次 CPU 时间片 `<= 150 ms`、普通可恢复事务故障回滚 `< 15 ms`、最大 UI 树深 `<= 18`）以及 Phase 05 目标原生 Vue 3 组件体系。

---

## 3. 核心架构闭环与关键交付物

```mermaid
flowchart LR
  P02["Phase 02 Incremental Compiler (BlockPatchEnvelope / ProgramManifest)"] --> Host["BrowserRuntimeHost (Main Thread Watchdog & Host Bridge)"]
  Host <-->|"Structured Clone RPC"| Worker["Dedicated Web Worker (Post-Boot Self-Locked)"]
  Worker --> QJS["QuickJS-NG 0.12.1 WASM (<=16MiB Heap / <=256KiB Stack / <=150ms Slice)"]
  QJS --> ABI["iui-runtime-abi/1.0 Positional 3-Arg Coordinator"]
  ABI --> Tx["CoW 2PC Event Transaction + Topological Derived + Recursive Read-Only Proxy"]
  Tx --> Out["Platform-Agnostic SafeRuntimeEvaluationOutput (iui-runtime-output/1.0)"]
```

| 交付域 | 仓库相对路径 | 核心验证结果 |
| :--- | :--- | :--- |
| 客户端隔离 Runtime 源码 | `packages/intelligent-ui-runtime/src/` | 零 DOM / 零 Vue / 零 React / 零客户端混合文本重解析；主线程与 Worker 宿主 V8 执行模型代码次数 = `0` |
| Phase 02 阻塞性嵌套 JSX 事件作用域最小兼容修复 | `packages/intelligent-ui-compiler/src/codegen/programGenerator.ts` 及 [05b-phase-02-codegen-defect-reproduction.md](./05b-phase-02-codegen-defect-reproduction.md) | 修复 `.map()` 嵌套 JSX 事件回调漏解构外层辅助函数缺陷；编译器 `27/27` 单测与 Phase 02 全量门禁复验通过 |
| 8 份 Phase 02 交接样本与 20 项通用性 + 1,000 步差分测试 | `packages/intelligent-ui-runtime/tests/runtimeCoreAndGenerality.test.ts` | `8/8` 交接样本真实加载 + 19B 流式补丁与清单 100% 等价；`20/20` 状态保护与屏障测试通过；`seed=20270102` 1,000 步演化 0 偏差 |
| 安全边界与故障注入矩阵 | `scripts/intelligent-ui-reconstruction/phase-03/src/run_security_and_fault_injection.mjs` | `16/16` 越权全局/动态代码生成/原型污染/目录改价/深层只读屏障/跨会话看门狗隔离测试通过，`0` 越权副作用 |
| 50 项反作弊独立行为判分变异套件（原有 20 + R1 15 + R2 15） | `scripts/intelligent-ui-reconstruction/phase-03/src/run_mutation_suite.mjs`, `run_r1_mutation_suite.mjs` & `run_r2_mutation_suite.mjs` | 生产运行时与恢复/回滚校验器基线 `100%` 通过；`50/50` 规定错误变异全部被无名称探针识别击杀（`100%` 击杀率） |
| 真实 Chromium 浏览器交互验收（`C01`–`C04`, `H03`, `F04` + 流中 314 补丁 + R1 40 项 + R2 45 项与 1,000 步故障重启差分） | `scripts/intelligent-ui-reconstruction/phase-03/src/run_playwright_browser_acceptance.mjs`, `run_r1_closure_and_lifecycle_suite.mjs` & `run_r2_capture_and_recovery_suite.mjs` | `Chromium 148.0.7778.96` 全部真实通过；R2 `30/30` 捕获绑定 + `15/15` Chromium Worker 闭包行为恢复 + `1000/1000` 步穿插 132 故障与 8 次强杀重启零偏差；留存 `10` 张交互前后截图 |
| 解耦 Chromium + Worker + QuickJS-NG WASM 性能、8 阶段恢复拆解与 100 周期句柄基准 | `scripts/intelligent-ui-reconstruction/phase-03/src/run_browser_performance_benchmark.mjs` | 严格零补零校验：异常回滚 `P50 = 0.1 ms, Max = 0.3 ms < 15 ms`；CPU 超时回滚 `P50 = 0.2 ms, Max = 0.3 ms < 15 ms`；Watchdog 灾难恢复 8 阶段拆解（`P50 = 334.4 ms`）；100 周期后 `liveHandleCount = 0` |
| 一键离线复现入口 | `scripts/intelligent-ui-reconstruction/phase-03/verify_all.py` | 12 步全量串联编译器回归、Runtime 50 变异、Chromium 验收、R1/R2 套件、Chromium 性能基准与仓库发布门禁 |

---

## 4. 文档索引（`docs/architecture/intelligent-ui-reconstruction/phase-03/`）

1. [01-openai-runtime-alignment.md](./01-openai-runtime-alignment.md) — OpenAI Intelligent UI 公开架构对齐与认知分层
2. [02-runtime-architecture-adr.md](./02-runtime-architecture-adr.md) — 客户端隔离运行时总体架构 ADR
3. [03-quickjs-ng-wasm-selection.md](./03-quickjs-ng-wasm-selection.md) — QuickJS-NG WASM 引擎选型、双栈几何与历史 Baseline A 审计
4. [04-worker-lifecycle-and-protocol.md](./04-worker-lifecycle-and-protocol.md) — Dedicated Worker 两阶段自锁生命周期与结构化 RPC 协议
5. [05-runtime-abi-conformance.md](./05-runtime-abi-conformance.md) — `iui-runtime-abi/1.0` 权威契约一致性（附 [05b 嵌套事件作用域修复说明](./05b-phase-02-codegen-defect-reproduction.md)）
6. [06-incremental-program-loading.md](./06-incremental-program-loading.md) — 真增量片段注册、幂等/冲突检验与依赖门控
7. [07-state-and-reactivity.md](./07-state-and-reactivity.md) — 5 元组 `StateIdentity`、单次初始化、局部拓扑 Derived 与递归只读屏障
8. [08-event-transactions.md](./08-event-transactions.md) — 连续合并 vs 离散屏障因果队列与两阶段 CoW 原子事件事务
9. [09-host-bridge-security.md](./09-host-bridge-security.md) — 沙箱安全边界、三能力白名单与交易权威保护
10. [10-resource-binding.md](./10-resource-binding.md) — 异步资源单调版本绑定与只读商品快照隔离
11. [11-runtime-validation.md](./11-runtime-validation.md) — 运行期动态属性/深度验证、结构化输出与脱敏源码诊断
12. [12-quotas-and-watchdog.md](./12-quotas-and-watchdog.md) — CPU/内存/调用栈硬配额、四层内存口径与外部独立看门狗
13. [13-checkpoint-and-recovery.md](./13-checkpoint-and-recovery.md) — 健康检查点、`< 15 ms` 故障回滚与 `F04` 僵尸 UI 根治
14. [14-handle-lifecycle-and-memory.md](./14-handle-lifecycle-and-memory.md) — `HandleScope` 确定性句柄释放与 100 周期零泄漏基线
15. [15-browser-behavior-evidence.md](./15-browser-behavior-evidence.md) — 真实 Chromium 浏览器核心用例（`C01`–`C04`, `H03`, `F04`）交互证据
16. [16-fault-injection-and-mutation.md](./16-fault-injection-and-mutation.md) — 安全故障注入与 20 项反作弊变异测试报告
17. [17-performance-report.md](./17-performance-report.md) — Chromium + Dedicated Worker + QuickJS-NG WASM 实测性能报告
18. [18-phase-04-reconciler-contract.md](./18-phase-04-reconciler-contract.md) — Phase 04 自定义 Reconciler 演进交接契约
19. [19-known-limitations.md](./19-known-limitations.md) — 已知限制与后续阶段边界
20. [20-validation-report.md](./20-validation-report.md) — Phase 03 放行硬性标准（A–F）逐项核验总报告
21. [21-independent-review-r1-closure.md](./21-independent-review-r1-closure.md) — 外部独立审查 R1 闭环技术报告（`P1-01` 事务化闭包 / `P1-02` 会话墓碑生命周期 / `P2-01` 严格回滚采样）
22. [22-independent-review-r2-closure.md](./22-independent-review-r2-closure.md) — 外部独立审查 R2 闭环技术报告（`P1-03` 捕获参数事务回滚 / `P1-04` Worker 检查点闭包行为恢复 / 8 阶段恢复分布 / 累计 `50/50` 变异）

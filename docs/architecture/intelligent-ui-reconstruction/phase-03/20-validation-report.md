# 20 — Phase 03 最终放行硬性标准核验报告（Gates A – F）

## 1. 放行总判定

| 门禁分组 | 硬性标准范围 | 实测结论 | 关键证据定位 |
| :---: | :--- | :---: | :--- |
| **Gate A** | 编译器交接（8 样本真实加载、ABI 一致、增量==清单、零客户端重解析） | **PASS** | `packages/intelligent-ui-runtime/tests/runtimeCoreAndGenerality.test.ts` (Subtest 1) |
| **Gate B** | 隔离执行（真实浏览器 Worker、真实 QuickJS-NG WASM、0 宿主执行、受限能力阻断） | **PASS** | [browser-behavior-report.json](../../../../scripts/intelligent-ui-reconstruction/phase-03/results/browser-behavior-report.json), [security-and-fault-injection-report.json](../../../../scripts/intelligent-ui-reconstruction/phase-03/results/security-and-fault-injection-report.json) |
| **Gate C** | 状态与交互（`C01`–`C04`, `H03`, `F04` 全过、单次初始化、零串用、零部分提交、1,000 步差分） | **PASS** | [15-browser-behavior-evidence.md](./15-browser-behavior-evidence.md), `runtimeCoreAndGenerality.test.ts` (Subtests 2 & 3) |
| **Gate D** | 资源与恢复（`<=16MiB`、`<=512KiB`、`<=150ms`、回滚 `<15ms`、无僵尸 UI、句柄零持续泄漏） | **PASS** | [17-performance-report.md](./17-performance-report.md), `runtimeCoreAndGenerality.test.ts` (Subtest 4) |
| **Gate E** | 测试可信度（`50/50` 变异击杀［原有 20 + R1 15 + R2 15］、真实程序执行、严格回滚采样零补零、完整留证） | **PASS** | [mutation-report.json](../../../../scripts/intelligent-ui-reconstruction/phase-03/results/mutation-report.json), [r1-mutation-report.json](../../../../scripts/intelligent-ui-reconstruction/phase-03/results/r1-mutation-report.json), [r2-mutation-report.json](../../../../scripts/intelligent-ui-reconstruction/phase-03/results/r2-mutation-report.json), [22-independent-review-r2-closure.md](./22-independent-review-r2-closure.md) |
| **Gate F** | 历史回归（Phase 01/02 冻结契约兼容、Phase 02 生产微修后全量门禁复验、正式商城引擎零改动） | **PASS** | `scripts/intelligent-ui-reconstruction/phase-02/verify_all.py`, `scripts/intelligent-ui-reconstruction/phase-03/verify_all.py` |

- **当前验证层级声明**：`coded / build / unit / integration / e2e (real Playwright Chromium + Dedicated Web Worker + QuickJS-NG 0.12.1 WASM)` 通过；`live`（真实商用大模型在线生成与正式商城 Java/MySQL 切流）按 13 阶段路线图严格留待 Phase 06–09，本阶段 `not verified (out of Phase 03 scope by charter)`。

---

## 2. 逐项硬性标准核对明细

### A. 编译器交接（Gate A）

1. **全部 8 份 Phase 02 交接样本真实加载**：`01-simple-counter` 至 `08-local-failure-recovery` 在 QuickJS-NG WASM 内全部真实加载求值（`08` 中非法子树局部隔离，健康区域正常求值交互）。
2. **运行时 ABI 契约通过**：严格校验 `manifestVersion = iui-program/1.0`、`abiVersion = iui-runtime-abi/1.0`、`protocolIdentifier = iui-lang/1.0`、`languageVersion = 1.0.0`，完整实现 `runtime-abi.json` 全部 15 项接口与位置三参注入 `(runtime_bridge, doc_scope, block_scope)`。
3. **增量补丁与完整清单语义一致**：对全部健康交接样本以 `19` 字节细粒度流式回放 `BlockPatchEnvelope` 所得最终 `SafeRuntimeEvaluationOutput` 与直接加载 `ProgramManifest` 100% 深度一致。
4. **零客户端原始混合语言重解析**：`packages/intelligent-ui-runtime` 不包含任何 Markdown/JSX/JS 混合源码解析器，仅消费结构化 `BlockPatchEnvelope` 与 `ProgramManifest`。

### B. 隔离执行（Gate B）

1. **真实浏览器 Worker 与真实 QuickJS-NG WASM**：Chromium 网络层实测加载同源 `/dist/browser/emscripten-module.wasm`（`HTTP 200`, `528,551` B），C 引擎自检横幅 `QuickJS-ng memory usage -- 0.12.1 version, 32-bit, Little Endian, malloc limit: 16777216`。
2. **宿主直接执行模型代码次数为 0**：源码与测试零宿主 `eval`、零 `new Function`、零动态 `<script>`、零 `node:vm`；`hostRealmModelCodeExecutions === 0`。
3. **受限能力访问测试全部符合预期**：Worker 启动后执行 `lockDownWorkerGlobals()` 物理封锁网络/存储 API，QuickJS Realm 内 21 项宿主全局、`eval`/`Function`/动态 `import()`、原型链篡改与目录改价全部实测拦截（`16/16` 通过）。

### C. 状态与交互（Gate C）

1. **六个核心用例全部真实通过**：`C01`、`C02`、`C03`、`C04`、`H03`、`F04` 在真实 Chromium 浏览器内通过多步交互序列与独立 Oracle 中间态/终态核验。
2. **一次性初始化真实生效**：浏览器实测流中将滑块改至 `7` 后继续到达 `314` 个增量补丁（及 Node 侧 `105` 个增量补丁测试），状态恒为 `7`，`stateInitializerCallCount === 1`。
3. **作用域零串用 & 事务零部分提交**：跨租户/跨会话/跨消息/跨 Block 同名变量严格隔离；单事件修改 3 个状态与嵌套数组后抛错 100% 原子回滚，回滚草稿意图 `0` 泄漏。
4. **1,000 步状态演化差分通过**：固定随机种子 `seed = 20270102` 执行 1,000 步随机滑块/锁定/撤销/重做/注入故障序列，每步状态与派生校验和与独立参考状态机 0 偏差。

### D. 资源与恢复（Gate D）

1. **硬配额真实生效**：QuickJS VM 内存上限 `16 MiB`（`16,777,216` B）、JS 调用栈 `<= 512 KiB`（WASM 影子栈实配 `256 KiB`）、单次 CPU 时间片 `150 ms` 均在 VM C 层实际生效并触发对应 `IUI-RT-MEM-009` / `IUI-RT-STACK-010` / `IUI-RT-CPU-008` 分类诊断。
2. **健康事务故障回滚 `< 15 ms`**：Chromium R2 严格回执校验实测普通异常回滚 `P50 = 0.1 ms, Max = 0.3 ms < 15 ms`（`failureCount = 0`）；`150 ms` CPU 超时中断后回滚 `P50 = 0.2 ms, Max = 0.3 ms < 15 ms`（`failureCount = 0`；用户感知总耗时 `P50 = 152.3 ms` 与外部 Watchdog 灾难恢复 8 阶段拆解 `P50 = 334.4 ms` 均独立分栏报告，且普通闭包对象/数组/`let` 与函数捕获参数单元格同步原子回滚）。
3. **无永久僵尸 UI、恢复后闭包函数可调用、已销毁会话不可跨重启复活 & 长期句柄零持续泄漏**：超时后同卡健康按钮与后续流式追加新卡立即继续交互；Worker 强杀重启后工厂闭包函数完整恢复可调用行为与捕获环境（零 `not a function`）；已销毁 `sessionId` 在连续 3 次 Worker 强杀重启后仍被双端拒绝复活（`IUI-RT-WORKER-012`）；50 轮 Node 故障循环与 100 轮 Chromium 生命周期循环后 `liveVmCount = 0`、`liveContextCount = 0`、`liveHandleCount = 0`，活跃 VM 堆稳定于 `349,482` B。

### E. 测试可信度（Gate E）

1. **50 / 50 变异 100% 识别**：原有 20 项、R1 新增 15 项与 R2 新增 15 项（覆盖数字/对象捕获参数回滚、工厂闭包恢复、多实例隔离、共享引用保持、零重复事件回放、零失败草稿泄漏与恢复后真实交互校验器）全部被不读取变异名/文件名的独立行为判分器击杀。
2. **性能与功能测试解耦**：功能验收（`run_playwright_browser_acceptance.mjs`）与性能基准（`run_browser_performance_benchmark.mjs`）完全独立运行，保留全部原始 JSON/CSV 数据与 10 张 PNG 截图。

### F. 历史回归（Gate F）

1. **Phase 02 最小兼容修复与全量编译器门禁复验**：针对 Phase 02 代码生成器在 `.map()` 嵌套 JSX 事件回调中漏解构外层辅助函数的真实阻塞缺陷，已提交独立复现文档 [05b-phase-02-codegen-defect-reproduction.md](./05b-phase-02-codegen-defect-reproduction.md) 与最小词法自由标识符收集修复，并重新运行完整 `scripts/intelligent-ui-reconstruction/phase-02/verify_all.py`（含 Phase 01 冻结回归、95,319 前缀、630/630 清单一致性、38,658 帧差分与五轮独立进程性能门禁）。
2. **正式商城默认引擎零改动**：`frontend/`、`ai-service/`、`campus-shopping-*` 无任何文件变更。

---

## 3. 一键复现命令清单

```bash
# 1. Phase 03 全量一键门禁（含编译器构建单测、Runtime 全套单测、安全注入、20 变异、Chromium 浏览器验收、Chromium 性能基准、能力矩阵与仓库发布门禁）
python -X utf8 scripts/intelligent-ui-reconstruction/phase-03/verify_all.py

# 2. 单独运行 Runtime 包构建与 Node 测试门禁
npm --prefix packages/intelligent-ui-runtime test

# 3. 单独运行真实 Chromium 浏览器交互验收
node scripts/intelligent-ui-reconstruction/phase-03/src/run_playwright_browser_acceptance.mjs

# 4. 单独运行解耦 Chromium + Worker + QuickJS-NG WASM 性能基准
node scripts/intelligent-ui-reconstruction/phase-03/src/run_browser_performance_benchmark.mjs

# 5. 单独重跑完整 Phase 02 编译器回归门禁
python -X utf8 scripts/intelligent-ui-reconstruction/phase-02/verify_all.py
```

# 18 · 尚未实现的能力与真实工程限制说明

遵循诚实证据红线，明确列出 Phase 02 的职责边界、未实现能力及已知工程权衡：

## 1. 按 13 阶段路线尚未实现的后续阶段能力

1. **未实现客户端隔离 JavaScript 执行沙箱（归属 Phase 03 `IUI-ARCH-005`）**：
   - 本阶段仅在服务端通过非执行型 `acorn` ES2022 语法解析、静态语义分析和 `BlockPatchConsumer` 结构回放验证生成程序完整合法。
   - **本阶段不宣称 `EX03`–`EX06` 等模型算法已在运行时内执行并通过多输入交互行为验证**（算法真实运行、16MB 内存上限、150ms CPU 时间片中断及异常回滚由 Phase 03 验证）。
2. **未实现生产自定义增量 Reconciler 与 Vue 3 原子组件渲染器（归属 Phase 04 `IUI-ARCH-006/007` 与 Phase 05 `IUI-ARCH-009`）**：
   - 本阶段 `BlockPatchConsumer` 为平台无关纯数据结构回放器，未绑定真实 DOM、焦点保持或视觉像素样式。
3. **未验证真实浏览器像素绘制与真实用户流中交互首帧（归属 Phase 05/06 `IUI-ARCH-004/008`）**：
   - `FirstFrameTracker` 中的 `FIRST_BROWSER_PAINT` 与 `FIRST_SUCCESSFUL_USER_INTERACTION` 在本阶段所有报告中均诚实保持 `reached: false`（`REQUIRES_BROWSER_AND_RUNTIME`）。
4. **未发起真实外部异步资源调度与未接入正式商城流量（归属 Phase 06/08/09）**：
   - `resourcePrefetchDelta` 仅产出结构化预取计划，不访问数据库或图片存储；正式商城 `ai-service`、`Guide.vue` 与 Java 交易链路保持 100% 未修改。
5. **未实现跨进程持久化断线续传与 `Last-Event-ID` 分布式存储回放（归属 Phase 11 `IUI-ARCH-014`）**：
   - 本地 `loopbackServer.ts` 仅用于单进程内存会话回环与 TCP/SSE 字节计量验证。

## 2. 当前编译器已知工程限制与权衡

1. **极端 `1B` 无合并逐字节推送的信封头开销**：
   - 当 `minCoalesceBytes = 0`（默认零延迟）且上游以 `1 byte` 粒度连续调用 `65,536` 次 `pushBytes` 时，每次推送均封装并哈希一个约 `310 B` 头部的独立 `BlockPatchEnvelope`（`64KiB 1B` 7 轮实测 `p50 = 10.23s`，信封 JSON 累计 `179.53 MiB`）。
   - **工程缓解**：`CompilerSessionConfig` 已内置有界 `minCoalesceBytes`（如 `64 B`）机制——在回环实测中将 `1,232` 次 `1B` 推送有界收敛至 `62` 个信封，且对组件闭合、程序提交、资源预取和错误保持零延迟即时冲刷。后续 Phase 06 Python `ai-service` 接入时应默认开启 `minCoalesceBytes = 64`。
2. **高密度多字节 UTF-8 + 超长单块 JS 的 GC 尾部抖动**：
   - 在 `256KiB` 主基准 35 轮连续测量中，`p50 = 37.89ms`，但最后数轮因累计分配触发 V8 Major GC 导致 `p95 = 252.29ms`；在 `256KiB` 纯 CJK+Emoji 混合流（`Workload G`）与 `256KiB` 10 块满载 JS 函数（`Workload F`，含双次 Acorn 解析）下 `p50` 分别为 `1047.15ms` 与 `716.23ms`。在线上单条 AI 导购回答典型规模（`2KiB`–`32KiB`）下耗时稳定在 `1ms`–`40ms` 区间；Phase 11 压测阶段可进一步将 `IncrementalUtf8Decoder` 字符串切片缓冲池化以降低 `256KiB` CJK 字符串构造开销。
3. **静态别名分析的保守性边界**：
   - 继承自 Phase 01 R2 的状态来源分析对超出静态可判定深度的动态计算属性名（如 `obj[dynamicKey].value++`）采取保守拒绝/运行时只读屏障兜底策略，Phase 03 Runtime 必须强制开启 `withReadOnlyBarrier` 动态写屏障形成纵深防御。

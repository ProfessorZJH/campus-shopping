# Intelligent UI 长期架构能力追踪矩阵（`IUI-ARCH-001` – `IUI-ARCH-016`）

> **权威机器可读源**：[CAPABILITY-MATRIX.json](CAPABILITY-MATRIX.json)（`schemaVersion: iui-capability-matrix/2.0`，R1 独立审查整改版）
> **可执行一致性与 13 阶段治理门禁**：`python scripts/intelligent-ui-reconstruction/phase-00/verify_capability_matrix.py`
> **状态枚举约束**：仅允许 `NOT_STARTED` | `PARTIAL` | `IMPLEMENTED` | `VERIFIED` | `BLOCKED` | `FAILED` | `UNKNOWN`。严禁将架构设计、代码存在或未经复验的 v1 结论冒充为 `VERIFIED`。

---

## 1. 不可压缩的 13 阶段正式治理路线（R1-08 强制恢复）

`Phase 00` 架构冻结与历史审计 → `Phase 01` Markdown + JSX + JavaScript 混合回答语言规范 → `Phase 02` 服务端增量编译器 → `Phase 03` 隔离 JavaScript Runtime → `Phase 04` 自定义 Reconciler 与状态保持 → `Phase 05` 原子组件与视觉设计系统（**严禁本阶段切流或删除 OpenUI/React**） → `Phase 06` 端到端流式生成与提前交互 → `Phase 07` OpenAI 真实模型生成验证 → `Phase 08` 动态工具与隔离 HTML 扩展 → `Phase 09` 正式校园业务集成 → `Phase 10` 模型界面决策与视觉质量 → `Phase 11` 性能、安全、弱网及故障恢复 → `Phase 12` 综合独立验收和最终对标（完整路线见 [14-phase-roadmap.md](phase-00/14-phase-roadmap.md)）。

---

## 2. 当前能力状态总表（Phase 04 更新：`IUI-ARCH-007` 升级为 `IMPLEMENTED`，`IUI-ARCH-006` 升级为 `PARTIAL`［核心层次身份、四层状态仲裁与 Vue 3 流至终态零重挂载已验证，正式 `Guide.vue` 生产切流留待 Phase 06］，同步冻结 `IUI-ARCH-012` 平台无关 `iui-ui-patch/1.0` 协议侧，线上默认生产引擎零改动）

| 能力 ID | 核心架构能力 | 依据类别 | 当前状态（含 Phase 01–04 进展） | Baseline A (`e8d8f772`) 实测 | Baseline B (`780e390a`) 实测 | Baseline C (`db568d0a`) 实测 | 目标解决阶段（13 阶段） |
| :--- | :--- | :---: | :---: | :--- | :--- | :--- | :---: |
| **`IUI-ARCH-001`** | Markdown/JSX/JavaScript 混合自由穿插回答 | `Cat-A + Cat-B` | `PARTIAL` *(Phase 01 语言规范 `iui-lang/1.0` 已冻结并离线验证；生产编译器与线上多块实现待 Phase 02/06)* | Python 截断为单块 (`B01-B04` FAIL) | 单块 OpenUI DSL (`B01-B04` FAIL) | 单块 OpenUI DSL (`B01-B04` FAIL) | Phase 01 (Spec) / Phase 02 / Phase 06 |
| **`IUI-ARCH-002`** | 模型自主编写受控交互程序 | `Cat-A` | `PARTIAL` *(Phase 01 受控 ES2022 子集已冻结 + Phase 02 增量代码生成已实现 + Phase 03 QuickJS-NG 0.12.1 WASM 隔离执行已在真实 Chromium 148 通过 `C01-C04/H03/F04` 独立 Oracle 与 1,000 步随机差分验证；Phase 07 真实商用模型在线生成率待实测)* | QuickJS 通过真实 3 滑块 `C01` 及 `C02-C04/H03` | 4 固定微工具（当前实现不可用） | L1 通过 `C02/C04/H03`；3 滑块 `C01` 和破坏为 `230`、`C03` 不可用 | Phase 01 (Spec) / Phase 03 / Phase 07 |
| **`IUI-ARCH-003`** | 服务端真增量编译（无换行阻塞、亚二次方） | `Cat-A + Cat-B` | `IMPLEMENTED` *(Phase 02 生产级增量编译器核心与本地 HTTP/SSE/TCP 回环服务已实现并通过 R1/R2/R3/R4 四轮整改：`CompileDelta` 直接交付单遍编码的 `serializedEnvelope { json, utf8Bytes }` 且 `LoopbackServer` 零二次 `JSON.stringify`，`256KiB` 连续五轮独立进程 `WIRE_READY_COMPILE` 总体 `p50=24.39ms < 60ms`（`0/175 >= 60ms`）、`CORE_COMPILE` 总体 `p50=21.59ms`、严格报告校验器 `29/29` 反向测试通过、单长 Text 物化 `1.9999x <= 4.0x`、12 示例×两组五分片与 126 语料×五分片 JSON 回放 `AST` + `ProgramManifest` 0 差异、`iui-runtime-abi/1.0` 一致、16/16 R2 语义变异击杀；正式商城默认流量未切换，待 Phase 06/09/11 压测后升级 `VERIFIED`)* | 活跃根块实证 $\Theta(N^3/(B\cdot c))$（64KB 触及 12s 安全中止） | Python `\n` 阻塞 + $O(N^2)$ `1679x` 拼接 | 同 B（流式仍为 $O(N^2)$） | Phase 02 / Phase 11 |
| **`IUI-ARCH-004`** | 不完整语法渐进式展示与真实首帧判定 | `Cat-A` | `PARTIAL` *(Phase 02 已实现词法感知 LIFO 安全自动闭合与编译期 4 阶段首帧候选判定；真实浏览器绘制 `FIRST_BROWSER_PAINT` 与用户交互首帧待 Phase 05/06 验证)* | JSX 自动闭合可用，`>` 深度扫描有瑕疵 | `P00-03` 首帧三重误判 + 多行终帧截断 | 修复多行截断，`P00-03` 三重误判仍在 | Phase 02 (服务端候选) / Phase 05 / Phase 06 |
| **`IUI-ARCH-005`** | 客户端隔离 JavaScript Runtime | `Cat-A + Cat-B` | `IMPLEMENTED` *(Phase 03 已交付 `packages/intelligent-ui-runtime`：真实 Chromium Dedicated Web Worker + 本地同源 QuickJS-NG 0.12.1 WASM `528,551B` + 启动后 `lockDownWorkerGlobals()` 封锁网络/存储 + `<=16MiB` 堆/`<=512KiB` 栈/`<=150ms` 时间片 + 外部独立 Watchdog + 15 项 `iui-runtime-abi/1.0` + 递归只读屏障 + CoW 原子事件事务 + `<15ms` 检查点回滚（实测 `Max<=0.5ms`）+ 100 周期 `liveHandleCount=0` + `16/16` 安全注入 + `20/20` 变异击杀；正式商城未切流，待 Phase 06/09/11/12 闭环后升级 `VERIFIED`)* | QuickJS WASM Worker（超时永久墓碑化） | 无 JS VM（主线程 React 求值 DSL） | 无 JS VM；Sample `#67`（250 层 `Box`）触及 20s `BROWSER_TIMEOUT` | Phase 03 / Phase 11 |
| **`IUI-ARCH-006`** | 层次化组件身份与跨生命周期状态保持 | `Cat-A` | `PARTIAL` *(Phase 04 已交付五域严格隔离的层次化 `ScopedNodeId`、动态 `text`/`fragment` 父作用域碰撞修复、Tier A/B/C/D 四层状态仲裁器与 `MessageIdentityCoordinator`，在真实 Chromium 148 + `vue@3.5.45` 跑通 `B01-B30`［含 `D01-D04/H04/P00-05`，`turnUnmounts=0, blockUnmounts=0`，滑块 `165` 与焦点选区完整保持］；按 Gate O 约束线上默认 `Guide.vue` 未提前切流，待 Phase 06 生产接线后闭环)* | L1 局部组件隔离通过 (`D01-D04` PASS) | 正式 `Guide.vue` `done` 实测重挂载清零 (`165->100`) + `D04` 同 SKU 死循环 | 正式 `Guide.vue` `done` 实测重挂载清零 (`165->100`)；`D04` `$qA/$qB` 隔离 | Phase 04 (核心已验证) / Phase 06 |
| **`IUI-ARCH-007`** | 自定义 Reconciler 与 $O(k)$ 局部更新 | `Cat-A` | `IMPLEMENTED` *(Phase 04 已交付无头零 DOM/Vue/React 依赖的 `packages/intelligent-ui-reconciler`：`Map<ScopedNodeId, NodeEntry>` $O(1)$ 索引、13 操作语义、双端 + $O(k \log k)$ LIS 最少移动重排［`5,913` 全排列穷举 0 偏差］、`12,250` 步独立差分、`30/30` 错误变体击杀、5 轮性能［`1,024` 单叶 `P95=0.9748ms<=8ms`、`4,096` 逆序 `P95=33.7087ms<=50ms`、LongTask=`0`］及 100 轮生命周期 0 逻辑残留；待 Phase 06/09/12 全链路验收后升级 `VERIFIED`)* | CoW 树补丁（但 `findNodePath` $O(kN)$） | React `key={i}` 重排错位 + Context 全树重绘 | 解耦 60fps 桥接，但 `key={i}` 仍在 | Phase 04 |
| **`IUI-ARCH-008`** | 流式提前交互与异步事件因果一致性 | `Cat-A + Cat-B` | `FAILED` | 正式宿主漏接 `MessageCausalQueue`；L3 无重挂载 `D01` 可提前交互 | 流中 `Button` 禁用 (`H04` FAIL) + 正式 `Guide.vue` `done` 清零 | 同 B（`H04` 禁用 + 正式 `Guide.vue` `done` 清零） | Phase 06 |
| **`IUI-ARCH-009`** | 零属性默认值原子组件设计系统（Vue 3 原生） | `Cat-A` | `PARTIAL` | 34 个原生 Vue 3 组件（0px 溢出） | 收缩为 4 个胖微工具（React 19 双栈） | 50+2 原子组件（0px 溢出，仍绑 React 19） | Phase 05 |
| **`IUI-ARCH-010`** | 异步资源提前调度与因果回填 | `Cat-A` | `NOT_STARTED` | 仅协议占位，未实现服务端预取回填 | 仅同步读取锁定快照图片 | 同 B（无流中异步资源提前调度） | Phase 08 |
| **`IUI-ARCH-011`** | 受控隔离 HTML 特殊扩展能力 | `Cat-A + Cat-B` | `NOT_STARTED` | `#154` 因缺乏隔离安全边界已禁用 | 显式移除 `HtmlView`（未开放） | 显式移除 `HtmlView`（未开放） | Phase 08 |
| **`IUI-ARCH-012`** | 跨平台原生 Renderer 协议边界 | `Cat-A` | `PARTIAL` *(Phase 04 已冻结平台无关 `iui-ui-patch/1.0` 纯 JSON 协议、运行时安全校验器、中途失败 100% 原子回滚的独立 `ReferencePatchConsumer` 与离线 `.jsonl` 回放器；待 Phase 05 29 原子组件 Vue 3 视觉系统与 Phase 11 跨端验证闭环)* | 纯 JSON `VNode` 协议（含少量商城字段） | 强绑定 React DOM Island | 强绑定 React DOM Island | Phase 04 (协议已冻结) / 05 / 11 |
| **`IUI-ARCH-013`** | 商城业务权威数据绑定与实时交易复验 | `Cat-B + Cat-D` | `VERIFIED` | Java 锁定 + 只读权威快照 | **L4 真实 Spring Boot + MySQL 8.0 实测通过**：`E02` 返回 HTTP 422 `I0001`（0 写入）、`E03` 旧报价 HTTP 409 `C0002`→重确认 `0000` 落库 `qty=2` | 继承同一 Java/MySQL L4 权威链路 | Phase 09（L4 基线已验证，全程保持） |
| **`IUI-ARCH-014`** | 局部异常恢复、流中断韧性与真实诊断 | `Cat-B + Cat-D` | `PARTIAL` *(Phase 03 已通过 `HealthyRuntimeCheckpoint` `<15ms` 回滚与外部 Watchdog 根治 `F04` 僵尸 UI 并提供脱敏 `SourceMapping` 诊断；Java `AiEnginePort` 诊断透传与弱网压测待 Phase 09/11)* | 通过真实 SSE `F02` 与背压 `F03`；`F04` 僵尸 UI FAIL | 通过 `F01-F04`；Java 丢弃 `diagnostics=null` | 通过 `F01-F04`；Sample `#67` 超时；Java 仍丢弃 `diagnostics=null` | Phase 03 / 09 / 11 |
| **`IUI-ARCH-015`** | 模型 UI 决策克制性与视觉审美评测 | `Cat-A + Cat-C` | `PARTIAL` | 纯文本选择率与交互率已分离统计；实模 `A04` 仍误吐 UI | 实模 `A02`、`A04` 误吐无意义 UI | 实模 `A02`、`A04` 保持纯文本克制 | Phase 10 |
| **`IUI-ARCH-016`** | 严格多输入因果行为 Oracle 与三基线评测 | `Cat-C + Cat-D` | `PARTIAL` | **按 R1-08 由 `VERIFIED` 降级为 `PARTIAL`**：R1 已完成统一 Oracle v2（16/16 负向拦截含外部反例）、三阶段流水线（5/5 缓存隔离）与 L0–L4 分层基线，待外部复审与 Phase 07/12 全量闭环后再升级 `VERIFIED` | 同左 | 同左 | Phase 07 / Phase 12 |

---

## 3. 防偏移治理硬约束

1. **阶段准入与 PR 声明**：自 Phase 01 起，所有涉及生成式 UI 的 PR 必须使用 [PR-ACCEPTANCE-TEMPLATE.md](PR-ACCEPTANCE-TEMPLATE.md) 逐项列出受影响的 `IUI-ARCH-*` ID、L0–L4 验证层级、状态变迁及可复现实验输出。
2. **禁止压缩阶段与提前切流**：严禁压缩 `Phase 00`–`Phase 12` 正式 13 阶段路线，严禁在 `Phase 05` 切换正式引擎或提前删除 OpenUI / React 历史兼容路径（`verify_capability_matrix.py` 自动校验拦截）。
3. **盲测集轮换纪律**：`H01–H06` 已在 Phase 00 公开归档；后续阶段必须将其降为常规回归集，并由独立审查角色补充全新未公开盲测任务。

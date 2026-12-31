# Intelligent UI 长期架构能力追踪矩阵（`IUI-ARCH-001` – `IUI-ARCH-016`）

> **权威机器可读源**：`[CAPABILITY-MATRIX.json](CAPABILITY-MATRIX.json)`
> **可执行一致性门禁**：`python scripts/intelligent-ui-reconstruction/phase-00/verify_capability_matrix.py`
> **状态枚举约束**：仅允许 `NOT_STARTED` | `PARTIAL` | `IMPLEMENTED` | `VERIFIED` | `BLOCKED` | `FAILED` | `UNKNOWN`。严禁将架构设计或代码存在冒充为 `VERIFIED`。

---

## 1. 当前主线（Baseline B `780e390a`）能力状态总表（含三基线实测对照）

| 能力 ID | 核心架构能力 | 依据类别 | 当前主线状态 (`main`) | Baseline A (`e8d8f772`) 实测 | Baseline B (`780e390a`) 实测 | Baseline C (`db568d0a`) 实测 | 目标解决阶段 |
| :--- | :--- | :---: | :---: | :--- | :--- | :--- | :---: |
| **`IUI-ARCH-001`** | Markdown/JSX/JavaScript 混合自由穿插回答 | `Cat-A + Cat-B` | `FAILED` | Python 截断为单块 (`B01-B04` FAIL) | 单块 OpenUI DSL (`B01-B04` FAIL) | 单块 OpenUI DSL (`B01-B04` FAIL) | Phase 01 |
| **`IUI-ARCH-002`** | 模型自主编写受控交互程序 | `Cat-A` | `FAILED` | QuickJS 支持 (`C01-C04`, `H03` PASS) | 4 固定微工具 (`C01-C04` UNSUPPORTED) | 开放表达式 (`C02/C04/H03` PASS; `C01/C03` UNSUPPORTED) | Phase 01 / 02 |
| **`IUI-ARCH-003`** | 服务端真增量编译（无换行阻塞、亚二次方） | `Cat-A + Cat-B` | `FAILED` | 活跃根块 $O(N^3)$ 64KB 超时；带宽 351MB | Python `\n` 阻塞 + $O(N^2)$ `1679x` 拼接 | 同 B（流式仍为 $O(N^2)$） | Phase 01 |
| **`IUI-ARCH-004`** | 不完整语法渐进式展示与真实首帧判定 | `Cat-A` | `PARTIAL` | JSX 自动闭合可用，`>` 深度扫描有瑕疵 | `P00-03` 首帧三重误判 + 多行终帧截断 | 修复多行截断，`P00-03` 三重误判仍在 | Phase 01 |
| **`IUI-ARCH-005`** | 客户端隔离 JavaScript Runtime | `Cat-A + Cat-B` | `NOT_STARTED` | QuickJS WASM Worker（超时永久墓碑化） | 无 JS VM（主线程 React 求值 DSL） | 无 JS VM（主线程 React 求值 DSL） | Phase 02 |
| **`IUI-ARCH-006`** | 层次化组件身份与跨生命周期状态保持 | `Cat-A` | `FAILED` | 局部组件隔离通过 (`D01-D04` PASS) | `done` 重挂载清空状态 + `skuId` 全局串用 | 同 B（`D01-D04` 端到端全部 FAIL） | Phase 02 / 03 |
| **`IUI-ARCH-007`** | 自定义 Reconciler 与 $O(k)$ 局部更新 | `Cat-A` | `PARTIAL` | CoW 树补丁（但 `findNodePath` $O(kN)$） | React `key={i}` 重排错位 + Context 全树重绘 | 解耦 60fps 桥接，但 `key={i}` 仍在 | Phase 03 |
| **`IUI-ARCH-008`** | 流式提前交互与异步事件因果一致性 | `Cat-A + Cat-B` | `FAILED` | 正式宿主漏接 `MessageCausalQueue` | 流中 `Button` 被禁用 (`H04` FAIL) + `done` 清零 | 同 B（`H04` 与 `D01` 仍 FAIL） | Phase 02 / 03 |
| **`IUI-ARCH-009`** | 零属性默认值原子组件设计系统（Vue 3 原生） | `Cat-A` | `PARTIAL` | 34 个原生 Vue 3 组件（0px 溢出） | 收缩为 4 个胖微工具（React 19 双栈） | 50+2 原子组件（0px 溢出，仍绑 React 19） | Phase 03 |
| **`IUI-ARCH-010`** | 异步资源提前调度与因果回填 | `Cat-A` | `NOT_STARTED` | 仅协议占位，未实现服务端预取回填 | 仅同步读取锁定快照图片 | 同 B（无流中异步资源提前调度） | Phase 04 |
| **`IUI-ARCH-011`** | 受控隔离 HTML 特殊扩展能力 | `Cat-A + Cat-B` | `NOT_STARTED` | `#154` 因缺乏隔离安全边界已禁用 | 显式移除 `HtmlView`（未开放） | 显式移除 `HtmlView`（未开放） | Phase 04 |
| **`IUI-ARCH-012`** | 跨平台原生 Renderer 协议边界 | `Cat-A` | `PARTIAL` | 纯 JSON `VNode` 协议（含少量商城字段） | 强绑定 React DOM Island | 强绑定 React DOM Island | Phase 02 / 03 |
| **`IUI-ARCH-013`** | 商城业务权威数据绑定与实时交易复验 | `Cat-B + Cat-D` | `VERIFIED` | Java 锁定 + 只读权威快照 (`E01-E04`, `H05` PASS) | `drf-sig-v3` + 锁序双遍复验 (`E01-E04`, `H05` PASS) | 同 B (`E01-E04`, `H05` 全部 PASS) | Phase 00 已验证（全程保持） |
| **`IUI-ARCH-014`** | 局部异常恢复、流中断韧性与真实诊断 | `Cat-B + Cat-D` | `PARTIAL` | `F01-F03` PASS；`F04` 超时僵尸 UI FAIL | `F01-F04` PASS；Java 丢弃 `diagnostics=null` | Python 补溯源，但 Java 仍丢弃 `diagnostics=null` | Phase 02 / 04 |
| **`IUI-ARCH-015`** | 模型 UI 决策克制性与视觉审美评测 | `Cat-A + Cat-C` | `PARTIAL` | 确定性 PASS；实模 `A04` 误吐 UI | 实模 `A02`、`A04` 误吐无意义 UI | 实模 `A02`、`A04` 零无意义 UI | Phase 01 / 05 |
| **`IUI-ARCH-016`** | 严格多输入因果行为 Oracle 与三基线评测 | `Cat-C + Cat-D` | `VERIFIED` | 纳入 Phase 00 统一浏览器与实模对照 | 纳入 Phase 00 统一浏览器与实模对照 | 纳入 Phase 00 统一浏览器与实模对照 | Phase 00 已验证（全程强制门禁） |

---

## 2. 防偏移治理硬约束

1. **阶段准入与 PR 声明**：自 Phase 01 起，所有涉及生成式 UI 的 PR 必须使用 `[PR-ACCEPTANCE-TEMPLATE.md](PR-ACCEPTANCE-TEMPLATE.md)` 逐项列出受影响的 `IUI-ARCH-*` ID、状态变迁及可复现实验输出。
2. **禁止隐式降级**：任何试图删除 `IUI-ARCH-001..016` 中任一能力、以固定卡片或无函数 DSL 替代受控 JS 程序能力、或跳过 `test_oracle_negative.py` 负向自检的变更，必须触发显式架构审查并默认阻断合入。
3. **盲测集轮换纪律**：`H01–H06` 已在 Phase 00 冻结并随本基线公开归档；后续阶段必须将其保留为常规回归用例，并由独立审查角色补充全新未公开盲测任务。

# 07 — 状态、作用域、事件语义与 `StateIdentity` 衔接规范

> **归属声明**：流式演进期间保留用户交互状态与组件身份为 OpenAI 官方公开原则（`OFFICIAL_FACT`）；以下 20 项状态/作用域/事件契约及与 Phase 00 5 元组 `StateIdentity` 的映射为本项目规范决策（`PROJECT_DECISION`）。**本阶段仅冻结契约，不实现 Reconciler 或 Runtime。**

---

## 1. 二十项核心状态、作用域与事件契约（第 8 节 #1 – #20）

| # | 规范项 | 强制语义定义（RFC 2119） |
| :-: | :--- | :--- |
| **1** | **普通常量与响应式状态区别** | `const K = 200` 为只读不可变常量，不分配持久化槽位；`const x = state(init)` 分配具名持久化响应式槽位，通过 `x.value` 读写并驱动依赖重算。 |
| **2** | **可变局部变量生命周期** | 函数体或循环体内的 `let acc = 0` 仅存活于该次纯计算或事件调用栈帧内，调用结束即销毁，**`MUST NOT`** 跨渲染持久化；顶层 `let` 允许作为块内辅助临时变量但 **`SHOULD`** 优先用 `state()` 表达持久状态。 |
| **3** | **状态初始化时机** | `state(init)` **`MUST`** 仅在 `:::js` 顶层声明（嵌套在 `if`/`for`/函数内报 `IUI-E304`）；其初始值 `init` **`MUST`** JSON 可序列化（函数/闭包初始值报 `IUI-E304`），仅在该状态槽位首次创建时求值一次。 |
| **4** | **禁止重复初始化覆盖用户状态** | **核心不变量（`OFFICIAL_FACT` + `ENGINEERING_INFERENCE`）**：当流式后续分片、语法补全或流结束（`done`）重新同步程序时，任何已经初始化（尤其已带 `userDirtyEpoch > 0` 标记）的状态槽位 **`MUST`** 跳过 `init` 重求值，100% 保持用户已操作值。 |
| **5** | **派生值严禁副作用** | `const d = derived(() => expr)` **`MUST`** 为纯函数；其内部任何对 `.value` 的赋值/自增、调用含 `.value` 写入的辅助函数或对状态数组执行原地变异（`push`/`pop`/`splice`/`sort`/`reverse`）均在静态阶段拒绝并报 **`IUI-E305`**。 |
| **6** | **派生依赖与循环依赖处理** | 静态分析提取 `derived()` 内全部 `<sym>.value` 读依赖形成有向图；任何环路（如 `a -> b -> a`）**`MUST`** 在静态阶段拒绝并报 **`IUI-E306`**；合法 DAG 按拓扑顺序懒惰或增量求值。 |
| **7** | **回调闭包捕获语义** | 事件回调函数可词法捕获所属 `BlockScope`、`DocumentScope` 及 `.map((it, idx) => ...)` 迭代项局部绑定；其中迭代项 `it`/`idx` 按该次渲染快照值捕获，而响应式句柄 `x` 按槽位引用捕获。 |
| **8** | **事件回调读取最新状态规则** | 在事件回调内读取 `x.value` **`MUST`** 始终读取当前事务中该状态槽位的最新值（彻底消除 React `useState` 陈旧闭包问题）。 |
| **9** | **多次连续更新语义** | 同一回调内连续执行 `count.value++; count.value++;` **`MUST`** 产生累加效果（`0 -> 1 -> 2`），且中间派生值仅在原子提交时统一通知渲染层。 |
| **10** | **批量更新与原子提交契约** | 每个事件回调执行体天然运行于隐式事务中，同时提供显式 `batch(() => { ... })` 供跨函数组合原子更新；整个回调成功返回后，所有脏状态变更与受影响 `derived` 一次性原子提交并触发单次 Reconciler 协调。 |
| **11** | **回调异常提交与回滚边界** | 若事件回调或 `batch()` 内部在修改了部分状态后抛出运行时异常，Phase 03 运行时 **`MUST`** 将本次事务内全部状态变更与草稿意图回滚至调用前检查点，**`MUST NOT`** 留存半提交脏状态或令整条消息永久墓碑化（根治 Phase 00 `F04`）。 |
| **12** | **Document 级作用域** | `scopeId = "doc"`，由 `:::js scope="document"` 显式声明；对文档中后续全部 UI Block 只读/可写可见（受限于 `state` 可写、`derived`/`resource` 只读）。 |
| **13** | **UI Block 级作用域** | `scopeId = "block:ui-N"`（或命名 `block:<name>`），默认 `:::js` 与紧随的相邻 JSX 根共享该作用域；非空白 `Markdown` 或“已有 JSX 后新开默认 `:::js`”立即闭合旧块作用域并开启新隔离块。 |
| **14** | **JSX 父子节点局部作用域** | `.map((item, idx) => <Row key={item.id}>...</Row>)` 引入词法局部参数作用域 `jsx_local`，其内事件回调可安全读取 `item`、`idx` 以及外层块/文档状态。 |
| **15** | **不同回答之间状态隔离** | 每条助手消息绑定独立 `(tenantId, conversationId, messageId)`，不同回答之间**物理零共享状态**（禁止通过隐式全局变量跨消息传递状态）。 |
| **16** | **相同变量名重复声明** | 同一作用域内重复声明同名顶层标识符，或在 `Block` 作用域内声明与 `Document` 级 `state`/`derived`/`resource` 同名的变量，均 **`MUST`** 静默禁止并报 **`IUI-E302`**。 |
| **17** | **不同 Block 中同名变量** | 两个隔离 `UIBlockScope`（如 `block:ui-1` 与 `block:ui-2`）各自声明 `const count = state(...)` **100% 合法且完全隔离**（`state::block:ui-1::count` vs `state::block:ui-2::count`，见 `EX08`、`IUI-C039`、`IUI-C040`）。 |
| **18** | **显式跨块状态引用** | 跨 UI 块共享状态 **`MUST`** 声明于前序 `:::js scope="document"` 或共享同名 `:::js block="<id>"`；若块 B 直接引用仅在块 A 私有声明的变量，静态分析 **`MUST`** 报 **`IUI-E303` (`ILLEGAL_CROSS_BLOCK_REFERENCE`)**。 |
| **19** | **前向引用与未解析依赖** | 同 `:::js` 块内允许 `function` 声明互相调用（标准 JS 函数提升）；禁止引用尚未声明或位于后文未到达 `:::js` 块的变量（静态报 `IUI-E301`；流式阶段仅对未闭合表达式暂缓求值）。 |
| **20** | **回答结束后的状态生命周期** | 回答流到达 `EOF_NORMAL`（`event: done`）时，宿主 **`MUST`** 保持同一 `(turnId, instanceId)` 不卸载重挂载（根治 Phase 00 `RISK-P0-01`），并将已修改状态按 `StateIdentity` 序列化保存供重开会话恢复（对齐 OpenAI `Saved state`，`OFFICIAL_FACT`）。 |

---

## 2. 语言层身份信息与 Phase 00 `StateIdentity` / Phase 04 Reconciler 衔接

严格继承 Phase 00 已裁定为 `REUSE` 的 5 元组 `StateIdentity`（`genui-engine/protocol/identity.ts`）：

```text
RuntimeIsolateKey = JSON.stringify([tenantId ?? null, conversationId, messageId, instanceId, stateNamespace])
```

Phase 01 AST 每个节点均携带结构化 `IdentityInfo`，与 `StateIdentity` 及 Phase 04 Reconciler 一一锚定：

| AST `IdentityInfo` 字段 | 规范格式示例 | Phase 04 Reconciler 消费语义 |
| :--- | :--- | :--- |
| `blockId` | `"block:ui-1"` / `"block:cart"` / `null` | 映射至 `StateIdentity.instanceId`，彻底取代历史硬编码 `'iui-1'` |
| `parentScopePath` | `"block:ui-1/Stack:0/Card:card-east"` | 层次化父节点路径，作为同 `key` 跨父隔离的根前缀 |
| `localKey` | `"sku_water_550"` / `"expr:item.id"` / `null` | 显式 `key` 属性值；缺失时回退为同父开标签序位 `ordinalIdx` |
| `componentType` | `"Card"` / `"Row"` / `"Fragment"` | 协调时若同一 `ScopedNodeId` 处 `componentType` 改变，卸载旧子树并挂载新类型组件 |
| `nodeId` | `"block:ui-1/Stack:0/Card:card-east/Row:sku_water_550"` | **稳定层次节点 ID**：流式 `PREVIEWABLE` 合成闭合转 `COMMITTED` 真实闭合时 `nodeId` 100% 不变 |
| `stateDeclarationId` | `"state::block:ui-1::count"` / `"state::doc::sharedBudget"` | 锚定语义状态槽位（不再依赖 Hook 调用顺序），跨流式增量更新零丢失 |

### 关键 Reconciler 契约判定（Phase 04 必须严格遵守）
1. **同一父容器重复 `key`**：静态字面量重复在 Phase 01/02 直接报 **`IUI-E207`**；动态 `.map()` 运行时重复 `key` 由 Phase 04 Reconciler 告警隔离，不得静默合并状态。
2. **不同父容器相同 `key`**（如 `IUI-C042` 东区/西区两张卡下均有 `key="sku_water_550"`）：因 `parentScopePath` 不同，`nodeId` 天然互异，**100% 合法且严格隔离**（根治 Phase 00 `D04`）。
3. **动态列表重排**：列表项移动时按 `parentScopePath + componentType + localKey` 复用原节点实例，保持 `<Input>` 焦点、`selectionStart` 与滚动位置。
4. **组件类型改变**：同位点 `<Text>` 变为 `<Metric>` 时视为不同节点类型，重置该节点局部视图但不波及兄弟节点状态。

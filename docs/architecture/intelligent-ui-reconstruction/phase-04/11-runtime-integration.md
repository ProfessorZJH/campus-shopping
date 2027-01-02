# 11 · Phase 01–03 编译运行时全链路集成与自由生成能力回归

## 1. `SafeRuntimeEvaluationOutput` (`iui-runtime-output/1.0`) 真实字段承接 `[PROJECT_DECISION]`

Reconciler 直接消费 Phase 03 隔离运行时产出的真实 `SafeRuntimeEvaluationOutput`，无任何模拟桩替代：

- **批次级真实消费字段**：`contractVersion`、`sessionId`、`messageId`、`stateIdentity`、`programRevision`、`runtimeRevision`、`streamTermination`（`STREAMING` / `EOF_NORMAL` / `ABORTED`）、`evaluatedNodes`、`changedNodeIds`（仅作统计参考，不作跳过完整性依据）、`committedStateSnapshot`、`derivedSnapshot`、`draftIntents`、`diagnostics`。
- **`EvaluatedUiNode` 节点级真实消费字段**：`nodeId`、`parentScopePath`、`blockId`、`scopeId`、`localKey`、`localKeyType`（Phase 04 向后兼容可选扩展字段，区分 `number` 与 `string` 同字面量 Key，缺省时自动按 `typeof localKey` 回退解析，100% 兼容旧 Phase 03 载荷）、`nodeKind`、`componentType`、`props`、`events`、`children`、`textContent`、`completionStatus`、`executionEligibility`、`syntheticAutoClosed`、`sourceSpan`、`openingTagSpan`、`isolatedDiagnostic`。

---

## 2. 15 项模型自由生成交互程序回归（零专用业务组件）`[OPENAI_PUBLIC_FACT]` + `[PROJECT_DECISION]`

为证明架构承接的是模型按需编写受控 JavaScript 程序的通用能力 `[OPENAI_PUBLIC_FACT]`，而非退回固定 `CampusXXX` 业务模板，[`patchProtocolAndGenerality.test.ts`](../../../../packages/intelligent-ui-reconciler/tests/patchProtocolAndGenerality.test.ts) 使用 **Phase 01 合法语言 → Phase 02 真实增量编译器 → Phase 03 QuickJS-NG WASM 隔离沙箱 → Phase 04 Custom Reconciler → `ReferencePatchConsumer`** 端到端跑通全部 15 类自由生成场景（所有业务计算 100% 位于模型 `:::js` / JSX 表达式内，宿主零业务逻辑藏匿）：

| 编号 | 自由生成场景 | 关键模型逻辑与协调验证点 | 结果 |
| :---: | :--- | :--- | :---: |
| **G01** | 三滑块锁定比例预算分配 | 锁定任一滑块后按剩余权重比例重算并守恒总预算，零权重等分回退，局部 `UPDATE_PROPS` | **PASS** |
| **G02** | 非线性阶梯满减与折扣封顶 | 同时计算阶梯满减与 85 折封顶优惠并自动择优叠加运费阈值 | **PASS** |
| **G03** | 自定义不可变撤销 / 重做栈 | 模型使用 `undoStack` / `redoStack` 数组状态实现编辑、Undo、Redo 与新分支清理 | **PASS** |
| **G04** | 多商品数量调整与预算实时联动 | 动态列表步进增减数量、实时汇总总价与超支预警徽章 | **PASS** |
| **G05** | 动态增删与顺序调整清单 | 模型动态追加、删除、上下移动清单项，验证 Keyed `INSERT_NODE` / `REMOVE_NODE` / `MOVE_NODE` | **PASS** |
| **G06** | 多条件筛选与动态排序切换 | 关键字/分类过滤叠加价格/评分排序切换，保留项零重挂载 | **PASS** |
| **G07** | 自定义统计聚合计算 | 均值、中位数、极值与达标占比实时派生聚合 | **PASS** |
| **G08** | 动态二维数据表格 (`Table`) | 模型动态切换列排序与行过滤，表头与行局部协调 | **PASS** |
| **G09** | 多步骤向导与方案比较 (`Tabs` / 步骤态) | 跨步骤状态保持与多方案并排差值对比 | **PASS** |
| **G10** | 用户可编辑采购方案与草稿意图 | 用户流中编辑备注与数量后点击生成 `CommerceDraftIntent`（只读待确认） | **PASS** |
| **G11** | 单条回答内多 `:::ui` 块混排 | 同一会话内多个独立 `block:ui-*` 作用域并存且局部独立更新 | **PASS** |
| **G12** | 纯 Markdown 自然语言回答 | 零 JSX 组件时仅协调 Markdown 文本流，零冗余容器挂载 | **PASS** |
| **G13** | 文本 → 交互工具 → 文本 → 交互工具四段穿插 | 自由穿插顺序与各自状态隔离 | **PASS** |
| **G14** | 两个独立计数器并存 | 同页面双计数器各自点击互不串改、兄弟零重挂 | **PASS** |
| **G15** | 嵌套闭包与共享可变对象 | 模型函数工厂与跨回调共享状态更新经协调精确映射至 UI Patch | **PASS** |

---

## 3. 四类高阶闭包经 Worker 强杀恢复后进入 Reconciler 回归 `[PROJECT_DECISION]`

针对 Phase 03 R2 独立审查重点验收的四类复杂词法闭包，我们在 [`patchProtocolAndGenerality.test.ts`](../../../../packages/intelligent-ui-reconciler/tests/patchProtocolAndGenerality.test.ts) 中额外执行了 **“初始渲染与交互 → 真实 `WorkerRuntimeHost` 看门狗强杀崩溃 → `HealthyRuntimeCheckpoint` 恢复并接入 `ReconcilerSessionManager` → 恢复后继续触发点击并校验 `ReferencePatchConsumer` 树与实例连续性”** 端到端测试：

1. **多实例各自拥有独立的共享闭包变量**（两个工厂实例 `makePair('A')` 与 `makePair('B')` 恢复后各自闭包状态互不串写，UI 节点零重挂）— **PASS**；
2. **两个参数引用同一个共享对象**（`aliasCheck(shared, shared)` 指针别名同一性在检查点恢复后保持，单次变更双视图同步 `UPDATE_TEXT`）— **PASS**；
3. **外层闭包捕获内层闭包**（多层嵌套高阶函数恢复后继续调用并产出精确 `UiPatchBatch`）— **PASS**；
4. **运行期间动态替换状态槽中的函数/策略标识或闭包绑定**（流中/事件中动态切换活跃处理器后经历 Worker 重启，恢复后执行的是替换后的新函数而非初始函数）— **PASS**。

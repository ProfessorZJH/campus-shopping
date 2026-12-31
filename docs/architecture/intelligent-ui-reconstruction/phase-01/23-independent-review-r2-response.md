# 23 — Phase 01 第二轮独立审查整改响应报告（R2）

- **独立审查基准提交**：`b398224a4fe4785846a1df3518ed4963e65dff15`（PR #173，`PHASE_01_R2_CHANGES_REQUESTED`）
- **前置 Phase 00 验收提交**：`d5b14c069c8e88b2fb800fc4fbacc3d290fff04b`（PR #172）
- **机器可读专项报告**：`scripts/intelligent-ui-reconstruction/phase-01/results/reactive-provenance-report.json`
- **硬边界核验**：零改动正式商城生产代码、零修改 Phase 00 历史实验数据、零执行模型 JavaScript、零付费 API 调用、未提前进入 Phase 02。
- **本轮交付状态**：`PHASE_01_R2_READY_FOR_INDEPENDENT_REVIEW`

---

## 1. 基准提交 `b398224a` 反例 100% 实测复现与整改前后对照

在修改任何代码前，直接在独立基准 `b398224a` 上通过真实 `analyzeDocument()` 与 `verifyCaseAgainstExpectations()` 入口复现了全部 R2 反例与布尔断言漏检：

| 编号 | 独立审查反例 / 场景 | 整改前（`b398224a` 实测） | 整改后（真实入口实测） | 归类 |
| :--- | :--- | :--- | :--- | :---: |
| **`R2-CE-A`** | `derived(() => { const t = x; t.value++; return 1; })` | `COMMITTED / ELIGIBLE`（`0` 错误，回归漏检） | **`REJECTED / BLOCKED_INVALID`**（`IUI-E305`，`PURE_DERIVED`） | `PROJECT_DECISION` |
| **`R2-CE-B`** | `function bump(a){a.value++;return 1;} derived(() => bump(x))` | `COMMITTED / ELIGIBLE`（`0` 错误） | **`REJECTED / BLOCKED_INVALID`**（`IUI-E305`，`bump(param#0) -> .value <- handle "x"`） | `PROJECT_DECISION` |
| **`R2-CE-C`** | `function add(a){a.push(2);return a.length;} derived(() => add(xs.value))` | `COMMITTED / ELIGIBLE`（`0` 错误） | **`REJECTED / BLOCKED_INVALID`**（`IUI-E305`，`add(param#0) -> .push() <- xs.value`） | `PROJECT_DECISION` |
| **`R2-CE-D-bad`** | `function cheapest(a){return a.sort((x,y)=>x-y)[0];} derived(() => cheapest(prices.value))` | `COMMITTED / ELIGIBLE`（`0` 错误） | **`REJECTED / BLOCKED_INVALID`**（`IUI-E305`，`cheapest(param#0) -> .sort() <- prices.value`） | `PROJECT_DECISION` |
| **`R2-CE-D-good`** | `derived(() => cheapest([...prices.value]))`（纯数字数组副本排序对照） | `COMMITTED / ELIGIBLE` | **`COMMITTED / ELIGIBLE`**（`0` 错误，合法纯计算完整保留） | `PROJECT_DECISION` |
| **`R2-CE-E-bad`** | `:::js ... bump(a) ... :::` 后接 `<Text>{bump(x)}</Text>` | `COMMITTED / ELIGIBLE`（`0` 错误） | **`RECOVERABLE`**：前序 `JavaScriptBlock` 保留 **`COMMITTED / ELIGIBLE`**，`<Text>` 精准隔离为 **`REJECTED / BLOCKED_INVALID`**（`IUI-E305`，`PURE_RENDER`） | `PROJECT_DECISION` |
| **`R2-CE-E-good`** | 同一个 `bump` 在 `<Button onClick={() => bump(x)}>增加</Button>` 调用 | `COMMITTED / ELIGIBLE` | **`COMMITTED / ELIGIBLE`**（`0` 错误，合法事件状态写入完整保留） | `PROJECT_DECISION` |
| **`R2-CE-SHALLOW`** | `const copy = [...rows.value]; copy[0].price++;`（浅拷贝嵌套共享对象修改） | `COMMITTED / ELIGIBLE`（`0` 错误） | **`REJECTED / BLOCKED_INVALID`**（`IUI-E305`，`freshDepth: 1 -> 0`） | `PROJECT_DECISION` |
| **`R2-SEC8-BOOL`** | 将 `IUI-C126.intermediateExpectation.jsExecutionForbidden` 由 `true` 篡改为 `false` | Node/Python 验证器均 `0` 失败（Exit `0` 静默通过） | Node + Python 双语言均拒绝；完整 `verify_all.py` 退出码 **`1`**（`E2E-MUT-JS-EXEC-FORBIDDEN`） | `PROJECT_DECISION` |

---

## 2. 根因分析与核心静态语义设计

### 2.1 原实现在句柄别名与参数传递时丢失状态来源的根因
1. **句柄别名丢失**：R1 在 `BlockStatement` 局部常量绑定中仅复制了 `targetSym.info.reactiveAliasOf`（覆盖 `const ref = items.value`），却忽略了 `targetSym.info.kind === 'state'`，导致 `const t = x` 创建的局部绑定在词法表中退化为无来源信息的普通 `const`，后续 `t.value++` 彻底脱靶。
2. **形参无来源与无摘要**：R1 将函数形参登记为裸 `{ kind: 'param' }`，调用图仅记录"函数体是否直接修改外部捕获状态"，既不记录"第 `k` 个形参被写入了 `.value` 或执行了数组原地变异"，也不在调用点把实参来源（如 `x`、`xs.value` 或 `[...prices.value]`）与形参摘要复合。
3. **浅拷贝未区分外层容器与共享内部引用**：R1 将展开拷贝 `[...rows.value]` 简单视为普通局部数组，无法识别 `copy[0]` 仍共享响应式对象引用。

### 2.2 统一引用来源抽象与拷贝深度代数（`freshDepth`）
在 `scripts/intelligent-ui-reconstruction/phase-01/src/static_analyzer.mjs` 中建立作用域感知的统一抽象域（支持有限并集 `UNION`，尊重词法遮蔽如局部 `const x = { value: 1 }; x.value++`）：

- `REACTIVE_HANDLE(signalName, signalKind)`：原始 `state`/`derived`/`resource` 句柄及其任意跳别名（`const a = x; const b = a; const c = b;`）。
- `CONTAINER_OF_HANDLE(signalName, signalKind, freshDepth)`：包装句柄的局部对象/数组（如 `{ ref: x }`、`[x]`），成员访问剥离 `freshDepth` 后还原为 `REACTIVE_HANDLE`。
- `REACTIVE_VALUE_REF(signalName, signalKind, freshDepth)`：响应式数据图引用：
  - `freshDepth = 0`：实时引用（`prices.value`、`rows.value`、`cat.data`，以及浅拷贝解引用后的 `copy[0]`）。在深度 `d >= 0` 的任意写入或原地变异均触达真实响应式状态，在纯上下文报 **`IUI-E305`**（只读 `derived`/`resource` 在全部上下文报 **`IUI-E304`**）。
  - `freshDepth = 1`：单层浅拷贝（`[...prices.value]`、`prices.value.slice()`、`{ ...user.value }`、`Object.assign({}, user.value)`）。外层容器原地操作（深度 `0 < 1`，如 `copy.sort(...)`、`copy.name = "b"`）**允许**；一旦成员解引用 `copy[0]` 或 `copy.profile`，`stepMemberProv` 将 `freshDepth` 递减 `1 -> 0`，因此 `copy[0].price++`（深度 `0 >= 0`）**立即拒绝**。
  - `freshDepth = 2`：显式两层独立拷贝（`rows.value.map(item => ({ ...item }))`）。`copy[0]` 保持 `freshDepth = 1`，允许修改克隆对象顶层字段 `copy[0].price++`；但更深层共享引用 `copy[0].nested.x++` 再次步进至 `freshDepth = 0` 而**拒绝**。
  - `FRESH_LOCAL_VALUE`：全新字面量、原始数组/对象或 `JSON.parse(...)` 结果，支持任意合法局部计算。
- `PARAM_REF(paramIdx, viaValueProp, derefDepth, freshDepth)`：函数形参符号来源，区分"形参自身重赋值 `a = 10`（纯局部重绑，不修改调用方）"与"修改形参指向对象 `a.value++` / `a.push(2)` / `a[0].price++`"。
- `LOCAL_PRIMITIVE` 与 `UNKNOWN_REF`：对无法静态证明来源的动态引用（如动态高阶回调参数、数组/对象内动态函数派发、`fn.call`/`fn.apply`）在纯上下文采取保守拒绝（`IUI-E305`），绝不冒充已证明纯计算。

### 2.3 参数相关函数摘要、多层转发与不动点终止性
每个函数节点（函数声明、函数表达式、箭头函数、`const` 别名、跨 `scope="document"` 辅助函数）维护有限摘要：
- `mutatedSignals`（直接捕获的外部状态写入）、`paramEffects[i] = { mutatesHandleValue, mutatedDepths ⊆ {0,1,2,3}, readsParam, chainHint }`、`returnProv`（返回值来源，覆盖 `getPrices()` / `wrap(b) -> id(b)` / `cloneArr(a)`）与 `returnedFnId`（延迟闭包工厂如 `makeAdder(4)`，不在初始化期误报，却在纯上下文调用返回闭包时精确拦截）。
- 两轮分析 + 单调不动点传播（`MAX_ITER = 64`）：因为每个 `paramEffects[i]` 的状态空间有限（`mutatesHandleValue` 布尔 + 至多 4 个深度值）且单调递增，互相递归与参数交换环路（如 `f(a,b,n) -> g(b,a,n-1)`）必然在有限步内终止。
- 调用点按实参来源复合：`mutatedDepth >= arg.freshDepth`（或 `mutatesHandleValue` 命中 `REACTIVE_HANDLE` / `freshDepth === 0`），使多参函数 `mix(a, b)` 仅在被修改的形参收到实时响应式引用时拒绝，收到副本 `[...ys.value]` 时放行。

### 2.4 五类求值上下文统一写入权限矩阵
所有写入、数组原地变异、`Object.assign` 目标写入及函数调用摘要检查均收口至统一判定函数 `emitReactiveMutationDiag(seCtx, ...)`：

| 求值上下文（`seCtx`） | 典型位置 | 写 `state.value` / 原地变异 `state` | 写只读 `derived` / `resource`（含 `r.data`） | 修改独立副本 / 局部遮蔽对象 |
| :--- | :--- | :---: | :---: | :---: |
| **`PURE_DERIVED`** | `derived(() => ...)` 及其全部调用链 | **拒绝 `IUI-E305`** | **拒绝 `IUI-E304`** | **允许** |
| **`PURE_RENDER`** | `<Text>{...}</Text>`、模板字符串、动态列表 `.map()` 渲染体 | **拒绝 `IUI-E305`**（隔离该 JSX 块，保留前序健康 JS 块） | **拒绝 `IUI-E304`** | **允许** |
| **`PURE_PROP`** | 非事件组件属性（`<Slider max={...} />`、`<Table rows={...} />`） | **拒绝 `IUI-E305`**（隔离该 JSX 块） | **拒绝 `IUI-E304`** | **允许** |
| **`EVENT_HANDLER`** | `onClick` / `onChange` / `onSubmit` 等合法事件回调 | **允许（原子事务提交）** | **拒绝 `IUI-E304`** | **允许** |
| **`INITIALIZATION`** | `:::js` 块顶层初始化语句（不含延迟返回闭包） | **拒绝 `IUI-E304`**（防重复初始化覆盖用户状态） | **拒绝 `IUI-E304`** | **允许** |

---

## 3. 布尔断言双向语义与节点区域级校验（R2 第 8 节）

对全部规范布尔预期完成全量审计，消除单向 `if (val === true)` 静默放行，并在 Node（`run_node_validator.mjs`）与 Python（`verify_cross_language.py`）双语言独立实现一致判定：

| 布尔断言字段 | `true` 的双向规范含义 | `false` 的双向规范含义 | 节点区域隔离与硬不变量 |
| :--- | :--- | :--- | :--- |
| **`intermediateExpectation.jsExecutionForbidden`** | 前缀 AST 必须存在未完成暂扣节点区域（`deferredNodeCount > 0`）或不存在任何可执行顶级 JS/UI 块，且文档级 `executionEligibility !== "ELIGIBLE"` | 前缀 AST 必须至少存在 `1` 个 `ELIGIBLE` 顶级可执行 JS/UI 块，**且** `deferredNodeCount === 0`（无任何未完成暂扣节点） | 无论 `true`/`false`，均强制硬不变量 `unclosedJsEligibleCount === 0`；允许 `IUI-C120`/`IUI-C121` 中前序已闭合健康控件保持节点级 `ELIGIBLE`，同时尾部未完成 JS 保持 `DEFERRED_INCOMPLETE` |
| **`finalExpectation.identityPreservedForPreviewedNodes`** | 前缀至少存在 `1` 个预览 JSX 节点，且全部 `identity.nodeId` 在最终 AST 中 100% 保持不变 | 必须证明至少存在 `1` 个预览 JSX 节点在最终 AST 中丢失或发生身份漂移 | 禁止在全部 ID 已保持不变时接受 `false`（`MUT-41` 双向击杀） |
| **`hasSyntheticAutoClose` / `hasBom` / `recoverable`** | 严格等值比较（`actual === expected`） | 严格等值比较（`actual === expected`） | 未声明该字段时记为不适用（`undefined`），绝不混同"未声明"与 `false` |

---

## 4. 静态分析与 Phase 03 运行时写屏障职责边界（R2 第 7 节）

| # | 边界维度 | Phase 01/02 静态分析职责 | Phase 03 QuickJS-NG 运行时职责 |
| :-: | :--- | :--- | :--- |
| **1** | **直接状态写入** | 在 `PURE_DERIVED`/`PURE_RENDER`/`PURE_PROP`/`INITIALIZATION` 强制静态拒绝（`IUI-E305`/`E304`），只读 `derived`/`resource` 在全部上下文静态拒绝（`IUI-E304`） | 即使绕过静态层，信号槽与只读代理在运行期仍强制抛错阻断 |
| **2** | **已知参数副作用** | 通过 `PARAM_REF`、参数摘要与有限不动点传播静态拒绝已知直接/多层参数写入与浅拷贝共享子对象写入 | 运行期无条件拦截实际落到响应式对象图上的写操作 |
| **3** | **无法静态证明的引用关系** | 动态计算键（`obj[a+b]`）、高阶回调参数、数组/对象动态函数派发、超过 `freshDepth=2` 的自定义深拷贝、反射派发均不宣称已证明纯计算（动态调用在纯上下文保守报 `IUI-E305`） | 作为最终权威执行层兜底全部动态引用与运行时别名 |
| **4** | **Phase 03 运行时只读写屏障** | 静态输出上下文标记（`PURE_DERIVED`/`PURE_RENDER`/`PURE_PROP`）与 `RUNTIME_VALIDATION_REQUIRED` 属性清单 | 进入 `derived()` 与 JSX 渲染/属性求值前开启只读写屏障（Read-Only Write Barrier），对任何写入响应式信号槽或代理子图的行为立即中止并抛隔离错误 |
| **5** | **防派生与渲染期间写入** | 静态拦截所有已知直接、别名、参数与返回引用写入，避免把确定非法的块标为 `ELIGIBLE` | 运行时只读写屏障保证即便动态构造路径也无法在 `derived`/渲染期产生可观察状态变异 |
| **6** | **保持事件处理器合法更新** | 同一辅助函数（如 `bump(x)`）在 `EVENT_HANDLER` 放行、在 `PURE_RENDER`/`PURE_PROP`/`PURE_DERIVED` 拒绝，绝不禁用函数/数组/闭包/参数传递 | 仅在用户触发的 `EVENT_HANDLER` 事务内打开 `state()` 写权限，支持 `batch()` 原子提交与异常全量回滚，同时保持 `derived`/`resource` 物理只读 |
| **7** | **避免合法局部计算误报** | 词法遮蔽局部对象（`const x = { value: 1 }; x.value++`）、局部数组副本排序（`[...prices.value].sort(...)`）、`map(item => ({ ...item }))` 对象克隆与纯数学辅助函数全部保留 `COMMITTED / ELIGIBLE` | 写屏障仅包裹响应式信号及其共享子图，绝不拦截函数栈帧内的普通局部数组/对象变换 |

---

## 5. 本轮全量验证结果（零回归 + 26 场景专项 + 45 变异 + 3 端到端证明）

| 套件 / 门禁 | 实测结果 | 机器可读证据 |
| :--- | :---: | :--- |
| **R2 状态来源与参数副作用专项测试** | **`47/47 PASS`（`26/26` 场景全覆盖：`25` 负向拒绝 + `21` 合法纯计算对照 + `1` 节点区域并存验证）** | `results/reactive-provenance-report.json` |
| **12 组复杂示例 × 5 分片** | **`12/12 PASS`（`60/60` 字节级等价，0 误拒合法 JS）** | `results/node_validation_report.json` |
| **126 条一致性语料 × 5 分片 + 30 拼接复验** | **`126/126 PASS`（`780/780` 分片 0 漂移）** | `results/node_validation_report.json` |
| **14 步流式黄金前缀** | **`14/14 PASS`** | `results/node_validation_report.json` |
| **穷举合法前缀（3 类切分 + 18 负向对照）** | **`95,319/95,319 PASS`（`16,011` 前缀误判保持 `0`、`18/18` 负向拒绝）** | `results/exhaustive-prefix-report.json` |
| **R1 静态语义专项 + EBNF 一致性矩阵** | **`51/51 PASS` + `17/17 PASS`** | `results/static-semantics-report.json` / `grammar-conformance-report.json` |
| **规范断言字段消费覆盖率** | **`39/39` 消费（`unconsumedNormativeCount = 0`）** | `results/assertion-field-coverage-report.json` |
| **Python 独立跨语言校验** | **`168/168 AST PASS`（含双向布尔断言独立核验）** | `results/python_cross_language_report.json` |
| **防自证变异测试（22 原 + 16 R1 + 7 R2）** | **`45/45 KILLED`** | `results/mutation-test-report.json` |
| **端到端 `verify_all.py` 隔离副本篡改证明** | **`3/3 KILLED`**（`IUI-C097.continuation`、`IUI-C001.expectedRecovery.mode`、`IUI-C126.jsExecutionForbidden` 均令 Node+Python 双失败且退出码 `1`） | `results/mutation-test-report.json` |
| **13 阶段能力矩阵 + 全仓静态/DDD 门禁** | **`PASS`（`0` 生产代码改动）** | `results/phase01_validation_report.json` |

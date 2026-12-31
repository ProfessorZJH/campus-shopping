# 21 — 静态语义加固、组件类型系统与 EBNF 一致性矩阵（P01-02 / P01-04 / P01-05）

- **对应审查项**：`P01-02`（派生计算间接副作用）、`P01-04`（组件静态类型验证）、`P01-05`（EBNF、状态规范与实际识别行为统一）
- **机器可读报告**：
  - `scripts/intelligent-ui-reconstruction/phase-01/results/static-semantics-report.json`（`51 / 51` 通过）
  - `scripts/intelligent-ui-reconstruction/phase-01/results/grammar-conformance-report.json`（`17 / 17` 产生式组正反例全通过）
- **复现命令**：`node scripts/intelligent-ui-reconstruction/phase-01/src/run_static_semantics_tests.mjs`

---

## 1. P01-02：作用域感知调用图与单调不动点间接副作用分析

### 1.1 算法机制与终止性证明（`static_analyzer.mjs`）
在基准 `bddba1a3` 中，`static_analyzer.mjs` 仅通过单跳名称集合预扫描直接含 `.value` 写入的顶层函数，导致两层以上间接调用（`g -> f -> x.value++`）逃逸。R1 将其整体替换为三阶段静态分析：

1. **词法作用域函数符号表（`fnGraph`）**：为每个函数声明、`const f = () => ...`、`const f = function() ...`（含嵌套块内局部函数与 `scope="document"` 跨块函数）分配唯一 `fnId`（不按平面函数名碰撞），并解析顶层/块内 `const alias = f` 常量别名链。
2. **遮蔽感知的响应式根解析（`resolveReactiveRoot`）**：对任意赋值、自增、`delete`、状态数组原地变异（`push`/`pop`/`splice`/`sort`/`reverse` 等）或 `Object.assign(target, ...)`，严格沿词法作用域栈向上查找根标识符：
   - 若被局部变量遮蔽（如 `const x = { value: 1 }; x.value++;`），解析结果属 `level === 'local'`，**判定为纯局部计算（允许）**；
   - 若指向外层 `state`/`derived`/`resource`（含局部别名 `const ref = items.value; ref.push(3)`），判定为**直接状态变异**；
   - 对无法静态证明纯度的动态调用（回调形参 `cb()`、数组计算下标调用 `fns[0]()`、未知用户对象方法、`let` 可变函数变量、高阶函数返回值调用 `makeFn()()`），在当前阶段采取**保守静态拒绝策略（`unprovableDynamic = true -> IUI-E305`）**；
   - 对标准 ES2022 纯高阶数组方法（如 `map`/`filter`/`reduce`/`forEach`）仍递归追踪其函数标识符回调实参（如 `items.value.forEach(bump)`）。
3. **有限格单调不动点传播（`propagateFnGraphFixedPoint`）**：在 `fnGraph` 有向调用图上迭代传播 `(mutatesState, callsBatch, unprovableDynamic, reactiveReadDeps)` 直至无状态变化。因函数节点数与状态集合有限且单调递增，**即使存在自递归或互相递归环路（`a <-> b`）也保证有限步必然终止**，绝不无限递归。

### 1.2 静态分析与 Phase 03 运行时约束的明确边界
- **Phase 01 / 02 静态分析职责**：零执行提前阻断直接写入、任意层数静态可达间接写入、别名数组原地变异及不可证动态调用，给出精确调用链诊断（如 `g -> f`）。
- **Phase 03 QuickJS-NG 运行时职责**：在 `derived()` 与渲染表达式实际求值期间强制开启**只读写屏障（Runtime Write-Barrier）**，确保任何动态绕过（如动态计算属性或未来放开受控纯高阶函数时）均无法在只读求值期写入任何状态槽位。

### 1.3 P01-02 正反例实测矩阵（`18 / 18 PASS`）

| 编号 | 测试场景 | 规范预期 | 实测结果 | 诊断码 |
| :--- | :--- | :---: | :---: | :---: |
| `SEM-P02-01` | `derived()` 内直接写 `x.value++` | 拒绝 | **PASS** | `IUI-E305` |
| `SEM-P02-02` | 1 层间接写入（`f -> x.value++`） | 拒绝 | **PASS** | `IUI-E305` |
| `SEM-P02-03` | 2 层间接写入（审查原反例 `g -> f -> x.value++`） | 拒绝 | **PASS** | `IUI-E305` |
| `SEM-P02-04` | 5 层间接写入链（`f5 -> f4 -> f3 -> f2 -> f1 -> x.value += 1`） | 拒绝 | **PASS** | `IUI-E305` |
| `SEM-P02-05` | 箭头函数多层间接写入（`stepB -> stepA -> x.value = 9`） | 拒绝 | **PASS** | `IUI-E305` |
| `SEM-P02-06` | `const alias = f` 常量函数别名间接写入 | 拒绝 | **PASS** | `IUI-E305` |
| `SEM-P02-07` | 跨 `scope="document"` 文档块变异辅助函数调用 | 拒绝 | **PASS** | `IUI-E305` |
| `SEM-P02-08` | 纯函数多层调用（`computeFinal -> round2 -> addTax`） | **允许** | **PASS** | — |
| `SEM-P02-09` | 纯互相递归环路（`isEven <-> isOdd`）无死循环 | **允许** | **PASS** | — |
| `SEM-P02-10` | 含副作用的互相递归环路（`a <-> b`）无死循环且拒绝 | 拒绝 | **PASS** | `IUI-E305` |
| `SEM-P02-11` | 局部变量遮蔽同名状态（`const x = { value: 1 }; x.value++`） | **允许** | **PASS** | — |
| `SEM-P02-12` | 本地累加变量循环计算（`let acc = 0; for (...) acc += n`） | **允许** | **PASS** | — |
| `SEM-P02-13` | 本地副本排序（`[...items.value].sort` 与 `slice().sort`） | **允许** | **PASS** | — |
| `SEM-P02-14` | 通过本地别名原地变异状态数组（`const ref = items.value; ref.push(3)`） | 拒绝 | **PASS** | `IUI-E305` |
| `SEM-P02-15` | 经辅助函数只读访问多个响应式状态 | **允许** | **PASS** | — |
| `SEM-P02-16` | 同名不同作用域：内层纯 `helper` 遮蔽外层变异 `helper` | **允许** | **PASS** | — |
| `SEM-P02-17` | 同名不同作用域：内层变异 `helper` 遮蔽外层纯 `helper` | 拒绝 | **PASS** | `IUI-E305` |
| `SEM-P02-18` | 静态不可证纯度的动态调用（`const fns = [bump]; fns[0]()`） | 保守拒绝 | **PASS** | `IUI-E305` |

---

## 2. P01-04：以组件注册表为唯一真源的静态与动态类型验证（`17 / 17 PASS`）

`static_analyzer.mjs::inferStaticExprType` 与 `validatePropStaticType` 100% 驱动自 `spec/component-registry.json`（零针对反例的硬编码），覆盖全部 10 类值域（`number` / `string` / `boolean` / `enum` / `array` / `object` / `state_signal` / `event callback` / `resource_handle` / `any_json` + 三元联合类型）：

| 编号 | 验证类别与样例 | 预期 `staticTypeStatus` / 结论 | 实测结果 |
| :--- | :--- | :--- | :---: |
| `SEM-P04-01` | 审查原反例 `<Slider min="abc" max={false} />` | `min`: `STATIC_INVALID`, `max`: `STATIC_INVALID` (`IUI-E204`) | **PASS** |
| `SEM-P04-02` | 错误布尔字面量 `<Card elevated="yes"><Button disabled={123}>` | `STATIC_INVALID` (`IUI-E204`) | **PASS** |
| `SEM-P04-03` | 非法枚举值与错类型 `<Button variant="neon" size={99}>` | `STATIC_INVALID` (`IUI-E204`) | **PASS** |
| `SEM-P04-04` | 非允许空值 `<Slider min={null} max={undefined} />` | `STATIC_INVALID` (`IUI-E204`) | **PASS** |
| `SEM-P04-05` | 非法事件绑定 `<Button onClick={123}>` | 拒绝 (`IUI-E206`) | **PASS** |
| `SEM-P04-06` | `bind` 绑定只读 `derived`（`<Slider bind={d} />`） | `STATIC_INVALID` (`IUI-E304`) | **PASS** |
| `SEM-P04-07` | `bind` 信号初值类型不匹配（`<Slider bind={strState} />`） | `STATIC_INVALID` (`IUI-E204`) | **PASS** |
| `SEM-P04-08` | 错误数组属性 `<Select options="not-an-array" />` | `STATIC_INVALID` (`IUI-E204`) | **PASS** |
| `SEM-P04-09` | 错误资源句柄 `<ResourceView resource={123} />` | `STATIC_INVALID` (`IUI-E406`) | **PASS** |
| `SEM-P04-10` | 三元联合含非法分支 `variant={ok.value ? "primary" : "bogus"}` | `STATIC_INVALID` (`IUI-E204`) | **PASS** |
| `SEM-P04-11` | 三元联合全合法分支 `variant={ok.value ? "primary" : "danger"}` | `STATIC_VALID`（允许） | **PASS** |
| `SEM-P04-12` | 合法数字表达式 `min={0} max={100 + 50} step={Math.max(1, 5)}` | `STATIC_VALID`（允许） | **PASS** |
| `SEM-P04-13` | 合法动态状态与函数调用 `value={limit.value} max={cap(limit.value)}` | **`RUNTIME_VALIDATION_REQUIRED`**（允许并登记运行时校验需求） | **PASS** |
| `SEM-P04-14` | 缺失必填属性 `<Select label="取餐点" />` | 拒绝 (`IUI-E204`) | **PASS** |
| `SEM-P04-15` | 全部具备默认值的组件 `<Slider />` | 允许 (`COMMITTED`) | **PASS** |
| `SEM-P04-16` | 常量字符串标识符传入数字属性 `const BAD_MIN = "oops"; <Slider min={BAD_MIN} />` | `STATIC_INVALID` (`IUI-E204`) | **PASS** |
| `SEM-P04-17` | `.map()` 嵌入 JSX 内错误属性类型 `<Slider key={r.id} min="bad" />` | `STATIC_INVALID` (`IUI-E204`) | **PASS** |

---

## 3. P01-05：EBNF、内建原语参数、`const` 不可变与渲染纯度统一（`16 / 16 PASS`）

四项独立审查反例全部修复并纳入回归，同时对全部内建原语与四类上下文完成闭环：

| 审查反例 / 规则 | 输入样例 | 基准 `bddba1a3` | R1 实测结果 |
| :--- | :--- | :---: | :---: |
| `state` 参数数量 | `const x = state(0, 1);` / `const x = state();` | 误放行 | 拒绝 **`IUI-E304`** |
| `derived` 零参契约 | `const d = derived((v) => v);` / `derived(() => 1, 2)` | 误放行 | 拒绝 **`IUI-E304`** |
| `const` 禁止重赋值 | `const k = 1; k = 2;` / `k++;`（`let` 仍允许） | 误放行 | 拒绝 **`IUI-E401`** |
| JSX 展示表达式纯度 | `<Text>{x.value++}</Text>` / `<Text>{g()}</Text>` / `<Slider min={x.value++} />` | 误放行 | 拒绝 **`IUI-E305`** |
| 顶层初始化副作用 | `const x = state(0); x.value = 5;` | 误放行 | 拒绝 **`IUI-E304`** |
| `batch` 参数与位置 | `batch((v) => ...)` / `derived(() => batch(...))` | 漏检 | 拒绝 **`IUI-E304`** / **`IUI-E305`** |
| `resource` 参数上限 | `resource("catalog.sku", { skuId: "s1" }, "extra")` | 漏检 | 拒绝 **`IUI-E406`** |
| 事件事务继续允许 | `<Button onClick={() => { x.value++; bump(); }}>` 及 `.map()` 内事件 | 允许 | **继续允许（`COMMITTED`/`ELIGIBLE`）** |

---

## 4. EBNF — Acorn — 静态语义三层职责分工与一致性矩阵（`17 / 17 PASS`）

`spec/language.ebnf` 不再仅通过产生式数量/可达性自证，而是经 `grammar-conformance-report.json` 将全量 **17** 组核心产生式逐项映射至职责分层、代码实现与正反例实测：

- **词法与外层结构层（`lexer_parser.mjs` + `utf8_source.mjs`）**：负责 `Document`、`UTF8_BOM`、`MarkdownFencedCode`、`MarkdownInlineCode`、`MarkdownEscape`、`MarkdownRawHtmlTag`、`JavaScriptBlock`、`JsBlockHeader`、`JSXElement`/`JSXFragment`、`JSXAttribute`、`SyntheticAutoClose` 与错误恢复同步点；
- **标准 ES2022+JSX 语法层（锁定 `acorn@8.14.1` + `acorn-jsx@5.3.2`）**：负责 `JsProgram`、`JsStatement`、`JsExpr`（含运算符优先级、ASI、控制流、解构/展开、内嵌 JSX）的真实 ESTree 语法解析；
- **静态语义与契约层（`static_analyzer.mjs` + `component-registry.json`）**：负责 `StateDeclStmt`/`DerivedDeclStmt`/`ResourceDeclStmt` 的 `const` 与参数数量约束、`const` 不可重赋值、四层上下文纯度与调用图不动点传播、作用域隔离（`IUI-E301..E303`）、组件静态类型验证（`STATIC_VALID`/`STATIC_INVALID`/`RUNTIME_VALIDATION_REQUIRED`）与安全白名单（`IUI-E401..E406`）。

全部 **`17 / 17`** 产生式组正例与反例实测全部通过（详见 `scripts/intelligent-ui-reconstruction/phase-01/results/grammar-conformance-report.json`）。

# 06 — 安全有界 JavaScript 语言子集规范

> **归属声明**：使用模型熟知的标准 JavaScript 编写交互程序是 OpenAI 官方公开原则（`OFFICIAL_FACT`）；以下基于 **ECMAScript 2022（ECMA-262 13th Edition，严格模式）** 裁剪的安全有界子集及逐项限制说明为本项目规范决策（`PROJECT_DECISION`）。

---

## 1. 设计红线：绝不退回低表达能力 DSL

`IUI Language Specification v1.0` 严禁将自研 JSON DSL、OpenUI Lang 调用链、固定模板选择器或 `actionId` 路由表作为模型输出主语言。模型 **`MUST`** 能够在 `:::js ... :::` 与 JSX `{expr}` 内自由编写可验证的标准 JavaScript 算法，覆盖全部 **25 项必需表达能力**（第 7 节）：

| # | 能力类别 | 规范支持语法 | 语料/示例验证 |
| :-: | :--- | :--- | :--- |
| 1–2 | 变量与局部变量声明 | `const`、`let`（块级作用域，严禁 `var` 提升泄漏） | `IUI-C023`–`C032` |
| 3–5 | 算术、比较、逻辑、条件表达式 | `+ - * / % **`、`=== !== < <= > >=`、`&& \|\| ?? !`、三元 `c ? a : b`、可选链 `?.` | `IUI-C023`, `IUI-C058` |
| 6–8 | 函数、箭头函数、受控闭包 | `function f(...) {}`、`(...) => ...`、默认参数、剩余参数 `...args`、词法闭包 | `IUI-C032`, `IUI-C036` |
| 9–12 | 数组、对象、解构、展开 | `[...]`、`{...}`、数组/对象解构（含默认值）、数组/对象展开 `[...a, x]` / `{ ...o, k }` | `IUI-C024`, `IUI-C025` |
| 13–17 | 高阶数组变换与纯排序 | `map`、`filter`、`reduce`、`find`、`findIndex`、`some`、`every`、`includes`、`slice`、`[...arr].sort(...)` | `IUI-C026`–`C028` |
| 18–19 | 受限循环与纯计算函数 | `for`、`for...of`、`while`、`do...while`、`switch/case`、`break`/`continue`、`try/catch/finally`（Phase 03 施加指令/时间片硬配额） | `IUI-C029`–`C031` |
| 20–22 | 响应式状态、派生状态、事件回调 | `state(init)`、`derived(() => pureExpr)`、`batch(() => ...)`、`onClick`/`onChange`/`onSubmit`/`onSort` | `IUI-C033`–`C036` |
| 23–25 | 历史栈、撤销/重做、非线性多变量算法 | 不可变快照 `past`/`future` 栈、比例锁定重分配求解器、分段满减/封顶/运费悬崖、三角函数物理采样 | `EX03`–`EX06`, `EX12`, `IUI-C059`–`C063` |

### 允许的纯标准内建符号白名单（`SAFE_BUILTINS`）
`Math`、`Number`、`String`、`Boolean`、`Array`、`Object`（排除反射/原型修改方法）、`JSON`（`parse`/`stringify`）、`Map`、`Set`、`Intl`、`parseInt`、`parseFloat`、`isNaN`、`isFinite`、`Infinity`、`NaN`、`undefined`、`state`、`derived`、`batch`、`resource`、`catalog`（只读快照命名空间）。

---

## 2. 受限语法逐项说明（影响、原因与替代方式）

每项语法限制均遵循第 7 节透明度要求，明确说明限制原因、替代写法及是否阻塞复杂任务：

| 禁用语法 / 能力 | 诊断码 | 加入限制的原因 | 对安全或增量编译的帮助 | 标准 JS 替代方式 | 是否阻塞历史复杂任务 (`C01`–`C04`, `H03`) |
| :--- | :---: | :--- | :--- | :--- | :---: |
| `var` 声明 | `IUI-E401` | 函数提升与重复声明易引发跨块遮蔽和作用域模糊 | 保证清晰块级词法作用域与静态重复声明检查 | `const` / `let` | **否** |
| `import` / `export` / 动态 `import()` | `IUI-E401` | 模型回复是自包含单文流，不得加载外部模块或触发网络请求 | 阻断任意代码加载与外部依赖供应链风险 | 块内直接定义纯函数；跨块共享用 `:::js scope="document"` | **否** |
| `async` / `await` / `Promise` / `function*` / `yield` / 定时器 | `IUI-E401` / `IUI-E402` | 客户端事件事务要求同步、确定性、可原子回滚；异步数据由服务端 `resource()` 声明式驱动 | 防止竞态状态撕裂、泄漏悬挂微任务及隐式背景死循环 | 同步状态更新 + 声明式 `resource(kind, params)` | **否** |
| `class` / `with` / `debugger` | `IUI-E401` | `with` 破坏静态词法分析；`class` 引入原型链继承复杂度 | 保持纯 JSON 可序列化状态与简单静态作用域树 | 普通对象字面量 + 纯函数 + 闭包 | **否** |
| `eval` / `Function` / `WebAssembly` | `IUI-E402` | 绕过服务端静态 AST 安全检查，允许运行时拼装任意恶意代码 | 守住语法与静态语义安全防线 | 直接编写标准函数与表达式 | **否** |
| `window` / `document` / `globalThis` / `fetch` / `WebSocket` / `localStorage` 等宿主全局 | `IUI-E402` | 阻断 DOM XSS、会话窃取、静默网络外泄与非受控持久化 | 强制与宿主隔离并保证跨平台（Web/iOS/Android）零 DOM 依赖 | 原子组件 JSX + `state()` + `resource()` | **否** |
| `__proto__` / `prototype` / `constructor` / `Proxy` / `Reflect` / `Object.defineProperty` / `Object.setPrototypeOf` | `IUI-E403` | 防止原型链污染、沙箱对象篡改与隐藏 getter 副作用 | 保护不可变快照与运行时容器边界 | 展开拷贝 `{ ...obj }`、`Object.keys/values/entries` | **否** |
| `host.*` / `java.*` 直接交易调用 | `IUI-E404` | 遵守 AI 零交易写权限与 Java/MySQL 唯一成交权威红线 | 杜绝模型绕过人工确认与价格库存复验直接加购下单 | `<AuthoritativeItem>` + `<CommerceIntentBar>` | **否** |

---

## 3. 历史高难复杂任务表达性证明（`C01`–`C04` & `H03`）

在 Phase 00 中暴露出 OpenUI Lang 表达力硬上限的全部 5 类复杂算法，均已使用同一套 `iui-lang/1.0` 通用子集完整写出并通过离线 Acorn ESTree 解析、作用域、纯度与安全校验（零专用业务组件）：
- **`C01`（`EX03` / `IUI-C059`）**：3 滑块固定 200 元 + 任意锁定 + 越界夹紧（`S2=53, S1->200 => (147,53,0)`）+ 零权重回退均分；
- **`C02`（`IUI-C060`）**：7 人多品类差异化分摊矩阵；
- **`C03`（`EX04` / `IUI-C061`）**：不可变 `past`/`future` 历史栈驱动的增删改 + 多步撤销/重做；
- **`C04`（`EX06` / `IUI-C062`）**：显式整包装蛋白口径的多维动态加权评分与纯拷贝排序 `[...scored].sort(...)`；
- **`H03`（`EX05` / `IUI-C063`）**：满 300 减 65、满 200 打 85 折封顶 35 与折后满 120 包邮运费悬崖的非线性 ArgMin 求解器。

*(注：本阶段仅证明语言表达力与静态语义完备性；真实沙箱运行结果留待 Phase 03/07 验收。)*

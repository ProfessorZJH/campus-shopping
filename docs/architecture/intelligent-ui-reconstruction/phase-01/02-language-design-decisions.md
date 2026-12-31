# 02 — 语言核心设计决策与候选方案权衡（`PROJECT_DECISION`）

> 本文严格标明所有自主工程决策（`PROJECT_DECISION`）、其依赖的官方原则（`OFFICIAL_FACT` / `ENGINEERING_INFERENCE`）以及留待后续阶段实测的假设（`UNVERIFIED_HYPOTHESIS`）。**本文所有自研语法选择均不冒充 OpenAI 内部实现。**

---

## 1. 决策一：无外层 `:::iui` 包裹的自由 MDX-like 顶层结构（`PROJECT_DECISION`）

- **否决方案**：沿用 Phase 00 历史 `:::iui ... :::end` 单块包裹协议或 `lead -> ui -> tail` 三段式结构。
- **采用方案**：文档默认处于 `MODE_MARKDOWN`，允许任意数量的 **Markdown 段落**、**`:::js ... :::` 逻辑块**与 **PascalCase JSX 原子组件块（`<Card>` / `<>` 等）**在顶层自由交替，无需任何外层 UI 容器围栏；遗留未转义的 `:::iui` / `:::end` 明确触发 `IUI-E102`。
- **工程依据**：
  1. 彻底根治 Phase 00 `P00-01`（三套历史基线在单向三态机下 100% 将第二个 UI 块泄露进尾部 Markdown）；
  2. 简单纯文本问答（如 `EX01`、`A01`–`A04`、`H01`）实现零协议包裹成本，天然鼓励模型保持纯文本克制；
  3. 与 OpenAI 公开的 MDX-like 流式模型输出思路一致（`OFFICIAL_FACT`）。

---

## 2. 决策二：JavaScript 块分隔符选择 `:::js [header] ... :::`（`PROJECT_DECISION`）

| 候选分隔符 | 优点 | 缺陷与否决原因 |
| :--- | :--- | :--- |
| ```` ```js ... ``` ```` | 模型最常见 | **与 Markdown 教程代码示例发生不可消除的语法冲突**：模型无法在不引入歧义的情况下在回答里展示一段普通 JS 示例代码（直接违反 `EX11` 与第 6 节 L 要求） |
| `<script> ... </script>` | Web 原生标签 | 容易诱导模型输出裸 DOM 操作（`document.getElementById`）并与 Markdown/XSS 禁止原始 `<script>` 安全铁律冲突 |
| `{@logic} ... {/logic}` | 自定义无冲突 | 陌生专有模板语法，违背“优先复用模型熟知语法”原则且不在常规预训练分布中 |
| **`:::js [scope="document" \| block="id"] ... :::`** *(采用)* | 1. 与 ```` ``` ```` / `~~~` Markdown 代码围栏 100% 零冲突；<br/>2. 单遍扫描仅需 5 字节前瞻且**不依赖换行**（支持 `:::js const n = state(0); :::`）；<br/>3. 通过 `scope="document"` 与 `block="id"` 清晰表达跨块共享与多段块内逻辑 | 属于项目自主分隔符（`PROJECT_DECISION`），需在 Phase 07 系统提示词中用简明规则说明（对应 `UNVERIFIED_HYPOTHESIS` `HYP-02`） |

---

## 3. 决策三：响应式状态模型选择 `state()` + `derived()` + `batch()`（`PROJECT_DECISION`）

对照提示词第 8 节提出的候选表达与行业三种主流方案进行系统权衡：

| 评估维度 | 方案 A：`state()` + `derived()` + `batch()` *(采用)* | 方案 B：React `useState()` + 顶层函数重执行 | 方案 C：隐式响应式 `let x = 0`（Svelte 3 风格） |
| :--- | :--- | :--- | :--- |
| **顶层 JS 前置自然度** | **极佳**：直接在控件前的 `:::js` 顶层写 `const count = state(0)`，无需包裹假组件函数 | 较差：标准 React Hooks 禁止在函数组件外调用，需编译器重写为 `__useState("var:x")` | 中等：需区分持久化 UI 状态与临时循环变量 |
| **连续更新与闭包一致性** | **零陈旧闭包**：`count.value++; count.value++;` 始终读取最新值 | 易陷陈旧闭包：`setN(n + 1); setN(n + 1)` 仅加 1 | 无闭包问题，但依赖编译器重写全部赋值语句 |
| **派生纯度与环路静态审计** | **显式可静态校验**：`derived(() => ...)` 直接支持 `IUI-E305`（副作用拒判）与 `IUI-E306`（环路检测） | 无显式派生边界，难以区分重算副作用与纯计算 | `$:` 标签语法与 JS labeled statement 混淆 |
| **批量原子提交与回滚** | 回调内自动隐式事务 + `batch(() => ...)` 显式多态原子提交，抛错整事务回滚 | 依赖外部批处理调度器 | 依赖异步微任务刷新 |
| **双向表单糖衣** | 支持显式 `value={x.value} onChange={...}`（满足 `C01` 耦合回调）与受控 `bind={x}`（需静态校验为可写 `state`） | 仅支持 `value + onChange` | `bind:value` 非标准 JSX 属性语法 |
| **LLM 预训练熟悉度** | 高（广泛见于 Preact Signals、Vue `ref`、Solid、Angular Signals） | 极高（OpenAI 示意图曾以 `useState` 概念示意，`OFFICIAL_FACT`） | 中高 |

- **最终裁决（`PROJECT_DECISION`）**：冻结 **`state(initial)` + `derived(() => expr)` + `batch(() => ...)`** 为 `IUI Language Specification v1.0` 的唯一规范响应式原语。
- **诚实记录假设（`UNVERIFIED_HYPOTHESIS` · `HYP-01`）**：商业通用 API 模型（如 GPT-4.1 / GPT-5 系列）在 `state()/derived()` 与 `useState()` 上的一次生成语法正确率是否存在显著差异，留待 **Phase 07** 真实模型对照实验实测检验，绝不凭主观臆测宣称已验证。

---

## 4. 决策四：作用域默认“块级隔离、显式文档级共享”（`PROJECT_DECISION`）

- **问题根因**：Phase 00 `H02`（双独立计算器）与 `D04`（异父同 Key）实证表明，模型在多小节回答中极易在每个计算器里都自然写出 `const count = state(0); const total = derived(...);`。若默认所有 `:::js` 共享同一全局命名空间，第二个计算器将立即因重名声明报错或串用状态。
- **采用规则**：
  1. 默认 `:::js`（等价于 `:::js scope="block"`）绑定到当前 **UI Block 作用域**（`block:ui-N`）；被非空 Markdown 段落隔开，或前一块已输出 JSX 后再次出现新的默认 `:::js`，均自动开启全新隔离块作用域；
  2. 同一文档内确需跨多个 UI 块共享状态时，**必须显式写入 `:::js scope="document"`**（如 `EX09`）；
  3. 同一块内分两段书写逻辑时，若中间未插 JSX 自动合并至同一块作用域，或用 `:::js block="cart"` 显式关联同一命名块。

---

## 5. 决策五：PascalCase 原子组件 + 严禁裸 HTML 执行（`PROJECT_DECISION`）

- **采用规则**：只有以 ASCII 大写字母开头的 `<ComponentName ...>` 和 `<>...</>` 进入 JSX 模式；所有小写 HTML 标签（`<div>`、`<span>`、`<br>`）绝不作为 JSX 组件解析——危险主动标签（`<script>`、`<iframe>`、`<style>`、`<form>` 等）直接隔离并报 `IUI-E405`，良性标签在 Markdown 中转义为字面文本并报 `IUI-W101`。
- **工程依据**：
  1. 彻底避免 Markdown 中的数学比较（`price < 100`）、自动链接（`<https://...>`）和偶发 `<br>` 误触发 JSX 解析；
  2. 严格守住仓库 `AGENTS.md` 安全底线（禁 `v-html`、禁未受控 HTML 执行）；
  3. 保留 `HtmlSandbox` 组件契约但强制 `enabledInV1: false`（`IUI-E404`），为 **Phase 08** 受控隔离 HTML 扩展预留稳定协议位点（`IUI-ARCH-011`）。

---

## 6. 决策六：拒绝低表达能力 DSL 与预制微工具（`PROJECT_DECISION` + 宪章红线）

依据 Phase 00 实测证据（Baseline B 4 个胖微工具仅通过 `13/30` L1，Baseline C OpenUI Lang 无法表达真实三滑块比例锁定 `C01` 与动态历史栈 `C03`），本规范明确禁止以下路线作为主语言：
- 自研函数式 JSON DSL 或 OpenUI Lang 调用链；
- 固定卡片模板路由或以预注册 `actionId` 替代用户侧算法；
- 为每个复杂场景新增 `CampusBudgetRebalancer` / `CampusUndoEditor` 等专用业务组件。

# 10 — 平台无关原子组件与 JSX 契约规范

- **机器可读 Schema**：[spec/component.schema.json](spec/component.schema.json)（JSON Schema Draft 2020-12）
- **规范组件注册表**：[spec/component-registry.json](spec/component-registry.json)（共 **29** 个契约定义：14 项核心原子代表组件 + 3 项辅助排版反馈 + 8 项受控 SVG 矢量原语 + 1 项异步资源视图 + 2 项只读/意图商城边界原语 + 1 项禁用态 Phase 08 HTML 逃生舱占位契约）
- **归属声明**：低层原子组件配强零属性默认样式、跨平台原生渲染是 OpenAI 公开原则（`OFFICIAL_FACT`）；以下具体组件清单、属性令牌与电商权威绑定规则为本项目契约设计（`PROJECT_DECISION`）。**本阶段仅冻结契约，不在前端实现任何 Vue 组件。**

---

## 1. 十项不可违背的组件契约红线（第 11 节）

1. **视觉类属性具备强默认值**：`gap="md"`、`padding="md"`、`variant="secondary"`、`tone="neutral"`、`elevated=true` 等，确保 `<Card><Heading>标题</Heading><Slider /></Card>` 零样式参数即可呈现高质量原生视觉。
2. **禁止模型编写 CSS/DOM 布局细节**：全局禁用属性 `disallowedUniversalProps` 明确封禁 `style`、`class`、`className`、`dangerouslySetInnerHTML`、`innerHTML`、`v-html`、`ref`、`onError`、`onLoad`、`javaMethod`、`hostCall` 等（触碰即报 `IUI-E204`）。
3. **商业关键字段零虚假默认值**：所有 `isBusinessCritical: true` 属性（`ResourceView.resource`、`AuthoritativeItem.skuRef`、`AuthoritativeItem.quantity`、`CommerceIntentBar.proposalRef`、`CommerceIntentBar.items`）均强制 `required: true, hasDefault: false`（由 Python 跨语言校验器自动断言拦截）。
4. **禁止绕过组件契约**：严禁通过任意 HTML、任意 CSS 或任意 DOM 属性绕过受控组件目录。
5. **禁止模型指定宿主 Java 方法名**：事件与商业动作仅使用声明式强类型事件或受控意图组件，绝不暴露 Java 类名或方法名。
6. **区分普通计算组件与受控商业操作组件**：通过 `isCommerceAction` 布尔字段显式隔离（全表仅 `CommerceIntentBar` 为 `true`，且其仍不直接写库，仅驱动宿主确认栏）。
7. **区分本地模拟金额与权威锁定价格**：`<Metric format="currency_cny">` 用于本地试算；真实商品单价与库存只能经 `<AuthoritativeItem skuRef={...} />` 与宿主确认栏从 Java 快照展示。
8. **事件名与参数类型强可验证**：每个事件均定义精确 `payloadType` 与 `deliveryMode`（`continuous_coalesceable` 连续可合并 vs `discrete_barrier` 离散因果屏障，直连 Phase 03/06 `MessageCausalQueue`）。
9. **零框架与零 DOM 绑定**：Schema 与注册表中不含任何 Vue、React、HTMLElement 或 CSS 类名对象。
10. **面向跨平台原生渲染器**：语义设计令牌与无障碍角色（`defaultRole`、`labelSource`、`keyboardNavigable`）可直接映射 Web（Vue 3）、iOS（SwiftUI）与 Android（Jetpack Compose）。

---

## 2. 代表性原子组件契约总表（全 29 项）

| 组件名 | 分类 | 必填属性 | 代表可选属性（含默认） | 强类型事件与投递模式 | 插槽 / 双向绑定 / 能力要求 |
| :--- | :---: | :--- | :--- | :--- | :--- |
| **`Text`** | `typography` | — | `variant="body"`, `tone="neutral"`, `size="md"`, `weight="regular"` | — | `children: mixed` |
| **`Heading`** | `typography` | — | `level=3`, `tone="neutral"`, `align="start"` | — | `children: mixed` |
| **`Stack`** | `layout` | — | `gap="md"`, `align="stretch"`, `direction="vertical"`, `padding="none"` | — | `children: mixed` |
| **`Row`** | `layout` | — | `gap="sm"`, `align="center"`, `justify="start"`, `wrap=true` | — | `children: mixed` |
| **`Card`** | `layout` | — | `title`, `subtitle`, `tone="neutral"`, `padding="md"`, `elevated=true` | — | 具名插槽：`header`, `footer` |
| **`Button`** | `input` | — | `variant="secondary"`, `size="md"`, `disabled=false`, `loading=false` | `onClick(): void` (`discrete_barrier`) | `children: mixed` |
| **`Slider`** | `input` | — | `label`, `min=0`, `max=100`, `step=1`, `value`, `bind`, `unit=""` | `onChange(number)` (`continuous_coalesceable`) | `valueBinding + bind(number)` |
| **`Input`** | `input` | — | `label`, `placeholder=""`, `type="text"`, `value`, `bind`, `maxLength=200` | `onChange(string)` (`continuous`), `onSubmit(string)` (`discrete`) | `valueBinding + bind(string)` |
| **`Checkbox`** | `input` | — | `label`, `checked`, `bind`, `disabled=false` | `onChange(boolean)` (`discrete_barrier`) | `valueBinding + bind(boolean)` |
| **`Select`** | `input` | `options` | `label`, `value`, `bind`, `placeholder="请选择"` | `onChange(string)` (`discrete_barrier`) | `valueBinding + bind(string)` |
| **`Tabs`** | `layout` | `items` | `value`, `bind`, `ariaLabel` | `onChange(string)` (`discrete_barrier`) | 具名插槽：`panel` + `bind(string)` |
| **`Metric`** | `data_display` | `label`, `value` | `unit=""`, `delta`, `tone="neutral"`, `format="plain"` | — | `children: none` |
| **`Table`** | `data_display` | `columns`, `rows` | `caption`, `compact=false`, `sortable=false`, `emptyText="暂无数据"` | `onSort({columnKey,direction})` (`discrete`) | `children: none` |
| **`Chart`** | `visualization` | `type`, `data`, `xKey`, `yKeys` | `title`, `height=240`, `showLegend=true` | — | `type: bar\|line\|donut\|scatter` |
| **`Divider`** | `layout` | — | `label`, `orientation="horizontal"`, `spacing="md"` | — | `children: none` |
| **`Badge`** / **`Alert`** | `data_display` | — | `tone`, `variant` / `title` | — | 轻量语义反馈原语 |
| **`Svg` + `Path`/`Polyline`/`Circle`/`Line`/`Rect`/`G`/`SvgText`** | `vector_graphics` | 依几何必填（如 `viewBox`, `d`, `points`） | `stroke`, `strokeWidth`, `fill`, `opacity` | — | `Svg`/`G` 仅限矢量子标签（`svg_children_only`），禁 `<script>`/`<foreignObject>` |
| **`ResourceView`** | `async_resource` | `resource` *(商业/资源必填)* | `aspectRatio="4:3"`, `alt`, `fallbackText`, `errorText` | — | 能力：`readonly_resource_prefetch`；骨架占位防 CLS |
| **`AuthoritativeItem`** | `commerce_authority` | `skuRef`, `quantity` *(无默认值)* | `selected=true`, `showStock=true` | `onQuantityChange(number)`, `onToggleSelect(boolean)` (`discrete`) | 能力：`readonly_catalog_snapshot`；只读展示权威价与库存 |
| **`CommerceIntentBar`** | `commerce_authority` | `proposalRef`, `items` *(无默认值)* | `label="核对权威报价并加入购物车"` | — | `isCommerceAction=true`；能力：`commerce_draft_intent`（仅唤起宿主确认，零直接交易写入） |
| **`HtmlSandbox`** *(v1 禁用)* | `isolated_extension` | `srcDoc`, `title` | `height=320` | — | `enabledInV1=false`；能力：`isolated_html_extension`（Phase 08 专用，v1 报 `IUI-E404`） |

---

## 3. R1 新增：基于注册表唯一真源的静态与动态属性类型验证策略（P01-04）

所有属性类型校验均**严格以 `spec/component-registry.json` 为唯一权威来源（SSOT）**，严禁按反例硬编码特判。离线静态分析器为每个完整属性节点标注 `Attribute.staticTypeStatus`（见 [spec/ast.schema.json](spec/ast.schema.json)）：

| 状态枚举 | 判定语义 | 处理行为 | 典型样例 |
| :--- | :--- | :--- | :--- |
| **`STATIC_VALID`** | 字面量、常量标识符、纯算术/布尔表达式或三元联合成员全部可静态证明符合注册表 `valueType` / `enumValues` / `bindValueType` | 静态放行，标记 `COMMITTED` | `<Slider min={0} max={100 + 50} />`, `<Button variant={ok.value ? "primary" : "danger"} />` |
| **`STATIC_INVALID`** | 静态阶段即可确定与注册表类型不兼容（含错误数字/布尔/枚举/数组/对象/非允许 `null`/`undefined`、错误 `bind` 目标或绑定值类型不匹配、非 `resource()` 字面量传给 `resource_handle`、三元联合含非法分支） | 立即拒绝并产出规范错误诊断（`IUI-E204` / `IUI-E304` / `IUI-E406`），`executionEligibility="BLOCKED_INVALID"` | `<Slider min="abc" max={false} />`, `<Select options="bad" />`, `<ResourceView resource={123} />` |
| **`RUNTIME_VALIDATION_REQUIRED`** | 属性值为动态状态读取（如 `budget.value`）、运行期函数返回值（如 `cap(limit.value)`）或动态对象成员，静态阶段无法穷尽其运行期值域 | 静态阶段允许通过，同时在 AST `staticTypeStatus` 中显式登记“需 Phase 03/05 运行时复核”，**不得误宣称已静态类型安全** | `<Slider value={budget.value} max={cap(budget.value)} />`, `<AuthoritativeItem skuRef={resolveRef(row.skuId)} quantity={row.qty} />` |
| **`NOT_APPLICABLE`** | `key` 标识属性、未闭合流式 `PENDING` 属性或未知组件回退路径 | 按各自专用规则处理 | `key={item.id}` |

> **嵌入 JSX 一致性**：位于 `.map((r) => <Slider key={r.id} min="bad" />)` 表达式内的嵌套 JSX 组件执行与顶层 JSX **完全相同**的注册表静态类型校验。

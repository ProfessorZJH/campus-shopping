# 03 — 受控可组合组件目录（24 组件生产规范）

所有生产组件定义于 `frontend/src/genui/protocol/catalogSpec.ts`，并与 `ai-service/app/genui_omega.py` 保持跨层自动化测试强一致。所有组件均为**原生 Vue 3 SFC / 模板节点**，零 `v-html`、零任意 CSS/JS 注入、零动态模板编译。

## 1. 组件分层总览（共 24 个受控组件）

### A. 基础布局组件（6 个）

| 组件名 | 核心参数 | 动态组合能力 |
| :--- | :--- | :--- |
| `Stack` | `children, gap("sm"\|"md"\|"lg")` | 纵向编排主容器，支持任意嵌套组合与信息流顺序控制 |
| `Grid` | `children, columns(1\|2\|3), gap` | 响应式多列网格，移动端自动折叠为单列避免横向溢出 |
| `Section` | `title, subtitle?, children` | 语义分区标题 + 子组件容器，避免所有内容无脑套独立卡片 |
| `Group` | `label, children, badge?` | 轻量分组容器（如“饮品区”“零食区”“方案 A/B”） |
| `Tabs` | `tabs([{label, content}])` | 多方案/多视角切换（如预算优先 vs 同店优先、概览 vs 参数对比），本地瞬时切换零 LLM 调用 |
| `Divider` | `label?` | 轻量视觉分隔线 |

### B. 信息表达组件（7 个）

| 组件名 | 核心参数 | 安全与权威约束 |
| :--- | :--- | :--- |
| `Heading` | `text, level(2\|3\|4)` | 纯文本插值，强制长度截断 |
| `Text` | `content, tone("default"\|"muted"\|"accent")` | 纯文本插值，支持与业务组件自由交错 |
| `Badge` | `label, tone("neutral"\|"success"\|"warning"\|"danger")` | 限长徽章（≤24 字符） |
| `Notice` | `title, content, tone("info"\|"success"\|"warning"\|"danger")` | 约束冲突提示、缺货替换说明、不可行方案原因解释、权限拒绝提示 |
| `Metric` | `label, value, hint?` | 关键决策指标（人均花费、节省金额、件数等） |
| `Progress` | `label, value, max, tone?` | 可视化进度条（预算占比、人数覆盖率） |
| `Citation` | `title, docIds([docId])` | **仅允许引用 Java `authority.citationsByDocId` 白名单中的已授权文档**，过滤越权或虚构 `docId` |

### C. 校园购物业务组件（9 个）

| 组件名 | 实现位置 | 核心能力与权威绑定 |
| :--- | :--- | :--- |
| `ProductCard` | `OmegaProductCard.vue` | 单品主推/替代卡片；价格/库存/规格/图片/门店名 100% 读取 `authority.itemsBySku[skuId]`；内置数量 `+/-`、勾选、锁定、换一款与详情入口 |
| `ProductShelf` | `OmegaNodeRenderer.vue` + `OmegaProductCard.vue` | 同类多品横向/网格货架（如备选商品区、补货替代区），每项分配独立 `slotId` |
| `ProductGroup` | `OmegaNodeRenderer.vue` + `OmegaProductCard.vue` | 面向多人/多品类采购的命名分组（如“6人观影饮品组”“无辣零食组”），支持每 SKU 初始数量、推荐理由、徽章与默认锁定集 |
| `CompareGrid` | `OmegaCompareGrid.vue` | 2～N 款商品多维度对比矩阵（单价、规格、门店、库存、结构化属性）；桌面端表格 + 移动端横向安全滚动；支持高亮推荐项 |
| `BudgetPanel` | `OmegaBudgetPanel.vue` | 实时计算当前选中槽位的权威总价（整数分）、预算余额/超支状态、同店/跨店统计，内置 `-¥5 / 滑块 / +¥5` 本地即时调预算（0 LLM） |
| `ConstraintSummary` | `OmegaNodeRenderer.vue` | 结构化展示已识别并核对的业务约束（预算、无糖、不辣、人数、同店）及满足状态 |
| `ClarifySelector` | `OmegaNodeRenderer.vue` | 需求模糊时（如“明天出去玩买点东西”）给出可点击澄清选项芯片，点击直接发起下一轮精准导购 |
| `ProposalSummary` | `OmegaNodeRenderer.vue` | 方案总览摘要（实时绑定选中总价、件数、门店数与节省提示） |
| `ActionBar` | `OmegaActionBar.vue` | 主确认加购按钮（严格绑定 `commitReady && !streaming && proposalId`）、优先同店开关、快捷追问芯片；文案明确提示“确认后仅加入购物车，不会自动下单或付款” |

### D. 可交互基础控件（2 个 + 业务内聚控件）

| 组件名 / 内聚控件 | 交互行为 | 是否触发 LLM |
| :--- | :--- | :--- |
| `ChoiceGroup` | 本地单选偏好组（如口味/场景/预算档位），支持本地状态记录或快捷追问 | 仅用户显式点追问时触发 |
| `Toggle` | 本地布尔开关（如 `sameStoreOnly` 优先同店自提），即时更新提示与计算视图 | 否（纯本地） |
| 内聚控件：`QuantityStepper` / `LockAction` / `ReplaceAction` / `BudgetInput` | 直接内聚在 `OmegaProductCard` 与 `OmegaBudgetPanel` 中，避免过度碎片化拆件；数量调整、锁定、预算滑块均 0 LLM | 仅“换一款”需重检索时触发追问 |

## 2. 禁止组件黑名单（双端拦截）

以下伪造交易/危险执行类组件在 **Java `GenUiBlockHydrator.java` 与前端 `guardrails.ts` 双端同时拦截**，绝不允许模型自行构造：

- `OrderStatus`、`PaymentConfirm`、`CheckoutDirect`、`AdminAction`、`Html`、`Script`、`Iframe`、`RawHtml`、`CustomCode`、`SqlQuery`、`HttpRequest`。

## 3. 局部故障隔离机制

`OmegaNodeRenderer.vue` 在每个递归子树边界注册 `onErrorCaptured` 钩子：
- 若单个子节点因意外数据或组件渲染报错，仅该节点局部降级为简洁的提示占位，**不摧毁兄弟节点与整条回答**；
- `openuiParser.ts` 对未知组件与黑名单组件执行静默剪枝并计入 `droppedNodes`，保留合法兄弟树继续正常渲染。

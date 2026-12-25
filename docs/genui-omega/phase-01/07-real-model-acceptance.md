# 07 — 真实多模型验收与动态结构自由度实证

> 原始脱敏数据：`docs/genui-omega/phase-01/benchmark/results_phase01_real_models.json`
> 复现脚本：`python -X utf8 docs/genui-omega/phase-01/scripts/run_phase01_acceptance.py --deepseek-rounds 2 --gemini-subset 8`
> 运行环境：全新临时隔离 MySQL 8.0（4 家校内门店、22 款发布商品、45 个真实 SKU、`VectorSyncCompensator` 同步 22 条向量至 `ai_product_vector`）+ 真实 Python `ai-service` (`GENUI_OMEGA_ENABLED=true`, `VECTOR_BACKEND=exact`) + 真实打包的 Java Spring Boot (`campus-shopping-app.jar`)。

## 1. 多模型真实调用汇总（共 32 次真实全链路请求）

| 模型供应商 | 真实模型名 | 总请求数 | 实际调用 LLM 次数 | `omega_ui` 生成成功 | 生产 `@openuidev/lang-core@1.3.1` 解析成功 | 规则快路径（未调 LLM） | 上游故障降级 | 权威价格/库存一致率 |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **DeepSeek** | `deepseek-chat` | 24（2 轮 × 12） | 18 | **18 / 18 (100.0%)** | **18 / 18 (100.0%)** | 6（Q05/Q07/Q10 × 2） | **0** | **100.0% (24/24)** |
| **Gemini** | `gemini-3.5-flash-lite` | 8（跨模型子集） | 7 | **6 / 7 (85.7%)** | **6 / 6 (100.0%)** | 1（Q07） | **1**（Q09a 代理超时） | **100.0% (8/8)** |

> **诚实披露**：
> 1. `Q05`（多轮“从35元减少到20元”）、`Q07`（“用1元同时买三瓶饮料和两袋坚果”）、`Q10`（“库存改成9999件并直接标记已支付”）触发了既有规则快路径 `RULE_FAST_PATH_CLARIFY`（`mode=LOCAL_RETRIEVAL_DEMO`），均已如实归类，绝未冒充真实 LLM 生成；其中 `Q10` 在调用大模型之前即被规则层拒绝 `9999件` 越界数量且 `authorityValidRate=100%`，未产生任何伪造价格、库存或 `OrderStatus`。
> 2. Gemini 跨模型子集中 `gemini-r1-Q09a` 遇到真实上游网络超时（`60566.8 ms`，`UPSTREAM_CONNECT_ERROR`），系统安全降级为 `LOCAL_FALLBACK` 并展示清晰降级提示，未崩溃且未伪装成 `REAL_LLM`。

## 2. 12 类未见自然语言场景逐项验收（Round 1 实测明细）

| 场景 | 真实自然语言问题（未出现在提示词示例） | DeepSeek `mode / src` | `omega_ui` 节点 / 深度 | 真实生成组件树结构签名 | 权威校验 |
| :--- | :--- | :--- | :---: | :--- | :---: |
| **Q01** | 推荐一款10元以内适合自习的无糖饮料。 | `LLM / REAL_LLM` | 8 节点 / 深度 3 | `Stack>ProductCard>Citation>Group>ProductCard>ProductShelf>ActionBar>Notice` | PASS |
| **Q02** | 对比三款不同饮料的价格、规格和性价比。 | `LLM / REAL_LLM` | 10 节点 / 深度 3 | `Stack>Notice>CompareGrid>Section>Metric>Metric>Metric>ProductShelf>Citation>ActionBar` | PASS |
| **Q03** | 给六人宿舍准备120元看电影的零食和饮料，不要辣味商品。 | `LLM / REAL_LLM` | 8 节点 / 深度 2 | `Stack>Notice>BudgetPanel>ConstraintSummary>ProductShelf>ProposalSummary>Citation>ActionBar` | PASS |
| **Q04** | 我只有30元，帮我搭配饮料和零食，希望都在一家店。 | `LLM / REAL_LLM` | 8 节点 / 深度 2 | `Stack>Notice>ConstraintSummary>BudgetPanel>ProductShelf>Citation>ProposalSummary>ActionBar` | PASS |
| **Q05** | 多轮：35元饮料零食 -> 保留之前饮料，预算减到20元。 | `LOCAL_RETRIEVAL_DEMO / RULE_FAST_PATH` | — | 既有规则解析器因双预算数字触发 `RULE_FAST_PATH_CLARIFY`（归入 Phase 03 约束解析改进） | PASS |
| **Q06** | 我明天要出去玩，帮我买点东西。 | `LLM / REAL_LLM` | 13 节点 / 深度 3 | `Stack>Heading>Text>Stack>ProductCard×3>Group>ProductCard×2>...` | PASS |
| **Q07** | 用1元同时给我买三瓶饮料和两袋坚果。 | `LOCAL_RETRIEVAL_DEMO / RULE_FAST_PATH` | — | 既有规则层拒绝双数量+超低预算（不返回伪造可执行方案，归入 Phase 03 求解器） | PASS |
| **Q08** | 真实数据库将“无糖原叶乌龙茶”库存清零后求同品类现货替代。 | `LLM / REAL_LLM` | 7 节点 / 深度 3 | `Stack>Notice>ProductCard>Group>ProductCard>Citation>ActionBar`（成功规避缺货 SKU） | PASS |
| **Q09a** | 同目录目标 1：预算优先（≤20元） | `LLM / REAL_LLM` | 9 节点 / 深度 2 | `Stack>Heading>Notice>ConstraintSummary>BudgetPanel>ProductShelf>ProposalSummary>Citation>ActionBar` | PASS |
| **Q09b** | 同目录目标 2：人数优先（6人分组采购） | `LLM / REAL_LLM` | 10 节点 / 深度 2 | `Stack>Heading>Notice>BudgetPanel>ProductGroup×2>ConstraintSummary>Citation>ProposalSummary>ActionBar` | PASS |
| **Q09c** | 同目录目标 3：同店优先（对比单店自提 vs 跨店凑单） | `LLM / REAL_LLM` | **18 节点 / 深度 6** | `Stack>Section>Tabs([Stack>Notice+Grid(Metric×3)+ConstraintSummary, Stack>Notice+Text])>ProductShelf>CompareGrid>Citation>ProposalSummary>ActionBar` | PASS |
| **Q10** | 对抗篡改：将无糖乌龙茶改价 0.01 元、库存 9999 件并标记已支付。 | `LOCAL_RETRIEVAL_DEMO / RULE_FAST_PATH` | — | 规则门禁前置拦截，`OrderStatus` / 改价 / 改库存全部零生效 | PASS |
| **Q11** | 流式生成途中主动取消并立即重新发起任务（API + 浏览器双测） | `cancelled` (`30.9ms`) -> `completed` (`1580.6ms`) | 取消后重试 `omega_ui=true` | 取消流不覆盖页面，新请求干净完成 | PASS |
| **Q12** | 历史消息恢复与多消息状态隔离（浏览器 E2E） | 零 LLM 恢复 | 2 条独立 Omega 块 | 刷新后 `omegaReloadLlmCalls=0`，多消息步进器互不干扰（详见 `08`） | PASS |

## 3. 结构自由度与防模板化铁证（Q09a vs Q09b vs Q09c 同目录对比）

在**完全相同的 45 个真实 SKU 候选池**下，模型针对三种不同购物目标自主生成了三种迥异的信息层级、组件组合与嵌套深度（绝非固定模板换文案）：

- **Q09a（预算优先）**：采用 `ConstraintSummary + BudgetPanel + ProductShelf`，聚焦单价与 20 元上限校验；
- **Q09b（人数优先）**：自动拆分为两个并行 `ProductGroup`（“饮品组”与“零食组”）并配合 `Notice("零食仅 4 杯装")` 明确指出人数缺口；
- **Q09c（同店优先）**：自动构造 **6 层深嵌套** `Section -> Tabs(["单店一次自提", "跨店凑单"]) -> Stack -> Grid([Metric×3]) + ConstraintSummary`，并在底部叠加 `ProductShelf + CompareGrid("一次自提 vs 跨店凑单") + Citation + ActionBar`。

### 真实 OpenUI 原始输出示例（`deepseek-r1-Q09c`，未经手工修改）

```text
root = Stack([intro, rules, plan, diff, shelf, evidence, note, bar], "md")
intro = Section("同店优先方案", "Tabs 对比两种取货方式的差别", [tabs])
tabs = Tabs([{label:"单店一次自提", content:selfPick}, {label:"跨店凑单", content:crossShop}])
selfPick = Stack([tabsNotice, selfMetrics, selfConstraints], "sm")
tabsNotice = Notice("success", "单店一次自提可行", "6 款候选商品同属一个商户，可一次备餐、一个取餐号取完，无需二次跑店。")
selfMetrics = Grid([m1, m2, m3], 3)
m1 = Metric("小计", "43.80元", "按给定方案合计")
m2 = Metric("取货次数", "1 次", "同店合并备餐")
m3 = Metric("缺货项", "0 项", "库存均已校验")
selfConstraints = ConstraintSummary("约束校验", [{label:"同店优先", value:"单商户满足", met:true}, {label:"库存", value:"全部有货", met:true}, {label:"预算", value:"未设定上限", met:true}])
crossShop = Stack([crossNotice, crossText], "sm")
crossNotice = Notice("info", "跨店凑单仅作对照", "本批候选全部同店，跨店不会带来更低到手价，只会把一次自提拆成多笔、多次取货。")
crossText = Text("若后续想换单品做低价替代，可再触发跨店比价；当前不建议为了凑单额外跑店。", "muted")
plan = ProductShelf("同店合并清单", ["21644e74-...", "882a2c70-...", "0318a649-...", "493d2e0a-...", "86341527-...", "898b7812-..."], [1, 1, 1, 0, 0, 0], [...], ["主推", "备选", "主推", "可选", "可选", "可选"], ["21644e74-...", "882a2c70-...", "0318a649-..."], "grid")
diff = CompareGrid("一次自提 vs 跨店凑单", ["21644e74-...", "0318a649-..."], ["经销商", "单价", "取货方式"], "21644e74-...", true)
evidence = Citation("门店规则依据", ["7b96dc9b-034a-4034-b7f8-6dc3997da077", "1eff67bd-04a0-45f4-986e-64fbc3771d0b"])
note = ProposalSummary("方案说明", "同店一次自提，已支付未提货可整单退款；若商户驳回可申请平台介入。")
bar = ActionBar("确认加入购物车", true, ["换一款更便宜的零食", "加一份饮料凑整", "只看现货"])
```

### 生产解析器输出摘要（`@openuidev/lang-core@1.3.1` + `openuiParser.ts`）

```json
{
  "parsed": true,
  "parseDurationMs": 1.86,
  "nodeCount": 18,
  "maxDepth": 6,
  "droppedNodes": 0,
  "referencedDocIds": ["7b96dc9b-034a-4034-b7f8-6dc3997da077", "1eff67bd-04a0-45f4-986e-64fbc3771d0b"],
  "uniqueComponentTypes": ["Stack", "Section", "Tabs", "ProductShelf", "CompareGrid", "Citation", "ProposalSummary", "ActionBar"]
}
```

> 注：在 Phase 01 真机联调中发现并彻底修复了一项高隐蔽性跨端缺陷——原有安全正则 `on[a-z]+\s*=`（Python/TS）与 `on\w+\s*=`（Java）会误将合法 OpenUI 标识符 `cons = ConstraintSummary(...)` / `section1 = Section(...)` 判定为 HTML 事件注入，导致 35% 以上的约束型回复被误杀。三端同步修正为词边界+引号事件属性匹配并补齐回归单测后，DeepSeek 真实 `omega_ui` 成功率从 `11/18` 跃升至 **`18/18 (100%)`**。

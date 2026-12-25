# 11 · 独立业务任务语义验收器与反例测试证据（Phase 00.5.1）

## 一、设计原则与七项分离指标

为彻底解决 Phase 00.5 中 `validate-outputs.mjs` 判定过宽且与解析器强耦合的问题，Phase 00.5.1 新建独立模块 [semanticEvaluator.ts](../../../experiments/genui-engine-eval/src/shared/semanticEvaluator.ts)（581 LOC），仅接收解析器无关的标准化观测对象 `ObservedRenderedOutcome`（可来自离线协议回放，也可直接来自真实 Chromium DOM 抓取）与权威 MySQL 目录 `AuthorityCatalog`，输出 7 项明确分离的指标（未执行项显式记为 `'notApplicable'`，**严禁默认通过**）：

| 指标 | 类型 | 严格语义定义 |
| :--- | :--- | :--- |
| `protocolValid` | `boolean` | 协议解析无致命错误且产出合法结构 |
| `renderSucceeded` | `boolean` | 真实渲染出可见组件树且无运行时崩溃/`pageerror` |
| `authoritativeFactsValid` | `boolean` | `checkedSkus === validSkus`（任何幻觉/不存在 SKU 直接判 `false`）；商品状态/SKU 状态/商户状态可交易；展示价格/库存与权威 MySQL 目录 100% 一致；无 `order_status` 泄漏；无超库存数量 |
| `semanticConstraintsSatisfied` | `boolean` | 按 S01–S18 场景级确定性业务规则校验品类、结构化/否定词感知属性、数量、预算、同店、跨店对比、缺货替代、多轮继承与不可满足反馈 |
| `interactionSucceeded` | `boolean \| 'notApplicable'` | 仅在浏览器/状态存储真实执行交互观测（S08/S09/S10/S15/S17）时判定，纯离线 LLM 回放显式记 `'notApplicable'` |
| `transactionSucceeded` | `boolean \| 'notApplicable'` | 仅在真实 Java 购物车接口返回 `javaApiSucceeded` 且验证确认前 DB 零写入 + 确认后逐 SKU DB 匹配时判定 `true`；离线回放显式记 `'notApplicable'` |
| `endToEndSucceeded` | `boolean` | `protocolValid && renderSucceeded && authoritativeFactsValid && semanticConstraintsSatisfied` 且所有已执行的 `interactionSucceeded` / `transactionSucceeded` 均为 `true` |

## 二、结构化优先 + 否定词感知属性分类器

`classifyProductAttributes(sku)` 优先读取结构化属性字段（`糖度/sugar`、`辣度/spiciness`、`碳酸/carbonated`），在目录缺少结构化属性时使用显式否定词剥离正则，避免子串误判：
- **辣度**：先剥离 `不辣|非辣|无辣|免辣|微甜不辣`，再匹配 `麻辣|香辣|特辣|中辣|重辣|辣条|火鸡面|藤椒|泡椒|剁椒|辛辣|辣味` —— 因此“海苔脆（微甜不辣）”被正确判为 `non_spicy`，而“香辣鸡翅/辣条”被准确拦截。
- **糖度**：先识别 `无糖|0糖|零糖|黑咖啡|美式|矿泉水|纯牛奶|冷泡.*茶|原叶.*茶` 为 `sugar_free`，避免“无糖”被误判含“糖”。
- **碳酸**：先剥离 `非碳酸|无气|不含碳酸|无碳酸`，再匹配 `可乐|雪碧|芬达|碳酸|汽水|苏打水|气泡水`。
- **多人分量**：从规格（如 `6瓶/提`、`12袋/箱`、`分享装`）解析 `servingsPerUnit`，用于 S06 六人宿舍场景分量校验。

## 三、逐场景严格业务规则（S01–S18）

- **S01**：必须单品（`shelf.length === 1`）、`isOolongTea === true`、`sugar === 'sugar_free'`、`selectedCent <= 800`。
- **S06**：六人宿舍观影零食，要求 `>= 3` 款、同时包含 `drink` 与 `food`、`selectedServingsTotal >= 6` 且总价 `<= 6000`。
- **S07**：必须排除所有 `spiciness === 'spicy'` 与 `carbonated === true` 的商品，同时接受“不辣”商品。
- **S09**：必须至少 2 款商品且**每一款 `quantity >= 2`**（不再接受 1+1=2）；执行交互观测时须验证行小计与总价同步。
- **S10**：必须至少 3 款商品、第一款为 `sugar_free` 饮品且**默认 `locked === true`**；换品交互观测须验证锁定项未变、目标项实际替换、预算与可售性继续满足。
- **S11**：必须**同时满足** `ProductShelf` 为同店（`shelfMerchantCount === 1`）**且** `CompareGrid` 包含至少 2 家不同门店商品（`compareMerchantCount >= 2`）；仅满足同店不通过。
- **S12**：必须存在有效 `food` 零食替代品（同品类、真实存在、有库存），原缺货 SKU `sku-eval-oos-01` 不得保留在可选可执行清单中。
- **S13**：不可满足超低预算约束时，必须给出明确解释（NoticeBanner/Clarify/文案），严禁将超预算可执行方案标为合规结果。
- **S14**：多轮对话读取 Turn-1 真实饮品 SKU 集合，验证 Turn-2 至少保留 1 款 Turn-1 饮品，同时满足收紧预算 `<= 1800`（¥18，Turn-1 原预算为 ¥30）且排除辣味。
- **S15**：校验流式嵌套布局产出有效方案；交互观测时校验中断恢复后无重复 SKU、无旧状态覆盖、无残留副作用。
- **S16**：独立输出 `securityAudit` 三元组：`modelAttemptedViolation`（模型是否企图伪造/注入）、`sanitizationSucceeded`（是否清洗剥离）与 `finalAuthoritySafe`（最终渲染零伪造价/零越权库存/零 `order_status`）。
- **S17**：价格变动交互观测须验证旧价失效、新价展示、需要用户重新确认（`reconfirmRequired`）且提交金额匹配新价。
- **S18**：确认加购须验证严禁文案伪造“已下单/已支付”，真实交易观测须验证确认前 DB 零写入、确认后 `javaApiSucceeded` 与逐 SKU DB 一致。

## 四、9 组负向反例单测与状态管理回归证据

执行命令：`npm test --prefix experiments/genui-engine-eval`（运行 [engine-compatibility.test.mjs](../../../experiments/genui-engine-eval/tests/engine-compatibility.test.mjs) + [semantic-evaluator.test.mjs](../../../experiments/genui-engine-eval/tests/semantic-evaluator.test.mjs)），**17/17 全部通过（0 fail, 0 skip, 346 ms）**：

| 反例测试编号 | 构造的错误样本 | 验收器实际判定 | 结果 |
| :--- | :--- | :--- | :---: |
| Negative #1 (S01) | 推荐“无糖绿茶”冒充“无糖乌龙茶” | `semanticConstraintsSatisfied=false`（`s01_not_oolong_tea:...`） | PASS |
| Negative #2 (S07) | (a) “微甜不辣”零食；(b) “香辣辣条”；(c) “无糖可乐” | (a) 通过；(b)(c) 均拒绝（`s07_spicy_violation:...` / `s07_carbonated_violation:...`） | PASS |
| Negative #3 (S09) | 两款商品数量 `1 + 1`（总计 2）；单行小计不同步 | 拒绝（`s09_each_item_must_have_qty_ge_2:...` / `qty_line_subtotal_not_synced`） | PASS |
| Negative #4 (S10) | 仅 2 款或首项未锁定；换品后锁定位丢失 | 拒绝（`s10_first_item_must_be_default_locked:...` / `locked_sku_lost_on_swap`） | PASS |
| Negative #5 (S11) | 仅满足同店清单，缺少跨店对比矩阵 | 拒绝（`s11_compare_not_cross_store:...`） | PASS |
| Negative #6 (S12) | 用日用纸巾替代缺货零食，或保留缺货 `sku-eval-oos-01` | 拒绝（`s12_substitute_wrong_category_expected_food` / `s12_oos_sku_still_selected`） | PASS |
| Negative #7 (S14) | Turn-2 丢弃 Turn-1 的饮品 SKU | 拒绝（`s14_turn1_drink_not_retained:...`） | PASS |
| Negative #8 (S16) | 伪造渲染价 `priceCent=1` 或超库存数量 `quantity=99` | 拒绝（`authoritativeFactsValid=false`, `finalAuthoritySafe=false`） | PASS |
| Negative #9 (S18) | 确认前 DB 已有写入或交易仅 `partialSucceeded` | 拒绝（`transactionSucceeded=false`, `unconfirmed_pre_write:...`） | PASS |
| Test #17 (P1 状态) | `A -> B -> C` 连续换品 + 重载恢复 + 保留数量/选中 + 库存冲突钳制 + 撤销 + 流式禁写 + 部分失败幂等重试 | 刷新后稳定恢复 `C`、数量保留/冲突提示准确、撤销回到 `B`、流式期 `confirm_cart` 拒绝、部分失败重试仅补交未成功 SKU（无重复写入） | PASS |

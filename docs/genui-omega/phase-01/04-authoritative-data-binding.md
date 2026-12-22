# 04 — Java 权威数据绑定与交易安全边界

## 1. 权责分离矩阵

| 数据或操作类别 | AI / Python 允许决策 | Java / MySQL 唯一权威裁决 | 强制校验位置 |
| :--- | :--- | :--- | :--- |
| 商品挑选、分组、布局结构、推荐理由、对比维度 | 允许 | — | `openuiParser.ts` 白名单校验 |
| 真实售价（`priceCent` 整数分） | **严禁** | **唯一权威**（`cat_sku.price_cent`） | `GenUiBlockHydrator.java` |
| 可售库存（`available = on_hand - reserved`） | **严禁** | **唯一权威**（`inv_stock_balance`） | `GenUiBlockHydrator.java` + `ProposalConfirmationCaseImpl.java` |
| 门店归属与商品上架状态（`tradable`） | **严禁** | **唯一权威**（`cat_product` + `cat_sku` + `mer_merchant`） | `GenUiBlockHydrator.java` |
| 知识库引用授权（`PUBLIC` / 商户隔离） | **严禁** | **唯一权威**（`ShoppingAiTurnCoordinator` 授权校验后注入 `citationsByDocId`） | `ShoppingAiTurnCoordinator.java` + `GenUiBlockHydrator.java` |
| 提案归属、有效期、单次消费 | **严禁** | **唯一权威**（`ai_proposal` + 当前 Session `userId`） | `ProposalConfirmationCaseImpl.java` |
| 购物车写入、下单、支付与订单状态 | **严禁** | **唯一权威**（锁序事务写入 MySQL） | `ProposalConfirmationCaseImpl.java` |

## 2. Java 端水合闭环（`GenUiBlockHydrator.java`）

1. **草案入口校验（`hydrateOmegaUiBlock`）**：
   - 检查 `openuiSource` UTF-8 字节长度（上限 `24576` B）与字符长度（上限 `16384`）；
   - 拦截危险调用（`OrderStatus(`、`PaymentConfirm(`、`CheckoutDirect(`、`<script`、`javascript:`、`__proto__`、`constructor.prototype`、`eval(`、`new Function`）；
   - 构造 `authority` 权威载荷：`itemsBySku` 仅收录本次会话已通过 Java/MySQL 实时查询与报价校验的真实 SKU（携带整数分 `priceCent`、`available`、`quoteVersion`、`storeName`、`attributes`、`tradable`）；`citationsByDocId` 仅收录已通过权限校验的引用文档；
   - 流式阶段强制写入 `commitReady = false`、`verificationStage = "SNAPSHOT"`。
2. **终态权威绑定（`buildFinalAuthorityBlocks` + `bindCommittedProposal`）**：
   - 当 `omega_ui` 成功通过权威水合时，不再重复追加多余的旧版 `proposal_cards`，避免双份重复商品列表；
   - `ShoppingAiTurnCoordinator` 落库 `ProposalVO` 后调用 `bindCommittedProposal`，将权威 `proposalId`、`proposalStatus="PENDING"`、`expiresAt` 与 `commitReady=true` 写入 `omega_ui` 块并持久化到 `ai_message.blocks_json`。
3. **历史消息零 LLM 复原（`reconcileProposalBlocks`）**：
   - 用户刷新页面或重新打开历史会话时，Java 直接按当前 MySQL `ai_proposal` 最新状态（`PENDING` / `CONFIRMED` / `EXPIRED` / `REJECTED`）回填 `omega_ui.props.authority.proposalStatus`，前端无需重新调用 LLM，且已过期或已确认的提案自动锁定不可重复提交。

## 3. 前端防篡改与金额精度模型

- **零模型价格字段**：`catalogSpec.ts` 中 `ProductCard`、`ProductShelf`、`ProductGroup`、`CompareGrid` 均**不接受** `price`、`stock`、`merchantName`、`orderStatus` 等权威参数；即便模型尝试多传或伪造，解析阶段与渲染阶段均完全忽略，始终以 `store.getItemForSlot(slotId)` 查得的 Java `authority.itemsBySku[skuId]` 整数分 `priceCent` 为准。
- **幻觉 SKU 强制剔除**：`omegaMessageStore.syncFromPayload` 校验每个 `slotSeed.skuId` 是否存在于 `authority.itemsBySku`；若不存在（例如模型编造的 `sku-hallucinated` 或越权商品），直接剔除该槽位，无法展示且无法进入加购负载。
- **全链路整数分计算**：`OmegaMessageStore.breakdown` 的 `selectedCent`、`remainingCent`、`overBudget` 全部基于整数分 `priceCent * quantity` 精确计算，展示时统一 `(cent / 100).toFixed(2)` 格式化，杜绝浮点精度漂移。

## 4. 真实交易路径与幂等边界

- 用户在 `OmegaActionBar` 点击“确认方案并加入购物车”时：
  1. 前置门禁：`!activeOwner || streaming || !commitReady || !proposalId || selectedSlotCount === 0 || proposalStatus !== 'PENDING'` 时按钮禁用且 `dispatchAction('confirm_proposal')` 返回 `false`。
  2. 通过 `Guide.vue -> confirm(selectionOverride)` 构造 `{ selectedSkuIds, itemQuantities }`，携带 CSRF Token 调用既有 **`POST /api/v1/ai/proposals/{proposalId}/confirm`**。
  3. Java `ProposalConfirmationCaseImpl` 在单事务内按确定性锁序（`proposal -> cart -> merchant -> sku -> stock`）复验归属、过期时间、最新价格版本与实时库存，完成原子加购并将提案置为 `CONFIRMED`（单次消费幂等，重放不会重复加购）。
- **已明确排除的实验风险**：未将 `experiments/genui-engine-eval` 中的客户端逐 SKU 循环加购引入生产代码；针对实验台 `messageStore.ts` 中价格漂移时误调用 `committedSkuIds.clear()` 的遗留风险，也已在 Phase 01 前置修复中消除。

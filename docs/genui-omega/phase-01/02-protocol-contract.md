# 02 — 协议契约（`genui-omega-v1` 与 `genui-v2` 共存规范）

## 1. 协议版本与信封结构

Phase 01 严守“**单 SSE 通道、零平行传输协议**”原则，完全复用现有 `POST /api/v1/ai/chat/stream`（SSE `schemaVersion: 2`，携带 `conversationId`、`messageId`、`seq`、`revision`、`event`）与既有 `MessageBlockVO` 持久化结构（`ai_message.blocks_json`）。

| 协议版本标识 | `MessageBlockVO.component` | 状态 | 适用范围 |
| :--- | :--- | :--- | :--- |
| `genui-omega-v1` | `omega_ui` | **Phase 01 生产主协议** | 动态嵌套组合式生成 UI（默认开启，支持 `GENUI_OMEGA_ENABLED=false` 一键回退） |
| `genui-v2` | `proposal_cards`、`compare_matrix`、`budget_meter`、`clarify_chips`、`citation_bar`、`order_status` | **历史兼容与兜底协议** | 历史消息零 LLM 无缝回放、解析/异常降级兜底块 |

## 2. Python -> Java 内部流式协议

LLM 在自然语言回复中通过受控围栏输出动态组合界面：

```text
为你整理了同店 30 元以内的自习饮品与零食方案：

:::ui[omega_ui]
root = Stack([cons, budget, grp, bar], "md")
cons = ConstraintSummary("已核对筛选条件", [{"label":"预算上限","value":"30元以内","met":true},{"label":"配送方式","value":"同店一次自提","met":true}])
budget = BudgetPanel("预算进度", 3000, true)
grp = ProductGroup("饮品与零食组合", "同一门店自提更省事", ["<real_sku_1>", "<real_sku_2>"], {"<real_sku_1>": 2, "<real_sku_2>": 1}, {"<real_sku_1>": "无糖提神"}, {"<real_sku_1>": "优选"}, ["<real_sku_1>"])
bar = ActionBar("确认方案并加入购物车", true, ["再便宜5元", "换成其他饮品"])
:::
```

`ai-service/app/genui_stream.py` 的处理规则：
1. **围栏识别**：遇到 `:::ui[omega_ui]` 后不再将 OpenUI 源码作为普通 Markdown 推送到文本流，从源头杜绝原始 DSL 语法泄漏。
2. **流式增量推送**：在围栏未闭合期间，每累计新增至少 2 行有效语句即发送一次 `ui_block(component="omega_ui", status="streaming", props={"openuiSource": ..., "streaming": True, "protocolVersion": "genui-omega-v1"})`，支持前端边生成边解析渲染。
3. **终态清洗**：闭合 `:::` 后执行 `sanitize_omega_source` 去除 Markdown 代码围栏与非法控制字符，发送终态 `ui_block(status="hydrated", props={"openuiSource": ..., "streaming": False, "protocolVersion": "genui-omega-v1"})`。

## 3. Java -> Vue SSE v2 权威水合负载

Java `GenUiBlockHydrator.hydrateOmegaUiBlock(...)` 接收 Python 草案块后，**绝不信任模型提供的任何价格、库存、门店名或订单状态**，而是构造标准权威信封注入 `block.props`：

```json
{
  "id": "blk-omega-1",
  "kind": "ui",
  "component": "omega_ui",
  "status": "hydrated",
  "props": {
    "protocolVersion": "genui-omega-v1",
    "openuiSource": "root = Stack([...], \"md\")\n...",
    "streaming": false,
    "commitReady": true,
    "authority": {
      "itemsBySku": {
        "<skuId>": {
          "skuId": "<skuId>",
          "productId": "<productId>",
          "merchantId": "<merchantId>",
          "merchantName": "学一食堂东侧店",
          "storeName": "学一食堂东侧店",
          "title": "无糖原叶乌龙茶",
          "specKey": "500ml/瓶",
          "categoryCode": "drink",
          "categoryName": "饮品",
          "imageUrl": "/media/...",
          "priceCent": 600,
          "available": 18,
          "quoteVersion": 3,
          "tradable": true,
          "attributes": { "糖度": "无糖" }
        }
      },
      "citationsByDocId": {
        "<docId>": {
          "documentId": "<docId>",
          "title": "校内自提规则",
          "snippet": "..."
        }
      },
      "defaultSkuIds": ["<skuId>"],
      "budgetMaxCent": 3000,
      "proposalId": "<proposalId>",
      "proposalStatus": "PENDING",
      "expiresAt": "2026-12-21T10:30:00Z",
      "commitReady": true,
      "verificationStage": "COMMITTED",
      "sameStoreUnavailable": false
    }
  }
}
```

## 4. SSE 生命周期与事件不变量

| 阶段 / 事件 | 行为约定 |
| :--- | :--- |
| 建流前鉴权/限流/参数失败 | 保持标准 HTTP 4xx/5xx + Wave 4 `ErrorResponse` JSON（`traceId`、`code`、`message`），不伪装 200 SSE |
| 建流中 `started` / `stage` / `block_delta` / `ui_block` | 单调递增 `seq` 与 `revision`；前端 `guide-conversation.js` 与 `omegaMessageStore.ts` 均丢弃旧 `revision` 帧 |
| `streaming=true` 或 `commitReady=false` | `OmegaActionBar` 强制禁用真实确认加购按钮（展示“正在核验报价与库存...”），允许安全只读浏览或本地试算 |
| `completed` | 携带已落库 `proposalId` 与 `commitReady=true`；此时解锁真实提案确认按钮 |
| `reset` | 仅当 `revision >= currentRevision` 时生效，清理旧预览防止混屏 |
| `cancelled` / `error` | 流内结构化终态，前端立即中止流读取并停止写入页面，取消后残余帧不再覆盖界面 |
| `heartbeat` | 保活心跳，不触发任何 UI 重绘或状态变更 |

## 5. 防模板化与动态结构约束

- Python 系统提示词 `EXPLAIN_GENUI_OMEGA_SYSTEM` 仅描述 24 组件的参数签名与场景选型原则，**不含任何按关键词/测试场景 ID 分支硬编码的模板**。
- 跨层一致性门禁测试（`frontend/tests/genui-omega.test.mjs` 第 5 项测试）在每次 CI 中自动校验：`frontend/src/genui/protocol/catalogSpec.ts` 中的 `OMEGA_ALL_COMPONENT_NAMES`、`ai-service/app/genui_omega.py` 中的 `OMEGA_COMPONENT_CATALOG`、以及 `EXPLAIN_GENUI_OMEGA_SYSTEM` 提示词文档三处 **100% 严格一致**。

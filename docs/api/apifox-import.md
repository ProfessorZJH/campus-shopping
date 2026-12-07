# Apifox 接口导入与本地联调指南

本项目已将全量 **111 条 JSON HTTP 接口**、**13 个 Controller 中文一级目录**（`tags` + `x-apifox-folder`）、**中文接口名称与业务说明**、**全量请求参数释义**以及 **77 个 DTO 模型及所有字段的中文注释**直接集成到 [openapi.json](openapi.json) 中，由 `python scripts/generate-api-contract.py` 从 Java 源码与 `scripts/api_cn_docs.py` 单一事实源自动生成，CI 强制校验零漂移。

## 一、13 个 Apifox 中文分包（与 Java Controller 1:1 映射）

| Apifox 一级目录 | 对应 Java Controller | 路由数 | 主要职责 |
|---|---|---:|---|
| `01-认证与会话` | `AuthController.java` | 5 | 注册、登录、退出、当前用户与 CSRF 令牌 |
| `02-工作台与成员管理` | `WorkspaceController.java` | 6 | 多身份工作台聚合、员工邀请与成员撤销 |
| `03-商户入驻与店铺管理` | `MerchantApplicationController.java` | 14 | 商户入驻审核、启停监管、公开门店与资料维护 |
| `04-商户角色与权限(RBAC)` | `RoleController.java` | 6 | 自定义角色增删改查、权限字典与成员授权 |
| `05-商品与分类管理` | `CatalogController.java` | 18 | 类目、公开商品检索/详情/评价、商户 SKU 与平台下架 |
| `06-库存管理` | `InventoryController.java` | 5 | SKU 库存查询、低库存筛选、幂等补货与流水 |
| `07-首页发现与收藏推荐` | `DiscoveryController.java` | 6 | 首页聚合发现、商详关联推荐、收藏夹与双 Redis 遥测 |
| `08-购物车` | `CartController.java` | 4 | 购物车查询、原子加购、数量修改与移出 |
| `09-订单交易与评价统计` | `OrderController.java` | 15 | 幂等下单、模拟支付、取消、评价、三端订单与经营统计 |
| `10-到店自提履约` | `FulfillmentController.java` | 5 | 备货、就绪、自提凭证/6位短码签发与核销 |
| `11-售后服务与争议裁决` | `AfterSaleController.java` | 9 | 退款申请、商户审核、买家申诉与平台裁决 |
| `12-知识库管理` | `KnowledgeController.java` | 9 | 知识库、文档上传（文本/MD/PDF）、索引与发布撤回 |
| `13-AI智能导购` | `ShoppingAiController.java` | 9 | 完整 JSON 导购、会话/提案确认加购、轮次状态与调试 |

> **说明**：除上述 111 条 JSON `Response<T>` 接口外，系统还包含 3 类非 JSON 独立端点，不混入 JSON 响应契约中：
> - `POST /api/v1/ai/chat/stream`（AI 导购 SSE 事件流，详见 [独立 SSE 协议](streaming.md)）
> - `GET /api/v1/events/stream`（订单/备货状态实时 SSE 广播推送）
> - `GET /media/{key}` 与 `GET /media/qiniu/{uuid}.png`（商品与门店图片静态/302 媒体入口）

## 二、导入 Apifox 步骤

1. 打开 Apifox 目标项目 → 左侧 **项目设置** → **导入数据** → 选择 **OpenAPI / Swagger**。
2. 选择 **文件导入**，直接拖入仓库中的 `docs/api/openapi.json`。
3. 在导入选项中：
   - **导入到目录**：保持根目录，Apifox 会自动依据 `x-apifox-folder` 与 `tags` 创建 `01-认证与会话` ～ `13-AI智能导购` 13 个中文一级目录（`openapi.json` 中的 `paths` 已严格按 `01` → `13` 顺序输出，全新导入即可保持编号升序；若此前曾以旧版导入过，请先清空旧目录再重导，或在 Apifox 目录树右上角切换为“按名称升序”）；
   - **已存在接口处理策略**：后续更新接口时选 **覆盖已有接口** 或 **智能合并**；
   - **数据模型**：勾选导入全部 `components.schemas`，77 个 DTO 与字段中文注释将同步写入数据模型库。
4. 在 Apifox 右上角 **环境管理** 中确认默认前置 URL 为 `http://127.0.0.1:8091`（已在 `servers` 中预置）。

## 三、Apifox 本地联调认证与 CSRF 配置

本系统采用同源 **Cookie Session（`JSESSIONID`）+ 写请求 CSRF 防护**：

1. **开启 Cookie 自动管理**：Apifox 默认会保存同域 Cookie；先调用 `01-认证与会话` 下的 `GET /api/v1/auth/csrf`，再调用 `POST /api/v1/auth/login` 完成登录（注意登录后服务端会轮换 `JSESSIONID` 与 CSRF Token）。
2. **自动写入 `X-CSRF-TOKEN`（推荐配置为目录/项目级后置或前置脚本）**：
   - 调用 `GET /api/v1/auth/csrf` 时，可在该接口的 **后置操作** 中把 `data.token` 写入环境变量 `csrf_token`：
     ```javascript
     const res = pm.response.json();
     if (res && res.code === '0000' && res.data && res.data.token) {
       pm.environment.set('csrf_token', res.data.token);
     }
     ```
   - 在项目级全局 Header 或写接口 Header 中设置 `X-CSRF-TOKEN: {{csrf_token}}`。
3. **幂等键接口**：提交入驻申请（`POST /api/v1/merchant-applications`）、SKU 补货（`POST /api/v1/merchants/{merchantId}/stocks/{skuId}/replenish`）与下单结算（`POST /api/v1/orders`）在请求头填写 `Idempotency-Key`（例如使用 Apifox 动态变量 `{{$guid}}`；重试同一请求时须复用原键）。

## 四、源码更新后同步契约

当 Java Controller 或 DTO 新增/变更接口或字段时，按以下顺序同步并校验：

```bash
# 1. 在 scripts/api_cn_docs.py 补齐新接口或新字段的中文注释
# 2. 重新生成 docs/api/openapi.json、http-api.md、error-codes.md 与 route-manifest.json
python scripts/generate-api-contract.py
# 3. 执行契约与 JSON Schema 门禁检查
python scripts/verify-api-contract.py
python scripts/verify-api-schemas.py
```

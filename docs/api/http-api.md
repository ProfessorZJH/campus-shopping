# HTTP API 当前权威契约（v1.1）

> 本文件由 `python scripts/generate-api-contract.py` 从当前 Controller/DTO **生成**；禁止手工追加旧版路由。
> 路由/字段来自源码；必填、范围、枚举由 `scripts/api_contract_rules.py` 显式核对合并。业务规则见 [行为契约](behavior-v1.1.md)，
> 机器可读的 137 条接口、参数、返回结构见 [OpenAPI JSON](openapi.json)，可在 CI 运行 `--check` 发现漂移。

## 统一约定

- URL 前缀：`/api/v1`；普通 JSON 响应结构为 `{ "code":"0000", "info":"成功", "data":... }`；HTTP 200 也可能有失败业务码。
- 使用同源 `JSESSIONID` Session；写请求先从 `GET /api/v1/auth/csrf` 取得 `data.token` 与 `data.headerName`，随请求头发送。
- 公共匿名 GET：商品、分类、公开商户；注册/登录仅匿名用户可 POST，且必须带 CSRF。其他 API 需登录并执行领域权限校验。
- 幂等键：入驻申请、补货、结算的 `Idempotency-Key` **业务必填且最长 64 字符**；同键不同内容返回业务冲突。
- 分页：`page` 从 1 开始，`size` 范围 1–100；`/page` 返回 `data.items/page/size/total/hasNext`。会话/邀请保留分页 List 响应，末页规则见行为契约。搜索参数 `q` 先在 SQL 过滤，再按相同条件 COUNT。
- 错误码以 `ResponseCode.java` 为准；HTTP 状态与业务码相互独立，鉴权缺失一般 401、CSRF/拒绝访问一般 403。
- 协议错误返回同一 JSON 信封：400/0002、404/G0001、405/G0005、406/G0007、413/G0004、415/G0006。限流 429/A0007 附正确 Retry-After。
- 金额、数量、版本禁止小数截断；每个正文只接受一个 JSON 值。未知字段继续忽略，附加的身份/角色字段没有授权效力。
- 字段约束描述规范化后的输入，Java 字符长度按 UTF-16 单元；商品创建必填 skus，编辑必填 expectedVersion，退款审核必填 reason。
- 本文件是契约，运行证据另见 docs/testing/CONTRACT-DATABASE-API-AUDIT-09.md。

## 全量路由（共 137 条，按 13 个 Controller 中文模块分包）

| 模块分包 | 方法 | 路径 | 接口说明 | 请求参数 / 主体 | data 类型 | 访问控制 | 实现类 |
|---|---|---|---|---|---|---|---|
| 01-认证与会话 | `GET` | `/api/v1/auth/csrf` | 获取 CSRF 令牌 | — | `CsrfTokenResponseDTO` | anonymous | `AuthController.java` |
| 01-认证与会话 | `POST` | `/api/v1/auth/login` | 账号密码登录 | body:LoginRequestDTO | `CurrentUserResponseDTO` | anonymous | `AuthController.java` |
| 01-认证与会话 | `POST` | `/api/v1/auth/logout` | 退出登录 | — | `Void` | authenticated + domain ACL | `AuthController.java` |
| 01-认证与会话 | `GET` | `/api/v1/auth/me` | 获取当前登录用户信息 | — | `CurrentUserResponseDTO` | authenticated + domain ACL | `AuthController.java` |
| 01-认证与会话 | `POST` | `/api/v1/auth/register` | 注册新账号 | body:RegisterRequestDTO | `RegisterResponseDTO` | anonymous | `AuthController.java` |
| 02-工作台与成员管理 | `GET` | `/api/v1/invitations` | 查询我收到的商户邀请 | page?:int、size?:int | `List<InvitationResponseDTO>` | authenticated + domain ACL | `WorkspaceController.java` |
| 02-工作台与成员管理 | `POST` | `/api/v1/invitations/{id}/accept` | 接受商户邀请 | id:String | `Void` | authenticated + domain ACL | `WorkspaceController.java` |
| 02-工作台与成员管理 | `POST` | `/api/v1/merchants/{merchantId}/invitations` | 发起商户员工邀请 | merchantId:String、body:InvitationRequestDTO | `InvitationResponseDTO` | authenticated + domain ACL | `WorkspaceController.java` |
| 02-工作台与成员管理 | `GET` | `/api/v1/merchants/{merchantId}/members` | 查询商户成员列表 | merchantId:String | `List<MembershipResponseDTO>` | authenticated + domain ACL | `WorkspaceController.java` |
| 02-工作台与成员管理 | `DELETE` | `/api/v1/merchants/{merchantId}/members/{userId}` | 撤销商户成员资格 | merchantId:String、userId:String | `Void` | authenticated + domain ACL | `WorkspaceController.java` |
| 02-工作台与成员管理 | `GET` | `/api/v1/workspace` | 获取当前用户工作台与权限矩阵 | — | `WorkspaceResponseDTO` | authenticated + domain ACL | `WorkspaceController.java` |
| 03-商户入驻与店铺管理 | `GET` | `/api/v1/admin/merchant-applications` | 平台查询入驻申请（列表） | state?:String、page?:int、size?:int | `List<AdmissionResponseDTO>` | platform-admin | `MerchantApplicationController.java` |
| 03-商户入驻与店铺管理 | `GET` | `/api/v1/admin/merchant-applications/page` | 平台查询入驻申请（标准分页） | state?:String、page?:int、size?:int、q?:String | `PageResponseDTO<AdmissionResponseDTO>` | platform-admin | `MerchantApplicationController.java` |
| 03-商户入驻与店铺管理 | `POST` | `/api/v1/admin/merchant-applications/{applicationId}/review` | 平台审核入驻申请 | applicationId:String、body:ReviewRequestDTO | `MerchantResponseDTO` | platform-admin | `MerchantApplicationController.java` |
| 03-商户入驻与店铺管理 | `GET` | `/api/v1/admin/merchants` | 平台查询全部商户（列表） | page?:int、size?:int | `List<MerchantResponseDTO>` | platform-admin | `MerchantApplicationController.java` |
| 03-商户入驻与店铺管理 | `GET` | `/api/v1/admin/merchants/page` | 平台查询全部商户（标准分页） | page?:int、size?:int、q?:String | `PageResponseDTO<MerchantResponseDTO>` | platform-admin | `MerchantApplicationController.java` |
| 03-商户入驻与店铺管理 | `POST` | `/api/v1/admin/merchants/{merchantId}/state` | 平台启用或停用商户 | merchantId:String、body:StateRequestDTO | `Void` | platform-admin | `MerchantApplicationController.java` |
| 03-商户入驻与店铺管理 | `POST` | `/api/v1/merchant-applications` | 提交商户入驻申请 | body:SubmitMerchantApplicationRequestDTO、Idempotency-Key:String | `SubmitMerchantApplicationResponseDTO` | authenticated + domain ACL | `MerchantApplicationController.java` |
| 03-商户入驻与店铺管理 | `GET` | `/api/v1/merchant-applications/mine` | 查询我的入驻申请（列表） | page?:int、size?:int | `List<AdmissionResponseDTO>` | authenticated + domain ACL | `MerchantApplicationController.java` |
| 03-商户入驻与店铺管理 | `GET` | `/api/v1/merchant-applications/mine/page` | 查询我的入驻申请（标准分页） | page?:int、size?:int | `PageResponseDTO<AdmissionResponseDTO>` | authenticated + domain ACL | `MerchantApplicationController.java` |
| 03-商户入驻与店铺管理 | `GET` | `/api/v1/merchants/public` | 浏览公开正常营业商户（列表） | page?:int、size?:int | `List<MerchantResponseDTO>` | anonymous | `MerchantApplicationController.java` |
| 03-商户入驻与店铺管理 | `GET` | `/api/v1/merchants/public/page` | 浏览公开正常营业商户（标准分页） | page?:int、size?:int | `PageResponseDTO<MerchantResponseDTO>` | anonymous | `MerchantApplicationController.java` |
| 03-商户入驻与店铺管理 | `GET` | `/api/v1/merchants/public/{merchantId}` | 获取单个公开商户详情 | merchantId:String | `MerchantResponseDTO` | anonymous | `MerchantApplicationController.java` |
| 03-商户入驻与店铺管理 | `PUT` | `/api/v1/merchants/{merchantId}/profile` | 更新商户与门店资料 | merchantId:String、body:MerchantProfileRequestDTO | `MerchantResponseDTO` | authenticated + domain ACL | `MerchantApplicationController.java` |
| 03-商户入驻与店铺管理 | `POST` | `/api/v1/merchants/{merchantId}/store/images` | 上传门店门头图片 | merchantId:String、body:FileUploadRequestDTO | `ProductImageUploadDTO` | authenticated + domain ACL | `MerchantApplicationController.java` |
| 04-商户角色与权限(RBAC) | `PUT` | `/api/v1/merchants/{merchantId}/rbac/members/{userId}/role` | 分配成员商户角色 | merchantId:String、userId:String、body:RoleAssignmentRequestDTO | `Void` | authenticated + domain ACL | `RoleController.java` |
| 04-商户角色与权限(RBAC) | `GET` | `/api/v1/merchants/{merchantId}/rbac/permissions` | 查询可配置商户权限字典 | merchantId:String | `List<PermissionResponseDTO>` | authenticated + domain ACL | `RoleController.java` |
| 04-商户角色与权限(RBAC) | `GET` | `/api/v1/merchants/{merchantId}/rbac/roles` | 查询商户角色列表 | merchantId:String | `List<RoleResponseDTO>` | authenticated + domain ACL | `RoleController.java` |
| 04-商户角色与权限(RBAC) | `POST` | `/api/v1/merchants/{merchantId}/rbac/roles` | 创建商户自定义角色 | merchantId:String、body:RoleRequestDTO | `RoleResponseDTO` | authenticated + domain ACL | `RoleController.java` |
| 04-商户角色与权限(RBAC) | `DELETE` | `/api/v1/merchants/{merchantId}/rbac/roles/{code}` | 删除商户自定义角色 | merchantId:String、code:String | `Void` | authenticated + domain ACL | `RoleController.java` |
| 04-商户角色与权限(RBAC) | `PUT` | `/api/v1/merchants/{merchantId}/rbac/roles/{code}` | 更新商户自定义角色 | merchantId:String、code:String、body:RoleRequestDTO | `RoleResponseDTO` | authenticated + domain ACL | `RoleController.java` |
| 05-商品与分类管理 | `POST` | `/api/v1/admin/categories` | 平台新增或更新商品类目 | body:CategoryRequestDTO | `Void` | platform-admin | `CatalogController.java` |
| 05-商品与分类管理 | `GET` | `/api/v1/admin/products` | 平台商品监管查询（列表） | merchantId?:String、q?:String、page?:int、size?:int | `List<ProductResponseDTO>` | platform-admin | `CatalogController.java` |
| 05-商品与分类管理 | `GET` | `/api/v1/admin/products/page` | 平台商品监管查询（标准分页） | merchantId?:String、q?:String、page?:int、size?:int | `PageResponseDTO<ProductResponseDTO>` | platform-admin | `CatalogController.java` |
| 05-商品与分类管理 | `POST` | `/api/v1/admin/products/{productId}/unpublish` | 平台强制下架商品 | productId:String | `Void` | platform-admin | `CatalogController.java` |
| 05-商品与分类管理 | `GET` | `/api/v1/categories` | 获取启用商品类目列表 | — | `List<CategoryResponseDTO>` | anonymous | `CatalogController.java` |
| 05-商品与分类管理 | `POST` | `/api/v1/merchants/{merchantId}/images` | 上传商品图片 | merchantId:String、body:FileUploadRequestDTO | `ProductImageUploadDTO` | authenticated + domain ACL | `CatalogController.java` |
| 05-商品与分类管理 | `GET` | `/api/v1/merchants/{merchantId}/products` | 商户查询本店商品（列表） | merchantId:String、page?:int、size?:int | `List<ProductResponseDTO>` | authenticated + domain ACL | `CatalogController.java` |
| 05-商品与分类管理 | `POST` | `/api/v1/merchants/{merchantId}/products` | 创建商品与初始 SKU | merchantId:String、body:ProductRequestDTO | `ProductResponseDTO` | authenticated + domain ACL | `CatalogController.java` |
| 05-商品与分类管理 | `GET` | `/api/v1/merchants/{merchantId}/products/page` | 商户查询本店商品（标准分页） | merchantId:String、q?:String、category?:String、status?:String、page?:int、size?:int、sort?:String | `PageResponseDTO<ProductResponseDTO>` | authenticated + domain ACL | `CatalogController.java` |
| 05-商品与分类管理 | `PUT` | `/api/v1/merchants/{merchantId}/products/{productId}` | 编辑商品基础信息与图片 | merchantId:String、productId:String、body:ProductRequestDTO | `Void` | authenticated + domain ACL | `CatalogController.java` |
| 05-商品与分类管理 | `POST` | `/api/v1/merchants/{merchantId}/products/{productId}/publish` | 上架或下架商品 | merchantId:String、productId:String、body:PublishRequestDTO | `Void` | authenticated + domain ACL | `CatalogController.java` |
| 05-商品与分类管理 | `POST` | `/api/v1/merchants/{merchantId}/products/{productId}/skus` | 新增商品规格（SKU） | merchantId:String、productId:String、body:SkuRequestDTO | `ProductResponseDTO` | authenticated + domain ACL | `CatalogController.java` |
| 05-商品与分类管理 | `PUT` | `/api/v1/merchants/{merchantId}/products/{productId}/skus/{skuId}/price` | 调整 SKU 售价 | merchantId:String、productId:String、skuId:String、body:PriceRequestDTO | `Void` | authenticated + domain ACL | `CatalogController.java` |
| 05-商品与分类管理 | `PUT` | `/api/v1/merchants/{merchantId}/products/{productId}/skus/{skuId}/status` | 启用或停用单个 SKU | merchantId:String、productId:String、skuId:String、body:SkuStatusRequestDTO | `Void` | authenticated + domain ACL | `CatalogController.java` |
| 05-商品与分类管理 | `GET` | `/api/v1/products` | 公开商品检索（列表） | merchantId?:String、q?:String、category?:String、minPriceCent?:Long、maxPriceCent?:Long、page?:int、size?:int | `List<ProductResponseDTO>` | anonymous | `CatalogController.java` |
| 05-商品与分类管理 | `GET` | `/api/v1/products/page` | 公开商品检索（标准分页与排序） | merchantId?:String、q?:String、category?:String、minPriceCent?:Long、maxPriceCent?:Long、page?:int、size?:int、sort?:String | `PageResponseDTO<ProductResponseDTO>` | anonymous | `CatalogController.java` |
| 05-商品与分类管理 | `GET` | `/api/v1/products/{productId}` | 获取商品详情与实时 SKU 报价 | productId:String | `ProductResponseDTO` | anonymous | `CatalogController.java` |
| 05-商品与分类管理 | `GET` | `/api/v1/products/{productId}/reviews` | 获取商品买家评价汇总 | productId:String、limit?:int | `ProductReviewSummaryResponseDTO` | anonymous | `CatalogController.java` |
| 06-库存管理 | `GET` | `/api/v1/merchants/{merchantId}/stock-movements` | 查询库存变动流水（列表） | merchantId:String、page?:int、size?:int、q?:String | `List<StockMovementResponseDTO>` | authenticated + domain ACL | `InventoryController.java` |
| 06-库存管理 | `GET` | `/api/v1/merchants/{merchantId}/stock-movements/page` | 查询库存变动流水（标准分页） | merchantId:String、page?:int、size?:int、q?:String | `PageResponseDTO<StockMovementResponseDTO>` | authenticated + domain ACL | `InventoryController.java` |
| 06-库存管理 | `GET` | `/api/v1/merchants/{merchantId}/stocks` | 查询商户 SKU 库存（列表） | merchantId:String、page?:int、size?:int | `List<StockResponseDTO>` | authenticated + domain ACL | `InventoryController.java` |
| 06-库存管理 | `GET` | `/api/v1/merchants/{merchantId}/stocks/page` | 查询商户 SKU 库存（标准分页） | merchantId:String、page?:int、size?:int、q?:String、availableBelow?:Integer | `PageResponseDTO<StockResponseDTO>` | authenticated + domain ACL | `InventoryController.java` |
| 06-库存管理 | `POST` | `/api/v1/merchants/{merchantId}/stocks/{skuId}/replenish` | SKU 幂等补货入库 | merchantId:String、skuId:String、body:ReplenishRequestDTO、Idempotency-Key:String | `Void` | authenticated + domain ACL | `InventoryController.java` |
| 07-首页发现与收藏推荐 | `GET` | `/api/v1/admin/redis-telemetry` | 平台获取双 Redis 与风控遥测 | — | `RedisTelemetryResponseDTO` | platform-admin | `DiscoveryController.java` |
| 07-首页发现与收藏推荐 | `GET` | `/api/v1/discovery/home` | 获取校园首页发现聚合数据 | — | `DiscoveryHomeResponseDTO` | anonymous | `DiscoveryController.java` |
| 07-首页发现与收藏推荐 | `GET` | `/api/v1/favorites` | 获取我的商品收藏列表 | — | `List<ProductResponseDTO>` | authenticated + domain ACL | `DiscoveryController.java` |
| 07-首页发现与收藏推荐 | `DELETE` | `/api/v1/products/{productId}/favorite` | 取消收藏商品 | productId:String | `FavoriteStatusResponseDTO` | authenticated + domain ACL | `DiscoveryController.java` |
| 07-首页发现与收藏推荐 | `GET` | `/api/v1/products/{productId}/favorite` | 查询单个商品收藏状态 | productId:String | `FavoriteStatusResponseDTO` | authenticated + domain ACL | `DiscoveryController.java` |
| 07-首页发现与收藏推荐 | `POST` | `/api/v1/products/{productId}/favorite` | 收藏商品 | productId:String | `FavoriteStatusResponseDTO` | authenticated + domain ACL | `DiscoveryController.java` |
| 07-首页发现与收藏推荐 | `GET` | `/api/v1/products/{productId}/recommendations` | 获取商详关联推荐 | productId:String | `ProductRecommendationsResponseDTO` | anonymous | `DiscoveryController.java` |
| 08-购物车 | `GET` | `/api/v1/cart` | 获取当前购物车明细 | — | `List<CartResponseDTO>` | authenticated + domain ACL | `CartController.java` |
| 08-购物车 | `POST` | `/api/v1/cart` | 原子加入购物车 | body:CartAddRequestDTO | `Void` | authenticated + domain ACL | `CartController.java` |
| 08-购物车 | `PUT` | `/api/v1/cart` | 设置购物车商品数量 | body:CartSetRequestDTO | `Void` | authenticated + domain ACL | `CartController.java` |
| 08-购物车 | `DELETE` | `/api/v1/cart/{skuId}` | 从购物车移出商品 | skuId:String | `Void` | authenticated + domain ACL | `CartController.java` |
| 09-订单交易与评价统计 | `GET` | `/api/v1/admin/orders` | 平台查询全量订单（列表） | state?:String、page?:int、size?:int | `List<OrderResponseDTO>` | platform-admin | `OrderController.java` |
| 09-订单交易与评价统计 | `GET` | `/api/v1/admin/orders/page` | 平台查询全量订单（标准分页） | state?:String、page?:int、size?:int、q?:String | `PageResponseDTO<OrderResponseDTO>` | platform-admin | `OrderController.java` |
| 09-订单交易与评价统计 | `GET` | `/api/v1/admin/statistics` | 平台查询全站基础订单统计 | — | `StatisticsResponseDTO` | platform-admin | `OrderController.java` |
| 09-订单交易与评价统计 | `GET` | `/api/v1/admin/statistics/operations` | 平台查询全站经营趋势报表 | periodDays?:int、to?:String | `OperationsStatisticsResponseDTO` | platform-admin | `OrderController.java` |
| 09-订单交易与评价统计 | `GET` | `/api/v1/merchants/{merchantId}/orders` | 商户查询本店订单（列表） | merchantId:String、state?:String、page?:int、size?:int | `List<OrderResponseDTO>` | authenticated + domain ACL | `OrderController.java` |
| 09-订单交易与评价统计 | `GET` | `/api/v1/merchants/{merchantId}/orders/page` | 商户查询本店订单（标准分页） | merchantId:String、state?:String、page?:int、size?:int、q?:String、pickupState?:String | `PageResponseDTO<OrderResponseDTO>` | authenticated + domain ACL | `OrderController.java` |
| 09-订单交易与评价统计 | `GET` | `/api/v1/merchants/{merchantId}/statistics` | 商户查询基础订单统计 | merchantId:String | `StatisticsResponseDTO` | authenticated + domain ACL | `OrderController.java` |
| 09-订单交易与评价统计 | `GET` | `/api/v1/merchants/{merchantId}/statistics/operations` | 商户查询经营趋势分析报表 | merchantId:String、periodDays?:int、to?:String | `OperationsStatisticsResponseDTO` | authenticated + domain ACL | `OrderController.java` |
| 09-订单交易与评价统计 | `GET` | `/api/v1/orders` | 消费者查询我的订单（列表） | state?:String、page?:int、size?:int | `List<OrderResponseDTO>` | authenticated + domain ACL | `OrderController.java` |
| 09-订单交易与评价统计 | `POST` | `/api/v1/orders` | 幂等提交订单（结算预占库存） | body:CheckoutRequestDTO、Idempotency-Key:String | `OrderResponseDTO` | authenticated + domain ACL | `OrderController.java` |
| 09-订单交易与评价统计 | `GET` | `/api/v1/orders/page` | 消费者查询我的订单（标准分页） | state?:String、page?:int、size?:int | `PageResponseDTO<OrderResponseDTO>` | authenticated + domain ACL | `OrderController.java` |
| 09-订单交易与评价统计 | `GET` | `/api/v1/orders/{orderId}` | 获取订单详情 | orderId:String | `OrderResponseDTO` | authenticated + domain ACL | `OrderController.java` |
| 09-订单交易与评价统计 | `POST` | `/api/v1/orders/{orderId}/cancel` | 取消未支付订单 | orderId:String | `OrderResponseDTO` | authenticated + domain ACL | `OrderController.java` |
| 09-订单交易与评价统计 | `POST` | `/api/v1/orders/{orderId}/pay` | 模拟支付订单 | orderId:String、channel?:String | `OrderResponseDTO` | authenticated + domain ACL | `OrderController.java` |
| 09-订单交易与评价统计 | `POST` | `/api/v1/orders/{orderId}/reviews` | 提交已完成订单评价 | orderId:String、body:OrderReviewRequestDTO | `List<ProductReviewResponseDTO>` | authenticated + domain ACL | `OrderController.java` |
| 10-到店自提履约 | `POST` | `/api/v1/merchants/{merchantId}/orders/{orderId}/prepare` | 商户开始备货 | merchantId:String、orderId:String | `Void` | authenticated + domain ACL | `FulfillmentController.java` |
| 10-到店自提履约 | `POST` | `/api/v1/merchants/{merchantId}/orders/{orderId}/ready` | 商户标记备货完成待自提 | merchantId:String、orderId:String | `Void` | authenticated + domain ACL | `FulfillmentController.java` |
| 10-到店自提履约 | `POST` | `/api/v1/merchants/{merchantId}/orders/{orderId}/verify` | 商户按订单号核销自提凭证 | merchantId:String、orderId:String、body:VerifyPickupRequestDTO | `OrderResponseDTO` | authenticated + domain ACL | `FulfillmentController.java` |
| 10-到店自提履约 | `POST` | `/api/v1/merchants/{merchantId}/pickups/quick-verify` | 商户 6 位短码快捷核销 | merchantId:String、body:VerifyPickupRequestDTO | `OrderResponseDTO` | authenticated + domain ACL | `FulfillmentController.java` |
| 10-到店自提履约 | `POST` | `/api/v1/orders/{orderId}/pickup-token` | 买家签发/重签自提凭证与 6 位短码 | orderId:String | `TokenResponseDTO` | authenticated + domain ACL | `FulfillmentController.java` |
| 11-售后服务与争议裁决 | `GET` | `/api/v1/admin/aftersales` | 平台查询售后争议单（列表） | state?:String、page?:int、size?:int | `List<AfterSaleResponseDTO>` | platform-admin | `AfterSaleController.java` |
| 11-售后服务与争议裁决 | `GET` | `/api/v1/admin/aftersales/page` | 平台查询售后争议单（标准分页） | state?:String、page?:int、size?:int | `PageResponseDTO<AfterSaleResponseDTO>` | platform-admin | `AfterSaleController.java` |
| 11-售后服务与争议裁决 | `POST` | `/api/v1/admin/orders/{orderId}/refund-decision` | 平台裁决争议退款 | orderId:String、body:ReviewRequestDTO | `Void` | platform-admin | `AfterSaleController.java` |
| 11-售后服务与争议裁决 | `GET` | `/api/v1/merchants/{merchantId}/aftersales` | 商户查询本店售后单（列表） | merchantId:String、state?:String、page?:int、size?:int | `List<AfterSaleResponseDTO>` | authenticated + domain ACL | `AfterSaleController.java` |
| 11-售后服务与争议裁决 | `GET` | `/api/v1/merchants/{merchantId}/aftersales/page` | 商户查询本店售后单（标准分页） | merchantId:String、state?:String、page?:int、size?:int | `PageResponseDTO<AfterSaleResponseDTO>` | authenticated + domain ACL | `AfterSaleController.java` |
| 11-售后服务与争议裁决 | `GET` | `/api/v1/merchants/{merchantId}/orders/{orderId}/after-sale-history` | 商户查看订单完整售后与事件历程 | merchantId:String、orderId:String | `List<OrderEventResponseDTO>` | authenticated + domain ACL | `AfterSaleController.java` |
| 11-售后服务与争议裁决 | `POST` | `/api/v1/merchants/{merchantId}/orders/{orderId}/refund-decision` | 商户审核退款申请 | merchantId:String、orderId:String、body:ReviewRequestDTO | `Void` | authenticated + domain ACL | `AfterSaleController.java` |
| 11-售后服务与争议裁决 | `POST` | `/api/v1/orders/{orderId}/appeal` | 买家向平台提起售后争议申诉 | orderId:String | `Void` | authenticated + domain ACL | `AfterSaleController.java` |
| 11-售后服务与争议裁决 | `POST` | `/api/v1/orders/{orderId}/refunds` | 买家发起未提货整单退款申请 | orderId:String、body:RefundRequestDTO | `AfterSaleResponseDTO` | authenticated + domain ACL | `AfterSaleController.java` |
| 12-知识库管理 | `GET` | `/api/v1/knowledge/bases` | 查询可见知识库列表 | — | `List<KnowledgeBaseResponseDTO>` | authenticated + domain ACL | `KnowledgeController.java` |
| 12-知识库管理 | `POST` | `/api/v1/knowledge/bases` | 创建知识库 | body:KnowledgeBaseRequestDTO | `KnowledgeBaseResponseDTO` | authenticated + domain ACL | `KnowledgeController.java` |
| 12-知识库管理 | `GET` | `/api/v1/knowledge/bases/{baseId}/documents` | 查询知识库文档（列表） | baseId:String、page?:int、size?:int | `List<KnowledgeDocumentResponseDTO>` | authenticated + domain ACL | `KnowledgeController.java` |
| 12-知识库管理 | `POST` | `/api/v1/knowledge/bases/{baseId}/documents` | 上传知识文档（新文档或新版本） | baseId:String、body:DocumentUploadRequestDTO | `KnowledgeDocumentResponseDTO` | authenticated + domain ACL | `KnowledgeController.java` |
| 12-知识库管理 | `GET` | `/api/v1/knowledge/bases/{baseId}/documents/page` | 查询知识库文档（标准分页） | baseId:String、page?:int、size?:int | `PageResponseDTO<KnowledgeDocumentResponseDTO>` | authenticated + domain ACL | `KnowledgeController.java` |
| 12-知识库管理 | `GET` | `/api/v1/knowledge/documents/{documentId}` | 获取知识文档详情与正文 | documentId:String | `KnowledgeDocumentResponseDTO` | authenticated + domain ACL | `KnowledgeController.java` |
| 12-知识库管理 | `POST` | `/api/v1/knowledge/documents/{documentId}/index` | 触发文档向量与检索索引构建 | documentId:String | `KnowledgeDocumentResponseDTO` | authenticated + domain ACL | `KnowledgeController.java` |
| 12-知识库管理 | `POST` | `/api/v1/knowledge/documents/{documentId}/publish` | 发布知识文档使其参与导购检索 | documentId:String | `Void` | authenticated + domain ACL | `KnowledgeController.java` |
| 12-知识库管理 | `POST` | `/api/v1/knowledge/documents/{documentId}/withdraw` | 撤回已发布知识文档 | documentId:String | `Void` | authenticated + domain ACL | `KnowledgeController.java` |
| 13-AI智能导购 | `POST` | `/api/v1/ai/chat` | 发送 AI 智能导购消息（完整 JSON） | body:ChatRequestDTO | `ChatResponseDTO` | authenticated + domain ACL | `ShoppingAiController.java` |
| 13-AI智能导购 | `GET` | `/api/v1/ai/conversations` | 查询我的导购会话列表 | page?:int、size?:int | `List<ConversationResponseDTO>` | authenticated + domain ACL | `ShoppingAiController.java` |
| 13-AI智能导购 | `PATCH` | `/api/v1/ai/conversations/{conversationId}` | 重命名导购会话标题 | conversationId:String、body:RenameConversationRequestDTO | `ConversationResponseDTO` | authenticated + domain ACL | `ShoppingAiController.java` |
| 13-AI智能导购 | `GET` | `/api/v1/ai/conversations/{conversationId}/messages` | 获取会话历史消息与知识引用 | conversationId:String | `List<MessageResponseDTO>` | authenticated + domain ACL | `ShoppingAiController.java` |
| 13-AI智能导购 | `GET` | `/api/v1/ai/conversations/{conversationId}/proposals` | 获取会话关联的加购提案列表 | conversationId:String | `List<ProposalResponseDTO>` | authenticated + domain ACL | `ShoppingAiController.java` |
| 13-AI智能导购 | `POST` | `/api/v1/ai/conversations/{conversationId}/turn/cancel` | 请求取消当前进行中的导购轮次 | conversationId:String | `ConversationTurnStatusResponseDTO` | authenticated + domain ACL | `ShoppingAiController.java` |
| 13-AI智能导购 | `GET` | `/api/v1/ai/conversations/{conversationId}/turn/status` | 查询会话当前轮次执行状态 | conversationId:String | `ConversationTurnStatusResponseDTO` | authenticated + domain ACL | `ShoppingAiController.java` |
| 13-AI智能导购 | `POST` | `/api/v1/ai/debug/retrieval` | 知识库检索命中调试 | body:KnowledgeDebugRequestDTO | `KnowledgeDebugResponseDTO` | authenticated + domain ACL | `ShoppingAiController.java` |
| 13-AI智能导购 | `POST` | `/api/v1/ai/image-search` | 多模态以图搜商品 | body:ImageSearchRequestDTO | `ImageSearchResponseDTO` | authenticated + domain ACL | `ShoppingAiController.java` |
| 13-AI智能导购 | `POST` | `/api/v1/ai/proposals/{proposalId}/confirm` | 确认 AI 推荐提案并原子加购 | proposalId:String、body:ConfirmProposalRequestDTO | `ProposalResponseDTO` | authenticated + domain ACL | `ShoppingAiController.java` |
| 13-AI智能导购 | `POST` | `/api/v1/ai/proposals/{proposalId}/reject` | 拒绝 AI 推荐提案 | proposalId:String | `Void` | authenticated + domain ACL | `ShoppingAiController.java` |
| 14-审计日志 | `GET` | `/api/v1/admin/audit-logs` | 平台游标分页查询全量审计日志 | merchantId?:String、action?:String、targetId?:String、from?:String、to?:String、cursor?:String、size?:int | `AuditLogPageResponseDTO` | platform-admin | `AuditController.java` |
| 14-审计日志 | `GET` | `/api/v1/merchants/{merchantId}/audit-logs` | 商户游标分页查询本商户审计日志 | merchantId:String、action?:String、targetId?:String、from?:String、to?:String、cursor?:String、size?:int | `AuditLogPageResponseDTO` | authenticated + domain ACL | `AuditController.java` |
| 15-可观测性与运行指标 | `GET` | `/api/v1/admin/observability/snapshot` | 平台获取可观测性与延迟分位快照 | — | `ObservabilitySnapshotResponseDTO` | platform-admin | `ObservabilityController.java` |
| 16-商户经营洞察 | `GET` | `/api/v1/merchants/{merchantId}/insights` | 商户查询经营健康度与补货洞察 | merchantId:String、days?:int | `MerchantInsightsResponseDTO` | authenticated + domain ACL | `MerchantInsightsController.java` |
| 17-平台治理总览 | `GET` | `/api/v1/admin/governance/overview` | 平台获取运营治理健康总览 | days?:Integer | `PlatformGovernanceOverviewResponseDTO` | platform-admin | `PlatformGovernanceController.java` |
| 18-AI供应商与能力路由管理 | `GET` | `/api/v1/admin/ai/providers` | 查询全部 AI 供应商与脱敏 Key 池 | — | `AiProviderListResponseDTO` | platform-admin | `AdminAiProviderController.java` |
| 18-AI供应商与能力路由管理 | `POST` | `/api/v1/admin/ai/providers` | 创建 AI 供应商 | body:CreateAiProviderRequestDTO | `AiProviderMutationResponseDTO` | platform-admin | `AdminAiProviderController.java` |
| 18-AI供应商与能力路由管理 | `POST` | `/api/v1/admin/ai/providers/models/discover` | 在线拉取上游可用模型列表并智能分类 | body:DiscoverAiModelsRequestDTO | `AiProviderModelDiscoveryResponseDTO` | platform-admin | `AdminAiProviderController.java` |
| 18-AI供应商与能力路由管理 | `GET` | `/api/v1/admin/ai/providers/presets` | 查询内置 AI 供应商预设模板 | — | `List<AiProviderPresetResponseDTO>` | platform-admin | `AdminAiProviderController.java` |
| 18-AI供应商与能力路由管理 | `POST` | `/api/v1/admin/ai/providers/probe` | 在线连通性探活与首字延迟测速 | body:ProbeAiProviderRequestDTO | `AiProviderProbeResponseDTO` | platform-admin | `AdminAiProviderController.java` |
| 18-AI供应商与能力路由管理 | `DELETE` | `/api/v1/admin/ai/providers/{providerId}` | 删除 AI 供应商 | providerId:String | `AiSyncResultResponseDTO` | platform-admin | `AdminAiProviderController.java` |
| 18-AI供应商与能力路由管理 | `PUT` | `/api/v1/admin/ai/providers/{providerId}` | 更新 AI 供应商基础配置 | providerId:String、body:UpdateAiProviderRequestDTO | `AiProviderMutationResponseDTO` | platform-admin | `AdminAiProviderController.java` |
| 18-AI供应商与能力路由管理 | `POST` | `/api/v1/admin/ai/providers/{providerId}/keys` | 为供应商追加加密 API Key | providerId:String、body:CreateAiProviderKeyRequestDTO | `AiProviderKeyMutationResponseDTO` | platform-admin | `AdminAiProviderController.java` |
| 18-AI供应商与能力路由管理 | `POST` | `/api/v1/admin/ai/providers/{providerId}/keys/batch` | 批量加密导入多条 API Key | providerId:String、body:BatchCreateAiProviderKeysRequestDTO | `BatchCreateAiProviderKeysResponseDTO` | platform-admin | `AdminAiProviderController.java` |
| 18-AI供应商与能力路由管理 | `DELETE` | `/api/v1/admin/ai/providers/{providerId}/keys/{keyId}` | 删除指定 API Key | providerId:String、keyId:String | `AiSyncResultResponseDTO` | platform-admin | `AdminAiProviderController.java` |
| 18-AI供应商与能力路由管理 | `PUT` | `/api/v1/admin/ai/providers/{providerId}/keys/{keyId}` | 更新或轮换指定 API Key | providerId:String、keyId:String、body:UpdateAiProviderKeyRequestDTO | `AiProviderKeyMutationResponseDTO` | platform-admin | `AdminAiProviderController.java` |
| 18-AI供应商与能力路由管理 | `PUT` | `/api/v1/admin/ai/providers/{providerId}/models` | 保存 AI 供应商持久模型目录 | providerId:String、body:SaveAiProviderModelsRequestDTO | `AiProviderModelCatalogResponseDTO` | platform-admin | `AdminAiProviderController.java` |
| 18-AI供应商与能力路由管理 | `GET` | `/api/v1/admin/ai/routing` | 查询五类 AI 能力槽位路由总览 | — | `AiRoutingOverviewResponseDTO` | platform-admin | `AdminAiProviderController.java` |
| 18-AI供应商与能力路由管理 | `GET` | `/api/v1/admin/ai/routing/observability` | 查询 AI 路由运行观测与故障转移事件流 | — | `AiRoutingObservabilityResponseDTO` | platform-admin | `AdminAiProviderController.java` |
| 18-AI供应商与能力路由管理 | `POST` | `/api/v1/admin/ai/routing/sync` | 手动触发权威配置快照全量热同步 | — | `AiSyncResultResponseDTO` | platform-admin | `AdminAiProviderController.java` |
| 18-AI供应商与能力路由管理 | `PUT` | `/api/v1/admin/ai/routing/{capability}` | 更新指定能力槽位路由策略与目标链 | capability:String、body:UpdateAiRoutingPolicyRequestDTO | `AiRoutingMutationResponseDTO` | platform-admin | `AdminAiProviderController.java` |
| 18-AI供应商与能力路由管理 | `POST` | `/api/v1/admin/ai/routing/{capability}/playground` | 执行能力槽位实时路由演练与故障转移追踪 | capability:String、body:AiRoutingPlaygroundRequestDTO | `AiRoutingPlaygroundResponseDTO` | platform-admin | `AdminAiProviderController.java` |
| 18-AI供应商与能力路由管理 | `POST` | `/api/v1/admin/ai/routing/{capability}/reset-health` | 复位能力槽位或节点冷却与熔断态 | capability:String、body:ResetAiHealthRequestDTO | `AiSyncResultResponseDTO` | platform-admin | `AdminAiProviderController.java` |

## DTO 字段索引

以下字段由 API DTO 自动提取，中文释义同步写入 `openapi.json` 供 Apifox 直接导入；权限与状态语义见 `behavior-v1.1.md`。

### `AdmissionResponseDTO`

`applicationId`、`merchantName`、`category`、`contactName`、`contactPhone`、`storeName`、`location`、`status`、`rejectionReason`、`merchantId`

### `AfterSaleResponseDTO`

`id`、`orderId`、`merchantId`、`status`、`reason`、`decisionReason`、`createdAt`、`evidenceImageUrl`

### `AiDegradedHealthItemResponseDTO`

`capability`、`providerId`、`providerName`、`keyId`、`keyLabel`、`keyMask`、`state`、`circuitState`、`cooldownRemainingSec`、`lastErrorCategory`、`lastHttpStatus`、`failureCount`

### `AiErrorBreakdownItemResponseDTO`

`category`、`count`

### `AiKeyRuntimeHealthResponseDTO`

`state`、`cooldownRemainingSec`、`ewmaTtftMs`、`lastErrorCategory`、`lastHttpStatus`、`successCount`、`failureCount`、`failoverCount`、`circuitState`、`failuresInWindow`、`promptTokens`、`completionTokens`、`totalTokens`、`lastSuccessAt`、`lastFailureAt`

### `AiObservabilitySummaryResponseDTO`

`totalRequests`、`successRequests`、`failedRequests`、`failoverSuccessCount`、`successRate`、`avgTtftMs`、`p50TtftMs`、`p95TtftMs`、`promptTokens`、`completionTokens`、`totalTokens`、`activeCooldownCount`、`circuitOpenCount`、`exhaustedKeyCount`

### `AiPlaygroundHopResponseDTO`

`attempt`、`tierCode`、`providerId`、`providerName`、`keyMask`、`model`、`ok`、`httpStatus`、`errorCategory`、`safeMessage`、`ttftMs`、`totalMs`、`simulated`

### `AiPlaygroundRerankItemResponseDTO`

`index`、`score`、`text`

### `AiProviderCompatOptionsDTO`

`rerankAdapter`、`tokenParam`、`supportsJsonMode`、`supportsStreamUsage`

### `AiProviderEndpointPathsDTO`

`chatPath`、`embeddingPath`、`rerankPath`、`modelsPath`

### `AiProviderKeyMutationResponseDTO`

`key`、`revision`、`syncStatus`

### `AiProviderKeyResponseDTO`

`keyId`、`providerId`、`label`、`keyMask`、`hasKey`、`weight`、`status`、`lastProbeOk`、`lastProbeHttpStatus`、`lastProbeLatencyMs`、`lastProbeError`、`lastProbeAt`、`runtimeHealth`、`createdAt`、`updatedAt`

### `AiProviderListResponseDTO`

`revision`、`syncStatus`、`pythonRevision`、`items`

### `AiProviderModelCatalogResponseDTO`

`providerId`、`modelsSyncedAt`、`enabledModelCount`、`totalModelCount`、`models`

### `AiProviderModelDiscoveryResponseDTO`

`ok`、`httpStatus`、`totalMs`、`errorCategory`、`safeMessage`、`persisted`、`modelsSyncedAt`、`models`

### `AiProviderModelResponseDTO`

`modelId`、`displayName`、`capabilities`、`suggestedDimensions`、`contextLength`、`source`、`manualOverride`、`enabled`、`updatedAt`

### `AiProviderModelUpsertRequestDTO`

`modelId`、`displayName`、`capabilities`、`suggestedDimensions`、`contextLength`、`source`、`manualOverride`、`enabled`

### `AiProviderMutationResponseDTO`

`provider`、`revision`、`syncStatus`

### `AiProviderPresetResponseDTO`

`presetCode`、`displayName`、`protocol`、`defaultBaseUrl`、`suggestedChatModels`、`suggestedEmbeddingModels`、`suggestedVisionModels`、`suggestedRerankerModels`、`description`

### `AiProviderProbeResponseDTO`

`ok`、`httpStatus`、`ttftMs`、`totalMs`、`detectedDimensions`、`errorCategory`、`safeMessage`

### `AiProviderResponseDTO`

`providerId`、`name`、`presetCode`、`protocol`、`baseUrl`、`egressProxyUrl`、`connectTimeoutMs`、`readTimeoutMs`、`status`、`remark`、`extraHeaders`、`endpointPaths`、`compatOptions`、`modelsSyncedAt`、`enabledModelCount`、`totalModelCount`、`models`、`createdAt`、`updatedAt`、`activeKeyCount`、`keys`

### `AiRouteTargetRequestDTO`

`targetId`、`providerId`、`upstreamModel`、`priority`、`weight`、`dimensions`、`enabled`

### `AiRouteTargetResponseDTO`

`targetId`、`capability`、`providerId`、`providerName`、`providerStatus`、`upstreamModel`、`priority`、`weight`、`dimensions`、`enabled`、`activeKeyCount`、`healthState`、`ewmaTtftMs`、`failoverCount`

### `AiRoutingEventResponseDTO`

`eventId`、`timestamp`、`capability`、`strategy`、`outcome`、`failoverOccurred`、`totalMs`、`ttftMs`、`promptTokens`、`completionTokens`、`winningProviderName`、`winningKeyMask`、`winningModel`、`errorCategory`、`attemptsCount`、`hopsSummary`

### `AiRoutingMutationResponseDTO`

`policy`、`revision`、`syncStatus`

### `AiRoutingObservabilityResponseDTO`

`revision`、`pythonRevision`、`syncStatus`、`windowSeconds`、`summary`、`errorBreakdown`、`degradedItems`、`recentEvents`

### `AiRoutingOverviewResponseDTO`

`revision`、`pythonRevision`、`syncStatus`、`policies`

### `AiRoutingPlaygroundRequestDTO`

`prompt`、`secondText`、`documents`、`imageBase64`、`simulatePrimaryFailure`、`maxTokens`、`timeoutMs`

### `AiRoutingPlaygroundResponseDTO`

`ok`、`capability`、`strategy`、`winningProviderId`、`winningProviderName`、`winningKeyMask`、`winningModel`、`usedEnvFallback`、`ttftMs`、`totalMs`、`tokensPerSec`、`promptTokens`、`completionTokens`、`totalTokens`、`outputPreview`、`detectedDimensions`、`embeddingSimilarity`、`rerankResults`、`errorCategory`、`safeMessage`、`hops`

### `AiRoutingPolicyResponseDTO`

`capability`、`strategy`、`maxAttempts`、`firstTokenTimeoutMs`、`fallbackToEnv`、`cbFailureThreshold`、`cbCooldownSeconds`、`revision`、`updatedAt`、`envFallbackAvailable`、`targets`

### `AiSyncResultResponseDTO`

`revision`、`syncStatus`、`pythonRevision`、`message`

### `AuditLogPageResponseDTO`

`items`、`size`、`hasNext`、`nextCursor`

### `AuditLogResponseDTO`

`id`、`actorUserId`、`action`、`targetId`、`merchantId`、`detail`、`createdAt`

### `BatchCreateAiProviderKeysRequestDTO`

`items`

### `BatchCreateAiProviderKeysResponseDTO`

`createdCount`、`skippedCount`、`keys`、`revision`、`syncStatus`

### `CartAddRequestDTO`

`skuId`、`quantity`

### `CartResponseDTO`

`merchantId`、`merchantName`、`skuId`、`title`、`specKey`、`imageUrl`、`priceCent`、`quoteVersion`、`quantity`、`available`、`sellable`

### `CartSetRequestDTO`

`skuId`、`quantity`

### `CategoryRequestDTO`

`code`、`name`、`active`

### `CategoryResponseDTO`

`code`、`name`、`active`

### `ChatRequestDTO`

`conversationId`、`question`、`uiState`

### `ChatResponseDTO`

`conversationId`、`answer`、`mode`、`retrievalMode`、`warning`、`citations`、`proposal`、`latencyMs`、`budgetMaxCent`、`blocks`

### `CheckoutItemDTO`

`skuId`、`quantity`、`expectedPriceCent`、`expectedVersion`

### `CheckoutRequestDTO`

`merchantId`、`items`、`buyerRemark`、`pickupSlot`

### `CitationResponseDTO`

`documentId`、`title`、`snippet`

### `ConfirmProposalRequestDTO`

`selectedSkuIds`、`itemQuantities`

### `ConversationResponseDTO`

`id`、`title`、`createdAt`、`lastActiveAt`、`summary`

### `ConversationTurnStatusResponseDTO`

`conversationId`、`status`、`cancelRequestedAt`

### `CreateAiProviderKeyRequestDTO`

`label`、`apiKey`、`weight`、`status`

### `CreateAiProviderRequestDTO`

`name`、`presetCode`、`protocol`、`baseUrl`、`egressProxyUrl`、`connectTimeoutMs`、`readTimeoutMs`、`status`、`remark`、`extraHeaders`、`endpointPaths`、`compatOptions`、`initialKeyLabel`、`initialApiKey`、`initialKeyWeight`

### `CsrfTokenResponseDTO`

`headerName`、`token`

### `CurrentUserResponseDTO`

`userId`、`username`、`displayName`、`status`

### `DiscoverAiModelsRequestDTO`

`providerId`、`keyId`、`protocol`、`baseUrl`、`egressProxyUrl`、`apiKey`、`extraHeaders`、`endpointPaths`、`timeoutMs`、`persist`

### `DiscoveryHomeResponseDTO`

`hotKeywords`、`hotProducts`、`recommendedProducts`、`recentProducts`、`favoriteProductIds`

### `DocumentUploadRequestDTO`

`rootId`、`title`、`filename`、`contentType`、`base64`

### `FavoriteStatusResponseDTO`

`productId`、`favorited`

### `FileUploadRequestDTO`

`filename`、`contentType`、`base64`

### `GovernanceRiskAlertResponseDTO`

`code`、`severity`、`title`、`count`、`detail`、`targetRoute`

### `ImageResponseDTO`

`url`、`imageId`、`provider`、`sortOrder`

### `ImageSearchRequestDTO`

`filename`、`contentType`、`base64`、`hint`、`merchantId`、`limit`

### `ImageSearchResponseDTO`

`mode`、`recognizedName`、`recognizedCategory`、`keywords`、`summary`、`warning`、`products`

### `InvitationRequestDTO`

`username`

### `InvitationResponseDTO`

`id`、`merchantId`、`targetUserId`、`status`、`expiresAt`

### `KnowledgeBaseRequestDTO`

`merchantId`、`name`、`visibility`

### `KnowledgeBaseResponseDTO`

`id`、`name`、`merchantId`、`visibility`

### `KnowledgeDebugHitResponseDTO`

`documentId`、`title`、`rootId`、`version`、`snippet`、`rank`、`score`、`scoreType`

### `KnowledgeDebugRequestDTO`

`question`、`answerPreview`

### `KnowledgeDebugResponseDTO`

`query`、`retrievalMode`、`answerMode`、`answerPreview`、`warning`、`hits`、`latencyMs`

### `KnowledgeDocumentResponseDTO`

`id`、`rootId`、`baseId`、`title`、`version`、`status`、`indexStatus`、`error`、`content`、`createdAt`

### `LoginRequestDTO`

`username`、`password`

### `MembershipResponseDTO`

`merchantId`、`userId`、`role`、`status`

### `MerchantInsightsResponseDTO`

`merchantId`、`merchantName`、`windowDays`、`generatedAt`、`healthStatus`、`totalOrders`、`paidOrders`、`completedOrders`、`refundedOrders`、`refundRate`、`completedAmountCent`、`pendingPickupCount`、`readyPickupCount`、`openAfterSaleCount`、`activeSkuCount`、`zeroStockSkuCount`、`lowStockSkuCount`、`restockAlerts`、`actionHints`、`truncated`

### `MerchantProfileRequestDTO`

`name`、`storeName`、`location`、`description`、`businessHours`、`imageUrl`

### `MerchantResponseDTO`

`merchantId`、`name`、`category`、`status`、`storeId`、`storeName`、`location`、`description`、`businessHours`、`imageUrl`

### `MessageBlockResponseDTO`

`id`、`kind`、`text`、`component`、`status`、`props`

### `MessageResponseDTO`

`id`、`role`、`content`、`createdAt`、`citations`、`citationStatus`、`blocks`

### `ObservabilitySnapshotResponseDTO`

`generatedAt`、`uptimeSeconds`、`inFlightRequests`、`totalRequests`、`status2xxCount`、`status4xxCount`、`status5xxCount`、`errorRate`、`heapUsedBytes`、`heapMaxBytes`、`nonHeapUsedBytes`、`liveThreads`、`peakThreads`、`gcCount`、`gcTimeMs`、`routes`、`customCounters`

### `OperationsStatisticsResponseDTO`

`periodStart`、`periodEnd`、`timezone`、`asOf`、`totalOrders`、`paidOrders`、`refundedOrders`、`completedAmountCent`、`refundRate`、`trend`、`statuses`、`products`、`metricNote`

### `OrderEventResponseDTO`

`eventId`、`type`、`occurredAt`、`actorRole`、`reason`

### `OrderItemResponseDTO`

`skuId`、`title`、`specKey`、`imageUrl`、`unitPriceCent`、`quantity`

### `OrderResponseDTO`

`orderId`、`buyerId`、`merchantId`、`merchantName`、`storeId`、`pickupStoreName`、`pickupLocation`、`buyerRemark`、`pickupSlot`、`paymentChannel`、`paymentTradeNo`、`reviewed`、`status`、`totalCent`、`deadline`、`createdAt`、`items`、`events`、`pickup`、`afterSale`

### `OrderReviewRequestDTO`

`rating`、`tags`、`content`

### `PageResponseDTO`

`items`、`page`、`size`、`total`、`hasNext`

### `PermissionResponseDTO`

`code`、`label`、`grantable`

### `PickupResponseDTO`

`status`、`expiresAt`、`pickupCode`

### `PlatformGovernanceOverviewResponseDTO`

`windowDays`、`generatedAt`、`healthLevel`、`totalMerchants`、`activeMerchants`、`suspendedMerchants`、`pendingApplications`、`totalProducts`、`publishedProducts`、`openAfterSales`、`platformReviewAfterSales`、`failedKnowledgeDocs`、`indexingKnowledgeDocs`、`riskAlerts`、`actionHints`

### `PriceRequestDTO`

`priceCent`、`expectedVersion`

### `ProbeAiProviderRequestDTO`

`capability`、`providerId`、`keyId`、`protocol`、`baseUrl`、`egressProxyUrl`、`apiKey`、`model`、`dimensions`、`extraHeaders`、`endpointPaths`、`compatOptions`、`timeoutMs`

### `ProductImageUploadDTO`

`url`

### `ProductRecommendationsResponseDTO`

`boughtTogether`、`sameStoreHot`

### `ProductRequestDTO`

`title`、`description`、`categoryCode`、`imageUrl`、`imageUrls`、`skus`、`expectedVersion`

### `ProductResponseDTO`

`productId`、`merchantId`、`merchantName`、`merchantStoreName`、`merchantLocation`、`storeId`、`title`、`description`、`categoryCode`、`imageUrl`、`images`、`status`、`version`、`skus`

### `ProductReviewResponseDTO`

`id`、`productId`、`buyerDisplayName`、`rating`、`tags`、`content`、`createdAt`

### `ProductReviewSummaryResponseDTO`

`productId`、`averageRating`、`totalCount`、`items`

### `ProposalItemResponseDTO`

`skuId`、`productId`、`merchantId`、`title`、`specKey`、`imageUrl`、`priceCent`、`quoteVersion`、`quantity`、`detailAvailable`、`detailUnavailableReason`、`reason`、`available`

### `ProposalResponseDTO`

`id`、`status`、`items`、`expiresAt`

### `PublishRequestDTO`

`published`

### `RedisTelemetryResponseDTO`

`redisEnabled`、`securityConnected`、`cacheConnected`、`namespace`、`crawlerBlockedCount`、`rateLimitedCount`、`orderBrushBlockedCount`、`pinLockoutCount`、`displayCacheFailures`、`topHotKeywords`、`topSellingProductIds`、`activeRealtimeSubscribers`、`delayedExpiryQueueSize`

### `RefundRequestDTO`

`reason`、`evidenceImageUrl`

### `RegisterRequestDTO`

`username`、`password`、`displayName`

### `RegisterResponseDTO`

`userId`

### `RenameConversationRequestDTO`

`title`

### `ReplenishRequestDTO`

`quantity`

### `ResetAiHealthRequestDTO`

`providerId`、`keyId`

### `RestockAlertResponseDTO`

`skuId`、`productId`、`productTitle`、`specKey`、`available`、`recentSoldQuantity`、`estimatedDaysOfCover`、`suggestedRestockQuantity`、`urgency`

### `ReviewRequestDTO`

`approved`、`reason`

### `RoleAssignmentRequestDTO`

`roleCode`

### `RoleRequestDTO`

`name`、`permissions`

### `RoleResponseDTO`

`code`、`name`、`permissions`、`builtin`

### `RouteMetricResponseDTO`

`method`、`route`、`count`、`status2xx`、`status4xx`、`status5xx`、`avgLatencyMs`、`p50LatencyMs`、`p95LatencyMs`、`p99LatencyMs`、`maxLatencyMs`

### `SaveAiProviderModelsRequestDTO`

`models`

### `SkuRequestDTO`

`specKey`、`priceCent`

### `SkuResponseDTO`

`skuId`、`specKey`、`priceCent`、`status`、`quoteVersion`、`available`

### `SkuStatusRequestDTO`

`active`、`expectedVersion`

### `StateRequestDTO`

`active`、`reason`

### `StatisticsProductDTO`

`productId`、`title`、`quantity`

### `StatisticsResponseDTO`

`totalOrders`、`pendingCount`、`paidCount`、`completedCount`、`refundedCount`、`completedAmountCent`

### `StatisticsStatusDTO`

`status`、`orderCount`、`amountCent`

### `StatisticsTrendDTO`

`day`、`orderCount`

### `StockMovementResponseDTO`

`id`、`skuId`、`type`、`quantity`、`bizKey`、`createdAt`

### `StockResponseDTO`

`skuId`、`productId`、`productTitle`、`specKey`、`imageUrl`、`storeId`、`onHand`、`reserved`、`available`、`version`

### `SubmitMerchantApplicationRequestDTO`

`merchantName`、`category`、`contactName`、`contactPhone`、`storeName`、`location`

### `SubmitMerchantApplicationResponseDTO`

`applicationId`、`status`

### `TokenResponseDTO`

`token`、`expiresAt`、`pickupCode`、`pinCode`、`qrPayload`

### `UiStateDTO`

`selectedSkuIds`、`itemQuantities`、`activeCanvasTab`

### `UpdateAiProviderKeyRequestDTO`

`label`、`apiKey`、`weight`、`status`

### `UpdateAiProviderRequestDTO`

`name`、`presetCode`、`protocol`、`baseUrl`、`egressProxyUrl`、`connectTimeoutMs`、`readTimeoutMs`、`status`、`remark`、`extraHeaders`、`endpointPaths`、`compatOptions`

### `UpdateAiRoutingPolicyRequestDTO`

`strategy`、`maxAttempts`、`firstTokenTimeoutMs`、`fallbackToEnv`、`cbFailureThreshold`、`cbCooldownSeconds`、`targets`

### `VerifyPickupRequestDTO`

`token`

### `WorkspaceResponseDTO`

`platformAdmin`、`merchantPermissions`、`memberships`、`merchants`

## 执行与持续一致性验证

```bash
python scripts/generate-api-contract.py --check
python scripts/verify-api-contract.py
python scripts/verify-api-schemas.py
```

Apifox 导入方法（含 13 个中文分包与 CSRF 前置脚本）见 [Apifox 导入指南](apifox-import.md)。
前端当前请求层是 `frontend/src/services/api.js`；完整真实浏览器与后端联调命令见 `frontend/tests/live_ui.py` 和 `scripts/smoke-full.py`。

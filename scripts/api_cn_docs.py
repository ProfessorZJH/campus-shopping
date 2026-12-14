"""OpenAPI / Apifox 中文分包、接口摘要、参数与 DTO 字段注释注册表。

设计目标：
1. 与 Java Controller 1:1 映射为 13 个中文一级模块目录（同时写入 OpenAPI `tags` 与 Apifox `x-apifox-folder`）。
2. 为全量路由提供中文 `summary` 与 `description`，为全量参数与 DTO 字段提供中文 `description`。
3. 生成时强制校验覆盖率，新增接口或字段未补中文注释将直接报错，避免契约漂移。
"""
from __future__ import annotations

# 13 个 Java Controller 与 Apifox 中文一级目录 1:1 映射（按业务主链路排序）
CONTROLLER_FOLDERS: dict[str, tuple[str, str]] = {
    'AuthController.java': (
        '01-认证与会话',
        '用户注册、登录、退出登录、当前账号查询与同源 Cookie 会话 CSRF 令牌获取。',
    ),
    'WorkspaceController.java': (
        '02-工作台与成员管理',
        '当前用户的多身份工作台权限聚合、商户员工邀请发起/接受与成员权限撤销。',
    ),
    'MerchantApplicationController.java': (
        '03-商户入驻与店铺管理',
        '商户入驻申请与幂等提交、平台审核、商户启停状态管理、公开门店浏览与店铺资料/门头图维护。',
    ),
    'RoleController.java': (
        '04-商户角色与权限(RBAC)',
        '商户自定义角色增删改查、可授予权限字典查询与成员角色动态分配。',
    ),
    'CatalogController.java': (
        '05-商品与分类管理',
        '商品类目维护、消费者公开商品列表/分页/详情/评价查询、商户商品与多规格 SKU/改价/上下架/图片上传及平台商品监管。',
    ),
    'InventoryController.java': (
        '06-库存管理',
        '商户 SKU 实物与预占库存查询、低库存筛选、幂等补货及库存变动流水查询。',
    ),
    'DiscoveryController.java': (
        '07-首页发现与收藏推荐',
        '校园首页发现（热搜词、热销榜、推荐、足迹、收藏）、商品收藏增删查、商详同单共现推荐与平台双 Redis 安全/缓存遥测。',
    ),
    'CartController.java': (
        '08-购物车',
        '消费者购物车列表查询、原子加购、数量修改与移出购物车（实时关联价格版本与可售库存）。',
    ),
    'OrderController.java': (
        '09-订单交易与评价统计',
        '幂等结算建单、模拟支付、取消订单、已提货订单评价、消费者/商户/平台三端订单查询及经营统计报表。',
    ),
    'FulfillmentController.java': (
        '10-到店自提履约',
        '商户备货、备货完成、买家签发自提凭证/6位短码与二维码、订单精准核销及门店 6 位短码一键快捷核销。',
    ),
    'AfterSaleController.java': (
        '11-售后服务与争议裁决',
        '买家未提货整单退款申请与申诉、商户退款审核与售后历程追踪、平台争议订单最终裁决。',
    ),
    'KnowledgeController.java': (
        '12-知识库管理',
        '平台与商户知识库创建、文档上传（文本/Markdown/PDF）、向量索引构建、版本发布与撤回。',
    ),
    'ShoppingAiController.java': (
        '13-AI智能导购',
        'AI 智能导购完整 JSON 问答、历史会话与消息查询、轮次运行状态查询与取消、购物提案确认加购/拒绝及知识检索调试。',
    ),
    'AuditController.java': (
        '14-审计日志',
        '平台管理员与商户管理员只读游标分页查询审计日志（含合规脱敏与租户严格隔离）。',
    ),
    'ObservabilityController.java': (
        '15-可观测性与运行指标',
        '平台管理员获取进程内 HTTP 分位延迟、在途请求与 JVM 内存/线程/GC 健康快照（Prometheus 文本端点另见 GET /api/v1/admin/observability/metrics）。',
    ),
    'MerchantInsightsController.java': (
        '16-商户经营洞察',
        '商户与平台管理员只读查询门店经营健康度、在售规格补货紧急度 Top 10、履约与售后压力及可执行建议。',
    ),
    'PlatformGovernanceController.java': (
        '17-平台治理总览',
        '平台管理员只读查询全站商户经营、入驻待审、商品上架、售后争议与知识库索引健康治理总览与风险告警。',
    ),
}

ACCESS_LABELS: dict[str, str] = {
    'anonymous': '匿名公开（写请求仍需携带 CSRF 令牌）',
    'platform-admin': '需登录且具备平台管理员角色（PLATFORM_ADMIN）',
    'authenticated + domain ACL': '需登录并通过服务端实时领域/商户权限校验',
}

# 全量 111 条路由中文摘要与业务说明（key = "METHOD /api/v1/..."）
ROUTE_DOCS: dict[str, tuple[str, str]] = {
    # 01-认证与会话 (5)
    'GET /api/v1/auth/csrf': ('获取 CSRF 令牌', '获取当前会话的 CSRF 请求头名称与令牌值，所有 POST/PUT/PATCH/DELETE 写请求均需携带。'),
    'POST /api/v1/auth/register': ('注册新账号', '公开注册普通校园用户账号（绝不授予平台管理员权限），受入口频控与用户名唯一约束保护。'),
    'POST /api/v1/auth/login': ('账号密码登录', '校验账号密码并建立同源 HttpOnly Cookie Session，登录成功后自动轮换会话 ID 与 CSRF 令牌。'),
    'POST /api/v1/auth/logout': ('退出登录', '销毁当前服务端会话、清理 SecurityContext 与 JSESSIONID Cookie。'),
    'GET /api/v1/auth/me': ('获取当前登录用户信息', '返回当前认证主体的基础账号信息与账号启用状态。'),

    # 02-工作台与成员管理 (6)
    'GET /api/v1/workspace': ('获取当前用户工作台与权限矩阵', '聚合返回当前用户的平台管理员标识、所属商户成员关系、实时计算后的权限清单与商户资料。'),
    'GET /api/v1/invitations': ('查询我收到的商户邀请', '分页查询发给当前登录用户的商户店员邀请列表。'),
    'POST /api/v1/invitations/{id}/accept': ('接受商户邀请', '接受 24 小时有效期内且待处理的商户邀请，成为该商户的默认店员（CLERK）。'),
    'POST /api/v1/merchants/{merchantId}/invitations': ('发起商户员工邀请', '仅商户 Owner 可调用，按用户名定向邀请已注册账号加入门店，有效期 24 小时。'),
    'GET /api/v1/merchants/{merchantId}/members': ('查询商户成员列表', '查询指定商户下的成员清单及当前角色状态。'),
    'DELETE /api/v1/merchants/{merchantId}/members/{userId}': ('撤销商户成员资格', '仅商户 Owner 可调用，撤销指定成员资格并立即失效其所有商户写权限。'),

    # 03-商户入驻与店铺管理 (14)
    'POST /api/v1/merchant-applications': ('提交商户入驻申请', '提交新商户及首个校园自提门店入驻资料；请求头 Idempotency-Key 业务必填。'),
    'GET /api/v1/merchant-applications/mine': ('查询我的入驻申请（列表）', '按分页参数查询当前用户提交的历史入驻申请数组。'),
    'GET /api/v1/merchant-applications/mine/page': ('查询我的入驻申请（标准分页）', '返回带总数与 hasNext 标识的标准分页入驻申请列表。'),
    'GET /api/v1/merchants/public': ('浏览公开正常营业商户（列表）', '匿名公开接口，返回已激活商户及自提门店资料列表。'),
    'GET /api/v1/merchants/public/page': ('浏览公开正常营业商户（标准分页）', '匿名公开接口，标准分页返回已激活商户与门店信息。'),
    'GET /api/v1/merchants/public/{merchantId}': ('获取单个公开商户详情', '匿名公开接口，返回指定正常营业商户的门店介绍、营业时间与门头图。'),
    'PUT /api/v1/merchants/{merchantId}/profile': ('更新商户与门店资料', '需具备 store.manage 权限（默认 Owner 独占），维护商户名、门店名、地址、简介、营业时段与门头图。'),
    'POST /api/v1/merchants/{merchantId}/store/images': ('上传门店门头图片', '上传门店展示图（经像素与字节上限校验后重编码 PNG，支持本地或七牛稳定引用）。'),
    'GET /api/v1/admin/merchant-applications': ('平台查询入驻申请（列表）', '平台管理员按状态筛选商户入驻申请列表。'),
    'GET /api/v1/admin/merchant-applications/page': ('平台查询入驻申请（标准分页）', '平台管理员按状态与关键词分页检索商户入驻申请。'),
    'POST /api/v1/admin/merchant-applications/{applicationId}/review': ('平台审核入驻申请', '审核通过时同事务创建商户、首个门店并授予申请人 Owner；禁止审核本人申请；驳回时 reason 必填。'),
    'GET /api/v1/admin/merchants': ('平台查询全部商户（列表）', '平台管理员分页获取所有商户列表（含已停用商户）。'),
    'GET /api/v1/admin/merchants/page': ('平台查询全部商户（标准分页）', '平台管理员按关键词分页检索全部商户。'),
    'POST /api/v1/admin/merchants/{merchantId}/state': ('平台启用或停用商户', '停用后禁止新交易但保留既有订单履约与退款；停用操作需填写原因。'),

    # 04-商户角色与权限(RBAC) (6)
    'GET /api/v1/merchants/{merchantId}/rbac/permissions': ('查询可配置商户权限字典', '返回商户级 RBAC 支持的全部权限编码、中文标签及是否允许自定义角色授予。'),
    'GET /api/v1/merchants/{merchantId}/rbac/roles': ('查询商户角色列表', '返回内置角色（OWNER/CLERK）与该商户自定义角色清单及其权限集合。'),
    'POST /api/v1/merchants/{merchantId}/rbac/roles': ('创建商户自定义角色', '仅商户 Owner 可调用，按可授予权限白名单创建新的自定义角色。'),
    'PUT /api/v1/merchants/{merchantId}/rbac/roles/{code}': ('更新商户自定义角色', '仅商户 Owner 可调用，修改自定义角色名称与权限集合（内置角色不可改）。'),
    'DELETE /api/v1/merchants/{merchantId}/rbac/roles/{code}': ('删除商户自定义角色', '仅商户 Owner 可调用，删除未被引用的自定义角色。'),
    'PUT /api/v1/merchants/{merchantId}/rbac/members/{userId}/role': ('分配成员商户角色', '仅商户 Owner 可调用，切换店员角色并即时在服务端权限校验生效。'),

    # 05-商品与分类管理 (18)
    'GET /api/v1/categories': ('获取启用商品类目列表', '匿名公开接口，返回所有可用校园商品分类编码与名称。'),
    'POST /api/v1/admin/categories': ('平台新增或更新商品类目', '平台管理员维护类目编码、中文名称及启用状态。'),
    'GET /api/v1/products': ('公开商品检索（列表）', '匿名公开接口，支持按商户、关键词、类目与价格区间筛选已发布在售商品。'),
    'GET /api/v1/products/page': ('公开商品检索（标准分页与排序）', '匿名公开接口，支持关键词、类目、商户、价格区间及全局排序（NEWEST/PRICE_ASC/PRICE_DESC/SALES_DESC/STOCK_DESC）。'),
    'GET /api/v1/products/{productId}': ('获取商品详情与实时 SKU 报价', '匿名公开接口，返回已发布商品图文、多图清单、店铺信息及实时规格价格与可售库存。'),
    'GET /api/v1/products/{productId}/reviews': ('获取商品买家评价汇总', '匿名公开接口，返回商品平均评分、总评数及近期订单评价列表。'),
    'POST /api/v1/merchants/{merchantId}/images': ('上传商品图片', '需商品写权限；校验字节与像素上限并重编码 PNG，返回可认领的稳定相对路径。'),
    'GET /api/v1/merchants/{merchantId}/products': ('商户查询本店商品（列表）', '返回商户名下所有状态的商品列表（草稿/上架/下架）。'),
    'GET /api/v1/merchants/{merchantId}/products/page': ('商户查询本店商品（标准分页）', '支持关键词、类目、上下架/低库存状态与全局排序的商户商品分页查询。'),
    'POST /api/v1/merchants/{merchantId}/products': ('创建商品与初始 SKU', '创建草稿商品及其规格清单（skus 必填，售价以整数分存储且大于 0）。'),
    'PUT /api/v1/merchants/{merchantId}/products/{productId}': ('编辑商品基础信息与图片', '乐观锁编辑商品标题、描述、类目与多图列表（expectedVersion 必填）。'),
    'POST /api/v1/merchants/{merchantId}/products/{productId}/publish': ('上架或下架商品', '切换商品发布状态；仅包含至少一个有效激活 SKU 时允许上架。'),
    'POST /api/v1/merchants/{merchantId}/products/{productId}/skus': ('新增商品规格（SKU）', '为指定商品追加新的规格键与整数分售价（同商品内规格键区分大小写且不可重复）。'),
    'PUT /api/v1/merchants/{merchantId}/products/{productId}/skus/{skuId}/price': ('调整 SKU 售价', '按报价乐观锁版本 expectedVersion 更新 SKU 整数分售价，并递增 quoteVersion。'),
    'PUT /api/v1/merchants/{merchantId}/products/{productId}/skus/{skuId}/status': ('启用或停用单个 SKU', '独立控制单个 SKU 上下架状态，并校验商品乐观锁版本 expectedVersion。'),
    'GET /api/v1/admin/products': ('平台商品监管查询（列表）', '平台管理员跨商户检索商品用于合规监管。'),
    'GET /api/v1/admin/products/page': ('平台商品监管查询（标准分页）', '平台管理员按商户与关键词分页检索全平台商品。'),
    'POST /api/v1/admin/products/{productId}/unpublish': ('平台强制下架商品', '平台管理员对违规商品执行强制下架（独立于商户 Owner 权限）。'),

    # 06-库存管理 (5)
    'GET /api/v1/merchants/{merchantId}/stocks': ('查询商户 SKU 库存（列表）', '返回商户各 SKU 的实物库存、预占库存与可售库存列表。'),
    'GET /api/v1/merchants/{merchantId}/stocks/page': ('查询商户 SKU 库存（标准分页）', '支持按关键词和低库存阈值（availableBelow）分页筛选商户库存。'),
    'POST /api/v1/merchants/{merchantId}/stocks/{skuId}/replenish': ('SKU 幂等补货入库', '增加 SKU 实物库存并记录补货流水；请求头 Idempotency-Key 业务必填防止重复入库。'),
    'GET /api/v1/merchants/{merchantId}/stock-movements': ('查询库存变动流水（列表）', '返回补货、预占、释放与核销出库的库存审计流水列表。'),
    'GET /api/v1/merchants/{merchantId}/stock-movements/page': ('查询库存变动流水（标准分页）', '支持关键词检索的标准分页库存审计流水。'),

    # 07-首页发现与收藏推荐 (6)
    'GET /api/v1/discovery/home': ('获取校园首页发现聚合数据', '匿名可读；聚合热搜词、校园热销榜、猜你喜欢、已登录用户的最近足迹与收藏商品 ID。'),
    'GET /api/v1/products/{productId}/recommendations': ('获取商详关联推荐', '匿名可读；基于 Redis 同单共现矩阵与同店热销返回“买了又买”与“本店热卖”。'),
    'GET /api/v1/favorites': ('获取我的商品收藏列表', '返回当前登录消费者收藏且当前仍公开在售的商品列表。'),
    'GET /api/v1/products/{productId}/favorite': ('查询单个商品收藏状态', '按用户与商品唯一索引点查当前登录消费者是否已收藏指定商品，突破收藏列表长度截断。'),
    'POST /api/v1/products/{productId}/favorite': ('收藏商品', '幂等将指定商品加入当前用户收藏夹。'),
    'DELETE /api/v1/products/{productId}/favorite': ('取消收藏商品', '幂等将指定商品从当前用户收藏夹移除。'),
    'GET /api/v1/admin/redis-telemetry': ('平台获取双 Redis 与风控遥测', '平台管理员查看安全/缓存双 Redis 连通状态、防爬/刷单/短码锁定计数、延迟关单队列与实时推送订阅数。'),

    # 08-购物车 (4)
    'GET /api/v1/cart': ('获取当前购物车明细', '实时关联商户名、最新报价版本、可售库存与当前是否可售标识返回购物车项。'),
    'POST /api/v1/cart': ('原子加入购物车', '按累计上限（单 SKU 最多 99 件）与实时可售库存校验原子增加购物车数量。'),
    'PUT /api/v1/cart': ('设置购物车商品数量', '将指定 SKU 在购物车中的数量覆盖设置为目标值（1～99）。'),
    'DELETE /api/v1/cart/{skuId}': ('从购物车移出商品', '删除购物车中指定的 SKU 条目。'),

    # 09-订单交易与评价统计 (15)
    'POST /api/v1/orders': ('幂等提交订单（结算预占库存）', '单商户/单门店最多 20 个 SKU，服务端实时核价与版本校验并原子预占库存；Idempotency-Key 业务必填；未付默认 15 分钟超时。'),
    'GET /api/v1/orders': ('消费者查询我的订单（列表）', '按订单状态筛选当前买家的历史订单数组。'),
    'GET /api/v1/orders/page': ('消费者查询我的订单（标准分页）', '标准分页返回当前买家的订单列表。'),
    'GET /api/v1/orders/{orderId}': ('获取订单详情', '返回订单明细、下单自提快照、事件时间线、履约凭证状态与售后信息（买家/归属商户/平台管理员可见）。'),
    'POST /api/v1/orders/{orderId}/pay': ('模拟支付订单', '本地单库事务内完成模拟支付记账、创建自提履约任务并签发门店每日递增取餐号。'),
    'POST /api/v1/orders/{orderId}/cancel': ('取消未支付订单', '仅待支付状态可取消，按稳定 SKU 锁序原子释放全部预占库存。'),
    'POST /api/v1/orders/{orderId}/reviews': ('提交已完成订单评价', '仅买家本人对已自提完成且未评价的订单提交 1～5 星评分、标签与文字评价。'),
    'GET /api/v1/merchants/{merchantId}/orders': ('商户查询本店订单（列表）', '按订单状态分页查询指定商户的订单数组。'),
    'GET /api/v1/merchants/{merchantId}/orders/page': ('商户查询本店订单（标准分页）', '支持按订单状态、自提履约状态（pickupState）与关键词分页检索本店订单。'),
    'GET /api/v1/merchants/{merchantId}/statistics': ('商户查询基础订单统计', '返回商户各状态订单计数及已完成订单总金额（分）。'),
    'GET /api/v1/merchants/{merchantId}/statistics/operations': ('商户查询经营趋势分析报表', '返回指定天数周期内每日订单趋势、状态分布、热销商品排行与退款率。'),
    'GET /api/v1/admin/orders': ('平台查询全量订单（列表）', '平台管理员按状态检索全站订单列表。'),
    'GET /api/v1/admin/orders/page': ('平台查询全量订单（标准分页）', '平台管理员按状态与关键词分页检索全站订单。'),
    'GET /api/v1/admin/statistics': ('平台查询全站基础订单统计', '返回全平台各状态订单汇总与成交总额（分）。'),
    'GET /api/v1/admin/statistics/operations': ('平台查询全站经营趋势报表', '返回指定周期内全平台每日趋势、订单状态结构与商品销量排行。'),

    # 10-到店自提履约 (5)
    'POST /api/v1/orders/{orderId}/pickup-token': ('买家签发/重签自提凭证与 6 位短码', '已支付未提货且无进行中退款时签发高熵自提令牌、6 位数字口述码与二维码载荷；重签立即作废旧凭证。'),
    'POST /api/v1/merchants/{merchantId}/orders/{orderId}/prepare': ('商户开始备货', '将已付款订单的履约状态从 WAIT_PREP 推进至 PREPARING。'),
    'POST /api/v1/merchants/{merchantId}/orders/{orderId}/ready': ('商户标记备货完成待自提', '将履约状态推进至 READY，并经事务提交后广播提醒买家到店取货。'),
    'POST /api/v1/merchants/{merchantId}/orders/{orderId}/verify': ('商户按订单号核销自提凭证', '校验令牌或 6 位短码，同事务完成核销出库扣减实物与预占库存并将订单置为 COMPLETED。'),
    'POST /api/v1/merchants/{merchantId}/pickups/quick-verify': ('商户 6 位短码快捷核销', '店员无需先查订单号，直接输入买家口述的 6 位短码或扫码令牌一键定位并核销（受连续失败 5 次锁 180s 防爆破保护）。'),

    # 11-售后服务与争议裁决 (9)
    'POST /api/v1/orders/{orderId}/refunds': ('买家发起未提货整单退款申请', '仅已支付未提货订单可发起，支持附带售后举证图片，处理中自动冻结核销。'),
    'POST /api/v1/orders/{orderId}/appeal': ('买家向平台提起售后争议申诉', '商户驳回退款后，买家可申请平台介入裁决（状态流转为 DISPUTED）。'),
    'GET /api/v1/merchants/{merchantId}/aftersales': ('商户查询本店售后单（列表）', '按售后状态查询指定商户的退款/争议申请列表。'),
    'GET /api/v1/merchants/{merchantId}/aftersales/page': ('商户查询本店售后单（标准分页）', '标准分页返回指定商户的售后单清单。'),
    'GET /api/v1/merchants/{merchantId}/orders/{orderId}/after-sale-history': ('商户查看订单完整售后与事件历程', '返回指定订单的历次售后记录与关联订单事件，辅助审核决策。'),
    'POST /api/v1/merchants/{merchantId}/orders/{orderId}/refund-decision': ('商户审核退款申请', '同意退款时同事务释放预占库存、取消自提并登记模拟退款；同意与驳回均需填写 reason。'),
    'GET /api/v1/admin/aftersales': ('平台查询售后争议单（列表）', '平台管理员按状态查询全站售后记录。'),
    'GET /api/v1/admin/aftersales/page': ('平台查询售后争议单（标准分页）', '平台管理员标准分页检索售后与争议申请。'),
    'POST /api/v1/admin/orders/{orderId}/refund-decision': ('平台裁决争议退款', '平台管理员对 DISPUTED 状态争议单做最终裁决（同意退款或维持驳回），reason 必填。'),

    # 12-知识库管理 (9)
    'GET /api/v1/knowledge/bases': ('查询可见知识库列表', '返回当前用户有权限管理的平台或商户知识库清单。'),
    'POST /api/v1/knowledge/bases': ('创建知识库', '创建平台公开/内部或商户公开/内部知识库，受可见范围归属规则与全局上限保护。'),
    'GET /api/v1/knowledge/bases/{baseId}/documents': ('查询知识库文档（列表）', '按分页参数查询指定知识库内的文档版本列表。'),
    'GET /api/v1/knowledge/bases/{baseId}/documents/page': ('查询知识库文档（标准分页）', '标准分页返回指定知识库的文档清单与索引状态。'),
    'POST /api/v1/knowledge/bases/{baseId}/documents': ('上传知识文档（新文档或新版本）', '支持纯文本、Markdown 与可提取文本的 PDF（Base64 编码），传 rootId 时创建同一文档的新版本。'),
    'GET /api/v1/knowledge/documents/{documentId}': ('获取知识文档详情与正文', '查看文档元数据、生效状态、索引状态及提取后的正文内容。'),
    'POST /api/v1/knowledge/documents/{documentId}/index': ('触发文档向量与检索索引构建', '调用 Python AI 服务切分与索引文档；采用 index_attempt 令牌防止乱序回写覆盖。'),
    'POST /api/v1/knowledge/documents/{documentId}/publish': ('发布知识文档使其参与导购检索', '仅索引就绪的文档允许发布，发布后自动归档同 rootId 旧生效版本。'),
    'POST /api/v1/knowledge/documents/{documentId}/withdraw': ('撤回已发布知识文档', '将文档从在线导购召回白名单中撤回并删除检索索引。'),

    # 13-AI智能导购 (11)
    'POST /api/v1/ai/chat': ('发送 AI 智能导购消息（完整 JSON）', '非流式导购入口；Java 先实时召回与复权，长调用不持数据库事务，提交后返回回答、知识引用与可确认加购提案（流式 SSE 另见 POST /api/v1/ai/chat/stream）。'),
    'POST /api/v1/ai/image-search': ('多模态以图搜商品', '上传商品图片（Base64），由服务端校验真实图片魔数并调用多模态视觉引擎识别，最终按 Java/MySQL 实时在售状态与库存返回匹配商品。'),
    'GET /api/v1/ai/conversations': ('查询我的导购会话列表', '按最近活跃时间分页返回当前用户的历史导购会话。'),
    'PATCH /api/v1/ai/conversations/{conversationId}': ('重命名导购会话标题', '修改当前用户指定导购会话的显示标题（1～60 字符，禁止控制字符）；仅会话归属人可操作，后续多轮提问不会覆盖已设置的标题。'),
    'GET /api/v1/ai/conversations/{conversationId}/messages': ('获取会话历史消息与知识引用', '返回指定会话内全部问答消息及已复权核验的知识引用片段。'),
    'GET /api/v1/ai/conversations/{conversationId}/proposals': ('获取会话关联的加购提案列表', '返回指定导购会话下生成的商品推荐提案及其状态与有效期。'),
    'GET /api/v1/ai/conversations/{conversationId}/turn/status': ('查询会话当前轮次执行状态', '用于流式断线轮询恢复，返回 IDLE/RUNNING/CANCELING 等状态（不暴露内部租约令牌）。'),
    'POST /api/v1/ai/conversations/{conversationId}/turn/cancel': ('请求取消当前进行中的导购轮次', '跨实例标记取消意图，防止已取消轮次的迟到结果写入会话。'),
    'POST /api/v1/ai/proposals/{proposalId}/confirm': ('确认 AI 推荐提案并原子加购', '由用户显式确认勾选 SKU，Java 重新核验实时价格、库存与上架状态后原子加入购物车（10 分钟有效，同选重放幂等）。'),
    'POST /api/v1/ai/proposals/{proposalId}/reject': ('拒绝 AI 推荐提案', '将待确认提案标记为已拒绝，不再允许后续确认加购。'),
    'POST /api/v1/ai/debug/retrieval': ('知识库检索命中调试', '仅限具备知识管理权限的商户/平台成员测试已发布文档召回效果，不写入导购会话历史。'),

    # 14-审计日志 (2)
    'GET /api/v1/admin/audit-logs': ('平台游标分页查询全量审计日志', '平台管理员按商户、动作、目标对象与时间范围游标分页查询全量只读审计记录（含平台级无商户动作），detail 已合规脱敏并截断。'),
    'GET /api/v1/merchants/{merchantId}/audit-logs': ('商户游标分页查询本商户审计日志', '仅限商户 Owner 只读查询本商户审计记录，merchantId 严格取自 URL 路径，绝不返回平台级或其他商户审计日志。'),

    # 15-可观测性与运行指标 (1)
    'GET /api/v1/admin/observability/snapshot': ('平台获取可观测性与延迟分位快照', '平台管理员查看归一化路由的 P50/P95/P99 延迟、状态码分布、在途请求数与 JVM 内存/线程/GC 健康快照。'),

    # 16-商户经营洞察 (1)
    'GET /api/v1/merchants/{merchantId}/insights': ('商户查询经营健康度与补货洞察', '基于真实交易、库存、履约与售后数据确定性计算指定窗口天数（1～30 天）内的门店健康状态、补货告警 Top 10 与可执行经营建议；需平台管理员或具备 dashboard.read 实时权限的商户成员访问。'),

    # 17-平台治理总览 (1)
    'GET /api/v1/admin/governance/overview': ('平台获取运营治理健康总览', '平台管理员只读聚合查询全站商户、入驻待审、商品发布、售后争议与知识库索引状态，确定性输出健康等级、风险告警与中文治理建议（默认窗口 7 天，合法范围 1～30 天）。'),
}

# 公共请求参数（path / query / header）中文说明
PARAM_DOCS: dict[str, str] = {
    'action': '审计动作编码精确筛选（如 REFUND_APPROVED / MERCHANT_SUSPENDED）',
    'applicationId': '商户入驻申请 ID（UUID）',
    'availableBelow': '低库存过滤阈值：仅返回可售库存小于等于该值的 SKU',
    'baseId': '知识库 ID（UUID）',
    'category': '商品类目编码（如 food / drink / fruit / stationery / daily）',
    'channel': '模拟支付渠道（如 WECHAT_PAY / ALIPAY / CAMPUS_CARD，可省略）',
    'code': '商户自定义角色编码',
    'conversationId': 'AI 导购会话 ID（UUID）',
    'cursor': '游标分页令牌（格式 epochMillis_id，取自上一页返回的 nextCursor）',
    'days': '统计回顾窗口天数（默认 7，合法范围 1～30）',
    'documentId': '知识文档版本 ID（UUID）',
    'from': '起始时间下界（ISO-8601 UTC/带时区时间戳或 YYYY-MM-DD）',
    'id': '邀请记录 ID（UUID）',
    'Idempotency-Key': '客户端生成的请求幂等键（区分大小写，1～64 字符；重试须复用原键，同键异参将报冲突）',
    'limit': '返回条数上限',
    'maxPriceCent': '最高售价过滤条件（整数分）',
    'merchantId': '商户 ID（UUID）',
    'minPriceCent': '最低售价过滤条件（整数分）',
    'orderId': '订单 ID（UUID）',
    'page': '页码，从 1 开始（最大 10000）',
    'periodDays': '统计周期天数（如 7 / 14 / 30）',
    'pickupState': '自提履约状态筛选（WAIT_PREP / PREPARING / READY / CONSUMED / CANCELED）',
    'productId': '商品 ID（UUID）',
    'proposalId': 'AI 加购提案 ID（UUID）',
    'q': '搜索关键词（最长 100 字符，服务端 SQL 过滤）',
    'size': '每页条数（1～100）',
    'skuId': '商品规格 SKU ID（UUID）',
    'sort': '全局排序方式：NEWEST（最新）、PRICE_ASC（价格升序）、PRICE_DESC（价格降序）、SALES_DESC（销量降序）、STOCK_DESC（库存降序）',
    'state': '业务状态筛选条件（可选值见枚举）',
    'status': '商品或库存状态筛选（DRAFT / PUBLISHED / UNPUBLISHED / LOW_STOCK 等）',
    'targetId': '审计目标资源 ID 精确筛选',
    'to': '截止时间或统计截止日期（ISO-8601 时间戳或 YYYY-MM-DD）',
    'userId': '用户 ID（UUID）',
}

# 77 个 DTO 中文标题与说明
DTO_DESCRIPTIONS: dict[str, str] = {
    'AdmissionResponseDTO': '商户入驻申请详情响应',
    'AfterSaleResponseDTO': '售后退款/争议单详情响应',
    'AuditLogPageResponseDTO': '审计日志游标分页响应',
    'AuditLogResponseDTO': '单条只读审计日志响应（detail 已合规脱敏）',
    'CartAddRequestDTO': '加入购物车请求体',
    'CartResponseDTO': '购物车条目响应（含实时核价与可售状态）',
    'CartSetRequestDTO': '设置购物车数量请求体',
    'CategoryRequestDTO': '商品类目新增/更新请求体',
    'CategoryResponseDTO': '商品类目响应',
    'ChatRequestDTO': 'AI 智能导购提问请求体',
    'ChatResponseDTO': 'AI 智能导购问答结果响应',
    'CheckoutItemDTO': '结算单商品项（含前端确认报价与版本号）',
    'CheckoutRequestDTO': '提交订单（结算）请求体',
    'CitationResponseDTO': '导购回答知识引用片段',
    'ConfirmProposalRequestDTO': '确认 AI 加购提案请求体',
    'ConversationResponseDTO': 'AI 导购会话摘要响应',
    'ConversationTurnStatusResponseDTO': 'AI 导购轮次运行状态响应',
    'CsrfTokenResponseDTO': 'CSRF 令牌响应',
    'CurrentUserResponseDTO': '当前登录用户信息响应',
    'DiscoveryHomeResponseDTO': '首页发现聚合响应',
    'DocumentUploadRequestDTO': '知识文档上传请求体（Base64）',
    'FavoriteStatusResponseDTO': '商品收藏状态响应',
    'FileUploadRequestDTO': '图片文件上传请求体（Base64）',
    'GovernanceRiskAlertResponseDTO': '平台治理单条风险告警响应',
    'ImageResponseDTO': '商品图片明细响应',
    'ImageSearchRequestDTO': '多模态以图搜商品请求体（Base64）',
    'ImageSearchResponseDTO': '多模态以图搜商品响应',
    'InvitationRequestDTO': '发起商户成员邀请请求体',
    'InvitationResponseDTO': '商户成员邀请详情响应',
    'KnowledgeBaseRequestDTO': '创建知识库请求体',
    'KnowledgeBaseResponseDTO': '知识库详情响应',
    'KnowledgeDebugHitResponseDTO': '知识检索调试单条命中结果',
    'KnowledgeDebugRequestDTO': '知识检索调试请求体',
    'KnowledgeDebugResponseDTO': '知识检索调试完整响应',
    'KnowledgeDocumentResponseDTO': '知识文档版本详情响应',
    'LoginRequestDTO': '账号密码登录请求体',
    'MembershipResponseDTO': '商户成员归属关系响应',
    'MerchantInsightsResponseDTO': '商户经营健康度与补货洞察快照响应',
    'MerchantProfileRequestDTO': '更新商户与门店资料请求体',
    'MerchantResponseDTO': '商户及自提门店公开/管理详情响应',
    'MessageBlockResponseDTO': 'AI 导购单条回复中的有序生成式 UI 内容块（Markdown 文本块或服务端水合的受控组件块）',
    'MessageResponseDTO': '导购会话单条消息响应',
    'ObservabilitySnapshotResponseDTO': '平台可观测性运行快照响应（HTTP 分位延迟与 JVM 指标）',
    'OperationsStatisticsResponseDTO': '经营趋势分析统计响应',
    'OrderEventResponseDTO': '订单生命周期事件记录',
    'OrderItemResponseDTO': '订单商品明细快照',
    'OrderResponseDTO': '订单完整详情响应（含快照、时间线、履约与售后）',
    'OrderReviewRequestDTO': '订单评价提交请求体',
    'PageResponseDTO': '标准分页响应包装结构',
    'PermissionResponseDTO': '商户 RBAC 权限项定义响应',
    'PickupResponseDTO': '到店自提履约状态响应',
    'PlatformGovernanceOverviewResponseDTO': '平台运营治理健康总览快照响应',
    'PriceRequestDTO': 'SKU 改价请求体',
    'ProductImageUploadDTO': '图片上传成功地址响应',
    'ProductRecommendationsResponseDTO': '商详关联推荐响应（买了又买 + 本店热卖）',
    'ProductRequestDTO': '创建或编辑商品请求体',
    'ProductResponseDTO': '商品完整详情响应（含多图与规格 SKU 列表）',
    'ProductReviewResponseDTO': '单条商品评价响应',
    'ProductReviewSummaryResponseDTO': '商品评分汇总与评价列表响应',
    'ProposalItemResponseDTO': 'AI 加购提案单条推荐 SKU 项',
    'ProposalResponseDTO': 'AI 加购提案响应',
    'PublishRequestDTO': '商品上下架操作请求体',
    'RedisTelemetryResponseDTO': '双 Redis 引擎与防刷防爬风控遥测响应',
    'RefundRequestDTO': '买家发起退款申请请求体',
    'RegisterRequestDTO': '用户注册请求体',
    'RegisterResponseDTO': '用户注册成功响应',
    'RenameConversationRequestDTO': '重命名导购会话标题请求体',
    'ReplenishRequestDTO': 'SKU 补货入库请求体',
    'RestockAlertResponseDTO': '单条在售规格补货紧急度告警响应',
    'ReviewRequestDTO': '入驻审核或退款裁决请求体',
    'RoleAssignmentRequestDTO': '分配商户成员角色请求体',
    'RoleRequestDTO': '创建或更新自定义角色请求体',
    'RoleResponseDTO': '商户角色及权限集合响应',
    'RouteMetricResponseDTO': '单条归一化 HTTP 路由吞吐与分位延迟指标响应',
    'SkuRequestDTO': '新增商品 SKU 规格请求体',
    'SkuResponseDTO': '商品 SKU 规格报价与实时库存响应',
    'SkuStatusRequestDTO': '单个 SKU 上下架请求体',
    'StateRequestDTO': '商户启用或停用操作请求体',
    'StatisticsProductDTO': '热销商品销量排行项',
    'StatisticsResponseDTO': '基础订单状态计数与成交额统计响应',
    'StatisticsStatusDTO': '按订单状态维度统计项',
    'StatisticsTrendDTO': '按日维度订单趋势项',
    'StockMovementResponseDTO': '单条库存变动审计流水',
    'StockResponseDTO': 'SKU 实时库存详情响应',
    'SubmitMerchantApplicationRequestDTO': '商户入驻申请请求体',
    'SubmitMerchantApplicationResponseDTO': '商户入驻申请受理响应',
    'TokenResponseDTO': '买家自提凭证、6 位短码与二维码载荷响应',
    'UiStateDTO': 'AI 导购画布前端当前交互态上下文（纯辅助上下文，不替代服务端实时核价与库存复验）',
    'VerifyPickupRequestDTO': '商户自提核销请求体',
    'WorkspaceResponseDTO': '用户多身份工作台权限聚合响应',
}

# 全量 DTO 属性中文释义（按字段名统一覆盖 + 必要时按 "DTO.field" 精细覆写）
FIELD_DOCS: dict[str, str] = {
    'active': '是否启用（true 启用 / false 停用）',
    'activeRealtimeSubscribers': '当前活跃的 SSE 实时推送订阅连接数',
    'actorRole': '触发该事件的操作角色（BUYER / MERCHANT / PLATFORM_ADMIN / SYSTEM）',
    'afterSale': '关联的售后退款/争议信息（无售后时为 null）',
    'amountCent': '该维度累计订单金额（整数分）',
    'answer': 'AI 导购生成的自然语言回答正文',
    'answerMode': '回答生成模式（LLM / LOCAL_RETRIEVAL_DEMO / LOCAL_FALLBACK）',
    'answerPreview': '是否同时生成回答预览文本（调试请求中为布尔值，响应中为预览内容）',
    'applicationId': '商户入驻申请 ID',
    'approved': '是否审核通过（true 通过 / false 驳回）',
    'asOf': '统计数据截止计算时间（UTC）',
    'available': '当前可售库存数量（onHand - reserved）',
    'averageRating': '商品平均星级评分（1.0～5.0）',
    'base64': '文件内容的标准 Base64 编码字符串',
    'baseId': '所属知识库 ID',
    'bizKey': '业务幂等或关联单据键',
    'boughtTogether': '基于同单共现矩阵推荐的“买了又买”商品列表',
    'builtin': '是否为系统内置角色（OWNER / CLERK，内置角色不可修改或删除）',
    'businessHours': '门店营业时段说明（如每日 08:00 - 22:30）',
    'buyerDisplayName': '脱敏或展示用买家昵称',
    'buyerId': '下单买家用户 ID',
    'buyerRemark': '买家下单备注（如少冰、放保温袋等，最长 200 字符）',
    'cacheConnected': '缓存 Redis 实例（redis-cache）是否连通',
    'cancelRequestedAt': '最近一次收到取消轮次请求的时间（无取消时为 null）',
    'category': '商户经营类目',
    'categoryCode': '商品分类编码',
    'citationStatus': '知识引用可信校验状态（VERIFIED / PARTIAL / NONE 等）',
    'citations': '经过服务端权限复验的知识引用列表',
    'code': '业务编码（类目编码 / 角色编码 / 权限编码 / 响应业务码）',
    'completedAmountCent': '已完成订单成交总金额（整数分）',
    'completedCount': '已完成（已自提核销）订单数',
    'contactName': '商户联系人姓名',
    'contactPhone': '商户联系电话',
    'content': '文本正文（消息内容 / 知识文档正文 / 评价正文）',
    'contentType': '上传文件的 MIME 类型（如 image/png、text/markdown、application/pdf）',
    'conversationId': 'AI 导购会话 ID（新会话可传 null）',
    'crawlerBlockedCount': '防爬盾牌拦截的恶意爬虫请求累计次数',
    'createdAt': '创建时间（ISO-8601 UTC）',
    'day': '统计日期（YYYY-MM-DD）',
    'deadline': '待支付订单自动超时关闭截止时间（UTC）',
    'decisionReason': '商户或平台审核/裁决时填写的说明原因',
    'delayedExpiryQueueSize': 'Redisson 延迟关单队列当前待处理订单数',
    'description': '商品或门店的详细描述说明',
    'detailAvailable': '该推荐 SKU 对应的商品详情页当前是否仍可访问',
    'detailUnavailableReason': '商品详情不可访问时的原因说明',
    'displayCacheFailures': '展示缓存读取异常降级回源 MySQL 累计次数',
    'displayName': '用户展示昵称',
    'documentId': '知识文档版本 ID',
    'error': '文档索引失败时的安全错误提示（正常时为空）',
    'eventId': '订单事件唯一 ID',
    'events': '订单全生命周期事件时间线列表',
    'evidenceImageUrl': '买家上传的售后举证图片稳定相对路径',
    'expectedPriceCent': '下单时客户端确认的单价（整数分，服务端实时核价防改价）',
    'expectedVersion': '乐观锁期望版本号（用于商品/SKU 编辑防并发覆盖或下单核验）',
    'expiresAt': '过期截止时间（凭证 / 邀请 / 提案，ISO-8601 UTC）',
    'favoriteProductIds': '当前登录用户已收藏的商品 ID 列表',
    'favorited': '当前商品是否处于已收藏状态',
    'filename': '原始上传文件名（含扩展名）',
    'grantable': '该权限是否允许授予商户自定义角色（Owner 独占权限为 false）',
    'hasNext': '是否还有下一页数据',
    'headerName': '写请求应携带的 CSRF 请求头名称（默认 X-CSRF-TOKEN）',
    'hits': '知识检索调试命中的文档片段列表',
    'hotKeywords': '校园实时热搜关键词列表',
    'hotProducts': '校园实时热销在售商品列表',
    'id': '资源唯一标识 ID（UUID）',
    'imageId': '商品图片记录 ID',
    'imageUrl': '主图或门头图的稳定相对路径（/media/... 或 /media/qiniu/...）',
    'imageUrls': '商品多图稳定相对路径有序列表（最多 8 张，首张为主图）',
    'images': '商品已绑定图片明细数组',
    'indexStatus': '文档检索索引状态（PENDING / INDEXED / FAILED）',
    'items': '明细条目数组（分页数据项 / 订单商品项 / 提案 SKU 项 / 评价项）',
    'label': '权限中文显示名称',
    'lastActiveAt': '会话最后活跃时间（ISO-8601 UTC）',
    'latencyMs': 'AI 服务本次处理耗时（毫秒）',
    'budgetMaxCent': '本次提问解析出的结构化预算上限（分，无预算约束时为 null）',
    'location': '校园自提门店物理位置',
    'memberships': '当前用户在各商户下的有效成员关系列表',
    'merchantId': '所属商户 ID',
    'merchantLocation': '商品所属门店校园位置',
    'merchantName': '商户经营名称',
    'merchantPermissions': '按商户 ID 分组的当前用户实时生效权限编码列表',
    'merchantStoreName': '商品所属自提门店名称',
    'merchants': '当前用户有权限访问的商户基础资料列表',
    'metricNote': '经营报表口径与时区说明',
    'mode': 'AI 回答运行模式（LLM / LOCAL_RETRIEVAL_DEMO / LOCAL_FALLBACK）',
    'name': '名称（商户名 / 类目名 / 角色名 / 知识库名）',
    'namespace': '当前双 Redis 使用的键命名空间前缀',
    'occurredAt': '订单事件发生时间（ISO-8601 UTC）',
    'onHand': '实物在库总数量',
    'orderBrushBlockedCount': '恶意刷单占坑防刷拦截累计次数',
    'orderCount': '该分组或日期的订单数量',
    'orderId': '订单 ID',
    'page': '当前页码（从 1 开始）',
    'paidCount': '已支付待核销订单数',
    'paidOrders': '统计周期内已支付订单数',
    'password': '登录或注册密码（UTF-8 不超过 72 字节，仅作传输凭据不落明文）',
    'paymentChannel': '模拟支付渠道标识',
    'paymentTradeNo': '模拟支付生成的交易流水号',
    'pendingCount': '待支付订单数',
    'periodEnd': '统计周期结束日期',
    'periodStart': '统计周期起始日期',
    'permissions': '角色拥有的权限编码数组',
    'pickup': '到店自提履约状态摘要（未支付前为 null）',
    'pickupCode': '门店每日递增取餐叫号（如 A-101）',
    'pickupLocation': '下单时固化的自提门店地址快照',
    'pickupSlot': '买家选择的自提时段（如 IMMEDIATE 或预约时间段）',
    'pickupStoreName': '下单时固化的自提门店名称快照',
    'pinCode': '买家 6 位数字口述核销短码',
    'pinLockoutCount': '6 位取餐码暴力穷举触发锁定的累计次数',
    'platformAdmin': '当前用户是否具备平台管理员身份',
    'priceCent': '商品 SKU 单价（整数分，大于 0）',
    'productId': '商品 ID',
    'productTitle': '关联商品标题',
    'products': '热销商品销量排行数组',
    'proposal': '本次导购生成的可确认加购提案（无推荐商品时为 null）',
    'provider': '图片存储介质类型（LOCAL 本地存储 / QINIU 七牛云对象存储）',
    'published': '是否发布上架（true 上架 / false 下架）',
    'qrPayload': '前端生成自提矢量二维码的载荷文本',
    'quantity': '商品数量或补货/变动数量（正整数）',
    'query': '实际用于检索的查询文本',
    'question': '用户提问内容（最长 1000 字符）',
    'quoteVersion': 'SKU 报价乐观锁版本号',
    'rank': '检索命中排名（从 1 开始）',
    'rateLimitedCount': '触发分布式限流拦截的累计次数',
    'rating': '买家星级评分（1～5 整数）',
    'reason': '业务原因说明（退款原因 / 审核驳回原因 / 停用原因 / 推荐理由）',
    'recentProducts': '已登录用户近期浏览足迹商品列表',
    'recommendedProducts': '首页个性化推荐商品列表',
    'redisEnabled': '是否已启用双 Redis 协同引擎',
    'refundRate': '统计周期内退款率（0.0～1.0）',
    'refundedCount': '已退款订单数',
    'refundedOrders': '统计周期内已退款订单数',
    'rejectionReason': '入驻申请被驳回时的审核意见',
    'reserved': '已被未完成订单预占的库存数量',
    'retrievalMode': '知识/商品检索运行模式（REMOTE_EMBEDDING / LOCAL_CHAR_NGRAM_DEMO / BM25_DEGRADED）',
    'reviewed': '当前订单是否已完成评价',
    'role': '成员在商户内的角色编码（OWNER / CLERK / 自定义角色码）',
    'roleCode': '目标分配的角色编码',
    'rootId': '逻辑文档根 ID（同文档多版本共享同一 rootId，新建文档时可留空）',
    'sameStoreHot': '同门店热门在售商品推荐列表',
    'score': '检索相关度得分',
    'scoreType': '相关度分数计算方式说明（如 RRF / BM25 / COSINE）',
    'securityConnected': '安全状态 Redis 实例（redis-security）是否连通',
    'selectedSkuIds': '用户勾选确认加入购物车的提案 SKU ID 列表',
    'sellable': '该购物车条目当前是否满足上架、有效商户与库存充足条件',
    'size': '每页返回条数',
    'skuId': '商品规格 SKU ID',
    'skus': '商品规格 SKU 列表',
    'snippet': '知识文档命中的文本摘要片段',
    'sortOrder': '图片展示顺序（从 0 开始，0 为主图）',
    'specKey': '商品规格名称（如“单盒 250ml”“大杯 400g”，同商品内区分大小写唯一）',
    'status': '当前实体业务状态枚举值',
    'statuses': '按订单状态分布的统计数组',
    'storeId': '自提门店 ID',
    'storeName': '自提门店名称',
    'summary': '导购会话内容摘要',
    'tags': '评价快捷标签（逗号分隔字符串）',
    'targetUserId': '被邀请目标用户的 ID',
    'timezone': '统计报表所采用的时区标识',
    'title': '标题（商品标题 / 知识文档标题 / 导购会话标题）',
    'token': '令牌值（CSRF 令牌 / 自提核销高熵令牌或 6 位短码）',
    'topHotKeywords': 'Redis ZSET 实时校园热搜词 Top 榜',
    'topSellingProductIds': 'Redis ZSET 实时校园热销商品 ID Top 榜',
    'total': '符合条件的总记录条数',
    'totalCent': '订单应付总金额（整数分）',
    'totalCount': '评价总条数',
    'totalOrders': '订单总数',
    'trend': '按日订单量趋势数组',
    'type': '事件或库存流水类型（如 CREATED / PAID / REPLENISH / RESERVE / RELEASE / CONSUME）',
    'unitPriceCent': '下单快照商品单价（整数分）',
    'url': '上传成功后的图片稳定相对访问地址',
    'userId': '用户唯一 ID（UUID）',
    'username': '登录用户名（全局唯一，最长 32 字符）',
    'version': '乐观锁版本号或知识文档递增版本号',
    'visibility': '知识库可见范围（PUBLIC 公开 / MERCHANT_INTERNAL 商户内部 / PLATFORM_INTERNAL 平台内部）',
    'action': '审计记录对应的业务动作编码（如 REFUND_APPROVED / ROLE_CHANGED）',
    'actorUserId': '执行该操作的用户 ID',
    'avgLatencyMs': '该路由平均响应延迟（毫秒）',
    'count': '该路由累计处理请求总次数',
    'customCounters': '自定义业务与运行态计数器键值映射',
    'detail': '合规脱敏并安全截断后的审计操作明细说明',
    'errorRate': '5xx 服务端错误占总请求数的比例（0.0～1.0）',
    'gcCount': 'JVM 启动以来累计垃圾回收次数',
    'gcTimeMs': 'JVM 启动以来累计垃圾回收耗时（毫秒）',
    'generatedAt': '运行态指标快照生成时间（ISO-8601 UTC）',
    'heapMaxBytes': 'JVM 堆内存最大可用上限（字节）',
    'heapUsedBytes': 'JVM 当前已使用堆内存（字节）',
    'inFlightRequests': '当前正在处理的在途 HTTP 请求并发数',
    'liveThreads': 'JVM 当前存活线程数',
    'maxLatencyMs': '该路由历史观测最大响应延迟（毫秒）',
    'method': '归一化后的 HTTP 请求方法（GET / POST / PUT / DELETE）',
    'nextCursor': '下一页游标令牌（无下一页时为 null）',
    'nonHeapUsedBytes': 'JVM 当前已使用非堆内存（字节）',
    'p50LatencyMs': '该路由 P50 中位响应延迟（毫秒）',
    'p95LatencyMs': '该路由 P95 响应延迟（毫秒）',
    'p99LatencyMs': '该路由 P99 响应延迟（毫秒）',
    'peakThreads': 'JVM 启动以来峰值线程数',
    'route': '动态 ID 折叠后的归一化路由模板（如 /api/v1/products/{id}）',
    'routes': '按请求量降序排列的各归一化路由延迟与状态统计列表',
    'status2xx': '该路由返回 2xx 成功响应的次数',
    'status2xxCount': '全站累计返回 2xx 成功响应的总次数',
    'status4xx': '该路由返回 4xx 客户端错误响应的次数',
    'status4xxCount': '全站累计返回 4xx 客户端错误响应的总次数',
    'status5xx': '该路由返回 5xx 服务端错误响应的次数',
    'status5xxCount': '全站累计返回 5xx 服务端错误响应的总次数',
    'targetId': '审计记录关联的目标实体 ID',
    'totalRequests': '进程启动以来累计处理的 HTTP 请求总数',
    'uptimeSeconds': 'JVM 进程持续运行秒数',
    'warning': '降级运行或安全提示信息（正常时为 null）',
    'windowDays': '本次经营洞察统计的回顾窗口天数（1～30）',
    'healthStatus': '门店经营健康等级（HEALTHY 健康 / WATCH 关注 / ACTION_REQUIRED 需立即处理）',
    'completedOrders': '统计窗口内已完成（已自提核销）订单数',
    'pendingPickupCount': '当前已支付且待备货或备货中的自提订单数',
    'readyPickupCount': '当前已备货完成待核销自提的订单数',
    'openAfterSaleCount': '当前未完结售后单数（待处理 REQUESTED + 平台争议 DISPUTED）',
    'activeSkuCount': '当前已上架商品下的有效在售规格（SKU）总数',
    'zeroStockSkuCount': '当前已售罄（可售库存为 0）的在售规格数',
    'lowStockSkuCount': '当前处于低库存（可售库存 1～10 件）的在售规格数',
    'restockAlerts': '按紧急度排序的在售规格补货告警列表（最多返回前 10 条）',
    'actionHints': '基于真实经营指标确定性生成的中文可执行经营建议列表',
    'recentSoldQuantity': '统计窗口内该规格在已支付与已完成订单中的累计销量',
    'estimatedDaysOfCover': '按窗口日均销量估算的当前可售天数（近期无销量时为 null）',
    'suggestedRestockQuantity': '建议补货数量（按 7 天安全可售覆盖目标计算，零库存时至少 10 件）',
    'urgency': '补货告警紧急度等级（CRITICAL 紧急 / LOW 低库存 / WATCH 关注）',
    'healthLevel': '平台运营治理健康等级（HEALTHY 健康 / ATTENTION 需关注 / CRITICAL 严重告警）',
    'totalMerchants': '全平台商户总数',
    'activeMerchants': '全平台正常营业商户数',
    'suspendedMerchants': '全平台暂停经营商户数',
    'pendingApplications': '全平台待审核商户入驻申请数',
    'totalProducts': '全平台商品总数（含草稿/上架/下架）',
    'publishedProducts': '全平台正常营业商户已上架商品数',
    'openAfterSales': '全平台未完结售后单总数（待商户处理 REQUESTED + 待平台裁决 DISPUTED）',
    'platformReviewAfterSales': '全平台待平台最终裁决的争议售后单数（DISPUTED）',
    'failedKnowledgeDocs': '全平台索引失败的知识文档数（FAILED）',
    'indexingKnowledgeDocs': '全平台待索引或索引中的知识文档数（PENDING）',
    'riskAlerts': '按严重度降序、计数降序与编码升序排列的平台风险告警列表（最多 10 条）',
    'severity': '风险告警严重度等级（HIGH 高危 / MEDIUM 中危 / LOW 低危）',
    'targetRoute': '该风险告警对应的前端治理跳转路由路径（如 /admin/disputes、/admin/applications、/admin/merchants、/admin/knowledge）',
    'uiState': '可选导购画布当前交互态上下文（已勾选 SKU、数量及当前页签）',
    'itemQuantities': '可选按 SKU ID 映射的期望数量字典（最多 20 项，单品 1～99）',
    'activeCanvasTab': '画布当前激活页签白名单值（proposal / compare / bag / detail；未知值由服务端忽略）',
}

# 按 "DTO.field" 精细覆写存在语境差异的同名字段
DTO_FIELD_OVERRIDES: dict[str, str] = {
    'KnowledgeDebugRequestDTO.answerPreview': '是否同时生成大模型/本地回答预览（true 生成，false 仅返回检索命中片段）',
    'KnowledgeDebugResponseDTO.answerPreview': '生成的回答预览文本（未开启预览时为 null）',
    'KnowledgeDocumentResponseDTO.status': '文档发布状态（DRAFT 草稿 / PUBLISHED 已发布 / ARCHIVED 已归档 / WITHDRAWN 已撤回）',
    'OrderResponseDTO.status': '订单状态（PENDING_PAYMENT / PAID / COMPLETED / CANCELED / REFUNDING / REFUNDED）',
    'PickupResponseDTO.status': '自提履约状态（WAIT_PREP / PREPARING / READY / CONSUMED / CANCELED）',
    'AfterSaleResponseDTO.status': '售后状态（REQUESTED / APPROVED / REJECTED / DISPUTED）',
    'ProductResponseDTO.status': '商品发布状态（DRAFT / PUBLISHED / UNPUBLISHED）',
    'SkuResponseDTO.status': '单个 SKU 状态（ACTIVE 在售 / INACTIVE 已停用）',
    'ProposalResponseDTO.status': 'AI 提案状态（PENDING / CONFIRMED / REJECTED / EXPIRED）',
    'ConversationTurnStatusResponseDTO.status': '导购轮次运行态（IDLE / RUNNING / CANCELING）',
    'MerchantInsightsResponseDTO.generatedAt': '经营洞察快照生成时间（ISO-8601 UTC）',
    'MerchantInsightsResponseDTO.refundRate': '统计窗口内退款率（0.0～1.0；已支付订单数为 0 时为 null）',
    'MerchantInsightsResponseDTO.truncated': '在售商品翻页扫描是否触达安全上限并被截断（正常门店为 false）',
    'PlatformGovernanceOverviewResponseDTO.windowDays': '本次平台治理总览统计窗口天数（默认 7，合法范围 1～30）',
    'PlatformGovernanceOverviewResponseDTO.generatedAt': '平台治理总览快照生成时间（ISO-8601 UTC 字符串）',
    'PlatformGovernanceOverviewResponseDTO.actionHints': '基于平台治理指标确定性生成的中文可执行治理建议列表（最多 6 条）',
    'GovernanceRiskAlertResponseDTO.code': '平台风险告警编码（如 PLATFORM_DISPUTES / KNOWLEDGE_INDEX_FAILURES / PENDING_APPLICATIONS / SUSPENDED_MERCHANTS / OPEN_AFTER_SALES / STALE_INDEXING_DOCS）',
    'GovernanceRiskAlertResponseDTO.title': '平台风险告警中文标题',
    'GovernanceRiskAlertResponseDTO.count': '该风险告警对应的异常或积压实体计数',
    'GovernanceRiskAlertResponseDTO.detail': '面向平台管理员的安全中文风险摘要（绝不包含个人隐私、凭据或异常堆栈）',
    'ImageSearchRequestDTO.hint': '用户可选补充搜索要求（如口味、预算、规格偏好，最多 200 字）',
    'ImageSearchRequestDTO.limit': '最多返回的校内现货匹配商品数量（1 至 12，默认 8）',
    'ImageSearchResponseDTO.mode': '识图匹配模式（VISION_LLM 为多模态视觉模型识别，LOCAL_FALLBACK 为本地特征降级匹配）',
    'ImageSearchResponseDTO.recognizedName': '识别出的商品中文名称',
    'ImageSearchResponseDTO.recognizedCategory': '推断出的商品分类编码（不确定时为空字符串）',
    'ImageSearchResponseDTO.keywords': '提取出的中文搜索关键词列表',
    'ImageSearchResponseDTO.summary': '对上传图片中商品类型与特征的简短客观中文描述',
    'ImageSearchResponseDTO.warning': '降级或补充提示信息（无异常时为空字符串）',
    'ImageSearchResponseDTO.products': '经 Java/MySQL 实时复验在售状态与库存的匹配商品列表',
    'ChatResponseDTO.blocks': '有序穿插的生成式 UI 内容块列表（Markdown 文本块与服务端水合组件块；旧端可继续只读 answer 与 proposal）',
    'MessageResponseDTO.blocks': '持久化还原的有序内容块列表（历史旧消息或撤权隐藏时为空数组或 null）',
    'MessageBlockResponseDTO.id': '内容块在本条消息内的唯一标识（如 blk-md-0、blk-ui-1）',
    'MessageBlockResponseDTO.kind': '内容块类型（markdown 为富文本段落块，ui 为受控白名单交互组件块）',
    'MessageBlockResponseDTO.text': 'Markdown 文本块正文（ui 块为 null）',
    'MessageBlockResponseDTO.component': '白名单受控 UI 组件名称（proposal_cards / compare_matrix / budget_meter / clarify_selector / order_status / citation_cards；markdown 块为 null）',
    'MessageBlockResponseDTO.status': '内容块生命周期状态（done / hydrated / streaming / skeleton / dropped）',
    'MessageBlockResponseDTO.props': '经 Java/MySQL 实时核验并水合后的组件属性载荷（markdown 块为 null）',
    'UiStateDTO.selectedSkuIds': '当前在导购画布中勾选的 SKU ID 列表（最多 20 项，服务端仅作上下文参考）',
    'UiStateDTO.itemQuantities': '当前在导购画布中调整的 SKU 数量映射（最多 20 项，服务端自动收敛至 1～99）',
    'ConfirmProposalRequestDTO.itemQuantities': '可选按 SKU 指定本次确认加购数量（1～99，缺省回退提案默认数量；事务内实时复验可售库存）',
    'RenameConversationRequestDTO.title': '新的导购会话显示标题（1～60 字符，不含控制字符，首尾空白自动清理）',
}


def controller_folder(controller_filename: str) -> tuple[str, str]:
    if controller_filename not in CONTROLLER_FOLDERS:
        raise ValueError(f'Controller 未配置 Apifox 中文分包映射：{controller_filename}')
    return CONTROLLER_FOLDERS[controller_filename]


def route_doc(method: str, path: str, access: str, csrf: bool) -> tuple[str, str]:
    key = f'{method} {path}'
    if key not in ROUTE_DOCS:
        raise ValueError(f'接口缺少 Apifox 中文注释，请补充 scripts/api_cn_docs.py：{key}')
    summary, desc = ROUTE_DOCS[key]
    meta = [f'访问权限：{ACCESS_LABELS.get(access, access)}']
    if csrf:
        meta.append('写请求须先调用 GET /api/v1/auth/csrf 并在请求头携带 X-CSRF-TOKEN')
    full_desc = f'{desc}\n\n' + '；'.join(meta) + '。'
    return summary, full_desc


def param_doc(name: str, existing: str | None = None) -> str:
    if name not in PARAM_DOCS:
        raise ValueError(f'接口参数缺少中文注释，请补充 scripts/api_cn_docs.py：{name}')
    base = PARAM_DOCS[name]
    if existing and existing not in base:
        return f'{base}（{existing}）'
    return base


def annotate_schemas(schemas: dict[str, dict]) -> None:
    """为所有 DTO schema 及属性写入中文 title 与 description，并强制全覆盖校验。"""
    for dto_name, schema in schemas.items():
        if dto_name in {'ResponseCode', 'FailureCode', 'ErrorResponse'}:
            continue
        if dto_name not in DTO_DESCRIPTIONS:
            raise ValueError(f'DTO 缺少中文注释，请补充 scripts/api_cn_docs.py：{dto_name}')
        schema['title'] = DTO_DESCRIPTIONS[dto_name]
        source_note = schema.get('description', '')
        schema['description'] = f'{DTO_DESCRIPTIONS[dto_name]}。{source_note}' if source_note else DTO_DESCRIPTIONS[dto_name]
        for prop_name, prop_schema in schema.get('properties', {}).items():
            override_key = f'{dto_name}.{prop_name}'
            if override_key in DTO_FIELD_OVERRIDES:
                prop_desc = DTO_FIELD_OVERRIDES[override_key]
            elif prop_name in FIELD_DOCS:
                prop_desc = FIELD_DOCS[prop_name]
            else:
                raise ValueError(f'DTO 字段缺少中文注释，请补充 scripts/api_cn_docs.py：{override_key}')
            if isinstance(prop_schema, dict):
                if '$ref' in prop_schema:
                    # OpenAPI 3.1 允许 $ref 同级附带 description，Apifox 可直接识别
                    prop_schema['description'] = prop_desc
                else:
                    old = prop_schema.get('description')
                    prop_schema['description'] = prop_desc if not old else f'{prop_desc}（{old}）'


def ordered_tags(present_controllers: set[str]) -> list[dict[str, str]]:
    tags = []
    for ctrl, (folder, desc) in CONTROLLER_FOLDERS.items():
        if ctrl in present_controllers:
            tags.append({'name': folder, 'description': desc})
    return tags

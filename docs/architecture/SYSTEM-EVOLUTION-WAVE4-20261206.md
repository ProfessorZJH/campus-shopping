# 全栈架构演进参考（Wave 4 · 四波次累计平台架构全景 · 2026-12-06）

> **权威定位**：本文档承接 [SYSTEM-EVOLUTION-WAVE2-20261206.md](SYSTEM-EVOLUTION-WAVE2-20261206.md) 与 [SYSTEM-EVOLUTION-WAVE3-20261206.md](SYSTEM-EVOLUTION-WAVE3-20261206.md)，固化校园智能导购及商品交易平台在 **Wave 4（8 轨热点上帝类解耦、跨域信任边界收口、受控 Agent 纵深加固、前端剩余巨石页 SFC 拆解及全链路 E2E/SQL 安全门禁）** 后的累计四波次架构事实、核心不变量与自动化门禁矩阵。基础分层与业务规格继续对齐 [system-architecture.md](system-architecture.md)、[decisions.md](decisions.md)、[RELEASE-01.md](../specs/RELEASE-01.md) 及 [AGENTS.md](../../AGENTS.md)。

---

## 1. 四波次（Wave 1–Wave 4）累计演进全景

| 演进波次 | 核心工程主题 | 关键架构交付与不可退化基线 |
|---|---|---|
| **Wave 1** | 全栈核心能力深度优化 | 两阶段受控真流式导购（`proposal_preview` + 实时核价增量流）、Java 词面与 Python 语义并发扇出召回、加权 RRF + 零依赖交叉重排 + MMR 多样性、多轮槽位状态机、W3C `traceparent` 跨语言追踪、游标脱敏审计、事务后增量向量同步 |
| **Wave 2** | 架构适应度门禁与自检加固 | [ArchitectureFitnessTest.java](../../campus-shopping-app/src/test/java/cn/bugstack/ai/test/commerce/ArchitectureFitnessTest.java) 全量字节码/源码守护、DDD 表归属与反向变异拒绝门禁、容器摘要与 GitHub Actions SHA 供应链锁定、混沌压测 SLO 自检 |
| **Wave 3** | 9 轨高并发故障隔离与精度收敛 | 双 Redis 职责解耦与 `DisplayCache` 256 分片纪元单飞合流、`StreamChunkQueue` 有界背压、订单/履约/售后强类型状态机、平台治理总览与商户经营洞察、`Home.js`/`Platform.js` 组件化、5 大回环混沌注入与微基准性能门禁 |
| **Wave 4** | 8 轨最终巨石拆解、全链路信任闭环与 SQL 门禁 | `AiGatewayService` 传输/SSE 解析内聚拆解、目录/多图/库存并发锁序加固、入驻与定制角色 RBAC 租户隔离、AI 提案实时核价与 600s 租约原子性、Agent v1.1 只读工具安全围栏、Python 核心基础设施有界化、`MerchantOps.js`/`ProductDetail.js`/`Cart.js` SFC 模块化、真实全栈 HTTP 业务闭环集成套件与 MyBatis SQL 安全静态门禁 |

```mermaid
flowchart TB
    subgraph FE["Vue 3 模块化前端交互层 (frontend/src · Wave 3H + Wave 4G)"]
        ConsumerUI["消费端视图 (Home / ProductDetail / Cart / Orders / Guide · 零 v-html)"]
        BackofficeUI["经营与治理端 (MerchantOps / Platform · Owner 与 Admin 权限守卫)"]
    end

    subgraph Trigger["HTTP/SSE 触发与安全过滤边界 (campus-shopping-trigger / app)"]
        SecChain["Session + 轮换 CSRF + CSP/COOP/CORP + 请求体硬限额 + 反爬配额"]
        Controllers["REST Controllers (100% 实现 campus-shopping-api 契约 + 本地异常收敛)"]
        SseEntry["AiStreamEndpoint (SmartLifecycle 停机排空 + 两阶段受控 SSE)"]
    end

    subgraph CaseDomain["用例事务编排与领域聚合核心 (campus-shopping-case / domain)"]
        AdmissionRbac["Track 4C · 入驻状态机 + 不可转授治理权限与跨商户 RBAC 隔离"]
        CatalogInv["Track 4B · 商品/多图/多规格聚合 + 严格字典序库存锁与溢出防护"]
        ProposalLease["Track 4D · 提案确认实时核价核库 + 600s turn_token 短事务租约"]
        AgentGuard["Track 4E · Agent v1.1 只读工具白名单 + 归属复验 + 零核销码泄露"]
        TradeGov["订单 / 自提 6 位码核销 / 售后争议裁决 / 经营洞察 / 平台治理总览"]
    end

    subgraph Infra["基础设施适配与持久化事实层 (campus-shopping-infrastructure)"]
        Gateway4A["Track 4A · AiGatewayService + HTTP 传输层 + 流式 UTF-8 SSE 解析器 + 熔断器"]
        AgentGw["AgentRuntimeGateway (HMAC 常量时间验签 + 瞬态 502/503/504 单次有界重试)"]
        MySQL[("MySQL 8 唯一交易/权限事实库 · Track 4H SQL 安全静态门禁守护")]
        Redis[("Redis 安全会话 / 限流 / DisplayCache L1+L2 单飞 / 延迟关单")]
    end

    subgraph PyEngine["Python 智能导购与检索运行时 (ai-service/app · Wave 3F/3G + Wave 4F)"]
        PyCore["SlotTracker 多轮槽位 + 加权 RRF/MMR + 有界 RedisCache + 高基数防护 Observability"]
        Vectors[("Milvus 商品投影 / Qdrant 知识投影 · 仅提供检索建议，零交易写权限")]
    end

    ConsumerUI --> SecChain
    BackofficeUI --> SecChain
    SecChain --> Controllers
    SecChain --> SseEntry
    Controllers --> AdmissionRbac
    Controllers --> CatalogInv
    Controllers --> ProposalLease
    Controllers --> AgentGuard
    Controllers --> TradeGov
    SseEntry --> ProposalLease
    AdmissionRbac --> MySQL
    CatalogInv --> MySQL
    TradeGov --> MySQL
    TradeGov --> Redis
    ProposalLease --> Gateway4A
    AgentGuard --> AgentGw
    Gateway4A --> PyCore
    AgentGw --> PyCore
    PyCore --> Vectors
```

---

## 2. Wave 4 八大工程轨道职责边界与代码锚点

### 2.1 Track 4A：`AiGatewayService` 职责拆解与 SSE/HTTP 传输硬化

- **架构演进**：针对 [AiGatewayService.java](../../campus-shopping-infrastructure/src/main/java/cn/bugstack/ai/infrastructure/gateway/AiGatewayService.java) 原本集 HTTP 协议封装、熔断归类与增量字节流解析于一体的高复杂度结构，在 `cn.bugstack.ai.infrastructure.gateway` 包内按真实变化轴提炼包级私有协作者 `AiGatewayHttpTransport` 与 `AiSseStreamParser`，并与 `DownstreamCircuitBreaker.java`（后于 Phase 1.2 演进为 [GatewayCircuitBreaker.java](../../campus-shopping-infrastructure/src/main/java/cn/bugstack/ai/infrastructure/gateway/GatewayCircuitBreaker.java)）、[AiStreamEndpoint.java](../../campus-shopping-trigger/src/main/java/cn/bugstack/ai/trigger/http/AiStreamEndpoint.java) 保持零契约破坏协同（流式协议详见 [SDD-AI-STREAMING-13.md](../specs/SDD-AI-STREAMING-13.md)）。
- **关键不变量**：
  1. **跨 TCP 分片多字节 UTF-8 无损解码**：多字节中文字符被任意切分在 `1..3` 字节网络块边界时，增量解码器严格保持零 `U+FFFD` 乱码，统一归一化 `\r\n`、`\n`、`\r` 行尾。
  2. **多维流式内存护栏**：强制执行单行字符上限、单事件字符上限、整流总字节上限与畸形帧洪峰熔断阈值，杜绝无换行超大帧导致 JVM OOM。
  3. **熔断归类与零凭据外泄**：`4xx/429`、本地背压与取消走中性释放（不污染远端健康度），`5xx`/超时/损坏 `200` 计入熔断失败；异常链严格剥离下游原始响应体、提示词与 `X-Service-Key`。

### 2.2 Track 4B：商品目录、多图相册与库存并发领域加固

- **架构演进**：围绕 [CatalogCaseImpl.java](../../campus-shopping-case/src/main/java/cn/bugstack/ai/cases/catalog/impl/CatalogCaseImpl.java)、[CatalogController.java](../../campus-shopping-trigger/src/main/java/cn/bugstack/ai/trigger/http/CatalogController.java) 与 [InventoryController.java](../../campus-shopping-trigger/src/main/java/cn/bugstack/ai/trigger/http/InventoryController.java) 及目录/库存领域聚合，收紧输入卫生、价格溢出边界与多 SKU 锁序。
- **关键不变量**：
  1. **控制字符前置拦截与算术安全**：在 `.strip()` 之前拒绝标题、规格键、类目编码、图片引用与下架原因中的 ISO 控制字符（`\r`、`\n`、`\0` 及 C1 控制符）；严格限制单价正数下界与乘最大购买量 `99` 不溢出的安全上界；批次内大小写/空白归一化去重校验 SKU。
  2. **权限先验与同步闭环**：商户归属与 `product.write`（或平台强制下架 `requireAdmin`）严格先于载荷细节校验；每次商品上下架、编辑、改价或增改规格均在事务提交后触发 `ProductCatalogChangedEvent`，保证向量投影与展示缓存失效不漏单。
  3. **全局升序锁防死锁与库存守恒**：批量预占、释放、出库与幂等补货严格按 `skuId` 升序加锁（见 [lock-ordering.md](lock-ordering.md)），采用精确算术防护补货整数溢出，确保任意并发下 `available + reserved == onHand` 恒成立。

### 2.3 Track 4C：商户入驻生命周期、定制角色 RBAC 与工作台隔离加固

- **架构演进**：在 [MerchantAdmissionCaseImpl.java](../../campus-shopping-case/src/main/java/cn/bugstack/ai/cases/merchant/impl/MerchantAdmissionCaseImpl.java)、[RoleServiceImpl.java](../../campus-shopping-domain/src/main/java/cn/bugstack/ai/domain/identity/service/impl/RoleServiceImpl.java)、[WorkspaceQueryCaseImpl.java](../../campus-shopping-case/src/main/java/cn/bugstack/ai/cases/merchant/impl/WorkspaceQueryCaseImpl.java)、[MerchantApplicationController.java](../../campus-shopping-trigger/src/main/java/cn/bugstack/ai/trigger/http/MerchantApplicationController.java) 与 [RoleController.java](../../campus-shopping-trigger/src/main/java/cn/bugstack/ai/trigger/http/RoleController.java) 中固化多租户组织治理边界。
- **关键不变量**：
  1. **原子入驻开通**：申请仅允许 `SUBMITTED -> APPROVED | REJECTED` 单向终态跃迁；审核通过在同一数据库事务内原子创建商户、首店、授予申请人 `OWNER` 身份并落盘审计日志。
  2. **内置角色不可变与治理权限防提权**：内置 `OWNER` / `CLERK` 角色禁止重命名、改权或删除；高敏治理权限（`team.manage`、`store.manage`、`role.manage`）永不允许授予任何自定义角色；写权限强制联动对应读权限；跨商户角色读写与分配一律失败关闭。
  3. **工作台实时权限收敛**：已撤销成员关系与非本人邀请零暴露，不依赖过期会话中的旧角色快照。

### 2.4 Track 4D：AI 提案确认实时复验、600 秒对话租约与全量召回加固

- **架构演进**：聚焦 AI 导购向真实交易跨越的核心信任边界，覆盖 [ProposalConfirmationCaseImpl.java](../../campus-shopping-case/src/main/java/cn/bugstack/ai/cases/shoppingai/impl/ProposalConfirmationCaseImpl.java)、[ConversationTurnCaseImpl.java](../../campus-shopping-case/src/main/java/cn/bugstack/ai/cases/shoppingai/impl/ConversationTurnCaseImpl.java)、[CandidateResolver.java](../../campus-shopping-case/src/main/java/cn/bugstack/ai/cases/shoppingai/impl/CandidateResolver.java) 与 [ShoppingAiController.java](../../campus-shopping-trigger/src/main/java/cn/bugstack/ai/trigger/http/ShoppingAiController.java)（租约规范见 [SDD-REDIS-12.md](../specs/SDD-REDIS-12.md)）。
- **关键不变量**：
  1. **提案确认零信任实时复验**：模型生成的 Proposal 仅作导购建议；买家确认提案时强制先校验会话/提案本人归属（跨用户拦截返回 `A0006`），再由 Java/MySQL 实时复验商户 `ACTIVE`、商品 `PUBLISHED`、SKU `ACTIVE`、实时价格、可用库存与 `1..99` 数量上限，严防过期或重复确认双倍加购。
  2. **600 秒 `turn_token` 短事务原子提交**：未过期活跃轮次阻断并发重入，已过期租约可安全接管；`completeTurn` 仅在 `turn_token` 精确匹配当前活跃租约时于单个短事务内原子写入消息、引用、提案并释放租约，杜绝陈旧慢响应覆盖新轮次。
  3. **全量公开商品召回不退化**：`CandidateResolver` 严禁退回“最新 100 件”无条件预截断，语义检索异常时平滑降级至 MySQL 词面全量召回，并通过 `@PreDestroy` 保障线程池干净停机。

### 2.5 Track 4E：Agent v1.1 运行时与只读工具调用端到端加固

- **架构演进**：围绕 [AgentRuntimeCaseImpl.java](../../campus-shopping-case/src/main/java/cn/bugstack/ai/cases/agent/impl/AgentRuntimeCaseImpl.java)、[AgentToolInvocationCaseImpl.java](../../campus-shopping-case/src/main/java/cn/bugstack/ai/cases/agent/impl/AgentToolInvocationCaseImpl.java)、[AgentConsumerReadToolCaseImpl.java](../../campus-shopping-case/src/main/java/cn/bugstack/ai/cases/agent/impl/AgentConsumerReadToolCaseImpl.java) 与 [AgentRuntimeGateway.java](../../campus-shopping-infrastructure/src/main/java/cn/bugstack/ai/infrastructure/gateway/AgentRuntimeGateway.java) 强化受控 Agent 只读沙箱边界。
- **关键不变量**：
  1. **严格只读白名单与零核销秘密泄露**：未注册或写操作工具一律失败关闭；`check_pickup_readiness` 等买家工具先校验活跃账号与 `order.buyerId == actor`，绝不返回 6 位动态自提码、原始核销 Token 或二维码密钥，且已取消/已过期/已退款终态订单绝不误报 `READY`。
  2. **运行归属、载荷限额与非事务边界**：强制校验 `run` 归属者、轮次截止时间与参数/输出字节上限；远程 `AgentRuntimeGateway` 调用全程不持有数据库事务，具备常量时间 HMAC 验签、CRLF 注入拦截及瞬态 `502/503/504` 单次预算内重试。

### 2.6 Track 4F：Python 核心基础设施、多轮槽位状态机、排序与可观测性加固

- **架构演进**：在 [redis_cache.py](../../ai-service/app/redis_cache.py)、[observability.py](../../ai-service/app/observability.py)、[slot_tracker.py](../../ai-service/app/slot_tracker.py)、[ranking.py](../../ai-service/app/ranking.py) 与 [product_index.py](../../ai-service/app/product_index.py) 中消除长稳运行隐患，同时严格保持 Benchmark V2 `dev/local` 检索与导购精度零退化（检索设计见 [rag-design.md](../ai/rag-design.md)）。
- **关键不变量**：
  1. **缓存与并发闸门自愈**：`redis_cache.py` 维持严格命名空间隔离、有界本地回退映射、损坏 JSON/非法 UTF-8 自动剔除自愈，以及分布式执行许可（`DistributedExecutionGate`）严格按持有者令牌释放且零凭据日志泄露。
  2. **高基数指标防护与 Prometheus 转义**：`observability.py` 对路由、阶段与错误原因标签施加硬基数上限，严格转义 Prometheus `0.0.4` 标签特殊字符（`\`、`"`、`\n`），安全钳制 `NaN`/`inf`/负延迟。
  3. **确定性槽位演进与排序**：`slot_tracker.py` 过滤孤立代理项、`NUL`/控制字符与历史轮次分隔符注入，确定性处理跨轮预算/偏好覆盖；`ranking.py` 与 `product_index.py` 保证 `NaN`/`inf` 分数免疫、稳定同分决胜与分批索引边界校验。

### 2.7 Track 4G：前端剩余大型页面 Vue 3 SFC 模块化收官

- **架构演进**：继 Wave 3 完成首页与平台页重构后，围绕剩余三大核心页面 [MerchantOps.js](../../frontend/src/pages/MerchantOps.vue)、[ProductDetail.js](../../frontend/src/pages/ProductDetail.vue) 与 [Cart.js](../../frontend/src/pages/Cart.vue) 提炼高内聚 Vue 3 TypeScript 单文件组件（`MerchantPickupVerifyPanel.vue`、`MerchantTeamPanel.vue`、`ProductGalleryAndSpecs.vue`、`CartMerchantGroupCard.vue`），统一经 [build-ui-bundle.py](../../scripts/build-ui-bundle.py) 生成确定性静态产物（规范见 [FRONTEND.md](../development/FRONTEND.md)）。
- **关键不变量**：100% 保持既有 Playwright 契约选择器、焦点与键盘可达性、购物车刷新期间结算锁定、未知结果重试复用幂等键、切换规格重置数量、Owner 专属团队管理守卫及全仓零 `v-html`、零新增第三方运行时依赖与 `320px..1440px` 零横向溢出。

### 2.8 Track 4H：真实全栈业务流集成套件与 MyBatis SQL 安全静态门禁

- **架构演进**：新增 [FullStackBusinessFlowIntegrationTest.java](../../campus-shopping-app/src/test/java/cn/bugstack/ai/test/commerce/FullStackBusinessFlowIntegrationTest.java)、[verify-mybatis-safety.py](../../scripts/verify-mybatis-safety.py) 与 [test_wave4_gates.py](../../scripts/tests/test_wave4_gates.py)，打通从 HTTP Session/CSRF 过滤链到 MyBatis SQL 落库的端到端闭环验证与静态 SQL 安全防线。
- **核心覆盖面**：
  1. **三大全栈真实 HTTP 业务旅程**：
     - **完整商业闭环（Flow 1）**：注册登录与会话轮换 → 提交入驻 → 平台审批开通 → 类目与多规格商品创建、幂等补货、上架 → 公开目录与发现首页命中 → 加购、锁库建单、模拟支付 → 备货就绪、买家签发 6 位自提码、商户快捷核销实扣库存 → 买家订单评价 → `/api/v1/merchants/{merchantId}/insights?days=7` 实时核对成交额与订单指标。
     - **售后争议、平台治理与脱敏审计闭环（Flow 2）**：已付订单申请退款 → 商户驳回 → 买家申诉进入 `DISPUTED` → `/api/v1/admin/governance/overview?days=7` 实时升为 `CRITICAL` 并产出指向 `/admin/disputes` 的 `HIGH` 级 `PLATFORM_DISPUTES` 告警 → 平台裁决退款、自动取消自提并归还预占库存 → `/api/v1/admin/audit-logs` 验证审计落盘及手机号、`Bearer`、`sk-` 凭据零明文泄露。
     - **跨租户与 RBAC 纵深拦截（Flow 3）**：未登录请求返回 `401`/`A0004`、写操作缺 CSRF 返回 `403`/`A0005`、非管理员访问治理/审计返回 `A0006`、非成员与跨商户店主访问经营洞察返回 `A0006`、伪造魔数的 `.pdf` 知识库上传返回 `UPLOAD_INVALID` 且零堆栈泄漏、零脏数据残留。
  2. **MyBatis SQL 四重静态安全门禁（[verify-mybatis-safety.py](../../scripts/verify-mybatis-safety.py)）**：纯标准库解析全部 13 份 Mapper XML，递归展开 `<include refid>` 后，先在 XML 展开文本（已剥离 XML 注释）与属性上强制拦截 `${...}` 注入插值（`SQL_INTERPOLATION`，覆盖 `LIKE '%${q}%'` 与 `-- ${q}` 等字面量/注释内 OGNL 注入），再剥离 SQL 注释与字符串字面量校验只读 `*QueryDao` 加锁或写语句（`QUERY_DAO_VIOLATION`）、新增未受控 `SELECT *` 通配投影（`SELECT_STAR`）以及缺少顶层无条件非恒真 `WHERE` 的全表 `UPDATE`/`DELETE`（`UNBOUNDED_MUTATION`）。

---

## 3. Wave 4 自动化验证门禁矩阵

所有验证脚本默认仅写入 `.gitignore` 忽略的 `var/verify/`（或系统临时目录），严禁修改 `docs/testing/evidence/`（事务与锁规范另见 [transactions-and-events.md](transactions-and-events.md)）：

| 验证维度 | 门禁资产 | 可复现执行命令 |
|---|---|---|
| **全栈真实 HTTP 业务闭环与架构适应度** | [FullStackBusinessFlowIntegrationTest.java](../../campus-shopping-app/src/test/java/cn/bugstack/ai/test/commerce/FullStackBusinessFlowIntegrationTest.java)、[ArchitectureFitnessTest.java](../../campus-shopping-app/src/test/java/cn/bugstack/ai/test/commerce/ArchitectureFitnessTest.java) | `.\mvnw.cmd -pl campus-shopping-app -am test "-Dfrontend.skip=true" "-Dsurefire.failIfNoSpecifiedTests=false" "-Dtest=FullStackBusinessFlowIntegrationTest,ArchitectureFitnessTest,DddRulesTest,ProductionDomainRulesTest"` |
| **MyBatis SQL 安全静态审计门禁** | [verify-mybatis-safety.py](../../scripts/verify-mybatis-safety.py) | `python -X utf8 scripts/verify-mybatis-safety.py` |
| **Wave 2–Wave 4 全量门禁反向变异自检** | [test_wave4_gates.py](../../scripts/tests/test_wave4_gates.py)、[test_wave3_gates.py](../../scripts/tests/test_wave3_gates.py) | `python -X utf8 -m unittest discover -s scripts/tests -v` |
| **DDD 分层边界与全仓发布静态契约** | [verify-ddd-boundaries.py](../../scripts/verify-ddd-boundaries.py)、[verify-release.py](../../scripts/verify-release.py) | `python -X utf8 scripts/verify-ddd-boundaries.py`<br>`python -X utf8 scripts/verify-release.py` |

# 全栈架构演进终版参考（Wave 1–Wave 6 · 六波次累计生产架构、防御纵深与自动化门禁全景 · 2026-12-06）

> **权威定位**：本文档承接 [SYSTEM-EVOLUTION-WAVE2-20261206.md](SYSTEM-EVOLUTION-WAVE2-20261206.md)、[SYSTEM-EVOLUTION-WAVE3-20261206.md](SYSTEM-EVOLUTION-WAVE3-20261206.md)、[SYSTEM-EVOLUTION-WAVE4-20261206.md](SYSTEM-EVOLUTION-WAVE4-20261206.md) 与 [SYSTEM-EVOLUTION-WAVE5-20261206.md](SYSTEM-EVOLUTION-WAVE5-20261206.md)，作为校园智能导购及商品交易平台历经 **Wave 1 → Wave 6 六波次演进**后的终版累计架构参考。基础业务规则、DDD 分层与已接受决策继续以 [AGENTS.md](../../AGENTS.md)、[system-architecture.md](system-architecture.md)、[decisions.md](decisions.md) 与 [RELEASE-01.md](../specs/RELEASE-01.md) 为准；历史实测结论从 [文档索引](../README.md) 及 [docs/testing/](../testing/) 对应日期报告查验（如 [WAVE5-PEAK-ARCHITECTURE-20261206.md](../testing/WAVE5-PEAK-ARCHITECTURE-20261206.md)）。

---

## 1. 六波次（Wave 1–Wave 6）全栈演进全景

| 波次 | 核心工程主题 | 关键架构交付与不可退化基线 |
|---|---|---|
| **Wave 1** | 全栈核心能力深度优化 | 两阶段受控真流式导购（`proposal_preview` + 实时核价增量流）、Java 词面与 Python 语义并发扇出召回（杜绝“最新 100 件”截断）、加权 RRF + 零依赖交叉重排 + MMR 多样性、多轮确定性槽位状态机、W3C `traceparent` 跨语言追踪、分级游标审计脱敏、事务提交后增量向量同步 |
| **Wave 2** | 架构适应度门禁与供应链锁定 | 纯 JDK 17 反射 + `javac` AST 适应度套件 [ArchitectureFitnessTest.java](../../campus-shopping-app/src/test/java/cn/bugstack/ai/test/commerce/ArchitectureFitnessTest.java)、DDD 分层与表归属门禁 [verify-ddd-boundaries.py](../../scripts/verify-ddd-boundaries.py) 与领域规则单测 [DddRulesTest.java](../../campus-shopping-app/src/test/java/cn/bugstack/ai/test/commerce/DddRulesTest.java)、容器与 GitHub Actions 供应链门禁 [verify-supply-chain.py](../../scripts/verify-supply-chain.py)、全链路线协议冒烟 [smoke-wave2-full.py](../../scripts/smoke-wave2-full.py) |
| **Wave 3** | 高并发故障隔离与精度收敛 | 双 Redis 职责拆解（`CampusRedisHub` 拆出 4 个包私有协作者）、`DisplayCache` 256 分片纪元单飞合流、`StreamChunkQueue` 有界背压、订单/履约/售后强类型枚举状态机、平台治理与商户洞察、`Home.js`/`Platform.js` 组件化、混沌注入 [ChaosFaultInjectionIntegrationTest.java](../../campus-shopping-app/src/test/java/cn/bugstack/ai/test/commerce/ChaosFaultInjectionIntegrationTest.java) 与性能 SLO 门禁 [benchmark-wave3-perf.py](../../scripts/benchmark-wave3-perf.py) |
| **Wave 4** | 热点巨石拆解、跨域信任闭环与 SQL 门禁 | `AiGatewayService` 拆出包私有传输/SSE 协作者、商品/多图/库存严格字典序锁防死锁、入驻与自定义角色 RBAC 租户隔离、AI 提案零信任实时复验与 600s `turn_token` 短事务租约、Agent v1.1 只读工具围栏、Python 缓存/槽位/指标高基数防护、剩余大页面 SFC 化、[FullStackBusinessFlowIntegrationTest.java](../../campus-shopping-app/src/test/java/cn/bugstack/ai/test/commerce/FullStackBusinessFlowIntegrationTest.java) 与 [verify-mybatis-safety.py](../../scripts/verify-mybatis-safety.py) |
| **Wave 5** | 峰值运行时硬化与三进程实况全栈联调 | `RealtimeEventEndpoint` 拆出包私有订阅注册表与帧写入器、Python `provider.py`/`observability.py` 内聚拆解、过滤链 33 类绕过封堵与读视图凭证脱敏、`Orders.js`/`Knowledge.js`/`Account.js` SFC 现代化、新增纯标准库三进程隔离实况编排器 [verify-live-fullstack.py](../../scripts/verify-live-fullstack.py)（临时 MySQL 8 + FastAPI + Spring Boot JVM + 实况压测 + Chromium SPA E2E） |
| **Wave 6** | 永久架构适应度护栏、增强浏览器实况与终版基线收敛 | 在 [ArchitectureFitnessTest.java](../../campus-shopping-app/src/test/java/cn/bugstack/ai/test/commerce/ArchitectureFitnessTest.java) 固化 10 项永久架构红线（防上帝类 `<= 950` 行、全前端零 `v-html`、AI 网关/传输协作者零 `@Transactional`、Wave 3–5 拆解协作者严格保持包级私有）；在 [verify-live-fullstack.py](../../scripts/verify-live-fullstack.py) 扩展 `--with-browser` 真 Chromium 订单列表（`/#/orders`）与已完成订单详情（`/#/orders/{orderId}`）端到端核验，并在 [test_wave5_live_harness.py](../../scripts/tests/test_wave5_live_harness.py) 补齐预登录 401 过滤与 DOM 契约单测 |

---

## 2. 生产级全栈拓扑架构（Production Topology）

```mermaid
flowchart TB
    subgraph Client["前端交互与交付层 (Vue 3 · frontend/src · 31 SFC · 零 v-html)"]
        SPA["消费端 SPA (Home / ProductDetail / Cart / Orders / Guide)"]
        Backoffice["多租户后台 (Merchant / MerchantOps / Knowledge / Platform)"]
        OfflineCache["弱网自提凭证视图缓存 (offline-pickup-cache.ts · 30m TTL · 切号即清)"]
    end

    subgraph Edge["HTTP / SSE 接入与纵深防御边界 (campus-shopping-app & trigger)"]
        SecChain["SessionSecurityConfig (HttpOnly Cookie + 登录轮换 + 全写 CSRF + CSP/COOP/CORP)"]
        Filters["RequestBodyLimitFilter + PublicAntiCrawlerFilter + ProtectedQuotaFilter + RequestCorrelationFilter"]
        ApiCtrl["REST Controllers (100% 实现 campus-shopping-api I*Api · 本地异常收敛 · 零 ControllerAdvice)"]
        StreamEp["AiStreamEndpoint & RealtimeEventEndpoint (SmartLifecycle 优雅停机 + 慢客户端隔离)"]
        ObsEp["ObservabilityMetricsEndpoint (/api/v1/admin/observability/metrics · Prometheus 0.0.4)"]
    end

    subgraph Core["事务用例编排与领域事实层 (campus-shopping-case & domain)"]
        TradeCase["订单 / 模拟支付 / 6 位核销码 / 售后仲裁 (字典序 skuId 锁 · 同库短事务)"]
        TenantCase["入驻审批 / 商户工作台 / 不可提权自定义角色 RBAC / 分级游标审计"]
        AiCase["ShoppingAiCaseImpl & KnowledgeCaseImpl (Propagation.NEVER + 600s turn_token 租约)"]
        AgentCase["AgentRuntimeCaseImpl & AgentToolInvocationCaseImpl (只读工具白名单 · 零核销码暴露)"]
        DomainAgg["领域聚合根 (强类型 EnumVO 状态机 · 零 Web/JDBC/Infra 反向依赖)"]
    end

    subgraph Infra["基础设施适配、缓存与持久化事实库 (campus-shopping-infrastructure)"]
        MySQL[("MySQL 8 唯一交易与权限事实库 (22 份不可变迁移 · SchemaVersionGuard 只读核验)")]
        RedisSec[("Redis Security 实例 (共享会话 · 限流 · 防爆破 · 6 位码原子消费 · RedisSecuritySupport)")]
        RedisCache[("Redis Cache 实例 (DisplayCache 256 分片纪元单飞 · 热榜 · 实时代理 · 异步重试)")]
        AiGw["AiGatewayService (窄门面 + AiGatewayHttpTransport + AiSseStreamParser + 熔断器)"]
        AgentGw["AgentRuntimeGateway (HMAC-SHA256 常量时间验签 + 瞬态 502/503/504 单次重试)"]
        MediaEp["MediaAssetEndpoint & QiniuObjectGateway (私有桶短时签名 + 路径穿越拦截)"]
    end

    subgraph PyAI["Python FastAPI 智能导购与检索运行时 (ai-service/app · 32 模块)"]
        PyApi["FastAPI create_app (常量时间 X-Service-Key + 体限额 + 统一脱敏异常)"]
        PyRag["SlotTracker + 加权 RRF + LocalCrossFeature/CrossEncoder Reranker + MMR"]
        PyProv["provider.py + provider_http.py + provider_stream.py (SSRF 拦截 + UTF-8 流式分片)"]
        PyObs["observability.py + observability_prometheus.py (高基数上限 + 标签转义)"]
        PyCache["redis_cache.py (stdlib RESP2 L2 + 有界 LRU L1 + 分布式执行许可)"]
        Vectors[("Milvus 商品投影 / Qdrant 知识投影 (可重建只读检索投影 · 零交易写权限)")]
    end

    SPA --> SecChain
    Backoffice --> SecChain
    OfflineCache -.->|"仅本人视图快照"| SPA
    SecChain --> Filters
    Filters --> ApiCtrl
    Filters --> StreamEp
    Filters --> ObsEp
    ApiCtrl --> TradeCase
    ApiCtrl --> TenantCase
    ApiCtrl --> AiCase
    ApiCtrl --> AgentCase
    ApiCtrl --> MediaEp
    StreamEp --> AiCase
    TradeCase --> DomainAgg
    TenantCase --> DomainAgg
    AiCase --> DomainAgg
    AgentCase --> DomainAgg
    TradeCase --> MySQL
    TenantCase --> MySQL
    TradeCase --> RedisSec
    TradeCase --> RedisCache
    AiCase -->|"长调用无事务"| AiGw
    AgentCase -->|"长调用无事务"| AgentGw
    AiGw -->|"X-Service-Key + W3C traceparent + SSE"| PyApi
    AgentGw -->|"HMAC-SHA256 + Capability Digest"| PyApi
    PyApi --> PyRag
    PyRag --> PyProv
    PyRag --> PyCache
    PyRag --> Vectors
    PyApi --> PyObs
```

---

## 3. 模块化拆解指标与代码规模基线（HEAD 实测）

经过 Wave 3–Wave 6 持续内聚拆解，全仓 7 个 Java 生产模块（`types`、`api`、`domain`、`case`、`infrastructure`、`trigger`、`app`）共 **520** 个生产 Java 文件，单文件峰值已收敛至 **830 行**（远低于 `ArchitectureFitnessTest` 强制执行的 **950 行**上限）；前端 `frontend/src/` 共 **82** 个源码文件（含 **31** 个 Vue 3 SFC）保持全仓 **0** `v-html`；Python `ai-service/app/` 共 **32** 个模块。

| 历史巨石 / 核心组件 | 拆解前规模 | 当前门面规模 | 拆出的内聚协作者与封装边界 |
|---|---:|---:|---|
| [CampusRedisHub.java](../../campus-shopping-infrastructure/src/main/java/cn/bugstack/ai/infrastructure/redis/CampusRedisHub.java) | 1,035 行 | **341 行**（`-67.1%`） | 包级私有 `RedisSecuritySupport`（423 行）、`RedisHotRankingSupport`（491 行）、`RedisRealtimeBrokerSupport`（316 行）、`RedisAsyncRetrySupport`（216 行） |
| [AiGatewayService.java](../../campus-shopping-infrastructure/src/main/java/cn/bugstack/ai/infrastructure/gateway/AiGatewayService.java) | 1,069 行 | **283 行**（`-73.5%`） | 包级私有 `AiGatewayHttpTransport`（518 行）、`AiSseStreamParser`（546 行） |
| [RealtimeEventEndpoint.java](../../campus-shopping-trigger/src/main/java/cn/bugstack/ai/trigger/http/RealtimeEventEndpoint.java) | 752 行 | **370 行**（`-50.8%`） | 包级私有 `RealtimeSubscriptionRegistry`（667 行）、`RealtimeEventFrameWriter`（830 行） |
| [provider.py](../../ai-service/app/provider.py) | 1,311 行 | **527 行**（`-59.8%`） | [provider_http.py](../../ai-service/app/provider_http.py)（894 行，熔断/重试/SSRF/脱敏）、[provider_stream.py](../../ai-service/app/provider_stream.py)（740 行，增量 UTF-8/SSE 背压） |
| [observability.py](../../ai-service/app/observability.py) | 1,050 行 | **560 行**（`-46.7%`） | [observability_prometheus.py](../../ai-service/app/observability_prometheus.py)（712 行，Prometheus `0.0.4` 渲染与标签转义） |
| 前端消费/后台页面群 | 多页单体 JS | **31 个 Vue 3 SFC** | [HomeDiscoveryBanner.vue](../../frontend/src/components/HomeDiscoveryBanner.vue)、[OrderDetailCard.vue](../../frontend/src/components/OrderDetailCard.vue)、[OrderTimelineDrawer.vue](../../frontend/src/components/OrderTimelineDrawer.vue)、[KnowledgeDocumentList.vue](../../frontend/src/components/KnowledgeDocumentList.vue)、[AccountSecurityPanel.vue](../../frontend/src/components/AccountSecurityPanel.vue)、[ObservabilityPanel.vue](../../frontend/src/components/ObservabilityPanel.vue) 等 |

---

## 4. 纵深防御安全层（Defense-in-Depth Security Layers）

| 防御层级 | 核心代码锚点 | 不可破坏安全不变量 |
|---|---|---|
| **1. 浏览器与前端 XSS 防线** | [SessionSecurityConfig.java](../../campus-shopping-app/src/main/java/cn/bugstack/ai/config/SessionSecurityConfig.java)、[ArchitectureFitnessTest.java](../../campus-shopping-app/src/test/java/cn/bugstack/ai/test/commerce/ArchitectureFitnessTest.java)、[build-ui-bundle.py](../../scripts/build-ui-bundle.py) | 全站下发严格 `Content-Security-Policy`、`X-Content-Type-Options: nosniff`、`COOP/CORP`；`frontend/src/` 强制 **零 `v-html`**（由永久适应度测试守卫）；前端构建产物经 `--check` 字节比对禁止手改 |
| **2. 认证、会话与 CSRF 防线** | [SessionSecurityConfig.java](../../campus-shopping-app/src/main/java/cn/bugstack/ai/config/SessionSecurityConfig.java)、[ProductionSecurityGuard.java](../../campus-shopping-app/src/main/java/cn/bugstack/ai/config/ProductionSecurityGuard.java) | 同源 `HttpOnly` Cookie Session，登录强制轮换 `JSESSIONID`；包括登录/注册在内的全写操作校验 CSRF Token；缺失合法密钥或弱配置时生产守卫启动失败关闭 |
| **3. 接入层反爬、配额与体限额** | [RequestBodyLimitFilter.java](../../campus-shopping-trigger/src/main/java/cn/bugstack/ai/trigger/http/RequestBodyLimitFilter.java)、[PublicAntiCrawlerFilter.java](../../campus-shopping-trigger/src/main/java/cn/bugstack/ai/trigger/http/PublicAntiCrawlerFilter.java)、[ProtectedQuotaFilter.java](../../campus-shopping-trigger/src/main/java/cn/bugstack/ai/trigger/http/ProtectedQuotaFilter.java) | 请求体硬上限防 OOM；封堵编码路径/点段/HPP/多 UA 绕过；有界 IP 滑动窗口与深分页防溢出；仅信任规范化源地址 |
| **4. 多租户 RBAC 与管理端点门禁** | [RoleServiceImpl.java](../../campus-shopping-domain/src/main/java/cn/bugstack/ai/domain/identity/service/impl/RoleServiceImpl.java)、[AccessServiceImpl.java](../../campus-shopping-domain/src/main/java/cn/bugstack/ai/domain/identity/service/impl/AccessServiceImpl.java)、[OrderQueryCaseImpl.java](../../campus-shopping-case/src/main/java/cn/bugstack/ai/cases/trading/impl/OrderQueryCaseImpl.java) | 全部 `/api/v1/admin/**` 端点经 AST 适应度门禁证明必达 `requireAdmin`；`team.manage`/`store.manage`/`role.manage` 永不可授予自定义角色；读视图严格脱敏 `credentialHash`/`pinHash` 并校验归属 |
| **5. 数据持久层与 SQL/迁移守卫** | [database-manifest.json](../../campus-shopping-app/src/main/resources/database-manifest.json)、[SchemaVersionGuard.java](../../campus-shopping-app/src/main/java/cn/bugstack/ai/config/SchemaVersionGuard.java)、[verify-mybatis-safety.py](../../scripts/verify-mybatis-safety.py) | 22 份迁移发布后不可变，应用启动 `DB_INIT_MODE=never` 仅做只读版本与 SHA-256 校验；全部 13 个 MyBatis Mapper 禁止 `${}` 原始插值，表列与 `schema.sql` 100% 对齐 |
| **6. 跨进程密钥、SSRF 与日志脱敏** | [provider_http.py](../../ai-service/app/provider_http.py)、[main.py](../../ai-service/app/main.py)、[AgentRuntimeGateway.java](../../campus-shopping-infrastructure/src/main/java/cn/bugstack/ai/infrastructure/gateway/AgentRuntimeGateway.java) | 内部调用常量时间校验 `X-Service-Key` 与 `HMAC-SHA256` 签名；拦截云元数据及混淆 IPv4/IPv6 映射 SSRF；异常链、日志与 Prometheus 指标严格剥离真实凭据、提示词与下游原始响应体 |

---

## 5. AI 检索、两阶段流式与受控 Agent 信任边界

本平台所有 AI 能力均遵循 **“模型与向量投影只提建议，Java + MySQL 拥有唯一交易与权限裁决权”** 的不可变架构公理：

1. **全量公开商品召回不退化**：[CandidateResolver.java](../../campus-shopping-case/src/main/java/cn/bugstack/ai/cases/shoppingai/impl/CandidateResolver.java) 并发扇出 MySQL 词面全量召回与 Python 语义召回（超时自动平滑降级），绝不退回“最新 100 件”无条件预截断；Python 侧由 [slot_tracker.py](../../ai-service/app/slot_tracker.py)、[ranking.py](../../ai-service/app/ranking.py)（加权 RRF + 品类 MMR）与 [reranker.py](../../ai-service/app/reranker.py) 完成确定性约束过滤与重排（详见 [rag-design.md](../ai/rag-design.md)）。
2. **两阶段受控真流式（Two-Phase Grounded Streaming）**：[AiStreamEndpoint.java](../../campus-shopping-trigger/src/main/java/cn/bugstack/ai/trigger/http/AiStreamEndpoint.java) 与 [ShoppingAiCaseImpl.java](../../campus-shopping-case/src/main/java/cn/bugstack/ai/cases/shoppingai/impl/ShoppingAiCaseImpl.java) 按 `started → stage → proposal_preview → delta → stage → completed` 输出零缓冲 SSE，所有 `proposal_preview` 与最终推荐条目均先经 Java 实时报价、状态与库存复核（详见 [SDD-AI-STREAMING-13.md](../specs/SDD-AI-STREAMING-13.md) 与 [streaming.md](../api/streaming.md)）。
3. **非事务长调用 + 600 秒 `turn_token` 短事务租约**：`ShoppingAiCaseImpl`、`KnowledgeCaseImpl` 以及 `AiGatewayService`/`AiGatewayHttpTransport`/`AiSseStreamParser`/`AgentRuntimeGateway` 全部经 [ArchitectureFitnessTest.java](../../campus-shopping-app/src/test/java/cn/bugstack/ai/test/commerce/ArchitectureFitnessTest.java) 强制校验**不开启数据库事务**；会话通过 [ConversationTurnCaseImpl.java](../../campus-shopping-case/src/main/java/cn/bugstack/ai/cases/shoppingai/impl/ConversationTurnCaseImpl.java) 的 600 秒 `turn_token` 租约在短事务内原子提交消息、引用与提案并释放租约（详见 [SDD-REDIS-12.md](../specs/SDD-REDIS-12.md)）。
4. **提案确认零信任复验与 Agent v1.1 只读沙箱**：买家确认提案（[ProposalConfirmationCaseImpl.java](../../campus-shopping-case/src/main/java/cn/bugstack/ai/cases/shoppingai/impl/ProposalConfirmationCaseImpl.java)）强制先核对归属再实时复验商户/商品/SKU/价格/库存；受控 Agent（[AgentToolInvocationCaseImpl.java](../../campus-shopping-case/src/main/java/cn/bugstack/ai/cases/agent/impl/AgentToolInvocationCaseImpl.java)）严格限制为只读工具白名单，绝不返回 6 位动态自提核销码或执行交易写操作。
5. **知识库 ACL 与向量同步一致性**：知识库索引完成严格匹配当前 `index_attempt`，商品向量同步（[ProductVectorSyncJob.java](../../campus-shopping-trigger/src/main/java/cn/bugstack/ai/trigger/job/ProductVectorSyncJob.java)）失败绝不推进成功时间戳；Python 共享并发执行许可持有至实际执行/流结束释放。

---

## 6. 全仓自动化门禁矩阵（18 项静态 / 契约 / SQL / 适应度 / 混沌 / 实况门禁）

所有本地门禁默认仅写入 `.gitignore` 忽略目录 `var/verify/`（或临时目录），绝不触碰已跟踪的 `docs/testing/evidence/`；HTTP 与行为契约见 [http-api.md](../api/http-api.md)、[openapi.json](../api/openapi.json) 与 [behavior-v1.1.md](../api/behavior-v1.1.md)。

| # | 门禁类别 | 核心脚本 / 测试入口 | 可复现执行命令 | 覆盖范围与证据层级 |
|---:|---|---|---|---|
| 1 | **架构适应度（10 条永久红线）** | [ArchitectureFitnessTest.java](../../campus-shopping-app/src/test/java/cn/bugstack/ai/test/commerce/ArchitectureFitnessTest.java) | `.\mvnw.cmd -pl campus-shopping-app -am test "-Dfrontend.skip=true" "-Dsurefire.failIfNoSpecifiedTests=false" "-Dtest=ArchitectureFitnessTest"` | 零 `ControllerAdvice`、全 `I*Api` 对齐、聚合强类型状态、AI 长调用与 4 网关零事务、全 `/admin` 达 `requireAdmin`、零 `System.out/printStackTrace`、Java 单文件 `<= 950` 行、前端零 `v-html`、8 协作者包级私有（`unit/static`） |
| 2 | **DDD 分层与表归属门禁** | [DddRulesTest.java](../../campus-shopping-app/src/test/java/cn/bugstack/ai/test/commerce/DddRulesTest.java)、[verify-ddd-boundaries.py](../../scripts/verify-ddd-boundaries.py) | `python -X utf8 scripts/verify-ddd-boundaries.py`<br>`.\mvnw.cmd -pl campus-shopping-app -am test "-Dfrontend.skip=true" "-Dsurefire.failIfNoSpecifiedTests=false" "-Dtest=DddRulesTest"` | 领域零反向依赖、跨上下文表归属、Repository 白名单投影与领域业务不变量单测（`unit/static`） |
| 3 | **全仓静态发布一致性** | [verify-release.py](../../scripts/verify-release.py) | `python -X utf8 scripts/verify-release.py` | JDK 17 语法树接口实现、MyBatis XML 表列校验、Python AST、POM 合法性、全仓 Markdown 链接与围栏闭合（`static`） |
| 4 | **MyBatis SQL 安全静态审计** | [verify-mybatis-safety.py](../../scripts/verify-mybatis-safety.py) | `python -X utf8 scripts/verify-mybatis-safety.py` | 13 份 XML Mapper 零 `${}` 注入、动态条件与写操作安全审计（`static`） |
| 5 | **MyBatis Mapper 扫描守卫** | [verify-mapper-scan.py](../../scripts/verify-mapper-scan.py) | `python -X utf8 scripts/verify-mapper-scan.py` | DAO 注解/XML 命名空间与 Spring `@MapperScan` 对齐校验（`static`） |
| 6 | **HTTP API 契约生成与核对** | [generate-api-contract.py](../../scripts/generate-api-contract.py)、[verify-api-contract.py](../../scripts/verify-api-contract.py) | `python -X utf8 scripts/generate-api-contract.py --check`<br>`python -X utf8 scripts/verify-api-contract.py` | 控制器路由与 `docs/api/http-api.md` / `openapi.json` 一致性（`contract`） |
| 7 | **API Schema 必填字段契约** | [verify-api-schemas.py](../../scripts/verify-api-schemas.py) | `python -X utf8 scripts/verify-api-schemas.py` | 响应 DTO 非空/必填字段与 `api_response_rules.py` 一致性（`contract`） |
| 8 | **数据库 Schema 与迁移指纹** | [schema_contract.py](../../scripts/schema_contract.py) | `python -X utf8 scripts/schema_contract.py --check` | `schema.sql`、22 份迁移文件与 `database-manifest.json` 校验和一致（`contract`） |
| 9 | **供应链与工作流锁定** | [verify-supply-chain.py](../../scripts/verify-supply-chain.py)、[verify-containers.py](../../scripts/verify-containers.py) | `python -X utf8 scripts/verify-supply-chain.py` | 锁文件完整性、基础镜像摘要与 Actions SHA 固定（`static`） |
| 10 | **历史缺陷防回归门禁** | [verify-fix-regressions.py](../../scripts/verify-fix-regressions.py) | `python -X utf8 scripts/verify-fix-regressions.py` | 关键历史修复点防回退断言（`static`） |
| 11 | **代码格式 / TS / 前端单测 / UI 打包** | [build-ui-bundle.py](../../scripts/build-ui-bundle.py)、[FRONTEND.md](../development/FRONTEND.md) | `npm run format:check --prefix frontend`<br>`npm run typecheck --prefix frontend`<br>`npm test --prefix frontend`<br>`python -X utf8 scripts/build-ui-bundle.py --check` | Java/前端 Prettier 格式、Vue TS 类型检查、前端单测与确定性 `ui.bundle.js` 构建比对（`build/unit`） |
| 12 | **Python AI 全量单测** | [ai-service/tests](../../ai-service/tests) | `python -m pytest -q`（于 `ai-service/`） | 检索、槽位、RRF/MMR、重排、SSE 流式、熔断、SSRF、缓存与 FastAPI 契约（`unit`） |
| 13 | **Python V2 本地评测冒烟** | [verify-evaluation-v2-smoke.py](../../scripts/verify-evaluation-v2-smoke.py) | `python -X utf8 scripts/verify-evaluation-v2-smoke.py` | `campus-shopping-v2` 离线确定性检索/导购回归基线（`local-eval`） |
| 14 | **脚本门禁 Python 单测总集** | [test_wave5_live_harness.py](../../scripts/tests/test_wave5_live_harness.py) 等 `scripts/tests/` | `python -X utf8 -m unittest discover -s scripts/tests -v` | Wave 2–6 全部验证脚本、脱敏、沙箱、预登录 401 过滤、订单 DOM 契约与文档链接单测（`unit`） |
| 15 | **混沌故障注入集成测试** | [ChaosFaultInjectionIntegrationTest.java](../../campus-shopping-app/src/test/java/cn/bugstack/ai/test/commerce/ChaosFaultInjectionIntegrationTest.java) | `.\mvnw.cmd -pl campus-shopping-app -am test "-Dfrontend.skip=true" "-Dsurefire.failIfNoSpecifiedTests=false" "-Dtest=ChaosFaultInjectionIntegrationTest"` | AI 502/503 熔断半开恢复、SSE 畸形断流、Redis 宕机单飞抗雪崩、指标高基数冲击与多线程浸泡（`integration`） |
| 16 | **压测与微基准性能 SLO 自检** | [benchmark-wave3-perf.py](../../scripts/benchmark-wave3-perf.py)、[benchmark-load-chaos.py](../../scripts/benchmark-load-chaos.py) | `python -X utf8 scripts/benchmark-wave3-perf.py --self-test`<br>`python -X utf8 scripts/smoke-wave2-full.py --self-test` | 吞吐 RPS、P50/P95/P99 延迟、并发争抢与线协议回环自检（`perf/smoke`） |
| 17 | **隔离真实 MySQL 迁移与全量 Maven** | [verify-mysql-isolated.py](../../scripts/verify-mysql-isolated.py) | `python -X utf8 scripts/verify-mysql-isolated.py --mysql-bin <mysql_bin>` | 新建临时 MySQL 8 多基线升级/重放/CHECK 约束核验与完整 `mvnw clean verify`（`integration / real-DB`） |
| 18 | **隔离三进程实况全栈 + Chromium SPA E2E** | [verify-live-fullstack.py](../../scripts/verify-live-fullstack.py) | `python -X utf8 scripts/verify-live-fullstack.py --self-test`<br>`python -X utf8 scripts/verify-live-fullstack.py --live --mysql-bin <mysql_bin> --jar <jar_path> --with-perf --with-browser` | 隔离临时 MySQL 8 + 真实 FastAPI + 真实 Spring Boot JVM 商业闭环、真实 SSE、Prometheus 0.0.4、实况压测 SLO 与 Chromium 真实 SPA（首页登录 → 商品卡 → `/#/ai` 流式问答 → `/#/orders` 已完成订单列表 → `/#/orders/{orderId}` 订单详情与已评价徽标，零 console/page/5xx 错误）（`live-e2e`） |

---

## 7. 诚实验证边界声明

- 上述矩阵中，静态、单测与 `--self-test` 门禁仅代表对应代码与回环自检通过，**不等同于**真实 MySQL、双实例 Redis、外部付费 LLM/Milvus/Qdrant 或生产高可用验收。
- 真实数据库、双实例 Redis、浏览器 E2E 与外部 AI 供应商联调须分别在隔离环境按需执行，并依据 [AI-WORKFLOW.md](../development/AI-WORKFLOW.md) 将对应提交的实测命令、结果与 `NOT_RUN` 项记录于 `docs/testing/` 新报告中。

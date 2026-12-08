# 全栈架构演进参考（Wave 1 + Wave 2 · 2026-12-06）

> **权威定位**：本文档固化校园智能导购及商品交易平台在 Wave 1（8 轨全栈深度优化）与 Wave 2（架构适应度门禁与自检加固）后的现行工程事实、核心数据流与不可退化边界。基础分层与上下文划分继续对齐 [system-architecture.md](system-architecture.md)、[decisions.md](decisions.md) 与 [RELEASE-01.md](../specs/RELEASE-01.md)；阶段测试证据见 [DEEP-OPTIMIZATION-CAMPAIGN-20261206.md](../testing/DEEP-OPTIMIZATION-CAMPAIGN-20261206.md)。

---

## 1. 全栈演进拓扑总览

```mermaid
flowchart TB
    subgraph Client["Vue 3 多端交互层 (frontend/src)"]
        UI["导购流式组件 / 商户工作台 / 平台治理面板"]
        Offline["弱网自提凭证缓存 (offline-pickup-cache.ts · 30m TTL)"]
    end

    subgraph Edge["Trigger & 安全可观测边界 (campus-shopping-trigger / app)"]
        Sec["Session + CSRF + 安全头 + 反爬/限流过滤链"]
        Trace["RequestCorrelationFilter (W3C traceparent + P50/P95/P99)"]
        SSE["AiStreamEndpoint (SmartLifecycle 两阶段 SSE)"]
        Ctrl["REST Controllers (严格实现 campus-shopping-api)"]
        SyncJob["ProductVectorSyncJob (AFTER_COMMIT 3s 增量 + 周期全量对账)"]
    end

    subgraph Core["Case 编排 + Domain 业务事实层"]
        AiCase["ShoppingAiCaseImpl / KnowledgeCaseImpl (Propagation.NEVER)"]
        FanOut["CandidateResolver (词面 + 语义并发扇出与超时预算)"]
        Domain["9 大领域聚合根 (强类型 EnumVO 状态机) + 窄能力服务"]
        Audit["AccessServiceImpl (平台/商户分级游标审计与脱敏)"]
    end

    subgraph Infra["存储、L1/L2 缓存与网关适配 (campus-shopping-infrastructure)"]
        MySQL[("MySQL 8 交易与权限唯一事实库")]
        Redis[("Redis / Redisson 共享会话 · 限流 · DisplayCache · 延迟队列")]
        CB["DownstreamCircuitBreaker (滑动窗口熔断器)"]
    end

    subgraph PythonAI["Python FastAPI 智能导购引擎 (ai-service/app)"]
        Slot["SlotTracker (确定性预算/数量/指代/组合状态机)"]
        Recall["Weighted RRF + BM25 + 向量检索"]
        Rerank["LocalCrossFeature / CrossEncoder Reranker + MMR"]
        PyCache["RedisCache (stdlib RESP2 L2 + 512 项线程安全 LRU L1)"]
        Vectors[("Milvus 商品投影 / Qdrant 知识投影 (可重建只读投影)")]
    end

    UI --> Sec
    Offline -.->|仅本人受控视图缓存| UI
    Sec --> Trace
    Trace --> SSE
    Trace --> Ctrl
    SSE --> AiCase
    Ctrl --> AiCase
    Ctrl --> Domain
    Ctrl --> Audit
    AiCase --> FanOut
    FanOut --> Domain
    Domain --> MySQL
    Domain --> Redis
    SyncJob -->|事务提交后脏队列批同步| CB
    FanOut --> CB
    AiCase --> CB
    CB -->|traceparent + 有界响应体| Slot
    Slot --> Recall
    Recall --> Vectors
    Recall --> PyCache
    Recall --> Rerank
```

---

## 2. 核心架构演进机制与代码依据

### 2.1 两阶段受控真流式导购（Two-Phase Grounded Streaming）

导购问答在不牺牲 Java 价格/库存/权限实时复验的前提下，消除长尾首字等待并杜绝未校验幻觉直出：

```mermaid
sequenceDiagram
    participant V as "Vue 前端 (GuideComposer / GuidePreviewStrip)"
    participant E as "AiStreamEndpoint"
    participant C as "ShoppingAiCaseImpl (NEVER)"
    participant R as "CandidateResolver"
    participant P as "Python Engine (engine.py)"
    participant M as "MySQL 短事务 (ConversationTurnCaseImpl)"

    V->>E: POST /api/v1/ai/chat/stream
    E->>C: chatStream(actor, conversationId, question)
    C->>M: beginTurn (获取 600s turn_token 租约，立即释放连接)
    C-->>V: event: stage (recall)
    C->>R: 词面 MySQL 召回 || 语义向量召回 (2500ms 超时预算)
    R-->>C: 经 Java 实时核价/库存过滤的候选快照
    C-->>V: event: stage (generating)
    C->>P: queryStream(candidates, authorizedScope, traceparent)
    P-->>C: Phase 1 · proposal_preview (候选 SKU 初筛)
    C-->>V: event: proposal_preview (仅转发通过报价与库存复核的条目)
    P-->>C: Phase 2 · 受控增量文本块 (拦截伪造执行措辞，异常发 reset=true)
    C-->>V: event: delta
    C-->>V: event: stage (verifying)
    C->>C: 二次复核知识库指纹 + 过滤越权引用与超库存推荐
    C->>M: turns.complete (短事务原子提交消息、冻结 Proposal 与释放租约)
    C-->>V: event: result (最终可确认提案)
```

- **实现锚点**：Java 流式入口 [AiStreamEndpoint.java](../../campus-shopping-trigger/src/main/java/cn/bugstack/ai/trigger/http/AiStreamEndpoint.java) 实现 `SmartLifecycle` 停机排空；编排层 [ShoppingAiCaseImpl.java](../../campus-shopping-case/src/main/java/cn/bugstack/ai/cases/shoppingai/impl/ShoppingAiCaseImpl.java) 的 `verifyProposalPreview` 对预览卡与最终提案执行同等报价/库存复核；前端由 [GuideComposer.vue](../../frontend/src/components/GuideComposer.vue) 与 [GuidePreviewStrip.vue](../../frontend/src/components/GuidePreviewStrip.vue) 渲染阶段状态与即时预览卡。

### 2.2 并发扇出召回、加权 RRF、交叉重排与多轮槽位追踪

1. **Java 词面与语义并发扇出**：[CandidateResolver.java](../../campus-shopping-case/src/main/java/cn/bugstack/ai/cases/shoppingai/impl/CandidateResolver.java) 使用有界线程池并发执行 MySQL 词面全量召回与 Python 语义商品召回（默认 `2500ms` 超时预算），任一远端超时平滑退回本地词面召回，不退回“最新 100 件”无条件截断；候选集由 [RecommendationPolicy.java](../../campus-shopping-domain/src/main/java/cn/bugstack/ai/domain/shoppingai/service/RecommendationPolicy.java) 确定性融合与配额采样。
2. **加权 RRF 与组合 MMR 多样性排序**：[ranking.py](../../ai-service/app/ranking.py) 提供支持通道权重的 `reciprocal_rank_fusion`（消除本地演示伪向量对高置信度 BM25 的等权稀释）与 `mmr_category_rerank`（套餐/搭配场景按品类惩罚同款多规格冗余）。
3. **可插拔重排与外发最小化**：[reranker.py](../../ai-service/app/reranker.py) 内置零依赖 `LocalCrossFeatureReranker` 与带熔断（3 次/30 秒触发 20 秒冷却）的 `CrossEncoderReranker`；`external_allowed=False` 的内部文档严格禁止发往远端重排接口。
4. **确定性多轮槽位状态机**：[slot_tracker.py](../../ai-service/app/slot_tracker.py) 在 [engine.py](../../ai-service/app/engine.py) 入口确定性解析预算、数量、规格偏好/排除、省略主语追问与话题切换，与 Java 侧规格校验保持同构。

### 2.3 L1/L2 多级缓存与优雅降级

| 层级与位置 | 核心实现 | 缓存策略与故障语义 |
|---|---|---|
| **Java 展示读投影缓存** | [DisplayCache.java](../../campus-shopping-infrastructure/src/main/java/cn/bugstack/ai/infrastructure/redis/DisplayCache.java)、[CampusRedisHub.java](../../campus-shopping-infrastructure/src/main/java/cn/bugstack/ai/infrastructure/redis/CampusRedisHub.java) | 仅作用于公开展示投影；支持随机抖动 TTL、15 秒 `__NULL__` 空值哨兵防穿透、Redisson 短单飞锁防击穿；UTC 日桶热榜经 `afterCommit` 异步补偿；Redis 故障自动回源 MySQL，绝不覆盖已提交交易事实。 |
| **Python 检索与嵌入 L1/L2 缓存** | [redis_cache.py](../../ai-service/app/redis_cache.py)、[retrieval.py](../../ai-service/app/retrieval.py) | 零外部依赖 stdlib socket RESP2 客户端（L2 Redis）+ 512 项线程安全 `OrderedDict` LRU 内存缓存（L1）；任何网络或协议异常严格 fail-open 并进入 5 秒冷却窗口。 |
| **前端弱网自提凭证缓存** | [offline-pickup-cache.ts](../../frontend/src/services/offline-pickup-cache.ts) | 按登录用户键隔离、最长 30 分钟 TTL，账号切换或收到 401/403/登出时立即清空，不伪造核销结果。 |

### 2.4 事件驱动增量向量同步与后台任务韧性

- **事务后增量同步 + 周期全量兜底**：目录写操作提交后发布 [ProductCatalogChangedEvent.java](../../campus-shopping-case/src/main/java/cn/bugstack/ai/cases/catalog/model/ProductCatalogChangedEvent.java)；[ProductVectorSyncJob.java](../../campus-shopping-trigger/src/main/java/cn/bugstack/ai/trigger/job/ProductVectorSyncJob.java) 通过 `@TransactionalEventListener(phase = TransactionPhase.AFTER_COMMIT)` 将变更入队至有界去重脏集合（上限 `2048`），每 `3s` 批量重查 MySQL 当前上架/商户状态后推送或删除向量索引。单品连续失败超 `3` 次或队列溢出时自动置位 `fullSweepRequested` 交由周期全量游标任务兜底；**任何同步失败绝不更新 `lastSuccess`**。
- **超时关单防活锁**：[OrderExpiryJob.java](../../campus-shopping-trigger/src/main/java/cn/bugstack/ai/trigger/job/OrderExpiryJob.java) 与 [OrderDelayCoordinator.java](../../campus-shopping-infrastructure/src/main/java/cn/bugstack/ai/infrastructure/redis/OrderDelayCoordinator.java) 配合处理待支付超时释放，内置 `512` 上限毒单指数退避，并由 `OrderDelayCoordinator` 通过 `@PreDestroy` 在停机时中断工作线程并销毁延迟队列。
- **下游滑动窗口熔断**：原 `DownstreamCircuitBreaker.java`（后于 Phase 1.2 收敛为编程式 Resilience4j 适配器 [GatewayCircuitBreaker.java](../../campus-shopping-infrastructure/src/main/java/cn/bugstack/ai/infrastructure/gateway/GatewayCircuitBreaker.java)）为 [AiGatewayService.java](../../campus-shopping-infrastructure/src/main/java/cn/bugstack/ai/infrastructure/gateway/AiGatewayService.java) 等外部 I/O 提供纯 Java 滑动窗口熔断保护，且将本地限流背压与远端故障严格区分。

### 2.5 W3C `traceparent` 全链路可观测性与只读审计治理

- **跨语言链路追踪与分位指标**：Java 入口 [RequestCorrelationFilter.java](../../campus-shopping-trigger/src/main/java/cn/bugstack/ai/trigger/http/RequestCorrelationFilter.java) 始终由服务端生成可信 `X-Request-ID`，校验并派生合法的 W3C `traceparent`（拒绝全零 ID 与控制字符），经网关透传至 Python [observability.py](../../ai-service/app/observability.py)。[ObservabilityMetricsRegistry.java](../../campus-shopping-trigger/src/main/java/cn/bugstack/ai/trigger/http/ObservabilityMetricsRegistry.java) 以有界路由桶统计 2xx/4xx/5xx 与 P50/P95/P99 延迟，由管理员专属 [ObservabilityController.java](../../campus-shopping-trigger/src/main/java/cn/bugstack/ai/trigger/http/ObservabilityController.java)、[ObservabilityMetricsEndpoint.java](../../campus-shopping-trigger/src/main/java/cn/bugstack/ai/trigger/http/ObservabilityMetricsEndpoint.java) 及前端 [ObservabilityPanel.vue](../../frontend/src/components/ObservabilityPanel.vue) 暴露。操作手册见 [OBSERVABILITY-AND-CHAOS-RUNBOOK.md](../operations/OBSERVABILITY-AND-CHAOS-RUNBOOK.md)。
- **分级只读游标审计闭环**：针对 [audit-trail-gap-20261112.md](audit-trail-gap-20261112.md) 记录的治理缺口，[AuditController.java](../../campus-shopping-trigger/src/main/java/cn/bugstack/ai/trigger/http/AuditController.java) → [AuditQueryCaseImpl.java](../../campus-shopping-case/src/main/java/cn/bugstack/ai/cases/identity/impl/AuditQueryCaseImpl.java) → [AccessServiceImpl.java](../../campus-shopping-domain/src/main/java/cn/bugstack/ai/domain/identity/service/impl/AccessServiceImpl.java) 提供平台全局（`requireAdmin`）与商户本店（仅限持有 `team.manage` 的 Owner）两级游标分页只读查询，并在领域层统一对手机号、邮箱、Bearer/`sk-` 令牌及键值密钥做脱敏输出，前端配套 [AuditLogPanel.vue](../../frontend/src/components/AuditLogPanel.vue)。

### 2.6 生产安全护栏与交易并发不变量

- **启动期强校验与 HTTP 纵深防御**：`prod` Profile 下 [ProductionSecurityGuard.java](../../campus-shopping-app/src/main/java/cn/bugstack/ai/config/ProductionSecurityGuard.java) 在 Bean 实例化前拦截非安全 Cookie、占位符/低熵 `AI_SERVICE_KEY`、弱管理员密码及不安全绑定地址；[SessionSecurityConfig.java](../../campus-shopping-app/src/main/java/cn/bugstack/ai/config/SessionSecurityConfig.java) 与 [PublicAntiCrawlerFilter.java](../../campus-shopping-trigger/src/main/java/cn/bugstack/ai/trigger/http/PublicAntiCrawlerFilter.java) 强制同源 Session + CSRF、`CSP`/`Permissions-Policy`/`COOP`/`CORP` 响应头、基于 `getRemoteAddr()` 的限流与 10,000 上限 LRU 本地回退表。生产拓扑规范见 [PRODUCTION-DEPLOYMENT-BLUEPRINT.md](../operations/PRODUCTION-DEPLOYMENT-BLUEPRINT.md)。
- **确定性锁序与自提时段策略**：多 SKU 结算/库存操作统一裁剪去重并按字典序升序加锁（见 [lock-ordering.md](lock-ordering.md) 与 [transactions-and-events.md](transactions-and-events.md)），自提时段由领域值对象 [PickupSlotPolicy.java](../../campus-shopping-domain/src/main/java/cn/bugstack/ai/domain/trading/model/valobj/PickupSlotPolicy.java) 统一校验。

---

## 3. 永不妥协的架构不变量与自动化门禁矩阵

详见 [AGENTS.md](../../AGENTS.md) 与 [SDD-REDIS-12.md](../specs/SDD-REDIS-12.md)、[SDD-AI-STREAMING-13.md](../specs/SDD-AI-STREAMING-13.md)：

1. **Java + MySQL 唯一交易事实源**：价格、库存、商户经营资格、RBAC 权限、提案确认与订单状态只由 Java 领域层与 MySQL 事务决定；LLM、重排器与 Milvus/Qdrant 向量库永远不拥有交易写权限。
2. **模块化单体严格分层与强类型领域模型**：全部 `trigger.http.*Controller` 实现 `campus-shopping-api` 契约接口；不设全局 `@ControllerAdvice` 业务异常处理器；全部领域聚合根使用强类型 `*EnumVO` 维护生命周期状态且零 Servlet/Spring Web/JDBC/Infrastructure 反向依赖；AI 远程长调用（[ShoppingAiCaseImpl.java](../../campus-shopping-case/src/main/java/cn/bugstack/ai/cases/shoppingai/impl/ShoppingAiCaseImpl.java)、[KnowledgeCaseImpl.java](../../campus-shopping-case/src/main/java/cn/bugstack/ai/cases/shoppingai/impl/KnowledgeCaseImpl.java)）强制 `Propagation.NEVER` 或无事务执行，绝不持数据库锁等待外部 I/O。
3. **诚实分层验证与自检门禁（Wave 2 固化）**：静态检查、替身单测、真实数据库集成与压测严格分层报告，门禁脚本自身通过反向变异夹具持续自检：

| 门禁资产 | 守护的架构不变量 | 可复现验证命令 |
|---|---|---|
| [ArchitectureFitnessTest.java](../../campus-shopping-app/src/test/java/cn/bugstack/ai/test/commerce/ArchitectureFitnessTest.java) | 零 `@ControllerAdvice`、`*Controller` 契约对齐、9 大聚合强类型枚举与零框架污染、AI 入口非事务约束、全部 `/api/v1/admin/**` 端点 `requireAdmin` 调用链、生产源码零 `System.out`/`printStackTrace` | `.\mvnw.cmd test "-Dfrontend.skip=true" "-Dsurefire.failIfNoSpecifiedTests=false" "-Dtest=ArchitectureFitnessTest,DddRulesTest,ProductionDomainRulesTest"` |
| [verify-ddd-boundaries.py](../../scripts/verify-ddd-boundaries.py) | 领域无跨上下文引用、QueryDao 禁写禁 `FOR UPDATE`、Mapper 表归属与跨域只读投影白名单 | `python -X utf8 scripts/verify-ddd-boundaries.py` |
| [verify-fix-regressions.py](../../scripts/verify-fix-regressions.py) | 公开与商户商品 `search`/`count` 共用完整过滤片段、禁退回无收窄 `LIKE` | `python -X utf8 scripts/verify-fix-regressions.py` |
| [verify-supply-chain.py](../../scripts/verify-supply-chain.py) + [verify-release.py](../../scripts/verify-release.py) | 容器镜像 `sha256` 摘要锁定、GitHub Actions 40 位 SHA 固定、Java AST/Mapper/DDL/Markdown 相对链接全量核对 | `python -X utf8 scripts/verify-supply-chain.py`<br>`python -X utf8 scripts/verify-release.py` |
| [benchmark-load-chaos.py](../../scripts/benchmark-load-chaos.py) + [test_wave2_architecture_gates.py](../../scripts/tests/test_wave2_architecture_gates.py) | W3C `traceparent` 透传率、P50/P95/P99 分位计算、混沌故障 SLO 违例拦截及四大门禁脚本反向变异自检 | `python -X utf8 -m unittest discover -s scripts/tests -p "test_wave2_architecture_gates.py" -v` |

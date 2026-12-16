# Wave 2 架构设计与施工规格：双运行模式向量检索（Exact + Milvus）、轻量版本补偿一致性与单 Redis 安全收敛

> **状态**：Accepted 施工规格（配套 [ADR-025](decisions.md#adr-025第一性原理极简架构收敛与-v4-终态基线2026-12-16accepted) 与 [ADR-026](decisions.md#adr-026wave-2-双运行模式向量架构exact--milvus轻量版本补偿一致性与单-redis-安全收敛2026-12-16accepted)）  
> **适用分支**：`refactor/first-principles-v4`（基线提交 `06f0da6`）  
> **日期**：2026-12-16  
> **用途**：作为 Wave 2 三路并行编码（Lane A Java / Lane B Python / Lane C Benchmark）的唯一冻结施工契约，严禁越界猜测或私自变更表结构、JSON 契约与错误语义。

---

## 0. 核心架构原则与不可妥协红线

1. **双运行模式平等共存（强化而非弱化 Milvus）**：
   - 通过简单配置 `VECTOR_BACKEND=exact|milvus`（默认 `exact`）切换，不建设复杂插件框架、动态注册中心或自研控制面：
     - **Exact 模式**：MySQL 持久化向量数据 + Python 无状态进程内存精确余弦相似度检索；独立运行、零 Milvus 依赖，服务本地开发、低资源部署、小规模数据与快速答辩演示。
     - **Milvus 模式**：完整保留并发挥 Milvus 原生 HNSW / IVF 向量索引与元数据过滤能力，服务完整部署、规模化检索与论文对照实验。
   - **6 大严格共用项**：权威事实源（MySQL）、Embedding 模型与向量维度、Java↔Python 检索请求/响应契约、商品状态/权限/属性过滤语义、BM25+RRF 混合融合与 RAG 上下文构建逻辑、评估数据集与 11 类评价指标。
2. **MySQL 单一权威事实源与零交易写权限**：
   - Java 100% 独占 MySQL 写操作；Python 严禁持有任何数据库写权限，仅可通过受限只读账号（`campus_ai_ro`，`SET SESSION TRANSACTION READ ONLY`）读取 3 张 AI 投影表（`ai_product_vector`、`ai_knowledge_chunk`、`ai_vector_index_meta`）。
   - 检索返回的商品与知识引用必须经过 Java/MySQL 实时复验，严禁已下架、已删除、已停业或无权访问数据进入最终结果。
   - 内部知识文档（`MERCHANT_INTERNAL` / `PLATFORM_INTERNAL` 且未获外发白名单批准，`external_allowed=0`）继续物理零外发，绝不发送至外部 Embedding API 或 Milvus。
3. **显式降级与零静默伪装**：
   - **严禁静默返回空结果掩盖后端故障**；**严禁将未同步状态（`PENDING`/`EMBEDDED`/`FAILED`）伪装为 `SYNCED`**。
   - Milvus 故障策略通过 `VECTOR_MILVUS_FAILURE_POLICY=fail_fast|fallback_to_exact` 显式配置，默认 `fail_fast`。

---

## 1. 现有实现与调用链全景审计表

> 以下所有条目均基于 `refactor/first-principles-v4` 分支 `06f0da6` 源码逐文件核验。

### 1.1 商品向量同步、Outbox 与 Checkpoint 现状审计

| 组件 / 文件 | 规模/位置 | 当前职责与调用链 | 审计发现的问题 | Wave 2 处置 |
| :--- | :--- | :--- | :--- | :--- |
| `CatalogCaseImpl.java` | 221 行，`campus-shopping-case/.../catalog/impl/` | `createProduct`、`addSkuToProduct`、`changeSkuStatus`、`changeSkuPrice`、`editProduct`、`setProductPublished`、`forceUnpublishProduct` 事务内发布 `ProductCatalogChangedEvent` | 仅发 Spring 事件，不维护商品向量状态行；商户停业/恢复路径未统一联动商品向量失效 | 事务内同步更新 `ai_product_vector`（`source_version + 1`、`content_hash`、`is_active`、`sync_status='PENDING'/'PENDING_DELETE'`），提交后发送即时 best-effort 通知 |
| `ProductVectorSyncJob.java` | **545 行**，`campus-shopping-trigger/.../job/` | 监听 `ProductCatalogChangedEvent`（`BEFORE_COMMIT` 写 Outbox，无 Outbox 时退回内存 `dirtyProductIds` 队列）；每 3s `drainDirty()`、每 10m `refresh()` 全量扫描并维护 `ai_sync_checkpoint` | 内存脏队列 + Outbox + 周期全量扫描三套机制叠加；无 `source_version` 防旧覆盖；无法自动感知 Embedding 模型/维度漂移；无 Milvus 与 Exact 双模式语义 | **整体移除**，由 ~180 行 `VectorSyncCompensator` 替代 |
| `AsyncOutboxWorker.java` & `AsyncOutboxCaseImpl.java` | 68 行 + 280 行，`trigger/job/` & `cases/shoppingai/impl/` | 每 2s 轮询 `async_outbox_task`，三阶段领取租约执行 `KNOWLEDGE_INDEX` 与 `PRODUCT_VECTOR_SYNC` | 独立通用 Outbox 表与业务表状态双写割裂；无法复用已生成的 Embedding 向量，Milvus 故障恢复时被迫重调 Embedding API | **整体移除** |
| `IAsyncOutboxDao` / `AsyncOutboxRepository` / `iasyncoutboxdao_mapper.xml` / `AsyncOutboxTask*` | 8 个文件，`domain` + `infrastructure` + `app/resources` | `async_outbox_task` 表 CRUD 与 `FOR UPDATE SKIP LOCKED` 领取 | 随 Outbox 移除一并清理 | **整体移除**（在迁移最后一步 `DROP TABLE`） |
| `ai_sync_checkpoint` & `IAiDao.productSyncCursor` / `saveProductSyncCursor` | `schema.sql:248`、`iaidao_mapper.xml:4-5`、`AiResourceRepository.java:37-44` | 保存全量扫描游标 `last_id` | 游标式周期全扫是无状态表的补丁；引入 `ai_product_vector` 状态表后无需外部游标 | **整体移除** |
| `AiEnginePort.java` & `AiGatewayService.java` & `AiGatewayDTO.java` | 658 + 365 + 456 行，`infrastructure` | 调用 `/v1/products/index`、`/v1/products/delete`、`/v1/products/search`、`/v1/index`、`/v1/query`、`/v1/query/stream` | `AiGatewayService.indexProducts` 硬编码只接受 `mode == "MILVUS"`；`ProductSearchResult` 缺少显式降级元数据字段与过滤条件字段 | 升级为双模式统一契约，新增 `runtime/embed/upsert/invalidate` 与显式 `vectorMeta` 校验 |
| `CandidateResolver.java` | 1359 行，`cases/shoppingai/impl/` | 并发扇出 MySQL 词面召回与 `engine.semanticProductRanks()`，对语义候选再调用 `catalog.candidateRecallByIds` + `filterSellableOffers` + `inventory.stocks` 实时核验 | 实时复验防线已完备（必须保留）；当前语义故障降级为纯词面仅打 `warn` 日志，未透传显式降级标记 | 保留全部 MySQL 实时复验，补充记录与透传 `vectorMeta` 降级元数据 |
| `ai-service/app/product_index.py` | 426 行 | 仅支持 Milvus（`enabled` 依赖 `milvus_uri and has_emb`），无 Milvus 时直接返回 `DISABLED` 与空列表 | 无 Exact 模式；Milvus 维度不匹配只抛异常无自动重建协议；无统一元数据过滤 | 重构为消费 `VectorBackend`（`ExactVectorBackend` / `MilvusVectorBackend`） |

### 1.2 知识库索引（SQLite + Milvus）与 RAG 检索现状审计

| 组件 / 文件 | 规模/位置 | 当前职责与调用链 | 审计发现的问题 | Wave 2 处置 |
| :--- | :--- | :--- | :--- | :--- |
| `KnowledgeCaseImpl.java` & `IAiDao` | 342 行 + 140 行 XML | 上传调用 `/v1/extract`，创建 `ai_document` 并入队 `KNOWLEDGE_INDEX` Outbox；`publish`/`withdraw` 切换 `ai_document_root.active_document_id`；`readableScope` 实时计算授权文档集合 | 依赖 Outbox 触发索引；缺少 `content_hash` / `embedding_model` / `embedding_dim` / `milvus_sync_status` 补偿状态字段 | 去掉 Outbox 依赖；文档创建即 `index_status='PENDING'`，`upload` 提交后立即异步尝试同步并由 `VectorSyncCompensator` 兜底重试；同步写 `ai_knowledge_chunk` |
| `EvidenceAssembler.java` | 238 行，`cases/shoppingai/impl/` | 复验每条引用：`documentId ∈ allowedIds`、`documentVersion == version`、`chunkId == UUID5(docId:ordinal)`、`contentHash == sha256(chunkBody)`；内部文档屏蔽正文 | 核心安全与防幻觉不变量（**必须 100% 保留**）；`chunkId` 与 `contentHash` 规则需与 `ai_knowledge_chunk` 逐字节对齐 | 完整保留，校验口径与 `ai_knowledge_chunk` 一致 |
| `ai-service/app/retrieval.py` (`KnowledgeStore`) | 958 行 | 使用进程内 `sqlite3` 存 `docs` / `chunks`（含 JSON 格式 `embedding`）；`milvus` 模式下 Milvus 只存外部向量，仍依赖 SQLite 读切片正文做 BM25/RRF 与 snippet | **锁死单 Python 实例与本地持久卷**；SQLite JSON 反序列化向量开销大；Milvus 检索异常直接 `except` 退回 `BM25_DEGRADED` 而缺少配置化 `fail_fast` 与显式降级校验 | **彻底移除 SQLite**；切片文本与向量以 MySQL `ai_knowledge_chunk` 为唯一持久层，检索统一走 `VectorBackend` + 共用 BM25/RRF/RAG 管道 |
| `ai-service/app/sqlite_migration.py` | 66 行 | SQLite `docs` / `chunks` 建表与迁移脚本 | SQLite 移除后不再需要 | **删除文件**，并从 `compose.yml` / `config.py` / `.env.example` 移除 `AI_DB_PATH` 与 `ai-data` 卷 |
| `ai-service/app/milvus_rest.py` | 516 行 | Milvus REST v2 客户端（含熔断器、有界 JSON 读取、过滤表达式防注入） | 已具备生产级安全校验，需补充显式 HNSW/IVF 索引创建参数与元数据字段过滤支持 | **保留并增强**，与 `pymilvus` gRPC 共同服务 `MilvusVectorBackend` |
| `ai-service/app/engine.py` | 2096 行 | RAG 上下文构建、约束求解、LLM 解释与 GenUI 流式输出 | Exact 与 Milvus 模式共用同一入口 | 保持 RAG 上下文构建逻辑 100% 共用，仅透传 `vectorMeta` |

### 1.3 双 Redis 全调用链与完整键空间审计

当前拓扑运行两个独立 Redis 7.4 容器：`redis-security`（`6379`，`128mb`，AOF `everysec`，`noeviction`）与 `redis-cache`（`6380`，`64mb`，无持久化，`allkeys-lru`）。生产配置 `application-prod.yml:21` 强制 `campus.redis.require-separate-instances: true`，`ProductionSecurityGuard.java:116-120` 强制双密码。

| 键模式（前缀均为 `{ns}:`） | 现属实例 | 写入/读取位置 | 数据结构 | 当前 TTL | 抗驱逐等级 & 现状风险 | Wave 2 单 Redis 治理动作 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `{ns}:session:*` | `security` | `RedisSessionConfig.java:23` | Hash / Set | 30m 滑动 | **P0 不可驱逐**（丢失导致用户登出与 CSRF 失效） | 保留 30m 滑动 TTL；受 75% 水位缓存熔断 + `volatile-lfu` 保护 |
| `{ns}:rl:v1:{policy}:{p}:{s}:{hash}` | `security` | `RequestQuotaRepository.java:28` | Redisson RateLimiter | `max(600s, 2*s)` | **P0 不可驱逐**（防刷防爆破） | 保留；受水位熔断保护 |
| `{ns}:ai:admission:v1` | `security` | `AiResourceRepository.java:56` | PermitExpirableSemaphore | 无根 TTL（租约 180s） | **P0 不可驱逐**（控制 Python 并发准入） | 根键无 TTL -> `volatile-lfu` **永不驱逐**！ |
| `{ns}:lock:order-expiry-scan` | `security` | `OrderRepository.java:331` | Redisson RLock | Watchdog 30s | **P0 不可驱逐**（多实例调度互斥） | 保留；受水位熔断保护 |
| `{ns}:lock:product-vector-sync` | `security` | `AiResourceRepository.java:99` | Redisson RLock | Watchdog 30s | **P0 不可驱逐** | 复用/更名为 `{ns}:lock:vector-sync-compensator` |
| `{ns}:pickup:seq:{storeId}:{day}` | `security` | `RedisSecuritySupport.java:85` | AtomicLong | 36h | **P0 不可驱逐**（取餐叫号单调递增） | 保留 36h TTL + AOF 持久化 |
| `{ns}:pickup:pin:{merchantId}:{pinHash}` | `security` | `RedisSecuritySupport.java:122,140` | String + Lua `GET+DEL` | 订单 TTL | **P0 不可驱逐**（自提码原子防重） | 保留（底层仍由 MySQL 唯一索引兜底） |
| `{ns}:sec:pin:fail:{subject}` / `:lock:{subject}` | `security` | `RedisSecuritySupport.java:173,197,201` | AtomicLong / String | 300s / 180s | **P0 不可驱逐**（核销防爆破） | 保留 |
| `{ns}:sec:rl:viol:{ipHash}` / `:ban:ip:{ipHash}` | `security` | `RedisSecuritySupport.java:225,246,250` | AtomicLong / String | 60s / 300s | **P0 不可驱逐**（IP 惩戒封禁） | 保留 |
| `{ns}:sec:metric:{name}`（4 固定键） | `security` | `RedisSecuritySupport.java:329` | AtomicLong | **无 TTL** | **P1 低容量（< 1 KB）** | 保留固定 4 键无 TTL（不占内存且永不驱逐） |
| `{ns}:display:v1:product:{id}:{ver}` | `cache` | `CatalogRepository.java:31` -> `DisplayCache.java:26` | String JSON | 40s ±10% | **P2 可丢弃**；当前单条上限 1 MB 偏大 | 单条上限收紧至 **256 KB**；接入 **75% 内存水位写熔断** |
| `{ns}:display:v1:merchant:v2:{id}:{ver}` | `cache` | `MerchantRepository.java:39` -> `DisplayCache.java` | String JSON | 90s ±10% | **P2 可丢弃** | 单条上限 **256 KB**；接入 **75% 内存水位写熔断** |
| `{ns}:rank:hotwords` | `cache` | `RedisHotRankingSupport.java:120` | ZSET | **无 TTL（高风险）** | **P2 可丢弃；无界增长风险** | 写入管线增加 `ZREMRANGEBYRANK 0 -2001`（封顶 2,000）+ **90d TTL** |
| `{ns}:rank:hotwords:day:{day}` | `cache` | `RedisHotRankingSupport.java:122` | ZSET | 14d | **P2 可丢弃** | 增加单日封顶 2,000 + 保持 14d TTL |
| `{ns}:rank:sales:campus` / `:cat:{cat}` | `cache` | `RedisHotRankingSupport.java:292,301` | ZSET | **无 TTL（高风险）** | **P2 可丢弃；无界增长风险** | 增加 `ZREMRANGEBYRANK 0 -2001` + **90d TTL** |
| `{ns}:rank:sales:campus:day:{day}` | `cache` | `RedisHotRankingSupport.java:293` | ZSET | 14d | **P2 可丢弃** | 保持 14d TTL + 单日封顶 2,000 |
| `{ns}:rec:copurchase:{productId}` | `cache` | `RedisHotRankingSupport.java:310` | ZSET | **无 TTL（高风险）** | **P2 可丢弃；O(P×K) 内存膨胀主因** | 写入管线增加 `ZREMRANGEBYRANK 0 -65`（每品封顶 64）+ **30d TTL** |
| `{ns}:footprint:{userId}` | `cache` | `RedisHotRankingSupport.java:149` | ZSET（已限 30） | 30d | **P2 可丢弃** | 保持 30 条上限 + 30d TTL；接入水位熔断 |
| `{ns}:topic:rt` | `cache` | `RedisRealtimeBrokerSupport.java:159` | Pub/Sub | 无存储 | **P2 零存储开销** | 保留单实例复用 |
| `{ns}:coord:expiry-cursor` | `cache` | `CampusRedisHub.java:233,251` | String | 24h | **P2 可丢弃** | 保留 24h TTL |
| `{ns}:ai:emb:v1:{sha256}` | `cache`（Python） | `ai-service/app/provider.py:134` -> `redis_cache.py` | String JSON | **24h（内存占比最高）** | **P2 可丢弃；1024d JSON 约 12 KB/条，易挤占内存** | 改为 **base64 float32（~5.5 KB，减半）**，TTL 缩至 **2h（7200s）**，单条上限 **64 KB**，接入 **75% 内存水位写熔断** |

---

## 2. 双运行模式向量检索架构（`VECTOR_BACKEND=exact|milvus`）

### 2.1 简单配置驱动（零插件框架、零控制面）

Python 与 Java 仅通过一组平铺环境变量协调双模式，禁止引入 SPI 动态加载器、注册中心或数据库配置控制面：

| 环境变量 | 适用端 | 允许值 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- | :--- |
| `VECTOR_BACKEND` | Python & Java | `exact` \| `milvus` | `exact` | 全局向量检索后端选择；废弃旧 `KNOWLEDGE_VECTOR_BACKEND`（过渡期若未设 `VECTOR_BACKEND` 可回落读取并打 deprecation 警告） |
| `VECTOR_MILVUS_FAILURE_POLICY` | Python | `fail_fast` \| `fallback_to_exact` | `fail_fast` | 仅 `VECTOR_BACKEND=milvus` 生效；控制 Milvus 不可用时的显式行为 |
| `EXACT_MAX_MEMORY_MB` | Python | `32` .. `8192` | `512` | Exact 内存矩阵（商品+知识）硬内存上限；`fallback_to_exact` 切换前强制预估校验 |
| `EXACT_DELTA_POLL_SECONDS` | Python | `1` .. `60` | `3` | 无状态 Python 副本从 MySQL 只读拉取增量变更的周期（秒） |
| `MILVUS_URI` / `MILVUS_TOKEN` | Python | URL / Token | `""` | `VECTOR_BACKEND=milvus` 时必填；`VECTOR_BACKEND=exact` 时可完全为空（零依赖） |
| `MILVUS_INDEX_TYPE` | Python | `HNSW` \| `IVF_FLAT` | `HNSW` | Milvus 集合索引类型（HNSW 默认 `M=16, efConstruction=200, ef=64`；IVF_FLAT 默认 `nlist=1024, nprobe=16`） |
| `MILVUS_PRODUCT_COLLECTION` | Python | `[a-zA-Z0-9_-]{1,48}` | `campus_products` | 商品集合基础前缀；实际物理集合按模型与维度版本化：`<prefix>__<model8>_<dim>d` |
| `MILVUS_KNOWLEDGE_COLLECTION` | Python | `[a-zA-Z0-9_-]{1,48}` | `campus_knowledge` | 知识集合基础前缀；物理集合同理版本化，且严禁与商品集合同名 |
| `AI_MYSQL_RO_HOST` / `PORT` / `DB` / `USER` / `PASSWORD` / `SSL_MODE` | Python | 只读 MySQL 参数 | 见 `.env.example` | 仅授予 3 张 AI 投影表 `SELECT` 权限；生产强制 `SSL_MODE=VERIFY_IDENTITY`；单测/离线基准支持注入 `MemoryVectorSource` 绕过 MySQL |
| `VECTOR_SYNC_ENABLED` | Java | `true` \| `false` | `true` | 替代旧 `AI_PRODUCT_VECTOR_SYNC_ENABLED`；开启轻量 `VectorSyncCompensator` |
| `VECTOR_SYNC_POLL_MS` | Java | `1000` .. `60000` | `5000` | 定时补偿轮询周期 |

### 2.2 Exact 与 Milvus 6 大严格共用不变量矩阵

| 共用项 | Exact 模式实现 | Milvus 模式实现 | 一致性保证 |
| :--- | :--- | :--- | :--- |
| **1. 权威事实源** | MySQL `ai_product_vector` / `ai_knowledge_chunk` | MySQL `ai_product_vector` / `ai_knowledge_chunk`（Milvus 为派生索引） | 写操作 100% 由 Java 先写 MySQL；任意时刻可从 MySQL 全量重建 Milvus |
| **2. Embedding 模型与维度** | 共用 `Provider.embed()`（`EMBEDDING_MODEL` + `EMBEDDING_DIMENSIONS`） | 完全相同的 `Provider.embed()` 与 `model_tag` | 向量在落库前统一执行 L2 归一化（`float32`），两种模式使用同一份已生成向量 |
| **3. 检索请求/响应契约** | 第 4 章统一 JSON 契约 | 完全相同的 JSON 契约 | 仅 `vectorMeta.configuredBackend` / `effectiveBackend` / `indexType` 反映实际后端 |
| **4. 状态、权限与属性过滤** | 内存矩阵按 `is_active=1`、`merchant_id`、`category_code`、`attributes`、`allowedDocumentIds` 过滤 | Milvus 原生标量 `filter` 表达式执行等价过滤 | 统一由 `VectorFilterSpec` 编译为 Exact 布尔掩码与 Milvus 过滤表达式；且商品/引用最终均经 Java/MySQL 实时复验 |
| **5. RAG 上下文构建** | 共用 `KnowledgeStore` BM25 + RRF(k=60) + 多文档阻尼 + `engine.py` 上下文装配 | 共用完全相同的 BM25 + RRF(k=60) + 多文档阻尼 + `engine.py` 上下文装配 | 两种模式仅在 dense 召回器处分叉，上游切片与下游排序/Prompt 100% 共享 |
| **6. 评估数据集与指标** | `ai-service/evaluation/vector_bench/` 统一 Runner | 同一 Runner 与 11 类指标计算器 | Exact 同时作为 ANN Recall@K 的精确近邻真值基准 |

### 2.3 Exact 模式运行架构（零 SQLite、零 Milvus、多副本无状态）

1. **二进制向量编码规范**：
   - 所有写入 `ai_product_vector.vector_blob` 与 `ai_knowledge_chunk.vector_blob` 的向量均为 **IEEE-754 little-endian `float32`**（`<f4`），并在写入前完成 L2 单位化（`v_unit = v / ||v||_2`），同时记录原始范数 `vector_norm > 0`。
   - 维度校验：`len(vector_blob) == embedding_dim * 4`。
   - 由于向量已单位化，余弦相似度严格等于矩阵内积：`sim(q, V) = V @ q_unit`（使用 `numpy` BLAS `float32` `dot` / `argpartition` 精确 Top-K，10 万 × 1024 维单次查询内存 ~400 MB、耗时约 15–35 ms，1 千～1 万条为亚毫秒～3 ms）。
2. **冷启动与增量同步（无状态多副本）**：
   - 启动时 `ExactVectorBackend` 通过 `campus_ai_ro`（`SET SESSION TRANSACTION READ ONLY`）流式分页（`SSCursor`）加载 `is_active = 1 AND embedding_model = :active_model AND embedding_dim = :active_dim AND sync_status IN ('EMBEDDED','SYNCED')` 的活跃记录，同时记录水位 `(max_updated_at, max_id)`。
   - 后台守护线程每 `EXACT_DELTA_POLL_SECONDS`（默认 3s）以 **2 秒安全回看窗口**拉取 `updated_at >= last_watermark - 2s` 的增量行（含 `is_active = 0` 下架/删除行），按 `source_version` 幂等合并（仅当 `row.source_version >= cached.source_version` 覆盖或剔除），并通过读写快照切换（Copy-On-Write / RLock）保证读请求无锁撕裂。
   - 同时支持 Java 写后即时推送 `POST /v1/vectors/products/invalidate`（将下架/删除商品从内存索引立即移除，无需等待 3s 轮询）。
   - 内部知识切片（`external_allowed = 0`，`embedding_model = 'local-char-ngram-v1'`）同样存储于 MySQL `ai_knowledge_chunk`，在内存 Exact 索引中按 `embedding_model` 分桶隔离，物理零外发。

### 2.4 Milvus 模式运行架构（原生 HNSW/IVF + 元数据过滤）

1. **版本化 Collection Schema（防止模型/维度变更混维污染）**：
   - 集合命名：`<base_collection>__<sha256(model_tag)[:8]>_<dim>d`（例：`campus_products__a1b2c3d4_1024d`、`campus_knowledge__a1b2c3d4_1024d`）。
   - **商品集合标量字段**：`id` (VarChar 64, PK)、`vector` (FloatVector, dim, `COSINE`)、`merchant_id` (VarChar 64)、`category_code` (VarChar 32)、`is_active` (Bool)、`source_version` (Int64)、`model` (VarChar 128)、`min_price_cent` (Int64)、`tags_json` (VarChar 2048，供统一属性过滤或 `Array<VarChar>` 过滤)。
   - **知识集合标量字段**：`id` (VarChar 64, PK = `chunk_id`)、`vector` (FloatVector, dim, `COSINE`)、`document_id` (VarChar 64)、`base_id` (VarChar 64)、`document_version` (Int64)、`ordinal` (Int32)、`model` (VarChar 128)。
2. **索引配置**：
   - `HNSW`（默认）：`metric_type="COSINE"`, `params={"M": 16, "efConstruction": 200}`，检索 `search_params={"ef": 64}`（支持基准测试按参数覆盖）。
   - `IVF_FLAT`（对照实验可选）：`metric_type="COSINE"`, `params={"nlist": 1024}`，检索 `search_params={"nprobe": 16}`。
3. **Milvus 模式下的知识混合检索**：
   - Dense 路走 Milvus 原生过滤检索（`document_id in [...] and model == "..."`）；
   - Sparse BM25 路与引用 snippet 文本读取 Python 内存缓存的 MySQL `ai_knowledge_chunk` 只读投影（**彻底告别 SQLite**），再进入与 Exact 100% 相同的 RRF(k=60) + 多文档阻尼 + `engine.py` 上下文装配流程。

### 2.5 显式降级与故障透明化决策树

```mermaid
flowchart TD
    Req["检索请求 (/v1/products/search 或 /v1/query)"] --> Cfg{"VECTOR_BACKEND?"}
    Cfg -->|exact| ExactRun["ExactVectorBackend 内存精确余弦检索"]
    ExactRun --> ExactOk{"MySQL投影与维度完整?"}
    ExactOk -->|是| OutExact["返回结果: configured=exact, effective=exact, degraded=false"]
    ExactOk -->|否/加载异常| Fail503A["显式 HTTP 503 (EXACT_INDEX_UNAVAILABLE) 绝不静默返回空列表"]

    Cfg -->|milvus| MilvusRun["MilvusVectorBackend 原生向量检索"]
    MilvusRun --> MilvusOk{"Milvus 调用成功?"}
    MilvusOk -->|是| OutMilvus["返回结果: configured=milvus, effective=milvus, degraded=false"]
    MilvusOk -->|否: 超时/断连/熔断/集合缺失| Policy{"VECTOR_MILVUS_FAILURE_POLICY?"}
    Policy -->|fail_fast 默认| Fail503B["显式 HTTP 503 (MILVUS_UNAVAILABLE) + 指标/告警日志"]
    Policy -->|fallback_to_exact| Validate["前置强校验: 1.MySQL向量完整率=100%且非空 2.embedding_model与dim严格一致 3.Exact内存预估<=EXACT_MAX_MEMORY_MB 4.过滤语义完全支持"]
    Validate -->|任一校验不通过| Fail503C["拒绝伪降级 -> 显式 HTTP 503 (FALLBACK_PRECHECK_FAILED: reason)"]
    Validate -->|全部通过| FallbackExec["执行 Exact 精确余弦检索"]
    FallbackExec --> OutDegraded["返回结果: configured=milvus, effective=exact, degraded=true, degradeReason=MILVUS_UNAVAILABLE + WARN日志 + Prometheus counter++"]
```

**强制可观测性要求**：
- Prometheus 新增指标：
  - `campus_vector_search_total{scope="product|knowledge", configured_backend="exact|milvus", effective_backend="exact|milvus", degraded="true|false", status="ok|error"}`
  - `campus_vector_fallback_total{scope, reason}`（`reason ∈ {MILVUS_UNAVAILABLE, MILVUS_CIRCUIT_OPEN, MILVUS_TIMEOUT, FALLBACK_PRECHECK_FAILED}`）
  - `campus_vector_sync_backlog{scope, sync_status}`（按 `PENDING`/`EMBEDDED`/`FAILED`/`PENDING_DELETE` 实时暴露，严禁把未同步状态算入 `SYNCED`）
- 上游 Java `CandidateResolver` 收到 HTTP 503 时，不得静默当作“语义召回 0 命中”，必须在日志、指标及 `ChatResult` 诊断上下文中显式记录 `semanticDegraded=true` 与 `degradeReason`，再由词面召回兜底保障主购物流程可用。

---

## 3. 目标 MySQL 表结构 DDL 与正向迁移设计

> 遵循仓库迁移不可变规则：不修改任何历史迁移文件（`V20261028_01` ～ `V20261211_01`），新增正向迁移文件并运行 `python scripts/schema_contract.py` 同步更新 `schema.sql` 与 `database-manifest.json`。

### 3.1 新建迁移 `V20261216_01__wave2_vector_tables_and_sync_state.sql`

```sql
-- Wave 2: 权威向量投影与轻量版本补偿状态表（替代 async_outbox_task、ai_sync_checkpoint 与 Python SQLite）

CREATE TABLE IF NOT EXISTS ai_vector_index_meta (
    index_scope VARCHAR(32) PRIMARY KEY,
    active_model VARCHAR(128) NOT NULL DEFAULT '',
    active_dim INT NOT NULL DEFAULT 0,
    milvus_collection VARCHAR(64) NOT NULL DEFAULT '',
    rebuild_status VARCHAR(24) NOT NULL DEFAULT 'IDLE',
    rebuild_generation BIGINT NOT NULL DEFAULT 1,
    rebuild_started_at DATETIME(3) NULL,
    rebuild_completed_at DATETIME(3) NULL,
    updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    CONSTRAINT chk_vec_meta_scope CHECK (index_scope IN ('PRODUCT', 'KNOWLEDGE')),
    CONSTRAINT chk_vec_meta_rebuild CHECK (rebuild_status IN ('IDLE', 'REBUILDING', 'FAILED')),
    CONSTRAINT chk_vec_meta_dim CHECK (active_dim >= 0 AND active_dim <= 8192)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

INSERT IGNORE INTO ai_vector_index_meta(index_scope, active_model, active_dim, milvus_collection, rebuild_status, rebuild_generation)
VALUES
    ('PRODUCT', '', 0, '', 'IDLE', 1),
    ('KNOWLEDGE', '', 0, '', 'IDLE', 1);

CREATE TABLE IF NOT EXISTS ai_product_vector (
    product_id VARCHAR(36) PRIMARY KEY,
    merchant_id VARCHAR(36) NOT NULL,
    category_code VARCHAR(32) NOT NULL DEFAULT '',
    is_active TINYINT(1) NOT NULL DEFAULT 1,
    source_version BIGINT NOT NULL DEFAULT 1,
    synced_version BIGINT NOT NULL DEFAULT 0,
    milvus_synced_version BIGINT NOT NULL DEFAULT 0,
    content_hash CHAR(64) NOT NULL DEFAULT '',
    vector_content_hash CHAR(64) NOT NULL DEFAULT '',
    index_text VARCHAR(2000) NOT NULL DEFAULT '',
    filter_meta_json JSON NULL,
    embedding_model VARCHAR(128) NOT NULL DEFAULT '',
    embedding_dim INT NOT NULL DEFAULT 0,
    vector_blob MEDIUMBLOB NULL,
    vector_norm DOUBLE NOT NULL DEFAULT 0,
    sync_status VARCHAR(24) NOT NULL DEFAULT 'PENDING',
    lease_token VARCHAR(36) NULL,
    lease_expires_at DATETIME(3) NULL,
    retry_count INT NOT NULL DEFAULT 0,
    next_retry_at DATETIME(3) NULL,
    last_error_code VARCHAR(64) NOT NULL DEFAULT '',
    last_synced_at DATETIME(3) NULL,
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    KEY ix_prod_vec_comp (sync_status, next_retry_at, product_id),
    KEY ix_prod_vec_lease (sync_status, lease_expires_at, product_id),
    KEY ix_prod_vec_active_model (is_active, embedding_model, embedding_dim, product_id),
    KEY ix_prod_vec_delta (updated_at, product_id),
    KEY ix_prod_vec_merchant (merchant_id, is_active),
    CONSTRAINT chk_prod_vec_status CHECK (sync_status IN ('PENDING', 'EMBEDDED', 'SYNCED', 'FAILED', 'PENDING_DELETE', 'DELETED')),
    CONSTRAINT chk_prod_vec_ver CHECK (source_version >= 1 AND synced_version >= 0 AND milvus_synced_version >= 0),
    CONSTRAINT chk_prod_vec_retry CHECK (retry_count >= 0),
    CONSTRAINT chk_prod_vec_dim CHECK (embedding_dim >= 0 AND embedding_dim <= 8192)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS ai_knowledge_chunk (
    chunk_id VARCHAR(64) PRIMARY KEY,
    document_id VARCHAR(36) NOT NULL,
    root_id VARCHAR(36) NOT NULL,
    base_id VARCHAR(36) NOT NULL,
    merchant_id VARCHAR(36) NULL,
    visibility VARCHAR(32) NOT NULL,
    document_version INT NOT NULL,
    source_version BIGINT NOT NULL DEFAULT 1,
    ordinal INT NOT NULL,
    title VARCHAR(120) NOT NULL,
    body TEXT NOT NULL,
    content_hash CHAR(64) NOT NULL,
    external_allowed TINYINT(1) NOT NULL DEFAULT 0,
    is_active TINYINT(1) NOT NULL DEFAULT 1,
    embedding_model VARCHAR(128) NOT NULL DEFAULT '',
    embedding_dim INT NOT NULL DEFAULT 0,
    vector_blob MEDIUMBLOB NOT NULL,
    vector_norm DOUBLE NOT NULL DEFAULT 0,
    sync_status VARCHAR(24) NOT NULL DEFAULT 'PENDING',
    retry_count INT NOT NULL DEFAULT 0,
    next_retry_at DATETIME(3) NULL,
    last_error_code VARCHAR(64) NOT NULL DEFAULT '',
    last_synced_at DATETIME(3) NULL,
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    UNIQUE KEY uk_kb_chunk_doc_ord (document_id, ordinal),
    KEY ix_kb_chunk_doc_active (document_id, is_active, ordinal),
    KEY ix_kb_chunk_base_vis (base_id, visibility, is_active),
    KEY ix_kb_chunk_model_dim (external_allowed, is_active, embedding_model, embedding_dim),
    KEY ix_kb_chunk_comp (sync_status, next_retry_at, chunk_id),
    KEY ix_kb_chunk_delta (updated_at, chunk_id),
    CONSTRAINT chk_kb_chunk_status CHECK (sync_status IN ('PENDING', 'EMBEDDED', 'SYNCED', 'FAILED', 'DELETED')),
    CONSTRAINT chk_kb_chunk_ord CHECK (ordinal >= 0),
    CONSTRAINT chk_kb_chunk_dim CHECK (embedding_dim >= 1 AND embedding_dim <= 8192)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

ALTER TABLE ai_document
    ADD COLUMN content_hash CHAR(64) NOT NULL DEFAULT '' AFTER content,
    ADD COLUMN embedding_model VARCHAR(128) NOT NULL DEFAULT '' AFTER content_hash,
    ADD COLUMN embedding_dim INT NOT NULL DEFAULT 0 AFTER embedding_model,
    ADD COLUMN milvus_sync_status VARCHAR(24) NOT NULL DEFAULT 'NOT_REQUIRED' AFTER embedding_dim,
    ADD COLUMN retry_count INT NOT NULL DEFAULT 0 AFTER milvus_sync_status,
    ADD COLUMN next_retry_at DATETIME(3) NULL AFTER retry_count,
    ADD COLUMN last_error_code VARCHAR(64) NOT NULL DEFAULT '' AFTER next_retry_at,
    ADD COLUMN last_synced_at DATETIME(3) NULL AFTER last_error_code,
    ADD COLUMN updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) AFTER last_synced_at,
    ADD KEY ix_document_comp (index_status, next_retry_at, id),
    ADD KEY ix_document_milvus_comp (milvus_sync_status, next_retry_at, id);
```

### 3.2 清理迁移 `V20261216_02__drop_legacy_outbox_and_checkpoint.sql`

> **执行门禁**：仅在 `VectorSyncCompensator` 与双模式新链路全量回归通过后执行（同一 Wave 2 提交中，作为第 2 份有序迁移纳入 `schema.sql` 基线，老库升级时确保第 1 步先完成回填与校验再执行本迁移）。

```sql
DROP TABLE IF EXISTS async_outbox_task;
DROP TABLE IF EXISTS ai_sync_checkpoint;
```

### 3.3 MySQL 只读账号最小权限授权（Python 无状态读投影专用）

```sql
-- 严格禁止授予任何 INSERT/UPDATE/DELETE/DDL 或交易表 SELECT 权限
CREATE USER IF NOT EXISTS 'campus_ai_ro'@'%' IDENTIFIED BY '${AI_MYSQL_RO_PASSWORD}';
REVOKE ALL PRIVILEGES, GRANT OPTION FROM 'campus_ai_ro'@'%';
GRANT SELECT ON campus_shopping.ai_product_vector TO 'campus_ai_ro'@'%';
GRANT SELECT ON campus_shopping.ai_knowledge_chunk TO 'campus_ai_ro'@'%';
GRANT SELECT ON campus_shopping.ai_vector_index_meta TO 'campus_ai_ro'@'%';
FLUSH PRIVILEGES;
```

Python 建立连接时额外在连接初始化钩子执行 `SET SESSION TRANSACTION READ ONLY`，构成数据库权限 + 会话只读双保险。

---

## 4. Java ↔ Python 精确 HTTP JSON 契约（双模式统一）

### 4.1 公共请求头与安全规范

- 鉴权头：`X-AI-Service-Key: <>=24位共享密钥>`（常量时间比对）
- 追踪头：`X-Request-Id: <UUID>`、`X-AI-Deadline-Ms: <整数毫秒>`
- 字段命名：严格 `camelCase`，Pydantic 使用 `ConfigDict(extra="forbid")`（新可选字段由双方同步冻结）
- 安全约束：请求与响应严禁出现数据库连接串、Redis 密码、API Key 或下游原始错误栈

### 4.2 统一降级与运行态元数据对象 `VectorMeta`

所有检索类响应均包含同一结构的 `vectorMeta`（供日志、监控、前端诊断及评测共用）：

```json
{
  "configuredBackend": "milvus",
  "effectiveBackend": "exact",
  "indexType": "EXACT_COSINE",
  "embeddingModel": "text-embedding-3-small@1024d",
  "embeddingDim": 1024,
  "degraded": true,
  "degradeReason": "MILVUS_UNAVAILABLE",
  "fallbackValidated": true,
  "vectorCountScanned": 240,
  "latencyMs": 14
}
```

| 字段 | 类型 | 合法枚举 / 规则 |
| :--- | :--- | :--- |
| `configuredBackend` | string | `"exact"` \| `"milvus"` |
| `effectiveBackend` | string | `"exact"` \| `"milvus"` \| `"bm25_only"` |
| `indexType` | string | `"EXACT_COSINE"` \| `"MILVUS_HNSW"` \| `"MILVUS_IVF_FLAT"` \| `"LOCAL_CHAR_NGRAM"` \| `"NONE"` |
| `embeddingModel` | string | 当前生效模型标签，如 `"text-embedding-3-small@1024d"` 或 `"local-char-ngram-v1"` |
| `embeddingDim` | int | 实际向量维度（`>= 1`） |
| `degraded` | boolean | 只要 `effectiveBackend != configuredBackend` 或触发任何异常降级，必须为 `true` |
| `degradeReason` | string \| null | `null`（正常）\| `"MILVUS_UNAVAILABLE"` \| `"MILVUS_TIMEOUT"` \| `"MILVUS_CIRCUIT_OPEN"` \| `"EMBEDDING_UNAVAILABLE"` \| `"FALLBACK_PRECHECK_FAILED"` |
| `fallbackValidated` | boolean | 仅当 `degraded=true` 且经完整性/模型维度/内存上限校验通过后为 `true` |

### 4.3 运行态探针与模型漂移检测

#### `GET /v1/vectors/runtime`
Java 补偿器启动及周期心跳调用，用于自动检测 Scenario 7（模型/维度漂移）：

```json
{
  "configuredBackend": "exact",
  "failurePolicy": "fail_fast",
  "embeddingConfigured": true,
  "embeddingModel": "text-embedding-3-small@1024d",
  "embeddingDim": 1024,
  "productCollection": "campus_products__a1b2c3d4_1024d",
  "knowledgeCollection": "campus_knowledge__a1b2c3d4_1024d",
  "exactMaxMemoryMb": 512,
  "exactProductCount": 240,
  "exactKnowledgeChunkCount": 118,
  "milvusHealthy": null
}
```

`GET /health` 与 `GET /ready` 同步移除 `"LOCAL_SQLITE"` 枚举，改为 `"vectorBackend": "exact|milvus"`、`"storage": "MYSQL_RO|MEMORY"`、`"milvusStatus": "DISABLED|UP|DEGRADED|UNVERIFIED"`。

### 4.4 无状态向量计算与索引同步接口（Python 不写 MySQL）

#### 1) `POST /v1/vectors/embed`（商品/通用文本批量向量化）
- Request:
```json
{
  "inputType": "passage",
  "items": [
    {
      "id": "prod-001",
      "sourceVersion": 3,
      "contentHash": "sha256hex...",
      "text": "商品 冰红茶 类目 drink 规格 500ml 无糖 冰镇柠檬红茶"
    }
  ]
}
```
- Response (`200 OK`):
```json
{
  "embeddingModel": "text-embedding-3-small@1024d",
  "embeddingDim": 1024,
  "encoding": "float32_le_l2norm_base64",
  "vectors": [
    {
      "id": "prod-001",
      "sourceVersion": 3,
      "contentHash": "sha256hex...",
      "vectorBase64": "...",
      "vectorNorm": 1.0002
    }
  ]
}
```
- Error: Embedding API 超时/429/5xx 返回 `503 Service Unavailable`，body 含 `{"errorCode": "EMBEDDING_TIMEOUT"|"EMBEDDING_RATE_LIMITED"|"EMBEDDING_UPSTREAM_ERROR", "retryable": true}`（不含下游原文）。

#### 2) `POST /v1/vectors/knowledge/chunk-embed`（知识文档切片 + 向量化）
- Request:
```json
{
  "documentId": "doc-001",
  "documentVersion": 2,
  "title": "自提点取餐规则",
  "content": "营业时间 08:00-22:00...",
  "externalAllowed": true
}
```
- Response (`200 OK`):
```json
{
  "documentId": "doc-001",
  "documentVersion": 2,
  "embeddingModel": "text-embedding-3-small@1024d",
  "embeddingDim": 1024,
  "encoding": "float32_le_l2norm_base64",
  "chunks": [
    {
      "chunkId": "uuid5(doc-001:0)",
      "ordinal": 0,
      "title": "自提点取餐规则",
      "body": "营业时间 08:00-22:00...",
      "contentHash": "sha256(body)",
      "vectorBase64": "...",
      "vectorNorm": 0.9987
    }
  ]
}
```
> 当 `externalAllowed=false` 时，Python **强制使用本地 `local-char-ngram-v1` 向量**，物理零调用外部 Embedding API。

#### 3) `POST /v1/vectors/products/upsert`（将 MySQL 已持久化向量同步至 Milvus / 通知 Exact 缓存热刷新）
- Request（携带已计算好的 `vectorBase64`，**无需重调 Embedding API**）:
```json
{
  "embeddingModel": "text-embedding-3-small@1024d",
  "embeddingDim": 1024,
  "items": [
    {
      "productId": "prod-001",
      "merchantId": "mer-01",
      "categoryCode": "drink",
      "isActive": true,
      "sourceVersion": 3,
      "contentHash": "sha256hex...",
      "filterMeta": { "minPriceCent": 350, "attributes": { "sugar": "0糖" } },
      "vectorBase64": "..."
    }
  ]
}
```
- Response (`200 OK`): `{"upserted": 1, "skippedStale": 0, "backend": "milvus", "collection": "campus_products__a1b2c3d4_1024d"}`
- 在 Milvus 写入前检查维度与集合版本；Milvus 不可用时返回 `503` + `{"errorCode": "MILVUS_UNAVAILABLE", "retryable": true}`。

#### 4) `POST /v1/vectors/products/delete` & `POST /v1/vectors/products/invalidate`
- Request: `{"items": [{"productId": "prod-001", "sourceVersion": 4}]}`（兼容旧 `{"productIds": ["prod-001"]}`）
- 行为：
  - `invalidate`：Exact 内存矩阵立即剔除对应 `productId`（仅当 `sourceVersion >= cached.sourceVersion`）；Milvus 模式下同时尝试删除 Milvus 文档。
  - `delete`：供补偿器确认删除 Milvus 中对应 ID，返回 `{"deleted": 1, "backend": "milvus"}`；Milvus 不可用返回 `503`。

#### 5) `POST /v1/vectors/knowledge/upsert` & `POST /v1/vectors/knowledge/delete`
- `upsert`：仅接收 `externalAllowed=true` 的切片向量批量写入 Milvus `campus_knowledge__*`（若发现 `externalAllowed=false` 直接返回 `400` 拒绝外发）。
- `delete`：`{"documentId": "doc-001"}`，删除 Milvus 对应 `document_id` 全部切片并使内存缓存失效。

### 4.5 双模式统一检索契约

#### 1) `POST /v1/products/search`
- Request（Exact 与 Milvus 100% 相同）:
```json
{
  "query": "无糖提神饮料",
  "limit": 80,
  "filters": {
    "merchantIds": [],
    "categoryCodes": ["drink"],
    "attributes": { "sugar": "0糖" },
    "maxPriceCent": 1000
  }
}
```
- Response (`200 OK`):
```json
{
  "productIds": ["prod-001", "prod-019"],
  "productRanks": { "prod-001": 1, "prod-019": 2 },
  "scores": { "prod-001": 0.8721, "prod-019": 0.8104 },
  "mode": "EXACT",
  "vectorMeta": {
    "configuredBackend": "exact",
    "effectiveBackend": "exact",
    "indexType": "EXACT_COSINE",
    "embeddingModel": "text-embedding-3-small@1024d",
    "embeddingDim": 1024,
    "degraded": false,
    "degradeReason": null,
    "fallbackValidated": false,
    "vectorCountScanned": 240,
    "latencyMs": 3
  }
}
```
> `mode` 扩展合法枚举：`"EXACT"` \| `"MILVUS"` \| `"MILVUS_FALLBACK_EXACT"`（彻底废止用 `"DISABLED"` + 空列表掩盖配置的做法；无 Embedding 密钥时 Exact 明确使用本地字符向量或显式报错，绝不静默假装成功）。

#### 2) `POST /v1/query` & `POST /v1/query/stream`
- Request：保持现有 `QueryRequest` 全字段兼容（Java 仍传 `allowedDocumentIds`、`externalDocumentIds`、`offers` 等）。
- Response：在现有 `Answer`（与 SSE `done` 事件）中追加可选非空字段 `vectorMeta`（同 4.2 结构），用于完整记录知识库检索实际执行的后端与是否降级。

---

## 5. 7 大一致性场景的状态流转与防旧覆盖证明

### 5.1 统一状态机与三阶段零长锁补偿协议

```mermaid
stateDiagram-v2
    [*] --> PENDING : 业务事务新建/修改商品(source_version+1)
    PENDING --> EMBEDDED : Embedding成功且MySQL乐观锁CAS写入vector_blob
    EMBEDDED --> SYNCED : Exact模式直接完成 / Milvus模式Upsert成功
    PENDING --> FAILED : Embedding失败(retry_count+1, 指数退避next_retry_at)
    EMBEDDED --> FAILED : Milvus Upsert失败(保留vector_blob, 仅重试Milvus!)
    FAILED --> PENDING : next_retry_at到期且vector_content_hash!=content_hash
    FAILED --> EMBEDDED : next_retry_at到期且vector_blob已就绪(仅重推Milvus)
    SYNCED --> PENDING : 业务修改商品/SKU/属性(source_version+1) 或 模型/维度漂移重置
    PENDING --> PENDING_DELETE : 商品下架/停业/删除(同事务is_active=0, source_version+1)
    EMBEDDED --> PENDING_DELETE : 商品下架/停业/删除
    SYNCED --> PENDING_DELETE : 商品下架/停业/删除
    FAILED --> PENDING_DELETE : 商品下架/停业/删除
    PENDING_DELETE --> DELETED : Exact即时驱逐完成 / Milvus Delete确认成功
    DELETED --> PENDING : 商品重新上架(is_active=1, source_version+1)
```

**`VectorSyncCompensator` 三阶段零长锁执行协议（替代 545 行 `ProductVectorSyncJob` + Outbox）**：
- **Phase 1（短事务 `REQUIRES_NEW`，< 10 ms）**：
  - 按 `sync_status IN ('PENDING','EMBEDDED','FAILED','PENDING_DELETE') AND (next_retry_at IS NULL OR next_retry_at <= NOW(3)) AND (lease_expires_at IS NULL OR lease_expires_at <= NOW(3))` 使用 `SELECT ... LIMIT 32 FOR UPDATE SKIP LOCKED` 领取批次，签发 `lease_token = UUID`、`lease_expires_at = NOW(3) + 120s`，立即提交释放行锁。
- **Phase 2（`Propagation.NEVER`，零 DB 连接与锁占用）**：
  - `PENDING`（或 `FAILED` 且向量未就绪）：调用 Python `/v1/vectors/embed`；
  - `EMBEDDED`（或 `FAILED` 且 `vector_content_hash == content_hash` 且模型/维度匹配）：跳过 Embedding API，直接读取已有 `vector_blob` 调用 Python `/v1/vectors/products/upsert`（仅 Milvus 模式）；
  - `PENDING_DELETE`：Milvus 模式调用 `/v1/vectors/products/delete`，Exact 模式调用 `/v1/vectors/products/invalidate`。
- **Phase 3（短事务 `REQUIRES_NEW` + 严格版本乐观锁 CAS）**：
  - 写入向量时必须带版本条件：
    ```sql
    UPDATE ai_product_vector
    SET embedding_model = #{model}, embedding_dim = #{dim},
        vector_blob = #{blob}, vector_norm = #{norm},
        vector_content_hash = #{contentHash}, synced_version = #{sourceVersion},
        milvus_synced_version = CASE WHEN #{milvusDone} THEN #{sourceVersion} ELSE milvus_synced_version END,
        sync_status = #{targetStatus}, -- 'SYNCED' or 'EMBEDDED'
        lease_token = NULL, lease_expires_at = NULL,
        retry_count = 0, next_retry_at = NULL, last_error_code = '',
        last_synced_at = NOW(3), updated_at = NOW(3)
    WHERE product_id = #{productId}
      AND source_version = #{sourceVersion}
      AND content_hash = #{contentHash}
      AND lease_token = #{leaseToken}
    ```
  - 失败时按指数退避更新（`delay = min(300s, 5s * 2^(retry_count))`，加 `±15%` 抖动，永不覆盖已推进的新 `source_version`）：
    ```sql
    UPDATE ai_product_vector
    SET sync_status = 'FAILED', retry_count = retry_count + 1,
        next_retry_at = TIMESTAMPADD(SECOND, #{backoffSec}, NOW(3)),
        last_error_code = #{errorCode}, lease_token = NULL, lease_expires_at = NULL,
        updated_at = NOW(3)
    WHERE product_id = #{productId}
      AND source_version = #{sourceVersion}
      AND lease_token = #{leaseToken}
    ```
  - 超过告警阈值（如 `retry_count >= 8`）后仍保留 `FAILED` 状态并以慢周期（300s）继续探测恢复，同时在平台治理告警中暴露 `VECTOR_SYNC_FAILURES`，**绝不伪装成 `SYNCED` 或静默丢弃**。

### 5.2 全部 7 大一致性场景逐条证明

| 场景 | 触发路径 | 状态流转与关键机制 | 一致性正确性证明 |
| :--- | :--- | :--- | :--- |
| **1. 商品新增后的向量生成与索引写入** | `CatalogCaseImpl.createProduct`（发布态或随后 `setProductPublished(true)`） | 与 `cat_product` 写入在同一 MySQL 本地事务内 `INSERT INTO ai_product_vector(..., source_version=1, is_active=1, content_hash=H1, sync_status='PENDING')`；事务提交后异步触发补偿器（或 5s 内轮询领取）-> `/v1/vectors/embed` -> CAS 写 `vector_blob` -> Exact 置 `SYNCED` / Milvus 推 `/v1/vectors/products/upsert` 后置 `SYNCED`。 | 业务事务提交与 `PENDING` 记录原子共生死（无双写丢失）；即使提交后进程立即崩溃，`PENDING` 行持久在 MySQL 中，重启后必然被补偿器完成同步。 |
| **2. 商品名称、描述、规格或结构化属性修改后的向量更新** | `CatalogCaseImpl.editProduct` / `addSkuToProduct` / `changeSkuStatus` / 后续结构化属性更新 | 同事务重算规范 `index_text` 与 `content_hash = H2`，执行 `UPDATE ai_product_vector SET source_version = source_version + 1, content_hash = H2, index_text = ..., filter_meta_json = ..., sync_status = IF(vector_content_hash = H2 AND embedding_model = ... , 'EMBEDDED', 'PENDING'), retry_count = 0, next_retry_at = NOW(3)`。若纯价格/非语义字段变更导致 `content_hash` 未变，跳过 Embedding 仅更新元数据。 | `source_version` 单调递增 + `content_hash` 精确识别语义变更；新旧向量不会混淆，且未变文本自动免除无效 Embedding 计费。 |
| **3. 商品下架、停业、删除后的检索结果立即失效** | `setProductPublished(false)`、`forceUnpublishProduct`、商户停业 `suspendMerchant`、物理/逻辑删除 | **三重即时失效防线**：(1) 同一业务事务原子置 `ai_product_vector.is_active = 0, source_version = source_version + 1, sync_status = 'PENDING_DELETE'`；(2) `AFTER_COMMIT` 立即 best-effort 调用 `/v1/vectors/products/invalidate` 从 Exact 内存与 Milvus 剔除；(3) 即使第 (2) 步超时或另一副本尚未拉取增量，Java `CandidateResolver` 仍执行 `catalog.candidateRecallByIds` + `filterSellableOffers` 实时复验 MySQL `cat_product.status='PUBLISHED'` 与 `mer_merchant.status='ACTIVE'`，100% 截断失效商品！知识撤稿同理：撤稿同事务置 `ai_knowledge_chunk.is_active = 0` 且 `readableScope` 立即排除该 `document_id`。 | 在 `t = 0 ms`（业务事务提交瞬间）即对外 100% 不可见；后续补偿器保证 Milvus 异步物理清理收敛至 `DELETED`，零幽灵残留。 |
| **4. Embedding API 失败后的指数退避重试与恢复** | Embedding 上游 429 / 5xx / 网络超时 / 熔断 | Python 返回 `503` + 静态 `errorCode`；Java Phase 3 CAS 更新 `sync_status='FAILED'`, `retry_count+1`, `next_retry_at = NOW() + min(300, 5 * 2^retry) * jitter`, `last_error_code`。待上游恢复且 `next_retry_at` 到期，补偿器自动重新领取完成向量化并转 `SYNCED`。 | 退避有界不打爆上游；失败期间 `sync_status='FAILED'` 明确可观测，绝不更新 `last_synced_at` 或伪装成功。 |
| **5. Milvus 不可用、网络异常及服务重启后的数据恢复** | Milvus 宕机、网络抖动、Python 重启或 Java 重启 | (1) **Milvus 宕机**：Embedding 已生成时状态停留在 `EMBEDDED`（或 `FAILED` 但 `vector_content_hash == content_hash` 且 `vector_blob` 已落 MySQL），重试只执行 Milvus `upsert`，**零重复 Embedding 成本**；Milvus 恢复后补偿器自动将所有 `milvus_synced_version < source_version` 与 `PENDING_DELETE` 补齐；(2) **Python 重启**：无本地 SQLite，Exact 启动时从 MySQL `campus_ai_ro` 流式恢复完整内存矩阵；Milvus 模式直接恢复连接；(3) **Java 重启**：未完成租约在 `lease_expires_at`（120s）到期后自动释放并由存活/重启实例接管。 | 全链路无本地进程状态依赖；故障期间检索按 `VECTOR_MILVUS_FAILURE_POLICY` 显式报错或经校验降级 Exact，恢复后自动闭环。 |
| **6. 重复更新、并发更新及旧版本向量防覆盖新版本** | 线程 T1 编辑商品得 `v=2`，补偿器领取 `v=2` 调 Embedding 耗时 2s；期间线程 T2 编辑同一商品得 `v=3` | T2 在业务事务中推进 `source_version=3, content_hash=H3, sync_status='PENDING'`（此时覆盖/清空旧租约）。T1 远端返回后执行 Phase 3 SQL：`WHERE product_id=? AND source_version=2 AND content_hash=H2 AND lease_token=?` -> **`affected_rows == 0`**！T1 识别 CAS 失配，直接丢弃旧向量并跳过 Milvus 写入（即使在 Milvus 模式下，若已提前写入旧版，`v=3` 的随后同步会以更新的 `source_version=3` 覆盖，且 Milvus upsert 校验 `incoming.source_version >= existing.source_version`）。 | **数学上杜绝 ABA 与乱序旧值覆盖新值**：只有与数据库当前 `(source_version, content_hash, lease_token)` 三元组完全匹配的向量才能落库成为 `SYNCED`。 |
| **7. Embedding 模型或向量维度变更后的全量索引重建** | 运维变更 `EMBEDDING_MODEL` 或 `EMBEDDING_DIMENSIONS` 并重启服务 | (1) Java 补偿器每次心跳先查 `/v1/vectors/runtime` 获取 `(newModel, newDim, newCollection)` 并对比 `ai_vector_index_meta`；(2) 发现 `(newModel, newDim) != (active_model, active_dim)` 时：**不向旧集合写新维度向量！** 立即开启重建事务：更新 `ai_vector_index_meta` 为 `active_model=newModel, active_dim=newDim, milvus_collection=newCollection, rebuild_status='REBUILDING', rebuild_generation+1`；分批将 `ai_product_vector` 与 `external_allowed=1` 的 `ai_knowledge_chunk` / `ai_document` 置 `sync_status='PENDING', synced_version=0, milvus_synced_version=0, retry_count=0, next_retry_at=NOW(3)`；(3) Milvus 侧自动创建新版本化集合 `<prefix>__<model8>_<dim>d` 避免混维报错；Exact 侧严格只加载 `embedding_model == newModel AND embedding_dim == newDim` 的行，绝不混维计算余弦；(4) 全量批次完成且失配行数为 0 后标记 `rebuild_status='IDLE'`。 | 零混维污染、零人工删库风险；内部知识文档（`external_allowed=0`、`local-char-ngram-v1`）不受远端模型切换影响。 |

---

## 6. 单 Redis 收敛安全设计方案

### 6.1 配置与代码拓扑收敛

1. **环境变量收敛**（`application.yml`、`application-prod.yml`、`compose.yml`、`.env.example`、`ai-service/app/config.py`）：
   - 统一使用单组配置：
     - `REDIS_ENABLED`（默认 `true`）
     - `REDIS_ADDRESS`（默认 `redis://127.0.0.1:6379`；Compose 内为 `redis://redis:6379`）
     - `REDIS_USERNAME`（可选）
     - `REDIS_PASSWORD`（生产必填）
     - `REDIS_NAMESPACE`（默认 `cs:dev`，生产禁止为 `cs:dev`）
   - 过渡期兼容（只读回退 + 启动 WARN 日志）：若 `REDIS_ADDRESS` 为空则尝试读取旧 `REDIS_SECURITY_ADDRESS`（Python 端兼容 `AI_REDIS_URL` -> `REDIS_ADDRESS`）。
   - 移除 `application-prod.yml` 中的 `campus.redis.require-separate-instances: true`，移除 `RedisInfrastructureConfig.validateSeparateInstances()`，更新 `privateHost()` 内网白名单为 `localhost`, `redis`（保留 `redis-security`/`redis-cache` 仅作过渡或直接清理）。
   - `ProductionSecurityGuard.java`：改为单密码强校验（`campus.redis.password` 非空），不再强制两个独立密码。
2. **Java Client 与遥测兼容**：
   - `RedisClients` 收敛为持有单个 `RedissonClient`（保留 `client()` 主方法；过渡期 `security()` 与 `cache()` 委托至同一 `client` 实例并标 `@Deprecated`，逐步统一调用点，`close()` 仅关闭一次，杜绝重复 shutdown）。
   - `RedisTelemetryVO` / `RedisTelemetryResponseDTO`：保留既有 `securityConnected` 与 `cacheConnected` 返回同一连通性布尔值（避免破坏既有前端 `RedisTelemetryCard.vue` 与 OpenAPI 必填字段契约），并补充 `redisConnected`（或保持现有字段稳定、在文档中注明单实例口径）。

### 6.2 单 Redis 7.4 实例安全运行参数（`compose.yml`）

```yaml
services:
  redis:
    image: redis:7.4.2-alpine@sha256:02419de7eddf55aa5bcf49efb74e88fa8d931b4d77c07eff8a6b2144472b6952
    restart: unless-stopped
    environment:
      REDIS_PASSWORD: ${REDIS_PASSWORD:?必须生成安全Redis凭据}
    command:
      [
        "sh", "-c",
        'exec redis-server --requirepass "$$REDIS_PASSWORD" --appendonly yes --appendfsync everysec --maxmemory 256mb --maxmemory-policy volatile-lfu --lfu-log-factor 10 --lfu-decay-time 1'
      ]
    volumes:
      - redis-data:/data
```

**为什么选择 `256mb` + `volatile-lfu` + 应用层 75% 水位写熔断**：
1. 无 TTL 关键控制键（`ai:admission:v1`、`sec:metric:*`）在 `volatile-lfu` 下**永远不会被驱逐**；
2. 活跃用户 Session（每次请求续期访问，高 LFU 频次）、活跃限流/封禁键在 LFU 评分下显著高于冷门展示缓存与一次性 Embedding 缓存；
3. **核心防线是“永不触发驱逐”**：借助 6.3 的基数封顶 + 6.4 的 75% 水位写熔断，内存达到 192 MB（75%）时即主动停止写入所有可丢弃缓存，预留整整 64 MB 专供安全会话、限流、取餐锁与防爆破使用（按单会话 2 KB 计，可安全承载 > 30,000 活跃会话）。

### 6.3 键空间基数封顶与 TTL 收紧规则

| 键前缀 | 新约束 | 内存上界估算 |
| :--- | :--- | :--- |
| `{ns}:rank:hotwords` / `:day:{d}` | `ZREMRANGEBYRANK 0 -2001`（最多 2,000 词），累计榜 90d TTL / 日榜 14d TTL | < 3 MB |
| `{ns}:rank:sales:campus` / `:cat:{c}` / `:day:{d}` | `ZREMRANGEBYRANK 0 -2001`（最多 2,000 品），累计榜 90d TTL / 日榜 14d TTL | < 5 MB |
| `{ns}:rec:copurchase:{pid}` | `ZREMRANGEBYRANK 0 -65`（每品最多 64 关联品）+ **30d TTL** | 1 万商品 < 40 MB |
| `{ns}:display:v1:*` | 单值上限 `256 KB`，TTL 40s～90s ±10% | < 20 MB |
| `{ns}:ai:emb:v1:*` | float32 base64 编码，单值上限 `64 KB`，TTL 缩至 **7200s（2h）** | 1 万条 < 60 MB |
| `{ns}:session:*` / `:rl:*` / `:sec:*` / `:pickup:*` / `:lock:*` / `:ai:admission:*` | 安全域永不跳过写入；受 75% 水位预留的 64 MB 独立安全余量保护 | < 20 MB |

### 6.4 75% 内存水位缓存写熔断（Memory Watermark Shedding）

- Java（`DisplayCache`、`RedisHotRankingSupport`）与 Python（`RedisCache`）各自维护一个每 **10 秒**最多采样一次 `INFO memory`（解析 `used_memory` 与 `maxmemory`）的轻量探针（若 `maxmemory == 0` 即未设上限，则不熔断）。
- 当 `maxmemory > 0 && used_memory / maxmemory >= 0.75` 时：
  - **可丢弃缓存写入（`display:v1:*`、`ai:emb:v1:*`、`footprint:*`、非核心热榜更新）立即 fail-open 跳过写入**，递增 `campus_redis_cache_shed_total` 指标并记录限频 WARN 日志；
  - **所有安全与协调操作（Session、限流、IP 封禁、PIN 锁、分布式锁、AI 准入）完全不受影响继续正常执行**。

---

## 7. 可复现 Exact vs Milvus 对照实验框架设计规格

### 7.1 模块布局与统一入口

放置在 `ai-service/evaluation/vector_bench/`（Lane C 独占目录，零改动生产业务代码）：

```text
ai-service/evaluation/vector_bench/
├── __init__.py
├── cli.py              # CLI: python -m evaluation.vector_bench
├── datasets.py         # Track A 真实业务数据集装载 (campus-shopping-v1 / v2)
├── synthetic.py        # Track B 确定性合成压测生成器 (1k / 10k / 100k / 1M)
├── backends.py         # 统一待测适配器: exact / milvus_hnsw / milvus_ivf
├── metrics.py          # 11 类指标精确计算器（含 nearest-rank 分位与 ANN Recall）
├── ragas_eval.py       # RAGAS 端到端质量评估（Faithfulness / Relevancy / Precision / Recall）
└── report.py           # 输出 manifest.json / metrics.json / report.md（严禁编造数据）
```

典型运行命令：
```powershell
# Track A: 真实业务数据集 Exact vs Milvus 对照（含 RAGAS 端到端）
python -m evaluation.vector_bench --track real_business --dataset campus-shopping-v2 --backends exact,milvus_hnsw,milvus_ivf --top-k 5,10,20,50 --output-dir var/evaluation/vector-bench/run-real-01

# Track B: 合成压测梯度规模（1k / 10k / 100k / 1M，自动做内存预检）
python -m evaluation.vector_bench --track synthetic_scale --scales 1000,10000,100000,1000000 --dim 1024 --backends exact,milvus_hnsw,milvus_ivf --concurrency 1,4,8 --top-k 10,20,50 --output-dir var/evaluation/vector-bench/run-scale-01
```

### 7.2 严格双轨道数据隔离（真实业务 vs 合成压测）

| 维度 | Track A：`real_business`（真实业务轨道） | Track B：`synthetic_scale`（合成压测轨道） |
| :--- | :--- | :--- |
| **数据来源** | 仓库冻结数据集 `campus-shopping-v1`（240 商品 / 24 知识文档 / 120 用例）与 `campus-shopping-v2`（360 主例 + 24 挑战例）及真实 qrels | 固定随机种子 `seed=20261216` 生成的单位球面聚簇高斯向量 + 仿真校园元数据（`merchant_id` Zipf 分布、`category_code` 12 类、`is_active` 90% 活跃、`attributes` 5 维标签） |
| **数据标签** | `dataProvenance = "REAL_BUSINESS_DATASET"` | `dataProvenance = "SYNTHETIC_STRESS"`（报告所有表格标题强制显式标注，**严禁与真实业务精度混表**） |
| **Embedding 统一** | 同一 `EMBEDDING_MODEL` + `EMBEDDING_DIMENSIONS` 一次性编码后持久化共享缓存，Exact 与 Milvus 消费完全相同的 float32 向量 | 统一维度（默认 1024，支持 `--dim 256|768|1024`），Exact 与 Milvus 加载完全相同的二进制向量文件 |
| **规模梯度** | 业务全量规模（可扩展至真实商品库快照） | **1,000 / 10,000 / 100,000 / 1,000,000** 四档梯度（百万级前置检查可用物理内存：若可用 RAM `< 1.8 * N * dim * 4B`，自动标记 `SKIPPED_INSUFFICIENT_MEMORY` 并记录宿主机硬件规格，绝不 OOM 崩溃或估造数据） |
| **过滤条件梯度** | 真实用户 ACL `allowedDocumentIds` + 商品 `PUBLISHED` 状态 | 3 档元数据过滤选择率：无过滤（100%）、中等选择率（`category_code` 约 10%）、高选择率（`merchant_id + attribute` 约 1%） |

### 7.3 全量 11 类必测指标定义与采集口径

| # | 指标类别 | 适用轨道 | 精确计算定义与采集要求 |
| :--- | :--- | :--- | :--- |
| 1 | **Recall@K**（$K \in \{5, 10, 20, 50\}$） | Track A | $\frac{\|H_K \cap R\|}{\|R\|}$，$R$ 为 qrels 中 `grade > 0` 相关集；空 gold 记 `N/A` |
| 2 | **MRR** | Track A | 首个相关文档/商品排名的倒数均值 $\frac{1}{\|Q\|}\sum \frac{1}{\text{rank}_q}$ |
| 3 | **NDCG@K**（$K \in \{5, 10, 20\}$） | Track A | 增益 $2^{\text{grade}}-1$，折损 $\log_2(\text{rank}+1)$，归一化至同例完整 gold IDCG |
| 4 | **ANN Recall@K**（近邻逼近度） | Track A & B | 以 Exact 模式返回的精确余弦 Top-K 集合 $E_K$ 为绝对真值基准：$\text{ANN\_Recall@K} = \frac{\|M_K \cap E_K\|}{K}$（精确度量的同分并列按字典序确定性打破） |
| 5 | **查询延迟 P50 / P95 / P99**（ms） | Track A & B | 关闭查询结果缓存，预热 20 次不计样本，单次独立 `time.perf_counter()` 墙钟采集（>= 200 次查询），按 nearest-rank 取分位；区分“含 Embedding”与“纯向量检索”两列 |
| 6 | **吞吐 QPS** | Track A & B | 并发度 `c ∈ {1, 4, 8}` 固定时长压测完成的成功检索请求数 / 总秒数；失败请求单列 `errorRate`，不得计入 QPS |
| 7 | **内存与 CPU 占用** | Track A & B | 采集 Python 进程 Peak RSS（MB）与平均/峰值 CPU%；Milvus 模式同步采集 Milvus 容器 RSS 与 CPU%（通过 Docker stats 或 `/proc`，无法采集时明确标 `NOT_CAPTURED`） |
| 8 | **索引构建时间**（s） | Track A & B | Exact：从 MySQL/二进制文件加载并构建 float32 矩阵耗时；Milvus：批量 `insert` + `create_index`（HNSW/IVF）+ `flush` + `load_collection` 总耗时 |
| 9 | **数据更新后可检索延迟**（ms） | Track A & B | (a) 新增/修改商品后从写入提交至该新版本出现在 Top-K 的端到端时间（p50/p95）；(b) 下架/删除商品后从提交至检索结果彻底消失的失效延迟（验证即时失效） |
| 10 | **服务启动与索引恢复时间**（s） | Track A & B | 冷重启进程至 `/ready == UP` 且首条查询返回正确 Top-K 的墙钟耗时（Exact 从 MySQL 恢复 vs Milvus 重连与集合 Load） |
| 11 | **RAGAS 端到端回答质量** | Track A | 在完全相同的 RAG Prompt、LLM 模型、温度（`0`）与权限范围下，分别接入 Exact 与 Milvus 检索上下文，评估 **Faithfulness、Answer Relevancy、Context Precision、Context Recall**；未配置真实 LLM Judge 或未授权外发时必须记 `NOT_RUN`，严禁编造或用规则冒充 |

### 7.4 反伪造与可复现产物清单

- 每次运行在忽略目录 `var/evaluation/vector-bench/<run-id>/` 生成：
  - `manifest.json`（Git commit SHA、Python/NumPy/pymilvus/MySQL/Milvus 版本、CPU/RAM 硬件快照、随机种子、Embedding 模型/维度、索引超参、数据 SHA-256、所有 `NOT_RUN` / `SKIPPED_*` 原因）
  - `metrics.json`（按 `track -> scale -> filter_selectivity -> backend` 分层的完整指标与逐查询延迟分布）
  - `report.md`（自动生成的对比表格，严格分离“真实业务数据”与“合成压测数据”两章）

---

## 8. 按步迁移方案（Step-by-Step Migration Runbook）

> 生产/已有库迁移必须在维护窗口先完成全量备份，**严禁应用启动自动执行 DDL**；本机验证必须使用新建隔离 MySQL 临时库与独立 Redis 命名空间。

| 阶段 | 执行步骤 | 校验门禁 |
| :--- | :--- | :--- |
| **Step 1：数据库增量表部署与只读账号创建** | 执行 `V20261216_01__wave2_vector_tables_and_sync_state.sql` 创建 `ai_vector_index_meta`、`ai_product_vector`、`ai_knowledge_chunk` 及 `ai_document` 同步列；创建最小权限只读账号 `campus_ai_ro`。 | `python scripts/verify-migrations.py` 通过；用 `campus_ai_ro` 执行 `INSERT`/`SELECT * FROM trd_order` 确认全部被 MySQL `1142 DENIED` 拒绝。 |
| **Step 2：历史商品与知识库数据初始化回填** | 暂停旧 `ProductVectorSyncJob` / `AsyncOutboxWorker`；运行一次性幂等回填 SQL 将所有现有 `cat_product` 写入 `ai_product_vector`（`is_active = (status='PUBLISHED' AND merchant.status='ACTIVE')`, `sync_status = IF(is_active=1,'PENDING','DELETED')`）；将已发布 `ai_document` 标记为待重建分片（或启动补偿器自动补建 `ai_knowledge_chunk`）。 | `SELECT COUNT(*) FROM cat_product` 与 `SELECT COUNT(*) FROM ai_product_vector` 1:1 匹配；所有已发布知识文档完成切片落库且 `ai_knowledge_chunk` 与 `EvidenceAssembler` 的 `chunkId`/`contentHash` 100% 吻合。 |
| **Step 3：部署无状态 Python 双模式服务（去 SQLite）** | 先在 `VECTOR_BACKEND=exact` 下启动新版 `ai-service`（不挂载 `ai-data` SQLite 卷）；验证 `/health`、`/ready`、`/v1/vectors/runtime` 与检索功能；再在开启 Milvus 环境中切换 `VECTOR_BACKEND=milvus` 验证 HNSW 集合自动创建、补偿同步与检索。 | 两种模式下 `/v1/products/search` 与 `/v1/query` 均返回正确 `vectorMeta`；`ai-service` 容器文件系统零 `.sqlite3` 文件生成。 |
| **Step 4：单 Redis 实例切换** | 启动单 Redis 7.4 实例（`256mb` + `volatile-lfu` + AOF）；更新 Java/Python 环境变量指向单一 `REDIS_ADDRESS` / `REDIS_PASSWORD` / `REDIS_NAMESPACE`；滚动重启 Java 与 Python（注：切换瞬间旧 Session 失效，用户需重新登录，应在维护窗口执行）。 | `/api/v1/admin/redis-telemetry` 连通正常；登录 Session、限流、IP 封禁、取餐核销、热榜与 Embedding 缓存全部命中同一实例且 75% 水位压测下 Session 零驱逐。 |
| **Step 5：隔离全量验收** | 运行 Java 单测、Python `pytest`、隔离临时 MySQL + 独立命名空间单 Redis 全栈集成测试、7 大一致性场景故障注入测试与对照实验套件烟雾运行。 | 零测试跳过、零断言放宽、全部门禁绿灯。 |
| **Step 6：清理历史 Outbox / Checkpoint / SQLite 资产** | 确认新链路稳定后执行 `V20261216_02__drop_legacy_outbox_and_checkpoint.sql` 删除 `async_outbox_task` 与 `ai_sync_checkpoint`；清理旧容器 `redis-cache` 与废弃卷 `ai-data`。 | `python scripts/schema_contract.py --check` 与 `python scripts/verify-release.py` 全绿。 |

---

## 9. 按步回滚方案（Step-by-Step Rollback Runbook）

| 触发失败点 | 无损回滚步骤 | 数据与一致性保障 |
| :--- | :--- | :--- |
| **Step 1～2 失败**（DDL 或回填异常） | 尚未切换应用流量；从维护窗口前全量快照恢复，或 `DROP TABLE ai_vector_index_meta, ai_product_vector, ai_knowledge_chunk` 并回退 `ai_document` 新增列（仅在未进入 Step 6 前安全）。 | 原 `async_outbox_task`、`ai_sync_checkpoint` 与业务表完全未动，100% 无损。 |
| **Step 3 失败**（新版 Python 双模式或 Milvus 异常） | (a) 若仅 Milvus 模式异常：直接调整环境变量 `VECTOR_BACKEND=exact` 重启 Python，无需改代码或回退数据库；<br>(b) 若需整体回退至 Wave 1（`06f0da6`）：切回 Wave 1 镜像并重新挂载备份的 `ai-data` SQLite 卷，或对 `ai_document` 触发一次知识重索引。 | MySQL 交易与知识正文事实零损失；旧 SQLite 卷在 Step 6 完成前保留只读备份 7 天。 |
| **Step 4 失败**（单 Redis 内存异常或配置问题） | 在 `compose.yml` 恢复 `redis-security` + `redis-cache` 双服务配置，将 Java `REDIS_SECURITY_ADDRESS` / `REDIS_CACHE_ADDRESS` 与 Python `AI_REDIS_URL` 指回双实例并重启（保留 `redis-data` AOF 挂载给 `redis-security` 可保留活跃 Session）。 | 展示缓存与 Embedding 缓存为可丢弃数据，回退零数据丢失；AOF 保障安全态与取餐叫号连续性。 |
| **Step 5～6 失败**（已执行 `DROP TABLE` 后需回退至 Wave 1） | 1. 立即切回 Wave 1 代码/镜像；<br>2. 执行历史迁移 `V20261031_03__ai_sync_checkpoint.sql` 与 `V20261208_01__async_outbox_task.sql` 重建空表（此两表仅存可重建的同步进度与瞬态任务）；<br>3. 开启 `AI_PRODUCT_VECTOR_SYNC_ENABLED=true` 触发全量商品同步，并对已发布知识文档触发重新索引。 | 核心业务数据（商品、订单、库存、知识文档正文）100% 完整无损；索引数据可通过全量重放完全恢复。 |

---

## 10. 可执行验收标准清单（Acceptance Gate）

> 所有本地验收默认写入忽略目录 `var/verify/`，绝不污染 `docs/testing/evidence/`；严禁使用 `-DskipTests`、`@Disabled`、`.skip()` 或放宽断言；严禁在测试中对 Redis 执行 `FLUSHDB/FLUSHALL`，必须使用随机隔离命名空间（如 `cs:test:w2:<hex12>`）。

### 10.1 静态与契约门禁
- [ ] `python scripts/schema_contract.py --check` 通过（`schema.sql` 与 `database-manifest.json` 校验和一致）；
- [ ] `python scripts/verify-migrations.py` 通过（历史发布基线升级与新库初始化均绿灯）；
- [ ] `python scripts/verify-release.py` 通过（DDD 分层边界、无越权 DAO 写入）；
- [ ] 全仓源码中不再存在 `sqlite3` 生产依赖、`ai-service/app/sqlite_migration.py`、`ProductVectorSyncJob`、`AsyncOutbox*`、`async_outbox_task`、`ai_sync_checkpoint`；
- [ ] `compose.yml` 仅存在单个 `redis` 服务且配置 `--maxmemory 256mb --maxmemory-policy volatile-lfu --appendonly yes`。

### 10.2 Java 单元测试与隔离 MySQL + 单 Redis 集成验收
- [ ] Maven 全量单测与集成测试通过（使用隔离新建 MySQL 临时库 + 独立命名空间单 Redis，零跳过）：
  - `RedisConfigurationTest`：单 Redis 连接、公网明文拒绝、生产单密码与非 `cs:dev` 命名空间强校验；
  - `SingleRedisEvictionProtectionTest`（新增）：模拟缓存洪泛触发 75% 内存水位熔断，验证 `DisplayCache` 主动跳过写入、活跃 Session / IP 封禁 / PIN 锁 / 限流器 **0 驱逐**；验证 `rank:*`（上限 2,000）与 `rec:copurchase:*`（上限 64 + TTL > 0）封顶生效；
  - `VectorSyncCompensatorIntegrationTest`（新增，真实隔离 MySQL）：逐项实测全部 **7 大一致性场景**：
    1. 新增商品 -> `PENDING` -> `SYNCED`（含 Exact 与 Milvus 两种模式断言）；
    2. 修改标题/描述/SKU -> `source_version` 递增 + 新 `content_hash` 重算；纯价格修改不重复调 Embedding；
    3. 下架 / 平台强制下架 / 商户停业 -> 事务内 `is_active=0` + `PENDING_DELETE` -> 立即从 `CandidateResolver` 排除（`t=0` 失效）；
    4. 注入 Embedding 503/429 -> 状态 `FAILED`、`retry_count` 递增、`next_retry_at` 指数退避 -> 恢复后自动转 `SYNCED`；
    5. 注入 Milvus 503 -> 状态停留在 `EMBEDDED`/`FAILED`（`vector_blob` 已落 MySQL），Milvus 恢复后 **Embedding 调用次数为 0** 即完成 `SYNCED`；模拟租约超时恢复；
    6. 并发注入：补偿器持有 `v=1` 期间商品被并发更新为 `v=2` -> `v=1` 回写 `affected_rows=0` 被拒绝，最终数据库与向量均为 `v=2`；
    7. 模拟 `/v1/vectors/runtime` 切换模型与维度（如 `768 -> 1024`）-> `ai_vector_index_meta` 自动进入 `REBUILDING` 并全量重算至 `IDLE`，零混维残留。

### 10.3 Python 无状态双模式验收（`ai-service/`）
- [ ] `python -m pytest -q` 全绿，且覆盖：
  - `VECTOR_BACKEND=exact` 零 Milvus 依赖独立运行（不配置 `MILVUS_URI` 启动 `/ready == UP`）；
  - `VECTOR_BACKEND=milvus` 原生 HNSW/IVF 检索与元数据过滤（商品 + 知识）；
  - 两种模式对同一查询、同一过滤条件与同一向量集返回一致的契约结构与 RAG 上下文；
  - 内部文档（`externalAllowed=False`）物理零外发断言（mock 外部 Embedding/Milvus 断言调用次数严格为 `0`）；
  - 故障策略实测：
    - `fail_fast` 下 Milvus 断连/超时返回显式 HTTP `503` + `MILVUS_UNAVAILABLE`（绝不返回空列表 200）；
    - `fallback_to_exact` 下校验通过返回 `200` + `degraded=true, effectiveBackend="exact", degradeReason="MILVUS_UNAVAILABLE"` 且 Prometheus 计数 +1；
    - `fallback_to_exact` 下若 MySQL 向量维度失配或超 `EXACT_MAX_MEMORY_MB`，拒绝伪降级并返回显式 `503` + `FALLBACK_PRECHECK_FAILED`。
  - 只读权限验证：Python 连接强制 `SET SESSION TRANSACTION READ ONLY`，任意写 SQL 抛出只读错误。

### 10.4 对照实验套件验收（Lane C）
- [ ] `python -m pytest ai-service/tests/test_vector_benchmark.py -q` 全绿；
- [ ] 本地执行合成轨道烟雾测试（`--track synthetic_scale --scales 1000,10000 --backends exact`）与真实业务轨道烟雾测试（`--track real_business --dataset campus-shopping-v1 --backends exact`），验证产出 `manifest.json`、`metrics.json`、`report.md` 齐全且所有缺失后端/LLM Judge 的指标诚实标记 `NOT_RUN`（零伪造分数）；
- [ ] 在具备本地/容器 Milvus 环境时，追加执行 `exact` vs `milvus_hnsw` vs `milvus_ivf` 实测并归档真实实验证据。

---

## 11. 3 路并行拆包施工方案（零文件重叠边界）

为支持后续 3 个无头编码子代理并发施工、零 Git 冲突合流，严格按以下目录边界切分所有权：

| 维度 | Lane A：Java 单 Redis + 权威向量表与补偿器 | Lane B：Python 无状态双模式（Exact + Milvus）去 SQLite | Lane C：Exact vs Milvus 可复现对照实验套件 |
| :--- | :--- | :--- | :--- |
| **独占可写路径** | `docs/database/migrations/V20261216_*.sql`<br>`campus-shopping-api/**`<br>`campus-shopping-domain/**`<br>`campus-shopping-infrastructure/**`<br>`campus-shopping-case/**`<br>`campus-shopping-trigger/**`<br>`campus-shopping-app/**`<br>`compose.yml`、`.env.example`<br>`scripts/generate-env.py`、`scripts/verify-mysql-isolated.py` | `ai-service/app/**`<br>`ai-service/tests/**`（除 `test_vector_benchmark.py`）<br>`ai-service/Dockerfile`<br>`ai-service/requirements.txt` & `requirements*.lock` | `ai-service/evaluation/vector_bench/**`<br>`ai-service/evaluation/VECTOR-BENCHMARK-README.md`<br>`ai-service/tests/test_vector_benchmark.py` |
| **严格禁触路径** | `ai-service/**` | `campus-shopping-*/**`、`docs/database/**`、`compose.yml`、`ai-service/evaluation/vector_bench/**` | `campus-shopping-*/**`、`ai-service/app/**`、`docs/database/**`、`compose.yml` |
| **核心交付物** | 1. 单 Redis 收敛（配置、水位写熔断、ZSET 封顶+TTL、`ProductionSecurityGuard`）；<br>2. 新增迁移 `V20261216_01` + `02` 与 `schema.sql` / `database-manifest.json` 再生；<br>3. `VectorSyncCompensator` + 7 场景状态机与 `CatalogCaseImpl`/`KnowledgeCaseImpl` 接入；<br>4. 删除 Outbox / Checkpoint / `ProductVectorSyncJob`；<br>5. 对齐第 4 章 `AiGatewayDTO`/`AiGatewayService`/`AiEnginePort` 契约与全量 Java 测试。 | 1. 彻底移除 `sqlite3` 与 `sqlite_migration.py`；<br>2. 实现 `vector_backend.py`（`ExactVectorBackend` + `MilvusVectorBackend` + `VectorFilterSpec` + MySQL 只读流式同步 + 显式 `fail_fast`/`fallback_to_exact` 校验）；<br>3. 重构 `retrieval.py`、`product_index.py`、`main.py` 落地第 4 章全部端点与 `vectorMeta`；<br>4. 单 Redis 适配（2h TTL、float32 base64、75% 水位熔断）；<br>5. 全量 `pytest` 回归。 | 1. 实现 `vector_bench` CLI 与双轨道加载器（真实业务 `campus-shopping-v1/v2` vs 合成梯度 `1k/10k/100k/1M`）；<br>2. 实现 11 类指标引擎（含 ANN Recall@K、nearest-rank P50/P95/P99、RSS/CPU、更新延迟、冷启动恢复与 RAGAS 接口）；<br>3. 内存预检与反伪造 `manifest.json`/`report.md`；<br>4. `test_vector_benchmark.py` 自动化验证。 |
| **独立验收命令** | `mvnw.cmd test` + 隔离 MySQL/单 Redis 集成测试 + `scripts/schema_contract.py --check` | `cd ai-service; python -m pytest -q`（不含 `test_vector_benchmark.py`） | `cd ai-service; python -m pytest tests/test_vector_benchmark.py -q` + 烟雾 CLI |

### 合流联调顺序
1. **三路并发开发**：Lane A、Lane B、Lane C 严格以本文档第 3、4、6、7 章为冻结契约并行编码并各自完成独立测试；
2. **合流集成验收**：三路合并后，执行端到端联合验收（隔离临时 MySQL + `campus_ai_ro` 只读账号 + 单 Redis 独立命名空间 + Java App + Python `VECTOR_BACKEND=exact` 与 `VECTOR_BACKEND=milvus` 双模式冒烟 + 7 大场景联调 + 对照实验运行）。

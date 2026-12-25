# v4 第一性原理终态架构总结、全栈验收报告与《开题报告》同步修订手册

> **基线与分支**：分支 `refactor/first-principles-v4` · 重构基线 `03f7e89` → 终态提交 `c41ce860`（Wave 1～4 全部落地，Wave 5 终态总验收）  
> **生效架构决策**：[ADR-025](../architecture/decisions.md#adr-025第一性原理极简架构收敛与-v4-终态基线2026-12-16accepted) · [ADR-026](../architecture/decisions.md#adr-026wave-2-双运行模式向量架构exact--milvus轻量版本补偿一致性与单-redis-安全收敛2026-12-16accepted) · [ADR-027](../architecture/decisions.md#adr-027wave-4-严守小傅哥-ddd-七模块架构不变收口-http-状态码与统一业务错误码协议2026-12-16accepted)  
> **适用对象**：本科毕业设计《基于 Spring Boot 的校园智能导购商品交易系统设计与实现》开题报告同步修订、中期检查与终期论文定稿。本文全部数据、表结构、接口与实验结果均严格基于本仓库当前真实源码与实测输出，未验证范围均显式标注 `not verified`。

---

## 一、v4 第一性原理演进总览（Wave 1～4）

### 1.1 四波次重构路线与核心变更

围绕“**校园多商户自提交易强一致 + 轻量化神经符号智能导购**”第一性原理，`refactor/first-principles-v4` 按 4 个可独立回滚的工程波次完成系统性减负与能力升级：

| 波次 | 核心提交 | 做了什么（新增与升级） | 砍掉了什么（收敛与减负） | 变更规模（`git diff --shortstat`） |
|---|---|---|---|---|
| **Wave 1** | `51f6e0af` / `06f0da6f` | 确立 [ADR-025](../architecture/decisions.md#adr-025第一性原理极简架构收敛与-v4-终态基线2026-12-16accepted)；回归标准 OpenAI 兼容环境变量；前端 7 套皮肤拆包按需懒加载，构建产物移出 Git（由 Maven/Vite 在构建期注入 `target/generated-ui`） | 移除自研 AI Provider 控制面（`/admin/ai-providers`、`domain/aiprovider`、`AdminAiProviderCaseImpl`、`provider_router.py`、`ai_provider*`/`ai_route_*` 5 张表）、残留僵尸表 `ai_run`/`ai_run_invocation` 及 67 份入库静态前端构建产物 | `248 files, +6,321 / -50,223` |
| **Wave 2** | `69b7e275` / `ba58c350` | 确立 [ADR-026](../architecture/decisions.md#adr-026wave-2-双运行模式向量架构exact--milvus轻量版本补偿一致性与单-redis-安全收敛2026-12-16accepted)；落地 `VECTOR_BACKEND=exact\|milvus` 双运行模式向量检索、MySQL 权威向量/切片表（`ai_product_vector`/`ai_knowledge_chunk`/`ai_vector_index_meta`）、`campus_ai_ro` 只读投影、`VectorSyncCompensator` 轻量版本状态机补偿器、单 Redis 75% 水位缓存写熔断及 `vector_bench` 双轨道基准套件 | 移除 Python 进程内 SQLite 知识存储（`AI_DB_PATH`）、沉重异步同步链（`async_outbox_task`、`ai_sync_checkpoint`、`AsyncOutbox*`、545 行 `ProductVectorSyncJob`）及物理双 Redis 拓扑（`redis-security` + `redis-cache` 合并为单实例） | `163 files, +18,648 / -4,177` |
| **Wave 3** | `cccef83e` | 落地商品/SKU 受控结构化属性（`V20261217_01`、`ProductAttributesVO` 8 键 + `SkuSpecAttributesVO` 8 键）、Python 神经符号 v2 导购（`intent_parser.py` / `hybrid_retriever.py` / `symbolic_verifier.py` / `engine.py` / `ranking.py`，核心 2,263 行）、首页三因子混合推荐 + 新商品/新用户双冷启动对照实验与可解释推荐理由 | 清理冗余硬编码中文正则词表，将原 `constraint_solver.py` / `intent_llm.py` / `reranker.py` / `slot_tracker.py` 瘦身收敛为极薄兼容壳与统一神经符号管线 | `93 files, +9,123 / -7,564` |
| **Wave 4** | `2a39e711` / `c41ce860` | 确立 [ADR-027](../architecture/decisions.md#adr-027wave-4-严守小傅哥-ddd-七模块架构不变收口-http-状态码与统一业务错误码协议2026-12-16accepted)（明确废止 ADR-025 七模块合一及 Flyway/springdoc/vue-router/pinia 替换条款，严守小傅哥 DDD 七模块架构）；启用唯一 `GlobalApiExceptionHandler`、`ResponseCode` 45 项全量绑定标准 HTTP 2xx/4xx/5xx、全链路 `traceId`、统一 `ApiErrorWriter`、SSE 两阶段异常隔离及 OpenAPI/TS/前端同步 | 退役过渡性 `ApiProtocolExceptionResolver`，剥离 17 个 Controller 重复 `try/catch` HTTP 200 错误包装样板，合并 6 处分散错误写出逻辑，清除 `AiStreamEndpoint` 魔术错误码 | `130 files, +15,420 / -6,900` |

### 1.2 演进前后代码规模与复杂度对比（基线 `03f7e89` vs 终态 `HEAD`）

以下统计由 `git diff --numstat 03f7e89..HEAD` 与 `git ls-tree` 直接采集：

| 维度 | 基线 `03f7e89` | v4 终态 `HEAD` | 净变化 | 架构意义 |
|---|---:|---:|---:|---|
| **全仓累计变更** | — | `561 files changed` | **`-19,352` 行**（`+49,241 / -68,593`） | 在新增结构化属性、双模式向量、基准套件与标准 HTTP 协议的前提下仍实现净减近 2 万行 |
| **Java 业务源码（`src/main`）** | `580` 文件 / `52,166` 行 | `502` 文件 / `48,819` 行 | **`-78` 文件 / `-3,347` 行** | 移除自研 AI 控制面、Outbox/Checkpoint 与 Controller 样板，七模块 DDD 边界更纯粹 |
| **Java 测试源码（`src/test`）** | `111` 文件 / `49,101` 行 | `113` 文件 / `49,529` 行 | `+2` 文件 / `+428` 行 | 补齐结构化属性、补偿状态机、全局异常与 HTTP 状态码契约测试 |
| **Python 应用源码（`ai-service/app`）** | `30` 文件 / `20,434` 行 | `33` 文件 / `16,604` 行 | **`-3,830` 行（-18.7%）** | 神经符号 v2 核心仅 **2,263 行**（目标 `≤ 2,500` 行），彻底移除 SQLite 进程内状态 |
| **Python 评测套件（`ai-service/evaluation`）** | `28` 文件 / `13,544` 行 | `39` 文件 / `16,377` 行 | `+11` 文件 / `+2,833` 行 | 新增 `vector_bench` 双轨道（`real_business` / `synthetic_scale`）11 类指标基准框架 |
| **前端源码（`frontend/src`）** | `128` 文件 / `93,398` 行 | `125` 文件 / `76,564` 行 | **`-16,834` 行** | 移除 AI Provider 管理页，皮肤 CSS 拆包按需加载，接入统一 HTTP 错误与 `204`/`traceId` 协议 |
| **Git 追踪前端构建产物（`static/`）** | `67` 文件 | **`0` 文件** | **`-67` 文件（100% 清零）** | 构建产物彻底移出版本库，构建期生成 71 份静态资源打入可执行 JAR |
| **MySQL 核心数据表（`schema.sql`）** | `52` 张表 | **`46` 张表** | **`-6` 张表**（删 9 增 3） | 删 `ai_provider*`/`ai_route_*`（5）、`ai_run*`（2）、`async_outbox_task`、`ai_sync_checkpoint`；增 `ai_product_vector`、`ai_knowledge_chunk`、`ai_vector_index_meta` |
| **不可变 SQL 迁移（`docs/database/migrations`）** | `27` 份 | `27` 份 | 删 3 份未发布草稿 / 增 3 份正向迁移 | 新增 `V20261216_01`、`V20261216_02`、`V20261217_01`，全量通过 `schema_contract.py --check` |

### 1.3 正式保留与强化的核心不变量（100% 核验完好）

1. **小傅哥 DDD 七模块结构完好**：`campus-shopping-{types,api,domain,case,infrastructure,trigger,app}` 依赖方向严格单向，`types`/`api` 保持零 Spring / 零 Jackson 依赖，17 个 `*Controller` 与 17 个 `I*Api` 契约 1:1 映射，4 个独立协议 `*Endpoint`（`AiStreamEndpoint`、`RealtimeEventEndpoint`、`MediaAssetEndpoint`、`ObservabilityMetricsEndpoint`）隔离清晰。
2. **交易强一致与确定性锁序完好**：MySQL 8.0 本地事务、固定升序行锁、`Idempotency-Key` 幂等下单、`on_hand`/`reserved` 库存分离、15 分钟超时关单与 6 位自提短码核销防重无一削弱。
3. **AI 零交易写权限与 100% Java/MySQL 实时复验完好**：AI 仅产出只读建议与提案；确认加购、结算、报价版本与库存校验 100% 由 Java 事务复验；长 AI 调用严守 `Propagation.NEVER` 与 600 秒 `turn_token` 租约，不持有数据库连接与行锁；内部知识文档（`external_allowed=0`）物理零外发。
4. **用户明确保留能力 100% 完好**：
   - **7 套大厂前端皮肤按需懒加载**：消费端 4 套（`taobao` 默认、`jd` → `consumer-jd.css`、`youpin` → `consumer-youpin.css`、`xiaohongshu` → `consumer-xiaohongshu.css`）+ 后台 3 套（`antd` 默认、`arco` → `admin-arco.css`、`meituan` → `admin-meituan.css`）；
   - **商户自定义 RBAC**：`iam_merchant_role` / `iam_merchant_role_permission` 与 `/merchant/roles` 完整保留；
   - **七牛云与本地双模式图片存储**：`QiniuObjectGateway`、`ProductImageStorageConfig`、`QiniuPublicHttpPolicy` 完整保留；
   - **Web 安全底线**：HttpOnly Session Cookie、CSRF、BCrypt、四层防爬限流与前端禁 `v-html` 全部保留。

---

## 二、v4 终态系统架构说明

### 2.1 七模块 DDD 六边形架构与双栈协同拓扑

```mermaid
flowchart TB
    subgraph Client["前端 Vue 3 SPA（7 套皮肤按需懒加载，零构建物入 Git）"]
        UI["消费者端 / 商户工作台 / 平台治理台"]
    end

    subgraph Java["Java 17 / Spring Boot 3.4.3（小傅哥 7 模块 DDD）"]
        TR["trigger: 17 Controllers + 4 Endpoints + 唯一 GlobalApiExceptionHandler"]
        CA["case: 跨域事务编排 / 确定性锁序 / VectorSyncCompensator"]
        DO["domain: 7 限界上下文聚合与值对象 (ProductAttributesVO / SkuSpecAttributesVO)"]
        IN["infrastructure: MyBatis 3 XML + 单 Redis Hub + Qiniu/Local + AI Gateway"]
        AP["api (17 I*Api + Response&lt;T&gt;) / types (45 ResponseCode + httpStatus)"]
        TR --> CA --> DO
        IN --> DO
        TR --> AP --> DO
    end

    subgraph Data["数据与状态基础设施"]
        DB[("MySQL 8.0（46 张权威表，含 ai_product_vector / ai_knowledge_chunk / ai_vector_index_meta）")]
        RD[("单 Redis 实例（maxmemory 256mb + volatile-lfu + 75% 水位缓存写熔断）")]
        MV[("可选 Milvus（VECTOR_BACKEND=milvus 时启用原生 HNSW/IVF）")]
    end

    subgraph AI["Python 3.11 FastAPI 辅助服务（完全无状态，零 SQLite，零 MySQL 写权限）"]
        NS["神经符号 v2 核心（2,263 行）: intent_parser -> hybrid_retriever -> symbolic_verifier -> engine"]
        VB["双模式向量引擎: VECTOR_BACKEND=exact (NumPy 精确余弦) | milvus (原生 ANN)"]
        NS --> VB
    end

    UI -->|"HTTP/SSE (标准 2xx/4xx/5xx + traceId)"| TR
    IN -->|"独占读写（ACID 事务）"| DB
    IN <-->|"Session/限流/核销/缓存/延迟队列"| RD
    IN -->|"内部 HTTP 契约 (X-AI-Service-Key)"| NS
    VB -.->|"只读账号 campus_ai_ro (READ ONLY 仅 3 张向量表)"| DB
    VB -.->|"仅 milvus 模式"| MV
```

### 2.2 单 Redis 安全收敛与防驱逐保障（ADR-026）

针对早期物理双 Redis 带来的双连接池、双密码与运维复杂度，v4 收敛为单 Redis 实例（`REDIS_ADDRESS` / `REDIS_PASSWORD` / `REDIS_NAMESPACE`），并通过四重机制消除“缓存挤占安全会话”风险：

1. **淘汰策略与内存封顶**：单实例配置 `maxmemory 256mb` + `maxmemory-policy volatile-lfu`（配合 AOF `everysec`），仅允许带 TTL 的可再生缓存参与 LFU 淘汰。
2. **键基数与 TTL 硬上限**：热搜词/热销榜（`rank:hotwords`、`rank:sales:*`）上限 `2,000` 且 `90d` TTL；同单共购矩阵（`rec:copurchase:*`）单品上限 `64` 且 `30d` TTL；Query Embedding 缓存（`ai:emb:v1:*`）TTL 收紧至 `2h` 且单条 `≤ 64 KB`；展示缓存（`display:v1:*`）单条 `≤ 256 KB`。
3. **75% 内存水位缓存写熔断（Memory Watermark Shedding）**：由 `campus.redis.watermark-threshold`（默认 `0.75`）与 `watermark-sample-seconds`（默认 `10`）周期性采样 `used_memory / maxmemory`；超过 75% 时，非关键展示缓存与推荐缓存自动 **Fail-Open 跳过写入**，优先保护 `session:*`、`rl:*`、`ai:admission:*`、`lock:*` 与防爆破封禁键零驱逐。
4. **安全操作仍坚持 Fail-Closed**：会话校验与安全限流对 Redis 故障返回标准 `HTTP 503` + `ResponseCode.SERVICE_UNAVAILABLE("0003")` + `Cache-Control: no-store`，绝不静默降级绕过风控。

### 2.3 Exact + Milvus 双运行模式向量检索与轻量版本补偿器（ADR-026）

- **双模式零插件框架切换**：通过环境变量 `VECTOR_BACKEND=exact|milvus`（默认 `exact`）切换，严格共用 6 大不变量（MySQL 权威事实源、同 Embedding 模型/维度、同 Java↔Python HTTP 契约、同权限/状态/属性过滤语义、同 BM25+RRF 融合、同 `vector_bench` 11 类指标）：
  - **Exact 模式**：MySQL 持久化 L2 归一化 float32 向量，Python 无状态进程通过 `campus_ai_ro` 只读投影加载至 NumPy 矩阵执行精确余弦内积，零 Milvus 依赖，面向本地开发、轻量部署与答辩演示；
  - **Milvus 模式**：完整保留原生 HNSW / IVF 检索与元数据下推过滤，支持 `VECTOR_MILVUS_FAILURE_POLICY=fail_fast|fallback_to_exact`（默认 `fail_fast`）显式故障策略与 `VectorMeta` 透明元数据回传，严禁静默返回空结果。
- **彻底去 SQLite 与零写越权**：删除 Python 进程内 SQLite，MySQL 所有向量/切片写操作 100% 由 Java 独占；Python 仅通过受限只读账号（`SET SESSION TRANSACTION READ ONLY`）读取 `ai_product_vector`、`ai_knowledge_chunk`、`ai_vector_index_meta`。
- **轻量版本状态机补偿替代 Outbox**：以 `source_version` + `content_hash` + 6 态机（`PENDING`/`EMBEDDED`/`SYNCED`/`FAILED`/`PENDING_DELETE`/`DELETED`）+ 条件乐观锁（`WHERE product_id = ? AND source_version = ? AND content_hash = ?`）+ `VectorSyncCompensator` 定时扫描补偿，完整覆盖新增、修改、下架立即失效、API 失败指数退避、Milvus 宕机后复用 `EMBEDDED` 向量恢复、乱序防旧覆盖与模型/维度变更全量重建 7 大一致性场景。

### 2.4 结构化属性体系、神经符号 v2 导购与双冷启动推荐（Wave 3）

- **商品/SKU 两级受控结构化属性**（[V20261217_01__product_sku_structured_attributes.sql](../database/migrations/V20261217_01__product_sku_structured_attributes.sql)）：
  - 商品级 [ProductAttributesVO.java](../../campus-shopping-domain/src/main/java/cn/bugstack/ai/domain/catalog/model/valobj/ProductAttributesVO.java)：8 个规范键（`flavor`、`sugarLevel`、`caffeine`、`dietaryTags`、`scenarios`、`traits`、`tags`、`brand`），严格受控字典 + 4 KB 序列化上限；
  - SKU 级 [SkuSpecAttributesVO.java](../../campus-shopping-domain/src/main/java/cn/bugstack/ai/domain/catalog/model/valobj/SkuSpecAttributesVO.java)：8 个规范键（`netVolumeMl`、`netWeightG`、`packCount`、`color`、`size`、`powerWatt`、`rechargeable`、`unitLabel`），拒绝小数伪装整数、负数/零与控制字符。
- **神经符号 v2 四阶段流水线（核心 2,263 行）**：
  1. **Stage 1 意图与约束解析**（原 `intent_parser.py`，745 行；正式导购主链已于 Agent v5 `b83fc779` 重构为 `agent_loop.py`，纯确定性约束内核仅保留供 `/v1/query*` 兼容与离线基准回归）：解析预算上下界、数量、正负向规格、结构化属性过滤与多品组合需求；
  2. **Stage 2 混合检索与属性重排**（[hybrid_retriever.py](../../ai-service/app/hybrid_retriever.py)，361 行 + [ranking.py](../../ai-service/app/ranking.py)，228 行）：全目录词面 BM25 + Exact/Milvus 语义召回 + RRF（$k=60$）融合 + 轻量属性重排与 MMR 多样性；
  3. **Stage 3 确定性符号核验与组合求解**（[symbolic_verifier.py](../../ai-service/app/symbolic_verifier.py)，290 行）：硬约束过滤（预算/库存/规格/属性/排除项）+ 分支定界多品组合求解（`solve_bundle_branch_and_bound`），满足不了宁可澄清也绝不静默替换规格；
  4. **Stage 4 编排与 Java/MySQL 实时复验**（[engine.py](../../ai-service/app/engine.py)，639 行 + `ShoppingAiTurnCoordinator`）：未配置外部 LLM 时显式降级为 `mode=LOCAL_RETRIEVAL_DEMO`（附 `warning` 提示），提案经 Java 端按实时价格版本与库存复验后生成，确认后仅加入购物车，绝不自动下单。
- **首页三因子混合推荐与双冷启动（新用户 + 新商品）**：
  - 在原有热门、基础内容（类目+价位）与 Item-CF 基础上，将结构化属性 Jaccard 相似度（`content_attr`）与新商品探索槽位（`NEW_ITEM_EXPLORE`）融入 `hybrid_v4` 策略，并在 `GET /api/v1/discovery/home` 输出 `recommendationReasons`（如 `"新品尝鲜 · 近期新上架且契合「无糖」偏好"`），同时严守“已交互商品去重”。

### 2.5 标准 HTTP 2xx/4xx/5xx、统一业务错误码与 SSE 异常隔离（ADR-027）

- **唯一全局异常处理**：[GlobalApiExceptionHandler.java](../../campus-shopping-trigger/src/main/java/cn/bugstack/ai/trigger/http/GlobalApiExceptionHandler.java) 接管 `/api/**` 全部 `AppException`、`AiTurnCancelledException`、MVC 参数/校验/反序列化/路由/方法/媒体类型/体量异常及兜底未知异常；非 `/api/` 路径与 `MediaAssetEndpoint`、`ObservabilityMetricsEndpoint` 严格保持独立协议边界。
- **HTTP 状态码与业务码职责分离**：[ResponseCode.java](../../campus-shopping-types/src/main/java/cn/bugstack/ai/types/enums/ResponseCode.java) 共 45 个枚举（原 42 + 新增 `SERVICE_UNAVAILABLE("0003", 503)`、`AI_STREAM_BUSY("AI0006", 429)`、`AI_TURN_CANCELLED("AI0007", 409)`），全部 1:1 绑定标准 HTTP 状态码（`200/201/204/400/401/403/404/405/406/409/413/415/422/429/500/503`），详见 [error-codes.md](../api/error-codes.md)。
  - `201 Created` 覆盖 9 条资源创建端点；`204 No Content` 覆盖 4 条纯 `DELETE` 端点（零响应体，保留 `X-Request-ID`/`traceparent`）；`4xx/5xx` 严格对应非 `"0000"` 业务错误码，彻底消除“HTTP 200 包装错误”。
- **统一响应体与脱敏**：`Response<T>` 携带 `{ code, info, data, traceId, details? }`，`traceId` 复用 `RequestCorrelationFilter` MDC，白名单 `details` 仅允许 `fields`/`retryAfterSeconds`/`allowMethods`，严禁回显堆栈、SQL、密钥或原始请求体；前置过滤器与 Security 统一委托 `ApiErrorWriter` 输出并修复 `response.reset()` 擦除链路头的缺陷。
- **SSE 两阶段异常隔离**：`POST /api/v1/ai/chat/stream` 与 `GET /api/v1/events/stream` 建流前失败返回标准 `4xx/5xx` JSON 信封；一旦提交 `text/event-stream` 响应头，异常严禁二次改写 HTTP 状态码，统一通过流内结构化 `event: error`（含 `code`/`info`/`traceId`）安全结束。

---

## 三、本轮实测证据汇总（Wave 5 终态成绩单）

### 3.1 全量静态、契约与单元测试门禁（本轮实跑）

| 层级 / 检查项 | 实际执行命令 | 实测结果 | 证据等级 |
|---|---|---|---|
| **Schema 迁移校验** | `python scripts/schema_contract.py --check` | **PASS**（27 份迁移版本与校验和一致） | `build` |
| **OpenAPI / HTTP 契约** | `python scripts/generate-api-contract.py --check` | **PASS**（119 条路由零漂移） | `build` |
| **TypeScript API 契约** | `python scripts/generate-ts-api.py --check` | **PASS**（95 schemas / 109 paths 零漂移） | `build` |
| **静态 API 契约与 Schema** | `python scripts/verify-api-contract.py` & `verify-api-schemas.py` | **PASS**（0 错误） | `build` |
| **发布与 DDD 边界门禁** | `python -X utf8 scripts/verify-release.py` | **PASS**（`errors: []`，唯一 `GlobalApiExceptionHandler` 校验通过） | `build` |
| **全仓代码格式** | `npm run format:check --prefix frontend` | **PASS**（Java + Frontend Prettier 零漂移） | `build` |
| **前端 TypeScript 类型检查** | `npm run typecheck --prefix frontend` | **PASS**（`vue-tsc --noEmit` 0 错误） | `build` |
| **前端确定性构建比对** | `python scripts/build-ui-bundle.py --check` | **PASS**（Vite 6.4.5，159 模块，71 份产出） | `build` |
| **工程脚本单元测试** | `python -m pytest scripts/tests -q` | **PASS**（**108 passed**, 0 failed） | `unit` |
| **前端单元测试** | `npm test --prefix frontend` | **PASS**（**175 passed**, 0 failed） | `unit` |
| **Python AI 服务单元测试** | `cd ai-service && python -m pytest -q` | **PASS**（**567 passed**, 0 failed） | `unit` |
| **Java 全量单元测试** | `.\mvnw.cmd "-Dfrontend.skip=true" "-DargLine=-Xmx256m" test` | **PASS**（**Tests run: 746**, Failures: 0, Errors: 0, Skipped: 111 隔离集成用例） | `unit` |

> **承接 Wave 4 已完成之真实隔离集成证据（同提交 `c41ce860`）**：隔离 MySQL 8.0 + 单 Redis Java 集成测试 **126/126 PASS**；真实进程 `scripts/smoke-full.py --check-contract` **291/291 + 6 项 SSE/4xx 探针 PASS**。

### 3.2 Wave 5 新增真实全栈端到端与浏览器探针核验（本轮实跑）

在本地新建隔离数据库 `campus_v4_e2e_e5984f3a`（MySQL 8.0.31，`finally` 中已 `DROP DATABASE` 并核实删除）、独立随机端口单 Redis 实例、临时 FastAPI（`VECTOR_BACKEND=exact`，无外部 LLM Key）及包含 71 份前端打包资源的 `campus-shopping-app.jar` 上实测（证据落盘 `var/verify/wave5-e2e/results.json`）：

1. **Wave 3 新增核心全链路 E2E（7/7 阶段 PASS，`e2e`）**：
   - 管理员登录（返回 `traceId`）→ 商户注册（`HTTP 201`）→ 提交入驻申请（`HTTP 201`）→ 平台审核通过；
   - 商户创建 2 款带完整结构化属性的商品（`ProductAttributesVO`：`flavor=bitter`, `sugarLevel=sugar_free`, `caffeine=high`, `dietaryTags=[vegan,dairy_free,low_fat]`, `scenarios=[study,morning]` + `SkuSpecAttributesVO`：`netVolumeMl=500`, `size=大杯`, `packCount=1`, `unitLabel=杯`，`HTTP 201`）→ 幂等补货 → 上架发布；
   - 消费者浏览种子商品后调用 `GET /api/v1/discovery/home`，目标新品命中推荐且返回真实可解释理由：`{"code":"NEW_ITEM_EXPLORE","label":"新品尝鲜","detail":"近期新上架且契合「无糖」偏好"}`；`GET /api/v1/products/{id}` 核实 `attributes` 与 `specAttributes` 完整持久化返回；
   - 消费者发起 `POST /api/v1/ai/chat`（“帮我推荐一款无糖提神适合自习的大杯美式，预算20元以内”），实测返回 `mode="LOCAL_RETRIEVAL_DEMO"`、`retrievalMode="LOCAL_CHAR_NGRAM_DEMO"`、`budgetMaxCent=2000`、`warning` 显式存在，神经符号核验器精准命中无糖大杯 SKU 并生成有效提案；
   - 确认提案原子加购（`CONFIRMED`）→ 核验购物车 → 幂等结算下单（`HTTP 201` + `traceId`）→ 模拟支付（`PAID`）→ 商户备货与就绪 → 签发旧/新自提凭证 → 旧凭证核销按 Wave 4 规范返回 **`HTTP 422` + `F0001` + `traceId`** → 6 位短码 `quick-verify` 核销完成（`COMPLETED`）。
2. **Playwright 真实 Chromium 浏览器核验（打包 UI 实时服务，`e2e`）**：
   - **7 套皮肤懒加载 + Wave 3 商详 DOM 探针（4/4 PASS）**：实测 4 套消费端皮肤（`taobao` 默认零额外样式注入；`jd` → `consumer-jd.css`、`youpin` → `consumer-youpin.css`、`xiaohongshu` → `consumer-xiaohongshu.css` 均 `loaded: true`）与 3 套后台皮肤（`antd` 默认；`arco` → `admin-arco.css`、`meituan` → `admin-meituan.css` 均 `loaded: true`）；真实 `/#/product/{id}` 页面 DOM 正确渲染结构化属性，全过程 **0 未捕获 JS 异常、0 静态资源 404**。
   - **既有官方 Playwright 脚本实测与诚实记录**：
     - `frontend/tests/live_ui.py`（`SKIP_FINAL_MATRIX=1`）：**13 项真实浏览器核心检查通过**（匿名直达 `/admin` 与 `/admin/products` 登录后回跳、匿名消费者首页、公开/私有 `SecurityFilterChain` 隔离、管理员登录审核页、平台 RAG 实时检索调试、退出会话失效、注册不自动登录、普通用户越权拦截、390×844 移动端零横向溢出、HTTP 零库存/超库存拒购、商户独立启停 SKU 与最后有效 SKU 保护、详情页累计库存拒购，`browserErrors: []`）；在第 14 步 `verify_cart_sku`（`I0001` 422 拒购后点击 `aria-label="减少"` 按钮）因 `ProductDetail` 状态刷新重置 `quantity=1` 导致按钮禁用而超时，记录为已知测试/交互跟进项；
     - `frontend/tests/suite_shell_and_contracts.py`（6/6 未通过）：因 Wave 1 已将 `campus-shopping-app/src/main/resources/static/` 构建产物移出 Git，该离线测试脚本仍硬编码读取原 `static/` 目录而返回 404，待后续将路径更新至 `target/generated-ui`（本轮 Wave 5 严守仅提交文档范围，不篡改代码或跳过断言）。

### 3.3 首页推荐五策略 × 四切片双冷启动对照实验（本轮实跑）

执行 `python scripts/evaluate-home-recommendations.py`（固定种子 `20261201`，`K=8`，60 件商品含 12 件零历史新品，100 名用户含 80 名温启动用户与 20 名零历史冷启动用户，51 名用户的留出购买命中新品切片；SQL 直接解析自生产 `icatalogquerydao_mapper.xml`）：

| 策略 | `all`（100 人）<br>P@8 / R@8 / NDCG@8 / Cov | `warm`（80 人）<br>P@8 / R@8 / NDCG@8 | `cold_user`（20 人）<br>P@8 / R@8 / NDCG@8 | `new_item`（51 人 / 12 新品）<br>P@8 / New-Item R@8 / NDCG@8 / 曝光率 |
|---|---:|---:|---:|---:|
| `popular`（热门基线） | 0.0300 / 0.1200 / 0.0766 / 0.2167 | 0.0328 / 0.1313 / 0.0833 | 0.0187 / 0.0750 / 0.0500 | 0.0000 / **0.0000** / 0.0000 / 0.0000 |
| `item_cf`（传统协同过滤） | 0.0275 / 0.1100 / 0.0652 / 0.7833 | 0.0297 / 0.1187 / 0.0690 | 0.0187 / 0.0750 / 0.0500 | 0.0000 / **0.0000** / 0.0000 / 0.0000 |
| `content_basic`（类目+价位） | 0.0512 / 0.2050 / 0.1401 / 1.0000 | 0.0594 / 0.2375 / 0.1626 | 0.0187 / 0.0750 / 0.0500 | 0.0343 / 0.2255 / 0.1357 / 0.1825 |
| `content_attr`（加入结构化属性） | **0.0575** / **0.2300** / 0.1488 / 1.0000 | **0.0672** / **0.2687** / **0.1735** | 0.0187 / 0.0750 / 0.0500 | 0.0392 / 0.2353 / 0.1431 / 0.1737 |
| **`hybrid_v4`（属性混合+新品探索）** | 0.0550 / 0.2200 / **0.1490** / **1.0000** | 0.0625 / 0.2500 / 0.1693 | **0.0250** / **0.1000** / **0.0676** | **0.0441** / **0.2745** / **0.1888** / **0.2500** |

> **关键学术结论**：传统 `popular` 与 `item_cf` 在新商品冷启动切片上存在完全“冷启动盲区”（New-Item Recall@8 与曝光率均为 `0.0000`）；引入结构化属性 Jaccard 相似度（`content_attr`）将全局 Recall@8 提升至 `0.2300`、新品 Recall@8 提升至 `0.2353`；进一步叠加新品探索槽位的 `hybrid_v4` 在全局保持最高 NDCG@8（`0.1490`）与 `100%` 目录覆盖率的同时，将 **新用户冷启动 Recall@8 提升 +33.3%**（`0.0750 → 0.1000`），**新商品冷启动 Recall@8 提升至 `0.2745`（NDCG@8 `0.1888`，新品曝光率 `25.00%`）**。

### 3.4 Exact 1k 向量基准冒烟实测数据（本轮实跑）

执行 `python -m evaluation.vector_bench --track synthetic_scale --scales 1000 --dim 256 --backends exact --min-queries 200 --qps-duration-sec 0.5 --output-dir ../var/verify/wave5-vector-bench --run-id wave5-exact-1k`（宿主机 20 核 / 32 GB RAM，Python 3.11.9 / NumPy 2.3.5，严格标记为合成轨道 `dataOrigin: synthetic_scale`）：

| 规模 (N) | 过滤档位 | 后端 | ANN Recall@10 | 纯检索 P50 / P95 / P99 (ms) | QPS (c=1) | 索引构建 (ms) | 失效延迟 P50 (ms) | 冷启动 (ms) | Peak RSS (MB) |
|---:|---|---|---:|---:|---:|---:|---:|---:|---:|
| 1,000 | `unfiltered` | `exact` | `1.0000` | `0.08 / 0.08 / 0.15` | `12,162.38` | `0.69` | `0.077` | `1.46` | `62.66` |
| 1,000 | `medium_selectivity` | `exact` | `1.0000` | `0.04 / 0.05 / 0.06` | `20,493.37` | `0.69` | `0.077` | `1.46` | `64.51` |
| 1,000 | `high_selectivity` | `exact` | `1.0000` | `0.48 / 0.83 / 1.42` | `1,856.04` | `0.69` | `0.077` | `1.46` | `64.51` |

### 3.5 严格诚实的 `not verified` 边界清单

| 未验证项 | 当前状态 | 客观原因与后续计划 |
|---|---|---|
| **真实外部付费 LLM / Embedding API 在线评测** | `not verified` | 本轮隔离验收未注入外部 API 密钥，AI 导购走 `LOCAL_RETRIEVAL_DEMO` 降级路径（降级行为与元数据已实测通过）；论文第 5 章阶段再接入真实外部模型采集 RAGAS 端到端指标 |
| **真实 Milvus 集群 10k / 100k / 1M 梯度对照压测** | `not verified` | 本机未启动 Docker/Milvus 实例；Milvus 适配代码与 `vector_bench` 均已通过单元测试，待阶段三启动独立 Milvus 容器后执行完整 Track A/B 规模对照 |
| **七牛云公网真实对象上传与外链回源** | `not verified` | 本轮未启用外部七牛云 AK/SK，仅静态与单测覆盖 `QiniuObjectGateway` 及签名校验 |
| **多 Java/Python 实例高并发混沌压测** | `not verified` | 本轮为单机隔离单实例全栈验证；多副本分布式锁/故障注入需独立压测窗口 |
| **完整 `live_final_matrix.py` 与离线 `suite_*.py`** | `not verified`（部分已知差异） | 见 3.2 节：`live_ui.py` 通过 13 项后在 `I0001` 重置数量交互处超时；`suite_shell_and_contracts.py` 仍指向已移出 Git 的 `static/` 目录，需作为后续独立测试脚本维护项修复 |

---

## 四、《开题报告》逐节同步更新建议清单

> **使用说明**：请对照开题报告 Word 原稿（《基于 Spring Boot 的校园智能导购商品交易系统设计与实现》）以及本目录早期文档（如 [05-OPENING-REPORT-REVISION-AND-ALIGNMENT.md](05-OPENING-REPORT-REVISION-AND-ALIGNMENT.md) 与 [06-DUAL-REDIS-AND-ANTI-ABUSE-DEFENSE.md](06-DUAL-REDIS-AND-ANTI-ABUSE-DEFENSE.md) 中关于**双 Redis、SQLite、44/46 表、HTTP 200 错误包装**的旧口径），按以下 6 节逐项同步修订，确保**开题报告、中期检查与 v4 终态源码 100% 口径一致**。

### 4.1 关键口径变更对照表（旧开题/旧手册 → v4 终态）

| 同步主题 | 原开题/早期手册口径（已过时） | v4 终态真实口径（请更新为此） |
|---|---|---|
| **模块与数据表规模** | 44/52 张表（含旧 AI 路由与 Outbox 表）、21/22 份迁移、102/111 条路由 | **小傅哥 7 模块 DDD 架构不变**；**46 张 MySQL 权威表**（从基线 52 张净减 6 张）、**27 份不可变迁移**、**119 条 OpenAPI 路由**（17 个 Controller 实现 17 个 `I*Api` + 4 个独立协议 Endpoint） |
| **Redis 架构** | 物理隔离双 Redis（`redis-security` + `redis-cache`） | **单 Redis 安全收敛架构**（`maxmemory 256mb` + `volatile-lfu` + 键基数/TTL 硬上限 + **75% 内存水位缓存写熔断**保护安全会话与风控零驱逐） |
| **向量检索与 Python 状态** | Python 进程内 SQLite 存知识切片 + 异步 Outbox/Checkpoint/`ProductVectorSyncJob` 同步 Milvus | **Exact + Milvus 双运行模式（`VECTOR_BACKEND=exact\|milvus`）** + **Python 完全无状态（零 SQLite、`campus_ai_ro` 只读投影）** + **MySQL 权威向量表与轻量版本状态机补偿器（`VectorSyncCompensator`）** |
| **AI 导购与商品属性** | 纯文本/正则规则解析商品规格与预算 | **商品/SKU 两级受控结构化属性**（`ProductAttributesVO` + `SkuSpecAttributesVO`）+ **神经符号 v2 四阶段流水线**（核心 2,263 行：意图解析 → 混合 RRF 检索 → 确定性符号核验与分支定界组合求解 → Java/MySQL 实时复验） |
| **首页个性化推荐** | 四策略（热门、基础内容、Item-CF、混合）仅区分有历史/冷启动用户 | **五策略（新增 `content_attr` 与 `hybrid_v4`）× 四切片（新增 `new_item` 新商品冷启动与 `cold_user` 新用户冷启动双冷启动对照）**，输出可解释推荐理由 |
| **HTTP 错误与 SSE 协议** | Controller 捕获异常返回 HTTP 200 + 业务码，禁用全局异常处理器 | **唯一 `@RestControllerAdvice`（`GlobalApiExceptionHandler`）** + **45 项 `ResponseCode` 1:1 映射标准 HTTP 2xx/4xx/5xx** + **全链路 `traceId`** + **SSE 建流前 JSON 错误 / 建流后流内 `event: error` 两阶段隔离** |

### 4.2 逐节可直接替换的段落级学术文案

#### 第 1 节：研究内容与总体架构描述（对应开题报告“主要研究内容 / 技术路线”）

> **可直接替换段落**：  
> 本系统围绕校园多商户到店自提交易场景，采用“Java 17 / Spring Boot 3.4.3 模块化单体 + Python 3.11 / FastAPI 无状态智能导购辅助服务 + Vue 3 多主题前端”的双栈架构。后端严守领域驱动设计（DDD）七模块六边形依赖倒置结构（`types / api / domain / case / infrastructure / trigger / app`），以 MySQL 8.0（46 张分域权威数据表与 27 份不可变迁移）作为唯一交易与向量权威事实源，配合单 Redis 实例承担分布式会话、限流防爬、延迟关单与展示缓存职责；通过 `volatile-lfu` 淘汰策略、榜单/共购/向量缓存键基数与 TTL 硬上限以及 75% 内存水位缓存写熔断机制，在精简部署运维复杂度的同时保障登录态与风控状态不被缓存挤占。前端支持消费端 4 套与后台 3 套共 7 套主题皮肤按需拆包懒加载，构建产物不纳入版本控制。

#### 第 2 节：双模式向量检索与轻量一致性同步机制（对应开题报告“拟解决的关键问题 / 系统设计”）

> **可直接替换段落**：  
> 为兼顾校园轻量化部署与规模化语义检索对照研究需求，系统设计了基于配置切换的 **Exact + Milvus 双运行模式向量检索架构**（`VECTOR_BACKEND=exact|milvus`）。两种模式严格共用 MySQL 权威商品/知识事实源、统一 Embedding 维度、统一 Java↔Python 检索协议、统一权限与属性过滤语义及统一 BM25+RRF（$k=60$）混合融合逻辑：Exact 模式在无 Milvus 依赖环境下，由无状态 Python 服务通过受限只读数据库投影加载 MySQL 持久化的 L2 归一化向量并执行内存精确余弦计算；Milvus 模式保留原生 HNSW/IVF 近似最近邻检索与元数据下推过滤，并支持 `fail_fast` / `fallback_to_exact` 显式降级策略与元数据透明回传。数据同步方面，系统摒弃了传统 Outbox 与进程内 SQLite 跨库双写，采用基于单调版本号（`source_version`）、规范内容摘要（`content_hash`）与条件乐观锁的 6 态轻量补偿状态机（`VectorSyncCompensator`），完整覆盖新增、修改、下架即刻失效、外部 API 失败指数退避、Milvus 宕机复用 `EMBEDDED` 向量恢复、乱序防旧覆盖与模型维度变更重建 7 类一致性场景。

#### 第 3 节：商品结构化属性与神经符号 v2 智能导购（对应开题报告“智能导购关键技术”）

> **可直接替换段落**：  
> 针对通用大语言模型在电商导购中易出现价格/库存幻觉、忽略否定规格与组合超预算的问题，系统在商品与 SKU 两级引入受控结构化属性模型（商品级涵盖口味、糖度、咖啡因、饮食禁忌、适用场景、核心特性等 8 类规范键；SKU 级涵盖净含量、规格尺寸、件数与单位等 8 类规范键），并在 Python 侧构建约 2,263 行核心代码的 **神经符号（Neuro-Symbolic）v2 四阶段导购流水线**：首先解析预算上下界、数量、结构化属性与正负向规格约束；随后执行全目录词面 BM25 与 Exact/Milvus 语义两级 RRF 混合召回及轻量属性重排；再由确定性符号核验器与分支定界组合求解器完成硬约束校验，满足不了需求时主动澄清而不静默替换规格；最终所有候选提案均须经 Java/MySQL 实时复验价格版本、可售库存及多租户知识访问权限，用户显式确认后仅加入购物车，AI 始终保持零交易写权限。当外部大模型未配置或超时不可用时，系统平滑降级为本地混合检索模式并显式标注 `LOCAL_RETRIEVAL_DEMO` 与告警提示，确保商城核心交易链路不受阻断。

#### 第 4 节：首页混合推荐与双冷启动对照实验方案（对应开题报告“推荐算法与实验评估”）

> **可直接替换段落**：  
> 首页主动发现推荐与会话式智能导购形成互补：系统在生产级 SQL 排序框架中融合商品类目/价位特征、结构化属性 Jaccard 相似度、基于用户交互的归一化物品协同过滤（Item-CF）以及新商品探索槽位（`hybrid_v4`），并在首页接口输出面向学生的可解释推荐理由（如“新品尝鲜 · 近期新上架且契合「无糖」偏好”）。离线评估采用同一批时间切点隔离的校园交互快照，在温启动用户（`warm`）、新用户冷启动（`cold_user`）与新商品冷启动（`new_item`）切片上对照 `popular`、`item_cf`、`content_basic`、`content_attr` 与 `hybrid_v4` 五组策略。初步模拟实验表明，传统热门与协同过滤在零历史新品上存在完全冷启动盲区（New-Item Recall@8 为 `0.0000`），而 `hybrid_v4` 在维持 `100%` 目录覆盖率与最高全局 NDCG@8（`0.1490`）的同时，将新用户冷启动 Recall@8 提升 33.3%（`0.0750 → 0.1000`），并将新商品冷启动 Recall@8 提升至 `0.2745`（新品曝光率 `25.00%`）。

#### 第 5 节：标准 RESTful HTTP 协议、统一错误码与 SSE 异常隔离（对应开题报告“接口规范与工程质量保障”）

> **可直接替换段落**：  
> 为消除历史“HTTP 200 包装业务错误”导致的可观测性失真与多处异常样板重复，系统遵循 RESTful 协议分层原则，在触发层设立唯一全局异常处理器（`GlobalApiExceptionHandler`），将 45 项业务与协议错误码（`ResponseCode`）1:1 映射至标准 HTTP 状态码（`200/201/204/400/401/403/404/405/406/409/413/415/422/429/500/503`），实现传输协议语义与细粒度业务错误码解耦。全部接口与前置安全过滤器统一输出脱敏 JSON 信封并携带全链路 `traceId`（与响应头 `X-Request-ID`/`traceparent` 对齐），严禁泄露堆栈、SQL 或敏感凭据。对于 AI 导购流式接口与实时通知流（SSE），严格执行两阶段异常隔离：建立流连接前的鉴权、限流与参数错误返回标准 HTTP `4xx/5xx` JSON 响应；响应头提交后流内异常统一经结构化 `event: error` 事件安全终止，绝不二次改写已提交 HTTP 状态码。

#### 第 6 节：答辩可能追问的 v4 演进专项 Q&A（可直接收入答辩手卡）

1. **Q：开题早期材料里写的是物理双 Redis，为什么最终系统收敛成了单 Redis？不会把登录 Session 踢掉吗？**
   - **答**：双 Redis 隔离确实是高配大厂方案，但在校园多商户体量下维护两套连接池、双密码和双实例运维成本过高。v4 回归第一性原理收敛为单 Redis，但并没有牺牲安全性：我们通过三层硬防线解决混部驱逐问题——（1）实例设为 `volatile-lfu`，仅淘汰带 TTL 的可再生缓存；（2）给热销榜、热搜词、共购矩阵与 Embedding 缓存全部加上严格的基数上限和较短 TTL；（3）在客户端实现 **75% 内存水位缓存写熔断**，一旦 `used_memory / maxmemory ≥ 0.75`，展示缓存和推荐缓存直接 Fail-Open 跳过写入，确保 Session、限流、分布式锁与 6 位核销码零驱逐。
2. **Q：为什么没有把 7 个 Maven 模块合并成一个单模块？也没有把 Milvus 删掉？**
   - **答**：我们在 ADR-026 和 ADR-027 中专门做过工程权衡：第一，7 模块 DDD 边界已经过长期打磨且有 `ArchitectureFitnessTest` 与 `verify-release.py` 守卫，`types`/`api` 零 Spring 依赖非常干净，强行合一反而破坏分层清晰度且产生大面积无收益改动；第二，保留 Milvus 并新增 Exact 模式作为平等基线（`VECTOR_BACKEND=exact|milvus`），既保证了本地/答辩现场零 Milvus 依赖开箱即用，又保留了 10 万～百万级 ANN 扩展能力和论文第 5 章 Exact vs Milvus 对照实验价值。
3. **Q：你们把 AI 导购从 2 万多行精简下来，核心逻辑怎么保证不丢准确率？**
   - **答**：Wave 3 并不是简单删功能，而是把以前脆弱的硬编码中文正则词表升级为“**商品/SKU 两级受控结构化属性 + 2,263 行神经符号 v2 核心**”。商品属性在入库时就通过领域值对象校验为规范字典（如 `sugarLevel=sugar_free`、`netVolumeMl=500`），导购阶段用确定性符号核验器和分支定界求解器做硬约束校验，再由 Java/MySQL 实时复验价格与库存；同时用 567 项 Python 单元测试与隔离全栈端到端测试兜底，代码更精简但语义更严格。

---

## 五、分支统一与 `codex/genui-x` 归档决议（2026-12-17）

> 完整审计台账、原主工作区未追踪开题资料保护清单与收口命令见 [BRANCH-CONSOLIDATION-20261217.md](../architecture/BRANCH-CONSOLIDATION-20261217.md)。

1. **唯一演进主线**：确立 `refactor/first-principles-v4` 为唯一开发与发布主线。经实测，`main`（`d9c7d0d8`）与 `codex/commercial-instant-retail-v3`（`03f7e897`）均严格为 `refactor/first-principles-v4` 的直系祖先（`main...v4` 计数为 `0 / 44`），可在并行 Lane A 样式移植与浏览器 E2E 汇合后，通过 `git merge --ff-only` 无损合入 `main`。
2. **`codex/genui-x` 归档不回并**：`codex/genui-x`（`f3849bf6`，worktree `G:/develop/campus-shopping-genui-x`）自 `a7a88b36`（PR #122，早于 `167f727e`）分叉，包含 5 个竞争性 PoC 实验提交（`86efb9ef`、`74c8b7d1`、`fcbb7ece`、`9a2d9a52`、`f3849bf6`），落后 `v4` 63 个提交且仍修改已废弃的 `Guide.js` 与已移出 Git 的 `static/` 副本；其生产能力已由主线 GenUI v2（`genui_stream.py` + `GenUiBlockHydrator` + `frontend/src/components/genui/*`）精简覆盖。决议打附注归档标签 `archive/genui-x-pre-v4` 永久留痕研究过程后移除临时 worktree 与冗余分支，**不回并主线**。
3. **主工作区开题资料零误删红线**：`G:/develop/campus-shopping` 为主仓库 `.git` 目录所在处，包含 `docs/thesis/` 下未追踪的开题答辩 PPT、逐字稿与本地私有配置；收口切回 `main` 时严禁删除该目录或执行 `git clean -fd`/`-fdx`，仅按精确路径清理已移植完成的 15 个已追踪脏文件。

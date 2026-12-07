# 全栈架构演进参考（Wave 3 · 2026-12-06）

> **权威定位**：本文档承接 [SYSTEM-EVOLUTION-WAVE2-20261206.md](SYSTEM-EVOLUTION-WAVE2-20261206.md)，记录校园智能导购及商品交易平台在 Wave 3（9 轨并行架构内聚收敛、多级韧性强化与混沌/性能门禁建设）中的演进脉络、边界不变量与可复现验证命令。基础架构与业务规格继续以 [system-architecture.md](system-architecture.md)、[decisions.md](decisions.md)、[RELEASE-01.md](../specs/RELEASE-01.md) 及 [AGENTS.md](../../AGENTS.md) 为准。

---

## 1. Wave 3 演进目标与 9 轨工程全景

在 Wave 1/2 完成两阶段受控流式导购、W3C `traceparent` 链路追踪、L1/L2 多级缓存与基础架构适应度门禁后，Wave 3 聚焦 **高并发故障隔离、热点模块职责内聚、跨语言检索/运行时韧性、前端视图模块化与混沌/性能确定性门禁** 九大工程轨道：

```mermaid
flowchart TB
    subgraph FE["Track 3H · Vue 3 前端交互层"]
        Pages["消费首页 (Home.js) / 平台治理台 (Platform.js) SFC 模块化 · 零 v-html"]
        Panels["ObservabilityPanel.vue / AuditLogPanel.vue / GuideComposer.vue"]
    end

    subgraph Edge["Track 3D & 3E · 安全过滤链与平台治理边界"]
        Sec["Session + CSRF + CSP/COOP/CORP + 请求体限额 + 反爬限流"]
        Gov["平台治理与可观测性 API (Observability / Audit / Redis 遥测)"]
        Media["MediaAssetEndpoint (/media/qiniu) 资产校验与私有桶短时签名重定向"]
    end

    subgraph Core["Track 3B & 3C · 用例编排与领域状态机"]
        Stream["AiStreamEndpoint + ShoppingAiCaseImpl (Propagation.NEVER + 600s 租约)"]
        Trade["OrderAggregate / AfterSaleAggregate 强类型状态机与字典序锁"]
    end

    subgraph Infra["Track 3A & 3B · Redis 职责拆分与网关熔断"]
        RedisHub["CampusRedisHub / DisplayCache (L1 微 TTL + 单飞合流) / OrderDelayCoordinator"]
        Gateway["AiGatewayService + DownstreamCircuitBreaker + AgentRuntimeGateway"]
    end

    subgraph PyAI["Track 3F & 3G · Python RAG 精度与运行时韧性"]
        RAG["slot_tracker (track_slots) + 加权 RRF + 交叉特征重排 + MMR 多样性"]
        Runtime["provider.py / milvus_rest.py / agent_runtime.py / redis_cache.py"]
    end

    subgraph Gates["Track 3I · 混沌故障注入与性能微基准门禁"]
        Chaos["ChaosFaultInjectionIntegrationTest (5 大回环混沌与浸泡场景)"]
        Perf["benchmark-wave3-perf.py + test_wave3_gates.py"]
    end

    FE --> Sec
    Sec --> Gov
    Sec --> Media
    Sec --> Stream
    Sec --> Trade
    Stream --> Gateway
    Trade --> RedisHub
    Gateway --> RAG
    RAG --> Runtime
    Chaos -.->|故障注入验证| Gateway
    Chaos -.->|单飞防雪崩与高基数攻击验证| RedisHub
    Chaos -.->|分位精度与 Prometheus 语法验证| Gov
    Perf -.->|吞吐 / SSE TTFB / 缓存加速比 SLO 门禁| Edge
```

---

## 2. 九大工程轨道职责边界与代码锚点

### 2.1 Track 3A：Redis Hub 职责解耦与多级缓存韧性

- **架构演进**：围绕 [CampusRedisHub.java](../../campus-shopping-infrastructure/src/main/java/cn/bugstack/ai/infrastructure/redis/CampusRedisHub.java)、[DisplayCache.java](../../campus-shopping-infrastructure/src/main/java/cn/bugstack/ai/infrastructure/redis/DisplayCache.java)、[OrderDelayCoordinator.java](../../campus-shopping-infrastructure/src/main/java/cn/bugstack/ai/infrastructure/redis/OrderDelayCoordinator.java) 与 [RedisClients.java](../../campus-shopping-infrastructure/src/main/java/cn/bugstack/ai/infrastructure/redis/RedisClients.java)，收敛双 Redis（`security` 安全状态实例 vs `cache` 展示缓存实例）的职责边界，严格遵循 [SDD-REDIS-12.md](../specs/SDD-REDIS-12.md)。
- **关键不变量**：`DisplayCache` 采用进程内微 TTL L1（防御性反序列化 JSON 独立副本防止调用方可变污染）、256 分片失效纪元（`evictEpochs` 关闭 L2 驱逐往返期间的旧值回填窗口）与进程内有界单飞合流（`FlightHandle`）；Redis L2 瞬时不可用时自动在本地合流回源 MySQL，绝不引发数据库雪崩或覆盖已提交交易事实。

### 2.2 Track 3B：AI 流式传输与下游网关韧性加固

- **架构演进**：[AiStreamEndpoint.java](../../campus-shopping-trigger/src/main/java/cn/bugstack/ai/trigger/http/AiStreamEndpoint.java)、[AiGatewayService.java](../../campus-shopping-infrastructure/src/main/java/cn/bugstack/ai/infrastructure/gateway/AiGatewayService.java)、`DownstreamCircuitBreaker.java`（后于 Phase 1.2 演进为 [GatewayCircuitBreaker.java](../../campus-shopping-infrastructure/src/main/java/cn/bugstack/ai/infrastructure/gateway/GatewayCircuitBreaker.java)）、[ShoppingAiCaseImpl.java](../../campus-shopping-case/src/main/java/cn/bugstack/ai/cases/shoppingai/impl/ShoppingAiCaseImpl.java) 与 [CandidateResolver.java](../../campus-shopping-case/src/main/java/cn/bugstack/ai/cases/shoppingai/impl/CandidateResolver.java) 协同强化两阶段流式导购（详见 [SDD-AI-STREAMING-13.md](../specs/SDD-AI-STREAMING-13.md)）。
- **关键不变量**：
  1. `StreamChunkQueue` 维持 64 窗口异步背压、UTF-8 跨网络分片流式解码与单行 65536 字符 / 单事件 1,000,000 字符内存护栏；任何中途断流、畸形 JSON 帧或 `failed` 事件均立即取消底层订阅并归还 [IAiResourceRepository.java](../../campus-shopping-domain/src/main/java/cn/bugstack/ai/domain/shoppingai/adapter/repository/IAiResourceRepository.java) 准入槽位。
  2. `DownstreamCircuitBreaker` 按 `recall`、`query`、`product_search`、`index` 四类能力独立维护滑动窗口熔断与 `HALF_OPEN` 单探测并发门控；400/422 输入拒绝经 `releaseNeutral` 释放，不误触发下游健康熔断。
  3. AI 长调用全程处于无数据库事务边界（`Propagation.NEVER`），通过 600 秒 `turn_token` 租约在短事务内原子落库消息与提案。

### 2.3 Track 3C：订单与售后领域状态机严密化

- **架构演进**：在 [OrderAggregate.java](../../campus-shopping-domain/src/main/java/cn/bugstack/ai/domain/trading/model/aggregate/OrderAggregate.java)、[AfterSaleAggregate.java](../../campus-shopping-domain/src/main/java/cn/bugstack/ai/domain/trading/model/aggregate/AfterSaleAggregate.java)、[OrderController.java](../../campus-shopping-trigger/src/main/java/cn/bugstack/ai/trigger/http/OrderController.java)、[AfterSaleController.java](../../campus-shopping-trigger/src/main/java/cn/bugstack/ai/trigger/http/AfterSaleController.java) 与 [OrderExpiryJob.java](../../campus-shopping-trigger/src/main/java/cn/bugstack/ai/trigger/job/OrderExpiryJob.java) 中收紧交易、履约自提与售后争议裁决的合法状态迁移闭环。
- **关键不变量**：领域聚合强制使用强类型 `*EnumVO` 守护状态转换，拒绝非法重入或越态核销/退款；多 SKU 结算与库存释放严格遵守字典序升序加锁（见 [lock-ordering.md](lock-ordering.md) 与 [transactions-and-events.md](transactions-and-events.md)），Controller 层不编排跨领域规则。

### 2.4 Track 3D：平台治理全景观测与只读审计闭环

- **架构演进**：由 [ObservabilityController.java](../../campus-shopping-trigger/src/main/java/cn/bugstack/ai/trigger/http/ObservabilityController.java)、[ObservabilityMetricsEndpoint.java](../../campus-shopping-trigger/src/main/java/cn/bugstack/ai/trigger/http/ObservabilityMetricsEndpoint.java)、[ObservabilityMetricsRegistry.java](../../campus-shopping-trigger/src/main/java/cn/bugstack/ai/trigger/http/ObservabilityMetricsRegistry.java)、[AuditController.java](../../campus-shopping-trigger/src/main/java/cn/bugstack/ai/trigger/http/AuditController.java)、[DiscoveryController.java](../../campus-shopping-trigger/src/main/java/cn/bugstack/ai/trigger/http/DiscoveryController.java) 与 [MerchantApplicationController.java](../../campus-shopping-trigger/src/main/java/cn/bugstack/ai/trigger/http/MerchantApplicationController.java) 构成平台管理员治理观测面。
- **关键不变量**：全部 `/api/v1/admin/**` 端点强制执行领域 `requireAdmin` 校验；`ObservabilityMetricsRegistry` 严格限制最多 `128` 个路由桶与 `64` 个自定义计数器，动态实体 ID 归一化为 `{id}`、超限或含控制字符路径归入 `/_other` 溢出桶，杜绝高基数路径攻击导致的内存膨胀与 Prometheus 标签注入。

### 2.5 Track 3E：纵深防御安全边界与媒体资产加固

- **架构演进**：涵盖 [SessionSecurityConfig.java](../../campus-shopping-app/src/main/java/cn/bugstack/ai/config/SessionSecurityConfig.java)、[ProductionSecurityGuard.java](../../campus-shopping-app/src/main/java/cn/bugstack/ai/config/ProductionSecurityGuard.java)、[PublicAntiCrawlerFilter.java](../../campus-shopping-trigger/src/main/java/cn/bugstack/ai/trigger/http/PublicAntiCrawlerFilter.java)、[RequestBodyLimitFilter.java](../../campus-shopping-trigger/src/main/java/cn/bugstack/ai/trigger/http/RequestBodyLimitFilter.java) 与 [MediaAssetEndpoint.java](../../campus-shopping-trigger/src/main/java/cn/bugstack/ai/trigger/http/MediaAssetEndpoint.java)（图片存储约定见 [QINIU-IMAGES.md](../operations/QINIU-IMAGES.md)）。
- **关键不变量**：同源 `HttpOnly` Cookie Session + 登录/注册在内全写操作 CSRF 保护、`CSP`/`Permissions-Policy`/`COOP`/`CORP` 安全响应头、请求体尺寸硬上限、基于真实连接源地址的分层配额限流，以及媒体资源路径穿越拦截与受控下载域白名单。

### 2.6 Track 3F：Python 原理级 RAG 检索精度增强

- **架构演进**：在 [retrieval.py](../../ai-service/app/retrieval.py)、[ranking.py](../../ai-service/app/ranking.py)、[reranker.py](../../ai-service/app/reranker.py)、[slot_tracker.py](../../ai-service/app/slot_tracker.py)、[sku_constraints.py](../../ai-service/app/sku_constraints.py) 与 [engine.py](../../ai-service/app/engine.py) 中深化混合检索与约束过滤精度（设计细节见 [rag-design.md](../ai/rag-design.md)）。
- **关键不变量**：多轮对话预算、规格偏好/排除与套餐组合意图经确定性槽位状态机提取；通道加权 RRF、零依赖交叉特征重排与品类多样性 MMR 排序仅产出检索候选与推荐建议，最终可售性、实时价格与可用库存始终由 Java + MySQL 核验裁决。

### 2.7 Track 3G：Python 供应商、Milvus 与受控 Agent 运行时韧性

- **架构演进**：覆盖 [provider.py](../../ai-service/app/provider.py)、[milvus_rest.py](../../ai-service/app/milvus_rest.py)、[agent_runtime.py](../../ai-service/app/agent_runtime.py)、[agent_provider.py](../../ai-service/app/agent_provider.py)、[redis_cache.py](../../ai-service/app/redis_cache.py) 及 Java 侧 [AgentRuntimeGateway.java](../../campus-shopping-infrastructure/src/main/java/cn/bugstack/ai/infrastructure/gateway/AgentRuntimeGateway.java)。
- **关键不变量**：Java→Python Agent 内部轮次强制校验 `X-Agent-Capability-Digest` 与 `HMAC-SHA256` 签名；瞬态 `502/503/504` 或连接前传输异常最多执行单次短退避有界重试，非 2xx 下游响应体直接丢弃不解析、不透传；Milvus 商品向量与 `redis_cache.py` 缓存异常保持受控降级，知识索引完成严格匹配 `index_attempt` 且失败不更新成功时间。

### 2.8 Track 3H：消费首页与平台治理前端 Vue 3 组件化演进

- **架构演进**：围绕 [frontend/src/pages](../../frontend/src/pages)（含 `Home.js` 消费导购首页与 `Platform.js` 平台治理后台视图的 Vue 3 SFC 组件化重构）及 [ObservabilityPanel.vue](../../frontend/src/components/ObservabilityPanel.vue)、[AuditLogPanel.vue](../../frontend/src/components/AuditLogPanel.vue)、[PlatformApplicationReview.vue](../../frontend/src/components/PlatformApplicationReview.vue)、[GuideComposer.vue](../../frontend/src/components/GuideComposer.vue) 推进高内聚视图演进（前端规范见 [FRONTEND.md](../development/FRONTEND.md)）。
- **关键不变量**：`frontend/src` 全目录严格保持零 `v-html` 指令以根除 DOM XSS 注入面；跨页面切换通过 [request-scope.js](../../frontend/src/services/request-scope.js) 取消陈旧异步请求；所有前端源码变更经 `python scripts/build-ui-bundle.py` 与 `--check` 生成确定性静态产物。

### 2.9 Track 3I：混沌故障注入集成套件与微基准性能门禁

- **架构演进**：新增 [ChaosFaultInjectionIntegrationTest.java](../../campus-shopping-app/src/test/java/cn/bugstack/ai/test/commerce/ChaosFaultInjectionIntegrationTest.java)、[benchmark-wave3-perf.py](../../scripts/benchmark-wave3-perf.py) 与 [test_wave3_gates.py](../../scripts/tests/test_wave3_gates.py)，在无需外部重型基础设施的前提下对核心韧性组件执行确定性故障注入与性能回归校验。
- **核心覆盖场景**：
  1. **AI 502/503 故障风暴与半开恢复**：真实回环 `HttpServer` 触发熔断 `OPEN` 快速失败、受控时钟推进 `HALF_OPEN` 单探测并发隔离、恢复 `CLOSED` 及密钥/下游响应体零泄露验证（含 `AgentRuntimeGateway` 有界单次重试）。
  2. **AI 流式 SSE 畸形与断流混沌**：覆盖畸形 JSON 数据帧、中途 `failed` 事件、半截断流 TCP 强关与损坏 `proposal_preview` 帧忽略恢复，验证零挂起与准入槽位零泄漏。
  3. **DisplayCache Redis 宕机并发冲击**：模拟 Redis L2 持续抛错下 16 并发线程冲击冷键与过期热键，验证进程内单飞合流将回源压缩至严格单次，以及 Redis 恢复后的 L2 回填命中。
  4. **可观测性高基数洪峰与分位精度**：注入 500+ 随机路径、畸形 HTTP 方法、超长/超深与控制字符注入路径，验证 `<= 128` 路由桶上限、精确 P50/P95/P99 分位与 Prometheus 文本语法合法性。
  5. **多线程跨组件混合故障浸泡**：12 线程并发混合执行 AI 调用、流式中断、抖动缓存读写驱逐与指标抓取，验证零未捕获异常、零 JVM 死锁与在途计数归零。

---

## 3. Wave 3 自动化验证门禁矩阵

所有门禁默认仅向 `.gitignore` 忽略的 `var/verify/`（或系统临时目录）输出诊断报告，绝不污染受跟踪工作树或 `docs/testing/evidence/`：

| 验证维度 | 门禁资产 | 可复现执行命令 |
|---|---|---|
| **Java 混沌故障注入与架构适应度** | [ChaosFaultInjectionIntegrationTest.java](../../campus-shopping-app/src/test/java/cn/bugstack/ai/test/commerce/ChaosFaultInjectionIntegrationTest.java)、[ArchitectureFitnessTest.java](../../campus-shopping-app/src/test/java/cn/bugstack/ai/test/commerce/ArchitectureFitnessTest.java) | `.\mvnw.cmd -pl campus-shopping-app -am test "-Dfrontend.skip=true" "-Dsurefire.failIfNoSpecifiedTests=false" "-Dtest=ChaosFaultInjectionIntegrationTest,ArchitectureFitnessTest,DddRulesTest,ProductionDomainRulesTest"` |
| **Wave 3 微基准与 SLO 预算门禁** | [benchmark-wave3-perf.py](../../scripts/benchmark-wave3-perf.py) | `python -X utf8 scripts/benchmark-wave3-perf.py --self-test` |
| **Wave 2 + Wave 3 门禁自检与架构卫生** | [test_wave3_gates.py](../../scripts/tests/test_wave3_gates.py)、[test_wave2_architecture_gates.py](../../scripts/tests/test_wave2_architecture_gates.py) | `python -X utf8 -m unittest discover -s scripts/tests -v` |
| **DDD 分层、表归属与全仓静态契约** | [verify-ddd-boundaries.py](../../scripts/verify-ddd-boundaries.py)、[verify-release.py](../../scripts/verify-release.py) | `python -X utf8 scripts/verify-ddd-boundaries.py`<br>`python -X utf8 scripts/verify-release.py` |

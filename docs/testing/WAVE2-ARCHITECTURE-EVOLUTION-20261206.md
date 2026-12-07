# 第二波次（Wave 2）架构演进专项实施与全栈验证报告（2026-12-06）

> 分支：`codex/wave2-architecture-evolution`（基于 Wave 1 合并基线 `perf/full-stack-optimization @ b7937f3`）  
> 实施范围：8 条零重叠隔离研发轨道 + 8 轮独立跨模型对抗式审查与自动修复，合计变更 69 个文件（`+17,116 / -1,066` 行，含 Wave 2 报告前提交 `651c731`），零合并冲突。  
> 结论：**列明范围全栈自动测试、14 项静态/契约/DDD/供应链/脚本门禁、5 套 Chromium Playwright 浏览器契约与隔离真实 MySQL 8.0.31 全量迁移及 `mvnw clean verify`（`605 run / 0 failures / 0 errors / 9 skipped`）全部通过**；双实例 Redis、外部付费 AI/Milvus 联调与生产长稳压测按末节诚实标注为 `NOT_RUN`。

---

## 一、8 条 Wave 2 轨道与独立跨模型审查交付清单

| 轨道 | 合并提交（开发 → 审查认证） | 核心能力与架构演进 | 独立对抗式审查捕获并修复的关键缺陷 |
|---|---|---|---|
| **Track A · 实时推送与 L1/L2 缓存** | `de55c98` → `49dcaf8`（后置联调 `89abc17`、`651c731`） | [RealtimeEventEndpoint.java](../../campus-shopping-trigger/src/main/java/cn/bugstack/ai/trigger/http/RealtimeEventEndpoint.java) 补齐 `Last-Event-ID` 有界环形重放、心跳保活与死连接回收、RBAC 成员重检、敏感键递归脱敏与 `SmartLifecycle` 停机排空；[DisplayCache.java](../../campus-shopping-infrastructure/src/main/java/cn/bugstack/ai/infrastructure/redis/DisplayCache.java) 升级为微 TTL JSON 快照 L1 + Redis L2 + 进程内有界单飞合流与空哨兵；新增 [RealtimeAndCacheResilienceTest.java](../../campus-shopping-app/src/test/java/cn/bugstack/ai/test/commerce/RealtimeAndCacheResilienceTest.java)。 | 修复频道订阅 `computeIfAbsent/computeIfPresent` 并发丢订阅与僵尸连接泄漏；将事件序号生成纳入 `bufferLock` 实现线性化重放水位；修复 `DisplayCache` 单飞失败前摘除顺序竞态、256 分片失效纪元防 L2 回填旧值、损坏 L2 锁内 CAS 自愈；主干合入后补充实例级心跳线程名隔离同 JVM 缓存 Spring 上下文干扰，并对齐预存双 Redis 隔离/并发测试。 |
| **Track B · Python RAG 缓存、多样性与异步 SSE** | `cd0b215` | 新增纪元安全检索缓存 [retrieval_cache.py](../../ai-service/app/retrieval_cache.py)（复合键隔离权限/出口白名单/策略/模型标签，变更推进 `mutation_epoch`，永不缓存 `BM25_DEGRADED`）；[retrieval.py](../../ai-service/app/retrieval.py) 增加混合检索多文档边际递减多样性；[engine.py](../../ai-service/app/engine.py) 与 [observability.py](../../ai-service/app/observability.py) 增补阶段耗时遥测；[main.py](../../ai-service/app/main.py) 升级无轮询抖动 `asyncio.Queue` 真异步 SSE；[pdf_extract.py](../../ai-service/app/pdf_extract.py) 加固边界校验；新增 [test_wave2_async_rag.py](../../ai-service/tests/test_wave2_async_rag.py)。 | 复现并修复 Starlette 预迭代阶段 `OSError`/`ClientDisconnect` 导致的执行门控许可永久泄漏（`_GuardedStreamingResponse`）；修复 ASGI 2.4+ 静默等待期间断连盲区（250ms 探测 + 零抖动即时推流）；将同步 Redis 分布式门控调用卸载至 `asyncio.to_thread` 避免阻塞事件循环。 |
| **Track C · 发现页投影缓存与时段排序** | `6e48ded` → `80580f4` | 发现页热门榜单、公开商品目录与商户经营统计接入显式短 TTL 投影缓存及 `afterCommit` 精准失效；引入校园时段软排序因子（不破坏价格/库存/经营资格实时复验与主过滤语义）；新增 `DiscoveryPerformanceRegressionTest` 覆盖热读收敛、写后失效与 RBAC 优先校验。 | 修复并发写入后的旧投影回填窗口与边界时段排序稳定性，补齐空列表/无销量降级与全量静态门禁回归。 |
| **Track D · 商家经营诊断 API** | `b359866` → `c3d385c` | 新增只读商家经营诊断接口 `GET /api/v1/merchants/{merchantId}/insights?days=1..30`（[IMerchantInsightsApi.java](../../campus-shopping-api/src/main/java/cn/bugstack/ai/api/IMerchantInsightsApi.java)、[MerchantInsightsController.java](../../campus-shopping-trigger/src/main/java/cn/bugstack/ai/trigger/http/MerchantInsightsController.java)、[MerchantInsightsCaseImpl.java](../../campus-shopping-case/src/main/java/cn/bugstack/ai/cases/merchant/impl/MerchantInsightsCaseImpl.java)），提供健康度判定、补货预警清单与中文经营建议；同步 OpenAPI（115 条路由）、中文文档与 [api_response_rules.py](../../scripts/api_response_rules.py)；新增 [MerchantInsightsCaseTest.java](../../campus-shopping-app/src/test/java/cn/bugstack/ai/test/commerce/MerchantInsightsCaseTest.java)。 | 修复 SKU 销量统计闭区间 `[windowStart, generatedAt]` 与订单统计 SQL 半开区间 `[windowStart, generatedAt)` 不一致的真实统计偏差；补齐未登录直调 `AUTH_UNAUTHENTICATED` fail-closed 校验与跨页/跨商户防御性去重过滤。 |
| **Track E · 前端实时流与工作台 UX** | `1d679bc` → `87feab9` | 新增抗断连 SSE 客户端 [realtime-client.ts](../../frontend/src/services/realtime-client.ts)（WHATWG 多行帧解析、`Last-Event-ID` 续传、指数退避与 `401/403` 永久熔断）；新增 [MerchantInsightsPanel.vue](../../frontend/src/components/MerchantInsightsPanel.vue) 经营诊断子页签；拆出 [OrderTimelineDrawer.vue](../../frontend/src/components/OrderTimelineDrawer.vue)；新增无障碍 `Ctrl+K` 快捷命令面板 [QuickCommandBar.vue](../../frontend/src/components/QuickCommandBar.vue)；零新增 npm 依赖、零 `v-html`、全断点零横向溢出。 | 对齐后端规范权限 `dashboard.read` 与禁止错误码 `A0006`（移除不存在的 `statistics.read`）；切换 `merchantId` 时清空跨商户旧诊断快照并取消未决刷新定时器；加固 `realtime-client.ts` 同身份鉴权失败后禁止误重启、非 `text/event-stream` HTTP 200 回退与跨块 `\r`/`\n` 分隔；补齐 `QuickCommandBar` 输入法组词与可编辑元素隔离。 |
| **Track F · 知识库租约恢复与上传安全** | `9b0f1fd` → `05f7e52` | 加固知识文档索引租约接管（过期租约自动换发新 `index_attempt`、活跃租约冲突拒绝、旧尝试完成拒绝覆盖）；新增领域值对象 [KnowledgeUploadPayloadVO.java](../../campus-shopping-domain/src/main/java/cn/bugstack/ai/domain/shoppingai/model/valobj/KnowledgeUploadPayloadVO.java) 校验 `%PDF-[12].[0-9]` 魔数、NUL 字节、严格 UTF-8、2MB/10 万字上限与控制字符；新增 [KnowledgeLifecycleResilienceTest.java](../../campus-shopping-app/src/test/java/cn/bugstack/ai/test/commerce/KnowledgeLifecycleResilienceTest.java)。 | 修复 `ai_document.error` 持久化 Java 堆栈帧导致前端回显内部类名的合规缺陷（详尽堆栈仅留服务端日志，库内仅存安全静态提示）；消除 `KnowledgeController.upload` 在鉴权前提前执行 2MB 解码与重复校验的问题；堵住 `.strip()` 前置绕过边界控制字符与 UTF-16 代理对截断问题。 |
| **Track G · 架构适应度测试与演进文档** | `fa2371c` → `be8ee84` | 新增可执行架构适应度测试 [ArchitectureFitnessTest.java](../../campus-shopping-app/src/test/java/cn/bugstack/ai/test/commerce/ArchitectureFitnessTest.java)（覆盖管理端点鉴权守卫、AI 长调用非事务约束、`I*Api` 契约覆盖、领域边界与日志卫生）；新增脚本门禁对抗自测 [test_wave2_architecture_gates.py](../../scripts/tests/test_wave2_architecture_gates.py)；沉淀 [SYSTEM-EVOLUTION-WAVE2-20261206.md](../architecture/SYSTEM-EVOLUTION-WAVE2-20261206.md)。 | 消除脆弱的重载计数硬编码并扩展全量 `IAiEnginePort` 扫描与早返回鉴权绕过检测；修正架构文档中关于 `OrderExpiryJob`/`OrderDelayCoordinator` 生命周期机制的不准确描述；强化压测自检脏文件检测覆盖未跟踪文件。 |
| **Track H · 环回协议集成与全栈冒烟夹具** | `658b41b` → `221b760` | 新增真实环回 HTTP/SSE/签名协议集成测试 [FullStackGatewayIntegrationTest.java](../../campus-shopping-app/src/test/java/cn/bugstack/ai/test/commerce/FullStackGatewayIntegrationTest.java)；新增 Wave 2 全栈实况/自检冒烟脚本 [smoke-wave2-full.py](../../scripts/smoke-wave2-full.py)。 | 加固测试环回服务器生命周期清理与 3 轮连续浸泡零抖动验证，确保自检 10/10 稳定通过。 |

---

## 二、Benchmark V2 (`campus-shopping-v2`, `local`) Wave 1 → Wave 2 量化对照

固定 `PYTHONHASHSEED=20261031`；调优严格仅面向 `dev` 集，盲测 `test` 留出集（216 例）仅在代码冻结后执行一次只读验证。

| 数据集与实验 | 核心指标 | Wave 1 终版 (`b7937f3`) | Wave 2 终版 (`2d2318d` / `651c731`) | 变化 |
|---|---|---:|---:|---:|
| **`dev` (144 例)** · `K-H` | `documents/ndcg@5` / `evidenceRecall` | `0.8417` / `0.8712` | **`0.8417`** / **`0.8788`** | `0.0000` / **`+0.0076`** |
| **`dev` (144 例)** · `K-H-R` | `documents/ndcg@5` / `evidenceRecall` | `0.8770` / `0.9280` | **`0.8770`** / **`0.9356`** | `0.0000` / **`+0.0076`** |
| **`dev` (144 例)** · `R-RULE` | `requestSuccess` / `constraintPass` | `0.9167` / `1.0000` | **`0.9167`** / **`1.0000`** | 零退化 |
| **`dev` (144 例)** · `S-SSE` | `streamAnswerConsistent` / `firstDelta P50` | `1.0000` / — | **`1.0000`** / **`31.39ms`** | 100% 一致，零抖动推流 |
| **盲测 `test` (216 例)** · `K-H` | `documents/ndcg@5` / `chunks/ndcg@5` | `0.8548` / `0.7821` | **`0.8548`** / **`0.7821`** | 零退化 |
| **盲测 `test` (216 例)** · `K-H-R` | `documents/ndcg@5` / `evidenceRecall` | `0.8662` / `0.8839` | **`0.8662`** / **`0.8839`** | 零退化 |
| **盲测 `test` (216 例)** · `R-RULE` | `requestSuccess` / `constraintPass` | `0.7361` / `0.9915` | **`0.7361`** / **`0.9915`** | 零退化（仍仅 1 例 `case-v2-069`） |
| **盲测 `test` (216 例)** · `S-SSE` | `streamAnswerConsistent` / `firstDelta P50` / `unauthorizedDisclosure` | `1.0000` / — / `0.0000` | **`1.0000`** / **`24.96ms`** / **`0.0000`** | 216/216 完整一致、零越权泄漏 |

---

## 三、已执行的权威全栈验证清单与证据分级

| 证据层级 | 执行命令 | 实测结果 |
|---|---|---|
| **格式 / TS / 前端单测 / UI 构建** (`build` + `unit`) | `npm run format:check --prefix frontend`<br>`npm run typecheck --prefix frontend`<br>`npm test --prefix frontend`<br>`python -X utf8 scripts/build-ui-bundle.py --check` | **全部 PASS**（Prettier 全仓 0 差异、`vue-tsc` 0 错误、前端 **54/54** 单测、UI 构建字节一致） |
| **API / Schema / DDD / Mapper / 供应链 / 压测 / 冒烟 / 脚本自测** (`static` + `unit`) | `python -X utf8 scripts/generate-api-contract.py --check`<br>`python -X utf8 scripts/verify-api-contract.py`<br>`python -X utf8 scripts/verify-api-schemas.py`<br>`python -X utf8 scripts/schema_contract.py --check`<br>`python -X utf8 scripts/verify-ddd-boundaries.py`<br>`python -X utf8 scripts/verify-fix-regressions.py`<br>`python -X utf8 scripts/verify-supply-chain.py`<br>`python -X utf8 scripts/benchmark-load-chaos.py --self-test`<br>`python -X utf8 scripts/smoke-wave2-full.py --self-test`<br>`python -X utf8 -m unittest discover -s scripts/tests -v` | **全部 PASS**（115 条路由与 OpenAPI/中文文档一致、80 项 schema 校验、DDD 边界 0 违例、7 locked images、`smoke-wave2-full.py` **10/10**、`scripts/tests` **63/63**；`verify-release.py` 对全仓 603 个受控 Java 源文件与全部受控文档 0 错误，仅提示未跟踪的用户论文稿） |
| **Python AI 全量单测与 V2 评测** (`unit` + `local-eval`) | `ai-service/.venv/Scripts/python.exe -m pytest -q`（于 `ai-service/`）<br>`PYTHONHASHSEED=20261031 ai-service/.venv/Scripts/python.exe ai-service/evaluate.py --dataset campus-shopping-v2 --split dev/test --profile local --experiments K-B,K-H,K-H-R,R-RULE,S-SSE` | **488 passed, 0 failed**（+14 项 Wave 2 异步 RAG/缓存/门控测试）；`dev` 退出码 `0`（`evidenceRecall` 进一步提升）；盲测 `test` 全指标零退化并诚实保留 `case-v2-069`（退出码 `1`，未对 `test` 调参） |
| **真实浏览器 UI 契约矩阵** (`e2e-contract`) | `frontend/tests/suite_{shell_and_contracts,consumer_catalog,orders_aftersale,guide_and_pagination,permissions_and_regressions}.py` | **27/27 PASS**（5 套 Chromium Playwright 契约套件全绿） |
| **隔离真实 MySQL 8.0.31 迁移 + 全量 Maven `clean verify`** (`integration / real-DB`) | `python -X utf8 scripts/verify-mysql-isolated.py --mysql-bin D:\develop\mysql-8.0.31-winx64\bin --maven G:\develop\campus-shopping\mvnw.cmd --dataset campus-shopping-v2 --output var/verify/w2-final-mysql-isolated-20261206.json` | **PASS (`exit=0`)**：14 项真实 MySQL 8.0.31 迁移/升级/重放/脏数据拒绝/CHECK/JAR 静态一致校验全过；**605 run / 0 failures / 0 errors / 9 skipped**（较 Wave 1 新增 **45** 项架构适应度、环回协议、实时推送、缓存单飞、经营诊断、知识租约与发现页回归测试，776 源文件源码快照与构建产物完全一致） |

---

## 四、未验证范围与后续边界（`NOT_RUN`）

1. **隔离双实例 Redis 集成测试（9 项跳过）**：本机未显式配置 `REDIS_TEST_ADDRESS` / `REDIS_TEST_CACHE_ADDRESS`，按 `AGENTS.md` 安全规则不自动复用未知 Redis，5 个 Redis 集成套件保持 `NOT_RUN`（已提前完成 `RedisServerFaultIsolationTest` 与 `RedisCacheConcurrencyTest` 对 `DisplayCache` L1 微 TTL 与同机单飞的语义对齐并通过编译）。
2. **真实外部付费 LLM / Embedding / Reranker / Milvus / Qdrant 与跨进程实况联调**：未配置真实外部凭据，保持 `NOT_RUN`；待接入真实双 Redis 与外部模型环境后可直接运行 `scripts/smoke-wave2-full.py --live` 与 `scripts/benchmark-load-chaos.py` 完成线上级实况压测。
3. **`campus-shopping-v2` 人工 Gold 复核**：仍保持 `DRAFT` 标签，不作为正式生产质量基线。

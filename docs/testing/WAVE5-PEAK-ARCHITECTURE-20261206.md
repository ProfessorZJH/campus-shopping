# 第五波次（Wave 5）峰值架构拆解、纵深安全加固与三进程真实实况全栈联调报告（2026-12-06）

> 分支：`codex/wave5-peak-architecture`（基于 Wave 4 合并基线 `perf/full-stack-optimization @ 305bfdc`）  
> 实施范围：8 条零文件重叠隔离研发轨道 + 8 轮独立跨模型对抗式审查与自动修复，合计变更 54 个文件（`+22,254 / -4,829` 行，不含本报告），零合并冲突。累计五波次（`a2fe328..HEAD`）共完成 **41 条并行隔离轨道与 41 轮独立跨模型对抗式审查**（313 个文件，`+100,639 / -10,431` 行，不含本报告）。  
> 结论：**列明范围全栈自动测试、17 项静态/契约/DDD/MyBatis SQL 安全/供应链/压测/脚本门禁、5 套 Chromium Playwright 契约、隔离真实 MySQL 8.0.31 全量迁移及 `mvnw clean verify`（`755 run / 0 failures / 0 errors / 9 skipped`），以及首次三进程真实隔离实况全栈联调 + 实况压测 + 真 Chromium SPA 浏览器 E2E（`9/9 PASS`，`525.54 RPS` / `1,338.95 RPS`）全部通过**；隔离双实例 Redis、外部付费 AI/Milvus 联调按末节诚实标注为 `NOT_RUN`。

---

## 一、8 条 Wave 5 轨道与独立跨模型审查交付清单

| 轨道 | 合并提交（开发 → 审查认证） | 核心架构与工程能力提升 | 独立对抗式审查捕获并修复的关键缺陷 |
|---|---|---|---|
| **5A · `RealtimeEventEndpoint` 拆解与 SSE 扇出硬化** | `1e0ced6` → `7159b41` | 将全仓头号 Java 大类 [RealtimeEventEndpoint.java](../../campus-shopping-trigger/src/main/java/cn/bugstack/ai/trigger/http/RealtimeEventEndpoint.java)（**752 → 312 行，-58.5%**）拆解为包私有 [RealtimeSubscriptionRegistry.java](../../campus-shopping-trigger/src/main/java/cn/bugstack/ai/trigger/http/RealtimeSubscriptionRegistry.java) 与 [RealtimeEventFrameWriter.java](../../campus-shopping-trigger/src/main/java/cn/bugstack/ai/trigger/http/RealtimeEventFrameWriter.java)；实现原子单用户/全局连接上限、`Last-Event-ID` 卫生校验、多租户通道隔离与有界扇出；新增 [RealtimeEventEndpointDecompositionTest.java](../../campus-shopping-app/src/test/java/cn/bugstack/ai/test/commerce/RealtimeEventEndpointDecompositionTest.java)。 | 增加线程表与 `thread.join` 停机收敛杜绝 `Thread.isAlive()` 抖动；修复并发逐出解锁窗口遗漏 `emitter.complete()` 的竞态与队列饱和阻塞健康订阅者问题；扩展循环引用安全脱敏及 C1/Unicode 行分隔符过滤。 |
| **5B · `DisplayCache` 单飞纪元与可观测指标加固** | `e716488` → `a55f237` | 加固 [DisplayCache.java](../../campus-shopping-infrastructure/src/main/java/cn/bugstack/ai/infrastructure/redis/DisplayCache.java)（256 分片原子 L1 纪元失效、L2 CAS 自愈与 `Error`/中断防毒化）及 [ObservabilityMetricsRegistry.java](../../campus-shopping-trigger/src/main/java/cn/bugstack/ai/trigger/http/ObservabilityMetricsRegistry.java)、[ObservabilityMetricsEndpoint.java](../../campus-shopping-trigger/src/main/java/cn/bugstack/ai/trigger/http/ObservabilityMetricsEndpoint.java)、[ObservabilityController.java](../../campus-shopping-trigger/src/main/java/cn/bugstack/ai/trigger/http/ObservabilityController.java)（Prometheus `0.0.4` 转义、`__other__` 高基数上限、`NaN`/`Inf` 钳制与 `Cache-Control: no-store`）；新增 [DisplayCacheAndObservabilityHardeningTest.java](../../campus-shopping-app/src/test/java/cn/bugstack/ai/test/commerce/DisplayCacheAndObservabilityHardeningTest.java)。 | 修复并发失效后等待者滞留陈旧 leader 与跨节点 L2 败者误回填 L1 的竞态；封堵 `#token=`、`%0d/%0a`、`Bearer%20`、`sk_live_` 与内嵌 URL 凭据 8 类秘密走私；补齐空白 `Principal` 失败关闭守卫。 |
| **5C · 知识库 ACL、`index_attempt`、向量同步与发现排序加固** | `954f351` → `cedf7a3` | 加固 [KnowledgeCaseImpl.java](../../campus-shopping-case/src/main/java/cn/bugstack/ai/cases/shoppingai/impl/KnowledgeCaseImpl.java)、[KnowledgeServiceImpl.java](../../campus-shopping-domain/src/main/java/cn/bugstack/ai/domain/shoppingai/service/impl/KnowledgeServiceImpl.java)、[KnowledgeController.java](../../campus-shopping-trigger/src/main/java/cn/bugstack/ai/trigger/http/KnowledgeController.java)（权检先于 Base64 校验、`PLATFORM_INTERNAL` 严守管理员、`index_attempt` 精确匹配）、[ProductVectorSyncJob.java](../../campus-shopping-trigger/src/main/java/cn/bugstack/ai/trigger/job/ProductVectorSyncJob.java)（重入锁、失败绝不推进成功时间、`@PreDestroy`）与 [DiscoveryCaseImpl.java](../../campus-shopping-case/src/main/java/cn/bugstack/ai/cases/catalog/impl/DiscoveryCaseImpl.java)、[DiscoveryRankingPolicy.java](../../campus-shopping-case/src/main/java/cn/bugstack/ai/cases/catalog/impl/DiscoveryRankingPolicy.java)；新增 [KnowledgeVectorSyncAndDiscoveryHardeningTest.java](../../campus-shopping-app/src/test/java/cn/bugstack/ai/test/commerce/KnowledgeVectorSyncAndDiscoveryHardeningTest.java)。 | 修复同分顺序表显式 `null` 拆箱 NPE、空 SKU 查表安全、全页非法 ID 游标空转保护及统一 `.strip()` 商户 ID 归一化，验证 Spring 有无 `Clock` Bean 均干净装配。 |
| **5D · HTTP 安全过滤链与订单查询租户隔离加固** | `3eef900` → `b700a47` | 加固 [RequestCorrelationFilter.java](../../campus-shopping-trigger/src/main/java/cn/bugstack/ai/trigger/http/RequestCorrelationFilter.java)（单头 W3C `traceparent` 与 `finally` MDC 零残留）、[PublicAntiCrawlerFilter.java](../../campus-shopping-trigger/src/main/java/cn/bugstack/ai/trigger/http/PublicAntiCrawlerFilter.java)、[ProtectedQuotaFilter.java](../../campus-shopping-trigger/src/main/java/cn/bugstack/ai/trigger/http/ProtectedQuotaFilter.java)（有界万 IP 窗口防 OOM、深分页防溢出）与 [OrderQueryCaseImpl.java](../../campus-shopping-case/src/main/java/cn/bugstack/ai/cases/trading/impl/OrderQueryCaseImpl.java)、[OrderController.java](../../campus-shopping-trigger/src/main/java/cn/bugstack/ai/trigger/http/OrderController.java)（读视图脱敏 `credentialHash`/`pinHash`）；新增 [FilterChainAndOrderQueryHardeningTest.java](../../campus-shopping-app/src/test/java/cn/bugstack/ai/test/commerce/FilterChainAndOrderQueryHardeningTest.java)。 | 封堵 33 种路径编码/点段/方案头/尾点/HPP/多 UA 头绕过；修复 `contextPath` 前缀边界与子 `spanId` 去重；消除 `OrderQueryCaseImpl` 跨租户附件 `putIfAbsent` 遮蔽隐患并将鉴权前置于建单/评价载荷校验。 |
| **5E · Python `provider.py` 头号巨石拆解** | `b629979` → `5d55502` | 将 Python 最大模块 [provider.py](../../ai-service/app/provider.py)（**1,311 → 527 行，-59.8%**）拆解为 [provider_http.py](../../ai-service/app/provider_http.py)（代际探针熔断、预算重试、SSRF/脱敏）与 [provider_stream.py](../../ai-service/app/provider_stream.py)（任意 1–2 字节 UTF-8 增量解码、行/事件/总量防 OOM），100% 兼容既有符号导出；新增 [test_wave5_provider_decomposition.py](../../ai-service/tests/test_wave5_provider_decomposition.py)。 | 封堵云元数据及混淆十进制/八进制/十六进制/IPv6 映射 SSRF；补齐 `X-Service-Key`/JSON 凭据脱敏、空行洪峰原始字节上限、SSE `retry` 非 ASCII/超长数字 DoS 与围栏 JSON `raw_decode` 免疫解析。 |
| **5F · Python `observability.py` 拆解与 FastAPI `main.py` 边界加固** | `335c3fb` → `c8f116b` | 将 Python 第二大模块 [observability.py](../../ai-service/app/observability.py)（**1,050 → 553 行，-47.3%**）拆解出 [observability_prometheus.py](../../ai-service/app/observability_prometheus.py)；加固 [main.py](../../ai-service/app/main.py)（常量时间 `X-Service-Key`、防重头、`RequestBodyLimit`、统一脱敏异常与生命周期回收）；新增 [test_wave5_observability_main_hardening.py](../../ai-service/tests/test_wave5_observability_main_hardening.py)。 | 加固流式分块体限额、ASGI 协议异常安全、SSE 响应头与 `traceparent` 传播边界，并验证 584 项全量 pytest 与 V2 `dev`/`test` 精确 `0.0000` 退化。 |
| **5G · 前端核心页 SFC 现代化与竞态加固** | `5a81e67` | 拆解 `Orders.js`、`Knowledge.js`、`Account.js` 为 3 个 Vue 3 SFC（[OrderDetailCard.vue](../../frontend/src/components/OrderDetailCard.vue)、[KnowledgeDocumentList.vue](../../frontend/src/components/KnowledgeDocumentList.vue)、[AccountSecurityPanel.vue](../../frontend/src/components/AccountSecurityPanel.vue)）并加固 `Merchant.js`；新增 [wave5-pages-sfc.test.mjs](../../frontend/tests/wave5-pages-sfc.test.mjs) 并同步构建产物。 | 修复切号时同订单 ID 漏清草稿、切商户/身份时加载态卡死与重复初始 GET；在真实 Chromium 实测 7 路由 × 5 视口（`320..1440px`）35/35 零横向溢出、零页面错误与全仓零 `v-html`。 |
| **5H · 三进程真实隔离实况全栈验证编排器** | `71011e2` → `05bab70`（浏览器 401 精修 `d811d05`） | 新增纯标准库三进程隔离实况编排器 [verify-live-fullstack.py](../../scripts/verify-live-fullstack.py)（`--self-test` + `--live --with-perf --with-browser`）、单测 [test_wave5_live_harness.py](../../scripts/tests/test_wave5_live_harness.py) 与架构文档 [SYSTEM-EVOLUTION-WAVE5-20261206.md](../architecture/SYSTEM-EVOLUTION-WAVE5-20261206.md)。 | 修复 Windows `venv` 子进程树回收（`taskkill /T /F`）、MySQL `--no-defaults --get-server-public-key` 优雅停机、DTO 字段精确对齐、真实 Vue DOM 登录/导购交互及匿名首屏 `/auth/me` 预期 401 过滤，首次实况全链路 `9/9 PASS`。 |

---

## 二、首次三进程真实隔离实况全栈联调与性能 SLO 实测（`verify-live-fullstack.py --live --with-perf --with-browser`）

在完全隔离的临时环境（随机本地端口 `mysql=53637`、`ai=53638`、`java=53639`，零接触既有业务库，零外部 LLM 凭据，结束自动停机并清理临时工作区 `temporaryWorkspaceCleaned: true`）中，22.8 秒跑通全链路 **9/9 PASS**：

| 实况验证项 | 实测结果 |
|---|---|
| **隔离 MySQL 8.0.31 初始化与迁移** | `campus_live_verify` 完整执行 22 份官方迁移，校验和与指纹 `9233d6e7...` 100% 匹配 |
| **SPA 静态壳与安全响应头** | `index.html` + `ui.bundle.js`（654 KB）含严格 CSP 与 `X-Content-Type-Options: nosniff` |
| **商业闭环 + 洞察 + 治理总览** | 注册/登录/CSRF → 入驻审批 → 建类目/多规格商品/补货/上架 → 加购/锁库建单/模拟支付/备货/6位码核销/评价 → `MerchantInsights`（`completedAmountCent=2400`）与 `PlatformGovernance`（`HEALTHY`）实库精确一致 |
| **真实 Java ↔ FastAPI 两阶段 SSE 导购** | 完整收到 `started → stage → proposal_preview → delta × 5 → stage → completed` 实时帧序列 |
| **管理员 Prometheus `0.0.4` 指标与权限边界** | 非管理员严格 `403` 拒绝；管理员获取 9 组指标、182 条合规样本、零原始 `\r` |
| **实况 `benchmark-wave3-perf.py --live` 性能 SLO** | **8 并发 HTTP JSON**：**`525.54 RPS`**，`P50 = 9.76ms`，`P95 = 30.05ms`（预算 ≤250ms），`P99 = 45.91ms`（预算 ≤500ms），`0%` 错误；**8 线程并发争抢**：**`1,338.95 RPS`**，`P50 = 6.49ms`，`P95 = 13.53ms`，`P99 = 21.75ms`，`0%` 错误；`slo.passed = true` |
| **真实 Chromium SPA 浏览器 E2E** | 真实打开 SPA → 登录弹窗登录 → 渲染实库上架商品 → 跳转 `/#/ai` 流式问答渲染助手回复（52 字），`consoleErrors=0`、`pageErrors=0`、`serverErrors=0` |

---

## 三、已执行全栈验证矩阵与分级证据

| 证据层级 | 执行命令 | 实测结果 |
|---|---|---|
| **格式 / TS / 前端单测 / UI 构建** (`build` + `unit`) | `npm run format:check --prefix frontend`<br>`npm run typecheck --prefix frontend`<br>`npm test --prefix frontend`<br>`python -X utf8 scripts/build-ui-bundle.py --check` | **全部 PASS**（Prettier 全仓 0 差异、`vue-tsc` 0 错误、前端 **71/71** 单测、UI 构建字节一致） |
| **API / Schema / DDD / MyBatis SQL 安全 / 供应链 / 4 项自检 / 脚本测试** (`static` + `unit`) | `generate-api-contract.py --check`、`verify-api-contract.py`、`verify-api-schemas.py`、`schema_contract.py --check`、`verify-ddd-boundaries.py`、`verify-fix-regressions.py`、`verify-supply-chain.py`、`verify-mybatis-safety.py`、`benchmark-load-chaos.py --self-test`、`smoke-wave2-full.py --self-test`、`benchmark-wave3-perf.py --self-test`、`verify-live-fullstack.py --self-test`、`unittest discover -s scripts/tests -v` | **全部 PASS**（116 路由一致、DDD 0 违例、MyBatis SQL 安全 13 Mapper / 201 SQL 0 违规、`scripts/tests` **90/90**；`verify-release.py` 受控源码与文档 0 报错，仅提示未跟踪的 `docs/thesis/` 论文稿） |
| **Python AI 全量单测与 V2 评测** (`unit` + `local-eval`) | `ai-service/.venv/Scripts/python.exe -m pytest -q`<br>`PYTHONHASHSEED=20261031 ... evaluate.py --dataset campus-shopping-v2 --split dev/test --profile local --experiments K-B,K-H,K-H-R,R-RULE,S-SSE` | **584 passed, 0 failed**（较 Wave 4 +36 项）；`dev`（144 例，退出码 `0`）与盲测 `test`（216 例）各项检索/推荐核心指标精确 `0.0000` 退化（`dev` `firstTokenMs = 25.99ms`，`test` `26.56ms`） |
| **真实浏览器 UI 契约矩阵** (`e2e-contract`) | 5 套 `frontend/tests/suite_*.py` | **27/27 PASS** + 35/35 响应式五视口零溢出 |
| **隔离真实 MySQL 8.0.31 迁移 + 全量 Maven `clean verify`** (`integration / real-DB`) | `python -X utf8 scripts/verify-mysql-isolated.py --mysql-bin D:\develop\mysql-8.0.31-winx64\bin --maven G:\develop\campus-shopping\mvnw.cmd --dataset campus-shopping-v2 --output var/verify/w5-final-mysql-isolated-20261206.json` | **PASS (`exit=0`)**：14 项真库迁移/升级/重放/CHECK/JAR 一致校验全过；**755 run / 0 failures / 0 errors / 9 skipped**（较 Wave 4 +41 项） |
| **三进程真实隔离实况 E2E + 实况性能压测 + 真浏览器联调** (`live-e2e` + `live-perf`) | `python -X utf8 scripts/verify-live-fullstack.py --live --mysql-bin D:\develop\mysql-8.0.31-winx64\bin --jar var\engineering\verified-build\campus-shopping-app.jar --ai-python ai-service\.venv\Scripts\python.exe --with-perf --with-browser --output var/verify/w5-live-fullstack-20261206.json` | **PASS (`exit=0`, `9/9 checks`)**：真 MySQL 8.0.31 + 真 Spring Boot JAR + 真 FastAPI + 真 Chromium + 实况 SLO 压测全通 |

---

## 四、未验证范围（`NOT_RUN`）

1. **隔离双实例 Redis 集成测试（9 项跳过）**：本机未启动 Docker 且未配置 `REDIS_TEST_ADDRESS` / `REDIS_TEST_CACHE_ADDRESS`，按 `AGENTS.md` 安全规则不自动复用未知 Redis，保持 `NOT_RUN`。
2. **真实外部付费 LLM / Embedding / Reranker / Milvus / Qdrant 联调**：未配置外部付费凭据，保持 `NOT_RUN`。
3. **`campus-shopping-v2` 人工 Gold 复核**：仍保持 `DRAFT` 标签，不作为正式生产质量基线。

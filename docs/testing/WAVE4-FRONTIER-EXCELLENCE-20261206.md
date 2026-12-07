# 第四波次（Wave 4）前沿卓越化与全链路闭环专项实施与验证报告（2026-12-06）

> 分支：`codex/wave4-frontier-excellence`（基于 Wave 3 合并基线 `perf/full-stack-optimization @ 56e9571`）  
> 实施范围：8 条零文件重叠隔离研发轨道 + 8 轮独立跨模型对抗式审查与自动修复，合计变更 68 个文件（`+17,634 / -3,514` 行，不含本报告；含真库 MySQL `REPEATABLE READ` 回归修复 `0d952b6`），零合并冲突。累计四波次（`a2fe328..HEAD`）共完成 **33 条并行隔离轨道与 33 轮独立跨模型对抗式审查**（286 个文件，`+81,047 / -8,332` 行，不含本报告）。  
> 结论：**列明范围全栈自动测试、16 项静态/契约/DDD/MyBatis SQL 安全/供应链/压测/脚本门禁、5 套 Chromium Playwright 契约与隔离真实 MySQL 8.0.31 全量迁移及 `mvnw clean verify`（`714 run / 0 failures / 0 errors / 9 skipped`）全部通过**；隔离双实例 Redis、外部付费 AI/Milvus 联调与生产长稳压测按末节诚实标注为 `NOT_RUN`。

---

## 一、8 条 Wave 4 轨道与独立跨模型审查交付清单

| 轨道 | 合并提交（开发 → 审查认证） | 核心架构与工程能力提升 | 独立对抗式审查及真库实测捕获并修复的关键缺陷 |
|---|---|---|---|
| **4A · `AiGatewayService` 拆解与 SSE/HTTP 传输硬化** | `5875582` → `031c32e` | 将全仓剩余最大 Java 网关类 [AiGatewayService.java](../../campus-shopping-infrastructure/src/main/java/cn/bugstack/ai/infrastructure/gateway/AiGatewayService.java)（**1,069 → 278 行，-74.0%**）拆解为包级私有 [AiGatewayHttpTransport.java](../../campus-shopping-infrastructure/src/main/java/cn/bugstack/ai/infrastructure/gateway/AiGatewayHttpTransport.java)（508 行）与 [AiSseStreamParser.java](../../campus-shopping-infrastructure/src/main/java/cn/bugstack/ai/infrastructure/gateway/AiSseStreamParser.java)（534 行）；加固跨 TCP 分片多字节 UTF-8 增量解码、流式行/事件/总字节防 OOM 上限与 4xx/5xx 熔断归类；新增 [AiGatewayDecompositionResilienceTest.java](../../campus-shopping-app/src/test/java/cn/bugstack/ai/test/commerce/AiGatewayDecompositionResilienceTest.java)。 | 修复多字节 UTF-8 分片边界与 `\r\n`/`\r` 切分时的解码器状态重置问题；阻断畸形 SSE 洪峰与无换行超长帧 OOM；核验异常链零凭据/下游正文泄漏。 |
| **4B · 商品目录、多图相册与库存并发领域加固** | `ebfec92` → `4606b08` | 全面加固 [CatalogCaseImpl.java](../../campus-shopping-case/src/main/java/cn/bugstack/ai/cases/catalog/impl/CatalogCaseImpl.java)、[CatalogController.java](../../campus-shopping-trigger/src/main/java/cn/bugstack/ai/trigger/http/CatalogController.java)、[InventoryController.java](../../campus-shopping-trigger/src/main/java/cn/bugstack/ai/trigger/http/InventoryController.java) 与目录/库存聚合：控制字符前置拒绝、单价乘 `99` 溢出上界、SKU 大小写/空白去重、全局 `skuId` 升序锁、幂等补货防溢出与事务后 `ProductCatalogChangedEvent` 闭环；新增 [CatalogAndInventoryHardeningTest.java](../../campus-shopping-app/src/test/java/cn/bugstack/ai/test/commerce/CatalogAndInventoryHardeningTest.java)。 | 将商户归属与 `product.write`/`requireAdmin` 权检严格前置于载荷细节校验；封堵多 SKU 批量预占/释放乱序加锁死锁风险并补齐并发库存守恒验证。 |
| **4C · 商户入驻、定制角色 RBAC 与工作台隔离加固** | `f526751` → `e553043` | 加固 [MerchantAdmissionCaseImpl.java](../../campus-shopping-case/src/main/java/cn/bugstack/ai/cases/merchant/impl/MerchantAdmissionCaseImpl.java)、[RoleServiceImpl.java](../../campus-shopping-domain/src/main/java/cn/bugstack/ai/domain/identity/service/impl/RoleServiceImpl.java) 与 [WorkspaceQueryCaseImpl.java](../../campus-shopping-case/src/main/java/cn/bugstack/ai/cases/merchant/impl/WorkspaceQueryCaseImpl.java)：单向入驻终态跃迁、同事务原子开通与审计、内置 `OWNER`/`CLERK` 不可变、禁止自定义角色授予高敏治理权限（`team.manage`/`store.manage`/`role.manage`）及写权限强制联动读权限；新增 [MerchantAdmissionAndRbacHardeningTest.java](../../campus-shopping-app/src/test/java/cn/bugstack/ai/test/commerce/MerchantAdmissionAndRbacHardeningTest.java)。 | 封堵跨商户角色读写与分配越权、撤销成员后旧会话残余权限暴露与非本人邀请查询；确认控制字符及超大字段拒绝语义。 |
| **4D · 提案确认信任边界、600 秒租约与全量召回加固** | `9c097b7` → `676a8f5`（真库 MVCC 修复 `0d952b6`） | 加固 [ProposalConfirmationCaseImpl.java](../../campus-shopping-case/src/main/java/cn/bugstack/ai/cases/shoppingai/impl/ProposalConfirmationCaseImpl.java)、[ConversationTurnCaseImpl.java](../../campus-shopping-case/src/main/java/cn/bugstack/ai/cases/shoppingai/impl/ConversationTurnCaseImpl.java)、[CandidateResolver.java](../../campus-shopping-case/src/main/java/cn/bugstack/ai/cases/shoppingai/impl/CandidateResolver.java) 与 [ProposalServiceImpl.java](../../campus-shopping-domain/src/main/java/cn/bugstack/ai/domain/shoppingai/service/impl/ProposalServiceImpl.java)：提案两遍纯复验后加购、600s `turn_token` 短事务原子落盘、全量公开商品召回不退化及 `@PreDestroy` 线程池停机；新增 [ProposalAndTurnLeaseHardeningTest.java](../../campus-shopping-app/src/test/java/cn/bugstack/ai/test/commerce/ProposalAndTurnLeaseHardeningTest.java)。 | **高价值真库捕获（`0d952b6`）**：隔离 MySQL 8.0.31 `REPEATABLE READ` 并发测试捕获重放路径非锁读命中事务启动前 MVCC 旧快照（仍为 `PENDING` 导致 `G0002`）的深层问题；新增 `MANDATORY` `lockedProposal`（`FOR UPDATE` 当前读），根治并发重放误报并确保始终返回真实 `CONFIRMED` 状态。 |
| **4E · Agent v1.1 运行时与只读工具端到端加固** | `4e24ade` → `cbc557d` | 加固 [AgentRuntimeCaseImpl.java](../../campus-shopping-case/src/main/java/cn/bugstack/ai/cases/agent/impl/AgentRuntimeCaseImpl.java)、[AgentToolInvocationCaseImpl.java](../../campus-shopping-case/src/main/java/cn/bugstack/ai/cases/agent/impl/AgentToolInvocationCaseImpl.java)、[AgentConsumerReadToolCaseImpl.java](../../campus-shopping-case/src/main/java/cn/bugstack/ai/cases/agent/impl/AgentConsumerReadToolCaseImpl.java) 与 [AgentRuntimeGateway.java](../../campus-shopping-infrastructure/src/main/java/cn/bugstack/ai/infrastructure/gateway/AgentRuntimeGateway.java)：只读工具白名单、买家归属实时复验、零 6 位核销码/Token 泄露、参数与输出字节上限、常量时间 HMAC 验签及非事务长调用瞬态单次重试；新增 [AgentEndToEndHardeningTest.java](../../campus-shopping-app/src/test/java/cn/bugstack/ai/test/agent/AgentEndToEndHardeningTest.java)。 | 修复取消/过期/已退款终态订单误报自提就绪问题；封堵跨用户 `run` 访问、CRLF 头部注入与超限响应截断边界。 |
| **4F · Python Redis 缓存、可观测性、槽位状态机、排序与商品索引加固** | `acb710d` | 全面加固 [redis_cache.py](../../ai-service/app/redis_cache.py)（命名空间隔离、有界本地回退、损坏负载自愈与持有者令牌许可释放）、[observability.py](../../ai-service/app/observability.py)（高基数上限、Prometheus `0.0.4` 标签转义与 `NaN`/`inf` 钳制）、[slot_tracker.py](../../ai-service/app/slot_tracker.py)、[ranking.py](../../ai-service/app/ranking.py) 与 [product_index.py](../../ai-service/app/product_index.py)；新增 [test_wave4_python_core_hardening.py](../../ai-service/tests/test_wave4_python_core_hardening.py)。 | 消除非有限浮点排序异常、孤立代理项/分隔符注入与缓存凭据外泄风险；确认 548 项 pytest 全绿且 V2 `dev`/`test` 评测精确 `0.0000` 退化。 |
| **4G · 前端剩余巨石页面 Vue 3 SFC 模块化收官** | `cfbb3bc` → `094d177` | 拆解剩余三大前端核心页 [MerchantOps.js](../../frontend/src/pages/MerchantOps.js)（**1,130 → 825 行，-27.0%**）、[ProductDetail.js](../../frontend/src/pages/ProductDetail.js)（**615 → 389 行，-36.7%**）与 [Cart.js](../../frontend/src/pages/Cart.vue)（**512 → 431 行，-15.8%**）为 4 个 TypeScript Vue 3 SFC（[MerchantPickupVerifyPanel.vue](../../frontend/src/components/MerchantPickupVerifyPanel.vue)、[MerchantTeamPanel.vue](../../frontend/src/components/MerchantTeamPanel.vue)、[ProductGalleryAndSpecs.vue](../../frontend/src/components/ProductGalleryAndSpecs.vue)、[CartMerchantGroupCard.vue](../../frontend/src/components/CartMerchantGroupCard.vue)）；新增 [wave4-sfc-helpers.test.mjs](../../frontend/tests/wave4-sfc-helpers.test.mjs) 并同步构建产物。 | 补齐图库与灯箱完整键盘导航（`ArrowLeft`/`ArrowRight`/`Home`/`End`）与 ARIA 语义；引入单调纪元与 `scope.capture()` 彻底消除切号/切商户/切订单异步竞态；强化 Owner 专属团队按钮守卫并在真实 Chromium 验证 `320px..1440px` 零横向溢出与全仓零 `v-html`。 |
| **4H · 全栈真实 HTTP 业务闭环 E2E 与 MyBatis SQL 安全静态门禁** | `6fdebca` | 新增 3 大真实 HTTP 过滤链全栈业务旅程集成测试 [FullStackBusinessFlowIntegrationTest.java](../../campus-shopping-app/src/test/java/cn/bugstack/ai/test/commerce/FullStackBusinessFlowIntegrationTest.java)（完整交易+经营洞察闭环、售后争议+治理总览+脱敏审计闭环、跨租户/RBAC/CSRF/魔数伪造纵深拦截）、纯标准库四重静态 SQL 安全门禁 [verify-mybatis-safety.py](../../scripts/verify-mybatis-safety.py)（全量审计 13 份 Mapper / 201 条 SQL）、反向变异门禁测试 [test_wave4_gates.py](../../scripts/tests/test_wave4_gates.py) 与四波次架构全景文档 [SYSTEM-EVOLUTION-WAVE4-20261206.md](../architecture/SYSTEM-EVOLUTION-WAVE4-20261206.md)。 | 修复 H2 2.2 兼容层保留关键字与反射可见性问题，同时确保设置 `MYSQL_TEST_URL` 时自动旁路 H2 兼容代理直连真实 MySQL 8.0.31（已由全量 MySQL 8.0.31 实测 100% 验证通过）；扩展 SQL 门禁覆盖字面量与注释内 `${...}` 注入检测。 |

---

## 二、Benchmark V2 (`campus-shopping-v2`, `local`) 四波次累计与零退化核验

固定 `PYTHONHASHSEED=20261031`；Track 4F 聚焦核心基础设施有界化与健壮性加固，未针对 `test` 留出集调参，在 `dev`（144 例）与盲测 `test`（216 例）上与 Wave 3 相比均保持 **精确 `0.0000` 退化**：

### 1. `dev` 集（144 例）四波次演进

| 实验与指标 | 原始基线 (`a2fe328`) | Wave 1 (`b7937f3`) | Wave 2 (`134b8ea`) | Wave 3 (`56e9571`) | **Wave 4 (`codex/wave4-frontier-excellence`)** | 累计增益 |
|---|---:|---:|---:|---:|---:|---:|
| `K-H` · `documents/ndcg@5` / `chunks/ndcg@5` | `0.7197` / `0.5927` | `0.8417` / `0.7485` | `0.8417` / `0.7485` | `0.8779` / `0.7856` | **`0.8779`** / **`0.7856`** | **`+0.1582`** / **`+0.1929`** |
| `K-H-R` · `documents/ndcg@5` / `chunks/ndcg@5` | `0.7532` / `0.6106` | `0.8770` / `0.7819` | `0.8770` / `0.7819` | `0.9317` / `0.8374` | **`0.9317`** / **`0.8374`** | **`+0.1785`** / **`+0.2268`** |
| `K-H-R` · `evidenceCoverage` / `evidenceRecall` | `0.8409` / `0.8239` | `0.9773` / `0.9280` | `0.9773` / `0.9356` | `1.0000` / `0.9432` | **`1.0000`** / **`0.9432`** | **`+0.1591`** / **`+0.1193`** |
| `R-RULE` · `requestSuccess` / `recommendationCoverage` | `0.6042` / `0.5714` | `0.9167` / `0.9048` | `0.9167` / `0.9048` | `0.9722` / `0.9524` | **`0.9722`** / **`0.9524`** | **`+0.3680`** / **`+0.3810`** |
| `R-RULE` · `recommendations/hit@1` / `singleItemExact` | `0.6931` / `0.6271` | `0.7822` / `0.9492` | `0.7822` / `0.9492` | `0.8119` / `1.0000` | **`0.8119`** / **`1.0000`** | **`+0.1188`** / **`+0.3729`** |
| 全实验 · `constraintPass` / `strictCitationValidity` / `unauthorizedDisclosure` / `streamAnswerConsistent` | `1.0 / 1.0 / 0.0 / 1.0` | `1.0 / 1.0 / 0.0 / 1.0` | `1.0 / 1.0 / 0.0 / 1.0` | `1.0 / 1.0 / 0.0 / 1.0` | **`1.0 / 1.0 / 0.0 / 1.0`** | 精确零退化（`dev` 退出码 `0`） |

### 2. 未接触盲测 `test` 留出集（216 例）稳定复验

| 实验与指标 | 历史 V2 `test` 基线 | Wave 2 (`134b8ea`) | Wave 3 (`56e9571`) | **Wave 4 (`codex/wave4-frontier-excellence`)** | 累计盲测增益 |
|---|---:|---:|---:|---:|---:|
| `K-H` · `documents/ndcg@5` / `chunks/ndcg@5` | `0.7566` / `0.6791` | `0.8548` / `0.7821` | `0.8751` / `0.7849` | **`0.8751`** / **`0.7849`** | **`+0.1185`** / **`+0.1058`** |
| `K-H-R` · `documents/ndcg@5` / `chunks/ndcg@5` | `0.7951` / `0.7015` | `0.8662` / `0.7958` | `0.8941` / `0.8012` | **`0.8941`** / **`0.8012`** | **`+0.0990`** / **`+0.0997`** |
| `K-H-R` · `chunks/hit@1` / `documents/mrr@5` | — | `0.7377` / `0.8577` | `0.7869` / `0.8899` | **`0.7869`** / **`0.8899`** | 零退化 |
| `R-RULE` · `requestSuccess` / `noMatchAccuracy` | `0.6389` / `0.3889` | `0.7361` / `0.6667` | `0.7407` / `0.7222` | **`0.7407`** / **`0.7222`** | **`+0.1018`** / **`+0.3333`** |
| `R-RULE` · `recommendationCoverage` / `constraintPass` | `0.6032` / `0.9397` | `0.6746` / `0.9915` | `0.6587` / `0.9912` | `0.6587` / `0.9912`（诚实保留既有 `case-v2-069`） | `+0.0555` / `+0.0515` |
| `S-SSE` / 全实验 · `streamAnswerConsistent` / `strictCitationValidity` / `unauthorizedDisclosure` | `N/A / 1.0 / 0.0` | `1.0 / 1.0 / 0.0` | `1.0 / 1.0 / 0.0` | **`1.0 / 1.0 / 0.0`**（216/216 一致，`firstTokenMs = 28.93ms`） | 零越权、零退化 |

---

## 三、已执行的权威全栈验证清单与证据分级

| 证据层级 | 执行命令 | 实测结果 |
|---|---|---|
| **格式 / TS / 前端单测 / UI 构建** (`build` + `unit`) | `npm run format:check --prefix frontend`<br>`npm run typecheck --prefix frontend`<br>`npm test --prefix frontend`<br>`python -X utf8 scripts/build-ui-bundle.py --check` | **全部 PASS**（Prettier 全仓 0 差异、`vue-tsc` 0 错误、前端 **65/65** 单测、UI 构建字节完全一致） |
| **API / Schema / DDD / MyBatis SQL 安全 / 供应链 / 压测 / 脚本自测** (`static` + `unit`) | `python -X utf8 scripts/generate-api-contract.py --check`<br>`python -X utf8 scripts/verify-api-contract.py`<br>`python -X utf8 scripts/verify-api-schemas.py`<br>`python -X utf8 scripts/schema_contract.py --check`<br>`python -X utf8 scripts/verify-ddd-boundaries.py`<br>`python -X utf8 scripts/verify-fix-regressions.py`<br>`python -X utf8 scripts/verify-supply-chain.py`<br>`python -X utf8 scripts/verify-mybatis-safety.py`<br>`python -X utf8 scripts/benchmark-load-chaos.py --self-test`<br>`python -X utf8 scripts/smoke-wave2-full.py --self-test`<br>`python -X utf8 scripts/benchmark-wave3-perf.py --self-test`<br>`python -X utf8 -m unittest discover -s scripts/tests -v` | **全部 PASS**（**116 条路由**一致、DDD 边界 518 Java 源/201 SQL 0 违例、MyBatis SQL 安全门禁 13 Mapper / 201 SQL 0 违规、7 locked images、3 项压测/冒烟自检 PASS、`scripts/tests` **78/78**；`verify-release.py` 对全仓受控源码与文档 0 错误，仅提示用户未跟踪的 `docs/thesis/` 论文稿） |
| **Python AI 全量单测与 V2 评测** (`unit` + `local-eval`) | `ai-service/.venv/Scripts/python.exe -m pytest -q`（于 `ai-service/`）<br>`PYTHONHASHSEED=20261031 ai-service/.venv/Scripts/python.exe ai-service/evaluate.py --dataset campus-shopping-v2 --split dev/test --profile local --experiments K-B,K-H,K-H-R,R-RULE,S-SSE` | **548 passed, 0 failed**（较 Wave 3 +11 项，含多场景参数化覆盖）；`dev` 退出码 `0`，盲测 `test` 留出集与 Wave 3 完全一致（精确 `0.0000` 退化） |
| **真实浏览器 UI 契约矩阵** (`e2e-contract`) | `frontend/tests/suite_{shell_and_contracts,consumer_catalog,orders_aftersale,guide_and_pagination,permissions_and_regressions}.py` | **27/27 PASS**（5 套 Chromium Playwright 契约套件全绿；Track 4G 审查另实测 `320px/360px/390px/768px/1440px` 五视口零横向溢出与键盘无障碍画廊导航） |
| **隔离真实 MySQL 8.0.31 迁移 + 全量 Maven `clean verify`** (`integration / real-DB`) | `python -X utf8 scripts/verify-mysql-isolated.py --mysql-bin D:\develop\mysql-8.0.31-winx64\bin --maven G:\develop\campus-shopping\mvnw.cmd --dataset campus-shopping-v2 --output var/verify/w4-final-mysql-isolated-20261206.json` | **PASS (`exit=0`)**：14 项真实 MySQL 8.0.31 迁移/升级/重放/脏数据拒绝/CHECK/JAR 静态一致校验全过；**714 run / 0 failures / 0 errors / 9 skipped**（较 Wave 3 +59 项自动化测试，809 个受控源文件源码快照与构建产物完全一致，含 `FullStackBusinessFlowIntegrationTest` 真实 MySQL 8.0.31 通过） |

---

## 四、未验证范围与后续边界（`NOT_RUN`）

1. **隔离双实例 Redis 集成测试（9 项跳过）**：本机未启动 Docker 守护进程且未配置 `REDIS_TEST_ADDRESS` / `REDIS_TEST_CACHE_ADDRESS`，按 `AGENTS.md` 安全规则不自动复用未知 Redis，5 个 Redis 集成套件保持 `NOT_RUN`。
2. **真实外部付费 LLM / Embedding / Reranker / Milvus / Qdrant 与生产实况压测**：未配置外部付费凭据，保持 `NOT_RUN`；在具备双 Redis 与外部模型凭据的预发环境中可直接运行 `scripts/smoke-wave2-full.py --live` 与 `scripts/benchmark-wave3-perf.py --live`。
3. **`campus-shopping-v2` 人工 Gold 复核**：仍保持 `DRAFT` 标签，不作为正式生产质量基线。

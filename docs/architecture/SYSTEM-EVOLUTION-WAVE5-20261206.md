# 全栈架构演进参考（Wave 5 · 五波次累计平台架构与实时三进程验收全景 · 2026-12-06）

> **权威定位**：本文档承接 [SYSTEM-EVOLUTION-WAVE2-20261206.md](SYSTEM-EVOLUTION-WAVE2-20261206.md)、[SYSTEM-EVOLUTION-WAVE3-20261206.md](SYSTEM-EVOLUTION-WAVE3-20261206.md) 与 [SYSTEM-EVOLUTION-WAVE4-20261206.md](SYSTEM-EVOLUTION-WAVE4-20261206.md)，汇总校园智能导购及商品交易平台在 **Wave 5（8 轨运行时稳健性精修、契约一致性与隔离三进程全栈真实验收编排）** 后的平台架构事实、核心不变量与可复现验证矩阵。基础分层与业务规则继续以 [system-architecture.md](system-architecture.md)、[decisions.md](decisions.md)、[RELEASE-01.md](../specs/RELEASE-01.md) 及 [AGENTS.md](../../AGENTS.md) 为准。

---

## 1. 五波次（Wave 1–Wave 5）累计演进全景

| 演进波次 | 核心工程主题 | 关键架构交付与不可退化基线 |
|---|---|---|
| **Wave 1** | 全栈核心能力深度优化 | 两阶段受控真流式导购（`proposal_preview` + 实时核价增量流）、Java 词面与 Python 语义并发扇出召回、加权 RRF + 零依赖交叉重排 + MMR 多样性、多轮槽位状态机、W3C `traceparent` 跨语言追踪、游标脱敏审计、事务后增量向量同步 |
| **Wave 2** | 架构适应度门禁与自检加固 | [ArchitectureFitnessTest.java](../../campus-shopping-app/src/test/java/cn/bugstack/ai/test/commerce/ArchitectureFitnessTest.java) 全量字节码/源码守护、DDD 表归属与反向变异拒绝门禁、容器与工作流供应链锁定、[smoke-wave2-full.py](../../scripts/smoke-wave2-full.py) 线协议冒烟门禁 |
| **Wave 3** | 9 轨高并发故障隔离与精度收敛 | 双 Redis 职责解耦与 `DisplayCache` 256 分片纪元单飞合流、`StreamChunkQueue` 有界背压、订单/履约/售后强类型状态机、平台治理总览与商户经营洞察、前端首页/平台页组件化、[benchmark-wave3-perf.py](../../scripts/benchmark-wave3-perf.py) 微基准性能 SLO 门禁 |
| **Wave 4** | 8 轨最终巨石拆解、全链路信任闭环与 SQL 门禁 | `AiGatewayService` 传输/SSE 内聚拆解、目录/多图/库存并发锁序加固、入驻与定制角色 RBAC 租户隔离、AI 提案实时核价与 600s 租约原子性、Agent v1.1 只读工具围栏、Python 核心基础设施有界化、前端剩余巨石页 SFC 拆解、[FullStackBusinessFlowIntegrationTest.java](../../campus-shopping-app/src/test/java/cn/bugstack/ai/test/commerce/FullStackBusinessFlowIntegrationTest.java) 与 [verify-mybatis-safety.py](../../scripts/verify-mybatis-safety.py) |
| **Wave 5** | 8 轨端到端交付硬化与三进程实时全栈真实验证 | 围绕实时交易、鉴权安全、AI 流式传输、Python 检索运行时、前端交付与隔离三进程真实验收持续收口；新增纯标准库三进程实时全栈编排器 [verify-live-fullstack.py](../../scripts/verify-live-fullstack.py) 与自动化自检套件 [test_wave5_live_harness.py](../../scripts/tests/test_wave5_live_harness.py)，打通临时 MySQL 8 + FastAPI + Spring Boot JVM 真实验证与性能 SLO 闭环 |

---

## 2. Track 5H：隔离三进程全栈实时编排架构

[verify-live-fullstack.py](../../scripts/verify-live-fullstack.py) 采用纯 Python 3.11+ 标准库实现（零顶层第三方依赖），严格遵守 [AGENTS.md](../../AGENTS.md) 的安全与隔离底线：永不读取 `.env`、永不触碰既有数据库或固定生产端口（`3306`/`6379`/`6380`/`8001`/`8080`/`8091`/`8100`）、清空宿主代理与外部 AI/Redis/Qiniu 变量、每轮生成随机临时凭据并在 JSON 报告落盘前执行强制脱敏与防泄露断言，输出路径严格锁定在 `var/verify/`（或测试临时目录）内的具体文件。

```mermaid
flowchart TB
    subgraph Orchestrator["Wave 5 Track 5H 编排器 (scripts/verify-live-fullstack.py · 纯 stdlib)"]
        PortAlloc["ephemeral 127.0.0.1:0 端口分配 (禁止 3306/6379/6380/8001/8080/8091/8100)"]
        SecretMgr["每轮随机临时凭据 + 强制脱敏与泄露阻断门禁"]
        HttpClient["LiveHttpClient (CookieJar + CSRF 轮换 + W3C traceparent + SSE 帧解析)"]
        Teardown["try/finally 逆序停机 (Java -> FastAPI -> MySQL SHUTDOWN) + Windows taskkill /T /F 整树清理 + 临时目录销毁"]
    end

    subgraph ProcMySQL["进程 1：隔离 MySQL 8 (127.0.0.1:&lt;mysql_port&gt;)"]
        InitDb["mysqld --initialize-insecure + 临时 datadir"]
        SchemaInit["campus_live_verify 执行 schema.sql + data.sql + 22 份迁移 SHA-256 核验"]
    end

    subgraph ProcAI["进程 2：隔离 FastAPI AI 服务 (127.0.0.1:&lt;ai_port&gt;)"]
        Uvicorn["uvicorn app.main:create_app --factory (清空外部 LLM/Qdrant/Milvus/Redis 变量)"]
        AiLocal["临时 SQLite 知识库 + 确定性本地检索/流式导购 + GET /health"]
    end

    subgraph ProcJava["进程 3：隔离 Spring Boot JVM (127.0.0.1:&lt;java_port&gt;)"]
        JvmBoot["java -jar campus-shopping-app.jar (DB_INIT_MODE=never, REDIS_ENABLED=false)"]
        SchemaGuard["SchemaVersionGuard 启动只读校验 + AdminBootstrap 引导管理员"]
        LiveStack["Vue SPA + REST 交易/履约/治理/洞察 + POST /api/v1/ai/chat/stream + Prometheus 0.0.4"]
    end

    subgraph Addons["可选联动验收模块"]
        PerfGate["benchmark-wave3-perf.py --live (P50/P95/P99 + RPS + SLO)"]
        BrowserProbe["Playwright 无头 Chromium 真实 DOM 冒烟 (登录弹窗 + .home-product + /#/ai 流式问答 · 0 console/pageerror · 零截图)"]
    end

    PortAlloc --> InitDb
    PortAlloc --> Uvicorn
    PortAlloc --> JvmBoot
    SecretMgr --> SchemaInit
    SecretMgr --> Uvicorn
    SecretMgr --> JvmBoot
    InitDb --> SchemaInit
    SchemaInit --> SchemaGuard
    Uvicorn --> AiLocal
    JvmBoot --> SchemaGuard
    SchemaGuard --> LiveStack
    LiveStack -->|"X-Service-Key + HTTP SSE"| AiLocal
    HttpClient -->|"Cookie + CSRF + traceparent"| LiveStack
    HttpClient --> PerfGate
    HttpClient --> BrowserProbe
    PerfGate --> Teardown
    BrowserProbe --> Teardown
```

---

## 3. Wave 5 八大工程轨道职责边界与架构锚点

> 下表聚焦 Wave 5 各轨道在本仓库现有架构边界内的职责归属与不可破坏不变量；所有代码链接均锚定当前主干与 Track 5H 已落地资产，确保静态链接门禁零失效。

| 轨道 | 工程领域 | 关键架构边界与代码锚点 | 不可破坏不变量 |
|---|---|---|---|
| **Track 5A** | HTTP 契约、流式传输与网关韧性 | [AiGatewayService.java](../../campus-shopping-infrastructure/src/main/java/cn/bugstack/ai/infrastructure/gateway/AiGatewayService.java)、[AiStreamEndpoint.java](../../campus-shopping-trigger/src/main/java/cn/bugstack/ai/trigger/http/AiStreamEndpoint.java)、[streaming.md](../api/streaming.md) | 两阶段受控 SSE（`started` → 可选 `proposal_preview` → `delta` → `completed`）零 gzip 缓冲；熔断器按错误类型精确隔离；异常链零凭据与下游正文泄漏 |
| **Track 5B** | 商品目录、库存并发与履约核销 | [lock-ordering.md](lock-ordering.md)、[transactions-and-events.md](transactions-and-events.md) | 价格/库存/资格由 Java/MySQL 实时复验；多 SKU 操作严格按 `skuId` 升序加锁，恒定维护 `available + reserved == onHand`；6 位自提核销码幂等实扣 |
| **Track 5C** | 多租户鉴权、会话安全与平台治理 | [SessionSecurityConfig.java](../../campus-shopping-app/src/main/java/cn/bugstack/ai/config/SessionSecurityConfig.java)、[PlatformGovernanceController.java](../../campus-shopping-trigger/src/main/java/cn/bugstack/ai/trigger/http/PlatformGovernanceController.java) | 登录强制轮换 `JSESSIONID` 并校验 CSRF；静态页与接口输出 `Content-Security-Policy` 与 `X-Content-Type-Options: nosniff`；跨商户与越权管理访问失败关闭 |
| **Track 5D** | 数据库契约、迁移守卫与只读核验 | [SchemaVersionGuard.java](../../campus-shopping-app/src/main/java/cn/bugstack/ai/config/SchemaVersionGuard.java)、[schema.sql](../../campus-shopping-app/src/main/resources/schema.sql)、[database-manifest.json](../../campus-shopping-app/src/main/resources/database-manifest.json) | 迁移文件发布后不可修改；应用启动 `DB_INIT_MODE=never` 仅做只读版本与 SHA-256 校验，绝不执行隐式升级 DDL |
| **Track 5E** | AI 导购租约、受控 Agent 与权限隔离 | [SDD-REDIS-12.md](../specs/SDD-REDIS-12.md)、[SDD-AI-STREAMING-13.md](../specs/SDD-AI-STREAMING-13.md)、[AgentRuntimeGateway.java](../../campus-shopping-infrastructure/src/main/java/cn/bugstack/ai/infrastructure/gateway/AgentRuntimeGateway.java) | AI 长调用不持有数据库事务/行锁；会话 600s `turn_token` 短事务原子落盘；全量公开商品召回绝不退回“最新 100 件”预截断 |
| **Track 5F** | Python 检索服务、可观测性与本地确定性运行 | [main.py](../../ai-service/app/main.py)、[config.py](../../ai-service/app/config.py)、[observability.py](../../ai-service/app/observability.py) | `create_app` 工厂在无外部 LLM/向量密钥下可确定性运行本地检索与流式分片；并发执行许可严格持有至流结束释放；Prometheus `0.0.4` 指标零 raw CR |
| **Track 5G** | Vue 3 前端交付、静态打包与经营可观测 | [FRONTEND.md](../development/FRONTEND.md)、[build-ui-bundle.py](../../scripts/build-ui-bundle.py)、[MerchantInsightsController.java](../../campus-shopping-trigger/src/main/java/cn/bugstack/ai/trigger/http/MerchantInsightsController.java)、[ObservabilityMetricsEndpoint.java](../../campus-shopping-trigger/src/main/java/cn/bugstack/ai/trigger/http/ObservabilityMetricsEndpoint.java) | SPA 由 `ui.bundle.js` 确定性构建，零手改静态副本、零 `v-html`；管理员指标端点 `/api/v1/admin/observability/metrics` 强制管理员鉴权 |
| **Track 5H** | 隔离三进程实时全栈编排与架构文档 | [verify-live-fullstack.py](../../scripts/verify-live-fullstack.py)、[test_wave5_live_harness.py](../../scripts/tests/test_wave5_live_harness.py)、[application.yml](../../campus-shopping-app/src/main/resources/application.yml) | 提供 `--self-test`（<5s 零外部二进制回环自检）与 `--live`（临时 MySQL 8 + FastAPI + Spring Boot JVM 全链路 E2E + AI SSE + Prometheus + 性能 SLO + 可选 Chromium 冒烟）双模式编排 |

---

## 4. Wave 5 可复现自动化验证矩阵

所有本地验证脚本默认仅输出至 `.gitignore` 忽略的 `var/verify/` 目录，绝不触碰已跟踪的 `docs/testing/evidence/`（HTTP 接口契约见 [http-api.md](../api/http-api.md)）：

| 验证层级 | 验证资产 | 可复现执行命令 | 验证范围与证据级别 |
|---|---|---|---|
| **三进程编排器快速自检** | [verify-live-fullstack.py](../../scripts/verify-live-fullstack.py) | `python -X utf8 scripts/verify-live-fullstack.py --self-test` | 端口隔离、路径沙箱、凭据脱敏、22 份迁移清单一致、三进程命令组装、回环全链路 E2E + SSE + Prometheus + 性能 SLO（<5s，零外部二进制） |
| **三进程实时全栈真实验收** | [verify-live-fullstack.py](../../scripts/verify-live-fullstack.py) | `python -X utf8 scripts/verify-live-fullstack.py --live --mysql-bin <mysql_bin> --jar <jar_path>` | 临时 MySQL 8 + 真实 FastAPI + 真实 Spring Boot JVM 端到端业务流、Java↔FastAPI 真实 SSE、管理员 Prometheus 指标、联动 [benchmark-wave3-perf.py](../../scripts/benchmark-wave3-perf.py)（可选 `--with-browser` 启用 Chromium 冒烟） |
| **Python 脚本门禁单测总集** | [test_wave5_live_harness.py](../../scripts/tests/test_wave5_live_harness.py) | `python -X utf8 -m unittest discover -s scripts/tests -v` | 覆盖 Wave 2–Wave 5 全部门禁脚本的单元测试、反向变异与泄露阻断断言 |
| **隔离 MySQL 完整迁移与 Maven 验收** | [verify-mysql-isolated.py](../../scripts/verify-mysql-isolated.py) | `python -X utf8 scripts/verify-mysql-isolated.py --mysql-bin <mysql_bin>` | 真实临时 MySQL 8 多基线升级/重放/漂移审计与完整 Maven 集成测试 |
| **全仓静态契约与 DDD/SQL 安全门禁** | [verify-release.py](../../scripts/verify-release.py)、[verify-ddd-boundaries.py](../../scripts/verify-ddd-boundaries.py)、[verify-mybatis-safety.py](../../scripts/verify-mybatis-safety.py) | `python -X utf8 scripts/verify-release.py`<br>`python -X utf8 scripts/verify-mybatis-safety.py` | Java 语法树接口实现、MyBatis XML 表列与 SQL 注入审计、Markdown 链接完整性与代码围栏闭合 |

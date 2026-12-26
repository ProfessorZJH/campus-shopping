# Campus Buyer Agent & Intelligent UI 演进消融与延迟拆解报告（2026-12-26）

> 本文档汇总校园智能导购平台从 `v1` 至 `Agent v5 + Intelligent UI v3.1` 的核心架构演进、实测延迟拆解、协议安全与并发压测门禁，以及 23 用例双模评测集的复现命令。所有数据均对应仓库已合入主线提交或独立实测证据，不混用离线模拟与真实 Live 指标。

## 1. 架构演进消融总表（v1 → Agent v5 → IUI v2 → IUI v3 → IUI v3.1）

| 阶段 / 版本 | 核心提交 / PR | 关键架构变化 | 交互 UI 首帧延迟 (TTFP) | 首编通过率 | 安全与事实约束 | 验证层级 |
| :--- | :--- | :--- | ---: | ---: | :--- | :--- |
| **v1（早期正则/模板）** | 历史基线 | 规则正则拦截 + 静态商品卡片模板 | N/A（无动态 UI） | N/A | 依赖脆弱正则，易误拦 | 已归档 |
| **Agent v5（ADR-028）** | `e0e6be28` (PR #152) | 原生 6-Tool 决策循环 + 真相先锁（Draft-First, Narrate-Second）+ SSE v3 6 事件 + QuickJS-NG WASM 沙盒 | 依赖旧双流路径 | 早期基线 | 零交易写权限、Java/MySQL 100% 实时复验 | unit / integration |
| **IUI v2** | `c8313115` (PR #154) | 重建 Intelligent UI v2，修正超预算诚实展示、视觉与安全问题；采用双流串行生成 | ~11.40 s | 75% | CSP 零违规、禁 `v-html` | live（PR #154 基线） |
| **IUI v3** | `d8cbf5a5` (PR #155) | 单流 `:::iui ... :::end` 边吐边编 + 锁价骨架前置 + 局部 UI 自修 + Chart.js v4 四类图表 & Lucide 内核 + Babel AST 静态预检 | **5.67 s**（23 用例实测均值） | **100%** | `executesModelJs: false`、真 CSP 0 违规 | live（23 用例盲测） |
| **IUI v3.1（增量 1）** | `40cb4831` (PR #156) | `catalog.ts → spec.json` 协议单源化 + 清理 16 条死脚本 + 精选 8 个冻结纯函数 `Fn.*` + `UNKNOWN_FN_HELPER` 静态预检 | 与 v3 持平 | **100%** | 消灭前后端组件/属性漂移 | build / unit |
| **IUI v3.1（增量 2）** | PR #157 (`72a089f1`, `1a3de232`) | 首轮服务端确定性预召回直喂 + Round 0 单轮 `commit_recommendation_draft` 快路径 + 同参去重缓存 + 预召回跳过公网慢 Embedding | **4.11 s**（实测场景 B，含 1.30s 预召回 Embedding；`1a3de232` 跳过后理论压至 **~2.85 s**） | **100%**（场景 A/B） | 规则/订单/寒暄/纯越权 0 误触 | live（`72a089f1` 5 场景）+ unit（`1a3de232`） |
| **IUI v3.1（增量 3）** | 当前分支 `feat/iui-multi-layout-and-eval-suite` | 放开 4 类多布局路由（破除单一白底卡片束缚）+ 4192 并发压测 & 429 门禁 + 23 用例双模评测集 | 保持快路径增益 | **100%**（Fixture 23/23 + 4192 32 并发） | 4192 64 会话 429 门禁 + AI 并发 4 槽 429 门禁 | build / unit / local HTTP stress |

## 2. PR #157 真实全栈 Live 5 场景延迟拆解（证据：`var/verify/pr157_live_results.json`）

测试环境：独立隔离库 `campus_iui_pr157_eval`、Redis `16379`、GenUI 编译服务 `4192`、Python AI `8100`、全 7 模块编译 Java `8091`、真实外部 LLM（独立上下文 Gemini Helium 子 Agent 执行）。

| 场景 | 用户问题 | `prefetchMs` | `prefetchHitCount` | `prefetchFastPath` | `llmFirstRoundMs` | `truthLockMs` | `iuiCompileFirstFrameMs` | `e2eIuiFirstFrameMs` (TTFP) | `iuiFirstCompileOk` | `toolCallsCount` |
| :--- | :--- | ---: | ---: | :---: | ---: | ---: | ---: | ---: | :---: | ---: |
| **A** | 宿舍 6 人 120 元看球买零食饮料，做个预算滑块 | 1416 ms | 16 | `true` | 3209 ms | 32 ms | 866 ms | 6668 ms | `true` | 1 |
| **B** | 对比几款无糖饮品并画象限图 | 1305 ms | 12 | `true` | 2198 ms | 12 ms | 594 ms | **4111 ms** | `true` | 1 |
| **C** | 推荐20元以内便宜的气泡水（库中无气泡水） | 1223 ms | 0 | `false` | 834 ms | 13 ms | - | -（原生卡） | - | 9（含 1 次 0ms 缓存命中） |
| **D** | 门店几点开门？怎么申请退款？ | **0 ms** | **0** | `false` | 717 ms | 0 ms | - | - | - | 2 |
| **E** | 帮我查一下我的历史订单和取件码 | **0 ms** | **0** | `false` | 926 ms | 0 ms | - | - | - | 1 |

**关键根因洞察**：
- 场景 A/B 均在 Round 0 一步直接触发 `commit_recommendation_draft`（`prefetchFastPath = true`、`toolCallsCount = 1`），成功砍掉 1 轮完整公网 LLM 往返。
- 实测同时暴露 `prefetchMs` 达 1223–1416ms，远高于后续 MySQL 直查的 7–23ms——根因在于预召回路径附带触发了公网 Embedding 语义召回。随后在 `1a3de232` 中通过 `ContextVar`（`is_in_catalog_prefetch()`）让首轮预召回直走毫秒级 MySQL 检索，同时保留模型主动补充搜索的完整语义召回能力，并修复 `_PREFETCH_NOISE_RE` 残留单字 `"画"` 的问题。

## 3. 并发门禁与 4192 编译服务压测结论

- **Python AI 并发准入门禁**（`ai-service/tests/test_iui_23_benchmark.py`）：`AI_MAX_CONCURRENT_REQUESTS=4` 占满 4 个并发槽位时，第 5 个请求立即 Fail-Closed 返回 HTTP `429`，释放后恢复 `200`。
- **GenUI 4192 编译服务并发压测**（`genui-engine/tests/compile-server-concurrency.test.ts`）：
  - 32 路并发真实 HTTP `/api/compile/session/push` + `/verify` + `/dispose` 混跑 4 种多布局模板（`inline_prose_calc` / `side_by_side_editorial` / `chart_focus_canvas` / `budget_workbench_card`）：100% 通过、0 会话泄漏（`activeSessions === 0`、`inflightCompiles === 0`）；
  - 64 路活跃会话占满上限后，第 65 路立即返回 HTTP `429`。

## 4. 可复现命令

```powershell
# 1. 协议单源化校验 + genui-engine 全量测试（含 4192 并发压测与 Fn.* 单测）
npm run spec:check --prefix genui-engine
npm run typecheck --prefix genui-engine
npm test --prefix genui-engine

# 2. 23 用例双模评测集 —— Fixture 离线回放模式（0 外部 API 消耗）
Push-Location ai-service
python -m evaluation.iui_23_benchmark --mode fixture --output ../var/verify/iui-23-fixture.json
Pop-Location

# 3. 23 用例双模评测集 —— Live 真机全栈模式（需先启动隔离全栈服务）
Push-Location ai-service
python -m evaluation.iui_23_benchmark --mode live --base-url http://127.0.0.1:8091 --output ../var/verify/iui-23-live.json
Pop-Location

# 4. ai-service 全量单元测试（含 23 用例 Fixture 回归与 429 并发门禁）
Push-Location ai-service
python -m pytest -q tests/test_iui_23_benchmark.py tests/test_intelligent_ui.py tests/test_agent_v5_rebuild.py
Pop-Location
```

## 5. 未验证范围声明

- `1a3de232`（预召回跳过公网慢 Embedding）与多布局路由放开后的 **全量 23 用例真实外部 LLM Live 复测**尚未重新执行；上表中 `~2.85 s` 为基于 `72a089f1` 场景 B 实测 `4111 ms - 1305 ms + ~45 ms` 的理论推算，正式论文定稿前建议运行上方 `--mode live` 命令采集最新实测值替换。

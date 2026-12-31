# Phase 00 可复现实验与基准工具套件（Reproducible Experiment Suite）

本目录包含 Phase 00（目标架构冻结、历史资产审计与三基线同条件对照实验）的全部可执行脚本、固定测试商品快照、冻结隐藏测试集、7 门禁因果行为 Oracle 及机器可读实验结果。

**零正式业务入侵保证**：所有脚本均在隔离的 Git Worktree 与临时构建产物目录中运行，**不修改**主分支任何 Java、Python、Vue 业务代码、数据库迁移或现有 OpenUI 运行路径，且**不记录或输出**任何 API Key、Cookie、Token 或本机绝对路径。

---

## 1. 固定不可变实验基线

| 基线标识 | Worktree 目录名 | 固定 Commit SHA | 技术路径定位 |
|---|---|---|---|
| **Baseline A** | `baseline-a` | `e8d8f77253b13c4e954c1ec54917f03e7c74f669` | PR #163 删除旧引擎前的双轨桥接提交：保留完整 `genui-engine/`（MDX-like 编译器 + QuickJS-NG WASM + `HostReconciler` + 34 个 `Iui*.vue` 原语） |
| **Baseline B** | `baseline-b` | `780e390ad857f0c40560a7056b92544972003021` | 当前正式商城 `main` 主线（PR #170）：单轨 OpenUI Lang（`@openuidev/react-lang@1.4.2` + `Campus*` 预制微工具） |
| **Baseline C** | `baseline-c` | `db568d0a3791a05e25b9e2576ae73578848a3143` | PR #171 分支：恢复 `@openuidev/intelligent-ui-library@0.0.7` 50 个安全原子组件 + `QtyStepper`/`ProductThumb` + 60fps 交互优化 |

> **Baseline A 最小构建兼容适配记录**：在 `e8d8f772` 中，`IntelligentUiBlock.vue` 同时包含旧 QuickJS 渲染分支与异步 `defineAsyncComponent(() => import('../openui/OpenUiHost.vue'))`。为纯粹测试历史自研 QuickJS-NG WASM 引擎且不改动 `baseline-a` 任何源文件，`start_baseline_vite_servers.mjs` 仅在 `baseline-a` 的临时 Vite 打包插件中对未启用的 `openui/OpenUiHost.vue` 注入空组件虚拟桩（`UnusedOpenUiHostStub`），使 `genui-engine/compiler`、`genui-engine/runtime`、`genui-engine/protocol` 与 34 个 `Iui*.vue` 原语保持 100% 原始代码运行。

---

## 2. 目录文件清单

- `common.py`：跨平台相对路径解析、Git Worktree 定位、敏感配置只读加载与本机绝对路径脱敏序列化工具。
- `prepare_baselines.py`：校验或自动检出三套固定 Commit 的隔离 Git Worktree，输出 `results/baseline_manifest.json`。
- `check_environment.py`：检查 Python 3.11、Node 22、JDK 17、Playwright Chromium 及 OpenAI API 模型可用性（零密钥输出），生成 `results/environment_manifest.json`。
- `catalog_fixture.json`：三套基线共用的 12 款校园真实商品、规格、无糖/辣度属性与库存锁定快照（`drf_phase00_campus_12sku_v1`）。
- `frozen_hidden_tasks.json`：由独立评审角色（Agent H）在实验前盲态设计并做 SHA-256 冻结的 6 项隐藏测试任务（`H01`–`H06`）与 4 项负向 Oracle 规范（Canonical Payload SHA-256: `eb9761f88f281fe5ac5721bfb639bcb3440a698f91f3a6b30c258c32d4c77cf1`）。
- `measure_js_parsers.mjs` + `reproduce_p00_issues.py`：`P00-01`–`P00-07` 可重复实验（含 R1 新增 `exactScannerCharVisits` 操作计数斜率证明与 `1KB/4KB/16KB` 真实回环 HTTP/TCP 字节测量），输出 `results/v2/p00_reproductions_v2.json`。
- `oracle.py` + `test_oracle_negative.py`：统一严格行为 Oracle v2.1.0（直接接入所有真实实验入口）及真实 Chromium `23` 负向陷阱（含 9 项经真实 `verify_live_output_in_browser()` 回归的外部与独立反证攻击 `EXT-01`–`EXT-09`）+ `2` 正向对照，输出 `results/v2/oracle_negative_tests_v2.json`。
- `start_baseline_vite_servers.mjs`：将三套固定基线 `IntelligentUiBlock.vue` 构建为隔离临时生产包并按操作系统临时空闲端口挂载本地回环测试服务。
- `run_deterministic_benchmarks.py`：**L1 确定性运行时与真实浏览器套件 v2**——30 题 × 3 基线（含真三滑块 `C01` + `S2=53, S1->200` 夹紧、真 HTTP SSE 断线重连 `F02`、背压有界队列 `F03` 及零 sleep `First Interactive` / `Event-to-Paint`），输出 `results/v2/deterministic_benchmarks_v2.{json,csv}`。
- `run_live_model_benchmarks.py` + `live_stage_runner.py` + `test_pipeline_cache_isolation.py`：**L2 三阶段解耦流水线（`Capture -> Browser Replay -> Semantic Evaluation`）**——支持 `--stage {capture,replay,evaluate,all}`、`--fresh`、`--resume`、`--run-id`、`--capture-file`、`--max-tokens`；每轮输出 15 字段 `manifest.json`（含 `oracleSha256`/`harnessSha256`/`runnerSha256`），严禁静默复用旧判分；输出 `results/v2/runs/<run-id>/` 及 8 项缓存隔离自测 `results/v2/pipeline_cache_tests.json`。
- `reproduce_sample67_isolated.py`：**样本 `#67` 独立 OS Watchdog 隔离复现**——4 阶段（原料/流式守卫/终帧热修补/浏览器载荷）词法统计 + 独立子进程 `67A/67B/67C/67D` 对照，输出 `results/v2/sample67_reproduction.json`。
- `verify_formal_guide_d01.py`：**L4 未修改正式 `Guide.vue` (`/#/ai`) `D01` 生命周期测试**——记录全部 9 项强制字段与 4 张真实页面截图，输出 `results/v2/formal_guide_d01.json`。
- `verify_l3_realtime_stream.py`：**L3 实模实时流并发操作对照**——实时 SSE token 流与浏览器并发拖拽交互（`B01, D01, E01` × A/B/C），输出 `results/v2/l3_realtime_streaming.json`。
- `verify_l4_e02_e03_transaction.py`：**L4 隔离 MySQL 8.0 + 未修改 `campus-shopping-app.jar` 真实 `E02` / `E03` 交易验证**（含 Maven 集成测试与自动清理隔离库），输出 `results/v2/l4_java_mysql_e02_e03.json`。
- `verify_capability_matrix.py`：校验 `CAPABILITY-MATRIX.json/.md` 的 16 项能力 ID、**精确 13 阶段路线（`Phase 00`–`Phase 12`）**、禁 Phase 05 切流与禁 `IUI-ARCH-016 == VERIFIED`。
- `aggregate_results.py`：保留 `results/v1/` 原封不动，汇总生成 `results/v2/r1_metrics_comparison.json` 与 `results/v2/phase00_master_summary_v2.json`，并执行脱敏、无本机绝对路径与无虚构浏览器遥测校验。

---

## 3. 一键独立复现步骤（支持 `$0` API 费用全离线复现）

在仓库根目录下按顺序执行：

```bash
# 1. 准备三套固定历史基线 Worktree 并核验环境
python scripts/intelligent-ui-reconstruction/phase-00/prepare_baselines.py
python scripts/intelligent-ui-reconstruction/phase-00/check_environment.py

# 2. 校验 13 阶段架构治理与能力矩阵门禁
python scripts/intelligent-ui-reconstruction/phase-00/verify_capability_matrix.py

# 3. 执行统一严格语义 Oracle v2.1.0 23 负向 + 2 正向自测与 8 项缓存隔离测试（$0 API）
python scripts/intelligent-ui-reconstruction/phase-00/test_oracle_negative.py
python scripts/intelligent-ui-reconstruction/phase-00/test_pipeline_cache_isolation.py

# 4. 执行样本 #67 独立 OS Watchdog 隔离复现（$0 API）
python scripts/intelligent-ui-reconstruction/phase-00/reproduce_sample67_isolated.py --timeout-sec 20

# 5. 执行 L0 P00-01..07（含 Theta(N^3) op-count 与回环 TCP 实测字节）与 L1 30 题确定性套件 v2
python scripts/intelligent-ui-reconstruction/phase-00/reproduce_p00_issues.py
python scripts/intelligent-ui-reconstruction/phase-00/run_deterministic_benchmarks.py

# 6. 执行 L2 离线浏览器回放 + 语义评估（从已提交脱敏原始捕获重跑，零付费 API 调用）
python scripts/intelligent-ui-reconstruction/phase-00/run_live_model_benchmarks.py --stage replay --run-id v2-live-1400tok --capture-file scripts/intelligent-ui-reconstruction/phase-00/results/v2/raw_captures/v2_full_72_1400tok.jsonl --fresh
python scripts/intelligent-ui-reconstruction/phase-00/run_live_model_benchmarks.py --stage evaluate --run-id v2-live-1400tok

# 7. 执行 L4 未修改正式 Guide.vue D01 与隔离 MySQL 8.0 + 未修改 Spring Boot E02/E03 真交易验证
python scripts/intelligent-ui-reconstruction/phase-00/verify_formal_guide_d01.py
python scripts/intelligent-ui-reconstruction/phase-00/verify_l4_e02_e03_transaction.py

# 8. （可选付费）执行 L3 实时流并发操作（9 次 OpenAI API，约 $0.18）
python scripts/intelligent-ui-reconstruction/phase-00/verify_l3_realtime_stream.py

# 9. 汇总 v1/v2 全部指标对照并执行脱敏与无虚构遥测卫生扫描
python scripts/intelligent-ui-reconstruction/phase-00/aggregate_results.py
```

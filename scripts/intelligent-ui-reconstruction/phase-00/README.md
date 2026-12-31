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
- `measure_js_parsers.mjs` + `reproduce_p00_issues.py`：针对 `P00-01`（多 UI Block 5 种分片模式含跨字节 UTF-8）、`P00-02`（换行依赖分层剥离）、`P00-03`（首帧正则/AST/DOM 三重误判）、`P00-04`（`1KB`–`256KB` 五档渐进复杂度实测）、`P00-05`（流式与终态 hotpatch 差异及 `Guide.vue` `done` 重挂载丢状态）、`P00-06`（动态逻辑正反例与 QuickJS WASM vs OpenUI 对比）、`P00-07`（模型真实性与 Java `diagnostics = null` 断链）的可重复实验，输出 `results/p00_reproductions.json`。
- `oracle.py` + `test_oracle_negative.py`：7 门禁因果行为评测 Oracle 及真实 Chromium 负向自测（验证拒绝香蕉计数器静态陷阱、死滑块、单输入硬编码算术、跨父级串扰、流结束回弹与篡改单价 6 类陷阱），输出 `results/oracle_negative_tests.json`。
- `start_baseline_vite_servers.mjs`：将三套固定基线 `IntelligentUiBlock.vue` 构建为隔离临时生产包并按操作系统临时空闲端口挂载本地回环测试服务。
- `run_deterministic_benchmarks.py`：**实验 A（确定性运行时与真实浏览器实验）**——在 Headless Chromium 中对三套基线执行 24 项公开任务 + 6 项隐藏任务（共 90 次基线运行）及 4 类视口/深浅色矩阵（`1440×900` Light/Dark、`390×844`、`360×800`），输出 `results/deterministic_benchmarks.json`、`.csv` 及真实截图。
- `run_live_model_benchmarks.py` + `live_stage_runner.py`：**实验 B（两阶段解耦真实 OpenAI 模型全链路对照实验）**——支持 `--stage capture`（纯 Python 45s 硬超时并发流式采样与逐条即时落盘，**全程 0 个 Node/浏览器进程**）与 `--stage replay`（一次性 ~20s 本地浏览器因果交互校验并自动清理进程），使用真实 OpenAI `gpt-4.1`、各基线原生未改动提示词与 `n=3` 轮次 `ABC/BCA/CAB` 顺序轮换，输出 `results/live_model_benchmarks.json`、`.jsonl`、`.csv`（无可用密钥时诚实输出 `BLOCKED`）。
- `verify_capability_matrix.py`：校验 `CAPABILITY-MATRIX.json` 与 `CAPABILITY-MATRIX.md` 的 16 项能力字段完整性与状态一致性。
- `aggregate_results.py`：汇总全部实验数据并执行脱敏与无绝对路径卫生扫描，输出 `results/phase00_master_summary.json`。

---

## 3. 一键独立复现步骤

在仓库根目录下按顺序执行：

```bash
# 1. 准备并核验三套固定历史基线 Worktree（及确保对应依赖已就绪）
python scripts/intelligent-ui-reconstruction/phase-00/prepare_baselines.py

# 2. 检查运行环境、Playwright Chromium 与（可选）OpenAI API 模型可用性
python scripts/intelligent-ui-reconstruction/phase-00/check_environment.py

# 3. 执行评测 Oracle 负向自测（证明 6/6 陷阱拒绝 + 1/1 正向控制通过）
python scripts/intelligent-ui-reconstruction/phase-00/test_oracle_negative.py

# 4. 执行 P00-01 至 P00-07 源码与浏览器实证复现（含 1KB..256KB 五档扩展基准）
python scripts/intelligent-ui-reconstruction/phase-00/reproduce_p00_issues.py

# 5. 执行实验 A：30 题 × 3 基线确定性运行时与多视口真实浏览器对照实验
python scripts/intelligent-ui-reconstruction/phase-00/run_deterministic_benchmarks.py

# 6. 执行实验 B：两阶段解耦真实 OpenAI API 三基线轮换实验（需本地私有 .env 配置 OPENAI_API_KEY）
#    阶段 1：纯 Python 带 45s 硬超时采样落盘（全程 0 个 Node 进程）
python scripts/intelligent-ui-reconstruction/phase-00/run_live_model_benchmarks.py --stage capture
#    阶段 2：一次性 ~20s 本地浏览器离线回放与因果交互校验
python scripts/intelligent-ui-reconstruction/phase-00/run_live_model_benchmarks.py --stage replay

# 7. 校验长期架构能力矩阵并汇总全部机器可读结果与脱敏门禁
python scripts/intelligent-ui-reconstruction/phase-00/verify_capability_matrix.py
python scripts/intelligent-ui-reconstruction/phase-00/aggregate_results.py
```

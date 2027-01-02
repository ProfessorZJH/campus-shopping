# 21 · Phase 04 综合验收报告与独立审查复现指南

## 1. 一键复现与模块化独立执行命令 `[PROJECT_DECISION]`

在仓库根目录（无外部付费 API 依赖、无需启动 MySQL 或 Java 服务、完全离线可复现）执行：

```bash
# 1. 一键执行 Phase 04 全量门禁（功能 + 30 真实浏览器场景 + 12,250 步差分 + 30 错误变体 + 五轮性能 & 100 轮生命周期 + 历史阶段回归 + 解耦报告校验器 + 治理矩阵 + verify-release）
python -X utf8 scripts/intelligent-ui-reconstruction/phase-04/verify_all.py

# 2. 按模块分别独立运行各验收支柱
python -X utf8 scripts/intelligent-ui-reconstruction/phase-04/verify_all.py --mode=functional
python -X utf8 scripts/intelligent-ui-reconstruction/phase-04/verify_all.py --mode=browser
python -X utf8 scripts/intelligent-ui-reconstruction/phase-04/verify_all.py --mode=differential
python -X utf8 scripts/intelligent-ui-reconstruction/phase-04/verify_all.py --mode=mutation
python -X utf8 scripts/intelligent-ui-reconstruction/phase-04/verify_all.py --mode=performance
python -X utf8 scripts/intelligent-ui-reconstruction/phase-04/verify_all.py --mode=history

# 3. 单独运行与执行器完全解耦的报告及原始样本校验器（不启动任何实时基准，含 3 项反向自测）
python -X utf8 scripts/intelligent-ui-reconstruction/phase-04/verify_all.py --mode=validate-reports
```

---

## 2. 原始证据产物清单（`scripts/intelligent-ui-reconstruction/phase-04/results/`）

| 产物文件 | 内容与用途 | 隐私与脱敏校验 |
| :--- | :--- | :---: |
| [`pre-fix-dynamic-collision-reproduction.json`](../../../../scripts/intelligent-ui-reconstruction/phase-04/results/pre-fix-dynamic-collision-reproduction.json) | 修复前在 Phase 03 基准 `8776c8a3` 上捕获的真实动态 `text`/`fragment` ID 碰撞失败现场 | **PASS** |
| [`post-fix-dynamic-collision-verification.json`](../../../../scripts/intelligent-ui-reconstruction/phase-04/results/post-fix-dynamic-collision-verification.json) | 修复后同一探针 `0` 碰撞验证报告 | **PASS** |
| [`browser-acceptance-report.json`](../../../../scripts/intelligent-ui-reconstruction/phase-04/results/browser-acceptance-report.json) | Playwright + 真实 `Chromium 148.0.7778.96` 全部 30 个场景（`B01`–`B30`）详细记录 | **PASS** |
| [`differential-report.json`](../../../../scripts/intelligent-ui-reconstruction/phase-04/results/differential-report.json) | `250` 步路线图基线 + `12 × 1,000 = 12,000` 步固定种子独立 Oracle 差分报告 | **PASS** |
| [`mutation-report.json`](../../../../scripts/intelligent-ui-reconstruction/phase-04/results/mutation-report.json) | 生产基线通过证明 + `M01`–`M30` 全部 `30/30` 变体击杀探针与失败原因 | **PASS** |
| [`performance-report.json`](../../../../scripts/intelligent-ui-reconstruction/phase-04/results/performance-report.json) | 连续 5 轮独立子进程 × 6 档规模（`32..10,000`）× 17 项指标 + `100` 轮生命周期零残留报告 | **PASS** |
| [`performance-samples.csv`](../../../../scripts/intelligent-ui-reconstruction/phase-04/results/performance-samples.csv) | 全部 5 轮未经删减的逐次原始耗时样本 CSV | **PASS** |
| [`phase04_validation_report.json`](../../../../scripts/intelligent-ui-reconstruction/phase-04/results/phase04_validation_report.json) | `verify_all.py` 全量门禁汇总报告 | **PASS** |

---

## 3. Gates A–O 逐项核验结论

- **Gate A（架构与历史交接契约一致）**：**PASS** — 完整消费 `SafeRuntimeEvaluationOutput` (`iui-runtime-output/1.0`)，复用五元组 `StateIdentity`。
- **Gate B（核心 Reconciler 零 DOM / Vue / React，可独立 Node 执行）**：**PASS** — `tsconfig.json` `"lib": ["ES2022"]`, `"strict": true`，零框架依赖，Node 单测全通。
- **Gate C（层次作用域身份正确，动态 `text`/`fragment` 碰撞已解决）**：**PASS** — 双射 `%` 转义编码 + 类型感知 Key + 修复前后对比实证齐全。
- **Gate D（LIS 最少移动验证通过）**：**PASS** — $n=1\dots7$ 全部 `5,913` 个排列经独立 BFS 最短路与 DP LIS 双重穷举 `moveCount === retainedCount - LISLength`。
- **Gate E（平台无关 UI Patch 完整回放一致）**：**PASS** — `iui-ui-patch/1.0` JSON 往返、`structuredClone`、`.jsonl` 回放、中途失败原子回滚与 `FULL_SNAPSHOT_RECOVERY` 全通。
- **Gate F（`D01`–`D04`、`H04` 全部通过）**：**PASS** — 真实 Chromium 浏览器内逐项实测通过。
- **Gate G（30 个真实浏览器场景全部通过）**：**PASS** — `B01`–`B30` `30/30` 通过，`pageErrors=0, consoleErrors=0`。
- **Gate H（至少 10,000 步差分测试通过）**：**PASS** — `250 + 12,000 = 12,250` 步独立 Oracle 差分 `0` 偏差。
- **Gate I（30 个错误变体全部检出）**：**PASS** — `M01`–`M30` `30/30` (`100%`) 盲盒行为探针检出。
- **Gate J（五轮性能结果完整且满足本阶段门槛）**：**PASS** — `1,024` 单叶 `P95 = 0.9748 ms <= 8 ms`；`4,096` 逆序 `P95 = 33.7087 ms <= 50 ms`；`1,024` 无变化 `0` 操作；主线程 Long Task `0`。
- **Gate K（100 轮生命周期无逻辑资源残留）**：**PASS** — `100/100` 轮 `Dispose` 后 9 项逻辑资源计数全归零，健康同伴会话零干扰。
- **Gate L（Phase 01–03 受影响功能无回归）**：**PASS** — Phase 01 语言规范、Phase 02 编译器、Phase 03 隔离运行时（含 R1/R2 四类高阶闭包与 `50/50` 变体）及正式前端单测全量通过。
- **Gate M（商城交易写权限边界未改变）**：**PASS** — AI 零写权限，`CommerceDraftIntent` 只读确认契约与 Java/MySQL 权威边界完好。
- **Gate N（文档、原始报告和复现脚本齐全）**：**PASS** — 22 份阶段文档、更新后的 `CAPABILITY-MATRIX`、原始 JSON/CSV/PNG/Trace 与解耦校验器齐全。
- **Gate O（没有提前切换正式商城默认生成式 UI 引擎）**：**PASS** — 线上默认 OpenUI 路径零改动。

**阶段状态声明**：`READY_FOR_INDEPENDENT_REVIEW`（等待外部独立审查，不自行批准、不自行合并、不提前进入 Phase 05）。

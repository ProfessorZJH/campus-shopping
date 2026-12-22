# GenUI Ω Rebuild · Phase 04 验收报告

> **分支**：`codex/genui-rebuild-phase-04`（堆叠自 PR `#148` 提交 `0af20cf3`）  
> **日期**：2026-12-22

---

## 1. 启动与验收命令

```bash
cd genui
npm ci
npm run typecheck          # TypeScript 类型检查
npm test                   # 10 个测试文件 / 69 项自动化测试（含 Phase 01-03 全部 53 项回归）
npm run build              # 零 Babel 生产构建
npm run bench:reconciler   # 100 / 500 / 1000 节点协调器与线传输对照基准
npm run e2e:phase04        # 真实 Chromium 场景 A-I 验收与截图
python e2e/runtime_e2e.py      # Phase 03 场景 A-H 回归
python e2e/click_race_e2e.py   # 240 次流式点击 + 混合滑块点击回归
python e2e/race_stress_e2e.py  # 30 次温度转换器回归
```

仓库门禁（根目录）：

```bash
python -X utf8 scripts/verify-release.py
```

---

## 2. 实际验证结果

| 检查项 | 验证层级 / 命令 | 实际结果 |
|---|---|---|
| TypeScript 类型检查 | `build` · `npm run typecheck` | **PASS**（0 错误） |
| 单元/集成/差分与 P0-01 回归 | `unit/integration` · `npm test` | **PASS**（10 文件 / **69 测试**，包含前置 53 项 + P0-01 5 项 + 协调器差分 11 项，含 250 步随机树差分） |
| 零 Babel 生产构建 | `build` · `npm run build` | **PASS**（970ms，`index.js` `78.21 kB` / `22.98 kB` gzip） |
| Phase 04 真实 Chromium 场景 A–I | `e2e` · `python genui/e2e/phase04_e2e.py` | **PASS**（**9/9**，0 `consoleErrors`，0 `pageErrors`） |
| Phase 03 场景 A–H 回归 | `e2e` · `python genui/e2e/runtime_e2e.py` | **PASS**（**8/8**，5x 连续崩溃恢复，0 控制台/页面错误） |
| 240 次流式点击 + 混合滑块回归 | `e2e` · `python genui/e2e/click_race_e2e.py` | **PASS**（**10/10 轮 × 24 = 240/240** 零丢失零重复零 `REVOKED_EVENT_VERSION`；混合 `$60 / ¥420 / ¥360`） |
| 30 次温标转换器回归 | `e2e` · `python genui/e2e/race_stress_e2e.py` | **PASS**（**30/30** 温标转换通过，0 控制台/页面错误） |
| 协调器规模与线传输基准 | `bench` · `npm run bench:reconciler` | **PASS**（产物见 `var/verify/genui-rebuild-phase04/reconciler-benchmarks.json`） |
| 仓库静态与 DDD 边界门禁 | `static` · `python -X utf8 scripts/verify-release.py` | **PASS**（502 Java 源码 / 236 SQL / 0 错误） |

---

## 3. 真实 Chromium 场景 A–I 验收明细

| 场景 | 核心断言与实测指标 | 结果 | 截图 |
|---|---|---|---|
| **A** P0-01 预算确认屏障 | 连续 5 轮无等待 `180 → 确认 → 420`，每轮均 `confirmedBudget=180`、`currentBudget=420` | **PASS**（5/5） | [`01-scenario-a-p0-01-budget.png`](screenshots/01-scenario-a-p0-01-budget.png) |
| **B** 100 商品修改第 37 项 | `100/100` 行 DOM 节点引用保持 `===`；仅 `3` 次 DOM mutation、`lastCycleUpdates=6`、`unmountedNodes=0`；线传输 `4,835 B` vs 整树快照 `80,017 B`（**-94.0%**）；交互至 DOM `58.26 ms` vs `62.54 ms` | **PASS** | [`02-scenario-b-100-items-patch.png`](screenshots/02-scenario-b-100-items-patch.png) |
| **C** 列表重排序实体连续性 | 反转后顺序 `["p4","p3","p2","p1"]`；`p1SameDom=true`、`p2SameDom=true`；`p1` 保留 `Qty=3`、`p2` 保留勾选、`unmountedNodes=0` | **PASS** | [`03-scenario-c-reorder.png`](screenshots/03-scenario-c-reorder.png) |
| **D** 中文 IME 与流式生成 | 组合输入中 `value="校园导购"`、`focused=true`、`sameDom=true`、`selStart=2`；流结束后仍保持焦点/DOM/值且 Metric 同步 | **PASS** | [`04-scenario-d-ime-stream.png`](screenshots/04-scenario-d-ime-stream.png) |
| **E** 预算局部更新隔离 | `introSameDom=true`、**`introMutations=0`**；统计 `¥330`、提示 `Over budget`、`unmountedNodes=0` | **PASS** | [`05-scenario-e-scoped-budget.png`](screenshots/05-scenario-e-scoped-budget.png) |
| **F** 删除动态表单字段 | 删除 `fieldB` 后旧 `eventId` 的 `isEventLive=false`，宿主拦截 `rejectedDeadEvents=1`，`Total Clicks` 保持 `1`、`Active Fields=2` | **PASS** | [`06-scenario-f-deleted-field.png`](screenshots/06-scenario-f-deleted-field.png) |
| **G** Worker 崩溃与恢复 | 崩溃前 `seq=11` → 恢复并点击后 `seq=13`（严格单调递增），金额保留并推进至 `$26` | **PASS** | [`07-scenario-g-worker-recovery.png`](screenshots/07-scenario-g-worker-recovery.png) |
| **H** 长回答流式并发交互 | 流未结束时完成 20 次点击 + 滑块 `¥380` + 输入 `并发输入测试`，零 `REVOKED_EVENT_VERSION` | **PASS** | — |
| **I** 自定义未知交互源码 | 温标转换器经 SSE 编译执行，`100 C → 212 F / 373.2 K`，零业务组件 | **PASS** | [`08-scenario-i-unknown-converter.png`](screenshots/08-scenario-i-unknown-converter.png) |

---

## 4. 公平性能对照基准（`reconciler-benchmarks.json`）

环境：Node `v22.16.0`，`PROTOCOL_LIMITS.maxNodes = 512`。每组 40 次迭代；内存从 `7.73 MB` 升至 `19.02 MB`（结束 `RSS 95.17 MB`）。

| 规模 | 场景 | 沙箱准入 | 补丁数 | 快照字节 vs 补丁字节 | Diff P50/P95/P99 (ms) | Apply P50/P95/P99 (ms) | 整树克隆基线 P50 (ms) | 兄弟引用复用 |
|---|---|---|---:|---|---:|---:|---:|---|
| 100 | `update1` | 允许 | 1 | `20,643 B` vs `620 B` (**-97.0%**) | `0.117 / 0.462 / 0.991` | `0.133 / 0.378 / 1.005` | `0.192` | `98/99` |
| 100 | `reorder` | 允许 | 1 | `20,642 B` vs `1,550 B` (**-92.5%**) | `0.061 / 0.241 / 0.302` | `0.055 / 0.099 / 0.144` | `0.095` | — |
| 100 | `churn` | 允许 | 10 | `20,637 B` vs `1,586 B` (**-92.3%**) | `0.064 / 0.197 / 0.224` | `0.045 / 0.183 / 0.267` | `0.097` | — |
| 500 | `update1` | 允许 | 1 | `103,121 B` vs `625 B` (**-99.4%**) | `0.180 / 0.615 / 1.018` | `0.132 / 0.318 / 0.325` | `0.485` | `498/499` |
| 500 | `reorder` | 允许 | 1 | `103,119 B` vs `5,951 B` (**-94.2%**) | `0.174 / 0.498 / 0.532` | `0.232 / 0.434 / 0.437` | `0.519` | — |
| 500 | `bulk10` | 允许 | 50 | `103,118 B` vs `5,795 B` (**-94.4%**) | `0.181 / 0.238 / 0.240` | `0.310 / 0.519 / 0.674` | `0.478` | — |
| 1000 | `update1` | **拒绝**（>512） | 1 | `206,222 B` vs `628 B` (**-99.7%**) | `0.326 / 0.598 / 0.701` | `0.009 / 0.021 / 0.050` | `0.686` | `998/999` |
| 1000 | `reorder` | **拒绝**（>512） | 1 | `206,223 B` vs `11,455 B` (**-94.4%**) | `0.355 / 0.698 / 1.082` | `0.204 / 0.278 / 0.414` | `0.696` | — |
| 1000 | `bulk10` | **拒绝**（>512） | 100 | `206,222 B` vs `11,099 B` (**-94.6%**) | `0.379 / 0.709 / 0.986` | `0.585 / 0.718 / 0.807` | `0.715` | — |

---

## 5. 已知限制与诚实说明

1. **安全上限未放宽**：1000 节点规模超出 `PROTOCOL_LIMITS.maxNodes = 512`，正式沙箱校验按预期以 `MAX_NODES_EXCEEDED` 拒绝；上表 1000 节点数据仅度量纯协调器算法（`skipSizeLimits: true`）。
2. **批量多节点补丁查找开销**：`applyPatches` 对每条算子执行一次 DFS `findNodePath`，因此 1000 节点 `bulk10`（100 条 `UPDATE_PROPS`）耗时 `0.585 ms`，与整树克隆（`0.715 ms`）差距收窄（后续可通过按批构建单次 `nodeId → path` 索引优化）。
3. **动态表单兄弟按键路径消歧**：由于未改动服务端编译器（遵守本阶段边界），`quickjsSandbox.ts` 对同一 `<Row key={fid}>` 下共享 AST `fallbackPath` 的极少数兄弟 `<Button>`（如 Scenario F 中的 `v22:blk-2:Button:fieldB@1.1.0#1:onClick`）使用 `#seq` 序号消歧；若未来增删中间兄弟，推荐在 JSX 中为同级控件显式指定独立 `key`。
4. **未覆盖范围**：本阶段未引入浏览器内真实多分钟内存曲线与 GC 回收量化，未接入校园商城正式业务，未提前开展 Phase 05。
5. **归属声明**：本项目自定义协调器、`MessageCausalQueue` 与 `RenderPatchEnvelope` 均对齐 OpenAI 公开架构原则，非官方源码。

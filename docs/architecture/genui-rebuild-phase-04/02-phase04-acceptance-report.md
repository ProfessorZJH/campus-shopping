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

---

## 6. 第一轮独立审查整改（组件实例状态隔离与生命周期）

- **根因（基线 `820ec176`）**：`__useState` 忽略 `__scopeStack`，多个 `<ItemCard />` 实例共享全局 `var:qty`；同时，显式 `key` 的局部组件调用点若混入兄弟 AST 索引（`@0.1`），条件增删或流式暂缺会导致存活兄弟作用域漂移。
- **修复**：
  - `genui/protocol/identity.ts`：新增 `SCOPED_STATE_KEY_PREFIX`、`buildScopedStateKey(scopeId, hookKey)`（JSON 编码防分隔符碰撞）与 `isScopedStateKey`。
  - `genui/runtime/quickjsSandbox.ts`：局部组件内 `__useState` 按当前实例作用域隔离（顶层 `:::js` 保持 `var:*` 不变）；新增同作用域重复 hook 辅助调用防护（`#callN`）；基于 `ProgramUpdate.completed` 区分流式暂缺与完整提交——**仅完整程序提交及完整程序事件/资源重渲染清理未访问的 `scope::*` 键**，出错回滚完整恢复；新增 `__scopeKey`。
  - `genui/reference/compiler/jsTransform.ts`、`genui/reference/compiler/index.ts`、`genui/compiler/delta.ts`：显式 `key` 的局部组件调用点改用 `__scopeKey(blockId, comp, effectiveKey)`，不随兄弟插入/移除漂移（普通原语节点仍保留 `__key` + `fallbackPath` 防同键多控件碰撞）。
- **验证结果**：
  - `npm test`：**11 文件 / 78 测试 PASS**（含新增 [component-instance-state.test.ts](../../../genui/tests/component-instance-state.test.ts) 9 项：A/B 独立、100 实例改 #37、重排序、嵌套同名状态、卸载重挂载、流式暂缺不误删、检查点/休眠/崩溃恢复/回滚、跨消息隔离）。
  - `python genui/e2e/instance_state_e2e.py`：**5/5 PASS**（0 控制台/页面错误；`A=1, B=0`、交换顺序 `B=2, A=1`、卸载重挂载 `A=0, B=2`、Worker 崩溃恢复 `B=3, A=0`、100 个局部 `ItemCard` `sameRows=100`、`appliedOps=1`、`unmountedNodes=0`；截图 [`09-scenario-j-itemcard-isolated.png`](screenshots/09-scenario-j-itemcard-isolated.png)）。
  - 全量回归：`phase04_e2e.py` **9/9 PASS**（Scenario B `4,835 B` vs `80,017 B` = **-94.0%**）、`click_race_e2e.py` **240/240 PASS**、`race_stress_e2e.py` **30/30 PASS**、`bench:reconciler` 与 `verify-release.py` **PASS**。
- **PR #149 基线 CI 失败排查（run `51024934945`）**：7 项通过（`Actual delivery images`、`Chromium browser contracts`、`Frontend CI`、`Java Unit & Contract`、`Python CI`、`Quick quality gates`），唯一失败项 `Java MySQL & Single Redis Integration` 在 MySQL 8.0 容器启动阶段报 `ERROR 2002 (HY000): Can't connect to local MySQL server through socket '/var/run/mysqld/mysqld.sock' (2)`（容器就绪竞态，与本次 `genui/` / `docs/` 改动无关）。

---

## 7. 第二轮独立审查整改（不同父容器下相同 `key` 状态隔离）

- **根因（基线 `b25f4252`）**：`compileJsxChildren` 将条件/映射表达式推入原始 `vnodes` 后再由 Babel 遍历，导致 `__scopeKey(blockId, comp, explicitKey)` 未携带原生布局父容器路径；两个不同 `<Stack>` 内的 `<ItemCard key="sku1" />` 依赖 `__renderSeenIds` 生成 `#1` 后缀，前者卸载后后者退回首个出现位并错误复用前者状态。
- **修复**：
  - `genui/reference/compiler/jsTransform.ts`、`genui/reference/compiler/index.ts`、`genui/compiler/delta.ts`：为原生容器（`Stack` / `Row` / `Grid` / `Fragment`）的非空子节点求值包裹 `__withContainer(explicitKey ?? pathSuffix, hasExplicitKey, () => [...])`；局部组件调用统一通过 `__scopeKey` 计算身份。
  - `genui/runtime/quickjsSandbox.ts`：新增独立 `__containerStack`（不污染静态原语 `nodeId` 与 `eventBinding.ts` 兼容格式），`__scopeKey` 组合 `(enclosingComponentScope + containerPath + blockId + comp + key)`；进入 `__withScope` 时隔离/恢复 `__containerStack`，确保 `key` 仅需在同一父容器兄弟间唯一。
- **验证结果**：
  - `npm run typecheck`：**PASS**（0 错误）；`npm run build`：**PASS**（924ms）。
  - `npm test`：**11 文件 / 81 测试 PASS**（含新增 3 项：不同原生父容器同 `key="sku1"` 卸载/重挂载、嵌套列表父/子重排序与父级条件删除、共享辅助函数跨容器同 `key` 渲染）。
  - `python genui/e2e/instance_state_e2e.py`：**6/6 PASS**（`sameKeyDifferentParents`: 隐藏 `A` 后 `B=0`、重挂载 `A` 后 `A=0, B=0`；100 局部 `ItemCard` `sameRows=100`、`appliedOps=1`、`unmountedNodes=0`）。
  - 回归：`click_race_e2e.py` **240/240 PASS**、`race_stress_e2e.py` **30/30 PASS**、`verify-release.py` **PASS**。
- **CI 检查备注**：前序提交 `b25f4252` 的 run `51027657725` 在检查时 5 项必选已过（`Frontend CI`、`Java Unit & Contract`、`Python CI`、`Quick quality gates`、`Chromium browser contracts`），`Actual delivery images / isolated Compose transaction chain` 失败，`Java MySQL & Single Redis Integration` 仍在 `pending`（运行尚未结束，日志待完成后可读）。本次推送新提交将触发新一轮 CI。

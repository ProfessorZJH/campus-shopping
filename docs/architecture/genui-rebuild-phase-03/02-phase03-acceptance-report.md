# GenUI Ω Rebuild · Phase 03 验收报告

> **分支**：`codex/genui-rebuild-phase-03`（堆叠自 PR `#147` 提交 `620255de`）  
> **日期**：2026-12-22

---

## 1. 启动与验收命令

```bash
cd genui
npm ci
npm run start          # 构建零 Babel 前端并启动 Phase 02 SSE 服务 + Phase 03 多消息运行时工作台 http://127.0.0.1:4192
```

自动化验证：

```bash
cd genui
npm run typecheck      # tsc --noEmit
npm test               # 全部 7 文件 / 44 项测试（含 Phase 01/02 全量回归）
npm run build          # 零 Babel 生产构建
npm run bench:runtime  # QuickJS-NG WASM 性能与内存基准
npm run e2e:runtime    # 真实 Chromium 场景 A-H 端到端验收 + 截图
```

---

## 2. 实际执行结果

| 检查项 | 层级 / 命令 | 结果 |
|---|---|---|
| TypeScript 类型检查 | `npx tsc --noEmit` | **PASS**（0 错误） |
| 全部单元/集成/回归测试（含单一运行时校验） | `unit/integration` · `npx vitest run` | **PASS**（7 文件 / **44 测试**，2.08s） |
| 零 Babel 生产构建 | `build` · `npx vite build` | **PASS**（1.05s，`index.js` `66.21 kB` / `19.21 kB` gzip） |
| 运行时性能与内存基准 | `bench` · `npm run bench:runtime` | **PASS**（冷启动 `10.63 ms`，事件重渲染 P50 `0.244 ms`，销毁后活跃 Isolate `0`） |
| 真实 Chromium 场景 A–H 端到端 | `e2e` · `python genui/e2e/runtime_e2e.py` | **PASS**（8/8，0 `consoleErrors`，0 `pageErrors`） |
| 仓库静态与 DDD 边界门禁 | `python -X utf8 scripts/verify-release.py` | **PASS** |

---

## 3. 场景 A–H 浏览器验收结果

| 场景 | 验证结论 | 截图 |
|---|---|---|
| **A** 多独立交互消息隔离 | Message A `$24` 与 Message B `¥260` 独立更新互不污染 | [`01-scenario-a-multi-message.png`](screenshots/01-scenario-a-multi-message.png) |
| **B** CPU 超时隔离 | `EXECUTION_TIMEOUT` 被 `streaming` 通道捕获，A 继续增至 `$26` | [`02-scenario-bc-fault-isolation.png`](screenshots/02-scenario-bc-fault-isolation.png) |
| **C** 内存超限隔离 | `MEMORY_LIMIT_EXCEEDED` 被捕获，B 保持 `¥260` | [`02-scenario-bc-fault-isolation.png`](screenshots/02-scenario-bc-fault-isolation.png) |
| **D** Worker 主动终止与恢复 | `interactive` Worker 终止后自动拉起 `gen=2` 并恢复状态（A `$26→$28`，B 保持 `¥260`） | [`03-scenario-d-worker-recovery.png`](screenshots/03-scenario-d-worker-recovery.png) |
| **E** 并发流式 + 高频交互 | 流式 feed 持续输出期间，A 点击正常推进至 `$30` | — |
| **F** 30 消息创建/休眠/销毁 | `30 created/disposed in 61.3ms · peakWorkers=2 · hibernatedPeak=16 · recycled=0`（A/B 仍在挂载态故 `recycled=0`） | [`04-scenario-f-stress-30.png`](screenshots/04-scenario-f-stress-30.png) |
| **G** 运行时异常回滚与恢复 | 事件抛出 `Simulated handler boom` 后回滚并保留 `Safe Count: 2`，再次点击恢复至 `3` | [`05-scenario-g-error-rollback.png`](screenshots/05-scenario-g-error-rollback.png) |
| **H** 自定义未知交互源码 | 温标转换器经 SSE 编译执行，`100 C → 212 F` | [`06-scenario-h-unknown-card.png`](screenshots/06-scenario-h-unknown-card.png) |

---

## 4. 已知限制与后续阶段边界

1. 浏览器内 Worker IPC 往返与 DOM 绘制 P50/P95/P99 未在 Node 基准脚本中量化（标记为 `notMeasuredInNodeHarness`）。
2. 新 `programVersion` 代码变更仍重新 `evalCode` 装配后的 `__program`（仅事件/资源补丁复用已编译函数）。
3. 细粒度 `PatchOp` 驱动的宿主协调器全面改造留待 **Phase 04**；生产级流式传输治理留待 **Phase 05**；商城业务接入保持零侵入。

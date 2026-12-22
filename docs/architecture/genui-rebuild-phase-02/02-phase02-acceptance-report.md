# GenUI Ω Rebuild · Phase 02 验收报告

> **分支**：`codex/genui-rebuild-phase-02`（堆叠自 PR `#146` 提交 `3d304cb0`）  
> **日期**：2026-12-22  
> **真实模型流式评测**：`NOT_RUN`（当前 shell 环境无注入授权 API Key）

---

## 1. 启动命令与体验步骤

```bash
cd genui
npm ci
npm run start        # 构建零 Babel 前端并启动 Node.js SSE 编译服务 http://127.0.0.1:4192
```

开发热更新模式（双终端）：

```bash
# 终端 1：启动服务端增量编译器 SSE 服务
cd genui && npm run start:server    # http://127.0.0.1:4192

# 终端 2：启动 Vite 前端（代理 /api -> 4192）
cd genui && npm run dev             # http://127.0.0.1:5190
```

---

## 2. 实际执行命令与结果

| 检查项 | 命令 / 层级 | 结果 |
|---|---|---|
| TypeScript 类型检查 | `cd genui && npx tsc --noEmit` | **PASS**（0 错误） |
| 全部单元 + 回归 + 等价性 + SSE 服务测试 | `unit/integration` · `cd genui && npx vitest run` | **PASS**（5 文件 / 28 测试，1.62s） |
| 零 Babel 生产构建 | `build` · `cd genui && npx vite build` | **PASS**（927ms，`index.js` `57.64 kB` / `17.99 kB` gzip） |
| 增量 vs 全量性能基准 | `bench` · `cd genui && npm run bench` | **PASS**（`large_jsx` 累计重解析 `-95.7%`，Delta 传输 `-91.2%`） |
| 真实 Chromium 6 案例流式 E2E | `e2e` · `python genui/e2e/streaming_e2e.py` | **PASS**（6/6，0 `consoleErrors`，0 `pageErrors`，`zeroClientBabelVerified: true`） |
| 仓库静态与 DDD 边界门禁 | `python -X utf8 scripts/verify-release.py` | **PASS** |
| 真实外部模型流式评测 | `live` | **NOT_RUN**（无注入授权 API Key） |

---

## 3. 6 个流式浏览器验收案例（真实 Chromium + 真实 SSE 服务）

1. **Case 1 · Bake sale**：流式屏障暂停时点击 3 次（`$20 → $26`），继续流式生成收入图表后计数保持 `13 cookies, $26` — [`01-bake-sale-mid-stream.png`](screenshots/01-bake-sale-mid-stream.png) · [`02-bake-sale-completed.png`](screenshots/02-bake-sale-completed.png)
2. **Case 2 · 动态预算计算器**：滑块初始 `100`，生成中途调至 `200`，继续生成后的统计卡/柱图/告警全部读取 `¥200`（结余 `¥115`） — [`03-budget-mid-stream-200.png`](screenshots/03-budget-mid-stream-200.png)
3. **Case 3 · 商品加权比较**：先流式渲染 2 件商品，将权重调为 `Price=100 / Battery=0`，继续生成第 3 件 `DevStation 15` 得分正确为 `40` — [`04-compare-live-weight.png`](screenshots/04-compare-live-weight.png)
4. **Case 4 · 动态表单**：生成中途输入 `Lin Wei` 并保持焦点，继续追加 `Campus Email` / `Optional Notes` 后，`Full Name` 值与 `document.activeElement` 焦点均完整保留 — [`05-form-preserved-input.png`](screenshots/05-form-preserved-input.png)
5. **Case 5 · 异常响应**：先点击 `Safe Click` 至 `2`，继续流式输入非法 `eval("1 + 1")` 后，显示 `COMPILER_SECURITY_REJECT` 诊断告警且原有 `Safe clicks: 2` 完整保留 — [`06-error-isolation-preserved.png`](screenshots/06-error-isolation-preserved.png)
6. **Case 6 · 未知新场景**：未预置任何业务组件的番茄钟规划器经服务端 SSE 编译并在浏览器实时滑块联动（`6 sprints, 5 breaks`） — [`07-unknown-scenario.png`](screenshots/07-unknown-scenario.png)

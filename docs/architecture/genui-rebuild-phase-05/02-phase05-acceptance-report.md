# GenUI Ω Rebuild · Phase 05 验收报告

> **分支**：`codex/genui-rebuild-phase-05`（堆叠自 PR `#149` 提交 `b5e8db97`）  
> **日期**：2026-12-22

---

## 1. 启动与配置说明

```bash
cd genui
npm ci
npm run build
npm run start           # 访问 http://127.0.0.1:4192/?view=chat（对话式工作台）或 /（Phase 03-04 实验室）
```

真实模型环境变量（仅服务端读取，绝不发送至浏览器）：

| 环境变量 | 说明 |
|---|---|
| `GENUI_LLM_API_KEY` / `DEEPSEEK_API_KEY` / `OPENAI_API_KEY` / `LLM_API_KEY` | 授权模型 API Key |
| `GENUI_LLM_BASE_URL` / `DEEPSEEK_BASE_URL` / `OPENAI_BASE_URL` / `LLM_BASE_URL` | OpenAI 兼容端点（非回环须 HTTPS） |
| `GENUI_LLM_MODEL` / `DEEPSEEK_MODEL` / `OPENAI_MODEL` / `LLM_MODEL` | 模型名称（如 `deepseek-chat`、`gpt-4o-mini`） |

> 未注入授权 Key 时，Live 模式返回 HTTP 503 + `PROVIDER_UNCONFIGURED`，**绝不静默降级为模拟回答**。

---

## 2. 实际验证结果（严格区分模拟 Provider 与真实模型）

| 检查项 | 层级 / 命令 | 结果 |
|---|---|---|
| TypeScript 类型检查 | `build` · `npm run typecheck` | **PASS**（0 错误） |
| 单元与 HTTP/SSE 集成测试 | `unit/integration` · `npm test` | **PASS**（12 文件 / **89 测试**，含前置 81 项 + Phase 05 新增 8 项） |
| 零 Babel 生产构建 | `build` · `npm run build` | **PASS**（1.05s，`index.js` `99.18 kB` / `29.98 kB` gzip） |
| Phase 05 真实 Chromium E2E（**`mock-test` Provider**） | `e2e` · `python genui/e2e/phase05_e2e.py` | **PASS**（**13/13**，0 `consoleErrors`，0 `pageErrors`） |
| **真实外部大模型评测** | `live` · `npm run eval:phase05:live` | **`NOT_RUN`**（当前 shell 环境无授权 API Key，未伪造任何数据） |
| Phase 04 组件实例状态回归 | `e2e` · `python genui/e2e/instance_state_e2e.py` | **PASS**（**6/6**，含不同父容器同 `key="sku1"` 与 100 实例隔离） |
| Phase 04 协调器场景 A–I 回归 | `e2e` · `python genui/e2e/phase04_e2e.py` | **PASS**（**9/9**，Scenario B `-94.0%` 线传输、`100/100` 行 DOM 复用） |
| 240 次流式点击回归 | `e2e` · `python genui/e2e/click_race_e2e.py` | **PASS**（**10×24 = 240/240** 零丢失零重复） |
| 30 次温标转换回归 | `e2e` · `python genui/e2e/race_stress_e2e.py` | **PASS**（**30/30**） |
| 流式合帧与传输基准（**`mock-test`**） | `bench` · `npm run bench:phase05` | **PASS**（产物见 `var/verify/genui-rebuild-phase-05` / `phase05-benchmarks.json`） |
| 仓库静态与 DDD 门禁 | `static` · `python -X utf8 scripts/verify-release.py` | **PASS**（502 Java 源码 / 236 SQL / 0 错误） |

---

## 3. 真实 Chromium Phase 05 E2E 场景结果（全部显式标记 `MOCK TEST`）

| 场景 | 核心断言 | 结果 |
|---|---|---|
| 未配置 Live 防护 | 徽章显示 `UNCONFIGURED`，拒绝静默降级返回 `PROVIDER_UNCONFIGURED` | **PASS** |
| Scenario A（宿舍预算） | 徽章明确 `MOCK TEST`；流中可点 `Add Lamp (1) → (2)`；调试面板含源码 | **PASS** |
| Scenario G（双计算器+图表） | `Coffee: 2` 且 `Notebook: 1` 独立计数，联动柱状图正常渲染 | **PASS** |
| Scenario H（普通文本问答） | `interactiveControls=0`，未强制生成 UI 组件 | **PASS** |
| 网络故障：中途断开 + 续传 | `Resumed ×1`，断点续传至 `COMPLETED`（单测断言上游模型仅调用 **1 次**） | **PASS** |
| 网络故障：重复 SSE 帧 | 客户端按 `transportSeq` 精确去重（`dupDropped >= 1`） | **PASS** |
| 网络故障：缺失增量 delta | 触发缺口重连恢复并完整到达 `COMPLETED` | **PASS** |
| 语法错误 + 有界自修复 | 触发 1 次 `repair_attempt`（重算 `deltaHash`），最终渲染 `Recovered Calculator` | **PASS** |
| 安全拒绝防绕过 | `eval()` 触发 `COMPILER_SECURITY_REJECT`，**`Repairs = 0`**（严禁重试绕过） | **PASS** |
| 429 限流与超时 | 分别明确呈现 `PROVIDER_RATE_LIMITED` / `PROVIDER_TIMEOUT` | **PASS** |
| 用户主动 Stop / Cancel | 立即中止上游慢流并进入终态 `CANCELLED` | **PASS** |
| 突发 Token 合帧 + 调试面板隔离 | 正常完成且调试面板可独立展开/收起 | **PASS** |

截图证据：[`01-chat-workbench-dorm-budget.png`](screenshots/01-chat-workbench-dorm-budget.png)、[`02-chat-dual-calc-chart.png`](screenshots/02-chat-dual-calc-chart.png)、[`03-chat-mid-disconnect-resumed.png`](screenshots/03-chat-mid-disconnect-resumed.png)、[`04-chat-debug-and-history.png`](screenshots/04-chat-debug-and-history.png)。

---

## 4. 合帧与背压实测基准（`DeterministicMockStreamProvider`）

| 场景 | 原始 Token 块 | 编译次数 | 合并块数 | 程序更新 | SSE 字节 | 首 Token / 首次编译 / 总耗时 (ms) | 峰值 RSS |
|---|---:|---:|---:|---:|---:|---|---:|
| `dorm_normal_coalesced` (`40ms`) | 48 | 27 | 22 | 18 | 77,201 B | `2 / 5 / 1505` | 102.42 MB |
| `burst_uncoalesced` (`0ms`) | 305 | **306** | 0 | **69** | **412,816 B** | `0 / 0 / 3238` | 122.42 MB |
| `burst_coalesced_40ms` (`40ms`) | 305 | **83 (-72.9%)** | 223 | **26 (-62.3%)** | **219,349 B (-46.9%)** | `0 / 0 / 3754` | 122.77 MB |
| `slow_stream` (`plain_qa`) | 23 | 24 | 0 | 24 | 49,263 B | `0 / 0 / 2136`（`firstUI=null`） | 114.50 MB |
| `mid_disconnect_resume` | 35 | 19 | 17 | 9 | 48,913 B | `0 / 0 / 1076`（`reconnects=1`） | 114.11 MB |

> 注：以上全部为显式 `mock-test` Provider 实测数据，用于验证流控、合帧与断线重连；真实外部大模型 TTFT、首字/首 UI 延迟、首次生成成功率与修复成功率待注入授权 Key 后运行 `npm run eval:phase05:live` 独立采集。

---

## 5. OpenAI 公开架构一致性与剩余差距

- **一致点**：自然语言自主决定纯文本 vs 交互 UI、服务端增量编译与流式传输、浏览器零 Babel 沙箱执行、增量协调局部更新、用户交互不阻塞生成流、推理与最终响应分离。
- **剩余差距**：
  1. 真实外部大模型（DeepSeek / OpenAI）端到端评测为 `NOT_RUN`（无授权 env key）；
  2. 浏览器内真实网络代理/弱网限速与长时间多会话 GC 曲线尚未量化；
  3. Phase 06 视觉设计体系与组件完善、商城主站业务受控接入均按边界留待后续阶段。

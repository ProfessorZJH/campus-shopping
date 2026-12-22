# GenUI Ω Rebuild · Phase 01 验收报告

> **分支**：`codex/genui-rebuild-phase-01`（堆叠自 PR `#145` 提交 `4d78d0c0`）  
> **日期**：2026-12-22  
> **真实模型验证状态**：`NOT_RUN`（当前 shell 环境未注入已授权 `OPENAI_API_KEY` / `LLM_API_KEY`；不跨 worktree 读取或假设 `.env` 授权）

---

## 1. 交付范围与架构不变量

- 正式响应语言与 7 项版本化协议位于 [`genui/protocol/`](../../../genui/protocol/)；
- 可执行参考实现（参考编译器 + QuickJS-NG WASM Worker 运行时 + 17 原语 Vue 3 渲染器）位于 [`genui/reference/`](../../../genui/reference/)；
- 6 个必需真实交互案例 + 1 个普通 Markdown 降级案例全部以纯 `ResponseSource` 字符串定义于 [`genui/examples/index.ts`](../../../genui/examples/index.ts)（**零专用 Vue 业务组件、零场景 ID 分支**）；
- 独立演示工作台位于 [`genui/demo/App.vue`](../../../genui/demo/App.vue)（支持实时编辑源码、编译运行、查看 7 项协议信封、测试非法输入拒绝）；
- Phase 00 `experiments/intelligent-ui-rebuild/` 与现有 Java DDD 七模块、`frontend/` 均未改动。

---

## 2. 实际执行命令与结果

| 检查项 | 命令 | 结果 |
|---|---|---|
| **TypeScript 类型检查** | `cd genui && npx tsc --noEmit` | **PASS**（0 错误） |
| **单元测试 + 协议一致性 + 运行时/安全** | `cd genui && npx vitest run` | **PASS**（3 文件 / 16 测试全部通过，344ms） |
| **生产构建检查** | `cd genui && npx vite build` | **PASS**（2.98s；`sandbox.worker` 42 kB + WASM 249 kB gzip） |
| **真实 Chromium 浏览器交互 E2E** | `python genui/e2e/browser_e2e.py` | **PASS**（8/8 检查通过，0 `consoleErrors`，0 `pageErrors`） |
| **真实外部模型生成响应** | `cd genui && node --import tsx scripts/eval-live-llm.mjs` | **NOT_RUN**（无注入授权 API Key） |

### 自动化测试覆盖摘要

- `tests/protocol.test.ts`（5/5）：`ProtocolVersion` 解析/兼容性矩阵/废弃标签拒绝；`StateIdentity` 四维隔离；`ResponseSource` / `ProgramUpdate`（含 `codeHash` 篡改）/ `EventDispatch` / `RenderInstruction` / `RuntimeError` 校验；非法组件/属性/危险 URL/深度超限拒绝；`diffTrees` 最小补丁计算。
- `tests/language.test.ts`（7/7）：Markdown + `:::js:::` + 小写原语 `<button>` + `${n * 2} raised`；局部函数组件 `ItemCard` 与 `__withScope`；JSX 文本边界空格保留；流式自动闭合与已闭合块缓存；普通 Markdown 零 JS/JSX 降级与 `<script>` 中和；违禁语法/属性编译期拒绝；未知组件安全降级 Warning `Alert`。
- `tests/reference-runtime.test.ts`（4/4）：QuickJS-NG WASM 端到端执行并真实交互验证全部 6+1 案例；单调版本/幂等/冲突/事件序号/事件撤销/墓碑生命周期；沙箱逃逸阻断（无 `window`/`document`/`fetch`/`localStorage`/`process`）、原型冻结、默认拒绝 Capability Broker、CPU 死循环中断、内存炸弹 OOM、跨消息隔离；正式代码零宿主 `eval()` / `new Function()` / `v-html=` 静态检查。

---

## 3. 浏览器真实运行截图

由 `genui/e2e/browser_e2e.py` 在真实无头 Chromium（`1360×900`）下交互后截取：

1. OpenAI 官方 Bake sale 示例（`$20 → $22 → $30` + 里程碑告警）：[`01-bake-sale.png`](screenshots/01-bake-sale.png)
2. 动态预算计算器（拖动 `Dining & Food` 至 `2000` 触发 `Over Budget Warning`）：[`02-budget-calculator.png`](screenshots/02-budget-calculator.png)
3. 多商品加权比较（局部函数组件 `LaptopRow` + 权重滑块重排至 `Top: CampusBook 14`）：[`03-weighted-comparison.png`](screenshots/03-weighted-comparison.png)
4. 交互式知识测验（答对即时反馈 + 推进至 `Question 2 / 3`）：[`04-knowledge-quiz.png`](screenshots/04-knowledge-quiz.png)
5. 动态表单（切换 `team` 后条件字段从 `Student ID` 变为 `Team Size`）：[`05-dynamic-form.png`](screenshots/05-dynamic-form.png)
6. 可调整参数的数据图表（点击柱条 `M2` 后联动更新 `Selected: M2`）：[`06-parametric-chart.png`](screenshots/06-parametric-chart.png)
7. 非法输入安全拒绝（`eval("1+1")` 触发 `COMPILER_SECURITY_REJECT`）：[`07-illegal-input-rejected.png`](screenshots/07-illegal-input-rejected.png)

---

## 4. 演示入口

```bash
cd genui
npm install
npm run dev      # 打开 http://127.0.0.1:5190
```

或生产构建预览：

```bash
cd genui
npm run build
npm run preview  # 打开 http://127.0.0.1:4190
```

---

## 5. 已知限制（诚实记录，不越界进入 Phase 02）

1. **参考编译器尚未实现端到端差量传输**（属 Phase 02）：`ReferenceCompilerSession` 已缓存已闭合块，但装配 `ProgramUpdate.code` 仍为整包拼接输出，尚未落地 `BlockDeltaUpdate` 与 SSE 帧合并器。
2. **参考运行时尚未实现 Worker 池化与内存水位轮转**（属 Phase 03）：单页默认共享 1 个 Dedicated Web Worker（各消息独立 `QuickJSRuntime` / `StateIdentity`，但底层共享同一 WASM 线性内存空间），尚未落地空闲轮转回收与流式/常驻 Worker 分离。
3. **宿主渲染器仍消费完整 `VNode` 树**：协调器已计算 `PatchOp[]`，但 Vue 渲染层尚未改为扁平节点表直接应用指令（属后续优化阶段）。
4. **未接入真实外部 LLM 生成评测**：因无注入授权 API Key，实测状态为 `NOT_RUN`。
5. **浏览器演示页内嵌编译**：`demo/App.vue` 在客户端调用纯 AST `compileResponseSource()`（不执行模型 JS）以便用户在浏览器直接编辑体验；生产环境编译须部署在服务端。
6. **未集成进商城主站**：按阶段边界要求，本 Phase 01 保持独立包 `genui/`，不修改既有 `campus-shopping` Java/Vue 业务链路。

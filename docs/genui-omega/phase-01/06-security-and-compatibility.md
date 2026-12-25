# 06 — 安全防护、资源限制与严格 CSP 兼容性

## 1. 全链路纵深防御矩阵

Phase 01 将 Phase 00.5.1 实验台中的安全策略升级为**解析前 + 解析中 + 解析后 + 服务端 + 浏览器 CSP** 五层生产级防线，绝不放宽仓库原有任何安全策略。

| 风险类别 | 防护位置 | 具体硬性限制与执行机制 |
| :--- | :--- | :--- |
| **输入字符 vs UTF-8 字节膨胀** | `GenUiBlockHydrator.java` + `guardrails.ts` | 明确区分字符数与 UTF-8 字节数：`MAX_INPUT_CHARS = 16384`，`MAX_INPUT_BYTES = 24576`（中文 3 字节/字，9,000 中文字符即达 27,000 B，在解析前直接拦截） |
| **指数级 DAG 展开炸弹** | `guardrails.ts` (`preValidateOpenUiSource`) | **在调用 `@openuidev/lang-core` 之前**，静态提取变量赋值图 `lhs = Comp(...)`，使用有界递归（`MAX_PREPARSE_EXPANSION = 160`、`MAX_DEPTH = 6`）检测 `n0 = Stack([n1, n1])` 类指数级共享引用并在 `< 5 ms` 内立即拒绝，防止内存/CPU 耗尽 |
| **循环引用（Cycle）** | `guardrails.ts` (`preValidateOpenUiSource`) | 静态赋图 DFS 追踪 `visiting` 栈，发现 `a -> b -> a` 直接返回 `PREPARSE_CYCLE_DETECTED`，不进入解析器 |
| **行数与节点数上限** | `guardrails.ts` + `openuiParser.ts` | `MAX_LINES = 180`、`MAX_NODES = 120`、`MAX_DEPTH = 6`、`MAX_ARRAY_ITEMS = 24`、`MAX_TABS = 5`、`MAX_TEXT_LEN = 360`、`MAX_FOLLOWUPS = 4` |
| **原型污染** | `GenUiBlockHydrator.java` + `guardrails.ts` | 拦截 `__proto__`、`constructor.prototype`、`prototype[`；解析输出仅通过 `Object.create(null)` 或显式白名单字段复制 |
| **受控组件白名单与黑名单** | `catalogSpec.ts` + `guardrails.ts` + `GenUiBlockHydrator.java` | 仅允许 24 个注册组件；`OrderStatus`、`PaymentConfirm`、`CheckoutDirect`、`Html`、`Script`、`Iframe`、`CustomCode` 等被服务端与前端双端拦截；未知组件丢弃并计入 `droppedNodes` |
| **动作白名单** | `omegaMessageStore.ts` | `ALLOWED_ACTIONS` 严格限定 9 类纯业务动作（`toggle_select`、`set_qty`、`toggle_lock`、`replace_slot`、`set_budget`、`toggle_setting`、`select_choice`、`ask_followup`、`open_detail`、`confirm_proposal` 等），拒绝任意 URL/脚本/网络请求动作 |
| **非法 URL 与 XSS** | `guardrails.ts` + Vue 模板 | 全仓库零 `v-html`（由 `frontend/tests/` 永久门禁校验）；URL 消毒器仅放行 `http:`、`https:` 与站内相对路径 `/` |
| **非法/越权 SKU 与文档引用** | `GenUiBlockHydrator.java` + `omegaMessageStore.ts` | 所有 `skuId` 必须命中 Java 实时核验的 `authority.itemsBySku`；所有 `docId` 必须命中授权的 `authority.citationsByDocId` |
| **流式未就绪交易拦截** | `OmegaActionBar.vue` + `omegaMessageStore.ts` | `streaming || !commitReady || !proposalId` 时硬禁止 `confirm_proposal` |
| **代码执行与严格 CSP** | `zodCspInit.ts` + `SessionSecurityConfig.java` | 严禁 `eval` / `new Function`；`zod@4.6.7` 全局启用 `z.config({ jitless: true })` |

## 2. Zod `jitless: true` 对现有项目的影响评估

- 经全仓库 `batch_search` 核查，Phase 01 引入前 `frontend/src/` 中**不存在其他 `zod` 使用方**；
- `frontend/src/genui/security/zodCspInit.ts` 在 `catalogSpec.ts` 与 `openuiParser.ts` 最顶部执行：
  ```ts
  import { z } from 'zod';
  z.config({ jitless: true });
  ```
- 启用 `jitless: true` 后，`zod@4.6.7` 完全跳过 `new Function(...)` JIT 编译器路径，改用纯 JS 解释执行，在生产严格 CSP（无 `'unsafe-eval'`）下 0 违规运行，且单次 OpenUI 树解析耗时仍保持在毫秒级（具体实测见 `09-performance-report.md`）。

## 3. 生产构建严格 CSP 实测结果摘要

> 详细响应头与运行时日志见 `docs/genui-omega/phase-01/benchmark/results_phase01_browser_e2e.json` 与 `08-browser-and-visual-evidence.md`。

- 测试对象：由 `mvnw package` 打包的真实 `campus-shopping-app.jar` 提供的生产构建前端产物与真实 Spring Security `Content-Security-Policy` 响应头；
- 验证方式：在浏览器导航前通过 `add_init_script` 安装 `securitypolicyviolation` 全局监听；完成登录、多轮 Omega 动态生成、本地步进/预算/标签交互、真实提案加购全流程后校验违规数为 `0`，随后注入受控内联 `<script>` 金丝雀探针验证监听确实捕获违规并成功阻止执行。

## 4. 静态安全与跨层自动化门禁清单

- `frontend/tests/genui-omega.test.mjs`：覆盖 2^14 指数 DAG 炸弹（`<50 ms` 前置拒绝）、循环引用、中文 UTF-8 字节溢出、原型污染、黑名单/未知组件局部隔离、同 SKU 多 `slotId` 隔离、用户编辑优先于流式默认、旧 `revision` 丢弃、流式写锁、旧版 `genui-v2` 兼容、以及前端/Python/提示词 24 组件 100% 一致性；
- `campus-shopping-domain/.../GenUiOmegaHydrationTest.java`：覆盖 Java 权威 `itemsBySku` 注入、禁止组件/脚本拦截、提案绑定与零 LLM 历史 `reconcileProposalBlocks`；
- `ai-service/tests/test_genui_omega.py`：覆盖 24 组件目录、流式增量 `omega_ui` 推送、零源码泄漏、`sanitize_omega_source` 清洗；
- 仓库永久门禁：`frontend/src` 零 `v-html`、`scripts/build-ui-bundle.py --check` 零源码泄漏、`scripts/verify-ddd-boundaries.py` 七模块依赖边界零违规。

# 04 · 隔离可运行 PoC 架构设计与工程实现说明

> **隔离目录**：[experiments/genui-engine-eval/](../../../experiments/genui-engine-eval/)  
> **安全边界确认**：**零改动**生产 `frontend/package.json`、**零改动**默认商城与导购主流程、**零改动** Java DDD 七模块结构与既有 119 条 OpenAPI 路由。全部 5 条路线通过 URL feature flag `?genuiEngine=a|b|c|d|e` 在独立 Vite 6.4.6 + Vue 3.5.45 工作台中并行运行，并通过 Vite `/api` 代理直连真实运行的 `campus-shopping-app.jar` + 隔离 MySQL 8.0。

---

## 1. PoC 目录与模块职责清单

| 文件路径 | 归属路线 | LOC | 核心职责 |
| :--- | :---: | ---: | :--- |
| [src/shared/authority.ts](../../../experiments/genui-engine-eval/src/shared/authority.ts) | 公共零信任层 | 384 | `AuthorityCatalog` 类型、`FORBIDDEN_COMMERCE_KEYS` 递归剥离、`ALLOWED_ACTION_TYPES` 动作白名单、`isAllowedUrl` 协议校验、`hydrateLineItem` 实时核价、`findLocalSwapCandidate` 零 LLM 本地换品、每消息隔离持久化 |
| [src/shared/messageStore.ts](../../../experiments/genui-engine-eval/src/shared/messageStore.ts) | 公共状态层 | 356 | Plain-Map + `shallowRef` 隔离消息 Store：数量/预算/锁定/换品/同店过滤 0 LLM 实时联动、缺货自动替补、权威调价漂移检测、真实 Java `POST /api/v1/cart` 加购 |
| [src/shared/schemas.ts](../../../experiments/genui-engine-eval/src/shared/schemas.ts) | 公共 Schema | 138 | Zod v4 共享组件 Schema（显式省略价格/库存/门店/订单字段）与公开透明的四协议系统提示词 |
| [src/components/Commerce*.vue](../../../experiments/genui-engine-eval/src/components/) | 共享业务组件（4 文件） | 313 | 直接复用 `@campus/components/genui/{GenUiBudgetMeterBlock,GenUiCompareMatrixBlock,GenUiClarifyBlock,GenUiMarkdownBlock}.vue` 并提供零 LLM 预算滑块、锁定/换品、权威价格漂移标记 |
| [src/engines/routeA/](../../../experiments/genui-engine-eval/src/engines/routeA/) | **Route A (GenUI v2)** | 411 | 直接挂载生产 `@campus/components/genui/GenUiBlockList.vue`，配与 `genui_stream.py` + `GenUiBlockHydrator.java` 对齐的解析水合器 |
| [src/engines/routeB/](../../../experiments/genui-engine-eval/src/engines/routeB/) | **Route B (OpenUI Vue)** | 392 | 真实接入 **`@openuidev/vue-lang@1.3.0`**（`createLibrary`、`defineComponent`、`<Renderer>`、`<RenderNode :value>`），注册 10 个购物与嵌套容器组件，通过 `onAction` 严格白名单拦截越权动作 |
| [src/engines/routeC/](../../../experiments/genui-engine-eval/src/engines/routeC/) | **Route C (OpenUI Core)** | 369 | 仅接入 **`@openuidev/lang-core@1.3.1`**（零 `vue-lang`），通过中央唯一闸门 `parseAndSanitizeOpenUiCore()` 强制 `MAX_INPUT=32KB`、`MAX_DEPTH=8`、`MAX_NODES=64`（阻断菱形 DAG 炸弹）、递归剥离非法商业/原型字段，薄递归 Vue 渲染器直接复用业务组件 |
| [src/engines/routeD/](../../../experiments/genui-engine-eval/src/engines/routeD/) | **Route D (A2UI Core)** | 473 | 真实接入 **`@a2ui/web_core@0.18.0`**（`Catalog('...', '1.0', ...)`、`MessageProcessor`、`createFunctionImplementation`），手动补齐 A2UI 缺失的 5 个电商数学函数（`mul/sub/sumCart/budgetRemain/formatYuan`）、客户端 JSON/JSONL 分片器、零信任 `dataModel` 清洗及递归邻接表 Vue 渲染器 |
| [src/engines/routeE/](../../../experiments/genui-engine-eval/src/engines/routeE/) | **Route E (Typed-Tree v2)** | 420 | 零新增 npm 依赖，严格单父树 `:::ui[tree]` 解析与中央权威水合，免疫跨节点共享引用 DAG 炸弹 |
| [src/App.vue](../../../experiments/genui-engine-eval/src/App.vue) | 实验工作台壳 | 265 | 支持 `?genuiEngine=a\|b\|c\|d\|e` 切换、多消息线程并发隔离、真实 `/api/v1/auth/csrf` + `POST /api/v1/cart` 实盘加购与无 `eval` 自动化评测探针 `window.__GENUI_EVAL__` |
| [scripts/measure-bundles.mjs](../../../experiments/genui-engine-eval/scripts/measure-bundles.mjs) | 体积测量脚本 | 83 | 分别以 5 条路线为入口执行 Vite 6.4.6 ESBuild 生产打包并统计 Raw / Gzip 增量 |
| [scripts/validate-outputs.mjs](../../../experiments/genui-engine-eval/scripts/validate-outputs.mjs) | 真解析器批量校验 | 327 | 供 Python 基准脚本调用真实 JS/TS 引擎（`@openuidev/lang-core` / `@a2ui/web_core` 等）逐条校验全部真实 LLM 输出 |
| [tests/engine-compatibility.test.mjs](../../../experiments/genui-engine-eval/tests/engine-compatibility.test.mjs) | 兼容性与红队单测 | 322 | 7 项自动化测试覆盖全部 5 条路线、18 层菱形 DAG 炸弹拦截、伪造价格/`__proto__`/`javascript:` 拦截、缺货替补、调价检测与多消息隔离 |

---

## 2. 本地可复现运行与验收命令

```powershell
# 1. 安装隔离实验工作台依赖（务必禁用 OpenUI postinstall 遥测）
$env:OPENUI_TELEMETRY_DISABLED = "1"
$env:DO_NOT_TRACK = "1"
npm install --prefix experiments/genui-engine-eval --no-audit --no-fund

# 2. 运行 5 路线兼容性与红队自动化单测（7/7 PASS）
npm test --prefix experiments/genui-engine-eval

# 3. 生产构建并测量 5 条路线精确 JS Bundle 增量
npm run build --prefix experiments/genui-engine-eval
npm run build:bundles --prefix experiments/genui-engine-eval

# 4. 启动交互式浏览器工作台（支持 ?genuiEngine=a|b|c|d|e 切换）
npm run dev --prefix experiments/genui-engine-eval

# 5. 重跑 18 场景 × 3 重复真实双模型基准（自动拉起隔离 MySQL 8.0 + 真实 Spring Boot 种子 45 SKU）
python -X utf8 docs/genui-omega/phase-00-5/benchmark/run_phase00_5_llm_benchmark.py --provider deepseek --repeats 3 --concurrency 6
python -X utf8 docs/genui-omega/phase-00-5/benchmark/run_phase00_5_llm_benchmark.py --provider gemini --repeats 3 --concurrency 3

# 6. 重跑真实 Playwright Chromium 五路线渲染、交互延迟、截图与真实 Java 购物车落库验证
python -X utf8 docs/genui-omega/phase-00-5/benchmark/run_phase00_5_browser_benchmark.py
```

---

## 3. PoC 实测暴露的关键工程细节（仅靠看文档绝无法发现）

1. **Route B（`@openuidev/vue-lang@1.3.0`）**：
   - `<RenderNode>` 必须使用 `:value` 属性（而非文档易误写的 `:node`）；
   - 权威水合与初始预算写入绝对不能放在包装组件的渲染闭包中，否则触发 Vue `Maximum recursive updates exceeded`；必须拆入独立 `watch` 且自行去重。
2. **Route D（`@a2ui/web_core@0.18.0`）**：
   - `new Catalog(id, protocolVersion, components, functions)` 若省略第二参数 `'1.0'`，会静默默认 `0.9` 并导致全部 `v1.0` 消息报 `CATALOG_NOT_FOUND`；
   - `processMessagesWithErrors()` 返回的错误对象结构为 `{ version, error: { code, message } }`，且 `version` 字面量必须为 `"1.0"` 而非 `"v1.0"`；
   - 必须手写 5 个自定义函数（`mul/sub/sumCart/budgetRemain/formatYuan`）才能完成电商本地计算。
3. **Route C（`@openuidev/lang-core@1.3.1`）红队防线验证**：
   - 实测构造 18 层菱形 DAG（若朴素展开为 $2^{18}=262,144$ 个 VNode）输入 `parseAndSanitizeOpenUiCore()`，在 **`8.10 ms`** 内即被 `MAX_OPENUI_TREE_NODES = 64` 与 `MAX_OPENUI_TREE_DEPTH = 8` 安全截断，零卡顿、零内存飙升。
4. **真实浏览器实证与视觉 QA**：
   - 全部 5 条路线均在真实 Chromium + 真实 Spring Boot + 隔离 MySQL 8.0 上跑通，通过真实 `POST /api/v1/cart` 写入 **10 行 / 52 件**权威商品记录，5 张桌面截图均已通过独立视觉巡检（0 空白、0 重叠、0 报错），完整留存于 [evidence/](evidence/)。

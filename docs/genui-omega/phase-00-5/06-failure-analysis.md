# 06 · 失败样本深度解剖与根因归类

> 本报告逐类拆解 **432 轮真实流式调用**（216 轮 DeepSeek + 216 轮 Gemini `gemini-3.5-flash-lite`）与 **5 路线浏览器 PoC** 中暴露出的全部真实失败样本，严格区分**网络传输超时/限流**、**真实协议解析/截断缺陷**、**大模型预算算术与推理短板**以及**前端运行时工程隐患**。

---

## 1. 全量失败样本五维归因总表（严格核对原始 JSON）

| 失败大类 | Route A (GenUI v2) | Route B/C (OpenUI Lang) | Route D (A2UI v1.0) | Route E (Typed-Tree v2) | 核心归因与可治理性 |
| :--- | :---: | :---: | :---: | :---: | :--- |
| **1. 纯预算算术超支 (`over_budget`，无传输异常样本)** | DeepSeek 23 / Gemini 9 | DeepSeek 14 / Gemini 14 | DeepSeek 20 / Gemini 8 | DeepSeek 18 / Gemini 21 | **非协议缺陷**：本轮 18×3 基准为隔离测试直连 LLM，未前置执行 `symbolic_verifier.py` B&B 组合求解器；生产接入 Java/Python 神经符号求解器后可根治 |
| **2. 真实协议解析失败 / 提前流截断（排除网络超时/429）** | DeepSeek **0** / Gemini 1 | DeepSeek **0** / Gemini **0** | DeepSeek **1** (`S06 r2`) / Gemini **3** | DeepSeek **0** / Gemini **2**（2–5 字符早停） | **协议韧性差异**：OpenUI Lang 在双模型无传输异常样本上保持 **91/91 零解析失败**；A2UI 高冗余 JSON 出现真实解析失败 4 例（DeepSeek 1 + Gemini 3） |
| **3. 网络传输超时 / 断连 / 限流** | DeepSeek 0 / Gemini 6 (429) | DeepSeek 0 / Gemini 17 (429) | DeepSeek **5**（超时） / Gemini 15 (429) | DeepSeek **5**（超时/断连） / Gemini 11 (429) | **外部网络与配额**：DeepSeek `routeD`/`routeE` 各有 5 例 `ConnectTimeout`/`ReadTimeout`/`RemoteProtocolError`（均已标 `UNKNOWN` 且计入 `missingUsageCount`）；Gemini 免费层共 49 例 HTTP 429 |
| **4. 半流截断无 UI 产出 (`partial=0`)** | 0（骨架兜底） | 0（`autoClose` 渐进） | **100% 全部样本** | 0（导语+骨架） | **A2UI 硬缺陷**：`@a2ui/web_core@0.18.0` 无客户端半残 JSON 修复器，45% 中断时 `rootId=null` |
| **5. 非预算类业务约束缺失（无异常样本中漏对比/漏商品/跨店）** | DeepSeek 0 / Gemini 6 | DeepSeek 0 / Gemini 4 | DeepSeek 1 / Gemini 5 | DeepSeek 0 / Gemini 3 | Gemini `flash-lite` 在复杂多约束（S06/S11/S14）下偶发漏输出 `CompareGrid` 或跨店；需后端确定性补全兜底 |

---

## 2. 关键失败案例逐项剖析（可复现证据）

### 案例 A · 为什么 OpenUI Lang 在“零示例”下失败 87%，加上 1 例后跃升至 100.0%？
- **现象**：在初始干跑未附带 5 行语法示例时，DeepSeek 习惯性输出多行缩进嵌套调用 `LayoutStack([\n  SectionCard(...)\n])` 并省略了 `root = `。由于 `@openuidev/lang-core` `statements.ts:86-100` 会**静默跳过任何不带 `ident =` 的行**，整轮输出被静默丢弃且 `errors` 数组为空！
- **实证教训**：OpenUI Lang 语法对**“每行一条 `id = Comp(...)` 扁平引用 + 1 例 Few-shot 示例”**高度敏感。一旦系统提示词给出 5 行标准示例，DeepSeek（`54/54`）与 Gemini（`37/37`）立即达到 **100.0% 协议合法率与 0 例位置参数列错位**。在 Phase 01 落地时，系统提示词中**必须永久保留该 5 行范例**，并在后端/前端对 `root === null` 保留回退至 `build_deterministic_blocks` 的兜底通道。

### 案例 B · Route D（A2UI v1.0）的 4 重真实工程失败
1. **高冗余输出推高延迟与截断风险**：A2UI 的扁平邻接表 + 三段信封使平均输出膨胀至 `740.6–803.3` tokens（OpenUI Lang 的 **1.42×–1.67×**），在 DeepSeek 上引发 1 例真实 JSON 损坏（`S06 r2`）及 4 例长生成 `ReadTimeout` 截断（`S17 r2/r3`、`S18 r1/r2`），在 Gemini 上引发 3 例解析失败。
2. **半流安全率为 `0.0%`**：`@a2ui/web_core@0.18.0` 不含客户端残缺 JSON 修复器，45% 流中断时所有样本均无法构造根组件，真实浏览器首绘延迟达 `175.8 ms`（慢于 Route C `19.1 ms` **9.2 倍**）。
3. **SDK 隐式版本错配陷阱**：`@a2ui/web_core@0.18.0` 的 `new Catalog(id, components, functions)` 默认 `protocolVersion = '0.9'`，与 v1.0 消息一起调用 `MessageProcessor` 时直接全部报 `CATALOG_NOT_FOUND`；且 `version` 字面量必须为 `"1.0"` 而非规范文档常写的 `"v1.0"`。
4. **语义与数据割裂**：视觉 QA 在 `route-d-desktop.png` 中观察到：LLM 在 `updateDataModel` 中写入 `sameStoreOnly: true` 且 `MarkdownNote` 声称“全部来自北苑 4 号楼”，但实际列出的 5 个 SKU 跨越 2 家门店——证明无论采用何种声明式协议，**门店、价格与库存等商业事实绝不能信任模型声明，必须由后端/中央权威层实时核验覆盖**。

### 案例 C · Route E（Typed-Tree v2）的真实表现与核心短板（严格区分传输超时与协议表现）
- **事实澄清（经独立复审纠偏）**：DeepSeek `routeE` 的 5 例无结果样本（`S03 r3`、`S15 r1/r2/r3`、`S16 r1`）均源自公网传输超时/断连（`ConnectTimeout` / `ReadTimeout` / `RemoteProtocolError`），而非深层 JSON 语法错误；在完成传输的 `49/49` DeepSeek 样本上 `routeE` 全部合法。Gemini 上 2 例未解析样本（`S02 r1` 仅输出 `'为你'`、`S18 r3` 仅输出 `'为你挑选了'`）为流式早停截断。
- **Route E 真实落选短板**：即便完全剔除传输异常，Route E 仍存在两项无法回避的实证差距——① 合并双模型无异常样本的任务完成率（**`50/92 = 54.3%`**，DeepSeek `63.3%` / Gemini `44.2%`）在两个模型上均显著低于 Route C（**`60/91 = 65.9%`**，DeepSeek `74.1%` / Gemini `54.1%`），且输出 Token 更高（`559.0` / `556.1` vs Route C `480.1` / `520.7`）；② 单块嵌套 JSON 必须等最后一个 `}` 闭合才能渲染，导致真实 Chromium 浏览器首绘延迟达 **`182.5 ms`**，慢于 Route C（**`19.1 ms`**）**9.6 倍**。

### 案例 D · Route B（`@openuidev/vue-lang@1.3.0`）浏览器实测暴露的 3 项架构摩擦
1. **渲染期响应式循环**：因 `<Renderer>` 缺少中央前置水合钩子，首轮把权威 SKU 同步写在组件渲染闭包内即触发 `Maximum recursive updates exceeded in component <RouteBRenderer>`（2 次 `pageerror`）；拆入独立 `watch` 虽可消除，但每新增 1 个业务组件就必须重复编写防重入样板。
2. **S17 权威涨价漂移徽标漏触发**：在实测 `results_browser_5routes.json` 中，Route B 的 `priceDriftCheck` 虽然更新了价格（`priceUpdatedToAuthority: true`），但 `driftFlagged: false, driftBadgeVisible: false`——而拥有中央前置水合闸门的 Route C/D/E 全部准确触发 `driftFlagged: true, driftBadgeVisible: true`。根因正是 Route B 包装组件中 `lastSig` 触发 `syncAuthoritativeItems` 时覆盖了 `updateCatalog` 注入的 `previousPriceCent`。
3. **隐藏红队与 CSP 炸弹**：`parts.ts:6-13` 动态插 `<style>` 违背 `style-src 'self'`；`materialize.ts:73-77` 缺乏展开节点上限，21 行菱形 DAG 即可撑爆 Vue VNode 树。Route C 通过弃用 `vue-lang` 并在 `lang-core` 出口部署唯一中央闸门（`MAX_NODES=64, MAX_DEPTH=8`），彻底根治了上述全部问题。

### 案例 E · 跨模型配额现实教训（`gemini-flash-latest` vs `gemini-3.5-flash-lite`）
- 本机 `.env` 原配 `GEMINI_MODEL=gemini-flash-latest` 在免费层仅 4 次请求即触发大面积 `HTTP 429` 与代理断连；切换为 `gemini-3.5-flash-lite` 后顺利完成 167/216 轮有效实测（49 轮仍受免费层并发 4 RPM 限流）。这进一步印证了 Phase 00 引入**六态可观测诊断与显式非静默降级**的必要性。

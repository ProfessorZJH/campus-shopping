# 历史 Project GenUI-X 实验与失败经验研究

> **研究依据（严格以真实 Git 历史为准）**：
> - 附注归档标签：`archive/genui-x-pre-v4` → `f3849bf6afba62ca549d7a1dd73074a45315bb57`（分叉自 `a7a88b3635edec2fcb30763d1258591bc202608e`，共 5 个实验提交：`86efb9ef`、`74c8b7d1`、`fcbb7ece`、`9a2d9a52`、`f3849bf6`，累计 `58` 文件、`+17,614 / -190` 行）
> - 归档文档：`git show archive/genui-x-pre-v4:docs/architecture/ADR-GENUI-X-01.md`、`git show archive/genui-x-pre-v4:docs/testing/GENUI-X-20261207.md`
> - 主线决议：[BRANCH-CONSOLIDATION-20261217.md](../../architecture/BRANCH-CONSOLIDATION-20261217.md)、[decisions.md](../../architecture/decisions.md)（ADR-025 / ADR-026 / ADR-027）
>
> **严禁事项**：严禁将历史 `archive/genui-x-pre-v4` 整套 17,600+ 行代码恢复或合入生产主线；本报告只提炼可复用架构规律、反模式警示与测试资产，供 Phase 01+ 演进决策使用。

---

## 1. 历史脉络与归档快照

`codex/genui-x` 于 `2026-12-07` 基于 `a7a88b36`（PR #122，早于 Vue SFC 全面迁移与 v4 Wave 1–4 架构收敛）在独立 worktree 中展开，完成了 3 方案竞争性盲审 PoC（`json-render SpecStream JSONL`、`OpenUI Compact DSL`、`A2UI Surface/DataModel Hybrid`）、三层流式引擎原型、千例自动化评测与 19 攻击面红队审计：

| 提交 SHA | 内容摘要 | 规模 |
| :--- | :--- | :--- |
| `86efb9ef` | `ADR-GENUI-X-01.md`：3 方案盲审对比与双层 Tagged-DSL 架构设计 | 1 文件，`+44` |
| `74c8b7d1` | Python 流式编译器 `genui_protocol.py` (1,455 LOC)、`genui_skill.py` (259 LOC) 与流式热点优化 | 7 文件，`+2,629 / -85` |
| `fcbb7ece` | Java 纯领域 `GenUiAuthoritySanitizer.java` (1,215 LOC) 与 SSE v2 `ui_patch` 权威中继 | 11 文件，`+2,627 / -30` |
| `9a2d9a52` | Vue 3 惰性响应式引擎 `frontend/src/genui/` (4,045 LOC, 35 组件) + 旧 `Guide.js` + 双写 `static/` | 38 文件，`+12,126 / -75` |
| `f3849bf6` | `docs/testing/GENUI-X-20261207.md`：千例评测、消融、红队审计与多模态扩展契约 | 1 文件，`+188` |

`2026-12-17` 经 [BRANCH-CONSOLIDATION-20261217.md](../../architecture/BRANCH-CONSOLIDATION-20261217.md) 正式决议：因分叉落后主线 63 个提交、修改已废弃的 `Guide.js` 与已移出 Git 的 `static/` 副本且与主线精简 GenUI v2 形成双引擎冗余，**永久归档为标签 `archive/genui-x-pre-v4`，永不回并主线**。

---

## 2. 已验证有效、值得继承的设计

1. **`$ref` 权威数据分离 + Java/MySQL 零信任水合（最核心架构护城河）**：
   - 模型只输出轻量的组件意图与 `$sku-*` / `$citation-*` 引用 ID，绝不让模型内联价格、库存、商户资格或图片 URL；Java 唯一权威层实时查库回填。
   - **实测收益**：相比内联商品事实的嵌套 JSON 基线（3,174 tok），在复杂多品对比/预算场景中实现 **`-57.2%` 至 `-81.3%`** 的 Token 压缩，且从根源上消灭价格/库存幻觉。当前主线 GenUI v2（`GenUiBlockHydrator.java`）已完整继承该核心思想，Phase 00 实测 197/197 SKU 价格/库存零偏差。
2. **动态意图裁剪组件目录 + 紧凑 UI Skill 放大轻量模型能力**：
   - `GENUI-X-20261207.md` 第 4.1 节四层真实消融实验证明：裸调高阶模型 `gemini-4-neon-high`（`L0_NEON_HIGH_BARE`）产出 **0/4 合法**、均值 `49.42 s`、`7,056` tok；而轻量模型 `gemini-4-hydrogen-low` 配合“按意图裁剪的最小组件目录 + 紧凑 UI Skill”（`L2_HYDROGEN_LOW_SKILL`）达到 **4/4 (100%) 合法**、均值 **`10.95 s`（4.51x 更快）**、仅 **`1,659` tok（-76.5%）**。
   - **对 GenUI Ω 的启发**：不要把 30+ 个组件全量塞进系统提示词；按意图动态暴露最小契约集合 + 显式反模式约束，对小模型和推理延迟收益极大。
3. **Vue 3 Plain-Map 状态库 + 按挂载节点按需创建 `shallowRef` 局部版本号**：
   - 将全量节点与 DataModel 存于非响应式 Plain `Map`，仅对已挂载节点按需分配 `shallowRef<number>` tick（`onUnmounted` 立即释放）。
   - **实测收益**：10,000 节点压测下堆内存增量仅 **`3.21 MB`**（相比 A2UI 急切全树响应式 `119.30 MB` 降低 **37.2 倍**），单节点 `patch_props` 更新 P50 **`1.30 µs`**（较全量重载提速 **21,022x**），且实现 O(1) 单节点重渲染。Phase 01+ 构建本地实时交互与局部状态更新运行时应优先沿用此模式。
4. **严格零新增重型运行态依赖 + 严格 CSP 友好**：
   - 整个 35 组件原型保持 `0` 新增运行态 npm 依赖、`0` `v-html`、`0` 内联 `style`，增量 gzip 仅 `+24.86 kB`。
5. **纯 C-regex 流式热点算法优化（`74c8b7d1`，尚未合入主线，未来可按需单点吸收）**：
   - `HP1` `StreamSecurityBuffer.feed`：尾前缀查找表 + `@lru_cache` 首字标题索引 + 单次合并正则，实测提速 **`26.34x`**（`1,421.06 ms` → `53.96 ms`，输出 SHA-256 100% 一致）。
   - `HP2` `IncrementalAnswerExtractor.feed`：C 级正则跳过普通字符串段替代逐字符 Python 循环，实测提速 **`21.26x`**（`111.43 ms` → `5.24 ms`）。
6. **高内聚分层 SFC 组织**：
   - 用少量分层 SFC 封装同类原子/业务组件，避免 35 个高度样板化的碎片文件导致维护与构建成本失控。

---

## 3. 已经证明不值得继续的路线（死胡同）

| 被证伪路线 | 实测反证（出自 `ADR-GENUI-X-01` & `GENUI-X-20261207`） | 结论 |
| :--- | :--- | :--- |
| **引入重型第三方 GenUI 运行时**（`@copilotkit/vue` 8.8 MB、`@json-render/*+zod` 7.9 MB、`@openuidev/*+zod` 7.7 MB） | 严重膨胀前端单包体积，且依赖动态求值/内联样式，直接破坏仓库严格 CSP（`script-src 'self'; style-src 'self'`）与零 `v-html` 门禁 | **永久否决** |
| **SpecStream 细粒度 JSONL Patch 作为 LLM 直接输出格式**（PoC-A） | 重复 JSON 键路径与指针外壳在局部更新场景 `S4` 反而比基线 JSON **膨胀 `+41.7%`** | **不用于 LLM 输出层**（传输层可用极简 typed ops） |
| **A2UI 全树急切响应式 DataModel**（PoC-C） | 10k 节点堆内存暴涨至 **`119.30 MB`**（37x 劣化），且首屏 7B 流式延迟高达 **`42.87%`**（接近整段读完才渲染） | **永久否决** |
| **位置参数式 DSL**（如按列序传参的紧凑语法） | 弱模型或中长输出极易发生漏参错位（column-shift bug），难以容错恢复 | **坚持具名键值 / 结构化语义** |
| **一次性堆砌 35 个细粒度通用原子组件** | ① 极短单题澄清场景 `A4_CLARIFY_SNACK` 从 ~199 tok 膨胀至 **432–546 tok**；② 首轮真实浏览器视觉评审仅 **`4.8/10`**（`BudgetChart` 0%、相对图片被拦、骨架叠放、栅格错位）；③ 17,600+ 行并行代码无人维护 | **以少量高内聚领域原语+受控组合演进，禁止大爆炸造组件库** |
| **无真实外部 LLM 联调仅靠本地模拟验收** | `GENUI-X-20261207` 中 OpenAI/DeepSeek 全程 `BLOCKED`、`spark-x2.6` 返回 HTTP 403，导致所有真实外部模型协议怪癖（DeepSeek `json_schema` 400、推理模型 `reasoning_content`、代理、短超时污染熔断）全部遗漏到主线 | **Phase 00+ 强制真模型实测门禁** |

---

## 4. 历史重复建设与并轨教训

1. **双引擎分叉陷阱**：`codex/genui-x` 在独立分支上从零写了 `genui_protocol.py` + `GenUiAuthoritySanitizer.java` + `frontend/src/genui/*`（+17,614 行），而同期主线落地了简洁的 `genui_stream.py` + `GenUiBlockHydrator.java` + `frontend/src/components/genui/*`（12 文件）。两套协议（`ui_patch` vs `block_start/ui_block/block_end`）语义高度重叠却互不兼容，最终只能整支归档。
2. **构建产物入 Git 引发灾难性冲突**：`9a2d9a52` 同时修改废弃的 `Guide.js` 并双写了 `campus-shopping-app/src/main/resources/static/*` 与 `ui.bundle.js`，直接与 v4 Wave 1（Vue SFC 迁移 + 移除静态构建副本入 Git）彻底冲突。
3. **对 Phase 01+ 的纪律约束**：所有 GenUI Ω 演进必须在当前主线唯一引擎上**渐进式演进**（遵循 `ADR-025`–`ADR-027` 与现有七模块边界），禁止另起并行目录或长期脱离主干的巨型孤立分支。

---

## 5. 协议兼容性、性能与 19 攻击面安全红队教训

### 5.1 协议兼容性教训
- **长输出与短输出不对称**：DSL 在复杂对比/预算/多品卡上压缩显著，但在单轮极短澄清上反而增加语法样板；协议必须支持“纯 prose / 单块轻量输出”，不能强迫模型每轮都吐复杂布局树。
- **单行与畸形流容错**：任何增量流式解析器都必须为单行设置字节上限（防 OOM）并在畸形块后能够安全跳回正文态（Phase 00 已在 `genui_stream.py` 补齐 `UI_SKIP` 退出边界）。
- **版本隔离与回放一致**：历史消息回放与流式实时帧必须共用同一套诊断/块信封，避免刷新页面后状态丢失或旧会话帧污染新会话。

### 5.2 安全红队教训（Wave 9 独立 `pro` 审计 19 个攻击面实录）
GenUI-X 独立红队检出了 **1 Critical / 5 High / 5 Medium / 4 Low** 类高价值缺陷，任何未来支持嵌套组件树或通用交互的 GenUI Ω 协议都必须前置以下 7 条安全不变量：

| 编号 | 风险类型 | 必须前置的防御不变量 |
| :---: | :--- | :--- |
| `C-1` | 跨会话/重连状态污染 | 切换会话、取消流、新建会话必须显式 `resetSession()` 并单调递增 `revision`，严格丢弃 `incomingRevision < activeRevision` 帧 |
| `H-1` | 46 节点菱形 DAG 指数级 DOM DoS | 若支持节点树，Java 权威层与前端双端必须强制 **严格单父树（single-parent tree）+ 记忆化子树深度上限（如 `<=16`）+ 单节点最大子节点数** |
| `H-3` | 大小写绕过非公开文档引用 | `docRef` / `citationRef` 匹配必须大小写无关，且只允许白名单公开/已授权文档通过 |
| `H-4` | 递归嵌套对象中的 PII / 伪造价格泄露 | 清洗器必须递归遍历任意嵌套 `props`/数组，剥离模型伪造价格/库存/外部图片 URL 与下游诊断原文 |
| `H-5` / `M-1` | 未权威落库即激活交易动作 | 绝不允许模型直接开启 `confirm_proposal` 或绕过 Java 交易端口；仅当 Java `Proposal` 已持久化且处于 `PENDING` + `commitReady` 时允许激活 |
| `M-2` | 校验边界前后漂移 | 同步与流式入口的 `conversationId` 长度（64）、字符集与控制字符规则必须完全一致（Phase 00 已对齐 `AiStreamEndpoint`） |
| `M-3` | 无界行缓冲内存耗尽 | 流式解析器必须强制 `max_line_bytes` 与单块最大字节数，超限立即安全丢弃并计数 |

---

## 6. 可复用的测试资产与实验方法论

虽然不复用 GenUI-X 的生产代码，但以下 4 套实验与验收方法论经实践证明极其有效，值得纳入 GenUI Ω 后续阶段：

1. **匿名竞争性盲审 + 统一压测套件（`shared_benchmark.mjs` 模式）**：在协议定型前，用同一套 5 场景 + 7B UTF-8 切片流 + 10k 节点内存/patch 压测 + 8 项安全攻击矩阵横向对比候选方案，用客观数据代替拍脑袋设计。
2. **四层模型能力放大消融法（`L0 Bare` → `L1 Dynamic Catalog` → `L2 + Skill` → `L3 + Few-shot`）**：量化每增加一层提示词/上下文工程对合法率、耗时和 Token 的边际收益，防止无意义堆长 System Prompt。
3. **严格 CSP 真实浏览器视觉飞轮**：使用 Playwright Chromium 在真实严格 CSP 下抓取桌面/移动端/流式中间态截图，检查 `horizontalOverflow=false`、`inlineStyleAttrCount=0`、`consoleErrors=0`、`firstUiPaintMs < completedMs`，再交由独立 `flash` 子 Agent 视觉评审并迭代修复（曾将视觉质量从 `4.8/10` 提升至 `7.7/10`）。
4. **700 Dev / 300 Holdout 分层千例语料 + 独立红队审计**：将解析器正确性、恶意注入拦截与畸形流恢复拆分为 Dev 调优集与 Holdout 盲测集，防止针对固定用例过拟合；核心协议变更前必须经过未参与编码的独立红队审查。

# 05 — 当前 OpenUI Lang 主线（Baseline B）与 PR #171（Baseline C）真实全栈源码审计

> **审计对象**：
> - **Baseline B（当前正式主线 `main`）**：`780e390ad857f0c40560a7056b92544972003021`（`PR #170`）
> - **Baseline C（`PR #171` 开放分支）**：`db568d0a3791a05e25b9e2576ae73578848a3143`（`feat/iui-atomic-primitives-phase1`）
> - **依赖运行时二进制核验**：`@openuidev/lang-core@1.4.2`、`@openuidev/react-lang@1.4.2`、`@openuidev/intelligent-ui-library@0.0.7`、`react@19.2.x`（`[Cat-C]` 第三方包 + `[Cat-D]` 本仓集成）。

---

## 1. 现有正式系统真实全栈调用链（Section 18 图 #1）

审计证实：Baseline B 与 Baseline C 的 Java 后端编排、会话租约、候选池预取与交易复验代码**完全一致（PR #171 零 Java 文件变更）**；差异集中于 Python `intelligent_ui.py` / `iui_authority_guard.py` / `main.py` 与前端 `frontend/src/genui/openui/*`（`15 files changed, +4888 / -1086`）（`[Cat-D]`）。

```mermaid
flowchart TB
  subgraph Browser["[现状图 / Current] 浏览器前端 (Vue 3 宿主 + React 19 Island)"]
    Guide["frontend/src/pages/Guide.vue<br/>SSE 消费 + 单槽位 liveIuiBlock + done 后 loadHistory 重挂载"]
    IuiBlk["frontend/src/genui/iui/IntelligentUiBlock.vue<br/>权威总价底栏 + effectiveAuthority 实时合并"]
    OpenHost["frontend/src/genui/openui/OpenUiHost.vue<br/>rAF 流式节流 + MutationObserver 首帧绘制检测"]
    Island["frontend/src/genui/openui/reactIsland.ts<br/>OpenUiIslandRuntime + wrapDisplayComponent 权威数字清洗"]
    ReactLang["@openuidev/react-lang + @openuidev/lang-core<br/>createStreamParser + Pratt 表达式求值 + createStore($var)"]
  end

  subgraph JavaLayer["[现状图 / Current] Java 17 权威编排层 (零长事务锁 Propagation.NEVER)"]
    SseEp["AiStreamEndpoint.java<br/>POST /api/v1/ai/chat/stream (SSE v2 信封)"]
    Orch["AgentTurnOrchestrator.java<br/>600s turn_token 租约 + buildPreVerifiedCandidatePool + TitleScrubber"]
    Port["AiEnginePort.java (L1086 硬编码丢弃 diagnostics=null!)"]
    ToolGw["AgentInternalToolEndpoint -> AgentToolGateway.java<br/>commitRecommendationDraft (drf-sig-v3 HMAC-SHA256 签名锁定)"]
    Confirm["ProposalConfirmationCaseImpl.java<br/>确定性锁序 + priceCent/quoteVersion/库存双遍实时复验 -> 加购"]
  end

  subgraph PyLayer["[现状图 / Current] Python 3.11 无状态 AI 服务 (零写库权限)"]
    MainPy["ai-service/app/main.py<br/>/v1/agent/stream + _FailoverIuiAgentProvider"]
    FastLane["agent_fast_lane.py (Path A)<br/>单流 # @lock 并发异步锁草稿 + _PreLockLeadShield"]
    AgentLoop["agent_loop.py (Path B)<br/>6-Tool 循环 -> Round-1 Post-Lock 单流生成"]
    Splitter["intelligent_ui.py: SingleStreamInterleavedSplitter<br/>单向三态机 lead -> ui -> tail (行缓冲 \\n)"]
    PyGuard["iui_authority_guard.py<br/>enforce_authoritative_campus_rows + 终帧 hotpatch"]
  end

  Guide -- "POST /api/v1/ai/chat/stream" --> SseEp --> Orch --> Port
  Port -- "HTTP SSE /v1/agent/stream" --> MainPy
  MainPy --> FastLane & AgentLoop
  FastLane & AgentLoop -- "内部 RPC /internal/v1/ai/tools/*" --> ToolGw
  FastLane & AgentLoop --> Splitter --> PyGuard
  PyGuard -- "artifact_delta / artifact_locked / answer_delta" --> Port --> Orch --> SseEp --> Guide
  Guide --> IuiBlk --> OpenHost --> Island --> ReactLang
  IuiBlk -- "POST /api/v1/ai/proposals/{id}/confirm" --> Confirm
```

---

## 2. 当前 OpenUI Lang 运行路径与 PR #171 真实变化（Section 18 图 #3 & 图 #4）

### 2.1 当前 OpenUI Lang 流式运行路径（Section 18 图 #3 — `[现状图 / Current]`）

```mermaid
sequenceDiagram
  participant LLM as "上游 OpenAI 兼容流 (Token SSE)"
  participant Split as "Python SingleStreamInterleavedSplitter"
  participant Guard as "Python iui_authority_guard.py"
  participant Vue as "Guide.vue + OpenUiHost.vue"
  participant Core as "@openuidev/lang-core + react-lang"

  LLM->>Split: 逐 Token 输入 (含无换行片段)
  Note over Split: phase=ui 时死等 "\n" 才吐出 ui_chunk
  Split->>Guard: 单行 openui_line (含 "\n")
  Guard->>Guard: "".join(历史块) + _OPENUI_ROOT_RE 正则门控
  Guard-->>Vue: SSE artifact_delta (首帧全量 openui, 后续 openuiDelta)
  Vue->>Vue: prevOpenui + openuiDelta 字符串累加 + rAF 节流
  Vue->>Core: enforceReactiveLineTotalInCode 全量扫描 -> sp.set(fullCode)
  Core->>Core: stripFences/stripComments 从字节 0 重扫 + evaluateRoot 全树求值
  LLM->>Split: ":::end\n"
  Split->>Guard: ui_end -> verify_and_hotpatch_openui_program(全量重写)
  Guard-->>Vue: 若发生合并/去注释则补发全量 openui (触发 sp.reset() 全树重解析!)
  Note over Vue,Core: event: done 到达 -> Guide.vue 切换 blk-iui-drf_* 为 art-1 + loadHistory(true)<br/>卸载旧 React Root，新建 createStore()，100% 清空用户在流中修改的 $var 状态!
```

### 2.2 PR #171（Baseline C）相对 Baseline B 的真实技术变化（Section 18 图 #4 — `[现状图 / Current]`）

```mermaid
flowchart LR
  subgraph BaseB["[现状图 / Current] Baseline B (main @ 780e390a)"]
    B1["组件目录收缩: 4个预制胖微工具<br/>(CampusProductRow / BudgetSlider / BudgetSummary / CaffeineSandbox)<br/>+ _IRON_CHART_BAN_RULE 禁图表"]
    B2["耦合渲染瓶颈: wrapDisplayComponent 全部订阅 CartBridgeContext<br/>滑块每帧 setCartTick 击穿全部图表/表格 React.memo"]
    B3["终帧多行截断 Bug: verify_and_hotpatch 逐行自动补全括号<br/>多行 Col([\\n...]) 在流结束时被截断为空 Col([])"]
    B4["无纯文本 Exemplar: 简单政策问答易误吐无意义 UI 卡片"]
  end

  subgraph BaseC["[现状图 / Current] Baseline C (PR #171 @ db568d0a)"]
    C1["恢复 50 个 OpenUI 0.0.7 原子原语 + 2 个薄原语 (QtyStepper/ProductThumb)<br/>+ 14 个权威宿主函数 (@Auth*, @CartTotal, @AASplit, @CaffeineAt)"]
    C2["三平面 60fps 解耦: 移除 wrapDisplayComponent 的 CartBridgeContext<br/>改用 useSyncExternalStore + rAF 数量合并 + 120ms 预算防抖"]
    C3["修复终帧多行合并: 新增 _strip_js_line_comments + _coalesce_multiline_statements<br/>(但导致流中换行源码与终帧空格合并源码前缀不一致触发 sp.reset)"]
    C4["新增 policy_qa 纯 Markdown 示例 + main.py Python 侧模型溯源字段<br/>(但 Java AiEnginePort.java:1086 仍硬编码 diagnostics = null)"]
  end

  BaseB -- "15 files (+4888 / -1086, 0 Java files)" --> BaseC
```

---

## 3. 真实商品权威数据与交易写入边界审计（Section 18 图 #11）

审计确认：无论是 Baseline B 还是 Baseline C，**商品价格、库存、经营资格、权限与成交权威边界设计严密且有效**（在 `E01..E04` 与 `H05` 实验中全部通过验证），这一层属于必须完整继承的核心资产（`[Cat-D]`）。

```mermaid
flowchart LR
  subgraph Untrusted["不可信生成平面 (LLM + 客户端 UI 表达式)"]
    LLMOut["模型输出文本 / UI 代码 / 建议 SKU 与数量"]
    ClientExpr["客户端 UI 状态变更<br/>(滑块预算、步进器数量、权重排序)"]
  end

  subgraph ReadOnlyGuard["只读权威投影与防篡改护栏"]
    JavaLock["Java AgentToolGateway.commitRecommendationDraft<br/>实时查 MySQL 价格/库存 + quoteVersion + drf-sig-v3 HMAC 签名"]
    FrontBar["Vue IntelligentUiBlock.vue 权威动作栏<br/>总价仅由 effectiveAuthority.priceCent * qty 计算 (零信任 UI 文本)"]
  end

  subgraph TxAuthority["Java / MySQL 唯一交易写权威 (@Transactional)"]
    ConfirmTx["ProposalConfirmationCaseImpl.confirm<br/>1. 校验用户会话、提案归属与 10min 过期时间<br/>2. SDD-DDD-11 确定性加锁: Proposal -> Cart -> Merchant -> SaleOffer -> Stock<br/>3. 校验 priceCent == offer.priceCent 且 quoteVersion == offer.version (涨跌1分即拒: PRICE_CHANGED)<br/>4. 校验 onHand - reserved >= qty (零库存即拒: STOCK_NOT_ENOUGH)<br/>5. 仅允许写入购物车 (零直接扣款/建单权限)"]
  end

  LLMOut --> JavaLock --> FrontBar
  ClientExpr -- "仅提交 proposalId + selectedSkuIds + itemQuantities" --> ConfirmTx
  JavaLock -. "HMAC 签名校验与提案持久化" .-> ConfirmTx
```

---

## 4. 七大已知架构缺陷源码级根因定位（`P00-01`–`P00-07`）

### 4.1 `P00-01`：多 UI Block 结构性失灵（B 与 C 完全一致）
- **Python 层**（`ai-service/app/intelligent_ui.py` B `L490–L590` / C `L515–L615`）：`SingleStreamInterleavedSplitter` 是不可逆单向状态机（`lead -> ui -> tail`）。首个 `:::end` 将 `self.phase` 置为 `"tail"` 后，`feed()` 顶部直接执行 `if self.phase == "tail": self._emit_tail(events, chunk); return events`，导致中间段落与第二个 `:::iui ... :::end` 原样打入 `tail_md`。
- **Java 层**（`AgentTurnOrchestrator.java:890–915`）：`buildArtifactBlocks` 仅从单一 `intelligent_ui` 产物构造 `[blk-md-lead, art-1, blk-md-tail]` 三明治结构，将泄露的第二个 `:::iui` 持久化进 MySQL。
- **前端层**（`Guide.vue:490, 1843`、`guide-workspace.js:45–94`、`guide-conversation.js:232`）：`Guide.vue` 仅维护单一标量 `liveIuiBlock`；`GENUI_DIRECTIVE_BLOCK_RE` 仅匹配旧版 `intelligent_ui` 而漏掉了 `iui`，导致泄露代码直接裸露在聊天 Markdown 气泡中。
- **OpenUI 内核层**（`@openuidev/lang-core`）：同一程序内若包含两个 `root = ...`，后一个 `root` 直接覆盖 `allStmtMap.get("root")`，且完全丢弃块间自然语言段落。

### 4.2 `P00-02`：服务端强换行缓冲阻塞（B 与 C 完全一致）
- `@openuidev/lang-core` 的 `createStreamParser`（`validation-CDnBBPkK.mjs:3401–3434`）本身支持对未遇到 `\n` 的 `pendingText` 执行 `autoClose()` 提前渲染单条语句（但同一行无换行连续写两条语句仍会报 `No root statement`）。
- **真正死锁在换行的瓶颈是 Python**：`SingleStreamInterleavedSplitter.feed` 在 `self.phase == "ui"` 时执行 `nl = self._buf.find("\n"); if nl == -1: break`，且 `iui_authority_guard.py` 按 `.splitlines()` 逐行匹配括号。长单行 SVG（如 680 字符的 `Polyline` 坐标串）在收到句末 `\n` 前向前端发送 **0 字节**。

### 4.3 `P00-03`：首帧三重误判（B 与 C 完全一致）
1. **假阳性 1（`root = Col(`）**：匹配 Python `_OPENUI_ROOT_RE = r"(?m)^\s*root\s*=\s*(?:Col|Card|Stack)\s*\("`（记录虚假首帧时间），但 `@openuidev/lang-core` 解析得到 `root = null`（0 DOM 节点）；流结束 `streaming=false` 时，`OpenUiHost.vue`（B `L98` / C `L105`）因 `!props.streaming || containerHasPaintedNodes(...)` 无条件发出 `@ready`，撤掉骨架屏露出**纯空白框**且绕过兜底卡片！
2. **假阳性 2（`root = Col([])`）**：正则匹配通过，流结束同样触发 `@ready` 渲染 **0 像素高度空白容器**。
3. **假阴性 3（`root = Row([Text("x")])`）**：`@openuidev/react-lang` 可正常渲染出 21px 高可见文本，却被 `_OPENUI_ROOT_RE` 拒绝（仅允许 `Col|Card|Stack`），导致流式期间 **100% 帧被服务端扣留**，流结束后被误判为无有效根节点强制降级！

### 4.4 `P00-04`：全链路 $O(N^2)$ 伪增量（C 修复了交互帧率，未修复流式 $O(N^2)$）
- **Python 流式循环**：每收到一行都执行 `"".join(emitted_openui_chunks)` + `enforce_authoritative_campus_rows`；在 `256KB`（3,391 行）规模下累计拼接 **`286,597,862` 字符（放大 `1,679.31x`）**，耗时 `922.7ms` + 终帧 hotpatch `365.3ms`。
- **前端与 `@openuidev/lang-core`**：`Guide.vue` 每帧拼接完整字符串，`reactIsland.ts` 每帧执行 `enforceReactiveLineTotalInCode` 全串扫描，`sp.set(fullCode)` 每帧从字节 `0` 重跑 `stripFences` + `stripComments` + `buildResult`；`256KB` 下累计扫描 **`91,503,290` 字符（放大 `423.14x`，纯解析耗时 `2,488.0ms`）**。
- **用户交互求值**：`useOpenUIState` 将 `storeSnapshot` 放入 `OpenUIContext` 的 `useMemo` 依赖，而每个 `RenderNode` 均调用 `useOpenUI()`，导致每次滑块/输入修改 `$var` 时整棵树全部 $N$ 个 `RenderNode` 与 `evaluateRoot` 全量重跑（$O(N)$）。

### 4.5 `P00-05`：流式与终帧不一致及 `event: done` 状态清零
- **Baseline B 多行截断灾难**：`verify_and_hotpatch_openui_program` 逐物理行补全括号，将合法的多行 `root = Col([\n  Text("LineA"),\n  Text("LineB")\n])` 截断篡改为 **`root = Col([])`**（丢失全部子节点！）。
- **Baseline C 前缀破坏触发 `sp.reset()`**：PR `#171` 新增 `_strip_js_line_comments` 与 `_coalesce_multiline_statements` 修复了多行截断，但把换行替换为空格并删去注释后，`final_openui` 不再以流式累积的 `buf` 为前缀（`!fullText.startsWith(buf)`），迫使 `createStreamParser` 调用 `reset()` 丢弃全部语句缓存重解析。
- **致命宿主级状态清零（B 与 C 共存）**：当 SSE `event: done` 到达时，`Guide.vue:2062–2086` 将流式临时消息块 `blk-iui-drf_*` 替换为持久化块 `art-1` 并调用 `loadHistory(true)`，导致 Vue 销毁旧 `OpenUiHost` 与 React Root 并新建 `createStore()`——**用户在流式生成期间调整的滑块值（如 `100 -> 165`）在流结束瞬间被 100% 重置回初始值 `100`**！

### 4.6 `P00-06`：动态逻辑表达能力硬上限与供应链隐患
- **硬上限反例（语言/组件层不可表达）**：
  1. `Slider` Schema 仅开放 `["value", "min", "max", "step", "label", "unit", "marks"]`，**无 `onChange` 动作回调**，且语言无循环/自定义函数，无法表达 `C01`（任意未锁定滑块按比例联动分配总预算 200 元）；
  2. 无可变数组压栈/弹栈原语，无法表达 `C03`（任意步数 Undo/Redo 历史栈编辑器）；
  3. `@Each` 内 `@Set(r.target, 2)` 因 `@openuidev/react-lang` 硬校验 `args[0].k === "StateRef"` 而静默失效；
  4. 流式期间（`isStreaming=true`），OpenUI 内置 `Button` 渲染为 `<button disabled>`（`H04` 实测复现），阻断一切基于按钮的流式提前交互！
- **正例（PR `#171` 确实可表达的范围）**：无需循环的确定性代数公式 DAG（`C02` 七人固定份额分摊、`H03` 嵌套三元满减悬崖）以及基于 `@Filter`/`@Sort`/`@Count` 内置数组算子的声明式重排（`C04`）。
- **第三方包安全与体积隐患**：`@openuidev/lang-core@1.4.2` 含有向 PostHog 发送安装遥测的 `postinstall` 脚本；`@openuidev/devtools` 在开发态含动态加载 `cdn.jsdelivr.net` 远端脚本逻辑；且在 Vue 3 商城中额外捆绑完整 React 19 + `react-dom` + `zustand` 双运行时。

### 4.7 `P00-07`：模型真实性与跨层诊断丢失
1. **Java 全量丢弃诊断（B 与 C 共存，`AiEnginePort.java:1086`）**：`AiEnginePort.toAgentTurnResponse` 硬编码传入 `null` 作为 `diagnostics` 字段，导致 Python 生成的 `effectiveModel`、`iuiFailoverUsed`、Token 统计与阶段耗时在写入 MySQL 和发往浏览器 `done` 事件前**被 100% 抹除**。
2. **Python 溯源失真**：`main.py:133–140` 优先读取静态配置的 `settings.llm_model` 而非上游响应真实返回的 `response.model`（如 `gpt-4.1-2025-04-14`）；发生主备切换时 `meta_sink.clear()`（`main.py:176`）清空了主模型失败尝试计数；无外部 LLM 调用的 `LOCAL_RETRIEVAL_DEMO` 回退路径也被错误打上配置的 `LLM_MODEL` 标签（`main.py:200`）。

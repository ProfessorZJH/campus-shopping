# 08 · Route C（`@openuidev/lang-core` + 薄适配层）分阶段渐进迁移计划

> **约束红线**：本计划仅作 Phase 00.5 选型配套交付，**本轮不提前执行 Phase 01 任何生产代码改造**；待独立技术负责人评审通过 PR 并授权后，按以下 4 个可独立回滚的里程碑推进。严守 DDD 七模块边界、17 个 `I*Api`、唯一 `GlobalApiExceptionHandler`、7 套懒加载皮肤与单引擎收口原则。

---

## 1. 目标终态架构（零并行引擎、全链路零信任）

```mermaid
flowchart LR
  U["用户输入 / 0-LLM 画布交互"] --> G["Guide.vue (feature flag -> 切主)"]
  G -->|"SSE v2 (block_delta / reset)"| SE["AiStreamEndpoint.java (不动契约)"]
  SE --> TC["ShoppingAiTurnCoordinator.java<br/>600s 租约 + Propagation.NEVER"]
  TC --> PY["ai-service/app/engine.py<br/>symbolic_verifier 预算/同店硬求解 -> OpenUI Lang 5行示例输出"]
  PY -->|"流式 DSL + 禁用组件预清洗"| HYD["GenUiBlockHydrator.java<br/>校验 skuIds + 注入 verifiedCandidatePool + 阻断 order_status"]
  HYD --> DB["MySQL ai_message.blocks_json<br/>v:2 {dsl, verifiedCandidatePool, meta}<br/>(历史 v:1 只读兼容)"]
  HYD -->|"SSE v2"| GATE["前端唯一中央闸门<br/>@openuidev/lang-core@1.3.1 (仅 /guide 懒加载)<br/>parseAndSanitizeOpenUiCore (depth<=8, nodes<=64)"]
  GATE --> VUE["Vue 3.5 薄渲染层 + ScopedMessageStore<br/>复用 6 个现有业务 SFC + 3 个纯 CSS 容器<br/>0-LLM 数量/预算/锁定/换品 (<30ms)"]
  VUE -->|"显式确认"| TRD["ProposalConfirmationCaseImpl -> CartCaseImpl -> CheckoutCaseImpl"]
```

---

## 2. 分阶段实施路线图（Phase 01 ～ Phase 02，每步可独立灰度与回滚）

### Milestone 1（Phase 01a · 底座与安全门禁，预计 3–4 天）
- **前端工程准备**：
  - 在 `frontend/package.json` 仅引入 `@openuidev/lang-core@1.3.1` 与 `zod@4.6.7`（**严禁引入 `@openuidev/vue-lang` 与 `@a2ui/*`**）；
  - 在 `frontend/.npmrc` 与 CI 工作流固化 `OPENUI_TELEMETRY_DISABLED=1`、`DO_NOT_TRACK=1`；
  - 将 `openuiCoreAdapter.ts`、`authority.ts`、`messageStore.ts` 与薄渲染器迁入 `frontend/src/components/genui/`，通过 Vite 动态 `import()` 严格隔离在 `/guide` 懒加载 chunk（验证首页/购物车 chunk 增量 `0 KB`）。
- **安全与门禁固化**：
  - 在 `frontend/tests/` 移植 7 项红队与兼容性单测（含 18 层菱形 DAG 炸弹 `<50 ms` 截断、`__proto__`、`javascript:` URL、伪造价格拦截）；
  - 跑通 `npm run format:check`、`typecheck`、`npm test`、`python scripts/build-ui-bundle.py --check` 与 `ArchitectureFitnessTest`（0 `v-html`、严格 CSP 0 违例）。

### Milestone 2（Phase 01b · 后端零信任水合与 `blocks_json v:2` 兼容，预计 3–4 天）
- **Python `ai-service`**：
  - 在 `engine.py` 新增 `GENUI_PROTOCOL=openui_v2` 开关（默认关闭，支持灰度）；
  - 将 `symbolic_verifier.py` 求解后的硬约束候选池传给 OpenUI Lang 提示词（保留实测验证 100% 合法率的 5 行官方范例）；
  - 在流出口做行式预清洗（拦截 `order_status` 及敏感键值，超 32 KB 截断，失败自动回落 `build_deterministic_blocks`）。
- **Java DDD 域层与持久化（零 DDL 迁移）**：
  - `GenUiBlockHydrator.java` 扩展支持 `v:2` 块载荷：提取 DSL 引用的 `skuIds`，以实时 MySQL `cat_sku`/`inv_stock_balance`/`mer_merchant` 构造权威 `verifiedCandidatePool` 随 SSE `proposal_preview` 与 `completed` 下发，同时保持 `order_status` 100% 由 Java 直查 MySQL 构造；
  - `ConversationRepository.java` 写入 `ai_message.blocks_json` `{"v": 2, "dsl": "...", "authorityPool": [...], "meta": {...}}`，读取历史消息时按 `v` 字段自动分发：`v:1` 走既有只读回放，`v:2` 走 Route C 渲染与最新提案状态对账。

### Milestone 3（Phase 01c · 消除 `liveBlockPacer` 拖尾与零 LLM 交互闭环，预计 2–3 天）
- **渐进首绘与 TTI 提速**：移除或旁路 `Guide.vue` 中对 UI 块的 `sequentialUiReveal` 60fps 打字机阻塞（Phase 00.1 实测 `+2,936.5 ms` 拖尾），让 `@openuidev/lang-core` `autoClose` 实现 `< 50 ms` 渐进首绘与 `< 100 ms` TTI；
- **高频交互零 LLM 化**：将预算滑块、SKU 锁定、基于 `verifiedCandidatePool` 的同店/同品类换品、多品差异对比切换全部切至本地 `ScopedMessageStore`（将换品从 `5,044.6 ms` / 3 LLM 降至 `< 35 ms` / 0 LLM）；仅在本地候选池枯竭或用户提出全新语义需求时回落 LLM。

### Milestone 4（Phase 02 · 灰度验证、全量切流与旧协议退役，预计 2 天）
- 使用 Phase 00.1 的 36 项语义评测基准 + Phase 00.5 的 18 项场景 × 3 重复 + Playwright 真实浏览器套件验收门禁：
  - 权威事实偏差 = **0**；
  - DeepSeek & Gemini 协议合法率 >= **98%**；
  - 结合 `symbolic_verifier.py` 后 36 题端到端任务完成率显著超越 Phase 00.1 基线（`63.89%`）；
  - 4 套消费端皮肤 × 桌面/移动端 0 横向溢出、0 CSP 违例、0 `pageerror`；
- 全量切流后删除 `experiments/genui-engine-eval/` 临时实验目录，冻结 `v:1` 仅为历史消息只读渲染路径，**彻底下线旧 `:::ui[...]` 模型生成路径**，确保生产系统严格维持单一 GenUI 引擎。

---

## 3. 风险与即时回滚策略

| 风险项 | 触发信号 | 即时回滚措施 |
| :--- | :--- | :--- |
| 某模型输出省略 `root =` 导致白屏 | `parseAndSanitizeOpenUiCore().root === null` 或 `genUiParseStatus != OK` | 前端单轮自动降级渲染 Java 下发的确定性 `verifiedCandidatePool` 权威卡片（0 空白页）；服务端按开关 `GENUI_PROTOCOL=v2_legacy` 秒级回退至 Route A |
| 上游 `@openuidev/lang-core` 次版本破坏兼容或引入遥测 | 锁文件校验 / 单测 / CI 门禁失败 | 锁定精确版本 `"@openuidev/lang-core": "1.3.1"`（不带 `^`/`~`）+ CI 强制 `OPENUI_TELEMETRY_DISABLED=1` |
| 历史会话兼容性回归 | `GET /messages` 加载旧 `v:1` 消息渲染异常 | `v:1` 读取路径独立保留原 `GenUiBlockList` 只读渲染分支，不做破坏性数据迁移 |

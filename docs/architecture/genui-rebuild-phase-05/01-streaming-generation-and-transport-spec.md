# GenUI Ω Rebuild · Phase 05 端到端流式生成与传输体系设计规范

> **分支**：`codex/genui-rebuild-phase-05`（堆叠自 PR `#149` 提交 `b5e8db97`）  
> **日期**：2026-12-22  
> **最高优先级公开架构依据**：[OpenAI — How we built Intelligent UI](https://openai.com/index/how-we-built-intelligent-ui/)

---

## 1. 与校园商城既有 `ai-service/` 能力的复用边界

- 已审查 `ai-service/app/config.py`、`ai-service/app/provider.py`、`ai-service/app/provider_stream.py`、`ai-service/app/genui_stream.py`：
  - 商城主链路保留既有 `:::ui[proposal_cards]` 受控 JSON 卡片流与 Java/MySQL 权威水合，**不做任何修改**。
  - Phase 05 的 TypeScript `OpenAiCompatibleStreamProvider`（`genui/server/providers.ts`）**完整对齐 `ai-service` 的 OpenAI/DeepSeek 适配安全规范**：
    - 仅从服务端显式环境变量读取凭据（`GENUI_LLM_API_KEY` / `DEEPSEEK_API_KEY` / `OPENAI_API_KEY` / `LLM_API_KEY`），严禁泄漏到浏览器或沙箱 JS；
    - 出站 URL 拒绝内嵌凭据、查询参数、片段、控制字符及非回环 HTTP；
    - 增量 UTF-8 多字节流解码，单行 `64 KB` / 单事件 `256 KB` / 总流 `4 MB` 三重有界防护；
    - 严格分离 DeepSeek/推理模型的 `delta.reasoning_content` 与最终 `delta.content`（思考流绝不进入编译器）；
    - `finish_reason: "length"` 在收到尾随 `data: [DONE]` 时不被 `"stop"` 覆盖；
    - **零静默降级**：未配置真实 Key 时返回 HTTP 503 + `PROVIDER_UNCONFIGURED`，仅在显式指定 `providerMode: 'mock'` 时启用故障注入模拟 Provider。

---

## 2. 动态模型生成契约（`genui/generation/promptContract.ts`）

- 系统提示词直接由 `ALLOWED_COMPONENTS`、`COMPONENT_ALLOWED_PROPS`、`COMPONENT_ALLOWED_EVENTS`、`PRIMITIVE_TAG_ALIASES`、`FORBIDDEN_PROP_KEYS`、`PROTOCOL_LIMITS` 动态生成，杜绝提示词与校验器漂移。
- 明确要求模型自主判断：普通问答仅输出 Markdown；需要交互时自由混合 Markdown、`:::js` 状态逻辑和 JSX 组件，并支持多个独立交互区域与局部组件。
- 无真实数据时须明确标记为示例数据，严禁硬编码场景路由或固定业务模板。

---

## 3. 正式流式生成会话生命周期与传输协议

### 3.1 状态机
`CREATED` → `GENERATING` → `STREAMING` → `COMPLETED` | `CANCELLED` | `FAILED`（终态不可逆）。

### 3.2 七维身份与版本严格分离
1. `generationSessionId`（服务端生成会话）
2. `identity`（5 字段 `StateIdentity` 消息隔离元组）
3. `sourceRevision`（源码增量修订）
4. `programVersion`（编译器输出版本）
5. `renderSequence`（QuickJS / `HostReconciler` 渲染序列）
6. `eventSequence`（用户交互事件序列）
7. `transportSeq`（SSE 传输帧序列：单调递增、客户端去重、服务端有界重放）

### 3.3 断点续传、心跳、取消与背压
- **有界重放缓存**：`maxReplayEvents = 256`、`maxReplayBytes = 1 MB`；客户端断线通过 `?afterSeq=N` / `Last-Event-ID` 恢复，**绝不重新调用模型或重复计费**。
- **缺口恢复**：若 `afterSeq < oldestReplaySeq - 1`，服务端主动发射 `resync_snapshot`（当前已提交快照 delta + `sourceSoFar`）。
- **取消与断线分离**：HTTP `res.on('close')` 仅摘除订阅者（保留有限宽限期供断线重连）；显式 `POST /api/generate/cancel/:sessionId` 立即 `abort()` 上游模型并进入 `CANCELLED`。
- **自适应合帧与背压**：首个可见内容立即刷出（优化 TTFT）；后续突发 Token 按 `coalesceMs`（默认 `40ms`）或 `\n:::\n` 安全围栏合帧。
- **有界自修复**：最终编译失败（非安全拒绝）最多触发 `maxRepairAttempts`（默认 `1`，上限 `2`）次修复，修复轮使用新编译器与重算 `deltaHash` 的单调 `programVersion` 增量；安全拒绝（`COMPILER_SECURITY_REJECT` / `FORBIDDEN_PROP`）**绝不自动重试或绕过**。

---

## 4. 归属声明

所有协议类型、`GenerationSessionService`、`GenerationClient`、`OpenAiCompatibleStreamProvider` 与提示词契约均为本项目独立工程实现，对齐 [OpenAI Intelligent UI](https://openai.com/index/how-we-built-intelligent-ui/) 公开架构原则，**不宣称为官方源码或内部协议**。

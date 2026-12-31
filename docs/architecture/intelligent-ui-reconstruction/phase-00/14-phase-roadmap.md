# 14 — 生成式 UI 核心架构分阶段重建路线图（Phase 00 – Phase 05 Roadmap）

> **治理红线**：本路线图仅定义后续各阶段的职责边界、能力 ID 映射与独立交付物。**本次 PR 严格停留在 Phase 00，在获得外部独立审查明确批准前，严禁自行启动 Phase 01 或任何正式业务代码改动**（`[Cat-D]`）。

---

## 1. 阶段划分与能力追踪映射总表

| 阶段 | 阶段主题 | 负责攻克的 `IUI-ARCH-*` 能力 ID | 核心交付与架构不变式 | 准出硬门禁 |
| :---: | :--- | :--- | :--- | :--- |
| **Phase 00** *(当前阶段)* | **目标架构冻结、历史资产审计与同条件对照实验** | `IUI-ARCH-013` (核验保持), `IUI-ARCH-016` (落成) | 三套固定基线审计、18 份架构与实测报告、负向验证行为 Oracle、30 题确定性浏览器对照、72 次真实 `gpt-4.1` 对照、零正式代码变更 | 20 项 Phase 00 自审条件满足 + 独立 PR 提交待审 |
| **Phase 01** | **MDX-like 多块规范、游标式 $O(\Delta n)$ 增量编译器与增量补丁协议** | `IUI-ARCH-001`, `IUI-ARCH-003`, `IUI-ARCH-004`, `IUI-ARCH-015` (协议侧) | 1. 持久化词法/标签栈游标编译器（无 `\n` 死等，消除 $O(N^2)$/$O(N^3)$）；<br/>2. 多块 `[Markdown, :::js, JSX, ...]` 自由穿插切分与 LIFO 安全自动闭合；<br/>3. 增量静态安全 AST 校验（零服务端 JS 执行）+ `BlockPatchEnvelope` 增量协议；<br/>4. 解决 `P00-01`、`P00-02`、`P00-03`、`P00-04` | `1KB–256KB` 编译耗时近似线性（`256KB < 60ms`）；5 种分片模式（含 UTF-8 跨字节）多块输出 100% 等价；正式路径仍由特性开关保护 |
| **Phase 02** | **QuickJS-NG WASM 隔离运行时加固、检查点回滚与因果事件屏障** | `IUI-ARCH-002`, `IUI-ARCH-005`, `IUI-ARCH-008`, `IUI-ARCH-014` (运行时侧) | 1. 重构加固 `QuickJsSandboxHost`（全路径 `try/finally` 句柄释放、Worker 网络 API 物理抹除）；<br/>2. 修复 `F04` 超时/OOM 永久墓碑化为 `<15ms` 健康检查点自动回滚；<br/>3. 修复 `streaming -> interactive` Worker 迁移与 `MessageCausalQueue` + 结构化事件签名重绑定；<br/>4. 1,000+ 次自动化蜜罐红队逃逸测试 0 突破 | `C01–C04`、`H03`、`F01–F04` 在隔离运行时 100% 通过；恶意死循环与 16MB 内存炸弹后同消息健康控件仍可交互 |
| **Phase 03** | **层次作用域 Reconciler 与纯 Vue 3 原生原子组件设计系统** | `IUI-ARCH-006`, `IUI-ARCH-007`, `IUI-ARCH-009`, `IUI-ARCH-012` | 1. 维护 `Map<ScopedNodeId, NodeEntry>` $O(1)$ 索引的层次作用域 Reconciler + LIS 重排；<br/>2. 稳定 `(turnId, instanceId)` 跨 `streaming -> done` 零重挂载生命周期（根治 `RISK-P0-01`）；<br/>3. 36+ 个纯 Vue 3 原生零属性默认值原子组件（深浅色/7套皮肤/360px 零溢出/ARIA）；<br/>4. 编译器/运行时/协议包零 DOM/Vue/React 依赖静态门禁 | `B01–B04`、`D01–D04`、`H02`、`H04` 真实浏览器焦点、光标、异父同 Key 与流终态保持 100% 通过；多视口 0px 横向溢出 |
| **Phase 04** | **商城权威商品绑定、异步资源提前调度、受控 HTML 扩展与全链路诊断** | `IUI-ARCH-010`, `IUI-ARCH-011`, `IUI-ARCH-013`, `IUI-ARCH-014` (全链路) | 1. 接入只读权威商品 Host Bridge + `drf-sig-v3` 签名提案与底部权威确认栏；<br/>2. 流中异步图片/资源并行预取与单调 `resourceVersion` 零 CLS 回填；<br/>3. 双层隔离 `<IsolatedHtmlFrame>`（`null` origin + 静态严格 CSP）；<br/>4. 修复 Java `AiEnginePort.java:1086` `diagnostics = null` 透传真实 `upstreamResponseModel` | `E01–E04`、`H05`、`H06` 100% 通过；HTML 沙箱越权/外联红队测试 100% 拦截；OpenAPI 与 DDD 七模块门禁全绿 |
| **Phase 05** | **全量端到端对照验收、生产默认切流与过渡双框架退役** | `IUI-ARCH-001` .. `IUI-ARCH-016` 全量 | 1. 新引擎 vs OpenUI 同模型全题集（公开集 + 新盲测集）端到端对照报告；<br/>2. 历史持久化消息向后兼容渲染验证；<br/>3. 经批准切换默认引擎，卸载 `@openuidev/*` + React 19 双框架依赖并清理 `#143` 遗留目录 | `IUI-ARCH-001..016` 全部达到 `VERIFIED`；前端包体显著下降；`mvnw clean verify` + `pytest` + Playwright 全绿 |

---

## 2. 阶段递进依赖图

```mermaid
flowchart LR
  P00["Phase 00 (当前)<br/>架构冻结 + 资产审计 + 三基线实验"] ==>|"外部独立审查通过后"| P01["Phase 01<br/>MDX-like 规范 + O(Δn) 增量编译器"]
  P01 ==>|"独立 PR 审查通过"| P02["Phase 02<br/>QuickJS WASM 加固 + 因果屏障 + 检查点回滚"]
  P02 ==>|"独立 PR 审查通过"| P03["Phase 03<br/>层次 Reconciler + Vue 3 原生原子组件系统"]
  P03 ==>|"独立 PR 审查通过"| P04["Phase 04<br/>权威交易桥接 + 异步资源 + 隔离 HTML + 诊断透传"]
  P04 ==>|"独立 PR 审查通过"| P05["Phase 05<br/>全量实模验收 + 默认切流 + React/OpenUI 退役"]
```

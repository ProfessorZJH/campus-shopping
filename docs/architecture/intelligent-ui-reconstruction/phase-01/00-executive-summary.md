# 00 — Phase 01 执行摘要（IUI Language Specification v1.0）

- **阶段标识**：`Phase 01 — Markdown + JSX + JavaScript 混合回答语言规范`（含第一轮 R1 与第二轮 R2 独立审查整改）
- **基准提交**：承接 Phase 00 HEAD `d5b14c069c8e88b2fb800fc4fbacc3d290fff04b`（PR #172）；R1 承接 `bddba1a3bcd0c34c4afe2c546a3bd22afc92c2bb`；R2 承接 `b398224a4fe4785846a1df3518ed4963e65dff15`（PR #173）
- **冻结协议版本**：`IUI Language Specification v1.0`（`iui-lang/1.0`，`specVersion: 1.0.0`）
- **最终交付状态**：`PHASE_01_R2_READY_FOR_INDEPENDENT_REVIEW`

---

## 1. 本阶段核心结论

1. **正式冻结 MDX-like 混合回答语言 `IUI Language Specification v1.0`**（`PROJECT_DECISION`，忠实对齐 OpenAI 公开 MDX-like 架构 `OFFICIAL_FACT`）：
   - 原生支持 **GFM Markdown + 分隔符包裹的受控 JavaScript（`:::js ... :::`）+ 平台无关 PascalCase 原子 JSX 组件**在单条回答中任意数量、任意顺序自由穿插，**无外层 `:::iui` 包裹、彻底终结 `lead -> single UI -> tail` 限制**（根治 `P00-01`）；
   - **零换行依赖**：无需等待 `\n` 即可完成 Markdown、JS 块、JSX 标签与闭合边界的模式切换（根治 `P00-02` 的语言层前置条件）；
   - **优先复用标准 JavaScript**：支持完整有界 ES2022 严格子集（变量、纯函数、箭头函数、闭包、数组/对象、解构/展开、`map`/`filter`/`reduce`/`find`/纯排序、有界循环、`try/catch`），通过 **`state()` + `derived()` + `batch()`** 提供无陈旧闭包、可静态检测纯度与环路的响应式状态模型；
   - **默认块级隔离 + 显式文档级共享**：默认 `:::js` 绑定当前 UI Block 作用域（使相邻或图文穿插的多个计算器天然隔离同名变量），跨块共享必须显式声明 `:::js scope="document"`，未授权跨块引用静态报错 `IUI-E303`；
   - **展示结构与执行资格正交分离**：未闭合 Markdown/JSX 可逆安全自动闭合为 `PREVIEWABLE`（携带 `syntheticAutoClosed: true` 且不改变既有 `identity.nodeId`），而**未闭合 JavaScript 块与未闭合事件/表达式在任何情况下均严格标记 `DEFERRED_INCOMPLETE` / `BLOCKED_INVALID`，永不赋予执行资格**；
   - **严守 Java/MySQL 交易权威边界**：所有商品价格、库存与成交权继续由 Java/MySQL 实时复验；语言层仅开放只读 `resource()` 句柄与薄用户意图组件（`<AuthoritativeItem>`、`<CommerceIntentBar>`），禁止任意网络访问或直接调用宿主交易写接口。

2. **全量可机器验证资产与实测结果（100% 离线、0 真实 API 费用、0 模型 JS 执行）**：
   - **形式化语法**：`spec/language.ebnf`（`112` 条产生式，Python 独立解析校验 `0` 未定义引用、`0` 不可达产生式）；
   - **4 份 JSON Schema Draft 2020-12**（`ast` / `component` / `diagnostic` / `corpus-case`）+ `29` 个平台无关组件契约（`component-registry.json`），Node `Ajv 2020` 与 Python `jsonschema Draft202012Validator` 双语言验证 **100% 通过**；
   - **12 组完整复杂能力示例**（`EX01`–`EX12`，覆盖纯文本克制、多块穿插、`C01` 三滑块、`C03` 撤销重做、`H03` 满减运费、`C04` 权重排名、权威草稿、同名隔离、文档共享、流式提前交互、Markdown 代码示例免疫与非商城物理斜抛 SVG 工具）：**`12/12` 通过，5 种字节分片共 `60/60` 字节级等价**；
   - **126 条语义去重一致性语料**（`63` 合法完整 + `33` 非法完整 + `30` 流式前缀补全，`0` 精确重复、`0` 结构重复、`34/34` 强制覆盖标签 100% 覆盖）：**`126/126` 通过，`630` 完整分片 + `150` 流式前缀分片全部 `0` 分片漂移**；
   - **3 组 14 步逐前缀黄金夹具**（含 `3` 字节中文与 `4` 字节 Emoji 跨字节切分与无换行演进）：**`14/14` 通过**；
   - **跨语言独立核验**：Python 独立校验全部 **`168` 份序列化 AST**（`0` Schema 错误、`0` UTF-8 字节偏移或行列换算误差、`0` 框架/凭证泄漏）；
   - **22 项原始 + 16 项 R1 + 7 项 R2 防自证变异测试 + 3 项端到端 `verify_all.py` 变异复测**：**`45/45` 全部捕获（100% killed）**，且隔离临时副本篡改 `IUI-C097.continuation`、`IUI-C001.expectedRecovery.mode` 与 `IUI-C126.intermediateExpectation.jsExecutionForbidden` 均令完整 `verify_all.py` 返回非零退出码 `1`；
   - **R1 / R2 全量流式前缀、响应式来源追踪、参数副作用与双向断言加固**（详见 [19-independent-review-r1-response.md](19-independent-review-r1-response.md) – [23-independent-review-r2-response.md](23-independent-review-r2-response.md)）：
     - `16,011` 个复杂示例前缀提前误判 **`425 -> 0`**；三类切分（JS UTF-16 / Unicode 码点 / UTF-8 原始字节）共 **`95,319`** 个合法前缀 **`0`** 提前误判、**`0`** 异常、**`0`** 未闭合 JS 获 `ELIGIBLE`；**`18/18`** 已完成非法负向对照在 `STREAMING` 与 `EOF_NORMAL` 均立即拒绝；
     - 静态语义专项 **`51/51`** + EBNF 一致性矩阵 **`17/17`** + **R2 响应式来源与参数副作用专项 `47/47`（`26/26` 场景全覆盖：`25` 负向拒绝 + `21` 合法纯计算对照 + `1` 节点区域并存验证）** 全通过；
     - 规范断言字段覆盖率 **`39/39`**（`unconsumedNormativeCount = 0`），布尔断言 `jsExecutionForbidden` / `identityPreservedForPreviewedNodes` 全面实现 Node + Python 双语言严格双向与节点区域级校验；
   - **能力矩阵与仓库门禁**：`verify_capability_matrix.py`（16 项能力 / 13 阶段）通过；`scripts/verify-release.py` 通过；正式商城代码变动 **0 行**。

---

## 2. 本阶段刻意未实现的能力边界

依据不可压缩的 13 阶段治理路线（[../phase-00/14-phase-roadmap.md](../phase-00/14-phase-roadmap.md)），Phase 01 仅冻结语言规范、Schema、语料与测试用离线非执行参考识别器，**严禁且确实未实现**：

- Phase 02 生产级 $O(\Delta n)$ 服务端流式增量编译器与 `BlockPatchEnvelope` 传输协议；
- Phase 03 QuickJS-NG WASM 隔离 JavaScript Runtime 与 Web Worker 沙箱执行；
- Phase 04 自定义 Reconciler 与跨生命周期状态保持实现；
- Phase 05 Vue 3 原子组件实现与 7 套皮肤视觉接入；
- Phase 06–12 流式集成、真实模型对比评测、隔离 HTML 扩展、Java/MySQL 正式接入及默认引擎切流；
- 线上 OpenUI Lang（`@openuidev/*`）与 React 兼容路径保持 **100% 原样不动**。

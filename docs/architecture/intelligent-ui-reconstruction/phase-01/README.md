# Intelligent UI Reconstruction · Phase 01 交付索引（IUI Language Specification v1.0）

- **所属阶段**：`Phase 01 — Markdown + JSX + JavaScript 混合回答语言规范`（13 阶段治理路线第 2 阶段，紧承 Phase 00 验收基线 `d5b14c069c8e88b2fb800fc4fbacc3d290fff04b`）
- **冻结语言标识**：`IUI Language Specification v1.0`（`iui-lang/1.0` / `text/x-iui-mdx; version=1.0`）
- **主责架构能力**：`IUI-ARCH-001`（语言规范冻结）、`IUI-ARCH-002`（受控 JS 表达与静态安全规范冻结）
- **硬边界声明**：本阶段**零改动正式商城生产代码**、**零消耗外部付费 API**、**零执行模型生成 JavaScript**、**未提前实现 Phase 02+ 生产编译器/运行时/组件**、**未触碰现有 OpenUI/React 路径**。
- **一键离线复现验证**：`python -X utf8 scripts/intelligent-ui-reconstruction/phase-01/verify_all.py`

---

## 1. 正式规范文档索引（00 – 23）

| 序号 | 文档 | 核心内容 |
| :---: | :--- | :--- |
| `00` | [00-executive-summary.md](00-executive-summary.md) | 阶段总览、冻结结论、R1/R2 整改摘要与未实现边界声明 |
| `01` | [01-openai-language-evidence.md](01-openai-language-evidence.md) | OpenAI 官方文章重读、10 大核心问题证据逐条作答与四类归因铁律 |
| `02` | [02-language-design-decisions.md](02-language-design-decisions.md) | MDX-like、`:::js`、`state()/derived()` vs `useState()` 与 PascalCase JSX 决策权衡 |
| `03` | [03-mixed-response-language-spec.md](03-mixed-response-language-spec.md) | RFC-2119 正式规范：12 种回答形态（A–L）与 20 项结构/编码/边界规则 |
| `04` | [04-lexical-grammar.md](04-lexical-grammar.md) | 词法状态机、模式切换、ECMA-262 运算符优先级、字符串/注释与同步点 |
| `05` | [05-markdown-jsx-boundary.md](05-markdown-jsx-boundary.md) | 围栏/行内代码隔离、原始 HTML 禁用策略、多根/Fragment、转义与无换行切换 |
| `06` | [06-javascript-subset.md](06-javascript-subset.md) | 安全有界 ES2022 子集（25 项能力支持表、限制依据与 C01–C04/H03 表达性证明） |
| `07` | [07-state-scope-and-events.md](07-state-scope-and-events.md) | 状态/派生/批量提交/回滚、三层作用域、五类上下文副作用矩阵与 5 元组 `StateIdentity` 衔接 |
| `08` | [08-streaming-prefix-semantics.md](08-streaming-prefix-semantics.md) | 5 态模型、展示结构与执行资格正交分离、20 类流式前缀与 9 类词法边界确认态 |
| `09` | [09-auto-close-and-error-recovery.md](09-auto-close-and-error-recovery.md) | 可逆安全自动闭合、合成标记、隐式结束判定、31 项诊断码与局部错误隔离 |
| `10` | [10-component-contract.md](10-component-contract.md) | 平台无关原子组件契约（29 个组件规范、注册表静态/动态属性类型验证策略） |
| `11` | [11-resource-and-authority-boundary.md](11-resource-and-authority-boundary.md) | 只读异步资源声明、提前预取计划、本地模拟与 Java/MySQL 唯一交易权威边界 |
| `12` | [12-ast-and-source-span.md](12-ast-and-source-span.md) | 14 类 AST 节点、UTF-8 半开字节偏移 `[startByte, endByte)`、CJK/Emoji/CRLF 与确定性序列化 |
| `13` | [13-security-model.md](13-security-model.md) | 四层纵深防御边界（语法 / 静态语义 / Phase 03 写屏障与沙箱 / Java 权威）与 AST 正反例 |
| `14` | [14-conformance-corpus.md](14-conformance-corpus.md) | 126 条基础语义语料（63 合法 / 33 非法 / 30 流式）、5 种分片与 34 标签去重覆盖率 |
| `15` | [15-complex-language-examples.md](15-complex-language-examples.md) | 12 组完整复杂能力示例（源码、AST 摘要、作用域、交互语义、流提交边界与组件契约） |
| `16` | [16-phase-02-compiler-contract.md](16-phase-02-compiler-contract.md) | Phase 02 服务端真增量编译器 18 项强制输入输出契约、R2 来源交接与语料清单 |
| `17` | [17-validation-report.md](17-validation-report.md) | 离线验证工具、跨语言校验（Node Ajv + Python Draft202012）与 R1/R2 全量实测汇总报告 |
| `18` | [18-known-limitations-and-open-questions.md](18-known-limitations-and-open-questions.md) | 本阶段刻意未实现能力、静态与运行时边界、开放研究假设与风险追踪 |
| `19` | [19-independent-review-r1-response.md](19-independent-review-r1-response.md) | **R1 独立审查逐项整改总表**（`P01-01`–`P01-05` 基准复现、根因修复与证据索引） |
| `20` | [20-exhaustive-prefix-analysis.md](20-exhaustive-prefix-analysis.md) | **R1 全量流式前缀分析报告**（`16,011` 前缀 `425 -> 0`、三类切分 `95,319` 前缀与七维可信度） |
| `21` | [21-static-semantics-corrections.md](21-static-semantics-corrections.md) | **R1 静态语义加固与 EBNF 一致性矩阵**（`P01-02`/`04`/`05` 共 `51/51` 与 `17/17` 文法矩阵） |
| `22` | [22-assertion-coverage-and-mutation-audit.md](22-assertion-coverage-and-mutation-audit.md) | **R1 断言字段覆盖率清零与防自证变异报告**（`39/39` 消费率、`verify_all.py` 端到端变异证明） |
| `23` | [23-independent-review-r2-response.md](23-independent-review-r2-response.md) | **R2 独立审查整改报告**（响应式来源追踪、参数副作用摘要、浅拷贝深度代数、五类上下文权限与双向布尔断言） |

---

## 2. 机器可读规范、示例与语料资产

- **形式化语法与 JSON Schema Draft 2020-12**：
  - [spec/language.ebnf](spec/language.ebnf)（112 条产生式，0 未定义引用，0 不可达产生式）
  - [spec/language-version.json](spec/language-version.json)
  - [spec/ast.schema.json](spec/ast.schema.json)
  - [spec/component.schema.json](spec/component.schema.json)
  - [spec/component-registry.json](spec/component-registry.json)
  - [spec/diagnostic.schema.json](spec/diagnostic.schema.json)
  - [spec/corpus-case.schema.json](spec/corpus-case.schema.json)
- **复杂示例与一致性语料**：
  - [examples/complex-examples.json](examples/complex-examples.json)（12 组完整复杂示例）
  - [fixtures/conformance-corpus.json](fixtures/conformance-corpus.json)（126 条语义去重基础样本）
  - [fixtures/streaming-golden-prefixes.json](fixtures/streaming-golden-prefixes.json)（3 组 14 步逐前缀流式黄金夹具）
- **长期治理文件**：
  - [../ARCHITECTURE-CHARTER.md](../ARCHITECTURE-CHARTER.md)
  - [../CAPABILITY-MATRIX.md](../CAPABILITY-MATRIX.md) · [../CAPABILITY-MATRIX.json](../CAPABILITY-MATRIX.json)
  - [../PR-ACCEPTANCE-TEMPLATE.md](../PR-ACCEPTANCE-TEMPLATE.md) · [../REVIEW-CHECKLIST.md](../REVIEW-CHECKLIST.md)
  - [../phase-00/14-phase-roadmap.md](../phase-00/14-phase-roadmap.md)

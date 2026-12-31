# 19 — Phase 01 第一轮独立审查整改响应总表（R1）

- **审查对象**：PR #173（`feat/intelligent-ui-reconstruction-phase-01-language-spec`，基于 Phase 00 已验收基线 `d5b14c069c8e88b2fb800fc4fbacc3d290fff04b`）
- **独立审查基准 HEAD**：`bddba1a3bcd0c34c4afe2c546a3bd22afc92c2bb`（`PHASE_01_CHANGES_REQUESTED`）
- **架构方向归属**：OpenAI MDX-like 混合回答语言（`OFFICIAL_FACT`）+ 13 阶段重建治理与 16 项能力矩阵（`PROJECT_DECISION`）方向已获认可，本轮严格聚焦参考识别器与测试验证体系的 5 项实证缺陷（`P01-01` – `P01-05`）及流式可信度、防自证变异与证据交付整改。
- **硬边界核查**：本轮 **0 修改正式商城生产代码**、**0 修改 Phase 00 原始证据**、**0 提前进入 Phase 02**、**0 外部付费 API 调用**、**0 执行模型 JS**、**未删除任何既有示例/语料/变异用例**。

---

## 1. 独立审查 5 项问题 100% 复现与闭环整改对照表

整改代码编写前，已在基准提交 `bddba1a3bcd0c34c4afe2c546a3bd22afc92c2bb` 上独立复现全部 5 项问题（数字与审查报告完全一致），随后通过通用机制完成闭环修复（零按 `caseId` 特判、零屏蔽真实错误）：

| 审查编号 | 严重级 | 基准 `bddba1a3` 复现结果 | 整改方案与修改位置 | 整改后实测结果 | 详细专题文档与机器报告 |
| :--- | :---: | :--- | :--- | :--- | :--- |
| **`P01-01`** | **P0** | 12 组复杂示例共 `16,011` 个 JS 字符串前缀出现 **`425`** 次错误诊断（`IUI-E203: 382`、`IUI-E101: 42`、`IUI-E102: 1`）；`<But` -> `IUI-E203`，`<Slider min={0} /` -> `IUI-E101`，`:::js scope=` -> `IUI-E102` | 在 `lexer_parser.mjs` 引入显式词法边界确认机制（`IDENTIFIER_IN_PROGRESS`、`ATTRIBUTE_NAME_IN_PROGRESS`、`ATTRIBUTE_VALUE_IN_PROGRESS`、`PENDING_SELF_CLOSE`、`PENDING_CLOSING_TAG`、`PENDING_BLOCK_HEADER`、`PENDING_SCOPE_VALUE`、`PENDING_DELIMITER`），并在 `ast.schema.json` / `static_analyzer.mjs` 透传 `PendingNode.lexicalBoundaryState` | `16,011` 示例前缀提前误判 **`425 -> 0`**；全部 3 类切分（UTF-16 / Unicode / UTF-8 原始字节）共 **`95,319`** 个合法前缀 **`0`** 误判、**`0`** 未捕获异常、**`0`** 未闭合 JS 获 `ELIGIBLE`；`18/18` 已完成非法负向对照在 `STREAMING` 与 `EOF_NORMAL` 双态均立即拒绝 | [20-exhaustive-prefix-analysis.md](20-exhaustive-prefix-analysis.md) · `exhaustive-prefix-report.json` |
| **`P01-02`** | **P1** | `derived(() => g())`（`g -> f -> x.value++`）误判为 `COMMITTED` / `ELIGIBLE` / `0` 诊断 | 在 `static_analyzer.mjs` 移除原单跳 `astContainsValueMutation`，重建作用域感知函数调用图（`fnGraph`）+ 单调不动点传播（`propagateFnGraphFixedPoint`）+ 词法遮蔽感知 `resolveReactiveRoot` + 动态调用保守策略 | `P01-02` 专项 `18/18` 通过（覆盖直接写入、1/2/5 层间接写入、箭头函数、常量别名、跨文档块、纯多层调用、纯/非纯互相递归环路、局部遮蔽、局部累加、局部副本排序、状态数组别名变异、同名不同作用域、不可证动态调用保守拒绝 `IUI-E305`） | [21-static-semantics-corrections.md](21-static-semantics-corrections.md) · `static-semantics-report.json` |
| **`P01-03`** | **P1** | 变异 `IUI-C097.continuation="WRONG"` 与变异 `IUI-C001.expectedRecovery.mode="whole_document_reject"` 下，原 `verify_all.py` 均返回 `Exit Code 0` | 在 `run_node_validator.mjs` 与 `verify_cross_language.py` 双语言落地 `prefix + continuation === input`（字符串与 UTF-8 字节双校验）+ 真实 `[prefix, continuation]` 双分片解析对比 + 独立 `deriveActualRecoveryMode()` + `getHealthyCommittedTopLevelNodes()` + 全量字段消费追踪器 `AssertionFieldTracker` | `39` 项规范断言字段未消费数量 **`4 -> 0`**；`126/126` 语料与 `30/30` 拼接解析通过；双端到端隔离副本变异均令完整 `verify_all.py` 返回 **`Exit Code 1`**（Node + Python 双捕获） | [22-assertion-coverage-and-mutation-audit.md](22-assertion-coverage-and-mutation-audit.md) · `assertion-field-coverage-report.json` |
| **`P01-04`** | **P1** | `<Slider min="abc" max={false} />` 误判为 `COMMITTED` / `ELIGIBLE` / `0` 诊断 | 在 `static_analyzer.mjs` 建立以 `spec/component-registry.json` 为唯一真源（SSOT）的静态类型推导与校验引擎（`inferStaticExprType` + `validatePropStaticType`），并在顶层与 `.map()` 嵌入 JSX 一致执行；于 `ast.schema.json` 增加 `Attribute.staticTypeStatus` 枚举 | `P01-04` 专项 `17/17` 通过；明确区分 `STATIC_VALID` / `STATIC_INVALID` / `RUNTIME_VALIDATION_REQUIRED`；`<Slider min="abc" max={false} />`、`bind` 错类型、`resource_handle` 字面量、三元联合非法分支、必填属性缺失均稳定拒绝，合法动态状态读取显式标注 `RUNTIME_VALIDATION_REQUIRED` | [21-static-semantics-corrections.md](21-static-semantics-corrections.md) · `static-semantics-report.json` |
| **`P01-05`** | **P1** | `state(0, 1)`、`derived((v) => v)`、`const k = 1; k = 2;`、`<Text>{x.value++}</Text>` 全部误判放行 | 在 `static_analyzer.mjs` 统一强制 `state(init)` 精确 1 参、`derived(() => ...)` 精确 1 零参函数、`batch(() => ...)` 精确 1 零参函数、`resource(kind, params?)` 1..2 参、`const`/不可变绑定禁重赋值（`IUI-E401`）及四类上下文副作用权限矩阵（顶层初始化/派生/渲染求值/事件事务）；新增 17 组 EBNF-实现一致性矩阵 | `P01-05` 专项 `16/16` 通过；EBNF 一致性矩阵 **`17/17`** 产生式组正反例全通过（明确划分 EBNF / Acorn / 静态语义三层职责）；合法事件回调与 `.map()` 内事件回调继续允许 | [21-static-semantics-corrections.md](21-static-semantics-corrections.md) · `grammar-conformance-report.json` |

---

## 2. 本轮新增机器可读报告清单

所有报告均内含基准提交（`bddba1a3`）、源码 SHA-256 摘要、锁定依赖版本（`node v22.16.0`、`acorn@8.14.1`、`acorn-jsx@5.3.2`、`ajv@8.17.1`、`ajv-formats@3.0.1`、`python 3.11.9`）、复现命令、UTC 时间戳、样本统计、整改前后对比、失败/跳过样本清单（均为 `0`）与未验证范围声明：

1. `scripts/intelligent-ui-reconstruction/phase-01/results/exhaustive-prefix-report.json`
2. `scripts/intelligent-ui-reconstruction/phase-01/results/assertion-field-coverage-report.json`
3. `scripts/intelligent-ui-reconstruction/phase-01/results/grammar-conformance-report.json`
4. `scripts/intelligent-ui-reconstruction/phase-01/results/static-semantics-report.json`
5. `scripts/intelligent-ui-reconstruction/phase-01/results/mutation-test-report.json`
6. `scripts/intelligent-ui-reconstruction/phase-01/results/phase01_validation_report.json`

---

## 3. 本轮未改变与明确未验证的边界

- 保留既有全部资产：**12 组复杂示例、126 条基础语料、14 步流式黄金夹具、22 项原始变异测试、16 项能力矩阵与 13 阶段路线**零删减、零降标。
- 本阶段仍严格处于 **`Phase 01` 离线语言规范与静态契约验证层（`L0/L1`）**，不宣称已具备 Phase 02 真增量 $O(\Delta n)$ 编译性能、Phase 03 QuickJS-NG 沙箱执行、Phase 04 Reconciler DOM 状态保持或 Phase 07 真实大模型生成准确率。

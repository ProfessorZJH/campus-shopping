# 12 · Phase 01 独立 Oracle 差分一致性与 95,319 前缀回归报告

测试脚本：[`run_differential_and_conformance.mjs`](../../../../scripts/intelligent-ui-reconstruction/phase-02/src/run_differential_and_conformance.mjs)、[`run_prefix_regression.mjs`](../../../../scripts/intelligent-ui-reconstruction/phase-02/src/run_prefix_regression.mjs)。
原始结果：[`differential-and-conformance-report.json`](../../../../scripts/intelligent-ui-reconstruction/phase-02/results/differential-and-conformance-report.json)、[`prefix-regression-report.json`](../../../../scripts/intelligent-ui-reconstruction/phase-02/results/prefix-regression-report.json)。

## 1. Oracle 独立性与共享依赖声明

- **完全独立的核心路径**：
  - Phase 01 离线参考识别器（`scripts/intelligent-ui-reconstruction/phase-01/src/lexer_parser.mjs` + `static_analyzer.mjs`）作为**只读离线规范 Oracle** 原封不动保留（`verify_all.py` 在运行前后校验 `docs/architecture/intelligent-ui-reconstruction/phase-01` 目录 SHA-256 摘要完全一致，零修改）。
  - Phase 02 编译器（`packages/intelligent-ui-compiler`）采用全新编写的 TypeScript 分页 UTF-8 解码器、18 模态持久化增量词法状态机、增量语义分析器与 `BlockPatchConsumer` 补丁回放器，**绝不调用 Phase 01 的任何词法、语法、静态分析或判定函数**。
- **明确列出的合法共享基础资产**：
  1. 冻结 JSON Schema 与权威数据定义（`ast.schema.json`、`component-registry.json`、`language-version.json`、`diagnostic.schema.json`）。
  2. 成熟开源底层解析器 `acorn` / `acorn-jsx`（仅用于闭合后单块 JS / 单表达式 ESTree 解析）与 `ajv`（JSON Schema 校验器）。
- **规范化对照字段**：差分对比完整覆盖最终 `Document` AST 的 `children`、14 类节点结构、诊断码与 `severity`/`category`/`recoveryAction`、精确 UTF-8 `sourceSpan`、`completionStatus`、`executionEligibility`、`identity`、`scope`、`stateDeclarations`、`derivedDeclarations`、`resourceReferences`、`commitBoundary`、`pendingTailStartByte` 与 `pendingTailKind`（无任何语义字段删减；Phase 01 Oracle 未发现规范缺陷，零 golden 修改）。

## 2. 五种分片模式全矩阵差分与补丁回放结果

对每条样本均独立执行 `whole`、`single_byte`、`utf8_char`、`seeded_random`、`syntax_boundary_cut` 五种分片，并同时验证 `BlockPatchConsumer` 回放产物与服务端快照、Phase 01 Oracle 三方一致：

| 测试资产集 | 样本规模 | 执行总轮次 | 通过率 | 关键附加指标 |
| :--- | :---: | :---: | :---: | :--- |
| 复杂语言示例（`EX01`–`EX12`） | 12 组 | `60`（12 × 5 分片） | **`60 / 60` (100%)** | `60 / 60` 消费者补丁回放深度等价 |
| 基础与流式一致性语料（`IUI-C001`–`C126`） | 126 条（含 30 流式对） | `630` + `30` 续传拼接 | **`660 / 660` (100%)** | `630 / 630` 补丁回放等价，`unconsumedNormativeAssertionFields = 0` |
| 14 步黄金流式前缀（含 UTF-8 半字符字节切分） | 14 步 | `14` | **`14 / 14` (100%)** | `STR-GOLD-01` 全步骤 `pendingTail` 与诊断精确对齐 |
| 静态语义测试 + EBNF 语法矩阵 | 51 项 + 17 组 | `68` | **`68 / 68` (100%)** | 覆盖作用域、纯度、环路、组件契约与上限 |
| Phase 01 R2 状态来源与参数副作用专项 | 47 项 | `47` | **`47 / 47` (100%)** | 覆盖句柄别名、`freshDepth`、参数敏感摘要 |

## 3. 95,319 次流式前缀穷举回归结果

| 检查项 | 实测计数 | 结果 |
| :--- | ---: | :---: |
| 穷举合法流式前缀总数 | `95,319` | **100% 覆盖** |
| 提前误报错误前缀数（`prematureErrorPrefixes`） | `0` | **PASS** |
| 未捕获异常数（`uncaughtExceptions`） | `0` | **PASS** |
| 未闭合 JS 被标记为 `ELIGIBLE` 违例数 | `0` | **PASS** |
| 内部 JS/JSX 源码泄漏至 Markdown 违例数 | `0` | **PASS** |
| 提交边界回退违例数（`commitMonotonicityViolations`） | `0` | **PASS** |
| 已预览节点身份漂移违例数（`identityStabilityViolations`） | `0` | **PASS** |
| UTF-8 多字节半字符切分安全暂扣（`IUI-I001`，零 `U+FFFD`） | `3,395 / 3,395` | **PASS** |
| 实时 `BlockPatchConsumer` 增量回放一致性抽检 | `64,673 / 64,673` | **PASS** |
| 最小边界正例 / 完整非法负例对照 | `7 / 7` 正例，`18 / 18` 负例 | **PASS** |

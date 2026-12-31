# 22 — 测试断言覆盖率审计与 38+2 项防自证变异报告（P01-03）

- **对应审查项**：`P01-03`（修复测试字段未被真正消费）及审查第 8 节（新增 16 类真实防自证变异 + `continuation` / `recovery.mode` 端到端 `verify_all.py` 变异复测）
- **机器可读报告**：
  - `scripts/intelligent-ui-reconstruction/phase-01/results/assertion-field-coverage-report.json`
  - `scripts/intelligent-ui-reconstruction/phase-01/results/mutation-test-report.json`

---

## 1. 断言字段消费覆盖率清零审计（`assertion-field-coverage-report.json`）

在基准 `bddba1a3` 上，`conformance-corpus.json` 虽通过了 Schema 校验，但校验函数存在 **4** 项规范断言字段“声明但未消费”：

- `continuation`（30 条流式样本声明，旧校验器仅分别解析 `prefix` 与 `input`，完全未校验 `prefix + continuation === input` 或以 `[prefix, continuation]` 拼接运行）；
- `expectedRecovery.mode`（126 条样本声明，旧校验器从未独立推导实际恢复模式并与之比对）；
- `finalExpectation.uiBlockCount`（26 条流式样本声明，旧校验器未检查）；
- `finalExpectation.jsBlockCount`（26 条流式样本声明，旧校验器未检查）。

### 整改后全量审计结果（`126` 条基础语料）
- **观测到字段总路径**：`48` 项
  - **规范断言字段（`normative_assertion`）**：**`39`** 项 -> 消费覆盖 **`39 / 39`（100%）**，**`unconsumedNormativeCount = 0`**！
  - **非断言元数据/输入定义字段**：`9` 项（显式归类：`id`、`category`、`input`、`streamTermination`、`resourceLimitsOverride.*`、`coverageTags`、`specVersion`、`description[informational]`）
- **核心新增真消费逻辑（Node + Python 双语言独立实现）**：
  1. **流式 `continuation` 三重验证**：校验 `prefix + continuation === input`（UTF-16 串等价）+ `Buffer.concat([utf8(prefix), utf8(continuation)]).equals(utf8(input))`（UTF-8 字节等价）+ 实际以 `[utf8(prefix), utf8(continuation)]` 两段真实字节流输入 `analyzeDocument()` 并将产出的终态 AST 与规范 AST 及 `finalExpectation` 比对；
  2. **独立恢复模式推导（`deriveActualRecoveryMode`）**：严禁读取 `caseDef.expectedRecovery.mode`，完全依据真实 AST 节点与诊断数组独立推导五种状态（`whole_document_reject` / `local_block_isolation` / `escape_raw_html` / `streaming_preview` / `none`），并由 Python 跨语言验证器用独立函数 `derive_actual_recovery_mode_py` 二次核对；
  3. **健康保留块实体核验（`getHealthyCommittedTopLevelNodes`）**：不仅检查 `committedNodeIds.length >= min`，还核实对应顶层节点真实满足 `completionStatus === "COMMITTED"`、`type !== "ErrorNode"`、`type !== "PendingNode"`、`executionEligibility !== "BLOCKED_INVALID"`；
  4. **诊断区间与归属核验**：对每条匹配诊断校验合法 UTF-8 字节区间 `[startByte, endByte]` 及块级/组件级/状态级诊断的 `affectedBlock` 非空。

---

## 2. 真正的端到端 `verify_all.py` 变异复测结果（隔离临时副本）

为彻底排除“仅单元测试通过但主验证入口静默放行”的风险，`verify_all.py` 内置 `e2e_verify_all_mutation_proof` 阶段：在系统临时目录创建隔离的变异语料副本，**真实拉起完整 `verify_all.py` 子进程**，并在 `finally` 中清理临时目录且比对正式 `conformance-corpus.json` 的前后 SHA-256 校验和：

| 端到端变异编号 | 隔离副本变异内容 | 基准 `bddba1a3` 退出码 | R1 完整 `verify_all.py` 退出码 | 实际捕获失败步骤 | 正式 Golden Fixture SHA-256 前后一致 |
| :--- | :--- | :---: | :---: | :--- | :---: |
| **`E2E-MUT-CONTINUATION`** | `IUI-C097.continuation` 篡改为 `"WRONG"` | `0` *(漏检)* | **`1`（非零失败）** | `node_reference_validator` + `python_cross_language_verifier` 双捕获 | **一致（0 污染）** |
| **`E2E-MUT-RECOVERY`** | `IUI-C001.expectedRecovery.mode` 篡改为 `"whole_document_reject"` | `0` *(漏检)* | **`1`（非零失败）** | `node_reference_validator` + `python_cross_language_verifier` 双捕获 | **一致（0 污染）** |

- 正式 `conformance-corpus.json` SHA-256 前后校验值：`80802a5a1e2ff346458f47bde73b206165915813abf8c32f9501ecf8056c28b4`（100% 字节无改动，临时目录已清空）。

---

## 3. 新增 16 类真实防自证变异明细（`MUT-23` – `MUT-38`，保留原 `MUT-01` – `MUT-22` 共 `38 / 38 KILLED`）

| 变异 ID | 审查第 8 节序号 | 原始样本 | 变异内容 | 预期捕获原因 | 实际失败位置 | 实际错误码 | 结果 |
| :--- | :---: | :--- | :--- | :--- | :--- | :---: | :---: |
| `MUT-23` | `#1` | `IUI-C097` | 篡改 `continuation` 为 `"WRONG"` | `prefix + continuation !== input` 且拼接 AST 分歧 | `verifyCaseAgainstExpectations(continuation)` | `ASSERT_CONTINUATION_MISMATCH` | **KILLED** |
| `MUT-24` | `#2` | `IUI-C097` | 删除 `continuation` 字段 | Schema 与校验器双拒绝缺失 `continuation` | `corpus-case.schema.json` + `run_node_validator.mjs` | `ASSERT_MISSING_CONTINUATION` | **KILLED** |
| `MUT-25` | `#3` | `IUI-C001` | 篡改 `expectedRecovery.mode` 为 `whole_document_reject` | 独立 `deriveActualRecoveryMode()` 返回 `none` 拒绝 | `run_node_validator.mjs::deriveActualRecoveryMode` | `ASSERT_RECOVERY_MODE` | **KILLED** |
| `MUT-26` | `#4` | `IUI-C115` | 篡改 `finalExpectation.uiBlockCount` 为 `99` | 消费校验 `finalExpectation.uiBlockCount` 拒绝 | `verifyCaseAgainstExpectations(finalExpectation)` | `ASSERT_FINAL_UI_BLOCK_COUNT` | **KILLED** |
| `MUT-27` | `#5` | `IUI-C109` | 篡改 `finalExpectation.jsBlockCount` 为 `7` | 消费校验 `finalExpectation.jsBlockCount` 拒绝 | `verifyCaseAgainstExpectations(finalExpectation)` | `ASSERT_FINAL_JS_BLOCK_COUNT` | **KILLED** |
| `MUT-28` | `#6` | `IUI-C106` | 篡改流式预览节点 `identity.nodeId` | 身份保持校验捕获预览与终态 `nodeId` 漂移 | `verifyCaseAgainstExpectations(identity)` | `ASSERT_IDENTITY_DRIFT` | **KILLED** |
| `MUT-29` | `#7` | `IUI-C123` | 将保留健康块替换为 `ErrorNode` 且伪造 `committedNodeIds` | 健康块实体校验识别非健康节点 | `getHealthyCommittedTopLevelNodes` | `ASSERT_HEALTHY_PRESERVED_NODES` | **KILLED** |
| `MUT-30` | `#8` | `IUI-C008` | 篡改 `expectedCommitBoundary.minCommittedNodes` 与 `pendingTailKind` | 提交边界双断言捕获 | `verifyCaseAgainstExpectations(commitBoundary)` | `ASSERT_COMMIT_BOUNDARY` | **KILLED** |
| `MUT-31` | `#9` | `IUI-C008` | 截断组件名 `<Ca`（流式）对照完整 `<UnknownWidget />` | 半截名暂扣 `IDENTIFIER_IN_PROGRESS` 0 错，完整非法报 `IUI-E203` | `lexer_parser.mjs::parseJsxNode` | `IUI-I003+IUI-E203` | **KILLED** |
| `MUT-32` | `#10` | `IUI-C035` | 自闭合标签截断在 `/`（`<Slider min={0} /`）对照 `/x>` | 流尾 `/` 暂扣 `PENDING_SELF_CLOSE` 0 错，`/x>` 报 `IUI-E101` | `lexer_parser.mjs::parseJsxNode` | `IUI-I003+IUI-E101` | **KILLED** |
| `MUT-33` | `#11` | `EX09` | 作用域声明截断在 `=`（`:::js scope=`）对照 `scope=bad` | 流尾 `scope=` 暂扣 `DEFERRED_INCOMPLETE` 0 错，`scope=bad` 报 `IUI-E102` | `lexer_parser.mjs::parseJsBlock` | `IUI-I004+IUI-E102` | **KILLED** |
| `MUT-34` | `#12` | `IUI-C033` | 在 `derived()` 中注入 3 层间接状态写入（`h->g->f->unit.value++`） | 调用图不动点分析拒绝间接副作用 | `static_analyzer.mjs::propagateFnGraphFixedPoint` | `IUI-E305` | **KILLED** |
| `MUT-35` | `#13` | `IUI-C035` | 将 `Slider.max={200}` 改为布尔 `max={false}` | 注册表静态类型检查判定 `STATIC_INVALID` | `static_analyzer.mjs::validatePropStaticType` | `IUI-E204` | **KILLED** |
| `MUT-36` | `#14` | `IUI-C033` | 给 `state(5.5)` 增加非法第 2 参数 `state(5.5, 1)` | 精确 1 参检查拒绝 | `static_analyzer.mjs::analyzeJsBlock` | `IUI-E304` | **KILLED** |
| `MUT-37` | `#15` | `IUI-C033` | 给 `derived()` 回调增加非法形参 `derived((v) => v)` | 零参函数契约检查拒绝 | `static_analyzer.mjs::analyzeJsBlock` | `IUI-E304` | **KILLED** |
| `MUT-38` | `#16` | `IUI-C036` | 将展示表达式 `<Text>{count.value}</Text>` 替换为 `<Text>{count.value++}</Text>` | 渲染上下文纯度检查拒绝状态写入 | `static_analyzer.mjs::walkEstree(render_expr)` | `IUI-E305` | **KILLED** |

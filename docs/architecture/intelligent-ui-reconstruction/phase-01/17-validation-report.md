# 17 — Phase 01 离线规范验证、跨语言一致性与变异测试实测报告

- **验证层级**：`L0 / L1` 离线语言规范、Schema、跨语言契约与变异自检（**0 外部 API 消耗、0 MySQL、0 Java 服务、0 模型 JS 执行、0 生产代码改动**）
- **一键离线复现命令**：`python -X utf8 scripts/intelligent-ui-reconstruction/phase-01/verify_all.py`
- **机器可读原始报告**：
  - 汇总报告：`scripts/intelligent-ui-reconstruction/phase-01/results/phase01_validation_report.json`
  - Node 参考识别器报告：`scripts/intelligent-ui-reconstruction/phase-01/results/node_validation_report.json`
  - 断言字段消费覆盖率报告（R1）：`scripts/intelligent-ui-reconstruction/phase-01/results/assertion-field-coverage-report.json`
  - 穷举流式前缀报告（R1）：`scripts/intelligent-ui-reconstruction/phase-01/results/exhaustive-prefix-report.json`
  - 静态语义专项报告（R1）：`scripts/intelligent-ui-reconstruction/phase-01/results/static-semantics-report.json`
  - 响应式来源与参数副作用专项报告（R2）：`scripts/intelligent-ui-reconstruction/phase-01/results/reactive-provenance-report.json`
  - EBNF-实现一致性矩阵报告（R1）：`scripts/intelligent-ui-reconstruction/phase-01/results/grammar-conformance-report.json`
  - Python 独立跨语言报告：`scripts/intelligent-ui-reconstruction/phase-01/results/python_cross_language_report.json`
  - 45+3 项防自证变异报告（R1/R2）：`scripts/intelligent-ui-reconstruction/phase-01/results/mutation-test-report.json`
- **执行环境与锁定依赖**：Node.js `v22.16.0`（锁定 `acorn@8.14.1`、`acorn-jsx@5.3.2`、`ajv@8.17.1`、`ajv-formats@3.0.1`，见 `scripts/intelligent-ui-reconstruction/phase-01/package-lock.json`）+ Python `3.11.9`（`jsonschema@4.23.0` `Draft202012Validator`）。

---

## 1. 全量验证结果总表

| 验证项 | 执行器 | 实测结果 | 关键量化指标 |
| :--- | :--- | :---: | :--- |
| **正式 EBNF 文法一致性** | Python 独立 EBNF 解析器 | **PASS** | `112` 条产生式，`hasDocumentRoot=true`，`0` 未定义非终结符，`0` 不可达产生式 |
| **JSON Schema Draft 2020-12 双语言校验** | Node `Ajv 2020` + Python `Draft202012Validator` | **PASS** | `4` 份 Schema + `29` 组件契约（商业字段 `0` 伪造默认值）+ `168` 份序列化 AST 全部 `0` 违规 |
| **12 组复杂语言示例** | Node 参考识别器 + Python 独立复核 | **PASS (`12/12`)** | 经 5 种 UTF-8 字节分片共 **`60/60`** 字节级等价（`0` 分片漂移） |
| **3 组流式逐前缀黄金夹具** | Node 参考识别器 | **PASS (`14/14`)** | 覆盖 JS 前置、无换行演进与 `3B` 中文 / `4B` Emoji 跨字节切分（`STR-GOLD-01..03`） |
| **126 条一致性语料（基础样本）** | Node 参考识别器 + Python 独立复核 | **PASS (`126/126`)** | `63` 合法完整 + `33` 非法完整 + `30` 流式前缀补全；完整 5 分片 **`630`** 次 + 流式前缀 5 分片 **`150`** 次 = **`780`** 次分片运行 **`0`** 漂移 |
| **语料去重与覆盖率门禁** | Python 独立校验器 | **PASS** | `0` 精确重复、`0` 结构指纹重复（`126/126` 唯一）；`34/34` 强制覆盖标签 100% 达标 |
| **UTF-8 字节偏移与硬不变量** | Node + Python 独立双验 | **PASS (`168/168`)** | `0` 字节偏移越界、`0` 行列换算误差、`0` 未闭合 JS 获 `ELIGIBLE`、`0` DOM/框架/凭证泄漏 |
| **R1 穷举合法前缀测试（P01-01）** | Node 4-Worker 穷举扫描器 | **PASS (`95,319/95,319`)** | `16,011` 示例前缀提前报错 **`425 -> 0`**；三类切分（UTF-16 / Unicode / UTF-8 原始字节）`0` 误判、`3,395/3,395` 半字符有效暂扣、`18/18` 负向对照拒绝 |
| **R1 静态语义专项（P01-02/04/05）** | Node 静态语义套件 | **PASS (`51/51`)** | 间接副作用调用图 `18/18`、注册表组件类型 `17/17`、原语参数/`const`/渲染纯度 `16/16` |
| **R2 响应式来源与参数副作用专项** | Node 来源追踪专项套件 | **PASS (`47/47`)** | **`26/26` 场景全覆盖**（`25` 负向拒绝 + `21` 合法纯计算对照 + `1` 节点区域并存验证）；句柄别名、参数传递/换序、浅拷贝共享子对象与纯展示/事件隔离全闭环 |
| **R1 EBNF-实现一致性矩阵（P01-05）** | Node + Python | **PASS (`17/17`)** | 17 组核心产生式逐项完成正反例实测，明晰 EBNF/Acorn/静态语义职责分层 |
| **R1/R2 断言字段消费覆盖率与双向布尔校验** | Node + Python 独立双验 | **PASS (`39/39`)** | `unconsumedNormativeCount = 0`；`30/30` 流式 `prefix+continuation` 拼接实测；`126/126` 独立恢复模式推导与双向 `jsExecutionForbidden`/`identityPreservedForPreviewedNodes` 双验 |
| **防自证变异测试（22 原 + 16 R1 + 7 R2）** | Node 变异套件 | **PASS (`45/45`)** | 原 22 项 + R1 16 项 + R2 7 项（句柄别名/参数传递/副本排序/浅拷贝/双向布尔）100% 捕获（`survivedCount = 0`） |
| **R1/R2 端到端 `verify_all.py` 变异复测** | 隔离临时副本子进程 | **PASS (`3/3`)** | `IUI-C097.continuation`、`IUI-C001.expectedRecovery.mode` 与 `IUI-C126.jsExecutionForbidden` 篡改均令完整 `verify_all.py` 退出码为 `1`（正式夹具 SHA-256 零变动） |
| **13 阶段能力矩阵门禁** | `verify_capability_matrix.py` | **PASS** | 16 项能力、13 个阶段、`IUI-ARCH-016` 口径及禁止 Phase 05 切流全部通过 |
| **全仓静态与 DDD 边界门禁** | `python -X utf8 scripts/verify-release.py` | **PASS** | Java/MyBatis/Python/Markdown 链接与围栏检查、DDD 七模块边界全绿 |

---

## 2. 验证研发过程中真实发现并闭环修复的 5 项缺陷（非自证铁证）

首轮运行离线验证器与独立 Python 跨语言复核时，验证体系真实捕获了 5 处具体问题（并均已彻底修复重验通过）：

1. **JSX 内原始小写 HTML 闭合标签穿透父容器（`IUI-C073`）**：首轮 `parseJsxChild` 仅跳过 `<div>` 开标签未吞并 `</div>`，导致 `</div>` 误触发外层 `<Card>` 闭合；修复为消费配对闭合标签后，`IUI-C073` 精确隔离为 `REJECTED`。
2. **Acorn 同块重复 `const` 归类为通用语法错（`IUI-C084`）**：首轮 Acorn 对 `const x = 1; const x = 2;` 抛错归为 `IUI-E401`；修复为精准识别 `Identifier '...' has already been declared` 映射为 `IUI-E302`，同时测试块内重复与文档状态遮蔽。
3. **`MUT-07` 字节偏移变异首次存活暴露弱检查**：`+5` 字节偏移因仍在父级 `</Card>` 7 字节闭标签内部而逃过纯区间包含检查；加固 Node `checkSpanInvariants` 增加原始 UTF-8 字节切片首尾符保真核验后，`+1` 字节漂移亦可立即捕获（`22/22` 全灭）。
4. **Python 独立 EBNF 解析器抓出 `SyntheticAutoClose` 注释内分号与不可达产生式**：独立重构 `language.ebnf` 后达到 `112` 条产生式、`0` 未定义、`0` 不可达。
5. **Python 独立 UTF-8 行列换算抓出 `IUI-C125` 流式 `\r|\n` 跨分片行号分歧**：精确统一了 `STREAMING` 态下尾部悬空 `\r` 暂不提前推进行号的跨语言规则（`168/168` 零误差）。

---

## 3. 22 项防自证变异测试结果明细（`mutation_test_report.json`）

| ID | 对应要求 | 变异构造 | 是否捕获 | 捕获证据摘要 |
| :--- | :---: | :--- | :---: | :--- |
| `MUT-01` | `#1` | 删除合法 `IUI-C008` 闭合标签 `</Card>` | **KILLED** | 触发 `IUI-E201` |
| `MUT-02` | `#2` | 将 `<Card>` 改为未知 `<FakeSuperCard>` | **KILLED** | 触发 `IUI-E203` |
| `MUT-03` | `#3` | 将 `title` 替换为禁用 `dangerouslySetInnerHTML` | **KILLED** | 触发 `IUI-E204` |
| `MUT-04` | `#4` | 截断 `onClick={() => count.value++}` 表达式体 | **KILLED** | 触发 `IUI-E401` |
| `MUT-05` | `#5` | 向单 UI 样本追加第二个 `<Card>` 块 | **KILLED** | `uiBlockCount mismatch` |
| `MUT-06` | `#6` | 伪造黄金预期将第 2 UI 块归入尾部 Markdown | **KILLED** | `topLevelTypes` & `uiBlockCount` 双拒绝 |
| `MUT-07` | `#7` | 将子节点 `sourceSpan.endByte` 篡改 `+5` | **KILLED** | 字节切片终结符保真拒绝 |
| `MUT-08` | `#8` | 删除必需 `const unit = state(5.5)` 声明 | **KILLED** | 触发 `IUI-E301` |
| `MUT-09` | `#9` | 将块 2 改为跨块引用块 1 私有变量 | **KILLED** | 触发 `IUI-E303` |
| `MUT-10` | `#10` | 篡改未闭合 JS 块 `executionEligibility="ELIGIBLE"` | **KILLED** | 触发硬不变量违规拦截 |
| `MUT-11` | `#11` | 伪造围栏代码样本预期 `uiBlockCount=1` | **KILLED** | `uiBlockCount mismatch` |
| `MUT-12` | `#12` | 用 UTF-16 `string.length` 替换中英文 Emoji 样本 UTF-8 字节数 | **KILLED** | `totalBytes mismatch` |
| `MUT-13` | `#13` | 将同父兄弟 `key` 改为重复值 `card-east` | **KILLED** | 触发 `IUI-E207` |
| `MUT-14` | `#14` | 将 `eval`/`fetch` 非法样本伪造为 `COMMITTED` | **KILLED** | 状态与诊断双重拒绝 |
| `MUT-15` | `#15` | 将流式自动闭合标签 `syntheticAutoClosed` 改为 `false` | **KILLED** | `hasSyntheticAutoClose mismatch` |
| `MUT-16` | `#16` | 将预期诊断码 `IUI-E203` 篡改为 `IUI-E204` | **KILLED** | `missing diagnostic IUI-E204` |
| `MUT-17` | `#17` | 删除语料使总数降至 `116 < 120` | **KILLED** | 最低语料基数门槛拒绝 |
| `MUT-18` | `#18` | 仅替换变量名和数字制造伪重复样本 | **KILLED** | 结构指纹碰撞 100% 检出 |
| `MUT-19` | `#19` | 删除 AST 必填字段 `commitBoundary` | **KILLED** | Ajv Draft 2020-12 拒绝 |
| `MUT-20` | `#20` | 将局部可恢复错误升级为整文档 `REJECTED` 且清空健康块 | **KILLED** | 状态与保留块下限双重拒绝 |
| `MUT-21` | AST 反证 | 字符串内写 `"window.fetch eval()"` | **KILLED** | 0 误判（证明非正则扫描） |
| `MUT-22` | UTF-8 反证 | `EOF_NORMAL` 末尾截断 2 字节残缺中文 | **KILLED** | 触发 `IUI-E101` + `REJECTED` |

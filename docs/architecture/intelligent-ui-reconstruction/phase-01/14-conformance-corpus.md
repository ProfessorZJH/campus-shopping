# 14 — 规范一致性测试语料库说明（126 基础样本 × 5 分片策略）

- **不可变黄金语料文件**：[fixtures/conformance-corpus.json](fixtures/conformance-corpus.json)（受 [spec/corpus-case.schema.json](spec/corpus-case.schema.json) Draft 2020-12 约束）
- **逐前缀流式黄金夹具**：[fixtures/streaming-golden-prefixes.json](fixtures/streaming-golden-prefixes.json)（3 组 14 步，含字节级 UTF-8 跨字节切分）

---

## 1. 样本分布与严格去重统计

| 统计维度 | 规范要求（第 16 节） | 实际交付与实测结果 |
| :--- | :---: | :---: |
| **基础语义样本总数** | `>= 120`（不含分片变体） | **`126`** |
| **合法完整输入（`valid_complete`）** | `>= 60` | **`63`**（`IUI-C001` – `IUI-C063`） |
| **非法完整输入（`invalid_complete`）** | `>= 30` | **`33`**（`IUI-C064` – `IUI-C096`） |
| **流式前缀与补全（`streaming_prefix`）** | `>= 30` | **`30`**（`IUI-C097` – `IUI-C126`） |
| **精确重复样本数** | `0` | **`0`**（Python 独立校验） |
| **结构指纹重复数（仅换数字/变量名伪扩充检测）** | `0` | **`0`（`126/126` 唯一结构指纹）** |
| **强制覆盖标签达标率** | `34 / 34` | **`34 / 34`（100% 覆盖）** |

---

## 2. 五种强制 UTF-8 字节分片策略（`chunkers.mjs`）

每条基础样本（含 12 组复杂示例与全部 30 条流式前缀）均在原始 UTF-8 字节流上独立运行以下 5 种分片，并严格断言最终规范化 AST、诊断数组、字节偏移与提交边界 **100% 逐字节等价**（**不计入 126 条基础样本数**）：

1. **`whole`**：完整 UTF-8 `Uint8Array` 单次输入；
2. **`single_byte`**：逐单字节（`1 byte/chunk`）输入，强制切断每一个 3 字节中文与 4 字节 Emoji 序列；
3. **`utf8_char`**：按单个 Unicode 标量码点逐字符切分；
4. **`seeded_random`**：确定性 Mulberry32 伪随机（固定种子 `seed = 20261231`）1–13 字节随机切分；
5. **`syntax_boundary_cut`**：定向切断词法边界——精确在 `:::js`、`:::`、```` ``` ````、`~~~`、`<Tag`、`</Tag>`、`/>`、`<>`、`=`、`{`、`}`、`${`、`\r|\n` 及多字节 UTF-8 首字节之后插入分片点。

---

## 3. 34 项强制语料覆盖矩阵

| 覆盖标签 | 对应代表样本 ID | 覆盖标签 | 对应代表样本 ID |
| :--- | :--- | :--- | :--- |
| `pure_markdown` | `C001`–`C006`, `C017`, `C052`, `C097`, `C098` | `markdown_inline_code` | `C005`, `C098` |
| `single_ui` | `C007`–`C009`, `C013`, `C043`–`C049`, `C057`–`C058` | `delimiter_conflict` | `C003`–`C006`, `C019`–`C021`, `C065`–`C067`, `C099`–`C100`, `C126` |
| `multi_ui` | `C010`–`C012`, `C039`–`C041`, `C115`, `C120`, `C123`, `C125` | `incomplete_js` | `C099`, `C109`–`C112`, `C121`, `C126` |
| `markdown_ui_interleaving` | `C009`–`C011`, `C014`, `C114`–`C115` | `incomplete_jsx` | `C068`–`C069`, `C100`–`C108`, `C113`, `C115`–`C120`, `C122`, `C124` |
| `js_jsx_interleaving` | `C011`, `C014`, `C016`, `C023`–`C032`, `C037`–`C038`, `C053`–`C056`, `C113` | `multi_scope` | `C037`–`C041`, `C056`, `C067`, `C083`–`C085`, `C120` |
| `zero_newline` | `C014`, `C116` | `state_init` | `C033`–`C035`, `C041`, `C059`, `C061`, `C084`, `C086` |
| `utf8_chinese` | `C001`–`C002`, `C015`, `C018`, `C124` | `derived_state` | `C026`–`C028`, `C033`, `C059`–`C060`, `C062`–`C063`, `C086`–`C088` |
| `emoji` | `C018`, `C124` | `event_callback` | `C032`, `C034`, `C036`, `C044`–`C045`, `C047`–`C048`, `C051`, `C059`, `C061`, `C081`, `C104`, `C116` |
| `utf8_cross_byte_split` | `C018`, `C124` *(+ 全量 `single_byte` & `STR-GOLD-03`)* | `unauthorized_capability` | `C076`, `C089`–`C093` |
| `crlf` | `C016`, `C017`, `C125` | `error_recovery` | `C052`, `C064`–`C066`, `C072`–`C073`, `C075`, `C079`–`C080`, `C093`, `C095`, `C121`–`C123` |
| `escape_chars` | `C006`, `C019` | `depth_limit` | `C095` |
| `template_literal` | `C020`, `C111` | `node_limit` | `C096` |
| `comments` | `C021`, `C022`, `C112`, `C118` | `same_var_isolation` | `C039`, `C040`, `C042`, `C085` |
| `jsx_nesting` | `C008`, `C013`, `C042`–`C043`, `C049`, `C070`–`C071`, `C074`, `C106`–`C107` | `dynamic_list_key` | `C042`, `C048`, `C082` |
| `attr_expression` | `C022`–`C023`, `C035`, `C046`, `C048`, `C057`–`C058`, `C077`, `C083`, `C103`, `C105` | `resource_declaration` | `C050`–`C051`, `C094`, `C119` |
| `nested_quotes` | `C019`, `C022` | `authority_boundary` | `C050`–`C051`, `C078`, `C092`, `C094` |
| `markdown_fenced_code` | `C004`, `C005`, `C097` | `complex_algorithm` | `C059` (`C01`), `C060` (`C02`), `C061` (`C03`), `C062` (`C04`), `C063` (`H03`) |

---

## 4. 离线参考识别器定位声明

Phase 01 提供的 Node.js 识别器仅用于证明规范无歧义、可机器验证与分片等价，**不构成 Phase 02 生产级 $O(\Delta n)$ 增量编译器**；全部 126 条基础语料与 14 步流式黄金前缀将作为 Phase 02 编译器的强制准出一致性测试集直接交接。

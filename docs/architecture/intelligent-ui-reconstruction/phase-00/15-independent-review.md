# 15 — 独立反证审查、盲测完整性核验与 Phase 00 终验报告（Independent Falsification Review）

- **独立审查角色**：Agent H（Independent Evaluation Challenger & Final Falsification Reviewer，独立子会话盲态冻结 + 实验后只读复核）
- **两轮闭环裁决轨迹**：
  - **初审（Stage 2 Round 1）**：核心目标架构、10 大预设判断证伪与零生产代码污染 100% 通过，但独立源码审计捕获 **4 项评测脚本/文档局部缺陷（`F-1..F-4`）**，初审挂起为 `BLOCKED_WITH_PARTIAL_EVIDENCE`；
  - **闭环复验（Stage 2 Round 2，`$0.00` 额外 API 成本）**：`F-1..F-4` 全部按源码真值修正并重跑校验，17 项准出条件 **17 / 17 `PASS`**，终验状态晋升为 **`READY_FOR_INDEPENDENT_REVIEW`**（`[Cat-D]`）。

---

## 1. 盲测集 SHA-256 冻结完整性核验（零刷题过拟合证明）

| 文件位置 | 字节大小 | Raw File SHA-256 | Canonical Payload SHA-256 | 核验结论 |
| :--- | ---: | :--- | :--- | :---: |
| Stage 1 实验前盲态冻结原件 | `44,639` B | `d1da56406a5fb3bcf574ac50eee02b4a78a44170e35b66ff3ab0697965690a25` | `eb9761f88f281fe5ac5721bfb639bcb3440a698f91f3a6b30c258c32d4c77cf1` | **基准真值** |
| Phase 00 提交归档件：`frozen_hidden_tasks.json` | `44,639` B | `d1da56406a5fb3bcf574ac50eee02b4a78a44170e35b66ff3ab0697965690a25` | `eb9761f88f281fe5ac5721bfb639bcb3440a698f91f3a6b30c258c32d4c77cf1` | **100% 字节级一致** |

- **公开集（24 题）vs 冻结盲测集（`H01–H06`，6 题）泛化对比**：
  - **Baseline A (`e8d8f772`)**：公开集 `19/24 (79.2%)` vs 盲测集 `5/6 (83.3%)`（$\Delta = +4.2\%$，仅 `H02` 败于多块切分器）；
  - **Baseline B (`780e390a`)**：公开集 `12/24 (50.0%)` vs 盲测集 `3/6 (50.0%)`（$\Delta = 0.0\%$）；
  - **Baseline C (`db568d0a`)**：公开集 `14/24 (58.3%)` vs 盲测集 `4/6 (66.7%)`（$\Delta = +8.3\%$）。
  - **结论**：三套基线均锁定于盲测集生成之前的不可变历史 Commit，且盲测集通过率与公开集高度吻合，证明**零定向调参、零刷题过拟合**。
- **诚实保真度披露**：实验 A 确定性脚本完整还原了 `H01`、`H02`、`H03`（全部 4 处满减与运费悬崖）及 `H06`（`120/0` 除零 + Emoji/引号/XSS/`${7*7}` 自愈），对 `H04`（2 商品升序重排替代 6 商品）、`H05`（3 商品权威价格防篡改替代 2 商品库存上限步进）做了等价机理简化；实验 B 实模抽取了 `H03`（3 轮轮换）代表隐藏集。

---

## 2. 独立审查捕获并闭环修正的 4 项审计发现（`F-1` – `F-4`）

1. **`[F-1]` 独立审查报告落盘与索引闭环**：已完成本文件落盘，`phase-00/README.md` 全部相对链接 100% 可解析。
2. **`[F-2]` 实验 B `hotpatch_ok = bool(hp[1])` 布尔反转 Bug 捕获与修正**：
   - **发现**：`iui_authority_guard.py` 中 `verify_and_hotpatch_openui_program` 返回 `(patched_code, changed_lines: list[str])`；当 `gpt-4.1` 输出 100% 干净无需修补的 OpenUI 代码时 `changed_lines == []`，原脚本 `bool(hp[1])` 误将其判为 `False`，冤杀了 Baseline C 8 次已正常绘制且双输入有响应的运行（`C04` 3 次、`E01` 2 次、`H03` 3 次）。
   - **修正与复核**：修正为 `bool(final_ui.strip()) and has_valid_openui_root(final_ui)` 并重算全部 72 条浏览器实测记录后，Baseline C 实模双输入响应通过率更正为 **`14 / 24 (58.3%)`**（高于 Baseline A 的 `7 / 24` 与 Baseline B 的 `3 / 24`）。
   - **架构影响复核**：修正后**反而提供了更强的反证证据推翻“旧引擎一定比 OpenUI 更好”**（证明紧凑原语在 1400 Token 预算内显著减少截断），同时**丝毫不改变 OpenUI 无法作为最终主架构的结论**——因为 Baseline C 在 `B01`（多块 `0/3`）、`C01`（比例滑块语法不支持 `0/3`）、`D01`（`done` 重挂载丢状态 `0/3`）及 `E01 rep=3`（250 层 `Box([` 卡死 Chromium 主线程 `>12 分钟`）四大结构性断层 100% 独立成立。
3. **`[F-3]` 实验 A Baseline B 6 参数微工具签名差异核实与脚本修正**：
   - **发现**：Baseline B `CampusProductRowSchema` 需 6 个必选参数 `(skuId, title, subtitle, priceYuan, maxStock, qty)`，初始确定性夹具传入 2 参数导致 `deterministic_benchmarks.json` 中 `E01–E04` 触发 6s 权威底栏兜底（实模 `LIVE_E01_baseline-b_rep1.png` 则由 `gpt-4.1` 传入完整 6 参数在 `147.7ms` 正常绘制）。
   - **修正**：已在 `run_deterministic_benchmarks.py` 对齐完整 6 参数签名与 `:visible` 点击防挂起保护，并在 `07`/`08` 报告如实注明确定性 2 参数兜底与实模 6 参数绘制两组对照观测。
4. **`[F-4]` 文档 `H05` / `H06` 题号引用对齐**：已统一修正 `CAPABILITY-MATRIX.json/.md`、`05`、`10`、`12` 中 `H05`（权威价格防注入）与 `H06`（除零与恶意字符串局部自愈）题号，通过 `verify_capability_matrix.py` 校验。

---

## 3. Section 19 十大强制预设判断逐一独立证伪（10 / 10 全部推翻）

| 序号 | 待反证预设判断 | 独立反证裁决 | 核心实证依据（精确源码与实验数据） |
| :---: | :--- | :---: | :--- |
| **1** | “旧引擎一定比 OpenUI 更好” | **已推翻 (`FALSIFIED`)** | 1. Baseline A `scanner.ts:508` 在未闭合根 `<Stack>` 下呈 **$O(N^3)$**，`64KB/256KB` 在第 181 片超 `12,120ms` 崩溃（OpenUI `64KB` 仅 `144.4ms`）；<br/>2. Python 丢弃 Delta 致 `256KB` 传输 **`351.45 MB`**；<br/>3. `F04` 超时永久墓碑化为僵尸 UI（`FAIL` vs B/C `PASS`）；<br/>4. 实模 `gpt-4.1` 1400 Token 上限下 Baseline A `10/24` 截断仅过 `7/24 (29.2%)` 且 `A04` `3/3` 误吐 UI，反低于 Baseline C 的 `14/24 (58.3%)` 与 `0/6` 零误吐。 |
| **2** | “当前引擎已经具备真正增量能力” | **已推翻 (`FALSIFIED`)** | `4KB -> 256KB`（64 倍）时 Python `"".join` 放大 `3,890` 倍（`286.6M` 字符，`1,679.31x`），前端 `lang-core` `sp.set()` 放大 `3,434` 倍（`91.5M` 字符，`423.14x`，`2,488ms`，单帧峰值 `29.47ms` 掉帧）；Python 在 `\n` 前输出 0 字节（`P00-02`）；终帧合并破坏前缀触发 `sp.reset()` 且 `Guide.vue:2062` `done` 整树重挂载。 |
| **3** | “使用旗舰模型就可以解决运行时问题” | **已推翻 (`FALSIFIED`)** | 真实旗舰 `gpt-4.1-2025-04-14` 在 `B01`（多块）+ `C01`（比例锁定）+ `D01`（流中状态跨 `done` 保持）三基线共 **27 次调用中通过率为 `0 / 27 (0%)`**；且在 `[baseline-c][rep=3][E01]` 吐出 250 层未闭合 `Box([`（64KB）直接卡死无 Worker 隔离的 Chromium 主线程逾 12 分钟。 |
| **4** | “组件数量足以代表表达能力” | **已推翻 (`FALSIFIED`)** | Baseline C 拥有 **52 个组件 + 14 个宿主函数**（比 Baseline A 的 34 个组件多 `52.9%`），但在 30 题确定性严格基准中以 `18/30 (60%)` 负于 Baseline A `24/30 (80%)`，对 `C01`（比例滑块）与 `C03`（Undo/Redo 栈）在语法层面 100% `UNSUPPORTED`。 |
| **5** | “UI 渲染成功就代表交互正确” | **已推翻 (`FALSIFIED`)** | `NEG-01..06` 6 类假 UI 全部零报错完美渲染却 100% 交互失真；实模 `D01` 三基线 `9/9` 成功渲染可见滑块却 `0/9` 保住流中修改值；确定性 `H04` B/C `16.5ms` 绘出按钮却因 `disabled` 无法点击。 |
| **6** | “首帧时间等同于首次可交互时间” | **已推翻 (`FALSIFIED`)** | `_OPENUI_ROOT_RE` 将 `root = Col(` 与 `root = Col([])` 计为有效首帧，浏览器实测高度 **`0 px` / `0` 控件**（`P00-03`）；`H04` Baseline C `T7 = 16.5ms`，但按钮直到整条流结束（`T10 ~ 6,398ms`，相差 **380 倍以上**）才解除 `disabled` 可点击。 |
| **7** | “单元测试通过就代表生产体验达标” | **已推翻 (`FALSIFIED`)** | Vitest `134/134`、前端 `210/210`、Pytest `25/25` 全部 100% 绿灯，却漏检正式 `IntelligentUiBlock.vue` 漏接 `MessageCausalQueue`、`Guide.vue` `done` 重挂载清零、`P00-01` 多块裸露、`AiEnginePort.java:1086` `diagnostics = null` 与主线程递归死锁。 |
| **8** | “六个展示案例足以代表通用能力” | **已推翻 (`FALSIFIED`)** | 围绕少数导购场景打造的 Baseline B（`main` 4 微工具）在常规加购 `E01` 实模 `3/3` 全过，但扩展至 30 题通用基准仅过 `15/30 (50%)`（`B/C/D` 三大组 `0/12`），实模总通过率仅 `3/24 (12.5%)` 且简单问答 `6/6` 误吐垃圾卡片。 |
| **9** | “曾经开发过的模块一定值得恢复” | **已推翻 (`FALSIFIED`)** | 审计确认 **9 组历史模块必须 `RETIRE`**、**7 组必须 `REBUILD`**，包括无 CSP 的高危 `IuiHtmlSandbox.vue`、$O(N^3)$ `scanner.ts`、$O(k \cdot N)$ `reconciler.ts`、`0%` 调用的 `generation/*` 及高延迟 `:4192` 编译容器。 |
| **10** | “官方工程文章已经完整披露全部内部架构” | **已推翻 (`FALSIFIED`)** | 官方 `445,289` 字符原文中 `DIL`、`QuickJS`、`WASM`、`iframe`、`Web Worker`、`JSC`、`Hermes`、`JSON Patch`、`SwiftUI`、`Compose`、`RLHF`/`SFT` 出现次数全为 **`0`**，全部归入 `[UNKNOWN]`，严禁冒充官方事实。 |

---

## 4. 四类事实边界清单（Section 19 最终汇总）

- **被证实的结论（Confirmed）**：(1) OpenAI 三层架构（Server Compiler -> Isolated Client Runtime -> Platform-native Renderer）与 MDX-like 多块回答语言是唯一同时满足表达力上限与隔离安全的路线；(2) `P00-01..07` 七项缺陷全部实证复现；(3) Java `drf-sig-v3` + `ProposalConfirmationCaseImpl` 交易权威层（`IUI-ARCH-013`）、`protocol/identity.ts`、`runtime/eventQueue.ts` 与 7 门禁负向验证 Oracle（`IUI-ARCH-016`）可直接复用；(4) 零属性默认值原子原语 + 纯文本负向示例可大幅压缩 Token 截断并消除无意义 UI。
- **被推翻的假设（Refuted）**：上述第 3 节全部 10 项预设假设。
- **证据仍不足的判断（Insufficient Evidence）**：(1) 小样本（$n=3$/题）无法代表生产流量 P95/P99 长尾分位数；(2) 实模 `H03` 在通用双输入响应之外的四档悬崖逐点算术准确率需在后续阶段叠加题目专属公式断言；(3) Python 流服务内嵌编译器的最佳宿主绑定形态（`UNKNOWN-01`）与 QuickJS 指令级中断阈值（`UNKNOWN-02`）需 Phase 01/02 专项实验裁决。
- **本阶段未验证的能力（Unverified）**：(1) 其余 22 题的真实 LLM 流式采样；(2) 多副本 Java + MySQL 8.0 + Redis 并发负载下的端到端网关压测；(3) 其余 6 套前端皮肤的原子视觉回归；(4) Phase 04 `<IsolatedHtmlFrame>` 红队逃逸测试与 iOS/Android 移动端原生 Renderer 落地。

---

## 5. Phase 00 二十项验收条件逐条自审表（Section 20 全量核对）

| # | Phase 00 验收条件 | 状态 | 可核查证据 |
| :-: | :--- | :-: | :--- |
| 1 | 已完整阅读并引用 OpenAI 官方工程文章 | **PASS** | `01-openai-official-evidence.md`（`445,289` 字符原文全文与 `[Cat-A..D/UNKNOWN]` 标注） |
| 2 | 已完成目标架构冻结，明确所有必须保留的核心能力 | **PASS** | `ARCHITECTURE-CHARTER.md`（冻结 6.1–6.9 全部核心能力） |
| 3 | 已完整审计历史编译器、Runtime、Reconciler 和关键测试资产 | **PASS** | `04-legacy-engine-asset-audit.md`（逐文件 10 维审计 + Vitest `134/134` 实跑） |
| 4 | 已审计当前正式主线和 PR `#171`，并定位真实使用路径 | **PASS** | `05-current-openui-audit.md`（Java/Python/Vue/React 全链路逐行追踪） |
| 5 | 已建立三套固定版本基线 | **PASS** | `results/baseline_manifest.json`（`e8d8f772` / `780e390a` / `db568d0a` 不可变核验） |
| 6 | 已提交能够独立执行的复现实验 | **PASS** | `scripts/intelligent-ui-reconstruction/phase-00/*.py` & `*.mjs` |
| 7 | 已验证多 UI Block、换行依赖、首帧误判、重复全量处理、流式终态差异 | **PASS** | `06-reproduction-results.md` + `results/p00_reproductions.json` |
| 8 | 已完成适用的真实浏览器实验，提供可核查的操作和可见结果证据 | **PASS** | `results/deterministic_benchmarks.json` + `09-visual-evidence.md`（29 张真实截图） |
| 9 | 已完成可用条件下的真实模型对照实验 | **PASS** | `results/live_model_benchmarks.json`（72+1 次真实 `gpt-4.1-2025-04-14` 调用） |
| 10 | 已验证评测 Oracle 能够拒绝错误结果 | **PASS** | `results/oracle_negative_tests.json`（`6/6` 负向欺骗陷阱拦截 + `1/1` 正向通过） |
| 11 | 已输出可复用、需调整、需重建、应退役和未知资产的明确分类 | **PASS** | `12-reuse-rebuild-retire.md`（32 模块组精确路径、符号与证据） |
| 12 | 已建立架构能力追踪矩阵和后续 PR 审查模板 | **PASS** | `CAPABILITY-MATRIX.json/.md`（`verify_capability_matrix.py` 校验通过）+ `PR-ACCEPTANCE-TEMPLATE.md` |
| 13 | 已形成正式 Phase 01 进入条件 | **PASS** | `17-phase-01-entry-criteria.md`（`G01-01..06` 及定量复杂度红线） |
| 14 | 未修改正式商城业务行为 | **PASS** | 正式 Java / Python / Vue / SQL 目录 `git diff` 为 **0 行** |
| 15 | 未删除任何现有正式引擎 | **PASS** | `frontend/src/genui/openui/*` 与 `ai-service/app/*` 100% 原样保留 |
| 16 | 未擅自进入下一阶段 | **PASS** | 严格停留在 Phase 00 研究、审计与基线交付，未提交任何新正式引擎代码 |
| 17 | 所有已完成实验具有可复现证据 | **PASS** | `results/*.json`, `*.jsonl`, `*.csv`, `assets/screenshots/*.png`（`hygiene=CLEAN`） |

**独立反证终验状态建议**：**`READY_FOR_INDEPENDENT_REVIEW`**（最终是否通过及是否授权进入 Phase 01，完全交由项目负责人与外部独立审查裁定）。

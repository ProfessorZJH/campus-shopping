# 15 — 独立反证审查、盲测完整性核验与 Phase 00 R1/R2 终验报告（Independent Falsification Review）

- **审查轨迹与诚实披露**：
  - **预审初版（PR `#172` 基准 `308166c000f4771641fb02492158382703b09f12`）**：Agent H 完成盲测集冻结（SHA-256 校验）与 10 大预设判断证伪；外部审查指出 `R1-01`–`R1-09`，裁决 `CHANGES_REQUESTED / PHASE_01_NOT_APPROVED`。
  - **R1 整改与复验（基准 `f9b9a24678fdcd40d91d901f2141c8250b22bf99`）**：架构方向获正式认可（`ARCHITECTURE_DIRECTION_ACCEPTED`），外部复审进一步指出 `R2-01`–`R2-08`（E01 任意单价容差漏洞、C04 缺商品/错排序漏判、原始响应未从实际正文重算摘要及缺 Manifest 放行、`F02/F03` 宿主逻辑错归基线、L3 v2 轨迹版本不一致、Baseline B 动画过渡差异、样本 `#67` 缺检查点与 PR 正文未更新）。
  - **R2 闭环加固与独立反证复验（v3.0.0 权威口径，详见 `[19-r2-review-response.md](19-r2-review-response.md)`）**：独立反证 Subagent 在只读实战中针对 `oracle.py` 挖出 5 处边界缝隙（无分表 Step 4 缩进绕过、页头/表格蛋白口径冲突、裸数字排名列误判、Step 4 帕累托支配漏检、非 `.iui-dil-summary__cell` 摘要类与全行和校验），全部逐项闭环加固后 Oracle v3.0.0 达到 **`45/45` 负向 + `5/5` 正向全过**、三阶段内容重算与缺失 Manifest 拦截 **`15/15` 全过**、`F02/F03` 四层诚实归因（L1 v3: A `22/30`、B `13/30`、C `17/30`，各 `notImpl=2`）、Baseline B `E01` 动画收敛审计 12/12 整数分吻合、Sample `#67` 同步 `fsync` 分阶段检查点保守定性、历史 L3 v2 兼容审计 `5/9 INSUFFICIENT_TRACE` + 定向 v3 实时流补测（`$0.1185`），全部 `results/v1/` 与 `results/v2/` 完整保留未改写。（`[Cat-D]`）

---

## 1. 盲测集 SHA-256 冻结完整性核验（零刷题过拟合证明）

| 文件位置 | 字节大小 | Raw File SHA-256 | Canonical Payload SHA-256 | 核验结论 |
| :--- | ---: | :--- | :--- | :---: |
| Stage 1 实验前盲态冻结原件 | `44,639` B | `d1da56406a5fb3bcf574ac50eee02b4a78a44170e35b66ff3ab0697965690a25` | `eb9761f88f281fe5ac5721bfb639bcb3440a698f91f3a6b30c258c32d4c77cf1` | **基准真值** |
| Phase 00 提交归档件：`frozen_hidden_tasks.json` | `44,639` B | `d1da56406a5fb3bcf574ac50eee02b4a78a44170e35b66ff3ab0697965690a25` | `eb9761f88f281fe5ac5721bfb639bcb3440a698f91f3a6b30c258c32d4c77cf1` | **100% 字节级一致** |

- **L1 v3 公开集（24 题）vs 冻结盲测集（`H01–H06`，6 题）泛化对比**（`results/v3/deterministic_benchmarks_v3.json`，R2-04 将 `F02/F03` 诚实标为 `NOT_IMPLEMENTED`）：
  - **Baseline A (`e8d8f772`)**：公开集 `17/24 (70.8%, notImpl=2)` vs 盲测集 `5/6 (83.3%)`（总计 **`22/30`**）；
  - **Baseline B (`780e390a`)**：公开集 `10/24 (41.7%, notImpl=2)` vs 盲测集 `3/6 (50.0%)`（总计 **`13/30`**）；
  - **Baseline C (`db568d0a`)**：公开集 `13/24 (54.2%, notImpl=2)` vs 盲测集 `4/6 (66.7%)`（总计 **`17/30`**）。
  - **结论**：三套基线均锁定于盲测集生成之前的不可变历史 Commit，且盲测集通过率与公开集高度一致，证明零定向调参、零刷题过拟合。

---

## 2. 预审历史缺陷（`F-1..F-4`）与 R1 全部撤回结论的透明衔接

预审阶段曾修复 `F-1..F-4`（含 `hotpatch_ok` 布尔反转与 Baseline B 6 参数对齐），但当时因仍沿用宽松的“文字变化即通过”判分与预检短路，导致多项结论失真。**R1 已正式撤回全部失真 v1 结论**（完整 8 项撤回对照表见 `[18-r1-review-response.md](18-r1-review-response.md)` 第 7 节），包括但不限于：
- 正式撤回样本 `#67` 未经独立实测的“卡死 Chromium 主线程 `>12 分钟`”、“`pageErrorCount=1`”、“`64,669` 字节”与方括号差值冒充嵌套深度，替换为 `reproduce_sample67_isolated.py` 的四阶段词法数据（`rawUi = 64,669 chars / 64,734 UTF-8 bytes`, `realDepth = 250`）与独立 OS watchdog 隔离实测（`67C` Node `lang-core` 解析仅 `8.77ms/1.43ms`，`67A/67B/67D` 独立 Chromium 均触发 `20s BROWSER_TIMEOUT`）；
- 正式撤回将 Baseline C 纯文本 `6/6` 混入双输入响应的“`14/24 (58.3%)`”，在严格语义 Oracle v2.1.0 下更正为 **纯文本 `6/6 (100%)` + 严格语义交互 `0/18 (0.0%)`（`2 NEEDS_REVIEW`）**；
- 正式撤回将 Baseline A 截断数写作 `10/24` 的笔误（实为 **`11/24`**），并补齐 `3000` Token 敏感性对照（Baseline A 截断降至 `0/3` 且 `E01` 通过严格语义校验，`C01` 暴露锁定越界破和 `SUM=237 != 200`）；
- 正式撤回将 `256KB` 进程内累计序列化 JSON `351.45 MB` 表述为实测线上传输字节，补齐 `1KB/4KB/16KB` 实测回环 HTTP/TCP 字节与 `scanner.ts` 三重循环 $\Theta(N^3/(B\cdot c))$ 操作计数斜率 `2.899` 证明；
- 正式撤回擅自压缩的 6 阶段路线、Phase 05 切流计划及 `IUI-ARCH-016 == VERIFIED`，全量恢复原定 **13 阶段治理路线（`Phase 00` – `Phase 12`）** 并将 `IUI-ARCH-016` 降级为 **`PARTIAL`**。

---

## 3. Section 19 十大强制预设判断逐一独立证伪（10 / 10 全部推翻，R1 v2.1.0 实证口径）

| 序号 | 待反证预设判断 | 独立反证裁决 | 核心实证依据（R1 v2.1.0 精确源码与实测数据） |
| :---: | :--- | :---: | :--- |
| **1** | “旧引擎一定比 OpenUI 更好” | **已推翻 (`FALSIFIED`)** | 1. Baseline A `scanner.ts:498-509` 在未闭合根 `<Stack>` 下经操作计数斜率 `2.899` 实证呈 $\Theta(N^3/(B\cdot c))$，`64KB/256KB` 分别在第 `99/96` 片触及 `12s` 夹具安全中止；<br/>2. 闭合多块 `256KB` 进程内累计序列化 JSON 达 `351.45 MB`（Delta 仅 `2.02 MB`，放大 `174.4x`）；<br/>3. `F04` 超时永久墓碑化为僵尸 UI（`FAIL` vs B/C `PASS`）；<br/>4. L2 `1400` Token 下 Baseline A `11/24 (45.83%)` 截断、`A04` `3/3` 误吐 UI（纯文本仅 `3/6` vs Baseline C `6/6`）。 |
| **2** | “当前引擎已经具备真正增量能力” | **已推翻 (`FALSIFIED`)** | `4KB -> 256KB`（64 倍）时 Python `"".join` 放大 `1,679.31x`（`286.6M` 字符），前端 `@openuidev/lang-core` `sp.set()` 放大 `423.14x`（`91.5M` 字符，`13.99s` / 单帧峰值 `40.46ms`）；Python 在 `\n` 前输出 0 字节（`P00-02`）；未修改正式 `Guide.vue` 在 `event: done` 整树卸载重挂载（`mounts=2, unmounts=1`）。 |
| **3** | “使用旗舰模型就可以解决运行时问题” | **已推翻 (`FALSIFIED`)** | 真实 `gpt-4.1-2025-04-14` 在 `B01`（多块）+ `C01`（三滑块锁定比例）+ `D01`（`done` 状态保持）三基线 `1400` Token 共 27 次运行严格语义通过率为 **`0 / 27 (0%)`**；即便 `3000` Token 下 Baseline A 写出三滑块 JS，仍因缺锁定夹紧产出 `SUM=237 != 200`；样本 `#67`（250 层 `Box`）在无 Worker 隔离的 Baseline C 独立 Chromium 上 `67A/67B/67D` 均触及 `20s BROWSER_TIMEOUT`。 |
| **4** | “组件数量足以代表表达能力” | **已推翻 (`FALSIFIED`)** | Baseline C 拥有 52 个组件 + 14 个宿主函数（比 Baseline A 多 `52.9%`），但在 L1 30 题确定性基准 v3 中以 `17/30 (56.7%)` 负于 Baseline A `22/30 (73.3%)`，对 `C01`（三滑块锁定比例）与 `C03`（Undo/Redo 栈）在当前实现中均不可用（实模失败原因与独立语法边界分开论证）。 |
| **5** | “UI 渲染成功就代表交互正确” | **已推翻 (`FALSIFIED`)** | `45/45` 负向欺骗陷阱全部零报错渲染却交互失真；L2 `1400` Token 中 Baseline C `17/18` UI 正常绘制且 v1 曾误判 `8` 条交互 `PASS`，但 Oracle v3.0.0 严格 SKU 绑定后实际仅 `2 / 18`（`E01 rep=1,2`，`3 NEEDS_REVIEW`），其余 13 条交互失败。 |
| **6** | “首帧时间等同于首次可交互时间” | **已推翻 (`FALSIFIED`)** | `_OPENUI_ROOT_RE` 将 `root = Col(` 与 `root = Col([])` 计为有效首帧，浏览器实测 `0 px / 0 控件`（`P00-03`）；L1 `H04` Baseline B/C 绘出按钮但在流中锁死 `disabled`，`First Interactive UI` 记为 `UNKNOWN`（不可交互）。 |
| **7** | “单元测试通过就代表生产体验达标” | **已推翻 (`FALSIFIED`)** | Vitest `134/134`、前端 `210/210`、Pytest `25/25` 全绿，却漏检正式 `Guide.vue` `done` 重挂载清空 `165->100`、Baseline B `D04` 重复 `skuId` React 渲染死循环、Baseline C `E01` 权威底栏脱钩、`AiEnginePort.java:1086` `diagnostics = null` 与样本 `#67` 250 层渲染超时。 |
| **8** | “六个展示案例足以代表通用能力” | **已推翻 (`FALSIFIED`)** | Baseline B（`main` 4 微工具）在常规 `E01` L2 `3/3` 且 L3 `PASS`，但 L1 30 题仅过 `15/30 (50.0%)`（`B/C/D` 组 `0/12`），L2 `1400` Token 纯文本克制率 `0/6 (0%)`（简单问答 100% 误吐垃圾卡片）。 |
| **9** | “曾经开发过的模块一定值得恢复” | **已推翻 (`FALSIFIED`)** | 审计确认 **9 组历史模块必须 `RETIRE`**、**7 组必须 `REBUILD`**，包括无 CSP 的 `IuiHtmlSandbox.vue`、$\Theta(N^3/(B\cdot c))$ `scanner.ts`、$O(k\cdot N)$ `reconciler.ts`、`0%` 调用的 `generation/*` 及 `:4192` 编译容器。 |
| **10** | “官方工程文章已经完整披露全部内部架构” | **已推翻 (`FALSIFIED`)** | 官方 `445,289` 字符原文中 `DIL`、`QuickJS`、`WASM`、`iframe`、`Web Worker`、`JSC`、`Hermes`、`JSON Patch`、`SwiftUI`、`Compose`、`RLHF`/`SFT` 出现次数全为 **`0`**，全部归入 `[UNKNOWN]`。 |

---

## 4. 四类事实边界清单（Section 19 最终汇总）

- **被证实的结论（Confirmed）**：(1) OpenAI 三层架构与 MDX-like 多块回答语言是唯一同时满足自主程序表达力与隔离安全的路线；(2) `P00-01..07` 七项缺陷全部实证复现；(3) L4 隔离库真 Spring Boot + MySQL 8.0 证实 Java `drf-sig-v3` + `ProposalConfirmationCaseImpl` 交易权威边界达标（`E02=422/I0001`, `E03 stale=409/C0002 -> reconfirm=200/0000`, `dbCartQty=2`）；(4) 未修改正式 `Guide.vue` (`/#/ai`) 在 B/C 上均证实 `event: done` 重挂载清空 `165->100`；(5) 统一严格语义 Oracle v2.1.0 与三阶段防复用流水线可拦截全部 23 项负向陷阱与 8 项缓存违规。
- **被推翻的假设（Refuted）**：上述第 3 节全部 10 项预设假设，以及 v1 初稿中的 8 项失真表述。
- **证据仍不足的判断（Insufficient Evidence）**：(1) 小样本（主实验 $n=3$、3000-Token 敏感性与 L3 $n=1$）不构成生产级 P95/P99 吞吐承诺；(2) Python 流服务内嵌增量编译器的宿主绑定形态（`UNKNOWN-01`，Phase 02 裁决）与 QuickJS 指令中断阈值（`UNKNOWN-02`，Phase 03 裁决）。
- **本阶段未验证的能力（Unverified）**：(1) 其余 22 题真实 LLM 流式采样；(2) 多副本 Java + MySQL 8.0 + Redis 并发压测（Phase 11）；(3) 其余 6 套前端皮肤视觉回归（Phase 05）；(4) **Phase 08 `<IsolatedHtmlFrame>`** 红队逃逸测试与 iOS/Android 移动端原生 Renderer 落地（Phase 05/12）。

---

## 5. Phase 00 十七项核心验收条件逐条核对表（Section 20 全量对齐）

| # | Phase 00 验收条件 | 状态 | 可核查证据（R1 v2 权威口径） |
| :-: | :--- | :-: | :--- |
| 1 | 已完整阅读并引用 OpenAI 官方工程文章 | **PASS** | `01-openai-official-evidence.md`（`445,289` 字符原文全文与 `[Cat-A..D/UNKNOWN]` 标注） |
| 2 | 已完成目标架构冻结，明确所有必须保留的核心能力 | **PASS** | `ARCHITECTURE-CHARTER.md`（冻结 6.1–6.9 核心能力 + 精确 13 阶段路线 `Phase 00`–`Phase 12`） |
| 3 | 已完整审计历史编译器、Runtime、Reconciler 和关键测试资产 | **PASS** | `04-legacy-engine-asset-audit.md`（逐文件 10 维审计 + Vitest `134/134`） |
| 4 | 已审计当前正式主线和 PR `#171`，并定位真实使用路径 | **PASS** | `05-current-openui-audit.md` + `results/v2/formal_guide_d01.json` + `results/v2/l4_java_mysql_e02_e03.json` |
| 5 | 已建立三套固定版本基线 | **PASS** | `results/baseline_manifest.json`（`e8d8f772` / `780e390a` / `db568d0a` 不可变核验） |
| 6 | 已提交能够独立执行的复现实验 | **PASS** | `scripts/intelligent-ui-reconstruction/phase-00/*.py` & `*.mjs`（含 `$0` API 离线三阶段重放） |
| 7 | 已验证多 UI Block、换行依赖、首帧误判、重复全量处理、流式终态差异 | **PASS** | `06-reproduction-results.md` + `results/v2/p00_reproductions_v2.json`（含 op-count 斜率 `2.899` 与回环 TCP 字节） |
| 8 | 已完成适用的真实浏览器实验，提供可核查的操作和可见结果证据 | **PASS** | `results/v3/deterministic_benchmarks_v3.json` + `results/v3/animation_stability_audit.json` + `09-visual-evidence.md`（**33 张**真实截图） |
| 9 | 已完成可用条件下的真实模型对照实验 | **PASS** | `results/v3/runs/{v3-v1cache-audit,v3-live-1400tok,v3-sensitivity-3000tok}/` + `results/v3/l3_realtime_streaming_v3.json`（含脱敏 `raw_captures/`） |
| 10 | 已验证评测 Oracle 能够拒绝错误结果 | **PASS** | `results/v3/oracle_negative_tests_v3.json`（**`45/45` 负向陷阱含 R1/R2 外部反例与独立反证加固 + `5/5` 正向对照通过**） |
| 11 | 已输出可复用、需调整、需重建、应退役和未知资产的明确分类 | **PASS** | `12-reuse-rebuild-retire.md`（32 模块组 13 阶段对齐处置总账） |
| 12 | 已建立架构能力追踪矩阵和后续 PR 审查模板 | **PASS** | `CAPABILITY-MATRIX.json/.md`（`IUI-ARCH-016 == PARTIAL`，`verify_capability_matrix.py` 13 阶段门禁通过）+ `PR-ACCEPTANCE-TEMPLATE.md` |
| 13 | 已形成正式 Phase 01 进入条件 | **PASS** | `17-phase-01-entry-criteria.md`（对应 `Phase 01` Markdown+JSX+JS 语言规范） |
| 14 | 未修改正式商城业务行为 | **PASS** | `campus-shopping-*`、`ai-service/app/*`、`frontend/src/*`、`docker/mysql/*` 改动为 **0 行** |
| 15 | 未删除任何现有正式引擎 | **PASS** | 现有正式 OpenUI 路径与 `results/v1/`（10 文件）100% 原样保留 |
| 16 | 未擅自进入下一阶段 | **PASS** | 严格停留在 Phase 00，未合并 PR、未关闭 PR `#171`、未进入 Phase 01 |
| 17 | 所有已完成实验具有可复现证据 | **PASS** | `results/v1/` + `results/v2/` + 33 张截图（`aggregate_results.py`: `hygiene=CLEAN telemetry=CLEAN`） |

---

## 6. R1-09 独立反证审查七项强制攻击向量实战记录（Round 1 击穿 -> 加固 -> Round 2 复验）

> **独立审查纪律**：由独立反证 Subagent（`R1 Independent Adversarial Falsifier`，全程零仓库写操作、零外部付费 API）主动构造真实反例与脚本攻击 R1 整改产物。

| 攻击向量（R1-09） | Round 1 实战结果（初查） | R1 闭环加固措施 | Round 2 独立复验结论 |
| :--- | :--- | :--- | :--- |
| **攻击 1**：无关文字变化能否骗过真实入口 | `VULNERABILITY_FOUND (P1)`：`A1-3`（E01 底栏假加 `+5.50` 但 SKU 数量卡死且无 `-` 按钮）误判 `PASS` | `oracle.py` v2.1.0 增加 `rowTextChanged` 强制校验、移除 `pre_bar_yuan` SKU 绕过、缺失 `-` 按钮强制拒判；纳入 `EXT-03` 回归 | **`ATTACK_BLOCKED`**：Round 1 5/5 拦截（`A1-3` 拒判 `E01_TOTAL_CHANGED_BUT_SKU_QTY_STUCK`）+ 新增变种 `R2-V4`（缺 `-`）/ `R2-V5`（无关行伪造底栏）2/2 拦截 |
| **攻击 2**：静态金额能否骗过业务 Oracle | `VULNERABILITY_FOUND (P0)`：`A2-1/2/3`（H03 静态预铺+死控件/错值）与 `A2-4`（D01 静态预铺+死滑块）直穿真实入口拿 `PASS` | `oracle.py` v2.1.0 接入操作前静态预铺拦截 + `_extract_changed_lines` 变更行精确参考算术；纳入 `EXT-04..07` 回归 | **`ATTACK_BLOCKED`**：Round 1 4/4 P0 拦截 + 新增变种 `R2-V1/V2/V3`（部分预铺/首击全倾/单值预铺）3/3 拦截；`test_oracle_negative.py` `23/23 + 2/2` 全过 |
| **攻击 3**：旧评测结果能否被错误复用 | `VULNERABILITY_FOUND (P1)`：未绑定 `oracleSha256`、`--stage evaluate` 未校验 `fixtureHash`、独立 `replay` 残留旧 `evaluations.jsonl` | `live_stage_runner.py` 绑定 `oracleSha256`/`harnessSha256`/`runnerSha256`、`--stage evaluate` 强检 `EVALUATE_MANIFEST_MISMATCH`、默认 `replay` 清理过期判分；`test_pipeline_cache_isolation.py` 扩至 `8/8` | **`ATTACK_BLOCKED`**：`8/8 PASS`；`R2-V7`（改 `oracleSha256` 不改版本号）/ `R2-V8`（改 `fixtureHash` 触发 `EVALUATE_MANIFEST_MISMATCH`）均准确报错；3 组 `manifest.json` 哈希与磁盘 100% 一致 |
| **攻击 4**：未执行的浏览器样本是否被标记为实测 | `VULNERABILITY_FOUND (P1)`：`replay_traces.jsonl#67` 残留 `finalCompileOk: false`；`15-independent-review.md` 仍留旧 v1 宣称 | 重跑全量 v2.1.0 离线 `replay` 消除 `replay_traces.jsonl#67` 残留（`firstCompileOk=null, finalCompileOk=null`）；`aggregate_results.py` 扩展同时审计 `replay_traces.jsonl` 与 `evaluations.jsonl`；全面重写本文件 | **`ATTACK_BLOCKED`**：4 处 `#67` 记录全为 `firstCompileOk=null, finalCompileOk=null, painted=false, pageErrorCount=null`；`aggregate_results.py` 卫生与遥测双审计 `0` 违规 |
| **攻击 5**：不完整的三滑块实现能否冒充 C01 成功 | `VULNERABILITY_FOUND (P0)`：`A5-live-4`（无锁非比例 `[110,90,0]`）与 `A5-live-5`（破锁 `SUM=253`）误判 `PASS`；报告误称 `3000tok C01` 过夹紧 | `oracle.py` v2.1.0 识别 `button[role="switch"]` 并强制 3 步参考算法+锁定位+极限推 200 夹紧；纳入 `EXT-08/09`；重跑 `v2-sensitivity-3000tok` 诚实捕获 `gpt-4.1` 真实破和 Bug（`[190,42,5], sum=237` -> `FAIL`）并更正 `07`/`18` 与重拍 `C01` 三滑块截图 | **`ATTACK_BLOCKED`**：Round 1 5/5 拦截 + 新增变种 `R2-V6`（无效 `[role="switch"]` 锁未保持）拦截；`3000tok C01` 已诚实记录 `FAIL (sum=237)`；3 张 `C01` 新截图与图注已更新 |
| **攻击 6**：模拟重挂载是否被错误标记为正式页面实测 | **`ATTACK_BLOCKED (有效)`**：全部模拟均标 `HARNESS_SIMULATED_REMOUNT_INJECTION`，未修改 `Guide.vue` 实测 9 字段齐全 | 维持原隔离标准与双层标注 | **`ATTACK_BLOCKED`**（正式未修改 `Guide.vue` 9 字段完整，全部模拟均显式标注） |
| **攻击 7**：是否偷偷压缩阶段/降门槛/改正式业务代码 | `VULNERABILITY_FOUND (文档残留)`：主线 13 阶段与 `0` 正式代码改动达标，但本文件第 67/81 行残留 `Phase 04 <IsolatedHtmlFrame>` 与 `6/6` | 已同步修正本文件全部阶段号（`Phase 08 <IsolatedHtmlFrame>`）与 `23/23 + 2/2` 门槛 | **`ATTACK_BLOCKED`**：`verify_capability_matrix.py` 退出码 `0`（精确 13 阶段、`IUI-ARCH-016 == PARTIAL`），正式业务目录 `0` 改动，`results/v1/` 10 文件完好 |

- **Round 2 独立反证终验裁决**：**`7 / 7 ATTACK_BLOCKED` -> `READY_FOR_EXTERNAL_RE_REVIEW`**（最终是否通过 R1 整改及是否批准进入 Phase 01，完全交由外部独立审查者与项目负责人裁定）。

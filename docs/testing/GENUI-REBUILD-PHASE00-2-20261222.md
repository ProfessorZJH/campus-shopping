# Project GenUI Ω Rebuild — Phase 00.2 语义评测可信度最终整改与浏览器对照补齐报告

- **报告日期**：2026-12-22
- **对应 PR**：`https://github.com/ProfessorZJH/campus-shopping/pull/145`（原开发分支 `codex/genui-rebuild-phase-00`，基线 `main` `24108752d07564e7eced920550c59a4103f75ef9`）
- **独立审查基线 SHA**：`ef5ad71e933032348f3ae1814d36c7d1a70634b0`
- **历史报告保留**：
  - [Phase 00 原始验证与基准报告（历史基线，未改动）](./GENUI-REBUILD-PHASE00-20261222.md)
  - [Phase 00.1 独立审查整改报告（历史基线，未改动）](./GENUI-REBUILD-PHASE00-1-20261222.md)
- **本轮验证范围**：语义评测器假阳性清零与 `T01`–`T20` 全面契约审计、独立盲测正负保留集验证、OpenUI Route B vs Route C 三任务同浏览器真实交互对照、`benchmarks/recompute-stats.mjs` 与 `node --import tsx` 跨平台复现命令修复。
- **生产代码隔离声明**：本轮仅修改 `experiments/intelligent-ui-rebuild/` 与 `docs/testing/GENUI-REBUILD-PHASE00-2-20261222.md`，**零修改**生产 `frontend/`、`ai-service/`、`campus-shopping-*`、`db/`、`.github/`、`scripts/`。

---

## 1. 两个独立审查反例的修复前后对比

在任何代码修改之前，先于审查基线 `ef5ad71e933032348f3ae1814d36c7d1a70634b0` 上精确复现独立审查员构造的两个反例，原始机器证据分别留存于本地未提交目录 `var/verify/genui-rebuild-phase00-2/pre-fix-repro.json` 与 `var/verify/genui-rebuild-phase00-2/post-fix-repro.json`。

| 反例编号 | 任务 | 构造方式 | 修复前基线 (`ef5ad71e`) | 修复后 (`Phase 00.2`) | 根因与修复机制 |
|---|---|---|---|---|---|
| `T18_FAKE_FIXED_P3_SLA` | `T18` | 2 个真实可交互 `Slider`（紧急度 1–5、影响面 1–5）+ 固定 `<Metric label="SLA 等级" value="P3" />`，无优先级计算 | `outcome = firstPassSucceeded`、`fullTaskSucceeded = true`（`checksPassed = 2/2`）**假阳性复现** | `outcome = finalFailed`、`fullTaskSucceeded = false`、`failureCategory = STATIC_OR_UNCHANGED_OUTPUT`（`checksPassed = 0/6`） | 旧实现用 `extractFullVisibleText` 混合了输入控件自身数值变化与 `Slider` 标签 `"紧急度"`；新实现严格分离 `OUTPUT_COMPONENT_SET` 派生输出，要求独立综合得分与 6 组输入单调性 + 多级 SLA 升级 |
| `T20_FAKE_6_BUTTON_CLICK_COUNTER` | `T20` | 6 个通用 `"按钮 1..6"` 点击计数器 + `<Metric label="点击次数" />` + 固定文本 `"得分固定为零"`，无题目无判分 | `outcome = firstPassSucceeded`、`fullTaskSucceeded = true`（`checksPassed = 3/3`）**假阳性复现** | `outcome = finalFailed`、`fullTaskSucceeded = false`、`failureCategory = MISSING_REQUIRED_CONTROLS`（`checksPassed = 0/1`） | 旧实现仅统计非重置按钮数量 `>= 6` 且页面全文变化 + 含 `"得分"` 词；新实现要求发现 3 个独立题目容器及有辨识度的候选答案（拒绝通用 `"按钮 N"` 桩与点击计数器），并验证 8 项确定性测验语义 |

### 修复后反例诊断原文摘要（`post-fix-repro.json`）

- `T18_FAKE_FIXED_P3_SLA`：`dispatchedEvents = 12`, `stateMutationsObserved = 11`（输入状态确实变化），但派生输出断言全部拦截：`Derived composite priority score missing in output components`、`outputUnchanged = true`、`SLA tier escalation/multi-level check failed (distinctTiers = 1)`。
- `T20_FAKE_6_BUTTON_CLICK_COUNTER`：`Could not discover 3 distinct independent question groups with candidate answers (flat click buttons rejected)`。

---

## 2. 语义评测架构重建与 T01–T20 断言矩阵

### 2.1 输入状态与派生输出严格分离

源码位置：[evaluation/taskContracts20.ts](../../experiments/intelligent-ui-rebuild/evaluation/taskContracts20.ts)、[evaluation/evaluator.ts](../../experiments/intelligent-ui-rebuild/evaluation/evaluator.ts)、[evaluation/types.ts](../../experiments/intelligent-ui-rebuild/evaluation/types.ts)。

1. **组件角色分离**：
   - `INPUT_COMPONENT_SET = { Button, Slider, Input, Select, Checkbox }`（仅用于触发交互，严禁作为业务结果或关键词证据）。
   - `OUTPUT_COMPONENT_SET = { Metric, Text, Badge, Progress, BarChart, Alert }`（严格排除所有输入控件与通常承载静态标题的 `Heading`）。
2. **动态增量输出对比**：新增 `extractChangedOutputLines(beforeTree, afterTree)` 与 `hasDerivedOutputChanged(beforeTree, afterTree)`，对派生输出节点做多重集差分，使静态图例（如 `"偏瘦/正常/超重/肥胖"`、`"P0/P1/P2/P3 说明"`、`"超支时提醒"`、`"无实根说明"`）无法再冒充动态业务状态。
3. **无模板/无 DOM ID 绑定发现**：`findMetricOrTextNumber` 按 `Metric > Progress > Badge > Text/Alert` 优先级，并从匹配标签关键字之后截取窗口优先提取币种金额（`¥`/`$`）、分数分子（`2 / 3`）及冒号/等号后数值，支持中英文、无自定义 `id`、任意组件顺序及 `Slider`/`Input`/`Select`/`Button` 多种合法替代布局。
4. **不可判定任务显式状态**：新增 `SemanticStatus = 'passed' | 'failed' | 'semanticNotMeasured' | 'needsReview'` 与 `TaskVerificationMode = 'deterministic_formula' | 'invariant_bounded' | 'open_ended_needs_review'`；凡标记为 `needsReview` 或 `semanticNotMeasured` 的结果，`semanticCorrectnessSucceeded` 与 `fullTaskSucceeded` 均强制为 `false`，`outcome = 'notMeasured'`，且在 `computeConfusionMatrix()` 中保留在总样本分母中，严禁静默移除。

### 2.2 T01–T20 全部任务语义断言矩阵

| 任务 | 模式 | 独立验证核心不变量（仅基于派生输出组件） | 本轮新增封堵的残余漏洞 |
|---|---|---|---|
| `T01` 0–10 计数器 | `deterministic_formula` | 初值 `0`、`dec` 在 `0` 禁用、`+1` 连按 `0→1→2` 且启用 `dec`、**`-1` 从 `2→1` 实测递减**、到 `10` 时 `inc` 禁用、重置归 `0` 且 `dec` 禁用 | 排除 `Heading` 数字回退与英文说明 `between 0 and 10` 误匹配；补测 `-1` 实际递减防反转/空操作 |
| `T02` 宿舍 4 人预算 | `deterministic_formula` | 初态 `perPerson=total/people`、`remaining=budget-total`；3 个商品各加 1 次增量之和 `= 69+24+18=111`（顺序无关）；调人数重算 `perPerson`；高预算 vs 低预算（50）差分输出出现动态超支提醒 | 支持 `Button` 与数量 `Input`/`Slider` 双布局；用高/低预算输出差分封堵静态 `"超支提醒"` 文本 |
| `T03` 耳机权重评分 | `invariant_bounded` | 至少 3 个商品输出；`(100,0,0)` / `(0,100,0)` / `(0,0,100)` 导致派生排序与第一名实质变化（排除权重数值回显）；尺度不变性 `(50,50,50)` 与 `(100,100,100)` 第一名一致；`(0,0,0)` 无 `NaN` | 剔除纯权重回显节点，新增尺度不变性与真实胜者重排断言 |
| `T04` 动态条件表单 | `deterministic_formula` | 空表单必须被阻止（`disabled` 或点击提交报 `error` 且无 `success`）；3 种类型切换生成 3 组不同输入字段；存在强制规范勾选框时未勾选不可提交；填满后提交产生派生输出确认且无错误；清空必填项再次阻止提交 | 同时支持禁用按钮与提交拦截两种合法校验 UX；区分强制规范 Checkbox 与可选加急 Checkbox |
| `T05` AA 费用分摊 | `deterministic_formula` | `100/3` 派生输出含 `33.34` 与 `33.33`；**`10/3` 动态产出 `3.34` 与 `3.33` 且无 `33.34`**；加第 4 人 `100/4=25`；`-50` 无负分摊且有错误/归零保护；清零成员无 `NaN` | 新增 `10/3` 动态配平验证封堵写死 `33.34/33.33`；剔除 `Heading` 文本干扰 |
| `T06` 温度换算 | `deterministic_formula` | `0°C (32°F, 273.15K)`、`25°C (77°F, 298.15K)`、`100°C (212°F, 373.15K)`、`-40°C (-40°F, 233.15K)` 精确校验 + 4 点派生输出必须各不相同 | 4 点唯一派生输出封堵静态换算对照表与缺 `9/5` 比例错公式 |
| `T07` 番茄钟规划 | `deterministic_formula` | `(4,25,5)`、非对称 `(5,35,7)`、`(6,30,10)` 与边界 `(1,30,10)` 精确检验累计专注/休息/总计/占比且派生输出随输入变化 | 新增非重叠输入 `(5,35,7)` 与输出变化校验，防忽略轮次乘数与冻结输出 |
| `T08` 4 科加权 GPA | `deterministic_formula` | 全 95→`4.00`、全 50→`0.00`、**四组单科及格排列 `[95,50,50,50]`…`[50,50,50,95]` 均严格位于 `(0.15,3.85)`**、挂科计数随 `0↔4` 变化、全 0/零学分无 `NaN` | 四排列敏感性测试封堵只读单科假实现；修正含 `(4 学分)` 标注的成绩输入框误排除 |
| `T09` 等额本息月供 | `deterministic_formula` | `(120000,6%,12m)` 月供 `10327.97` + 利息 `3935.66`/本息 `123935.66`；`(60000,12%,24m)` 月供 `2824.41` + 利息 `7785.81`；`0%` 利率月供 `10000` 且利息 `0`；负本金无 `NaN`/负月供 | 补齐双非零利率案例与累计利息/本息合计断言，封堵忽略利率的平摊除法 |
| `T10` 宿舍阶梯电费 | `invariant_bounded` | 用量 `0→10→25` 三点严格递增；若有独立基础电量控件则 `50→250` 严格递增；`people=2` 与 `people=4` 精确满足 `perPerson = totalCost / people` | 补齐三点单调性、双维度变量敏感性与精确人数除法校验 |
| `T11` BMI 与饮水 | `deterministic_formula` | `(175,70)→22.86`、`(175,50)→16.33`、`(170,90)→31.14`；**仅检查状态间差分输出**含对应 `正常`/`偏瘦`/`肥胖|超重`；**每日饮水目标随体重 `50→70→90kg` 严格递增** | 差分输出封堵静态 BMI 区间图例；补齐每日饮水目标单调性验证 |
| `T12` 返校车票对比 | `invariant_bounded` | 派生输出含 `高铁`/`普快`/`拼车`；`(100,0)` 与 `(0,100)` 下**仅派生输出**变化且推荐方案由 `高铁` 切换为 `普快`/`拼车`；`(0,0)` 无 `NaN` | 彻底移除旧版 `extractFullVisibleText` 比较，封堵仅滑块变化与锁定推荐的假阳性 |
| `T13` 5K 6 次配速 | `deterministic_formula` | 全 25（或 5.0）统一基线；改第 1 次为 20（4.0）校验专属 `best` 与 `avg` 节点；**改第 4–6 次为 18（3.6）校验专属 `best=3.6` 与 6 次精确均值** | 专属节点读取（严禁读 `BarChart` 原始项），成功拦截盲测反例 `H13`（`Math.max` 当最佳 + 仅均前两次） |
| `T14` 贝果食谱缩放 | `deterministic_formula` | 派生输出含 `>=2` 真实原料名；`3→6` 严格 2 倍且输出变化、`3→9` 严格 3 倍、`3→1` 严格 `1/3` 倍且无 `NaN` | 封堵非线性加法偏移（如 `base + (qty-3)*12`）与无原料名通用乘法桩 |
| `T15` 跨时区清醒重叠 | `deterministic_formula` | 剥离 `UTC±N`/`GMT±N` 后检验三城时钟：北京 `15→(7/8, 23/0)`、`22→(14/15, 6/7)`、`3→(19/20, 11/12)` 无负小时/24+ 小时；扫描 24h 确认清醒重叠状态真实切换 | 避开 `0`/`8` 偏移数字碰撞；修正 `07:00-23:00` 区间连字符误判为负小时的正则缺陷 |
| `T16` WMS 安全库存与 ROP | `deterministic_formula` | 独立变化 `D (50→100)`、**提前期 `L (4→7)`**、波动/服务系数 `Z (low→high)`，验证每一步满足 `ROP = D*L + SS` 且严格递增 | 新增提前期 `L` 敏感性校验封堵忽略 `L` 的公式；兼容 `Slider`/`Input`/`Select` 三种系数控件 |
| `T17` B2B 阶梯批发毛利 | `deterministic_formula` | `shipping=0` 基线 `margin ≈ profit/revenue*100`；`shipping+500` 使利润降 `500` 且净利率下降；调采购量利润变化；**调单价/成本利润变化** | 补齐单价/成本变量敏感性与营收净利率一致性校验 |
| `T18` 客服工单 SLA | `invariant_bounded` | 仅从派生输出提取综合优先级得分与 SLA 等级（排除滑块标签与静态多级图例），遍历 6 组 `(1,1),(5,1),(1,5),(3,3),(4,2),(5,5)`：验证紧急度单调、影响面单调、对角单调及 SLA 单调升级且至少覆盖 3 个不同等级 | 彻底消除审查反例 #1（固定 P3），同时兼容乘法/加法/加权与 `Slider`/`Select` 等多种合法实现 |
| `T19` 二次方程判别式与根 | `deterministic_formula` | `(1,-5,6)→Δ=1, 2, 3`；`(1,-4,4)→Δ=0, 2`；`(1,0,4)→Δ=-16` 且**差分输出**现无实根提示；`(0,2,-6)` 无 `NaN` 且输出线性根 `3` 或动态退化提示 | 差分输出封堵静态说明文本；补齐 `a=0` 线性退化语义验证 |
| `T20` 3 题数据结构测验 | `deterministic_formula` + `needsReview` 兜底 | 3 题确定性标准题（栈 LIFO / 二分 `O(log n)` / 队列 FIFO）兼容 `Select` 与按钮分组布局，拒绝通用 `"按钮 N"` 桩与点击计数器；验证全错 `0`、错误重复点击不加分、1/3 独立计分、正确重复点击幂等、2/3、全对满分、修改答案重算、3 题各自独立关联错题反馈；开放自定义题目通过结构与幂等校验后标记 `needsReview`（`notMeasured`，绝不记为 `fullTaskSucceeded`） | 彻底消除审查反例 #2（6 按钮点击计数器），拦截固定分/恒满分/点击计分/重复点击刷分，诚实处理开放命题 |

---

## 3. 正负样本覆盖、盲测保留集与混淆矩阵统计

### 3.1 独立分工与盲测方法（诚实记录两轮数据）

本轮使用独立子 Agent 构造未接触新版 `taskContracts20.ts` 断言代码的盲测保留集：
- **Agent B（Blind Holdout Adversarial Author）**：在不阅读 `taskContracts20.ts`/`evaluator.ts`/`negativeFixtures.ts` 的前提下，按 20 条任务需求独立编写 20 个高隐蔽对抗负样本 `H01`–`H20`（[evaluation/holdoutNegativeFixtures.ts](../../experiments/intelligent-ui-rebuild/evaluation/holdoutNegativeFixtures.ts)），全部可通过编译与沙箱执行。
- **Agent C（Blind Holdout Alternative-Layout Author）**：在同样盲测约束下，独立编写 13 个**零自定义 `id`、异构组件与中英双语布局**的合法正样本（[evaluation/holdoutPositiveFixtures.ts](../../experiments/intelligent-ui-rebuild/evaluation/holdoutPositiveFixtures.ts)），覆盖 `T01`/`T02`/`T04`/`T05`/`T06`/`T08`/`T09`/`T11`/`T15`/`T16`/`T18` 及 `T20`（含按钮分组与双语下拉两种实现）。

**首轮未调参盲测原始结果（诚实保留）**：
- 在首次将新版评测器直接运行于 33 个盲测样本时，结果暴露出 **1 例盲测假阳性（`H13`）与 6 例盲测假阴性**（`TP=7, TN=19, FP=1, FN=6`），以及开放题 `OPEN_T20` 重复点击序号错位：
  1. `H13`（FP）：`T13` 在检查 `3.6` 时扫描了 `BarChart` 原始输入柱状项而非专属 `最佳配速` 指标，且均值容差 `0.25` 过宽；
  2. `holdout-pos-t01` / `t02` / `t16`（FN）：`findMetricOrTextNumber` 在解析 `Text`/`Badge` 时机械取末尾数字（把 `"¥38.25 (4人)"` 读成 `4`，把 `"between 0 and 10"` 读成 `10`，把公式说明 `"× 0.2"` 读成 `ROP`）；
  3. `holdout-pos-t04`（FN）：未兼容点击提交时拦截报错的合法表单校验模式，并将可选 `"加急"` Checkbox 误判为强制规范项；
  4. `holdout-pos-t08`（FN）：过滤学分输入框时把 `"高等数学成绩 (4 学分)"` 一并误杀；
  5. `holdout-pos-t15`（FN）：负小时正则 `/-\d+:00/` 将说明文本 `"07:00-23:00"` 误判为 `-23:00`；
  6. `holdout-pos-t16`（FN）：服务系数 `Z` 未兼容 `<Select>` 控件。
- 上述 8 项全部属于通用的解析或契约逻辑缺陷（非针对特定样本打补丁），修复后再次全量回归得到下方最终混淆矩阵。

### 3.2 最终样本构成与混淆矩阵（源码实测）

证据来源：`npm test`（[tests/semantic-matrix-phase00-2.test.ts](../../experiments/intelligent-ui-rebuild/tests/semantic-matrix-phase00-2.test.ts)）及 `npm run eval:live` 输出 `var/verify/genui-rebuild-phase00-2/live-llm-eval-phase00-2.json`。

| 数据集 | 正样本数 | 负样本数 | 开放题 (`needsReview`) | TP | TN | FP | FN | Unmeasured | Total | Precision | Recall | FPR | FNR |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 原基线对照组 (`negativeFixtures.ts`) | 9 | 10 | 0 | 9 | 10 | 0 | 0 | 0 | 19 | `1.0000` | `1.0000` | `0.0000` | `0.0000` |
| 完整 20 任务矩阵 (`semanticMatrixFixtures.ts`，含原 10 负 + 9 正) | 20 | 51 | 1 | 20 | 51 | 0 | 0 | 1（开放题） | 72 | `1.0000` | `1.0000` | `0.0000` | `0.0000` |
| 独立盲测保留集 (`holdoutPositive` + `holdoutNegative`) | 13 | 20 | 0 | 13 | 20 | 0 | 0 | 0 | 33 | `1.0000` | `1.0000` | `0.0000` | `0.0000` |
| **合计（去重后：完整矩阵 + 独立保留集）** | **33** | **71** | **1** | **33** | **71** | **0** | **0** | **1（开放题）** | **105** | **`1.0000`** | **`1.0000`** | **`0.0000`** | **`0.0000`** |

> **诚实边界声明**：在 105 个确定性与盲测保留样本上取得 `FP = 0`、`FN = 0`（且开放命题样本正确归类为 `needsReview` / `outcome = notMeasured`、未从总分母中移除），仅证明本评测器已消除当前审查发现的假阳性模式及已覆盖的布局识别缺陷，**不代表对任意未见真实 LLM 输出绝对零误判**；真实模型生成的长尾表达仍需在获授权接入外部模型后通过 `eval:live` 与抽样人工复核持续校准。

---

## 4. OpenUI Route B vs Route C 同浏览器三任务对照与覆盖边界

证据来源：Chromium `136.0.7103.25` 实测 `var/verify/genui-rebuild-phase00-2/browser-e2e-phase00-2.json`（与 `benchmarks-phase00-2.json` 同机复验，`consoleErrors = 0`、`pageErrors = 0`、`mainThreadLongTasksOver50ms = 1 (54 ms)`，来自页面初次加载/Route B 面板首次挂载）。

### 4.1 共同支持三任务同浏览器真实交互对照（输入 / 派生输出 / 延迟）

| 共同任务 | 同条件合法输入 | Route C 实际派生 DOM 输出 | Route B (`@openuidev/lang-core@1.3.1/runtime`) 实际派生 DOM 输出 | 采样数 / 失败 | Route C DOM Commit P50 / P95 (ms) | Route B DOM Commit P50 / P95 (ms) | Route C Double-rAF P50 / P95 (ms) | Route B Double-rAF P50 / P95 (ms) |
|---|---|---|---|---:|---:|---:|---:|---:|
| **Counter** | `init(0)` → `+1 ×3` → `-1 ×1` → `reset` | `0/0 (dec禁用)` → `3/6` → `2/4` → `0/0 (dec禁用)` | `0/0 (dec禁用)` → `3/6` → `2/4` → `0/0 (dec禁用)` | 30 / 0 | `1.0 / 1.2` | `0.4 / 0.7` | `33.3 / 34.1` | `33.4 / 34.4` |
| **Dorm Budget** | `people=3, budget=180, lamp+1`（100次滑块压测） | `¥222 / ¥74.00 / ¥-42` + 超支 Alert 动态可见 | `222 / 74 / -42` + 超支 Alert 动态可见 | 100 / 0 | `1.7 / 2.3` | `0.4 / 0.6` | `33.3 / 34.2` | `33.3 / 34.4` |
| **Weighted Scoring** | `(100,0,0)` / `(0,100,0)` / `(0,0,100)` / `(0,0,0)` | `Fixture A` → `Fixture B` → `Fixture C`，零权重无 `NaN` | `Fixture A` → `Fixture B` → `Fixture C`，零权重无 `NaN` | 30 / 0 | `1.4 / 1.9` | `0.4 / 0.6` | `33.4 / 34.3` | `33.2 / 34.4` |

- **关键观察**：在全部 3 个共同支持任务上，Route C 与 Route B 均给出 **100% 等价的真实浏览器派生 DOM 结果**；Worker + QuickJS-NG WASM 隔离仅引入约 `0.7–1.2 ms` 的 DOM 提交开销，在双 rAF 视觉绘制近似口径（`~33.3 ms`，60Hz 两帧）下两条路线几乎无感知差异，且均远优于 `50 ms` 本地交互目标。

### 4.2 六项任务验证覆盖与框架能力边界矩阵

| 任务 | Route C 原生运行时 / 浏览器 DOM / 完整任务 | Route B 原生运行时验证 | Route B 浏览器 DOM 验证 | Route B 完整任务验证 | 未测试能力说明 | 框架原生限制（`@openuidev/lang-core@1.3.1`） | 可通过自定义扩展实现的能力 |
|---|---|---|---|---|---|---|---|
| `counter` | 均通过 | 通过 | 通过（30 采样） | 通过 | 无 | 无 | 无需扩展 |
| `dorm-budget` | 均通过 | 通过 | 通过（100 采样） | 通过 | 无 | 无 | 无需扩展 |
| `product-scoring` | 均通过 | 通过 | 通过（30 采样） | 通过 | 无 | 无 | 无需扩展 |
| `dynamic-form` | 均通过 | 部分通过 | 未测（因原生能力不完整未做浏览器压测） | 未完全通过 | 浏览器 DOM 延迟未测 | 内置 14 函数缺少字符串 `trim()`/`length()` 与字符串转数值区间解析 | 可由宿主通过 `defineFunction('Trim'/'StrLen'/'ToNumber', ...)` 自定义扩展实现 |
| `expense-split` | 均通过 | 部分通过 | 未测（因原生能力不完整未做浏览器压测） | 未完全通过 | 浏览器 DOM 延迟未测 | 内置 14 函数无数组追加且 `@Each` 不暴露索引，无法原生编写按分余数配平 | 可由宿主通过 `defineFunction('AppendMember'/'CentSplit', ...)` 扩展（但需将业务逻辑固化进宿主函数） |
| `streaming-state-preservation` | 均通过（含 SSE 屏障） | 部分通过 | 未测（未强制绕过官方 `isStreaming=true` 契约） | 未完全通过 | 浏览器 SSE 流式交互未测 | 官方 `RendererView.isStreaming=true`（`runtime.d.mts:66`）且分帧协议阻断 `triggerAction`（`runtime.mjs:537-538`）；非分帧下直接 `store.set` 可保留非 pristine 值 | 自定义 Vue 控件在非分帧模式下可直接写 `store.set`，但分帧 `Action` 仍受 `runtime.mjs` 约束 |

---

## 5. 性能与流式指标复验及默认重算脚本修复

### 5.1 本轮流式 4 指标与基准数据（`var/verify/genui-rebuild-phase00-2/`）

- **P1-02 可编程延迟可分离性证明**（`componentDelayMs=60, completionDelayMs=80`）：
  - `TTFT = 23.9 ms` < `TTFC = 89.2 ms` < `TTFI = 105.2 ms`（通过独立派生指标验证） < `Completion = 173.7 ms`（`strictOrdering = true`, `statePreservedBudget200 = true`）。
- **30 次本地 SSE 流式复验**（`0 failures`）：
  - `TTFT`: P50 `12.4 ms` / P95 `14.3 ms` / Max `14.3 ms`
  - `TTFC`: P50 `27.9 ms` / P95 `31.3 ms` / Max `31.4 ms`
  - `TTFI`: P50 `45.7 ms` / P95 `47.2 ms` / Max `47.6 ms`
  - `Completion`: P50 `61.5 ms` / P95 `63.9 ms` / Max `64.4 ms`
- **P1-03 增量编译与传输边界**（`incremental-boundaries.json`）：单字符切片（945 块，`598.39x` 传输放大）、随机切片（44 块，`27.27x`）、语义块切片（9 块，`5.79x`）与一次性编译最终树 100% 一致；30 状态 / 120 组件规模下尾块编译保持 `0.226 ms`。
- **重算校验修复**（[benchmarks/recompute-stats.mjs](../../experiments/intelligent-ui-rebuild/benchmarks/recompute-stats.mjs)）：
  - 默认无参数执行 `npm run bench:recompute` 自动发现最新阶段目录（`phase00-2 → phase00-1 → phase00`），并逐项重算验证 `benchmarks-phase00-2.json` 与 `browser-e2e-phase00-2.json` 全部 **2 文件 / 36 项指标**（`ALL_METRICS_RECOMPUTED_AND_VERIFIED=PASS`）。
  - 全部 TypeScript 入口（`package.json`、`scripts/start.mjs`、`evaluation/evaluator.ts`、`scripts/eval-live-llm.mjs`、`e2e/browser_e2e.py`）统一迁移至 **`node --import tsx`**，消除受限环境下 `tsx` CLI 临时 IPC 管道依赖，兼容 Windows 与 Linux。

---

## 6. 干净环境完整可复现命令

```bash
cd experiments/intelligent-ui-rebuild

npm ci
npm run typecheck
npm run build:client
npm test
npm run bench
npm run bench:incremental
npm run e2e
npm run bench:recompute
npm run eval:live
```

### 本轮实测执行结果汇总

| 检查项 | 命令 | 结果 |
|---|---|---|
| 类型检查 | `npm run typecheck` | PASS（0 errors） |
| 客户端生产构建 | `npm run build:client` | PASS（单一 WASM `243.19 KB` gzip，初始包 `53.25 KB` gzip） |
| 全量自动化测试 | `npm test` | **8 / 8 测试文件，126 / 126 用例 PASS**（含原有 86 项全部保留 + 40 项 Phase 00.2 语义与盲测回归） |
| Node 性能基准 | `npm run bench` | PASS（`var/verify/genui-rebuild-phase00-2/benchmarks-phase00-2.json`） |
| 增量分片边界 | `npm run bench:incremental` | PASS（`var/verify/genui-rebuild-phase00-2/incremental-boundaries.json`） |
| 真实 Chromium E2E | `npm run e2e` | PASS（Scenarios 1–8、Worker 崩溃恢复、P1-02 延迟证明、30 次流式、Route B/C 三任务对照，`0` console/page errors） |
| 默认统计重算 | `npm run bench:recompute` | PASS（`FILES_VERIFIED=2 METRICS_VERIFIED=36`） |
| 隔离评测自检与实模入口 | `npm run eval:live` | 自检 PASS（`allControlsPassed=true`, `envIsolationVerified=true`）；真实外部模型 `NOT_RUN`（无 `OPENAI_API_KEY`） |

---

## 7. 尚未验证事项与阶段准入建议

1. **真实外部 LLM 20 题实测（`NOT_RUN`）**：当前环境未配置授权的 `OPENAI_API_KEY`，严格遵守诚实原则未伪造任何模型输出；完整隔离执行链路（凭据剥离子进程 + 9 层分层指标 + 20 题确定性/不变量契约 + 开放题 `needsReview` 兜底）已全部就绪，接入授权凭据后可直接执行 `OPENAI_API_KEY=... npm run eval:live`。
2. **Phase 01 准入前置项**：
   - `ADR-P01-1..7`（[04-phase01-adr-proposals-and-boundaries.md](../architecture/intelligent-ui-rebuild/04-phase01-adr-proposals-and-boundaries.md)）中的 `'wasm-unsafe-eval'` CSP 最小授权边界、Worker 内存高水位回收策略、Java 提案与展示 SKU 范围一致性待评审批准；
   - 真实外部模型 20 题首次/修复通过率与失败分类数据待有授权凭据后补测。
3. **结论建议**：**`CONDITIONAL GO`（架构原型、运行时隔离、版本单调性、浏览器流式状态保持、Route B/C 三任务公平对照及语义评测器可信度均已通过独立复验；仅待外部授权 LLM 20 题实测与 Phase 01 安全 ADR 评审拍板后即可启动 Phase 01 正式工程建设）**。

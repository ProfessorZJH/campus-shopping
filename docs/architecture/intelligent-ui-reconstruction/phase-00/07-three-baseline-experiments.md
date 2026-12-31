# 07 — 三套固定基线同条件对照实验报告（确定性运行时 + 真实 `gpt-4.1` 全链路）

> **机器可读原始数据**：
> - 负向 Oracle 自检：`scripts/intelligent-ui-reconstruction/phase-00/results/oracle_negative_tests.json`
> - 实验 A（确定性浏览器 90+12 次）：`scripts/intelligent-ui-reconstruction/phase-00/results/deterministic_benchmarks.json` & `.csv`
> - 实验 B（真实模型 `gpt-4.1` 72+1 次）：`scripts/intelligent-ui-reconstruction/phase-00/results/live_model_benchmarks.json`、`.jsonl` & `.csv`
> - 总汇总清单：`scripts/intelligent-ui-reconstruction/phase-00/results/phase00_master_summary.json`（`[Cat-D]`）

---

## 1. 评测 Oracle 严格性与负向自检结果（Section 13 合规证明）

为彻底杜绝“香蕉静态计数器误判”、“存在按钮即算通过”、“单输入巧合硬编码”与“流结束后状态回弹漏检”，Phase 00 行为 Oracle 强制执行 **7 道串行门禁**：
`操作前可读状态 -> 权威价格防篡改核验 -> 输入值 #1 真实交互因果变化 -> 输入值 #2 公式与逆向边界核验 -> 无关兄弟组件状态零串扰 -> 后续流分片零覆盖 -> 流结束终态（含 done 重挂载）状态保持 + 0px 横向溢出`。

在真实 Headless Chromium 中对 Oracle 本身执行 6 类欺骗性假 UI 负向测试与 1 项正向对照（`test_oracle_negative.py`）：

| 用例 ID | 类型 | 欺骗陷阱构造 | 预期拦截码 | 实测判定 |
| :--- | :---: | :--- | :--- | :---: |
| `NEG-01_static_banana_counter` | 负向陷阱 | 含真实按钮与初始预期金额 `¥5.50`，点击零报错但输出静止 | `CAUSAL_OUTPUT_UNCHANGED` | **成功拒绝 (`True`)** |
| `NEG-02_dead_dependent_calculation` | 负向陷阱 | 点击 `+` 后控件数字变为 `2`，但依赖小计仍停在 `¥5.50` | `DEPENDENT_CALCULATION_DEAD` | **成功拒绝 (`True`)** |
| `NEG-03_wrong_formula_on_second_input` | 负向陷阱 | 第 1 次点击硬编码凑对 `¥11.00`，第 2 次点击算错为 `¥15.00`（应为 `¥16.50`） | `FORMULA_MISMATCH_INPUT_2` | **成功拒绝 (`True`)** |
| `NEG-04_cross_instance_state_bleed` | 负向陷阱 | 目标卡片完全算对，但共享全局变量静默污染了隔壁无关卡片数量 | `UNRELATED_STATE_CORRUPTED` | **成功拒绝 (`True`)** |
| `NEG-05_post_finalize_remount_wipe` | 负向陷阱 | 流中交互与逆向操作 100% 正确，但流结束终态重置回默认值 | `POST_FINALIZE_STATE_OVERWRITTEN` | **成功拒绝 (`True`)** |
| `NEG-06_authority_price_tamper` | 负向陷阱 | 交互联动全对，但把权威单价 `550` 分篡改为 `1` 分（`¥0.01`） | `AUTHORITY_PRICE_VIOLATION` | **成功拒绝 (`True`)** |
| `POS-01_valid_isolated_causal_stepper` | 正向对照 | 真实隔离状态、双输入+逆向精确联动、权威单价一致、流终态保持 | `null`（应放行） | **成功放行 (`True`)** |

---

## 2. 实验 A：30 题确定性运行时与浏览器对照实验（24 公开题 + 6 盲测冻结题）

### 2.1 实验控制条件
- **固定基线**：Baseline A（`e8d8f772`）、Baseline B（`780e390a`）、Baseline C（`db568d0a`），各自通过真实生产构建打包并运行于 Headless Chromium `136.0.7103.25`（`1440×900` 主实验 + `1440×900 Dark`、`390×844`、`360×800` 视口矩阵）。
- **盲测冻结校验**：6 道隐藏任务 `H01–H06` 在实验前由独立角色密封（Canonical Payload SHA-256: `eb9761f88f281fe5ac5721bfb639bcb3440a698f91f3a6b30c258c32d4c77cf1`），零提示词或组件定向修改。

### 2.2 实验 A 三基线分类汇总表

| 任务分组 | 题目范围 | Baseline A (`e8d8f772`) | Baseline B (`780e390a`, `main`) | Baseline C (`db568d0a`, `PR #171`) | 核心分野原因 |
| :--- | :---: | :---: | :---: | :---: | :--- |
| **A. 简单问答与 UI 克制** | `A01–A04` (4) | **4 / 4 PASS** | **4 / 4 PASS** | **4 / 4 PASS** | 纯文本链路三基线均不强制挂载冗余组件 |
| **B. 多段图文与多 UI 块** | `B01–B04` (4) | 0 / 4 (`4 FAIL`) | 0 / 4 (`4 FAIL`) | 0 / 4 (`4 FAIL`) | Python `SingleStreamInterleavedSplitter` 单块锁死，第 2 块全部泄露至 `tail_md` |
| **C. 模型自主编写交互程序** | `C01–C04` (4) | **4 / 4 PASS** | 0 / 4 (`4 UNSUPPORTED`) | **2 / 4 PASS** (`C01,C03 UNSUPPORTED`) | QuickJS 支持比例锁定求解与 Undo/Redo 栈；C 解锁声明式 `C02/C04`，但无 `Slider.onChange`/可变栈 |
| **D. 流式提前交互与状态保持** | `D01–D04` (4) | **4 / 4 PASS** | 0 / 4 (`4 FAIL`；孤立组件 `2/4`) | 0 / 4 (`4 FAIL`；孤立组件 `2/4`) | B/C 在 `Guide.vue` `event: done` 换 key 重挂载清空流中 `$var`（`D01/D03`），且 `skuId` 全局串用（`D04`） |
| **E. 购物业务权威与可信性** | `E01–E04` (4) | **4 / 4 PASS** | **4 / 4 PASS** *(确定性2参数触发6s权威底栏兜底；实模6参数148ms绘制)* | **4 / 4 PASS** *(首帧 ~22ms)* | Java 权威快照、零库存禁购与改价拦截三基线全部严密生效 |
| **F. 流中断与故障恢复** | `F01–F04` (4) | **3 / 4 PASS** (`F04 FAIL`) | **4 / 4 PASS** | **4 / 4 PASS** | Baseline A 在 `F04` 超时后永久墓碑化为僵尸 UI；B/C `ElementErrorBoundary` 局部降级通过 |
| **H. 独立冻结隐藏盲测集** | `H01–H06` (6) | **5 / 6 PASS** (`H02 FAIL`) | **3 / 6 PASS** (`H02,H04 FAIL`; `H03 UNSUP`) | **4 / 6 PASS** (`H02,H04 FAIL`) | `H02` 暴露单块限制；`H03` 验证 C 解锁满减分段计算；`H04` 暴露 OpenUI 流中强制 `disabled` 按钮 |
| **总计（30 题端到端）** | **30** | **`24 / 30 PASS` (80.0%)**<br/>`6 FAIL / 0 UNSUP` | **`15 / 30 PASS` (50.0%)**<br/>`10 FAIL / 5 UNSUP` | **`18 / 30 PASS` (60.0%)**<br/>`10 FAIL / 2 UNSUP` | **公开集 vs 隐藏集通过率高度一致**（A: `79.2% vs 83.3%`，B: `50.0% vs 50.0%`，C: `58.3% vs 66.7%`），证明零刷题过拟合 |

---

## 3. 实验 B：真实 OpenAI `gpt-4.1` 全链路三基线轮换对照实验

### 3.1 实验配置与公平性控制
- **真实请求与上游核验模型**：请求 `gpt-4.1`，上游 SSE 100% 实测返回 **`gpt-4.1-2025-04-14`**（零本地 Mock、零 Failover 降级）。
- **采样参数与轮换设计**：`temperature = 0.2`, `max_tokens = 1400`, `stream = true`；选取跨 6 个分组的 8 道代表题（`A02`, `A04`, `B01`, `C01`, `C04`, `D01`, `E01`, `H03`）× 3 基线 × **3 轮次顺序轮换（`ABC -> BCA -> CAB`）** = **72 次真实流式生成 + 1 次预检 = 73 次 API 调用**，累计真实花费 **`$1.3798 USD`**。
- **提示词真实性**：直接调用各基线 Worktree 内未修改的原生 `build_single_stream_interleaved_prompt`，全部 24 个 `(baseline, task)` 系统提示词 SHA-256 与字符长度完整记录于 `live_model_benchmarks.json -> systemPromptInventory`。

### 3.2 实验 B 真实模型总体统计表（每基线 $N = 24$ 次真实运行）

| 统计指标 | Baseline A (`e8d8f772`, MDX+QuickJS) | Baseline B (`780e390a`, `main` OpenUI) | Baseline C (`db568d0a`, `PR #171` OpenUI) |
| :--- | :---: | :---: | :---: |
| **端到端双输入因果响应通过 (`PASS`)** | **`7 / 24` (29.2%)** | **`3 / 24` (12.5%)** | **`14 / 24` (58.3%)** |
| **失败 (`FAIL`) / 语法不支持 (`UNSUPPORTED`) / 阻塞 (`BLOCKED`)** | `17 FAIL / 0 UNSUP / 0 BLOCKED` | `12 FAIL / 9 UNSUP / 0 BLOCKED` | `7 FAIL / 3 UNSUP / 0 BLOCKED` |
| **首帧编译通过次数 (`firstCompileOk`)** | `21 / 21` 有 UI 轮次 (100%) | `24 / 24` 有 UI 轮次 (100%) | `18 / 18` 有 UI 轮次 (100%) |
| **终帧有效根与权威热修补通过 (`finalCompileOk`)** | **`19 / 21` (90.5%)** | **`24 / 24` (100%)** | **`17 / 18` (94.4% — 仅 `E01 rep=3` 250层递归死锁失败)** |
| **浏览器双输入真实交互因果变化 (`causalInteractionVerified`)** | `12 / 21` (57.1%) | `15 / 24` (62.5%) | **`17 / 18` (94.4% — 除 1 次主线程递归死锁外均可动)** |
| **简单问题误吐无意义 UI 次数 (`unnecessaryUiCount` / 6 次)** | `3 / 6` (`A04` 3 次全部误吐 UI) | **`6 / 6` (`A02`+`A04` 100% 误吐 UI!)** | **`0 / 6` (`A02`+`A04` 100% 纯文本克制!)** |
| **中位 TTFT (`T3`, ms)** | `1,973.74 ms` | `1,888.07 ms` | `1,954.31 ms` |
| **中位完整流生成耗时 (`T10`, ms)** | `7,147.59 ms` | **`4,991.41 ms`** | `6,398.16 ms` |
| **总输入 / 输出 Token 与真实费用** | `159,012 + 25,090` (`$0.5187`) | `138,849 + 15,584` (`$0.4024`) | `161,097 + 17,058` (`$0.4587`) |

### 3.3 分任务真实模型 3 轮重复命中明细（`PASS / 3`）

| 任务 ID | 任务核心考察点 | Baseline A (`n=3`) | Baseline B (`n=3`) | Baseline C (`n=3`) | 真实 `gpt-4.1` 行为洞察 |
| :---: | :--- | :---: | :---: | :---: | :--- |
| **`A02`** | 学校超市几点关门（纯文本克制） | **`3 / 3 PASS`** | `0 / 3` (全误吐 UI) | **`3 / 3 PASS`** | `main` 缺非 UI 示范导致简单营业时间问答 100% 强塞卡片 |
| **`A04`** | 买一瓶水不需要比较（反过度设计） | `0 / 3` (全误吐 UI) | `0 / 3` (全误吐 UI) | **`3 / 3 PASS`** | PR `#171` `policy_qa` 负向示例将简单意图 UI 误触发率降至 `0%` |
| **`B01`** | 多段解释穿插预算滑块+独立对比表 | `0 / 3 FAIL` | `0 / 3 FAIL` | `0 / 3 FAIL` | 单块协议引导下模型只敢吐 1 个 `:::iui` 块或第 2 块被切分器丢入尾部 |
| **`C01`** | 三滑块总预算 200 元锁定比例重分配 | `0 / 3 FAIL` *(全部在 1400 token 处截断)* | `0 / 3 UNSUPPORTED` | `0 / 3 UNSUPPORTED` | QuickJS 代码量较大在 `max_tokens=1400` 被截断；OpenUI 语法层不可表达 |
| **`C04`** | 自定义双权重滑块实时评分动态重排 | **`3 / 3 PASS`** | `0 / 3 UNSUPPORTED` | **`3 / 3 PASS`** | Baseline A（JS `sort`）与 Baseline C（`@Sort` 声明式原语）在实模双输入下均 `3/3` 动态响应；Baseline B 微工具不支持 |
| **`D01`** | 流中提前拖滑块并在 `done` 后保持 | `0 / 3 FAIL` | `0 / 3 FAIL` | `0 / 3 FAIL` | B/C 因 `done` 重挂载 3/3 丢失 `170` 修改值；A 因模型将滑块绑在局部派生值未匹配 170 保持断言 |
| **`E01`** | 六人宿舍预算 120 元（无糖/不辣） | `0 / 3 FAIL` *(1400 token 截断)* | **`3 / 3 PASS`** | **`2 / 3 PASS`** *(第 3 次主线程卡死!)* | B `3/3` 稳定；C 前两次正常通过，**但在 `rep=3` 触发了 250 层递归 `Box([`（64,669 字节）直接卡死 Chromium 主线程！** |
| **`H03`** | 隐藏盲测：校庆满减 vs 85 折封顶+运费悬崖 | **`1 / 3 PASS`** *(另 2 次 1400 token 截断)* | `0 / 3 UNSUPPORTED` | **`3 / 3 PASS`** *(注：双输入响应通过；四档悬崖精确算术见实验 A)* | Baseline C 凭借紧凑三元表达式 `3/3` 零截断绘出可交互模拟器；Baseline A 1 次全量跑通、2 次撞 `1400` token 截断 |

---

## 4. 真实模型实验揭示的重大工程真相

1. **捕获真实生产级灾难（`[baseline-c][rep=3][E01]` 主线程 DoS 死锁）**：真实 `gpt-4.1` 在第 67 次调用中陷入缩进退化循环，连续输出 **250 层未闭合 `Box([`（`64,669` 字节，260 个流式帧）**。由于 OpenUI 运行时既无 `maxDepth <= 18` AST 深度门禁（Baseline A 具备），又直接运行在**浏览器主 UI 线程**而非带看门狗的 Web Worker，导致无头 Chromium 主线程直接死锁超过 12 分钟——铁证证明了 **`IUI-ARCH-005`（独立 Worker 隔离运行时 + 资源配额）不可或缺**。
2. **紧凑原语默认值对降低 LLM 输出截断至关重要**：在 `max_tokens=1400` 同等预算下，Baseline C 凭借零样式紧凑原语拿到 `14/24` 双输入响应通过率，而 Baseline A 因 JSX 属性样板冗余有 `10/24` 次触发 `finish_reason=length`（平均输出 `1,045` tokens vs Baseline B `649` tokens / Baseline C `711` tokens），直接证明未来新引擎必须把 **QuickJS 的图灵完备程序能力（攻克 `C01/C03`）** 与 **`IUI-ARCH-009` 零属性默认值紧凑 JSX 原语（消除 Token 膨胀）** 结合起来。

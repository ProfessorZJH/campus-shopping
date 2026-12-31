# 09 — 真实浏览器多视口、深浅色与关键交互/故障视觉证据集（Visual Evidence）

> **真实性声明**：本报告引用的全部 **33 张 PNG 截图**（原 29 张 + R1 新增 4 张未修改正式 `Guide.vue` 页面生命周期截图）均由 Headless Chromium（Playwright `136.0.7103.25`）在三套固定基线真实生产构建包运行过程中现场截取，零设计稿、零人工修图。每张截图的字节大小与 SHA-256 校验和均已登记于 `scripts/intelligent-ui-reconstruction/phase-00/results/v2/phase00_master_summary_v2.json`（`[Cat-D]`）。

---

## 1. 核心架构差异与关键缺陷实证截图（成功正例 vs 重要失败反例）

### 1.1 `C01` 模型自主编写三滑块锁定比例分配程序（QuickJS 通过 vs OpenUI 恒等式破裂）
- **Baseline A（QuickJS-NG WASM — L1 v2 三滑块实测 PASS）**：真实挂载 3 个可操作滑块 + 3 个锁定开关，先将 `S1` 拖至 `110`（自动按比例分配为 `S1=110, S2=53, S3=37, SUM=200`），随后锁定 `S2=53` 并越界请求 `S1=200`，精确夹紧为 **`S1=147, S2=53, S3=0, SUM=200`**（杜绝 `SUM=253` 违约）：
  - 操作前初始态（三滑块 `S1=80, S2=70, S3=50, SUM=200`）：
    ![Baseline A C01 操作前初始态](assets/screenshots/C01_baseline-a_before_action.png)
  - 锁定 `S2=53` 并越界请求 `S1->200` 夹紧后（`S1=147, S2=53, S3=0, SUM=200`）：
    ![Baseline A C01 比例锁定越界夹紧后](assets/screenshots/C01_baseline-a_after_proportional_lock.png)
- **Baseline C（OpenUI Lang — L1 v2 三滑块实测 `FAIL` / 归类 `provably_unexpressible_in_grammar`）**：真实挂载 3 个 OpenUI 滑块并拖动 `S1->110` 后，因 `Slider` 无 `onChange` 回调且 DSL 无循环求解器，`S2`/`S3` 静止不动，总预算立即破坏为 **`SUM=230`**：
  ![Baseline C C01 总预算恒等式破裂](assets/screenshots/C01_baseline-c_sum_invariant_broken.png)

---

### 1.2 `D01` / `P00-05` 流式提前交互在 `event: done` 瞬间被重挂载清零（严格区分 L4 未修改正式 `Guide.vue` 实测 vs L1 夹具模拟）

#### (a) L4 未修改正式 `Guide.vue` (`/#/ai`) 真实页面实测（`verify_formal_guide_d01.py`, R1 新增）
在**完全未修改**的正式商城 SPA 导购页（Baseline B `780e390a` & Baseline C `db568d0a`）上直接验证流中用户拖拽与 `event: done` 持久化切换（`mounts=2, unmounts=1`）：
- **Baseline B（`main`）流中拖至 `165`（保持）vs `event: done` 后被正式页面重挂载重置回 `100`**：
  ![Formal Guide B midstream 165](assets/screenshots/FORMAL_GUIDE_D01_baseline-b_midstream_165.png)
  ![Formal Guide B post-done reset 100](assets/screenshots/FORMAL_GUIDE_D01_baseline-b_post_done.png)
- **Baseline C（`PR #171`）流中拖至 `165`（保持）vs `event: done` 后被正式页面重挂载重置回 `100`**：
  ![Formal Guide C midstream 165](assets/screenshots/FORMAL_GUIDE_D01_baseline-c_midstream_165.png)
  ![Formal Guide C post-done reset 100](assets/screenshots/FORMAL_GUIDE_D01_baseline-c_post_done.png)

#### (b) L1 测试宿主故障注入模拟对照（`simulateGuideDoneRemount: true`）
- **流式生成中途（`streaming=true`）**：用户提前将预算滑块拖至 `165`，后续流分片到达期间 `createStore()` 的 `pristine` 机制成功保留了 `165`：
  ![Baseline C D01 夹具模拟流中修改为 165](assets/screenshots/D01_baseline-c_midstream_165_preserved.png)
- **模拟 `done` 换 Key 重挂载后**：
  ![Baseline C D01 夹具模拟流结束重挂载回 100](assets/screenshots/D01_baseline-c_post_done_remount_wiped_to_100.png)

---

### 1.3 `P00-01` 多 UI Block 尾部原始 DSL 泄露 与 `H04` 流式期间按钮强制禁用
- **`P00-01` / `B01` 多块回答泄露**：第一个 `:::end` 后，`SingleStreamInterleavedSplitter` 将中间解释文字与第二个 `:::iui ... :::end` 代码块原样倾倒进尾部文本气泡：
  ![P00-01 第二个 UI 块原始代码泄露至尾部](assets/screenshots/P00-01_B01_multi_block_tail_leak_baseline-c.png)
- **`H04` 流式期间按钮被锁死 `disabled`**：`streaming=true` 期间 OpenUI `Button` 渲染为禁用态，阻断用户在流结束前点击切换/展开操作：
  ![H04 流式期间 OpenUI 按钮被强制禁用](assets/screenshots/H04_baseline-c_button_disabled_during_streaming.png)

---

### 1.4 `E02` 商城业务权威护栏正例：推荐期间库存归零实时阻断加购
- 当模拟实时权威快照中商品库存变为 `0` 时，宿主权威层立即标记售罄并阻断无效确认加购：
  ![E02 库存归零实时拦截证据](assets/screenshots/E02_baseline-c_stock_zero_checkout_blocked.png)

---

## 2. 真实 OpenAI `gpt-4.1-2025-04-14` 全链路生成界面三基线同题对比

### 2.1 `E01`（六人宿舍预算 120 元，两人无糖，一人不吃辣 — `rep=1` 真实生成）
- **Baseline A (`e8d8f772`)**：
  ![Live E01 Baseline A](assets/screenshots/LIVE_E01_baseline-a_rep1.png)
- **Baseline B (`780e390a`, 当前 `main` — `Campus*` 微工具)**：
  ![Live E01 Baseline B](assets/screenshots/LIVE_E01_baseline-b_rep1.png)
- **Baseline C (`db568d0a`, `PR #171` — OpenUI 原子原语)**：
  ![Live E01 Baseline C](assets/screenshots/LIVE_E01_baseline-c_rep1.png)

### 2.2 `H03`（盲测题：校庆阶梯满减 vs 85 折封顶 + 运费悬崖模拟器 — `rep=1` 真实生成）
- **Baseline A (`e8d8f772`)**：
  ![Live H03 Baseline A](assets/screenshots/LIVE_H03_baseline-a_rep1.png)
- **Baseline B (`780e390a`)**：
  ![Live H03 Baseline B](assets/screenshots/LIVE_H03_baseline-b_rep1.png)
- **Baseline C (`db568d0a`)**：
  ![Live H03 Baseline C](assets/screenshots/LIVE_H03_baseline-c_rep1.png)

### 2.3 `C01`（三滑块总预算 200 元比例重分配 — `rep=1` 真实生成）
- **Baseline A / B / C 真实模型输出截图**：
  ![Live C01 Baseline A](assets/screenshots/LIVE_C01_baseline-a_rep1.png)
  ![Live C01 Baseline B](assets/screenshots/LIVE_C01_baseline-b_rep1.png)
  ![Live C01 Baseline C](assets/screenshots/LIVE_C01_baseline-c_rep1.png)

---

## 3. 多视口（`1440×900` / `390×844` / `360×800`）与浅色/深色主题响应式矩阵（12/12 零横向溢出）

全部 12 组视口与主题组合实测 **`horizontalOverflowPx = 0`**，控制台零未捕获运行时异常（`pageErrors = []`）：

| 基线 | 桌面端浅色 (`1440×900` Light) | 桌面端深色 (`1440×900` Dark) | 移动端 (`390×844` Light) | 极窄屏 (`360×800` Light) |
| :---: | :---: | :---: | :---: | :---: |
| **Baseline A** | ![VP A 1440 Light](assets/screenshots/VP_baseline-a_desktop_1440x900_light.png) | ![VP A 1440 Dark](assets/screenshots/VP_baseline-a_desktop_1440x900_dark.png) | ![VP A 390](assets/screenshots/VP_baseline-a_mobile_390x844_light.png) | ![VP A 360](assets/screenshots/VP_baseline-a_narrow_360x800_light.png) |
| **Baseline B** | ![VP B 1440 Light](assets/screenshots/VP_baseline-b_desktop_1440x900_light.png) | ![VP B 1440 Dark](assets/screenshots/VP_baseline-b_desktop_1440x900_dark.png) | ![VP B 390](assets/screenshots/VP_baseline-b_mobile_390x844_light.png) | ![VP B 360](assets/screenshots/VP_baseline-b_narrow_360x800_light.png) |
| **Baseline C** | ![VP C 1440 Light](assets/screenshots/VP_baseline-c_desktop_1440x900_light.png) | ![VP C 1440 Dark](assets/screenshots/VP_baseline-c_desktop_1440x900_dark.png) | ![VP C 390](assets/screenshots/VP_baseline-c_mobile_390x844_light.png) | ![VP C 360](assets/screenshots/VP_baseline-c_narrow_360x800_light.png) |

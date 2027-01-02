# 12 · 真实浏览器验收报告（Playwright + 真实 Chromium `B01`–`B30`）

## 1. 测试环境与反作弊验证准则 `[PROJECT_DECISION]`

- **执行引擎**：Playwright `1.66.1` + 真实无头/桌面渲染引擎 **`Chromium 148.0.7778.96`**（严禁以 JSDOM / HappyDOM 冒充浏览器验收）。
- **运行栈**：真实 `vue@3.5.45` + 真实浏览器 `Dedicated Web Worker` + 本地同源 `QuickJS-NG 0.12.1 WASM` + 浏览器端零 Node 依赖包 `reconciler.browser.js`。
- **执行脚本与原始报告**：
  - 脚本：[`run_playwright_browser_acceptance.mjs`](../../../../scripts/intelligent-ui-reconstruction/phase-04/src/run_playwright_browser_acceptance.mjs)
  - 原始报告：[`browser-acceptance-report.json`](../../../../scripts/intelligent-ui-reconstruction/phase-04/results/browser-acceptance-report.json)
  - Playwright Trace：[`phase04-browser-acceptance-trace.zip`](../../../../scripts/intelligent-ui-reconstruction/phase-04/results/traces/phase04-browser-acceptance-trace.zip)
- **硬核真实性断言**：
  - 焦点一律读取真实 `document.activeElement === targetDomNode`；
  - 光标选区一律读取真实 `HTMLInputElement.selectionStart` / `selectionEnd`；
  - 实例连续性一律比对真实浏览器 DOM 对象同一性（`elAfter === elBefore`）及 Vue `onMounted` / `onUnmounted` 计数器；
  - 拖拽一律通过真实 Playwright `page.mouse.move` / `down` / `up` 及 Pointer 事件触发；
  - 键盘输入一律通过真实浏览器键盘事件路径（`keyboard.type` / `keyboard.press`）触发；
  - 全程 `30/30` 场景满足 **`totalPageErrors === 0`** 且 **`totalConsoleErrors === 0`**。

> [!IMPORTANT]
> **关于 `B04` 中文 IME 输入法自动化证据边界的诚实声明**：
> 在跨平台自动化 Chromium 环境中，操作系统原生输入法引擎（如 Windows 微软拼音 TSF 窗口）无法由无头浏览器进程直接唤起。因此 `B04` 通过在真实 `<input>` 元素上派发浏览器标准 `CompositionEvent('compositionstart' / 'compositionupdate' / 'compositionend')` 与 `InputEvent` 序列验证 Reconciler 与 DOM 适配器的 `isComposing` 护盾及上屏提交逻辑，并在 `browser-acceptance-report.json` 的 `B04.evidenceLimitationNote` 中明确标注了该合成事件限制，**绝不将其虚假等同于操作系统级硬件输入法人工敲击验收**。

---

## 2. 30 个核心浏览器场景实测汇总表（`B01`–`B30`）

| 场景 ID | 场景描述 | 关键实测指标（DOM 引用 / Mount-Unmount / 状态） | Page/Console Error | 结果 |
| :---: | :--- | :--- | :---: | :---: |
| **B01** | Slider 从 `100` 拖至 `165`，流式 `done` 后保持（`D01`） | `final=165`, `preservedInputDom=true`, `turnUnmounts=0`, `blockUnmounts=0` | `0 / 0` | **PASS** |
| **B02** | Input 输入过程中流式持续追加兄弟内容（`D02`） | `value="放北门架子"`, `activeElementMatched=true`, `unmounts=0` | `0 / 0` | **PASS** |
| **B03** | Input 光标位于文本中间（偏移 `2`→插入 `"3号"`→偏移 `4`）并发更新属性 | `value="北门3号架子"`, `selectionStart=4, selectionEnd=4`, `activeElementMatched=true` | `0 / 0` | **PASS** |
| **B04** | 中文 IME `composition` 拼音组合期间收到模型流式更新 | 组合期 `"bei men"` 未被模型快照覆盖，上屏后 `"北门自提"` 提交成功（已标注合成 IME 边界） | `0 / 0` | **PASS** |
| **B05** | Checkbox 已勾选条目在列表发生重排（`D03`） | 已选键值集合精确保持，`domMoveCount > 0`, `domNodeUnmountCount=0`, 原 DOM 引用保持 | `0 / 0` | **PASS** |
| **B06** | Select 用户选择选项后前方/后方新增同级兄弟节点 | `<select>` 选中值与实例引用保持，新增兄弟仅触发 `INSERT_NODE` | `0 / 0` | **PASS** |
| **B07** | 用户连续拖动 Slider 期间持续收到模型流式 Patch | 拖动轨迹平滑保持用户手势目标值，未被流式帧拉回旧值 | `0 / 0` | **PASS** |
| **B08** | Pointer Capture 连续拖拽期间同容器兄弟更新 | `pointerdown -> pointermove` 捕获连续性保持，释放后精确提交终值 | `0 / 0` | **PASS** |
| **B09** | 同一父节点 Keyed 列表稳定重排（LIS 最少移动） | 焦点停留在被移动行 `<input>` 上，`activeElement` 与 `RendererInstanceId` 100% 保持 | `0 / 0` | **PASS** |
| **B10** | 不同父节点拥有完全相同的 `key="shared-sku"`（`D04`） | 两张卡片点击各自独立增减，零状态串写、零死循环 | `0 / 0` | **PASS** |
| **B11** | 同一父节点相同 Key 组件类型由 `<Badge>` 变为 `<Button>` | 发出 `REPLACE_NODE`，旧 DOM 销毁、新 `<button>` 挂载并响应点击 | `0 / 0` | **PASS** |
| **B12** | 同一条消息内多个 `:::ui` 块混排与流中提前点击（`H04`） | 块 1 已闭合按钮在块 2 流式生成期间立即可点（未被强制 `disabled`） | `0 / 0` | **PASS** |
| **B13** | 流式未闭合容器（`syntheticAutoClosed: true`）逐步追加并正式闭合 | 原位 `TRANSITION_COMPLETION`，已渲染子节点 `unmounts=0` | `0 / 0` | **PASS** |
| **B14** | 跨父同深度动态 `text` 与 `fragment` 身份碰撞浏览器回归 | 左右同深度动态文本与 Fragment 独立更新，零 ID 碰撞、零错位 | `0 / 0` | **PASS** |
| **B15** | 用户点击提交早于滞后模型流式旧快照到达 | 旧 `runtimeRevision` 快照被因果水位线拦截，DOM 保持点击后新值 | `0 / 0` | **PASS** |
| **B16** | 用户操作触发沙箱运行时异常并事务回滚 | 沙箱状态回滚至上一提交点，乐观 UI 控件同步回退到权威回滚值，后续健康按钮可继续点击 | `0 / 0` | **PASS** |
| **B17** | Dedicated Web Worker 强杀重启后继续原有交互 | 已提交计数与原 DOM 节点保留，新 Worker 恢复检查点后点击继续递增 | `0 / 0` | **PASS** |
| **B18** | 删除已有事件目标按钮后迟到事件到达 | 迟到事件返回 `REJECTED_DELETED_NODE`，业务状态零误触发 | `0 / 0` | **PASS** |
| **B19** | 删除旧组件后重新插入相同 Key 的新组件并投递旧代际事件 | 新实例 `mountedGeneration` 递增，旧代际迟到事件被 `REJECTED_INSTANCE_OR_GENERATION_MISMATCH` 拦截 | `0 / 0` | **PASS** |
| **B20** | 重复投递完全相同的 `UiPatchBatch` | 宿主消费者识别 `IGNORED_DUPLICATE_BATCH`，`duplicateBatchesIgnored=1`，零重复 DOM 变更 | `0 / 0` | **PASS** |
| **B21** | 乱序 / 过期 `UiPatchBatch` 到达 | 宿主消费者识别 `REJECTED_STALE_BATCH`，`staleBatchesRejected=1`，当前新 DOM 不回退 | `0 / 0` | **PASS** |
| **B22** | Patch 版本缺口检测与 `FULL_SNAPSHOT_RECOVERY` 自愈 | 跳过中间版本触发 `gapBatchesDetected=1`，随后应用快照恢复批次完整对齐最新 DOM | `0 / 0` | **PASS** |
| **B23** | 两个独立会话同时交互与并发 RPC 派发 | 会话 A 与会话 B 状态、DOM 与修订号严格隔离，零串用 | `0 / 0` | **PASS** |
| **B24** | 已销毁会话与旧代际 Worker 迟到消息 | 迟到输出全部丢弃，已销毁会话零复活，存活兄弟会话正常响应 | `0 / 0` | **PASS** |
| **B25** | 局部子树深度/非法 Key 错误与健康兄弟子树隔离 | 违规子树局部显示隔离提示，旁侧健康计数器按钮点击完全正常 | `0 / 0` | **PASS** |
| **B26** | 可滚动列表容器（`scrollTop = 180`）在内容流式更新期间滚动位置保持 | 更新前后 `scrollContainer.scrollTop === 180` 精确保持 | `0 / 0` | **PASS** |
| **B27** | 连续高频流式更新（20 帧）期间用户快速连击 5 次 | 5 次点击因果全部提交，最终计数值精确为 `5`，零丢失零覆盖 | `0 / 0` | **PASS** |
| **B28** | 健康用户操作与抛错事务回滚交叉执行 | `+10 -> +10 -> 抛错回滚 -> +5` 最终状态与 DOM 精确等于 `25` | `0 / 0` | **PASS** |
| **B29** | 动态列表同时发生新增、删除与顺序重排 | 保留项 DOM 实例连续（仅移动不卸载），新增项挂载、删除项彻底清理 | `0 / 0` | **PASS** |
| **B30** | 真实流式临时消息（`stream-*` / `blk-iui-*`）原子迁移至持久化消息（`msg-*` / `art-1`） | `turnMounts=1, turnUnmounts=0, blockMounts=1, blockUnmounts=0`，滑块 `165`、输入框焦点光标与零额外交易草稿全部验证通过 | `0 / 0` | **PASS** |

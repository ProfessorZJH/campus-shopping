# 06 — P00-01 至 P00-07 已知核心问题独立复现实验与精确事件序列

> **复现脚本与原始机器可读证据**：
> - 执行命令：`python scripts/intelligent-ui-reconstruction/phase-00/reproduce_p00_issues.py`
> - 子解析器基准：`node scripts/intelligent-ui-reconstruction/phase-00/measure_js_parsers.mjs`
> - 原始 v1 归档：`scripts/intelligent-ui-reconstruction/phase-00/results/v1/p00_reproductions.json`
> - R1 升级版输出：`scripts/intelligent-ui-reconstruction/phase-00/results/v2/p00_reproductions_v2.json`（新增 `exactScannerCharVisits` 操作计数证明、`1KB/4KB/16KB` 真实回环 HTTP/TCP 字节测量与 `HARNESS_12S_SAFETY_ABORT` 终止分类）（`[Cat-D]`）。

---

## 1. `P00-01`：多 UI Block 分片与跨字节边界复现

### 1.1 标准测试输入
```text
开头文字

:::iui
root = Col([Text("A")])
:::end

中间文字

:::iui
root = Col([Text("B")])
:::end

结尾文字
```

### 1.2 五种分片模式实测结果汇总（Baseline A / B / C Python `SingleStreamInterleavedSplitter`）

| 分片模式 | Baseline A (`e8d8f772`) | Baseline B (`780e390a`) | Baseline C (`db568d0a`) | 最终 `uiEndCount` | 第二个 UI 块去向 |
| :--- | :--- | :--- | :--- | :---: | :--- |
| **1. 单字符分片 (`1-char`)** | 58 个事件，`secondUiMisroutedToTail=true` | 58 个事件，`secondUiMisroutedToTail=true` | 58 个事件，`secondUiMisroutedToTail=true` | `1` | **100% 误归入 `tail_md`** |
| **2. 7 字符分片 (`7-char`)** | 16 个事件，`secondUiMisroutedToTail=true` | 16 个事件，`secondUiMisroutedToTail=true` | 16 个事件，`secondUiMisroutedToTail=true` | `1` | **100% 误归入 `tail_md`** |
| **3. 整体一次性输入 (`whole`)** | 5 个事件，`secondUiMisroutedToTail=true` | 5 个事件，`secondUiMisroutedToTail=true` | 5 个事件，`secondUiMisroutedToTail=true` | `1` | **100% 误归入 `tail_md`** |
| **4. 固定随机种子 (`seed=20261229`)** | 19 个事件，`secondUiMisroutedToTail=true` | 19 个事件，`secondUiMisroutedToTail=true` | 19 个事件，`secondUiMisroutedToTail=true` | `1` | **100% 误归入 `tail_md`** |
| **5. 多字节 UTF-8 2-byte 跨分片 (`BoundedUtf8LineDecoder` / `codecs.getincrementaldecoder`)** | 37 个事件，UTF-8 解码无乱码，但 `secondUiMisroutedToTail=true` | 37 个事件，UTF-8 解码无乱码，但 `secondUiMisroutedToTail=true` | 37 个事件，UTF-8 解码无乱码，但 `secondUiMisroutedToTail=true` | `1` | **100% 误归入 `tail_md`** |

### 1.3 代表性完整事件序列摘录（`whole` 与 `utf8_multibyte_split`）
- **`whole` 模式完整 5 事件序列**：
  1. `("lead_md", "开头文字\n\n")`
  2. `("ui_chunk", "root = Col([Text(\"A\")])\n")`
  3. `("ui_end", "")`
  4. `("tail_md", "\n中间文字\n\n:::iui\nroot = Col([Text(\"B\")])\n:::end\n\n结尾文字")` *(注：含 flush 尾帧)*
- **内核层对比发现**：
  - 若绕过 Python `SingleStreamInterleavedSplitter` 直接将无围栏 MDX（`开头文字` + `<Stack><Text>A</Text></Stack>` + `中间文字` + `<Stack><Text>B</Text></Stack>` + `结尾文字`）喂给 Baseline A `IncrementalCompilerSession`，编译器可正确产出 **`committedBlocks = 5`**（3 段 Markdown + 2 段独立 UI 块）；
  - 若喂给 `@openuidev/lang-core` `createStreamParser`，第二个 `root = Col([Text("B")])` 会**直接覆盖**第一个 `root = Col([Text("A")])`（`firstBlockOverwrittenBySecondRoot = true`），且全部段落文字被丢弃（`proseDroppedOutsideRoot = true`）。
  - 浏览器实测截图证据见 `[09-visual-evidence.md](09-visual-evidence.md)` 中的 `assets/screenshots/P00-01_B01_multi_block_tail_leak_baseline-c.png`。

---

## 2. `P00-02`：无末尾换行（`\n`）分层行为对照

| 测试层级与输入 | 是否在 `\n` 前产出结果 | 实际返回 / 阻塞证据 |
| :--- | :---: | :--- |
| **Python `SingleStreamInterleavedSplitter`**：喂入 `":::iui\n"` 后喂入完整语句 `"root = Col([Text(\"CompleteStatementWithoutNewline\")])"`（无 `\n`） | **否（完全阻塞）** | `eventsBeforeTrailingNewline = []`（`blockedBeforeNewline = true`）；仅在追加单字符 `"\n"` 后才吐出 `("ui_chunk", "root = Col([Text(\"CompleteStatementWithoutNewline\")])\n")` |
| **前端 `@openuidev/lang-core`（单条语句无换行）**：`"root = Col([Text(\"NoNewlineYet\")])"` | **是** | `hasRootBeforeNewline = true`，`rootType = "Col"`（`autoClose` 对未闭合单条尾部语句生效） |
| **前端 `@openuidev/lang-core`（同行两条语句无换行）**：`"t1 = Text(\"One\") root = Col([t1])"` | **否（解析失败）** | `hasRoot = false`，`errors = ["No root statement"]`（OpenUI 语法强制依赖换行分隔语句） |
| **Baseline A `IncrementalCompilerSession`（无换行未闭合 JSX）**：`"<Stack><Text>NoNewlineYet</Text>"` | **是** | `programEmittedBeforeNewline = true`，`diagnostics = ["AUTO_CLOSED_JSX"]` |

---

## 3. `P00-03`：首帧正则误判 vs 真实浏览器 DOM 绘制对照

在真实 Headless Chromium（Playwright）中测量正则门控、解析器 AST、`OpenUiHost.vue` `@ready` 事件、骨架屏消失与像素高度（`p00_reproductions.json -> playwrightBrowserProbes.p00_03_browser_probes`）：

| 测试探针 | Python `_OPENUI_ROOT_RE` 判定 | `@openuidev/lang-core` `root` | 浏览器 `streaming=true` 时 | 浏览器 `streaming=false`（流结束）时 | 真实可见高度 / 交互控件数 | 误判性质 |
| :--- | :---: | :---: | :--- | :--- | :---: | :--- |
| **`root = Col(`** | **`True`（误判为有效首帧！）** | `null`（1 个语法错误） | `readyEmitted=false`，骨架屏保持，`childElementCount=0` | **`readyEmitted=true`，骨架屏撤除，露出 0 节点纯空白框！** | **`0 px` / `0` 控件** | **严重假阳性（流结束绕过兜底展示空白）** |
| **`root = Col([])`** | **`True`（误判为有效首帧！）** | `Col`（`children=[]`） | `readyEmitted=false`，骨架屏保持，`paintedHeightPx=0` | **`readyEmitted=true`，骨架屏撤除，露出 0px 空容器！** | **`0 px` / `0` 控件** | **严重假阳性（空壳组件计入首帧成功）** |
| **`root = Row([Text("x")])`** | **`False`（误判为无效根！）** | `Row`（`children=[Text("x")]`） | 若直接送入浏览器：`readyEmitted=true`，正常绘制 `"x"` | Python 服务端因正则不匹配**拦截全部流式帧并在终帧强制降级** | 浏览器可绘 **`21 px`**，但被服务端扼杀 | **严重假阴性（扼杀合法 `Row`/`Grid`/`Box` 根节点）** |

---

## 4. `P00-04`：`1KB / 4KB / 16KB / 64KB / 256KB` 全链路伪增量多档实测

统一按 `256` 字符流式分片测量三套技术路径随输入规模增长的真实耗时、重复扫描字符放大倍数与累计传输字节数（严禁由单点耗时推断渐进复杂度）：

### 4.1 Baseline A 服务端编译器（`IncrementalCompilerSession.pushChunk` — R1 `p00_reproductions_v2.json` 操作计数与回环字节实测）

- **算法复杂度解析证明（`R1-07`）**：对总长 $N$ 字节、平均行长 $c$、固定分片步长 $B=256$ 的未闭合根 `<Stack>` 容器，存在三重嵌套循环：外层流式分片 $K = N/B$ × 中层 `scanner.ts:498-509` 逐行 $l_k \approx (k \cdot B)/c$ × 内层 `analyzeJsxFragment(L112-244)` 从下标 `0` 重扫 `collected.length`，理论操作界为 **$\Theta(N^3 / (B \cdot c))$**。
- **操作计数对数斜率实证**：`1KB -> 4KB`（体积比 `3.843x`）`exactScannerCharVisits` 增长 `24.383x`（**操作斜率 `2.372`**，墙钟耗时斜率 `1.14`）；`4KB -> 16KB`（体积比 `3.988x`）`exactScannerCharVisits` 增长 `55.161x`（**操作斜率 `2.899`**，严格收敛至 $3$；墙钟耗时斜率 `1.75` 受 Babel 解析固定开销稀释）。

| 输入档位 | 未闭合根 `<Stack>`：`exactScannerAnalyzeCalls` / `exactScannerCharVisits` / 耗时 / 终止分类 | 未闭合根 `<Stack>`：进程内序列化 JSON vs **实测回环 HTTP/TCP 字节** | 已闭合多块：进程内累计序列化 `ProgramUpdate` JSON vs Delta JSON *(非实测 TCP 字节)* |
| :--- | :--- | :--- | :--- |
| **`1KB`** (`1,070 B`, 4 片) | `33` 次 / `12,763` 字符 / `49.36 ms` (`COMPLETED_WITHIN_BUDGET`) | 序列化 `15,277 B` / **实测 HTTP `15,369 B` / TCP `15,565 B`** | `22.98 ms` / 序列化 `14,884 B` vs Delta `8,113 B` |
| **`4KB`** (`4,112 B`, 13 片) | `267` 次 / `311,198` 字符 / `228.97 ms` (`COMPLETED_WITHIN_BUDGET`) | 序列化 `109,171 B` / **实测 HTTP `109,470 B` / TCP `109,738 B`** | `48.19 ms` / 序列化 `118,999 B` vs Delta `31,339 B` |
| **`16KB`** (`16,397 B`, 52 片) | `3,827` 次 / `17,166,057` 字符 / `2,576.50 ms` (`COMPLETED_WITHIN_BUDGET`) | 序列化 `1,440,891 B` / **实测 HTTP `1,442,087 B` / TCP `1,442,667 B`** | `219.20 ms` / 序列化 `1,478,109 B` vs Delta `124,149 B` |
| **`64KB`** (`65,537 B`, 206 片) | 处理至第 `99` 片主动中止（`13,622` 次 / `115.73M` 字符 / `12,220.42 ms`），归类 **`HARNESS_12S_SAFETY_ABORT_NOT_BROWSER_FREEZE_OR_CRASH`**（超协议 `maxSourceBytes=64KB`） | 序列化 `5.06 MB`（因安全中止未测回环） | `1,432.68 ms` / 序列化 **`22.19 MB`** vs Delta `496.3 KB`（放大 **44.7x**） |
| **`256KB`** (`262,214 B`, 823 片) | 处理至第 `96` 片主动中止（`12,817` 次 / `105.61M` 字符 / `12,118.78 ms`），归类 **`HARNESS_12S_SAFETY_ABORT_NOT_BROWSER_FREEZE_OR_CRASH`** | 序列化 `4.77 MB`（因安全中止未测回环） | `17,430.47 ms` / 序列化 **`351.45 MB`** (`351,455,255 B`) vs Delta `2.02 MB`（按序列化体积推算放大 **174.4x**，非实测 TCP 字节） |

### 4.2 Baseline B / C Python 流式守卫 + 前端 `@openuidev/lang-core` 流式解析器
| 输入档位 | Python 流式 `"".join` + `authority_guard` 耗时 | Python 累计拼接字符数（放大倍数） | `@openuidev/lang-core` `sp.set()` 累计解析耗时 | `lang-core` 累计扫描字符数（放大倍数） |
| :--- | ---: | ---: | ---: | ---: |
| **`1KB`** | `3.66 ms` (+终帧 `1.58 ms`) | `5,357` (**`7.89x`**) | `0.79 ms` | `2,402` (**`2.77x`**) |
| **`4KB`** | `12.51 ms` (+终帧 `5.66 ms`) | `73,663` (**`28.27x`**) | `3.23 ms` | `26,642` (**`7.96x`**) |
| **`16KB`** | `49.50 ms` (+终帧 `22.96 ms`) | `1,140,923` (**`108.61x`**) | `22.55 ms` | `366,235` (**`27.19x`**) |
| **`64KB`** | `201.92 ms` (+终帧 `90.40 ms`) | `18,209,430` (**`431.42x`**) | `144.43 ms` | `5,725,485` (**`106.41x`**) |
| **`256KB`** | `922.70 ms` (+终帧 `365.27 ms`) | **`286,597,862` (`1,679.31x`)** | **`2,488.04 ms`**（单帧峰值 `29.47 ms`） | **`91,503,290` (`423.14x`)** |

**实证结论**：当输入从 `4KB` 增至 `256KB`（**64 倍**）时，Python 拼接字符数增长 **3,890 倍**（严格符合 $\approx 64^2 = 4,096$ 的 $\Theta(N^2)$ 二次方规律），前端 `@openuidev/lang-core` 扫描字符数增长 **3,434 倍**，耗时增长 **770 倍**。所谓“增量流式解析”在全链路上实为二次方复杂度。

---

## 5. `P00-05`：流式与终帧 Hotpatch 差异及用户输入丢失实测

1. **多行语句终帧截断对照**：
   - 输入：`root = Col([\n  Text("LineA"),\n  Text("LineB")\n])`
   - **Baseline B 实测输出**：流式期间拼接出完整多行文本，终帧 `verify_and_hotpatch_openui_program` 输出 **`root = Col([])`**（`truncatedMultilineChildrenLost = true`，流中已渲染的两行文字在流结束瞬间消失！）。
   - **Baseline C 实测输出**：终帧合并为单行 `root = Col([ Text("LineA"), Text("LineB") ])`（保留了子节点，但因与流式含 `\n` 文本前缀不同，`divergesAtStreamEnd = true`，触发 `sp.reset()` 全量重解析）。
2. **单行注释与未闭合括号**：含 `//` 注释与末尾缺 `])` 时，Baseline C 终帧重写均触发 `divergesAtStreamEnd = true`；字符串字面量内的 `"Price (¥5.50) // not a comment [ok]"` 经掩码保护未误删 `//`，但 `¥5.50` 被权威价格护栏统一替换为 `"实时锁定价"`。
3. **Playwright 浏览器 `event: done` 状态清零实测（严格区分 L1 夹具模拟 vs L4 正式页面实测）**：
   - **L1 测试宿主故障注入探针**（`simulateGuideDoneRemount: true`）：滑块初始值 `"100"` -> 流式期间用户拖至 `"165"` -> 追加分片保持 `"165"` -> 模拟重挂载后回退为 `"100"`（仅属故障注入模拟）；
   - **L4 未修改正式 `Guide.vue` (`/#/ai`) 真实页面实测**（`verify_formal_guide_d01.py` -> `results/v2/formal_guide_d01.json`）：在**完全未修改**的 Baseline B (`780e390a`) 与 Baseline C (`db568d0a`) 正式 SPA 导购页上完整记录 9 项生命周期字段——初始挂载于 `.is-streaming-row`（`blk-iui-drf_formal_d01`，`mounts=1`）-> 用户流中拖至 `"165"` -> 后续 `artifact_delta` 与 `artifact_locked` 均保持 `"165"` -> `event: done` 触发 `thinking: true -> false`，`.is-streaming-row` 卸载（`unmounts=1`）并挂载持久化消息 `art-1`（`mounts=2`），**最终可见滑块与文本均实测回退为 `"100"`（`REPRODUCED_STATE_WIPED_ON_DONE_REMOUNT`）**，真实页面截图见 `FORMAL_GUIDE_D01_baseline-{b,c}_{midstream_165,post_done}.png`。

---

## 6. `P00-06` & `P00-07`：动态逻辑边界与模型溯源核验

- **`P00-06` 实测正反例**：
  - **Baseline A QuickJS 正例**：`C01` 三滑块总预算 200 元比例锁定重分配在 QuickJS WASM 中先设 `S1=110`、锁定 `S2`、再设 `S1=100`，精确算出 `S1=100, S2=53, S3=47`（和恒等于 `200`）。
  - **OpenUI Lang 反例**：`Slider` 属性白名单实测仅为 `["value", "min", "max", "step", "label", "unit", "marks"]`（`hasOnChangeActionCallbackProp = false`）；在 `@Each` 内尝试 `@Set(r.target, 2)` 时，AST `args[0]` 解析为 `{"k": "Member"}` 而非 `StateRef`，点击无任何状态变化。
  - **OpenUI Lang 正例**：使用 `@Filter`、`@Count`、`@Sort` 与嵌套三元表达式的纯声明式筛选/权重计分树可正常解析并响应 `$var` 更新。
- **`P00-07` 静态与运行时链路核验**：
  - Baseline B Python 无 `effectiveModel` / `iuiFailoverUsed`；Baseline C Python 新增了这两个字段，但在主备切换时调用 `meta_sink.clear()`（`metaSinkClearedOnFailover = true`）；
  - **三套基线的 Java `AiEnginePort.java` 均检出 `javaAiEnginePortHardcodesDiagnosticsNull = true`**，证实模型真实性与降级标记尚未打通至前端与持久化层。

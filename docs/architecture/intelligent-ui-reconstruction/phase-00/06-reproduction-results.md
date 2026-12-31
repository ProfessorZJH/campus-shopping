# 06 — P00-01 至 P00-07 已知核心问题独立复现实验与精确事件序列

> **复现脚本与原始机器可读证据**：
> - 执行命令：`python scripts/intelligent-ui-reconstruction/phase-00/reproduce_p00_issues.py`
> - 子解析器基准：`node scripts/intelligent-ui-reconstruction/phase-00/measure_js_parsers.mjs`
> - 完整输出文件：`scripts/intelligent-ui-reconstruction/phase-00/results/p00_reproductions.json`（含全部 5 种分片模式的完整逐事件序列与 `1KB–256KB` 多档测量原始数据）（`[Cat-D]`）。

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

### 4.1 Baseline A 服务端编译器（`IncrementalCompilerSession.pushChunk`）
| 输入档位 | 活跃未闭合根容器 `<Stack>` 模式：总耗时 / 重解析字符放大倍数 | 已闭合多块模式：总耗时 / 累计全量 `ProgramUpdate` 传输量 vs `BlockDelta` 传输量 |
| :--- | :--- | :--- |
| **`1KB`** (`1,070 B`, 4 片) | `11.98 ms`（单帧最大 `4.23 ms`，重解析 `2,399` 字符 = **`2.78x`**） | `4.27 ms` / 全量 `14.9 KB` vs Delta `8.1 KB` |
| **`4KB`** (`4,112 B`, 13 片) | `47.26 ms`（单帧最大 `8.50 ms`，重解析 `23,275` 字符 = **`7.04x`**） | `8.11 ms` / 全量 `119.0 KB` vs Delta `31.3 KB` |
| **`16KB`** (`16,397 B`, 52 片) | `511.93 ms`（单帧最大 `28.59 ms`，重解析 `352,633` 字符 = **`26.76x`**） | `32.38 ms` / 全量 `1.48 MB` vs Delta `124.1 KB` |
| **`64KB`** (`65,537 B`, 206 片) | **在第 181 片触发 `12,120 ms` 安全上限中止！**（单帧达 `180.6 ms`，重解析 `4.22M` 字符 = **`80.08x`**，且超出协议 `maxSourceBytes=64KB`） | `244.95 ms` / 全量 **`22.19 MB`** vs Delta `496.3 KB`（Python 丢弃 Delta 放大 **44.7x** 带宽！） |
| **`256KB`** (`262,214 B`, 823 片) | **在第 181 片触发 `12,117 ms` 安全上限中止！**（$O(N^3)$ 灾难性退化） | `3,069.76 ms` / 全量 **`351.45 MB`** vs Delta `2.02 MB`（带宽放大 **174.4x**！） |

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
3. **Playwright 浏览器 `event: done` 状态清零探针**（`p00_05_done_remount_state_probe`）：
   - 滑块初始值 `"100"` -> 流式期间用户拖至 `"165"` -> 追加后续流式分片后仍保持 `"165"` -> 模拟 `Guide.vue` `event: done` 切换块 ID（`blk-iui-drf_* -> art-1`）重挂载后，滑块值立即回退为 **`"100"`**（`userStateWipedOnDoneRemount = true`，截图见 `D01_baseline-c_midstream_165_preserved.png` 与 `D01_baseline-c_post_done_remount_wiped_to_100.png`）。

---

## 6. `P00-06` & `P00-07`：动态逻辑边界与模型溯源核验

- **`P00-06` 实测正反例**：
  - **Baseline A QuickJS 正例**：`C01` 三滑块总预算 200 元比例锁定重分配在 QuickJS WASM 中先设 `S1=110`、锁定 `S2`、再设 `S1=100`，精确算出 `S1=100, S2=53, S3=47`（和恒等于 `200`）。
  - **OpenUI Lang 反例**：`Slider` 属性白名单实测仅为 `["value", "min", "max", "step", "label", "unit", "marks"]`（`hasOnChangeActionCallbackProp = false`）；在 `@Each` 内尝试 `@Set(r.target, 2)` 时，AST `args[0]` 解析为 `{"k": "Member"}` 而非 `StateRef`，点击无任何状态变化。
  - **OpenUI Lang 正例**：使用 `@Filter`、`@Count`、`@Sort` 与嵌套三元表达式的纯声明式筛选/权重计分树可正常解析并响应 `$var` 更新。
- **`P00-07` 静态与运行时链路核验**：
  - Baseline B Python 无 `effectiveModel` / `iuiFailoverUsed`；Baseline C Python 新增了这两个字段，但在主备切换时调用 `meta_sink.clear()`（`metaSinkClearedOnFailover = true`）；
  - **三套基线的 Java `AiEnginePort.java` 均检出 `javaAiEnginePortHardcodesDiagnosticsNull = true`**，证实模型真实性与降级标记尚未打通至前端与持久化层。

# 15 — 真实浏览器交互验收证据（Playwright + Chromium）

## 1. 验收链路与防作弊边界

- **`[OPENAI_PUBLIC_FACT]`**：模型生成的交互逻辑在客户端隔离运行时内响应用户输入并实时更新结构化 UI 状态，且在流式生成期间保留用户已完成的操作。
- **`[ENGINEERING_INFERENCE]`**：仅在 Node 进程中模拟事件调用不足以证明浏览器同源 WASM 加载、Dedicated Web Worker 线程边界与真实 DOM 输入事件映射均已闭环。
- **`[PROJECT_DECISION]`**：本阶段使用 `Playwright 1.66.1` 驱动真实 `Chromium 148.0.7778.96` 访问本地薄验收宿主（[thinBrowserHostServer.mjs](../../../../scripts/intelligent-ui-reconstruction/phase-03/src/thinBrowserHostServer.mjs) + [hostApp.mjs](../../../../scripts/intelligent-ui-reconstruction/phase-03/harness/hostApp.mjs)），执行完整无捷径链路：

```mermaid
sequenceDiagram
  participant PW as "Playwright Chromium Input"
  participant DOM as "Thin DOM Host (Zero Business Math)"
  participant P02 as "Real Phase 02 Compiler (/api/compile-envelopes)"
  participant WW as "Dedicated Web Worker (netLock=true)"
  participant QJS as "QuickJS-NG 0.12.1 WASM (528,551 B)"

  DOM->>P02: "POST rawSource -> JSON BlockPatchEnvelope[]"
  P02-->>DOM: "Authentic FNV-1a64 BlockPatchEnvelope stream"
  DOM->>WW: "applyPatchEnvelope(envelope)"
  WW->>QJS: "Incremental fragment compile & INIT_ONCE state"
  QJS-->>DOM: "SafeRuntimeEvaluationOutput (EvaluatedUiNode[])"
  PW->>DOM: "Real mouse click / range input / text fill / checkbox toggle"
  DOM->>WW: "dispatchEvent(eventId, deliveryMode, payload)"
  WW->>QJS: "2PC STAGE_EVENT_TX -> Topological Derived -> COMMIT/ABORT"
  QJS-->>DOM: "Updated EvaluatedUiNode[] & receipt"
```

### 真实 WASM 与 Worker 隔离实测身份（来自 [browser-behavior-report.json](../../../../scripts/intelligent-ui-reconstruction/phase-03/results/browser-behavior-report.json)）

- **浏览器内核**：`Chromium 148.0.7778.96`（`pageErrorCount = 0`）
- **同源网络加载证据**：`GET /dist/browser/emscripten-module.wasm` -> `HTTP 200`（`Content-Type: application/wasm`，`528,551` bytes，`wasmMagicVerified: true`）
- **QuickJS-NG C 内核横幅**：`QuickJS-ng memory usage -- 0.12.1 version, 32-bit, Little Endian, malloc limit: 16777216`
- **Worker 启动后全局自锁**：`workerGlobalNetworkLocked = true`，`workerGlobalStorageLocked = true`
- **宿主/Worker V8 直接执行模型代码次数**：`hostRealmModelCodeExecutions = 0`
- **独立判分器**：所有预期值均由与被测程序完全解耦的 [independentOracles.mjs](../../../../scripts/intelligent-ui-reconstruction/phase-03/src/independentOracles.mjs) 计算，薄宿主 `hostApp.mjs` 不含任何预算重分配、拼单分摊、撤销栈、多维打分或满减运费公式。

---

## 2. 六大冻结核心用例与流中百帧状态保护实测结果

| 用例 ID | 场景定义（Phase 00 冻结语料） | 真实浏览器多步交互序列 | 独立 Oracle 校验结果 | 截图证据 |
| :--- | :--- | :--- | :--- | :--- |
| **`C01`** | 200 元三项比例联动预算滑块与锁定 | 初始 `[80,70,50]` -> 滑块0拖至 `120` 得 `[120,47,33]` -> 锁定项1(`47`)后滑块0拖至 `100` 得 `[100,47,53]` -> 越界输入 `195` 自动夹紧得 `[153,47,0]` -> 解锁并置双零权重后滑块2由 `200` 拖至 `100` 等分回退得 `[50,50,100]` | **PASS**（全程恒等 `¥200.00`，`1440px` 横向溢出 `0px`） | `C01-before.png`, `C01-after.png` |
| **`C02`** | 宿舍 7 人饮品全员均摊 + 零食勾选均摊 | 初始 4 人勾选零食（`¥25.00` vs `¥10.00`）-> 新增第 5 人勾选（`¥22.00` vs `¥10.00`）-> 饮品调至 `105`（`¥27.00` vs `¥15.00`）-> 零食调至 `90`（`¥33.00` vs `¥15.00`）-> 全部取消零食勾选（0 人防除零，全员 `¥15.00`） | **PASS**（5 步中间态与终态精确匹配） | `C02-after.png` |
| **`C03`** | 不可变快照撤销/重做购物方案栈 | 初始 `¥23.00` -> 填入并添加“每日坚果 `12.5`”得 `¥35.50` -> 首项 `+` 得 `¥37.50` -> 删除次项得 `¥26.50` -> 连续两次点击“撤销”回到 `¥37.50`、`¥35.50` -> 点击“重做”回到 `¥37.50` -> 再次“撤销”后执行新修改（次项 `+` 得 `¥41.00`） | **PASS**（新编辑后重做分支立即清空，`redoDisabled = true`，历史零共享引用污染） | `C03-before.png`, `C03-after.png` |
| **`C04`** | 受控只读 `catalog` 4-SKU 多维加权实时重排 | 注入 Phase 00 冻结 4 款 SKU（水 `¥2/0g`、乌龙茶 `¥5.5/0g`、纯牛奶 `¥18.9/48g`、风干牛肉干 `¥22.5/42g`）：权重 `(80,20)` 农夫山泉第 1(`72.9`) -> 切换 `(10,90)` 纯牛奶第 1(`91.6`)、牛肉干第 2(`78.8`) -> `(50,50)` -> `(0,0)` 边界 | **PASS**（真实 `<table> tbody tr` 4 步排名与综合分全部匹配） | `C04-price-first.png`, `C04-protein-first.png` |
| **`H03`** | 非线性阶梯满减(`100-10/200-30/300-65`) vs 85 折封顶 `¥45` + 折后 `<¥99` 运费与免邮卡 | 初始 `(0,1,1)` 原价 `¥115`（B 折后 `97.75<99` 加 `¥6` 运费得 `¥103.75` 仍优于 A `¥105.00`）-> `(0,2,1)` 原价 `¥205`（B `¥174.25` 胜 A `¥175.00`）-> `(1,1,2)` 原价 `¥300`（B 封顶 `45` 实付 `¥255.00`，A 满减 `65` 实付 `¥235.00` 反超）-> 清空购物车得双 `¥0.00` -> 单台灯 `¥90` 无卡 `¥96/¥82.50` vs 勾选免邮卡 `¥90/¥76.50` | **PASS**（反静态预输出检查通过，6 组边界输入全部精确匹配） | `H03-before.png`, `H03-after.png` |
| **`F04`** | 异常/150ms 死循环超时检查点恢复与后续流式追加 | 流中暂停于首卡 -> 点击 `+1` 得 `2` -> 点击抛错按钮（脏写 `999` 被回滚，`0.2 ms < 15 ms`，保持 `2`）-> 点击 `while(true){}` 死循环按钮（`150.6 ms` 触发中断，回滚耗时 `0.1 ms < 15 ms`，保持 `2`）-> 立即点击健康按钮升至 `3`（零僵尸 UI）-> 继续推入后续流式补丁生成第二张卡片并点击 `+5` 升至 `15` | **PASS**（首卡保持 `3` 不重置，新卡正常交互，诊断栏清晰展示 `IUI-RT-CPU-008`） | `F04-recovered.png` |
| **`STREAM_100+`** | 流式未结束前交互 + 后续 >100 个增量补丁 | 细粒度流式分片（18B）在滑块就绪瞬间暂停，浏览器内将 `count` 从 `0` 拖至 `7`，随后连续推入剩余 **`314`** 个 `BlockPatchEnvelope` 直至 `EOF_NORMAL` | **PASS**（最终 `count = 7`，`stateInitializerCallCount = 1`，`390x844` 窄屏横向溢出 `0px`，会话销毁后 `liveHandleCount = 0`） | 见报告 JSON |

---

## 3. 复现命令与原始产物路径

- **执行命令**：
  ```bash
  node scripts/intelligent-ui-reconstruction/phase-03/src/run_playwright_browser_acceptance.mjs
  ```
- **机器可读报告**：[browser-behavior-report.json](../../../../scripts/intelligent-ui-reconstruction/phase-03/results/browser-behavior-report.json)
- **关键交互前后截图目录**：`scripts/intelligent-ui-reconstruction/phase-03/results/screenshots/`（共 10 张 PNG 实测截图）

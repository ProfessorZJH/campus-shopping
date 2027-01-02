# 03 · 层次化节点身份体系、作用域隔离与动态碰撞根治

## 1. 五类身份域的严格区分 `[ENGINEERING_INFERENCE]` + `[PROJECT_DECISION]`

在流式生成式 UI 系统中，混用编译期路径、逻辑协调身份、状态槽身份与宿主 DOM 引用是造成状态串用与流结束卸载的根本原因。本阶段在类型与运行时层面严格隔离五类身份域（见 [`scopedIdentity.ts`](../../../../packages/intelligent-ui-reconciler/src/identity/scopedIdentity.ts)）：

| 身份域 | 类型 / 结构定义 | 生命周期与职责边界 |
| :--- | :--- | :--- |
| **① 编译器节点标识** | `CompilerNodeId` (`EvaluatedUiNode.nodeId`) | 编译器与运行时求值产出的语法/动态路径标识；仅作为输入溯源与二级反查键，不直接充当跨帧复用主键 |
| **② Reconciler 逻辑节点身份** | `ScopedNodeId` (`Map<ScopedNodeId, NodeEntry>` 主键) | 由经双射转义的 `parentScopedNodeId` + 节点类别/组件类型 + 类型化 `LocalKey`（或未键控槽位 + 重复消歧序号）递归构成；决定逻辑节点匹配与跨父彻底隔离 |
| **③ 运行时状态身份** | `StateIdentity` 五元组 `(tenantId, conversationId, messageId, instanceId, stateNamespace)` + `stateDeclarationId` (`state::<scopeId>::<name>`) | 决定 QuickJS-NG 沙箱内状态槽与派生槽归属；跨租户、跨会话、跨消息、跨实例绝对隔离 |
| **④ 原生渲染器实例身份** | `RendererInstanceId` (`ri::<sessionId>::g<mountedGeneration>::n<instanceSeq>`) | 单调分配的平台无关原生控件实例令牌；原位属性更新与 `MOVE_NODE` 重排时**保持不变**，`REPLACE_NODE` 或删除后再插入相同 Key 时**强制轮换** |
| **⑤ 浏览器 DOM 实例身份** | 宿主侧 `HTMLElement` / Vue 组件实例引用 | 严格限制在平台适配器（如 `vue3PatchHostApp.mjs`）内部 `Map<RendererInstanceId, HTMLElement>`，**严禁**进入 Reconciler 或 `iui-ui-patch/1.0` JSON 负载 |

---

## 2. 双射转义编码与类型感知 Key 规范 `[PROJECT_DECISION]`

### 2.1 算法契约

- **输入**：父节点 `parentScopedNodeId`、`nodeKind`、`componentType`、原始 `localKey`（`string | number | null`）、原始 `localKeyType`、同父兄弟扫描计数器。
- **输出**：唯一、无分隔符注入歧义的 `ScopedNodeId` 或类型化拒绝诊断 `IUI-RC-KEY-001`。
- **复杂度**：$O(|k| + |\text{parent}|)$ 时间与空间；`Map<ScopedNodeId, NodeEntry>` 查找、插入、删除平均复杂度 $O(1)$。
- **不变量**：
  1. `encodeBijectiveSegment` 对 `%`, `/`, `:`, `|`, `#`, `$`, 空格及 ASCII 控制字符执行确定性十六进制 `%XX` 双射转义（`decodeBijectiveSegment(encodeBijectiveSegment(s)) === s`），绝不采用裸字符串拼接。
  2. 区分数值型与字符串型同名 Key：数字 `1` 编码为 `n:1`，字符串 `"1"` 编码为 `s:1`，字符串 `"n:1"` 编码为 `s:n%3A1`，三者两两互不碰撞。
  3. 完整支持 `/`, `:`, `::`, `.`, 空格、中文、多码点 Emoji（如 `👨‍👩‍👧‍👦`）、组合音标字符（如 `e\u0301`）以及最大长度 `512` UTF-16 码元的合法 Key。
- **失败条件与恢复**：
  - 非法 Key 类型（`boolean`、`object`、数组、函数、`NaN`、`±Infinity`）、含 `\u0000`、含孤立 UTF-16 代理项（lone surrogate）或超过 `maxLocalKeyLength`（默认 `512`）的节点将被拒绝为局部 `error` 占位节点并发出 `IUI-RC-KEY-001`，不中断整棵健康 UI 树。
- **同父重复兄弟 Key 消歧**：
  - 当同一父节点下出现第 $m \ge 1$ 个重复的类型化 Key 时，自动追加 `#dup:m` 消歧槽并发出可定位诊断 `IUI-RC-DUP-KEY-002`（携带 `compilerNodeId`、`programRevision`、`runtimeRevision`、`sourceSpan`），**绝不静默覆盖第一个健康兄弟节点的状态或事件绑定**。
- **无 Key（Unkeyed）节点匹配与保守失效规则**：
  - 无显式 `key` 的静态节点按 `(parentScopedNodeId, componentType/nodeKind, unkeyedOriginSlot)` 在同父同槽位稳定匹配。
  - 当同一父容器下包含无 `key` 的交互控件（`Input`、`Slider`、`Checkbox`、`Select` 等）且同级子节点总数发生结构增删偏移时，由于缺乏跨位置语义身份证明，Reconciler 保守清除该无 `key` 控件未绑定的瞬态焦点/光标缓存并发出 `IUI-RC-UNKEYED-003` 提示诊断，防止旧槽位瞬态输入错位灌入新兄弟业务项。

---

## 3. 动态 `text` / `fragment` 身份碰撞修复（Section 5 闭环）`[PROJECT_DECISION]`

### 3.1 修复前真实碰撞根因与失败证据

在 Phase 03 基准提交 `8776c8a3bec64c4ed232c452892ac7507ae22fa9` 上运行探针 [`reproduce_pre_fix_dynamic_collision.mjs`](../../../../scripts/intelligent-ui-reconstruction/phase-04/src/reproduce_pre_fix_dynamic_collision.mjs)，实测保存的修复前失败现场 [`pre-fix-dynamic-collision-reproduction.json`](../../../../scripts/intelligent-ui-reconstruction/phase-04/results/pre-fix-dynamic-collision-reproduction.json) 记录了三类真实碰撞：

1. **同深度跨父动态文本碰撞**：两个兄弟 `<Card key="left">` 与 `<Card key="right">` 各自渲染 `{leftText}` 与 `{rightText}`，均产出完全相同的 `nodeId = "block:ui-1/dynText:4:0"`。
2. **同深度跨父动态 Fragment 碰撞**：两个兄弟容器各自返回动态 Fragment，均产出 `block:ui-1/dynFrag:3:0` 与内部 `block:ui-1/Fragment:0/Text:0`（`9` 个节点仅剩 `6` 个唯一 ID）。
3. **多层 `.map()` 嵌套碰撞与 `changedNodeIds` 漏报**：外层分组 `.map()` 套内层条目 `.map()` 时，不同分组第 0 项的动态文本全部碰撞为 `"block:ui-1/dynText:5:0"`，且状态更新后 `afterBumpChangedNodeIds` 为空数组 `[]`。

### 3.2 外科手术修复方案与修复后验证

我们在严格限制变更范围的前提下对 `packages/intelligent-ui-runtime` 进行了 4 文件最小修复：

1. [`runtimeSessionEngine.ts`](../../../../packages/intelligent-ui-runtime/src/program/runtimeSessionEngine.ts)：调用沙箱 `EVAL_RENDER` 时传入真实宿主 `parentNodeId` 与表达式槽 `exprNodeId`；`convertDynamicVNode()` 以真实 `actualParentNodeId` + 双射转义段生成层次化子节点 `nodeId` 与 `parentScopePath`；新增递归 `recordDynamicSubtreeFingerprints()` 为全部动态后代登记细粒度指纹。
2. [`quickjsAbiBootstrap.ts`](../../../../packages/intelligent-ui-runtime/src/abi/quickjsAbiBootstrap.ts)：`rerootDynamicSubtree()` 递归贯穿 `element`、`fragment`、`text` 三类动态 VNode，保留 `localKeyType`（`s$...` vs `n$...`），并对动态 `.map()` 同父重复 Key 追加 `#dup$...` 消歧，避免 `capture.eventsMap` 后写覆盖前写。

修复后复跑同一探针（[`post-fix-dynamic-collision-verification.json`](../../../../scripts/intelligent-ui-reconstruction/phase-04/results/post-fix-dynamic-collision-verification.json)）及 [`identityAndCollision.test.ts`](../../../../packages/intelligent-ui-reconciler/tests/identityAndCollision.test.ts)，全部 8 类验证场景（跨父同位动态 text、跨父同位动态 fragment、多层 `.map()` 嵌套、同级重排、动态文本更新、fragment 内部插删、合成闭合转正式闭合、重复 Key 与无 Key 混合）实现 **`0` 碰撞**。

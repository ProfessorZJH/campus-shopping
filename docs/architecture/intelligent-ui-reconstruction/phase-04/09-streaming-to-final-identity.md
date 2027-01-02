# 09 · 流式到终态身份连续性与 `Guide.vue` 零重挂载机制

## 1. 正式商城 `Guide.vue` 流结束重挂载清零的三处真实根因 `[PROJECT_DECISION]`

通过对正式商城 [`frontend/src/pages/Guide.vue`](../../../../frontend/src/pages/Guide.vue)、[`frontend/src/components/GuideConversation.vue`](../../../../frontend/src/components/GuideConversation.vue) 与 [`frontend/src/components/genui/GenUiBlockList.vue`](../../../../frontend/src/components/genui/GenUiBlockList.vue) 的逐行源码追踪，我们定位了 Phase 00 `P00-05` / `D01`（滑块调至 `165` 后在 `done` 瞬间被重置回 `100`，实测 `mounts=2, unmounts=1`）的三处精确源码根因：

1. **根因一（双分支互斥渲染导致整行 DOM 卸载重挂）**：
   `GuideConversation.vue` 将已持久化消息放在 `v-for="message in messages"` 分支渲染，而将正在流式生成的回复放在另一条独立的 `v-if="thinking" class="is-streaming-row"` 分支渲染。当 SSE `event: done` 到达、`thinking` 从 `true` 翻转为 `false` 并向 `messages` 推入正式消息对象时，Vue 3 必然卸载整棵 `.is-streaming-row` 子树并从零挂载一条新的消息行。
2. **根因二（流式块临时 ID 与服务端落库块 ID 直接替换组件 `:key`）**：
   流式阶段 `Guide.vue` 生成临时块标识 `block.id = "blk-iui-" + draftId`；`done` 事件到达时直接替换为服务端落库标识 `"art-1"`。由于 `GenUiBlockList.vue` 使用 `:key="block.id"`，即便在同一列表内也会触发 Vue 强制销毁旧组件实例并重新挂载新实例。
3. **根因三（流中交互归属禁用与 `done` 落库默认状态回写）**：
   流式分支硬编码 `:active-owner="false"`，且 `Guide.vue` 在处理 `done` 载荷时用服务端初始草稿默认值重新覆盖本地 `selectedIds` / `itemQuantities`。

---

## 2. 五类会话与消息标识的严格解耦 `[PROJECT_DECISION]`

[`MessageIdentityCoordinator`](../../../../packages/intelligent-ui-reconciler/src/lifecycle/messageIdentityCoordinator.ts) 将原本混为一谈的消息/块 ID 拆分为五类职责正交的标识：

| 标识名称 | 示例格式 | 变化规律与职责 |
| :--- | :--- | :--- |
| **① 逻辑消息 ID** (`logicalMessageId`) | `turn::conv-1::1` | 在流式首包创建时即确定，**跨 `STREAMING -> PERSISTED_FINAL` 全生命周期恒定不变**；作为消息行组件的唯一稳定 Vue `:key` |
| **② SSE 流式临时标识** (`ephemeralStreamId`) | `stream-msg-101` | 仅作为流式传输通道期间的路由别名索引；`done` 后退居历史别名映射表，绝不充当 UI 组件 `:key` |
| **③ 服务端持久化消息 ID** (`persistedServerMessageId`) | `msg-db-9001` | `done` 落库后作为元数据原地附加（`record.persistedServerMessageId`）并建立双向 O(1) 反查，**零变更 `logicalMessageId`** |
| **④ UI 组件实例 ID** (`uiComponentInstanceId`) | `uiblk::turn::conv-1::1::intelligent_ui::0` | 按块在回答流中的稳定槽位分配；当流式临时块 `blk-iui-drf_1` 在 `done` 时关联至服务端 `art-1`，仅原地更新 `persistedServerBlockId = "art-1"`，**`:key="block.uiComponentInstanceId"` 恒定不变** |
| **⑤ Runtime Session ID** (`runtimeSessionId`) | `rt-sess-101` | QuickJS-NG 沙箱会话主键，跨 `done` 连续存活，不重建沙箱、不二次执行初始化器与事件 |

---

## 3. 真实 Vue 3 生命周期验证结果与 Phase 06 生产切流边界 `[PROJECT_DECISION]`

### 3.1 本阶段已实测验证的最小真实集成路径

在真实 Chromium `148.0.7778.96` + 正式项目同版本 `vue@3.5.45` + Dedicated Web Worker + QuickJS-NG `0.12.1` WASM 宿主 [`vue3PatchHostApp.mjs`](../../../../scripts/intelligent-ui-reconstruction/phase-04/harness/vue3PatchHostApp.mjs) 中，我们采用与 `GuideConversation.vue` 对齐的统一 `v-for="turn in appState.turns" :key="turn.logicalMessageId"` 与内层 `v-for="blk in turn.blocks" :key="blk.uiComponentInstanceId"` 结构执行了场景 **`B01`** 与 **`B30`**（详见 [`browser-acceptance-report.json`](../../../../scripts/intelligent-ui-reconstruction/phase-04/results/browser-acceptance-report.json)）：

- 滑块初始 `100`，模型流式持续输出尾部 Markdown 期间用户真实指针拖动至 `165`（输入框焦点停留在备注框 `"北门自提"` 光标位置 `2`），随后触发服务端 `done`（`stream-b30-temp` + `blk-iui-drf_b30` 晋升为 `msg-persisted-99030` + `art-1`）：
  - **Vue `TurnRow` 生命周期计数**：`turnMounts === 1`, **`turnUnmounts === 0`**；
  - **Vue `UiBlockShell` 生命周期计数**：`blockMounts === 1`, **`blockUnmounts === 0`**；
  - **组件实例 UID 与原生 DOM 节点引用**：晋升前后 `wrapperEl === prevWrapperEl`、`sliderInputEl === prevSliderInputEl`、`noteInputEl === prevNoteInputEl` 全部为 `true`；
  - **焦点、光标与用户状态**：`document.activeElement === noteInputEl`、`selectionStart === 2`、滑块值保持 `165`、零二次事件执行、零额外产生 `CommerceDraftIntent`。

### 3.2 诚实边界声明（严守 Gate O）

依据阶段路线图与 **Gate O（不得提前切换正式商城默认生成式 UI 引擎）**：
- 本阶段**未修改** `frontend/src/pages/Guide.vue` 与 `frontend/src/components/GuideConversation.vue` 的线上默认 OpenUI 生产分支，确保正式商城现有生产流量零风险、零扰动。
- 将 `GuideConversation.vue` 的双分支合并为统一 `logicalMessageId` 列表并在特性开关后接入新引擎全链路，属于 **Phase 06（端到端流式生成与提前交互）** 与 **Phase 09（正式校园业务集成）** 的既定工程边界，本报告绝不虚报已完成线上 `Guide.vue` 默认引擎切换。

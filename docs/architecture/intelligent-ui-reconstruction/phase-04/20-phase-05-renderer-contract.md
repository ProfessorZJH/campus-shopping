# 20 · Phase 05 原生 Vue 3 原子组件与 Renderer 交接契约

## 1. 交接定位 `[PROJECT_DECISION]`

Phase 04 已冻结平台无关的 **`iui-ui-patch/1.0`** 协议与四层交互状态仲裁边界。**Phase 05（原子组件与视觉设计系统）** 将在不修改 `packages/intelligent-ui-reconciler` 核心协调逻辑、且**不提前切换线上默认 OpenUI 引擎**的前提下，建设消费 `iui-ui-patch/1.0` 的完整 **Vue 3 原生原子组件库（29 个启用原语 × 商城 7 套皮肤 CSS Tokens）**。

---

## 2. Phase 05 Vue 3 Native Patch Renderer 必须遵守的六项契约不变量 `[PROJECT_DECISION]`

1. **以 `RendererInstanceId` 为唯一原生实例锚点**：
   - 收到 `MOUNT_NODE` / `INSERT_NODE` 时创建对应 Vue 3 原子组件/DOM 实例并绑定 `node.rendererInstanceId` 与 `node.mountedGeneration`；
   - 收到 `MOVE_NODE` 时必须移动既有实例（或保持同一 `:key="node.rendererInstanceId"`），**严禁销毁重挂**；
   - 收到 `REPLACE_NODE` 或 `REMOVE_NODE` 时彻底释放 `disposedRendererInstanceIds` 中的全部本地状态与 DOM 监听。
2. **严格执行 `UPDATE_PROPS.interactionHints` 瞬态保护指令**：
   - 当 `preserveFocus === true` 或原生控件当前为 `document.activeElement` 时，更新受控属性与移动同级节点不得丢失焦点；
   - 当 `preserveSelection === true` 时，文本类控件更新非冲突属性后必须保持 `[selectionStart, selectionEnd, selectionDirection]`；
   - 当 `preserveComposition === true`（`isComposing`）或 `preservePointerCapture === true` 时，严禁在手势/拼音尚未结束前强写 DOM `.value` 打断原生输入流。
3. **事件上行必须完整回传六元组定位凭证**：
   所有用户交互事件向 `ReconcilerSessionManager.validateAndPrepareEventDispatch()` 提交时，必须原样携带：
   `{ sessionId, scopedNodeId, rendererInstanceId, mountedGeneration, eventName, eventId, payload, clientDedupKey }`。
4. **流式渐进闭合无感过渡（`TRANSITION_COMPLETION`）**：
   组件从 `completionStatus: 'AUTO_CLOSED_SYNTHETIC'` 过渡到 `'COMMITTED'` 时仅移除流式占位脉冲修饰样式，不得触发组件重新挂载或状态重置。
5. **版本缺口与原生异常自愈（`FULL_SNAPSHOT_RECOVERY`）**：
   Renderer 侧必须校验连续 `baseRevision -> targetRevision`；一旦检测到缺口或本地渲染异常，立即请求并消费 `createFullSnapshotRecoveryBatch(sessionId)` 全量重同步。
6. **零内联危险 HTML 与设计系统 Token 约束**：
   29 个启用原子组件全部采用语义化 Props（间距、色调、尺寸枚举）映射至商城 7 套皮肤 CSS 变量，严禁暴露 `v-html` / `innerHTML`，并确保 `1440×900`（浅色/深色）、`390×844`、`360×800` 四视口 `0px` 横向溢出。

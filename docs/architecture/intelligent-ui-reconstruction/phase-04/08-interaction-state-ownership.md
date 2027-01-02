# 08 · 四层用户交互状态所有权与因果冲突仲裁机制

## 1. 四类状态的严格划分（无第二套竞争业务状态系统）`[OPENAI_PUBLIC_FACT]` + `[PROJECT_DECISION]`

OpenAI 公开指出模型持续流式演进 UI 时必须保留用户已调整的交互状态 `[OPENAI_PUBLIC_FACT]`。为在不建立与 Runtime 争夺控制权的第二套业务状态存储的前提下实现这一能力，[`InteractionStateArbiter`](../../../../packages/intelligent-ui-reconciler/src/interaction/interactionStateArbiter.ts) 将界面状态严格划分为四层 `[PROJECT_DECISION]`：

| 层级 | 名称 | 权威所有者 | 典型代表 | 优先级与生命周期 |
| :---: | :--- | :--- | :--- | :--- |
| **Tier A** | 模型声明默认值 | 模型源码 / 编译器初始字面量 | `state(100)`、未绑定受控状态前的默认属性 | 最低优先级；仅在首次初始化且无 Tier B/C 提交时生效 |
| **Tier B** | Runtime 已提交程序状态 | QuickJS-NG WASM 隔离运行时（单调 `runtimeRevision`） | 用户操作提交后的 `budget = 165`、联动重算值、Reset 重置值、Undo/Redo 栈顶值 | **唯一权威业务状态源**；凡满足因果水位线且无同属性在途 Tier C 护盾的更新一律生效 |
| **Tier C** | 用户正在进行的临时交互状态 | `InteractionStateArbiter` 在途瞬态窗口 | 中文 IME `isComposing` 拼音缓冲、Pointer Capture 拖动中值、已发出但未收到 Worker 回执的 `pendingDispatchSeq` | 仅在活跃手势/组合输入或未确认 `dispatchSeq` 的短因果窗口内屏蔽旧快照回写；一旦回执到达或回滚即刻释放 |
| **Tier D** | 平台原生组件的瞬时 UI 状态 | 平台原生控件 + Reconciler 元数据镜像 | `document.activeElement` 焦点、`selectionStart/End` 光标选区、局部 `scrollTop/Left`、折叠展开态 | 随 `RendererInstanceId` 实例连续性跨 `UPDATE_PROPS` 与 `MOVE_NODE` 保持 |

---

## 2. 12 类并发冲突消解规则矩阵 `[PROJECT_DECISION]`

| 冲突编号 | 并发与故障场景 | 仲裁规则与因果判定条件 | 实测验证覆盖 |
| :---: | :--- | :--- | :--- |
| **1** | 流式快照晚于用户点击到达 | `output.runtimeRevision < minCausalRuntimeRevision` → 整批拒绝（`IUI-RC-STALE-006`），严禁旧快照覆盖新操作 | `B15`, `M12`, `M13` |
| **2** | 模型默认值与用户已提交值冲突 | 用户事件已在 QuickJS 提交（推进 `state()` 槽与 `minCausalRuntimeRevision`），后续流式片段不重跑初始化器，Tier B 输出用户已提交值 `165` | `B01`, `D01`, `M23` |
| **3** | 事件已提交但 UI 管道存在滞后快照 | 因果水位线按已确认回执的 `runtimeRevision` 单调推进，低于水位线的滞后帧全部丢弃 | `B15`, `B27` |
| **4** | 用户连续输入或中文 IME 期间其他属性变化 | `isComposing === true` 或该控件自身 `pendingDispatchSeq !== null` 时，仅屏蔽受控 `value` 不被旧值回写，同时允许 `label`/`placeholder` 等非冲突属性正常 `UPDATE_PROPS` 并保持焦点与光标偏移 | `B02`, `B03`, `B04`, `M24`–`M26` |
| **5** | 模型增加同级兄弟节点 | 双端前缀/后缀锚点插入 `INSERT_NODE`，已有控件 `RendererInstanceId` 不变，焦点、选区与已选值零抖动 | `B02`, `B06` |
| **6** | 模型重新排序同级组件 | LIS 发出最小 `MOVE_NODE`，宿主使用原生 DOM 节点移动并恢复焦点/选区，勾选与输入状态完整跟随 Key | `B05`, `B09`, `B29` |
| **7** | 同一位置/同 Key 出现不同组件类型 | `isCompatibleNodeType === false` → 发出 `REPLACE_NODE`，清理旧实例 Tier C/D 记录，严禁将旧类型瞬态值强灌入新组件 | `B11`, `M03` |
| **8** | Runtime 事件事务异常或超时回滚 | `acknowledgeEventReceipt({ status: 'ROLLED_BACK' })` 立即清空乐观 Tier C 缓存并置 `needsRollbackPropResync = true`，强制下一批次将权威 Tier B 回滚值重推回原生控件 | `B16`, `B28` |
| **9** | Worker 崩溃重启恢复 | `completeWorkerRecovery('WORKER_RESTART')` 保留已挂载 DOM 实例与 Tier B 检查点状态，仅安全终止半途未完成的 IME/Pointer 拖拽手势，绝不重放已提交点击 | `B17`, `M28` |
| **10** | 消息流生成完成（`SSE done`） | `TRANSITION_COMPLETION` + `MessageIdentityCoordinator.promoteStreamingTurnToPersisted` 原子晋升，零卸载保持全部状态 | `B01`, `B30`, `M22` |
| **11** | 恢复已保存会话 | 按历史打开策略加载已提交 Tier B 快照与可序列化视图状态，不伪造瞬时焦点或半途手势 | 单测 `patchProtocolAndGenerality.test.ts` |
| **12** | 节点被合法删除（及后续同 Key 重建） | `removeSubtree` 彻底删除 Tier C/D 记录并吊销旧事件代际；后续同 Key 重新插入分配新 `mountedGeneration`，绝不继承已删旧实例瞬态残留 | `B18`, `B19`, `M09`–`M11` |

> [!NOTE]
> **合法业务更新与 Reset 生效保证**：当用户没有在该控件上进行未结束的 IME / Pointer 拖动且无未确认的 `pendingDispatchSeq` 时，任何满足 `runtimeRevision >= minCausalRuntimeRevision` 的新程序状态（如用户点击“重置为默认值”按钮、三滑块比例联动重算、撤销/重做）均 100% 正常生成 `UPDATE_PROPS` 更新界面，绝不通过“永久冻结用户值”或“断开受控绑定”作弊通过测试。

---

## 3. 三类恢复场景下原生瞬时状态的恢复边界矩阵 `[PROJECT_DECISION]`

由 `InteractionStateArbiter.exportRestorableSnapshot()` 与 `restoreFromSnapshot(snapshot, envKind)` 显式执行：

| 状态项 | ① Worker 崩溃重启（同页面存活，`WORKER_RESTART`） | ② 浏览器整页刷新（`PAGE_REFRESH`） | ③ 重新打开历史消息（`HISTORY_REOPEN`） |
| :--- | :--- | :--- | :--- |
| **Tier B 已提交业务状态**（滑块 `165`、表单文本、勾选集合） | **100% 恢复**（来自 `HealthyRuntimeCheckpoint`） | **100% 恢复**（来自持久化状态快照） | **100% 恢复**（来自服务端/本地历史状态快照） |
| **局部滚动偏移与折叠展开态**（`scrollTop/Left`, `expanded`） | **100% 保持**（原 DOM 容器未销毁） | **按快照恢复**（从 `RestorableInteractionSnapshot` 回填） | **重置为初始阅读态**（历史消息从顶部平稳阅读，支持可选展开态恢复） |
| **输入框焦点与光标选区**（`focused`, `selectionStart/End`） | **保持**（页面未卸载，`document.activeElement` 连续） | **不自动抢占焦点**（刷新后避免多消息争抢页面焦点） | **不恢复焦点/光标**（打开历史会话不应自动弹出软键盘或抢焦点） |
| **半途未上屏 IME 组合串与 Pointer Capture 拖拽手势** | **显式安全终止并对齐已提交 Tier B**（OS 级输入法/指针捕获不可跨崩溃伪造） | **不可恢复**（随原页面文档销毁清零） | **不可恢复**（历史静态起点无在途手势） |

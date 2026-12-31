# 16 · 防作弊与故障注入变异测试报告（22 类新增 + 45 类继承）

测试脚本：[`run_mutation_tests.mjs`](../../../../scripts/intelligent-ui-reconstruction/phase-02/src/run_mutation_tests.mjs)。
原始结果：[`mutation-report.json`](../../../../scripts/intelligent-ui-reconstruction/phase-02/results/mutation-report.json)。

## 1. 测试设计原则

- **零伪造计数器、零依赖无关崩溃、零篡改 golden**：性能退化变异（`P02-MUT-01`..`03`）在有界安全输入（`4KiB`–`16KiB`）上运行真实退化逻辑并与生产增量路径对照；协议与语义变异通过构造真实篡改信封/清单并验证 `BlockPatchConsumer` 或完整性门禁抛出精确错误码（任何未捕获崩溃在 `recordMut` 中直接判为 `killed: false`）。
- **总击杀率**：Phase 02 新增 **`22 / 22`（100%）** + Phase 01 冻结回归 **`45 / 45`（100%）**，存活变异 `0`。

## 2. Phase 02 22 类专项变异反证清单

| 变异 ID | 覆盖反证要求 | 真实退化/篡改注入方式 | 捕获门禁与实测证据 | 结果 |
| :---: | :--- | :--- | :--- | :---: |
| `P02-MUT-01` | 1. 每次 push 从头扫描历史文本 | `8KiB`（`256B` 分片）每步从字节 `0` 重扫前缀 | `realVisited=8,192 (1.00x)` vs `degraded=135,168 (16.50x)` | **KILLED** |
| `P02-MUT-02` | 2. 重复解析已提交代码单元 | 在 30 个后续文本分片上重复解析前序已提交 JS 块 | `realParserBytes=63 (delta=0)` vs `degraded=1,953` | **KILLED** |
| `P02-MUT-03` | 3. 每步重新序列化全部历史 AST | `4KiB→16KiB`（`256B` 分片）每步序列化完整快照 | 增量线性增长 `3.96x` vs 全量重序列化二次增长 `14.98x`（`17.95 MB`） | **KILLED** |
| `P02-MUT-04` | 4. `APPEND_TEXT` 重发历史源码 | 将 `deltaText` 篡改为累计全文字符串 | 回放文本翻倍与权威快照失配被差分门禁捕获 | **KILLED** |
| `P02-MUT-05` | 5. 删除一个必要补丁 | 丢弃 `sequence=2` 直接投递 `sequence=3` | `BlockPatchConsumer` 抛出 `PATCH_SEQUENCE_GAP` | **KILLED** |
| `P02-MUT-06` | 6. 重复一个补丁 | 重放相同 `sequence` 补丁，以及同序号篡改内容补丁 | 原样重放幂等去重（`deduplicated=true`）；篡改重放抛出 `PATCH_CONFLICTING_DUPLICATE_SEQUENCE` | **KILLED** |
| `P02-MUT-07` | 7. 交换两个补丁的顺序 | 先投递 `env3` 再投递 `env2` | `BlockPatchConsumer` 抛出 `PATCH_SEQUENCE_GAP` | **KILLED** |
| `P02-MUT-08` | 8. 修改 `baseRevision` | 将 `baseRevision` 篡改为 `99` 并重封哈希 | `BlockPatchConsumer` 抛出 `PATCH_BASE_REVISION_MISMATCH` | **KILLED** |
| `P02-MUT-09` | 9. 修改消息身份 `messageId` | 注入其他消息 `msg_foreign` 的补丁 | `BlockPatchConsumer` 抛出 `PATCH_CROSS_MESSAGE_FORBIDDEN` | **KILLED** |
| `P02-MUT-10` | 10. 修改会话身份 `sessionId` | 注入其他会话 `sess_foreign` 的补丁 | `BlockPatchConsumer` 抛出 `PATCH_CROSS_SESSION_FORBIDDEN` | **KILLED** |
| `P02-MUT-11` | 11. 修改节点稳定 ID | 在 `CONFIRM_CLOSE` 中漂移已预览节点的 `nodeId` | `BlockPatchConsumer` 抛出 `PATCH_TARGET_NODE_NOT_FOUND` | **KILLED** |
| `P02-MUT-12` | 12. 删除某个状态初始化程序 | 从 `programDelta.stateDeclarations` 删去 `state` 描述符 | `ProgramManifest` 完整性门禁捕获悬空 `state_bind` | **KILLED** |
| `P02-MUT-13` | 13. 重复发送状态初始化程序 | 在后续文本分片信封中重发已有 `StateDeclarationDescriptor` | `BlockPatchConsumer` 抛出 `PATCH_DUPLICATE_STATE_INIT` | **KILLED** |
| `P02-MUT-14` | 14. 未闭合 JS 错误标记可执行 | 将流中未闭合 `:::js` 节点的 `executionEligibility` 篡改为 `ELIGIBLE` | 前缀安全门禁拦截未闭合可执行标记 | **KILLED** |
| `P02-MUT-15` | 15. 空容器错误标记可见 | 对 `<Stack><Card></Card></Stack>` 运行粗糙标签存在性判断 vs `FirstFrameTracker` | 真实判定器 `FIRST_VISIBLE_CONTENT_CANDIDATE.reached = false` 拦截粗糙正例 | **KILLED** |
| `P02-MUT-16` | 16. 未完成块源码泄漏到 Markdown | 输入 `导语:::js\nconst secret = state(1` | 真实 `Markdown.raw === "导语"`（0 泄漏），注入泄漏被源码泄漏门禁拦截 | **KILLED** |
| `P02-MUT-17` | 17. 错误终结原因 | `EOF_TRUNCATED_TOKEN_LIMIT` 后冲突调用 `finish('EOF_NORMAL')` 或篡改信封终结态 | 抛出 `SESSION_CONFLICTING_FINISH_REASON` + 终结一致性门禁捕获 | **KILLED** |
| `P02-MUT-18` | 18. 修改 UTF-8 字节偏移 | 用 UTF-16 `.length`（中文 `6`）替代 UTF-8 `endByte`（`12`） | UTF-8 字节跨度差分门禁精确捕获 `endByte: 12 vs 6` | **KILLED** |
| `P02-MUT-19` | 19. 已完成前序 UI 在后续输入中消失 | 后续故障块尝试发出 `REMOVE_EPHEMERAL` 回滚前序已提交按钮 | 提交单调性门禁捕获已提交节点丢失 | **KILLED** |
| `P02-MUT-20` | 20. 资源预取声明提前或重复生成 | 未闭合 `resource(` 检查 + 下一分片重复注入同一 `resourcePrefetchDelta` | 未闭合 `prematureCount=0`；重复注入抛出 `PATCH_DUPLICATE_RESOURCE_PREFETCH` | **KILLED** |
| `P02-MUT-21` | 21. 关闭状态来源追踪 | 在 `derived()` 内通过函数参数别名修改状态 `viaParam(x)` | 真实分析器报 `IUI-E305` 并阻断代码生成（`deliveredDerived=0`） | **KILLED** |
| `P02-MUT-22` | 22. 将派生/纯渲染错误标记为事件上下文 | 篡改 `render_expression` 与 `derived` 为 `EVENT_HANDLER` 并移除只读屏障 | `verifyProgramManifestIntegrity` 捕获双项只读屏障违例 | **KILLED** |

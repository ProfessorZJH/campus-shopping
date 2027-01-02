# 17 · 商城交易零写权限与协议安全边界

## 1. AI 零交易写权限红线保持（Gate M）`[OPENAI_PUBLIC_FACT]` + `[PROJECT_DECISION]`

OpenAI 公开指出模型生成程序只能通过受控 Host bridge 与宿主交互 `[OPENAI_PUBLIC_FACT]`。结合 `campus-shopping` 已在 Phase 00 L4（真实 Spring Boot + MySQL 8.0）与 Phase 03 冻结的交易安全红线（`IUI-ARCH-013`），Phase 04 Custom Reconciler 严格保持 **AI 零交易写权限** `[PROJECT_DECISION]`：

1. **只读结构与事件引用管道**：Reconciler 仅协调经过 Phase 02 静态验证与 Phase 03 隔离沙箱求值后的结构化 UI 节点与 `EvaluatedEventBindingRef` ID 引用。
2. **八项严禁越权边界**：Reconciler、UI Patch Protocol 与宿主 Patch 渲染器**物理无权**：
   - 修改商品真实单价（`priceCent`）；
   - 修改商品真实可用库存；
   - 修改满减/折扣真实优惠权益规则；
   - 绕过用户确认直接加购；
   - 直接创建正式订单；
   - 直接发起支付扣款；
   - 变更用户角色或经营资格权限；
   - 直接调用任何 Java/MySQL 商城写接口。
3. **`CommerceDraftIntent` 强制只读待确认契约**：
   `UiPatchBatch.draftIntents` 仅透传待用户二次确认的草稿意图；[`validateUiPatchBatch()`](../../../../packages/intelligent-ui-reconciler/src/protocol/uiPatchValidator.ts) 在协议边界逐条强制校验：
   - `authoritativeWriteAllowed === false`
   - `requiresUserConfirmation === true`
   一旦任何伪造批次试图将 `authoritativeWriteAllowed` 置为 `true` 或将 `requiresUserConfirmation` 置为 `false`，协议校验器立即整批拒绝（已在 [`patchProtocolAndGenerality.test.ts`](../../../../packages/intelligent-ui-reconciler/tests/patchProtocolAndGenerality.test.ts) 安全负例中实测拦截）。最终真实价格、库存、`quoteVersion` 与订单落库继续 100% 由 Java `@Transactional` 与 MySQL 行锁权威复验。

---

## 2. 协议与协调器十重安全防护清单 `[PROJECT_DECISION]`

| 安全防线 | 默认配额 / 拦截规则 | 违规处置与恢复方式 |
| :--- | :--- | :--- |
| **1. UI 树深度限制** | `maxUiDepth = 18`（Fragment 不计虚增深度，真实容器计深度） | 超深子树局部降级为 `error` 占位节点（`IUI-RC-BOUNDARY-008`），不崩毁健康兄弟 |
| **2. 单树节点数量限制** | `maxNodesPerTree = 2048`（运行时动态 `.map()` 子树另受 `512` 限制） | 超限节点局部隔离，协议校验器拒绝超限批次 |
| **3. 单节点属性与嵌套限制** | `maxPropsPerNode = 64`、`maxPropObjectDepth = 16`、`maxArrayLength = 512` | 校验器精确报错字段路径并整批拒绝 |
| **4. 单批次操作数与字节上限** | `maxOperationsPerBatch = 4096`、`maxBatchBytes = 1,048,576 B (1 MiB)` | 防止超大畸形 Patch 引发主线程内存膨胀 |
| **5. 字符串与 Key 长度限制** | `maxStringLength = 16,384`、`maxLocalKeyLength = 512` | 超长或含 `\u0000` / 孤立代理项立即拒绝 |
| **6. 非法类型与宿主实例拒绝** | 拒绝 DOM、Vue/React 实例、函数、`Symbol`、`BigInt`、`NaN`、`±Infinity`、自定义原型与访问器属性 | `validatePureJsonValue` 深度拦截 |
| **7. 原型链污染防御** | 严禁 `__proto__`、`constructor`、`prototype` 作为任何对象键 | 校验器在任意嵌套深度立即拒绝 |
| **8. HTML 与危险 URI 注入防御** | 严禁 `innerHTML`/`outerHTML`/`v-html`/`dangerouslySetInnerHTML`/`srcdoc`、`HtmlSandbox` 及 `javascript:`/`vbscript:`/`data:text/html` | Reconciler 与 Validator 双层阻断 |
| **9. 跨租户/跨会话/跨消息隔离** | 五元组 `StateIdentity` + `isolateKeyOf` 冲突检测 + `sessionEpoch`/`workerGeneration` 围栏 | 跨身份输入与事件 100% 拒绝 |
| **10. 诊断隐私与路径脱敏** | `sanitizeDiagnosticMessage` 自动剥离 Windows/POSIX 本地绝对路径、`Bearer` Token、`sk-*` API Key 与连接串 | 解耦报告校验器对全部输出 JSON/CSV 执行正则扫描复核 |

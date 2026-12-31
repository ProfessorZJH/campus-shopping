# 11 — 异步资源声明与商城权威交易边界规范

> **归属声明**：流式编译期间提前识别异步资源标签并并行拉取回填属于 OpenAI 公开机制（`OFFICIAL_FACT`）；以下 `resource()` 声明语法、白名单资源协议与校园电商 Java/MySQL 唯一交易权威边界为本项目核心不变量（`PROJECT_DECISION` + `ENGINEERING_INFERENCE`）。**本阶段仅冻结语言层契约，不实现异步资源调度器。**

---

## 1. 十项语言层异步资源与权威边界契约（第 12 节 #1 – #10）

1. **只读商品数据引用**：模型通过 `const sku = resource("catalog.sku", { skuId: "sku_oolong_500" })` 或 `const snap = resource("catalog.snapshot", { snapshotId: "..." })` 声明只读权威商品句柄（AST 节点 `ResourceReference`，`readOnly: true, authoritative: true`）。写入 `sku.value = ...` 静态报 `IUI-E304`。
2. **只读媒体与政策资源引用**：允许声明 `resource("media.product_image", { skuId })` 与 `resource("merchant.hours", { merchantId })`。**严禁**传入任意 `http://`、`https://`、`javascript:`、`data:`、`file:` 外部 URL 或未知资源协议（静态报 **`IUI-E406`**），彻底封死 SSRF 与追踪像素外泄。
3. **资源加载中状态语义**：`ResourceReference` 绑定至 `<ResourceView resource={img} aspectRatio="4:3" fallbackText="资源加载中" />` 时，在资源未返回前呈现确定宽高比骨架占位符（零 CLS 布局跳动）。
4. **资源加载失败状态语义**：异步拉取失败或超时时局部降级展示 `errorText`（`fallbackMode: "skeleton_placeholder"`），**`MUST NOT`** 破坏同页其他已提交 UI 块或清空用户已调整状态（`preservesSiblingState: true`）。
5. **资源尚未返回时的展示语义**：资源未返回期间，页面其余交互控件（滑块、按钮、输入框）保持正常可交互；依赖资源字段的展示区呈现加载态，禁止伪造价格、库存或图片地址。
6. **资源结果与身份绑定**：每个资源声明在 AST 中绑定唯一 `declarationId = "resource::<scopeId>::<name>"`、`blockId` 及所属消息 5 元组 `StateIdentity`，确保跨轮次/跨块不串用。
7. **过期资源处理原则**：后续 Phase 08 异步回填协议须携带单调递增 `resourceVersion` 与 `quoteVersion`，乱序旧版本结果直接丢弃；若商品在生成后调价或库存归零，以最新 Java 权威快照刷新展示。
8. **服务端提前预取计划（`resourcePrefetchPlan`）**：一旦包含 `resource(...)` 的 `:::js` 块闭合通过静态校验，AST 顶层 `Document.resourcePrefetchPlan` 立即产出 `readyForPrefetch: true` 的预取条目（详见 `IUI-C119` 与 `EX07`），**无需等待后续 JSX 或整条回答生成完毕**。
9. **权威事实与模型本地计算分离**：
   - 模型编写的 JS 可自由完成本地模拟预算、折扣推演、AA 分摊、多指标排序（展示于 `<Metric>`、`<Table>`、`<Chart>`）；
   - 真实商品售价（`priceCent`）、实时库存（`stock`）、上下架状态与商户资格**唯一来源为 Java/MySQL 权威快照**（经 `<AuthoritativeItem>` 与宿主底栏只读呈现）。
10. **用户本地意图与真实交易执行分离**：
    - `<CommerceIntentBar proposalRef={snap} items={plan.value} />` 仅向宿主页面传递 `{ skuId, quantity }` 用户选择意图；
    - 严禁模型 JS 调用 `fetch`、`host.confirmOrder`、`java.*` 或任何直接写库接口；
    - 最终加购确认必须由用户真人点击宿主确认栏（携带 HttpOnly Session + CSRF），并经 Java `AgentToolGateway`（`drf-sig-v3` HMAC 校验）与 `ProposalConfirmationCaseImpl`（确定性加锁 + `priceCent`/`quoteVersion`/库存双遍实时复验，Phase 00 L4 已实测验证 `I0001` / `C0002`）完成。

---

## 2. 权威边界与交易隔离图

```mermaid
flowchart LR
    MODEL["模型输出 (iui-lang/1.0)<br/>:::js 本地算法 + resource() 只读声明 + JSX"] --> STATIC["Phase 01/02 静态校验<br/>禁 fetch / 禁外链 URL / 禁 host.*/java.*<br/>提取 resourcePrefetchPlan"]
    STATIC -->|"仅只读预取请求"| PREFETCH["服务端白名单资源解析器<br/>(catalog.sku / snapshot / product_image / hours)"]
    STATIC -->|"本地 UI 程序"| SANDBOX["Phase 03 隔离沙箱 (本地试算/排序/撤销)"]
    PREFETCH -->|"深度冻结只读快照"| SANDBOX
    SANDBOX -->|"仅 {skuId, qty} 用户选择意图"| HOST_BAR["宿主权威确认栏 (Vue 3)<br/>按 Java 锁定单价独立核算展示"]
    HOST_BAR -->|"用户真人点击 + Session + CSRF"| JAVA_TX["Java ProposalConfirmationCaseImpl<br/>MySQL 确定性锁序 · 实时复验价/库/权限"]
```

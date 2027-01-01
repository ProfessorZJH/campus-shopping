# 10 · 异步资源提前预取声明（`resourcePrefetchDelta`）

源码实现：[`src/semantics/incrementalAnalyzer.ts`](../../../../packages/intelligent-ui-compiler/src/semantics/incrementalAnalyzer.ts)、[`src/codegen/programGenerator.ts`](../../../../packages/intelligent-ui-compiler/src/codegen/programGenerator.ts)、[`src/patch/patchEmitter.ts`](../../../../packages/intelligent-ui-compiler/src/patch/patchEmitter.ts)。

## 1. 架构定位（`OFFICIAL_FACT` + `PROJECT_DECISION`）

OpenAI 公开架构披露服务端编译器在流式解析过程中一旦发现模型请求图片或异步资源，无需等待整条回答结束即可提前启动检索，并在结果就绪后回填至客户端（`OFFICIAL_FACT`）。

Phase 02 严格履行**编译期预取计划生成**职责（**本阶段不实际发起外部网络或数据库请求**，真实异步资源调度器归属 Phase 08 `IUI-ARCH-010`）：

- 仅接受 Phase 01 冻结白名单内的 4 类受控资源类型（`ResourceKind`）：
  - `'catalog.sku'`（权威商品快照）
  - `'catalog.snapshot'`（商品检索/集合快照）
  - `'media.product_image'`（受控商品媒体图片）
  - `'merchant.hours'`（商户营业时间）
- 严禁模型传入任意外网 HTTP/HTTPS URL、动态拼接不可静态分析的参数或获取直接网络访问权限（违反者触发 `IUI-E309` / `IUI-E406` 并整块阻断预取）。

## 2. `ResourcePrefetchDeltaEntry` 协议结构

当包含合法 `const snap = resource(kind, params)` 的 `:::js ... :::` 块闭合且该块整体通过静态校验（`ELIGIBLE`）时，编译器在**当次 `pushBytes` 返回的 `BlockPatchEnvelope.resourcePrefetchDelta`** 中立即发出预取项：

```json
{
  "resourceId": "msg_lb_early_paced::block:ui-1::res:snap",
  "declarationId": "block:ui-1::res:snap",
  "messageId": "msg_lb_early_paced",
  "blockId": "block:ui-1",
  "scopeId": "block:ui-1",
  "name": "snap",
  "nodeId": "block:ui-1/js:0",
  "kind": "catalog.snapshot",
  "normalizedParameters": { "keyword": "水" },
  "dependency": [],
  "targetComponentNodeIds": [],
  "readyForPrefetch": true,
  "revision": 4,
  "sourceSpan": { "startByte": 10, "endByte": 64, "startLine": 2, "startColumn": 1, "endLine": 2, "endColumn": 53 }
}
```

当后续 JSX 组件（如 `<ResourceView resource={snap} />`、`<CommerceIntentBar proposalRef={snap} />` 或 `<Image src={imgRes} />`）到达并引用该资源句柄时，编译器**绝不重复触发 `resourcePrefetchDelta`**，而是通过 `programDelta.resourceBindings` 发送局部增量 `BIND_RESOURCE_TARGET`（若组件后续因局部错误被隔离则发送 `UNBIND_RESOURCE_TARGET`），使客户端独立消费者的 `ProgramManifest.resources[].targetComponentNodeIds` 与服务端最终快照 100% 增量收敛一致。

## 3. 四项安全与幂等保证

1. **未闭合不预取**：`:::js const snap = resource("catalog.snapshot", { tag: "dorm"` 未闭合前，`resourcePrefetchDelta` 为空（`P02-MUT-20` 实测 `prematureCount === 0`）。
2. **块内含错不预取**：若同一 `:::js` 块中后续语句出现语法、作用域或纯度错误（如 `IUI-E305`），编译器在块收尾阶段自动撤销该块暂存的预取项，确保无效块零预取泄漏。
3. **单次幂等去重**：`PatchEnvelopeEmitter.emittedResourceIds` 按 `resourceId` 严格去重，后续文本或组件分片绝不重复发射同一 `resourceId`；消费者侧对重复 `resourceId` 亦强制抛出 `PATCH_DUPLICATE_RESOURCE_PREFETCH`。
4. **回环提前到达实证**：在 [`loopback-transport-report.json`](../../../../scripts/intelligent-ui-reconstruction/phase-02/results/loopback-transport-report.json) 的 `32B` 步进 SSE 回环流（共 39 个分片）中，客户端在**第 3 个分片**即通过 TCP/SSE 收到 `resourcePrefetchDelta`（比全文结束提前 36 个分片）。

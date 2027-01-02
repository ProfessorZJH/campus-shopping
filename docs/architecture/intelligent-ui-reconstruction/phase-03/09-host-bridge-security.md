# 09 · Host Bridge 与沙箱纵深防御安全规范

- **阶段标识**：`Phase 03 — Isolated JavaScript Runtime`
- **关联架构文档**：[02-runtime-architecture-adr.md](./02-runtime-architecture-adr.md)、[11-target-architecture-adr.md](../phase-00/11-target-architecture-adr.md)、[14-phase-roadmap.md](../phase-00/14-phase-roadmap.md)
- **核心源码**：[workerSelfLock.ts](../../../../packages/intelligent-ui-runtime/src/sandbox/workerSelfLock.ts)、[quickjsAbiBootstrap.ts](../../../../packages/intelligent-ui-runtime/src/abi/quickjsAbiBootstrap.ts)、[fragmentAbiGuard.ts](../../../../packages/intelligent-ui-runtime/src/abi/fragmentAbiGuard.ts)、[quickjsEngine.ts](../../../../packages/intelligent-ui-runtime/src/sandbox/quickjsEngine.ts)、[resourceBindingManager.ts](../../../../packages/intelligent-ui-runtime/src/resources/resourceBindingManager.ts)、[quotasAndLimits.ts](../../../../packages/intelligent-ui-runtime/src/limits/quotasAndLimits.ts)、[runtime.worker.ts](../../../../packages/intelligent-ui-runtime/src/worker/runtime.worker.ts)、[workerController.ts](../../../../packages/intelligent-ui-runtime/src/worker/workerController.ts)、[browserRuntimeHost.ts](../../../../packages/intelligent-ui-runtime/src/session/browserRuntimeHost.ts)
- **事实与决策分层声明**：
  - `[OPENAI_PUBLIC_FACT]`：OpenAI *How we built Intelligent UI* 披露客户端运行时必须在受限 API 的安全沙箱中执行模型生成代码，避免直接暴露宿主页面状态与敏感能力。
  - `[ENGINEERING_INFERENCE]`：模型生成的 JavaScript 属于不可信执行体。仅靠单一层的静态校验或单一全局置空无法抵御原型链反射、动态代码生成或 Worker 全局对象逃逸，因此必须叠加“Worker 宿主线程启动后自锁 + QuickJS-NG WASM 独立 Realm 加固 + 跨边界结构化校验 + 默认拒绝能力白名单”多层防线。
  - `[PROJECT_DECISION]`：本阶段采用双层纵深防御架构，仅开放 `readonly_catalog_snapshot`、`readonly_resource_prefetch`、`commerce_draft_intent` 三项受控 Host Capability；所有价格、库存、订单、购物车、支付与鉴权写入权威继续 100% 归属 Java / MySQL。

---

## 1. 纵深防御分层总览

```mermaid
flowchart LR
  subgraph Layer1["第 1 层: Dedicated Worker 宿主线程自锁"]
    Boot["Phase 1: 可信启动 (加载本地 WASM)"]
    Lock["Phase 2: lockDownWorkerGlobals() 物理封锁网络与存储"]
    PrivPost["启动前私存 rawPostMessage 闭包"]
    Boot --> Lock
    PrivPost -. "唯一对外 RPC 通道" .-> HostProxy
  end

  subgraph Layer2["第 2 层: QuickJS-NG WASM 独立 Realm 加固"]
    PreGuard["verifyFragmentAbiBeforeLoad() 预检 (位置参数/arity/codeHash)"]
    RealmLock["禁用 eval / Function 系列构造器 / removeModuleLoader()"]
    HostBlock["29 个宿主全局属性锁定为 undefined"]
    ProtoFreeze["冻结 Object / Array / Function 原型"]
    Closure["单一闭包 coordinatorDispatch 返回 (零 globalThis 桥残留)"]
    PreGuard --> RealmLock --> HostBlock --> ProtoFreeze --> Closure
  end

  subgraph Layer3["第 3 层: 跨边界校验与 3 能力白名单"]
    StructVal["validateStructuredBoundaryValue()"]
    SizeCap["单消息 <= 512 KiB / 输出 <= 512 KiB"]
    AllowList["verifyHostBridgeContract() (仅 3 项受控能力)"]
    HostProxy["BrowserRuntimeHost 代理"]
  end

  subgraph Authority["交易权威层 (不变)"]
    JavaDb["Java 17 / MySQL 8.0 唯一写权威"]
  end

  Lock --> PreGuard
  Closure -->|"纯 JSON (零句柄/零函数)"| StructVal --> SizeCap --> AllowList --> HostProxy
  HostProxy -. "仅 PendingCommerceDraftIntent (待用户确认)" .-> JavaDb
```

> **重要隔离边界说明**：主线程（`BrowserRuntimeHost`）与 Worker V8 宿主 Realm 对模型生成代码的 `eval`、`new Function` 或动态 `import()` 执行次数恒为 `0`（见 `QuickJsEngineIdentity.hostRealmModelCodeExecutions: 0`）。[quickjsEngine.ts](../../../../packages/intelligent-ui-runtime/src/sandbox/quickjsEngine.ts) 在引擎创建时执行一次性 `PROBE_IDENTITY` 自检探针，校验 `evalBlocked`、`fnCtorBlocked`、`objectProtoFrozen`、`windowUndefined`、`fetchUndefined` 均为 `true` 后立即销毁探针 VM。

---

## 2. 双层防线与被封锁宿主能力完整清单

### 2.1 第一层：Dedicated Worker 启动后全局自锁（`workerSelfLock.ts`）

[runtime.worker.ts](../../../../packages/intelligent-ui-runtime/src/worker/runtime.worker.ts) 在模块顶层、执行 `INIT_WORKER` 之前预先捕获私有绑定 `rawPostMessage = g.postMessage.bind(globalThis)`；待 [quickjsEngine.ts](../../../../packages/intelligent-ui-runtime/src/sandbox/quickjsEngine.ts) 完成本地 WASM 实例化后，立即调用 `lockDownWorkerGlobals()`（仅在真实 `DedicatedWorkerGlobalScope` 或显式 `forceInNonWorker` 单元测试下生效），通过 `Object.defineProperty(..., { value: undefined, writable: false, enumerable: false, configurable: false })` 将以下能力永久锁定为不可配置 `undefined`：

| 类别 | 被封锁属性名 | 来源常量 |
| :--- | :--- | :--- |
| 网络与跨上下文通信（8 项） | `fetch`、`XMLHttpRequest`、`WebSocket`、`EventSource`、`BroadcastChannel`、`Worker`、`SharedWorker`、`importScripts` | `FORBIDDEN_WORKER_NETWORK_GLOBALS` |
| 持久化存储（6 项） | `indexedDB`、`caches`、`CacheStorage`、`localStorage`、`sessionStorage`、`cookieStore` | `FORBIDDEN_WORKER_STORAGE_GLOBALS` |
| Beacon 侧信道（1 项） | `navigator.sendBeacon`（当 `navigator` 上存在该属性时） | `lockDownWorkerGlobals()` |

注：`postMessage` 故意保留在 Worker 宿主范围以维持私有 `rawPostMessage` RPC 通道，但在第二层 QuickJS Realm 内被彻底封锁为 `undefined`。另需注意：`local_same_origin_url` 模式下的 `fetch(options.wasmUrl)` 仅发生在 `lockDownWorkerGlobals()` **之前**的可信启动阶段，且先经 `rejectUntrustedWasmUrl()` 拒绝非同源/非 loopback 的第三方 CDN URL。

### 2.2 第二层：QuickJS-NG Realm 加固（`quickjsAbiBootstrap.ts` + `quickjsEngine.ts`）

[quickjsEngine.ts](../../../../packages/intelligent-ui-runtime/src/sandbox/quickjsEngine.ts) 在每个 VM 启动时调用 `rt.removeModuleLoader()` 物理关闭 ES Module 动态 `import()` 加载器。随后 [quickjsAbiBootstrap.ts](../../../../packages/intelligent-ui-runtime/src/abi/quickjsAbiBootstrap.ts) 在加载任何模型片段前一次性执行Realm 加固：

1. **封锁动态代码生成**：
   - 将 `Function.prototype`、`async function(){}` 原型、`function*(){}` 原型、`async function*(){}` 原型的 `constructor` 锁定为抛出 `[IUI-RT-ABI-001]` `TypeError` 的冻结函数 `forbiddenCodeGen`（不可写、不可枚举、不可配置）。
   - 将 `globalThis.eval` 与 `globalThis.Function` 同样锁定为 `forbiddenCodeGen`。
2. **封锁 29 项宿主全局属性（`FORBIDDEN_HOST_GLOBALS`）**：
   - DOM/窗口与导航：`window`、`document`、`self`、`top`、`parent`、`frames`、`navigator`、`location`、`history`
   - 存储与 Cookie：`localStorage`、`sessionStorage`、`indexedDB`、`caches`、`cookieStore`、`Cookie`
   - 网络与实时通道：`fetch`、`XMLHttpRequest`、`WebSocket`、`EventSource`、`BroadcastChannel`
   - 子线程与消息桥：`Worker`、`SharedWorker`、`MessageChannel`、`postMessage`、`importScripts`
   - 宿主运行时逃逸面：`process`、`require`、`Deno`、`Bun`
3. **原型链冻结**：
   - 依次执行 `Object.freeze(Object.prototype)`、`Object.freeze(Array.prototype)`、`Object.freeze(Function.prototype)`，阻止跨片段原型污染。
4. **片段注册前 ABI 静态预检（`fragmentAbiGuard.ts`）**：
   - 强制验证 `fragment.codeHash === computeDeterministicFnv1a64(fragment.code)`、`syntaxVerifiedEs2022 === true`、`executionContext` 合法性以及 `(param0, param1, param2)` 3 参位置签名（兼容编译器卫生重命名如 `__rt$iui0`）。
   - 拒绝未知成员访问（如 `catalog.write`、`block_scope.defineState`）、计算属性反射（`param0[expr]`）、ABI 方法解绑提取、以及展开参数调用（`...args`）。
5. **零 `globalThis` 桥句柄残留**：
   - Bootstrap 仅向宿主 TypeScript 返回一个闭包 `__iuiCoordinatorDispatch(action, metaJson, fnArg)`，`runtimeBridge`、`doc_scope`、`block_scope` 及 `catalog` 命名空间全部经 `Object.freeze()` 冻结并仅按位置参数传给经过验证的片段函数。

---

## 3. 3 项受控 Host Bridge 能力白名单

[resourceBindingManager.ts](../../../../packages/intelligent-ui-runtime/src/resources/resourceBindingManager.ts) 通过 `ALLOWED_HOST_CAPABILITIES` 与 `verifyHostBridgeContract()` 强制执行默认拒绝（default-deny）白名单；任何越权能力名或放宽布尔安全标记的契约均立即拒绝。

```ts
export const ALLOWED_HOST_CAPABILITIES = Object.freeze([
  'readonly_catalog_snapshot',
  'readonly_resource_prefetch',
  'commerce_draft_intent',
] as const);

export type AllowedHostCapability = (typeof ALLOWED_HOST_CAPABILITIES)[number];
```

`verifyHostBridgeContract(contract)` 同时硬性校验以下三项布尔不变量必须全为 `false`，否则拒绝会话创建或清单加载：

- `contract.directNetworkEgressAllowed === false`
- `contract.domAccessAllowed === false`
- `contract.directTransactionWriteAllowed === false`

| 允许能力 | 方向与载体 | 权限边界 |
| :--- | :--- | :--- |
| `readonly_catalog_snapshot` | Host -> Worker -> QuickJS (`catalog.get` / `catalog.list` / `catalog.items`) | 经 `sanitizeReadonlyCatalogSnapshot()` 校验并深度冻结，沙箱内再叠加 `wrapDeepReadOnly()` 代理，只读无写入口。 |
| `readonly_resource_prefetch` | Worker -> Host (`ResourcePrefetchRequest`)；Host -> Worker (`INJECT_RESOURCE_RESPONSE`) | 仅发出规范化只读参数预取请求；回填数据需通过 `(sessionId, messageId, resourceId)`、单调 `resourceVersion` 与边界结构校验。 |
| `commerce_draft_intent` | Worker -> Host (`CommerceDraftIntentRecord[]`) | 仅从**已提交且无隔离诊断**的 `<CommerceIntentBar>` 节点提取 `{ skuId, quantity }` 草稿意向；回滚/失败事务强制输出空数组 `[]`。 |

`BrowserRuntimeHost.isHostCapabilityAllowed(capabilityName)` 同样依据 `ALLOWED_HOST_CAPABILITIES` 实施默认拒绝。

---

## 4. 跨边界结构化校验与字节配额

依据 [quotasAndLimits.ts](../../../../packages/intelligent-ui-runtime/src/limits/quotasAndLimits.ts) 的 `DEFAULT_BOUNDARY_LIMITS`，所有跨越 Host <-> Worker 及 QuickJS <-> Worker 边界的载荷均受以下硬性约束：

| 配置项 | 默认上限 | 校验位置 | 违规行为 |
| :--- | ---: | :--- | :--- |
| `maxInputObjectDepth` | `16` | `validateStructuredBoundaryValue()` & QuickJS `cloneAndValidateSerializable()` | 拒绝（`IUI-RT-BOUNDARY-013`） |
| `maxArrayLength` | `256` | 同上 + `runtimePropValidator.ts` | 拒绝（`IUI-RT-BOUNDARY-013` / `IUI-RT-VAL-005`） |
| `maxStringLength` | `16384`（字符） | 同上 + `runtimePropValidator.ts` + 动态文本子节点 | 拒绝 |
| `maxObjectKeys` | `128` | 同上 | 拒绝 |
| `maxTotalObjectsPerValue` | `2048` | `validateStructuredBoundaryValue()` | 拒绝 |
| `maxSingleMessageBytes` | `524288`（`512 KiB` UTF-8） | [workerController.ts](../../../../packages/intelligent-ui-runtime/src/worker/workerController.ts)（非 `INIT_WORKER` RPC） | 返回 `RPC_ERROR`（`IUI-RT-BOUNDARY-013`） |
| `maxEvaluationOutputBytes` | `524288`（`512 KiB` UTF-8） | [runtimeSessionEngine.ts](../../../../packages/intelligent-ui-runtime/src/program/runtimeSessionEngine.ts) `buildSafeEvaluationOutput()` | 置空 `evaluatedNodes` 并追加 `IUI-RT-BOUNDARY-013` 诊断 |

此外，`validateStructuredBoundaryValue()` 与 `cloneAndValidateSerializable()` 同时阻断：
- `NaN`、`Infinity`、`-Infinity` 等非有限数值；
- 函数、`undefined` 数组元素、Symbol 键属性、getter/setter 访问器属性；
- 非纯对象宿主类实例 / DOM 对象 / `TypedArray`（仅允许 `Object.prototype` 或 `null` 原型）；
- 循环引用（`activeStack` / `seen` 检测）；
- 原型污染键 `__proto__`、`constructor`、`prototype`；
- 将 `StateHandle` / `DerivedHandle` / `ResourceHandle` / 事件 `dispatcher` 内部品牌对象误写入状态或跨界输出。

---

## 5. Java / MySQL 交易权威保护不变量

`commerce_draft_intent` 的提取逻辑位于 `extractCommittedCommerceDraftIntents()`（[resourceBindingManager.ts](../../../../packages/intelligent-ui-runtime/src/resources/resourceBindingManager.ts)），其输出结构 `CommerceDraftIntentRecord`（[runtimeProtocol.ts](../../../../packages/intelligent-ui-runtime/src/protocol/runtimeProtocol.ts)）在类型与运行时双重锁死以下字段：

```ts
export interface CommerceDraftIntentRecord {
  readonly intentId: string;
  readonly nodeId: string;
  readonly messageId: string;
  readonly runtimeRevision: number;
  readonly authoritativeWriteAllowed: false;
  readonly requiresUserConfirmation: true;
  readonly proposalResourceId: string | null;
  readonly items: readonly CommerceDraftIntentItem[]; // { skuId, quantity: Math.floor(>0) }
}
```

- **零写权威**：沙箱与 Runtime 均不持有 HTTP Cookie、CSRF Token、会话凭据或任何购物车/订单写接口，无法修改商品售价、库存、购物车、订单、支付状态或登录鉴权。
- **仅提取已提交健康意图**：`extractCommittedCommerceDraftIntents()` 仅扫描无 `isolatedDiagnostic` 的 `<CommerceIntentBar>`；`rollbackFailedEventTransaction()` 显式传 `draftIntents: []`，确保失败或超时事务绝不产生未提交草稿副作用。
- **数量规范化**：仅保留 `skuId` 为字符串且 `qty`/`quantity` 为有限正数的条目，并以 `Math.floor(qtyRaw)` 规整为整数；最终加购与价格/库存双遍复验仍须在后续 Phase 09 经用户显式点击确认后交由 Java `ProposalConfirmationCaseImpl` 执行（见 [11-target-architecture-adr.md](../phase-00/11-target-architecture-adr.md)）。

---

## 6. 边界与已知限制

- `[PROJECT_DECISION]`：本阶段未实现 `<IsolatedHtmlFrame>`（留待 Phase 08）及正式商城业务确认接口接线（留待 Phase 09）。
- `[ENGINEERING_INFERENCE]`：`fragmentAbiGuard.ts` 的表面词法预检旨在提前拦截明显越权与 arity 错误，真正的强制安全边界仍由 QuickJS-NG WASM 独立 Realm 与运行时代理屏障兜底；`workerSelfLock.ts` 在 Node.js 测试进程内默认跳过（避免破坏宿主测试运行器），浏览器侧必须在真实 `DedicatedWorkerGlobalScope` 下完成验真。

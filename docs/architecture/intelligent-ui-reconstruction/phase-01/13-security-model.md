# 13 — JavaScript 静态安全规范与四层纵深防御边界

> **核心警示（第 10 节硬红线）**：**语法合法绝不等于执行安全；仅靠 AST 白名单绝不能保证完整沙箱安全。** 本阶段仅冻结防御性语法/静态语义规范并开展离线非执行验证；**严禁在服务端、测试验证器或浏览器主线程中执行任何模型生成的 JavaScript**（`OFFICIAL_FACT` + `ENGINEERING_INFERENCE` + `PROJECT_DECISION`）。

---

## 1. 四层纵深防御职责划分（Defense-in-Depth Boundary）

| 防御层级 | 负责阶段 | 可靠拦截范围 | 明确无法替代的局限性 |
| :--- | :---: | :--- | :--- |
| **L1. 词法与语法层** | Phase 01 / 02 | 封禁 `import`/`export`/动态 `import()`、`var`、`with`、`debugger`、`class`、`async`/`await`/`yield`（`IUI-E401`）；封禁原始主动 HTML `<script>`/`<iframe>`（`IUI-E405`）；封禁 JSX 展开属性 `{...props}` 与全局禁用属性（`IUI-E204`）；硬性限制文档体积与嵌套深度（`maxJsxDepth=32`，防 Sample `#67`） | 无法阻止合法循环内构造死循环、动态计算属性键（如 `obj[a + b]` 拼接出 `"constructor"`）或大数组内存耗尽 |
| **L2. 静态语义与 AST 作用域/能力层** | Phase 01 / 02 | 基于真实 ESTree AST（非正则/子串）执行词法作用域消解与白名单检查：封禁 `eval`/`Function`/`window`/`document`/`fetch`/`localStorage`/`WebSocket`/`process`/`require`（`IUI-E402`）；封禁 `Proxy`/`Reflect` 及静态属性/字面量键 `__proto__`/`prototype`/`constructor` 与 `Object.defineProperty/setPrototypeOf`（`IUI-E403`）；封禁未声明全局（`IUI-E301`）、非法跨块引用（`IUI-E303`）、`const` 重赋值（`IUI-E401`）；基于作用域感知调用图与单调不动点传播封禁 `derived()` 与普通 JSX 渲染表达式的直接/多层间接副作用及静态不可证纯度的动态调用（`IUI-E305`/`E306`）；按注册表 SSOT 执行组件静态类型检查（`STATIC_INVALID` -> `IUI-E204`）；封禁 `host.*`/`java.*`/v1 禁用 `<HtmlSandbox>`（`IUI-E404`）与外链 `resource()` URL（`IUI-E406`） | 无法拦截运行时动态拼接的反射键、`RUNTIME_VALIDATION_REQUIRED` 动态属性的运行期越界值、算法复杂度炸弹、堆内存膨胀或潜在 JS 引擎零日漏洞；Phase 03 运行时仍须对 `derived()`/渲染求值叠加运行时只读写屏障兜底 |
| **L3. 客户端隔离运行时层** | **Phase 03 / 11** | QuickJS-NG WASM + 独立 Web Worker 沙箱：启动前物理抹除 Worker 全局 `self.fetch`/`WebSocket`/`indexedDB`；每 5 元组 `StateIdentity` 独占独立 VM 实例；强制硬配额（`<=16 MiB` 堆、`<=512 KiB` 调用栈、`<=150 ms` CPU 中断）；冻结全部内建 `Object.prototype`/`Array.prototype`；超时/异常自动回滚健康检查点；Phase 11 蜜罐红队测试（对齐 OpenAI Daybreak 万次红队理念，`OFFICIAL_FACT`） | 运行时只能控制客户端计算与视图补丁，绝不能作为价格/库存/订单合法性的最终权威 |
| **L4. 商城 Java/MySQL 交易权威层** | **Phase 09（现网 L4 已验证）** | 100% 实时复验用户会话（HttpOnly Session + CSRF）、商品价格（`priceCent` 精确到分）、`quoteVersion`、可用库存（`onHand - reserved >= qty`）、`drf-sig-v3` HMAC 签名与确定性锁序事务；AI 物理零交易写权限 | —（最终交易安全底线） |

---

## 2. 基于 AST 而非正则的静态安全正反例对照

本规范严禁通过 `code.includes("fetch")` 或正则扫描判定安全性；所有规则均在 `acorn` + `acorn-jsx` 真实 ESTree 语法树上按词法上下文裁决：

| 场景类别 | 示例源码 | 规范裁决 | 验证样本 |
| :--- | :--- | :---: | :---: |
| **字符串字面量含禁用词** | `const tip = "请勿调用 window.fetch 或 eval()";` | **允许（0 误判）** | `IUI-C021`, `MUT-21` |
| **注释内含禁用词与 `:::`** | `// ::: eval("x") window.fetch` / `/* Function() */` | **允许（0 误判）** | `IUI-C021` |
| **普通对象字面量字段名** | `const meta = { fetch: "东区窗口", window: "2号窗", open: true }; meta.fetch` | **允许（非全局引用）** | `IUI-C053` |
| **直接引用禁用全局 / eval** | `eval("1+1")`, `Function("return 2")`, `fetch("/api")`, `window.location`, `localStorage.getItem("k")` | **拒绝 `IUI-E402`** | `IUI-C090`, `MUT-14` |
| **原型篡改与反射** | `{ "__proto__": {} }`, `obj["constructor"]`, `new Proxy(obj, {})`, `Object.setPrototypeOf(obj, null)` | **拒绝 `IUI-E403`** | `IUI-C091` |
| **非法作用域与跨块引用** | `<Text>{ghostVar}</Text>` / Block 2 读 Block 1 私有 `secretCount` | **拒绝 `IUI-E301` / `IUI-E303`** | `IUI-C083`, `IUI-C085`, `MUT-09` |
| **非法声明与语法** | `var x = 1;`, `async function f(){}`, `class A {}`, `import x from "y"` | **拒绝 `IUI-E401`** | `IUI-C089` |
| **非法事件表达式** | `<Button onClick="bad()" />`, `<Button onClick={123} />`, `<Card onClick={() => {}} />` | **拒绝 `IUI-E206`** | `IUI-C081` |
| **未授权交易与扩展能力** | `host.confirmOrder("p1")`, `java.checkout()`, `<HtmlSandbox ... />` | **拒绝 `IUI-E404`** | `IUI-C092` |
| **危险原始 HTML / 外链资源** | `<script>alert(1)</script>`, `resource("media.product_image", { url: "https://evil.test/x.png" })` | **拒绝 `IUI-E405` / `IUI-E406`** | `IUI-C093`, `IUI-C094` |

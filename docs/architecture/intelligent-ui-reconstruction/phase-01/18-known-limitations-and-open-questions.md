# 18 — 已知限制、未实现范围与开放研究问题

> 本文诚实列明 Phase 01 刻意未实现的能力、语言规范当前的边界限制，以及留待 Phase 02–12 实证验证的开放假设（`UNVERIFIED_HYPOTHESIS`）。严禁将规范文档和离线语法验证冒充为运行时、渲染器或线上模型能力已达标。

---

## 1. Phase 01 明确未实现的能力清单

| 能力领域 | 当前真实状态 | 计划落地阶段 |
| :--- | :--- | :---: |
| **生产级 $O(\Delta n)$ 服务端流式增量编译器** | 未实现（本阶段仅为测试用全量重扫参考识别器） | Phase 02 |
| **增量传输协议（`BlockPatchEnvelope` / SSE 接线）** | 未实现（未触碰现有 SSE 协议） | Phase 02 / 06 |
| **QuickJS-NG WASM + Web Worker 隔离运行时** | 未实现（本阶段物理零执行任何模型 JS） | Phase 03 |
| **自定义层次作用域 Reconciler 与 LIS 重排** | 未实现（本阶段仅冻结 `IdentityInfo` 与状态保持契约） | Phase 04 |
| **Vue 3 原生零属性默认原子组件与 7 套皮肤适配** | 未实现（本阶段仅冻结平台无关 JSON 契约） | Phase 05 |
| **端到端流式提前交互与 `MessageCausalQueue` 接线** | 未实现 | Phase 06 |
| **真实 OpenAI 模型生成准确率与提示词对照实验** | 未运行（本阶段 0 付费 API 调用） | Phase 07 / 10 |
| **服务端异步资源预取调度器与隔离 HTML 逃生舱** | 未实现（`<HtmlSandbox>` 在 v1.0 强制禁用） | Phase 08 |
| **Java 正式商城接入与 `AiEnginePort` 诊断修复** | 未修改任何 Java/Python/Vue 正式代码 | Phase 09 |
| **线上默认引擎切流及 OpenUI / React 退役评估** | 严禁提前切流或删除，保留至最终综合验收后审批 | Phase 12 |

---

## 2. 当前语言规范与离线参考识别器的已知技术限制

1. **参考识别器复杂度非 $O(\Delta n)$**：`scripts/intelligent-ui-reconstruction/phase-01/src/lexer_parser.mjs` 在测试流式前缀时从前缀字节 0 重建结果以作为精确黄金预言机（Oracle），不具备生产流式游标缓存；真正的 $O(\Delta n)$ 增量编译、帧延迟与 256KB 内存上限验收属于 **Phase 02**。
2. **静态安全校验不覆盖运行时动态计算键**：例如 `const k = "con" + "structor"; obj[k]` 无法被纯静态字面量检查穷尽，必须依赖 **Phase 03** QuickJS-NG WASM 沙箱的冻结原型与零特权隔离环境兜底。
3. **静态纯度分析、引用来源追踪与运行时写屏障边界（R1 / R2 更新）**：R2 已将参考分析器升级为**统一响应式来源追踪（`REACTIVE_HANDLE` / `REACTIVE_VALUE_REF(freshDepth)` / `PARAM_REF`）+ 参数相关函数摘要单调不动点传播 + 五类求值上下文统一权限**（覆盖状态句柄多层别名、函数参数传递与换序、浅拷贝共享子对象保护、返回可变引用、递归环路终止、延迟闭包工厂及纯展示 vs 合法事件精确区分）。即便如此，纯静态分析仍不宣称能证明动态计算键、高阶动态函数派发或超过 `freshDepth=2` 的自定义深拷贝纯度，且绝不能替代 **Phase 03** QuickJS-NG 运行时在 `derived()` 与渲染/属性求值期间强制开启的只读写屏障（Runtime Write-Barrier）。
4. **组件静态类型校验与动态表达式边界（R1 新增）**：R1 已以 `component-registry.json` 为唯一真源实现静态类型校验（`STATIC_VALID` / `STATIC_INVALID` / `RUNTIME_VALIDATION_REQUIRED`）。对无法静态确定运行期值域的动态表达式（如 `budget.value`、动态函数返回值 `cap(budget.value)`、动态对象属性 `row.qty`），静态阶段标注 `RUNTIME_VALIDATION_REQUIRED` 并放行，最终值域安全必须由 **Phase 03 / Phase 05** 运行时校验层兜底。
5. **正则字面量含未转义花括号边缘场景**：JSX `{expr}` 外层括号扫描器已支持字符串、模板字符串与注释内花括号保护；若表达式内出现罕见的含非对称花括号正则字面量（如 `/}/`），在 **Phase 02** 词法游标中需引入完整 JS 词法上下文区分除法 `/` 与正则 `/.../`。
6. **命名插槽的深度结构校验**：`component-registry.json` 已声明 `Card(header/footer)` 与 `Tabs(panel)` 的 `allowedChildTypes`，参考验证器目前校验 `slot` 属性合法性，子类型白名单的细粒度校验将在 **Phase 02** 静态校验器中补齐。

---

## 3. 留待后续阶段实测的开放假设（`UNVERIFIED_HYPOTHESIS`）

| 编号 | 开放假设 | 计划验证阶段与判定方式 |
| :--- | :--- | :--- |
| **`HYP-01`** | 商业通用 API 模型使用 `state()` / `derived()` / `.value` 相比 React `useState()` 是否能显著降低陈旧闭包错算率且不抬高语法失误率 | **Phase 07**：同模型、同任务、同 Token 预算下真实模型 A/B 对照实测 |
| **`HYP-02`** | 模型在零样本/少样本提示词下对 `:::js` / `:::js scope="document"` 分隔符与无外层 `:::iui` 混排的遵守率是否显著高于旧版单块协议 | **Phase 07 / 10**：使用 Phase 00 冻结 `B01` 六桶指标与真实浏览器评测验证 |
| **`HYP-03`** | Phase 02 服务端真增量编译器采用 Rust/SWC PyO3 扩展 vs 纯 Python 游标机 vs 本地常驻编译进程哪种在 `1KB–256KB` 下最优 | **Phase 02**：`1KB–256KB` 吞吐、P99 单帧耗时 `<1.5ms` 与跨平台 CI 构建实测 |
| **`HYP-04`** | `maxJsxDepth = 32` 是否足以覆盖全部复杂合理 UI 组合同时 100% 阻断 Sample `#67` 类深度爆炸 | **Phase 07 / 11**：结合真实模型样本分布与浏览器渲染压测校准 |

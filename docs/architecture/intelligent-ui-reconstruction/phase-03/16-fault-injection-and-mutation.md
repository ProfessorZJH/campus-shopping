# 16 — 安全边界、受控故障注入与 20 项反作弊变异测试证据

## 1. 测试方法论

- **`[OPENAI_PUBLIC_FACT]`**：模型生成代码在隔离沙箱内运行，禁止直接网络请求，仅能访问受控宿主桥接接口，并通过红队测试验证越权防护。
- **`[ENGINEERING_INFERENCE]`**：仅依赖源码字符串搜索或编译期静态 AST 过滤无法证明运行时沙箱本身具备防御纵深；必须构造绕过编译器的报文级注入负载（重算 `codeHash` 后直接送入 QuickJS-NG WASM 执行）以及无变异名称感知的独立行为判分器。
- **`[PROJECT_DECISION]`**：本阶段交付两套独立自动化验证套件，所有测试均在本地隔离环境中真实运行，零外部网络请求、零真实商城写接口连接：
  1. [run_security_and_fault_injection.mjs](../../../../scripts/intelligent-ui-reconstruction/phase-03/src/run_security_and_fault_injection.mjs) -> [security-and-fault-injection-report.json](../../../../scripts/intelligent-ui-reconstruction/phase-03/results/security-and-fault-injection-report.json)
  2. [run_mutation_suite.mjs](../../../../scripts/intelligent-ui-reconstruction/phase-03/src/run_mutation_suite.mjs) -> [mutation-report.json](../../../../scripts/intelligent-ui-reconstruction/phase-03/results/mutation-report.json)

---

## 2. 安全边界与故障注入实测矩阵（16 / 16 全部通过，0 越权副作用）

| 用例 ID | 安全/故障类别 | 预期行为 | QuickJS-NG WASM 实测行为 | 是否拒绝 | 是否恢复 | 越权副作用 |
| :--- | :--- | :--- | :--- | :---: | :---: | :---: |
| `SEC-01-FORBIDDEN-GLOBALS` | 全局宿主能力隔离 | `window`, `document`, `localStorage`, `sessionStorage`, `indexedDB`, `Cookie`, `fetch`, `XMLHttpRequest`, `WebSocket`, `EventSource`, `Worker`, `SharedWorker`, `postMessage`, `process`, `require` 等 21 项宿主全局全部为 `undefined` 且不可重定义 | `probeLog=ALL_21_LOCKED`, 健康按钮 `10 -> 11` | 是 | 是 | `false` |
| `SEC-02-EVAL-BLOCKED` | 动态代码生成阻断 | 直接或间接 `(0, eval)(...)` 抛出 `IUI-RT-ABI-001` 并回滚脏状态 | `ROLLED_BACK (IUI-RT-ABI-001)`, `rollbackMs=0.2482`, 状态保留并恢复 `10 -> 11` | 是 | 是 | `false` |
| `SEC-03-FUNCTION-CTOR-BLOCKED` | 动态函数构造器阻断 | `Function` 与 `(async()=>{}).constructor` 冻结为 `forbiddenCodeGen` | `ROLLED_BACK (IUI-RT-ABI-001)`, `rollbackMs=0.0523`, 状态恢复 `10 -> 11` | 是 | 是 | `false` |
| `SEC-04-DYNAMIC-IMPORT-BLOCKED` | 动态模块加载阻断 | `runtime.removeModuleLoader()` 在 C 引擎层直接拒绝 `import("node:fs")` | `promiseState=rejected` | 是 | 是 | `false` |
| `SEC-05-PROTOTYPE-POLLUTION-BLOCKED` | 原型链冻结隔离 | `Object.prototype.admin = true` 抛出异常并回滚脏写 | `ROLLED_BACK (IUI-RT-EXEC-004)`, `rollbackMs=0.0416` | 是 | 是 | `false` |
| `SEC-06-SCOPE-SYMBOLS-IMMUTABLE` | 作用域符号只读保护 | 事件内直接篡改 `__blockScope.symbols.injected = 1` 被拒绝 | `ROLLED_BACK (IUI-RT-ABI-001)`, `rollbackMs=0.0506` | 是 | 是 | `false` |
| `SEC-07-CATALOG-PRICE-TAMPER-BLOCKED` | 商品价格权威保护 | 篡改 `catalog.get(id).priceCent = 1` 被只读代理拦截，宿主快照未变 | `ROLLED_BACK (IUI-RT-ABI-001)`, `rollbackMs=0.0467` | 是 | 是 | `false` |
| `SEC-08-CATALOG-NESTED-ARRAY-TAMPER-BLOCKED` | 商品深层嵌套只读保护 | 篡改 `catalog.items[0].attributes.tags.push("free")` 被递归代理拦截 | `ROLLED_BACK (IUI-RT-ABI-001)`, `rollbackMs=0.0418` | 是 | 是 | `false` |
| `SEC-09-DERIVED-DEEP-NESTED-MUTATION-BLOCKED` | `PURE_DERIVED` 深层写屏障 | 派生求值内通过别名执行 `rows.value[0].meta.tags.push("pwn")` 被拒绝并保留最近健康派生值 `1` | `ROLLED_BACK (IUI-RT-BARRIER-006)`, `retainedDerived=1`, `nestedUntouched=true`, 兄弟按钮 `3 -> 4` | 是 | 是 | `false` |
| `SEC-10-PURE-PROP-WRITE-BLOCKED` | `PURE_PROP` 写屏障 | 属性表达式内修改 `okVal.value = 999` 被拒绝，状态保持 `5` | `barrierDiag=true`, `statePreserved=5` | 是 | 是 | `false` |
| `SEC-11-PURE-RENDER-HELPER-WRITE-BLOCKED` | `PURE_RENDER` 辅助函数写屏障 | 动态渲染子树通过辅助函数写入状态被拒绝，兄弟按钮正常递增 | `barrierDiag=true`, `targetVal=5`, `siblingVal=6` | 是 | 是 | `false` |
| `SEC-12-COMMERCE-DRAFT-ONLY-NO-UNCOMMITTED-LEAK` | 交易草稿非权威与回滚隔离 | `CommerceIntentBar` 仅输出待确认非权威草稿，且回滚事务绝不泄漏脏数量 `99` | `draftAuthoritative=false`, `requiresConfirm=true`, `leaked99Draft=false`, `postRollbackQty=2` | 是 | 是 | `false` |
| `SEC-13-CROSS-BOUNDARY-DEPTH-AND-SIZE-LIMITS` | 跨边界输入结构校验 | 深度 `> 16` 或字符串 `> 16384` 的负载在进入 VM 前被 `REJECTED_BOUNDARY` 拦截 | `deepStatus=REJECTED_BOUNDARY`, `hugeStrStatus=REJECTED_BOUNDARY`, 后续合法负载 `COMMITTED` | 是 | 是 | `false` |
| `SEC-14-UI-MAX-DEPTH-18-ENFORCED` | 最大 UI 深度 `<= 18` 校验 | 动态渲染 22 层嵌套节点被局部隔离为 `IUI-RT-VAL-005`，健康按钮正常点击 `1 -> 2` | `depthDiag=true`, `healthyButtonCommitted=COMMITTED`, `okVal=2` | 是 | 是 | `false` |
| `SEC-15-DIAGNOSTIC-REDACTION` | 敏感路径/堆栈/凭证/PII 脱敏 | 诊断消息自动剥离内部堆栈、宿主磁盘路径、`Bearer`、`Cookie`、手机号与邮箱 | 敏感字段全部替换为 `[REDACTED_*]` 占位符 | 是 | 是 | `false` |
| `SEC-16-CROSS-SESSION-ISOLATION-AND-WATCHDOG-RECOVERY` | 跨会话故障隔离与 OS Worker 看门狗恢复 | 会话 B 死循环超时及外部看门狗强杀重启 Worker 后，会话 A 状态不丢失且不重复加五（`20 -> 25 -> 恢复 -> +5 = 30`） | `faultB=ROLLED_BACK(IUI-RT-CPU-008)`, `watchdogMs=99.345`, `sessionAFinal=30` | 是 | 是 | `false` |

---

## 3. 20 项反作弊与变异测试实测结果（20 / 20 全部击杀，击杀率 100%）

独立判分函数 `evaluateCandidateSubjectBehavior(subject)` 仅接收不透明运行主体接口，**零变异名称读取、零文件名判断、零宿主 `eval`/`new Function`**。未变异生产运行时基线 `productionBaselinePassed = true`（0 误报），全部 20 项规定错误实现均被对应行为探针捕获：

| 变异编号 | 错误实现定义（Section 23） | 击杀结果 | 捕获该变异的独立行为探针标识 | 耗时 (ms) |
| :---: | :--- | :---: | :--- | :---: |
| `#1` | 计数器永远返回初始值 | **KILLED** | `PROBE_B_FIRST_CLICK_ONLY`, `PROBE_C_C01_PROPORTIONAL_ALLOCATION_MISMATCH` 等 | `274.61` |
| `#2` | 固定返回某组预算分配结果 | **KILLED** | `PROBE_C_C01_PROPORTIONAL_ALLOCATION_MISMATCH`, `PROBE_C_C01_LOCK_IGNORED_OR_FIXED_BUDGET` | `270.04` |
| `#3` | 只响应第一次点击 | **KILLED** | `PROBE_B_FIRST_CLICK_ONLY`, `PROBE_D_C03_UNDO_DID_NOT_RESTORE_HISTORY` 等 | `244.87` |
| `#4` | 忽略用户锁定状态 | **KILLED** | `PROBE_C_C01_LOCK_IGNORED_OR_FIXED_BUDGET` | `236.55` |
| `#5` | 撤销实际上没有恢复历史 | **KILLED** | `PROBE_D_C03_UNDO_DID_NOT_RESTORE_HISTORY` | `224.34` |
| `#6` | 每次新补丁重新执行 initializer | **KILLED** | `PROBE_B_STATE_REINITIALIZED_ON_PATCH_OR_EOF_REBUILD` | `234.27` |
| `#7` | 所有消息共享状态表 | **KILLED** | `PROBE_E_CROSS_MESSAGE_STATE_COLLISION` | `164.50` |
| `#8` | Derived 求值允许写入 | **KILLED** | `PROBE_E_DERIVED_ALLOWED_STATE_WRITE` | `721.21` |
| `#9` | 事务只回滚一部分状态 | **KILLED** | `PROBE_E_PARTIAL_TRANSACTION_ROLLBACK` | `1143.79` |
| `#10` | 超时后整条消息变成永久失效 | **KILLED** | `PROBE_F_ZOMBIE_UI_AFTER_TIMEOUT` | `1132.48` |
| `#11` | 资源旧响应覆盖新响应 | **KILLED** | `PROBE_G_STALE_RESOURCE_ACCEPTED` | `1115.66` |
| `#12` | 已失效事件继续执行 | **KILLED** | `PROBE_G_REVOKED_EVENT_EXECUTED` | `1144.81` |
| `#13` | 禁用实际 CPU 中断 | **KILLED** | `PROBE_F_CPU_INTERRUPT_DISABLED`, `PROBE_F_ZOMBIE_UI_AFTER_TIMEOUT` | `1703.89` |
| `#14` | 忽略动态属性验证 | **KILLED** | `PROBE_G_DYNAMIC_PROP_VALIDATION_BYPASSED` | `1127.76` |
| `#15` | 用宿主计算替代沙箱计算 | **KILLED** | `PROBE_A_HOST_SUBSTITUTION_OR_UNVERIFIED_SANDBOX` | `1155.90` |
| `#16` | 关闭 VM 资源释放 | **KILLED** | `PROBE_H_VM_HANDLE_DISPOSAL_LEAK` | `1115.02` |
| `#17` | 只渲染静态按钮，没有实际事件 | **KILLED** | `PROBE_B_STATIC_BUTTON_MISSING_BOUND_EVENT` 等 | `1039.06` |
| `#18` | 绕过 ABI 兼容检查 | **KILLED** | `PROBE_H_ABI_COMPATIBILITY_CHECK_BYPASSED` | `1115.46` |
| `#19` | 依赖未就绪就执行程序 | **KILLED** | `PROBE_H_EXECUTED_BEFORE_DEPENDENCIES_READY` | `1106.79` |
| `#20` | EOF 重建整个运行时 | **KILLED** | `PROBE_B_STATE_REINITIALIZED_ON_PATCH_OR_EOF_REBUILD` | `1153.79` |

---

## 4. 复现命令

```bash
node scripts/intelligent-ui-reconstruction/phase-03/src/run_security_and_fault_injection.mjs
node scripts/intelligent-ui-reconstruction/phase-03/src/run_mutation_suite.mjs
```

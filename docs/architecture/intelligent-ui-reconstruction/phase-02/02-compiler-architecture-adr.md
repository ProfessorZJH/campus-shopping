# 02 · 服务端增量编译器架构与技术选型 ADR

## 1. 背景与决策目标

Phase 02 需要交付可直接供后续正式生产接入的独立服务端增量编译器核心，同时与现有仓库工具链（Node.js 22、TypeScript 5.8、Python 3.11 FastAPI `ai-service`、Spring Boot 3 Java 权威交易层）协同，并为 Phase 03 客户端 QuickJS-NG WASM Runtime 提供无需二次解析原始模型文本的程序产物。

## 2. 技术栈选型决策（`PROJECT_DECISION`）

- **编译器核心语言**：**TypeScript 5.8（Strict Mode） / Node.js 22 ESM**，独立包路径 [`packages/intelligent-ui-compiler/`](../../../../packages/intelligent-ui-compiler/package.json)。
- **语法解析与 Schema 基础设施**：
  - 外层混合文档流（UTF-8 解码、Markdown 围栏/行内代码、`:::js` 块边界、JSX 标签栈、属性与 `{expression}` 平衡扫描）：自研零回溯持久化状态机（`O(Δn)` 游标推进，跨 `pushBytes` 保持精确词法状态）。
  - 闭合后的受控 JS 块与闭合 JSX 表达式单元：调用成熟 `acorn@8.14.1` + `acorn-jsx@5.3.2` 进行**单次有界单元 ESTree 解析**（已提交单元永不重解析）。
  - 生成后 ES2022 纯程序片段静态语法校验：调用纯 `acorn.parse(..., { ecmaVersion: 2022 })`（不含 JSX 插件、**零执行**）。
  - 协议契约校验：`ajv@8.17.1`（JSON Schema Draft 2020-12）。
- **与 Python `ai-service` 的后续接入架构**：**常驻本地编译进程（Resident Compiler Service over Local HTTP/SSE or Unix/Named-Pipe IPC）**，本阶段已交付可独立运行的常驻 HTTP/SSE 回环服务 [`loopbackServer.ts`](../../../../packages/intelligent-ui-compiler/src/server/loopbackServer.ts)。

### 选型依据（十维评估）

1. **语言规范一致性**：与 Phase 01 离线 Oracle 共享同一套冻结 JSON Schema 与组件注册表数据，使用标准 ECMAScript 2022 ESTree 语义，避免 Python 手写 JS 解析器的语法偏差。
2. **真实增量处理能力**：分页 `Int32Array` UTF-8 解码 + 持久化 `jsxStack` 游标状态机，每个分片仅推进新增字节。
3. **单次编译成本**：常驻 Node V8 JIT 预热后 `256KiB` 未闭合大 `<Stack>` `p50 = 37.89ms`，单次 `1KiB` `pushBytes` `p50 = 0.13ms`。
4. **跨请求隔离**：无任何模块级可变文档状态；每个请求实例化独立 `CompilerSession`，100 会话并发交错推入实测 0 串扰。
5. **生命周期管理**：显式 `STREAMING → FINISHED → DISPOSED` 状态机，`dispose()` 立即清空解码页、语法栈、符号表与补丁缓冲。
6. **可观测性**：内置 17+ 项真实路径操作计数器与 13 项分阶段毫秒计时器（[`session.ts`](../../../../packages/intelligent-ui-compiler/src/types/session.ts)）。
7. **长期维护成本**：复用仓库已有 Node/TypeScript 生态，未无意义引入 Rust、C++ 或分布式中间件。
8. **构建系统兼容性**：纯 `tsc` 独立构建（0 外部打包器耦合），单包锁定依赖仅 4 个成熟运行时库。
9. **后续 QuickJS 客户端适配**：JSX（含 `.map()` 内嵌 JSX）在服务端直接降级为标准 ES2022 `__rt.createElement` 程序片段，QuickJS-NG 无需内置 JSX 转译器。
10. **安全边界**：进程启动时冻结只读组件注册表；禁止每个 token 启动子进程；禁止在 Node 宿主内加载或执行任何模型代码。

## 3. 模块分层结构

```mermaid
flowchart TD
  Chunk["原始 UTF-8 字节分片 (Uint8Array)"] --> UTF8["utf8/incrementalDecoder.ts\n分页 Int32Array RFC 3629 增量解码"]
  UTF8 --> Lexer["lexer/persistentLexer.ts\n18 模态持久化词法状态机 + LIFO JSX 栈"]
  Lexer --> Sem["semantics/incrementalAnalyzer.ts\nR1/R2 作用域 / 纯度 / 调用图 / 别名追踪"]
  Sem --> Codegen["codegen/programGenerator.ts\niui-program/1.0 受控 ES2022 代码生成"]
  Lexer --> FF["firstFrame/firstFrameJudge.ts\n编译期 4+2 阶段首帧里程碑判定"]
  Codegen --> Patch["patch/patchEmitter.ts\nBlockPatchEnvelope v1.0 单调增量补丁"]
  FF --> Patch
  Patch --> SSE["server/loopbackServer.ts\n常驻本地 HTTP/SSE 流式传输"]
  SSE --> Consumer["consumer/blockPatchConsumer.ts\n零解析器平台无关补丁回放消费者"]
```

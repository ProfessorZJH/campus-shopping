# PR 验收模板 · Intelligent UI Reconstruction（Phase 01 — Phase 12 通用）

> 复制本模板补充至仓库标准 `.github/pull_request_template.md` 各节或作为阶段架构审查附件。

## 1. 阶段定位与影响的能力矩阵 ID

- **所属阶段**：`Phase XX — <阶段名称>`（必须对应 13 阶段正式路线 `Phase 00` — `Phase 12` 之一）
- **基线分支 / 前置 Commit**：`<base-sha>`
- **实验验证层级覆盖**：`L0 / L1 / L2 / L3 / L4`（明确说明未覆盖层级，严禁以低层级结果冒充高层级验收）
- **本 PR 变更的架构能力 ID（必填，对照 `CAPABILITY-MATRIX.json`）**：

| 能力 ID | 能力名称 | 变更前状态 | 变更后状态 | 关键源码路径 | 可执行验证命令 |
|---|---|---|---|---|---|
| `IUI-ARCH-XXX` | 待填写 | `NOT_STARTED` / `PARTIAL` / ... | `IMPLEMENTED` / `VERIFIED` / ... | `path/to/file` | `command` |

- **架构偏移与 13 阶段治理声明**：
  - [ ] 本 PR **未删除** `ARCHITECTURE-CHARTER.md` 冻结的任何核心能力，未压缩 `Phase 00`–`Phase 12` 正式路线，未在 `Phase 12` 全量验收并获批前切换默认引擎或删除 OpenUI / React 历史兼容路径，未降低既有 Oracle 验收强度。
  - [ ] （若勾选此项必须暂停合并并进入显式架构审查）本 PR 提议调整已冻结技术路线，详见独立替代方案评估文档：`<link>`。

## 2. 复杂度与流式增量实测（适用于编译器 / 解析器 / Reconciler / 传输变更）

| 输入规模 | 分片大小 / 帧数 | 编译/解析总耗时 (ms) | 单帧最大耗时 (ms) | 历史字符重扫放大比 | 累计网络传输字节 | 峰值内存增量 |
|---|---:|---:|---:|---:|---:|---:|
| `1KB` | | | | | | |
| `4KB` | | | | | | |
| `16KB` | | | | | | |
| `64KB` | | | | | | |
| `256KB` | | | | | | |

## 3. 因果行为 Oracle 与真实浏览器/模型实验结果

- **Oracle 负向自测结果**：`PASS / FAIL`（拒绝陷阱数：`X / Y`）
- **确定性基准集（公开 24 题 + 历史归档集 + 新增盲测集）**：
  - 通过：`X` / 失败：`Y` / 不支持：`Z` / 阻塞：`W`
- **真实模型实验（标明实际请求模型与上游 `response.model`、重复次数 `n`、冷/热启动、总 Token 与费用）**：
  - 模型与环境：`<provider / response.model>`
  - 结果汇总：`<pass / fail / failover / cost>`
- **多视口与深浅色真实浏览器核验（`1440×900` Light/Dark、`390×844`、`360×800`）**：
  - 横向溢出检查：`<0 px overflow>`
  - 控制台与页面未捕获异常：`<0 errors>`
  - 证据文件索引：`<relative links>`

## 4. 商城交易权威与安全边界核验

- [ ] 商品单价、库存、经营状态与订单确认 100% 由 Java/MySQL 权威快照实时核验（AI 零交易写权限）。
- [ ] 隔离运行时（Worker / WASM / 沙箱）零宿主 DOM / Cookie / 凭据 / 未授权网络外发访问。
- [ ] `python -X utf8 scripts/verify-release.py` 及受影响 CI 分片全部通过。

## 5. 已知限制、风险与下一阶段准入建议

- **未验证范围 / 客观阻塞项（`BLOCKED` / `NOT_RUN`）**：
- **遗留风险（标注 P0 / P1 / P2）**：
- **审阅结论状态**：`READY_FOR_INDEPENDENT_REVIEW` 或 `BLOCKED_WITH_PARTIAL_EVIDENCE`

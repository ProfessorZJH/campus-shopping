# Intelligent UI Reconstruction · 架构防偏移审查清单（Review Checklist）

本清单供完整 13 阶段（`Phase 00` — `Phase 12`）提交前自审与外部独立审查使用。任何一项触发红线均不得标记为 `READY_FOR_MERGE`。

## 一、信息归属与诚实性核查

- [ ] **四分类标注完整**：所有技术事实与设计均明确标注 `[Cat-A]`（OpenAI 官方公开事实）、`[Cat-B]`（合理工程推导）、`[Cat-C]`（第三方分析/开源实现）、`[Cat-D]`（本项目自主方案）或 `[UNKNOWN]`。
- [ ] **零伪造官方背书**：未将 `"DIL"`、JSON Patch、`QuickJS-WASM`、`OpenUI Lang` 或自研语法描述为 OpenAI 官方已公开内部实现。
- [ ] **模型真实性透明**：所有评测记录均区分请求模型与上游实际返回 `response.model`，所有 Failover、回退或离线替身样本均单独统计，零静默降级冒充真实模型通过。

## 二、核心架构防偏移核查（对照 `CAPABILITY-MATRIX.json`）

- [ ] **能力 ID 显式声明**：PR 描述已完整列出受影响的 `IUI-ARCH-001`..`IUI-ARCH-016` 能力 ID 及状态跃迁。
- [ ] **零静默削减核心能力**：未删除多 UI Block 混排、模型自主 JS 编程、服务端增量编译、隔离沙箱执行、流式提前交互或用户状态保持能力。
- [ ] **零预制组件逃避**：未通过新增专用 `CampusXXX` 业务组件或硬编码宿主函数来绕过通用运行时/编译器能力缺陷。
- [ ] **复杂度实测证明**：任何宣称“增量”或 $O(1)$ / $O(N)$ 的解析、编译或协调改动，均附有 `1KB / 4KB / 16KB / 64KB / 256KB` 五档输入实测曲线与历史重扫放大比数据。

## 三、评测 Oracle 与真实浏览器门禁核查

- [ ] **严守 13 阶段路线与切流禁令（R1-08）**：未擅自压缩 `Phase 00`–`Phase 12` 治理路线，未在 `Phase 05` 提前切流或删除 OpenUI / React 历史兼容路径；`verify_capability_matrix.py` 13 阶段治理校验通过。
- [ ] **实验层级诚实标注（L0–L4）**：明确区分 L0 静态分析、L1 确定性运行时、L2 真实模型回放、L3 真实模型实时流式并发与 L4 正式商城 Java/MySQL/浏览器端到端，不以模拟重挂载冒充正式 `Guide.vue` 页面，不以 L1 前端组件状态冒充 L4 交易确认。
- [ ] **7 门禁统一行为 Oracle（R1-01）**：核心确定性与真实模型评测入口均直连同一套统一行为 Oracle；每个关键交互至少 **2 个不同输入值** + **逆向/边界操作**，验证 `操作前状态 -> 真实 DOM 操作 -> 独立参考算法预期输出 -> 无关兄弟状态保持 -> 后续流分片零覆盖 -> 流结束零回弹`；无法可靠定位动态控件时标记 `NEEDS_REVIEW` 而非 `PASS`。
- [ ] **Oracle 负向测试通过**：`test_oracle_negative.py` 证明统一 Oracle 100% 拒绝全部 16 项负向陷阱（含外部构造的 `E01`/`H03` 无关计数器 `0→1` 二次点击失效反例直穿真实 `verify_live_output_in_browser()` 入口）。
- [ ] **阶段缓存隔离与可复现（R1-03）**：`Capture -> Browser Replay -> Semantic Evaluation` 三阶段解耦；默认 `replay`/`evaluate` 不复用旧判分结果，运行 Manifest 绑定全部 12 项参数哈希，`test_pipeline_cache_isolation.py` 5/5 通过。
- [ ] **五类视口与主题实测**：已在真实 Chromium（`1440×900` 浅色、`1440×900` 深色、`390×844` 移动、`360×800` 窄屏）完成截图、零未捕获控制台异常与零横向溢出（`scrollWidth <= innerWidth + 2`）核验。

## 四、商城交易安全与工程门禁核查

- [ ] **DDD 七模块与交易底线未受破坏**：`python -X utf8 scripts/verify-release.py` 通过；AI 零交易写权限、Java/MySQL 实时复验价格与库存、`Propagation.NEVER` 与 `external_allowed=0` 物理零外发保持不变。
- [ ] **零敏感信息与零本机路径泄漏**：`git diff` 不含任何 API Key、Token、Cookie、`.env` 内容或本机绝对路径（如 `C:\Users\...`、`G:\develop\...`）。
- [ ] **可独立复现**：所有提交的脚本、固定数据与证据均可由独立审查者在隔离工作树按 `README.md` 命令一键复现。

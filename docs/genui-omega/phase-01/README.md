# Project GenUI Ω — Phase 01：生成式 UI 正式接入与动态界面组合

> **分支**：`feat/genui-omega-phase-01-composable-ui`（堆叠于 PR #143 冻结基线 `2092cf7c1a969476d0be55c0ae5917885f55c787`）
> **冻结技术路线**：**Route C** — `@openuidev/lang-core@1.3.1` + `zod@4.6.7` (`jitless: true`) + 原生 Vue 3 薄适配层 + 24 组件受控目录 + Java/MySQL 权威数据水合 + `slotId` 隔离状态仓 + 既有 SSE v2 通道与提案确认事务。

## 文档索引（10 份必交报告）

1. [01-architecture.md](01-architecture.md) — 生产架构、修改前后调用链、文件职责、开源依赖及 Phase 00.5.1 遗留项收口
2. [02-protocol-contract.md](02-protocol-contract.md) — `genui-omega-v1` 与 `genui-v2` 协议契约、SSE v2 事件流与防模板化门禁
3. [03-component-catalog.md](03-component-catalog.md) — 24 个受控可组合组件规范、黑名单拦截与局部故障隔离
4. [04-authoritative-data-binding.md](04-authoritative-data-binding.md) — Java/MySQL 权威水合、整数分精度模型与真实提案加购事务边界
5. [05-streaming-and-state.md](05-streaming-and-state.md) — 七层状态所有权、`slotId` 多位置/多消息隔离、SSE `revision` 与旧版兼容
6. [06-security-and-compatibility.md](06-security-and-compatibility.md) — 解析前 DAG/循环/UTF-8 字节门禁、`zod` `jitless` 与严格 CSP 实证
7. [07-real-model-acceptance.md](07-real-model-acceptance.md) — DeepSeek (24) + Gemini (8) 真实全链路验收与 Q09a/b/c 结构自由度铁证
8. [08-browser-and-visual-evidence.md](08-browser-and-visual-evidence.md) — Chromium E2E、真实 `trd_cart_item` 落库、4 视口截图与 3 段操作录屏
9. [09-performance-report.md](09-performance-report.md) — 端到端/首绘/可交互/100 次本地交互性能与 `bundleGzipDelta` 实测
10. [10-known-limitations.md](10-known-limitations.md) — 诚实披露未验证范围、已知局限与 Phase 02 承接清单

## 原始证据与复现脚本

- 全链路验收脚本：[scripts/run_phase01_acceptance.py](scripts/run_phase01_acceptance.py)
- 真实多模型脱敏数据：[benchmark/results_phase01_real_models.json](benchmark/results_phase01_real_models.json)
- 真实浏览器 E2E 与严格 CSP 数据：[benchmark/results_phase01_browser_e2e.json](benchmark/results_phase01_browser_e2e.json)
- 桌面/移动端 7 张截图与 3 段 WebM 录屏：[evidence/](evidence/)

## 一键复现命令

```powershell
# 1. 前端格式、类型检查、单测与生产防泄漏校验
npm run format:check --prefix frontend
npm run typecheck --prefix frontend
npm test --prefix frontend
npm test --prefix experiments/genui-engine-eval
python scripts/build-ui-bundle.py --check

# 2. DDD 边界与 Python 回归测试
python -X utf8 scripts/verify-ddd-boundaries.py
Push-Location ai-service; python -m pytest -q; Pop-Location

# 3. Java 全模块测试与打包
.\mvnw.cmd package -pl campus-shopping-app -am -q

# 4. 真实隔离 MySQL + DeepSeek/Gemini + Chromium E2E 全链路验收
python -X utf8 docs/genui-omega/phase-01/scripts/run_phase01_acceptance.py --deepseek-rounds 2 --gemini-subset 8
```

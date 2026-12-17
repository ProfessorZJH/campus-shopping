# 分支统一与 `codex/genui-x` 归档决议（2026-12-17）

> **决议日期**：2026-12-17  
> **审计范围**：本地全部分支（`main`、`codex/commercial-instant-retail-v3`、`refactor/first-principles-v4`、`codex/genui-x`）及全部 Git Worktree（`G:/develop/campus-shopping`、`G:/develop/campus-shopping-v4`、`G:/develop/campus-shopping-genui-x`）  
> **关联架构基线**：[ADR-025](decisions.md#adr-025第一性原理极简架构收敛与-v4-终态基线2026-12-16accepted) · [ADR-026](decisions.md#adr-026wave-2-双运行模式向量架构exact--milvus轻量版本补偿一致性与单-redis-安全收敛2026-12-16accepted) · [ADR-027](decisions.md#adr-027wave-4-严守小傅哥-ddd-七模块架构不变收口-http-状态码与统一业务错误码协议2026-12-16accepted) · [v4 终态验收与开题同步手册](../thesis/V4-REFACTOR-AND-OPENING-SYNC.md)

---

## 一、分支与工作区拓扑实测快照

以下事实均由只读 Git 命令（`git worktree list --porcelain`、`git branch -vv`、`git merge-base`、`git rev-list`、`git status`）在 2026-12-17 实测核验：

| 分支名称 | 当前 HEAD | 绑定工作区与类型 | 与 `main` 血缘关系 | 定位与处置结论 |
|---|---|---|---|---|
| `main` | `d9c7d0d8` | 未检出（待回切至主工作区） | 基准线（PR #139） | 长期发布主干；严格为 `v3` 与 `v4` 的直系祖先，待两路汇合后以 `--ff-only` 前移至 `v4` |
| `codex/commercial-instant-retail-v3` | `03f7e897` | `G:/develop/campus-shopping`（**主工作区**，`.git` 目录所在） | 严格领先 `main` 34 个提交（`0 / 34`），且为 `v4` 直系祖先 | 过渡阶段分支（已完整包含于 `v4`）；合流前需保护该工作区下未追踪开题资料与待移植的 7 份前端源码改动 |
| **`refactor/first-principles-v4`** | `109ffcec`（含本轮规范/归档提交） | `G:/develop/campus-shopping-v4`（链接 worktree） | 严格领先 `main` 44+ 个提交（`0 / 44`），领先 `v3` 10+ 个提交 | **唯一演进主线**；在 Lane A 样式移植与浏览器 E2E 收口后以 `--ff-only` 无损合入 `main` |
| `codex/genui-x` | `f3849bf6` | `G:/develop/campus-shopping-genui-x`（链接 worktree，工作树干净） | **历史分叉实验分支**：共同祖先 `a7a88b36`（PR #122，早于 `167f727e` PR #124），领先 5 个实验提交，**落后 `main` 19 个提交、落后 `v4` 63 个提交** | **不回并主线**；打附注归档标签 `archive/genui-x-pre-v4` 留痕研究过程后，移除临时 worktree 与冗余分支 |

> **关键祖先关系核验**：
> - `git merge-base --is-ancestor main refactor/first-principles-v4` → 退出码 `0`（`True`，严格直系祖先，`main...v4` 计数为 `0 / 44`，可 100% 保证 `git merge --ff-only` 无冲突、无额外合并提交）；
> - `git merge-base --is-ancestor main codex/commercial-instant-retail-v3` → 退出码 `0`（`True`）；
> - `git merge-base --is-ancestor codex/commercial-instant-retail-v3 refactor/first-principles-v4` → 退出码 `0`（`True`）；
> - `git merge-base main codex/genui-x` = `git merge-base refactor/first-principles-v4 codex/genui-x` = `a7a88b3635edec2fcb30763d1258591bc202608e`（注意：`a7a88b36` 为 `167f727e` 的直系祖先，因此 `167f727e..codex/genui-x` 与 `a7a88b36..codex/genui-x` 均唯一列出以下 5 个提交）。

---

## 二、`codex/genui-x` 5 个提交考古审计与处置结论

### 2.1 五个实验提交逐项盘点

| 提交 | 提交说明 | 改动规模 | 核心内容 | 在当前 v4 主线中的状态 |
|---|---|---|---|---|
| `86efb9ef` | `docs(genui-x): record ADR-GENUI-X-01 dual-layer streaming architecture from blind PoC evaluation` | 1 文件，`+44` | 3 方案竞争性盲审对比（JSONL / OpenUI DSL / A2UI Hybrid）与双层 Tagged-DSL 架构设想 | 研究资料，留作标签归档参考，不需合入主线代码 |
| `74c8b7d1` | `feat(ai-service): add GenUI-X streaming compiler, UI skill runtime, and 21x-289x stream optimizations` | 7 文件，`+2,629 / -85` | `genui_protocol.py`（1,455 行）、`genui_skill.py`（259 行）、`provider_stream.py` 及流式缓冲优化 | 依赖已移除的旧流式结构；主线已由 Wave 3 神经符号 v2 + `genui_stream.py` 取代 |
| `fcbb7ece` | `feat(java-ai): add GenUiAuthoritySanitizer domain policy and SSE v2 ui_patch authority relay` | 11 文件，`+2,627 / -30` | `GenUiAuthoritySanitizer.java`（1,215 行）、SSE `ui_patch` 中继及单测（975 行） | 主线已由 `GenUiBlockHydrator.java` + Wave 4 标准 SSE 两阶段异常隔离覆盖核心权威复验能力 |
| `9a2d9a52` | `feat(frontend): build GenUI-X lazy-reactive engine, 35-component design system, and Guide streaming integration` | 38 文件，`+12,126 / -75` | `frontend/src/genui/` 12 文件（4,045 行）、35 组件、接入旧版 `Guide.js` 且双写 `campus-shopping-app/src/main/resources/static/src/*` 与 `ui.bundle.js` | **与主线严重冲突且已被取代**：修改已废弃的 `Guide.js` 与已移出 Git 的 `static/` 副本；主线已落地精简 Vue SFC 版 GenUI v2（`frontend/src/components/genui/*` 12 模块） |
| `f3849bf6` | `docs(testing): record Project GenUI-X verification report, scorecard, and multimodal extension spec` | 1 文件，`+188` | 千例评测成绩单、多 Agent 调度台账、红队审计与多模态 `$ref` 扩展设想 | 具有较高实验复盘与论文参考价值，随归档标签永久保留 |

### 2.2 为什么决定“归档不回并”

1. **基线严重滞后，硬合并破坏 Wave 1～4 架构收敛**：`codex/genui-x` 分叉于 `a7a88b36`（PR #122），落后 `v4` 达 63 个提交，早于 Vue SFC 全面迁移（`e79eabc3`）、ESM 路由分包（`fef1b42b`）、移除静态构建副本入 Git（`06f0da6f`）、双模式向量与单 Redis（`ba58c350`）、结构化属性与神经符号 v2（`cccef83e`）以及 HTTP 状态码与统一错误码协议（`c41ce860`）。
2. **生产能力已被主线 GenUI v2 精简取代**：`v3` + `v4` 主线已完整落地生产级 GenUI v2（`ai-service/app/genui_stream.py`、`GenUiBlockHydrator.java`、`frontend/src/components/genui/*` 12 个组件/模块，具备 60fps 打字机节拍、流式块级展示、实时库存/预算进度/PK 对比与画布工作台）。若强行合入 GenUI-X 的 17,600+ 行并行 DSL 编译器与 35 组件体系，会制造双套并行 GenUI 引擎，直接违背 [ADR-025](decisions.md#adr-025第一性原理极简架构收敛与-v4-终态基线2026-12-16accepted) 第一性原理极简原则。
3. **研究价值可通过附注标签零成本永久留存**：其盲审 PoC 数据、Tagged-DSL 压缩消融、懒响应式 `shallowRef` 10k 节点压测与 DAG DoS 红队防护结论，通过附注标签 `archive/genui-x-pre-v4` 即可随时用 `git show archive/genui-x-pre-v4:docs/testing/GENUI-X-20261207.md` 完整查阅，既零代码污染又不丢失任何实验史料。

### 2.3 正式处置决议

- **主线定位**：确立 `refactor/first-principles-v4` 为唯一开发与发布主线，待并行 Lane A（v3 首页样式移植与浏览器 E2E 收口）提交并通过门禁后，以 `git merge --ff-only` 无损合入 `main`。
- **`codex/genui-x` 处置**：
  1. 在 `f3849bf6` 上打附注归档标签 `archive/genui-x-pre-v4`；
  2. 移除临时 worktree `G:/develop/campus-shopping-genui-x` 与本地冗余分支 `codex/genui-x`；
  3. **永不回并 `main` 或 `refactor/first-principles-v4`**。

---

## 三、原主工作区 `G:/develop/campus-shopping` 资产保护清单（严禁误删）

经实测，`G:/develop/campus-shopping` 是本仓库的**主工作区**（`.git` 真实目录所在处，其余两个目录为链接 worktree）。当前该工作区检出在 `codex/commercial-instant-retail-v3`（`03f7e897`），存在两类本地文件，收口操作前必须严格区分：

1. **已追踪的 15 处本地修改（待 Lane A 确认移植完成且提交至 `v4` 后方可安全丢弃）**：
   - 7 份前端源码与测试：`frontend/src/components/HomeDiscoveryBanner.vue`、`frontend/src/pages/Home.vue`、`frontend/src/styles/{base,consumer,responsive,themes}.css`、`frontend/tests/suite_consumer_catalog.py`；
   - 8 份旧版入库构建产物（v4 已彻底移出 Git）：`campus-shopping-app/src/main/resources/static/src/styles/{base,consumer,responsive,themes}.css`、`campus-shopping-app/src/main/resources/static/{ui-build.json,ui.bundle.js}`、`frontend/{ui-build.json,ui.bundle.js}`。
2. **未追踪与本地忽略的个人开题/工程资料（绝对严禁删除！）**：
   - `docs/thesis/` 下未追踪的开题答辩 PPT 与逐字稿：
     - `张嘉辉_20261203开题答辩完整逐字稿与预测30题.md`
     - `张嘉辉_开题答辩PPT_冰蓝翡翠信息图_A开题对齐版_1206答辩精修版.pptx`
     - `张嘉辉_开题答辩PPT_冰蓝翡翠信息图_B深度工程版.pptx`
     - `张嘉辉_开题答辩PPT_清雅学术新版.pptx`
     - 以及同目录下已有/忽略的 `.docx` / `.pptx` / `.html` / 5 分钟讲稿（含可能打开的 Office 锁文件 `~$...pptx`）；
   - 本地工具与私有配置：`.agents/skills/screenshot-to-fullstack/SKILL.md`、`.apifox/.gitignore`、`.apifox/settings.json` 及本地私有 `.env`。

> **操作红线**：在 `G:/develop/campus-shopping` 执行分支收口时，**严禁删除该目录，严禁执行 `git clean -fd` / `git clean -fdx`**；只允许使用路径精确的 `git checkout -- <已确认移植的15个已追踪文件>` 清理已追踪脏改动，从而 100% 保留上述所有未追踪开题资料与私有配置。

---

## 四、两路汇合后的精确安全执行步骤（收口手册）

> **前提条件**：并行 Lane A 已在 `G:/develop/campus-shopping-v4`（`refactor/first-principles-v4`）完成 v3 首页样式移植与浏览器 E2E 修复并提交，且 `git -C G:/develop/campus-shopping-v4 status --short` 为空、全量门禁通过。

### 步骤 1：为 `codex/genui-x` 创建附注归档标签并移除临时工作区

```powershell
# 1. 在 G:/develop/campus-shopping-v4 核实 codex/genui-x 指向 f3849bf6 且工作区干净
git -C G:/develop/campus-shopping-genui-x status --short
git -C G:/develop/campus-shopping-v4 rev-parse --short codex/genui-x

# 2. 创建附注归档标签（永久留痕，与仓库既有 archive/* 命名一致）
git -C G:/develop/campus-shopping-v4 tag -a archive/genui-x-pre-v4 f3849bf6 -m "Archive experimental Project GenUI-X branch (forked at a7a88b36, superseded by mainline GenUI v2 + v4 baseline; see docs/architecture/BRANCH-CONSOLIDATION-20261217.md)"

# 3. 核验标签可读性（确认文档与提交完整保留）
git -C G:/develop/campus-shopping-v4 show --stat archive/genui-x-pre-v4

# 4. 安全移除临时 worktree 与本地分支（已通过标签留痕，无需 --force 覆盖未提交改动）
git -C G:/develop/campus-shopping worktree remove G:/develop/campus-shopping-genui-x
git -C G:/develop/campus-shopping branch -D codex/genui-x
```

### 步骤 2：在主工作区 `G:/develop/campus-shopping` 无损 Fast-Forward 合入 `main`

```powershell
# 1. 再次核实 main 严格为 refactor/first-principles-v4 的直系祖先（必须输出 exit 0）
git -C G:/develop/campus-shopping merge-base --is-ancestor main refactor/first-principles-v4

# 2. 仅恢复已由 Lane A 移植完成的 15 个已追踪文件（绝不使用 git clean，完整保留 docs/thesis/*.pptx/.md 等未追踪资产！）
git -C G:/develop/campus-shopping checkout -- `
  frontend/src/components/HomeDiscoveryBanner.vue `
  frontend/src/pages/Home.vue `
  frontend/src/styles/base.css `
  frontend/src/styles/consumer.css `
  frontend/src/styles/responsive.css `
  frontend/src/styles/themes.css `
  frontend/tests/suite_consumer_catalog.py `
  frontend/ui-build.json `
  frontend/ui.bundle.js `
  campus-shopping-app/src/main/resources/static/src/styles/base.css `
  campus-shopping-app/src/main/resources/static/src/styles/consumer.css `
  campus-shopping-app/src/main/resources/static/src/styles/responsive.css `
  campus-shopping-app/src/main/resources/static/src/styles/themes.css `
  campus-shopping-app/src/main/resources/static/ui-build.json `
  campus-shopping-app/src/main/resources/static/ui.bundle.js

# 3. 核实仅剩受保护的未追踪文件，无已追踪脏改动
git -C G:/develop/campus-shopping status --short

# 4. 切回 main 并严格以 --ff-only 前移至 refactor/first-principles-v4
git -C G:/develop/campus-shopping checkout main
git -C G:/develop/campus-shopping merge --ff-only refactor/first-principles-v4

# 5. 核实主工作区 docs/thesis/ 开题 PPT 与逐字稿全部完好
Get-ChildItem -LiteralPath "G:\develop\campus-shopping\docs\thesis" -File | Select-Object Name, Length
```

### 步骤 3：合流后清理冗余工作区与分支（需用户明确确认后执行）

```powershell
# 1. 核实 G:/develop/campus-shopping-v4 干净且 HEAD == main 后，移除临时 v4 worktree
git -C G:/develop/campus-shopping-v4 status --short
git -C G:/develop/campus-shopping worktree remove G:/develop/campus-shopping-v4

# 2. 安全删除已完全合入 main 的本地过渡分支（使用小写 -d，由 Git 二次校验 100% 已合入）
git -C G:/develop/campus-shopping branch -d codex/commercial-instant-retail-v3
git -C G:/develop/campus-shopping branch -d refactor/first-principles-v4

# 3. 核验最终分支、工作区与归档标签状态
git -C G:/develop/campus-shopping worktree list
git -C G:/develop/campus-shopping branch -vv
git -C G:/develop/campus-shopping tag -l "archive/*"
```

> **推送边界**：上述步骤全程仅作用于本地 Git 仓库；是否向远端 `origin` 推送 `main`、`archive/genui-x-pre-v4` 或清理远端历史分支，须在本地合流复验通过后另行由用户明确授权执行。

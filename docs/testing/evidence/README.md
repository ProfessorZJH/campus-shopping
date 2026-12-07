# 测试证据归档说明

为控制主仓库体积，2026-12-02 之前的 581 份历史原始验收证据（约 18.4 MB，包含 2026-10-29 至 2026-11-25 各批次截图、JSON 日志与 `tested-sources.json`）已完整归档至 Git 标签 **`archive/evidence-pre-20261202`**。

- **本目录保留**：`ai-retrieval-evaluation.json`（2.2 KB，供 `ai-service/tests/test_evaluation_runner.py` 回归测试与活跃评测变更引用）。
- **日常本地回归**：默认写入 `.gitignore` 忽略的 `var/verify/` 目录，不再污染已跟踪目录。
- **CI 或正式发布留档**：显式设置环境变量 `CAMPUS_EVIDENCE_DIR=docs/testing/evidence` 即可按需生成当次证据。

## 恢复历史证据命令

```bash
# 查看单个历史证据文件
git show archive/evidence-pre-20261202:docs/testing/evidence/<相对路径>

# 完整检出历史证据目录到本地临时查看
git checkout archive/evidence-pre-20261202 -- docs/testing/evidence
```

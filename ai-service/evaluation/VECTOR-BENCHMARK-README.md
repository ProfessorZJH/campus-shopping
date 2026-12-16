# Exact vs Milvus 对照实验基准套件使用说明（Wave 2 Lane C）

本套件位于 `ai-service/evaluation/vector_bench/`，配套 [ADR-026](../../docs/architecture/decisions.md#adr-026wave-2-双运行模式向量架构exact--milvus轻量版本补偿一致性与单-redis-安全收敛2026-12-16accepted) 与 [WAVE2-VECTOR-AND-REDIS-PLAN.md](../../docs/architecture/WAVE2-VECTOR-AND-REDIS-PLAN.md) 第 7 章，用于对 **Exact（NumPy float32 精确余弦检索）** 与 **Milvus（HNSW / IVF_FLAT）** 进行完全公平、反伪造、可复现的对照评测。

---

## 1. 核心原则与双轨道隔离

1. **严格双轨道隔离（严禁混表、严禁编造数据）**：
   - **Track A（`real_business` / `REAL_BUSINESS_DATASET`）**：读取仓库评测集（`campus-shopping-v1`、`campus-shopping-v2`）或导出的真实业务 JSONL，评估商品/知识检索精度与可选 RAGAS 端到端质量。
   - **Track B（`synthetic_scale` / `SYNTHETIC_STRESS`）**：按固定随机种子（默认 `20261216`）在单位球面上生成聚簇高斯向量与仿真校园元数据，覆盖 `1,000 / 10,000 / 100,000 / 1,000,000` 梯度规模及 3 档过滤选择率（无过滤、类目中过滤 ~8.3%、商户+属性高过滤 ~1–2%）。
2. **公平对比与诚实状态**：
   - Exact 与 Milvus 消费完全一致的数据集、L2 归一化 `float32` 向量、查询集、过滤条件与 Top-K，并以 Exact 结果作为 `ANN Recall@K` 的绝对真值基准。
   - **严禁拿本地 Mock 冒充 Milvus**：未提供 `--milvus-uri` 或目标 Milvus 不可达时，Milvus 后端诚实标记 `NOT_RUN`。
   - **RAM 前置门禁**：Track B 在分配向量前按照 `1.8 * N * dim * 4B` 检查可用物理内存，不足时自动标记 `SKIPPED_INSUFFICIENT_MEMORY`，绝不 OOM 崩溃或估造数据。
   - **RAGAS 门禁**：未显式开启 `--enable-ragas` 并配置真实 LLM Judge 时诚实标记 `NOT_RUN`，且非 `PUBLIC`（`externalAllowed=false`）内容物理零外发。

---

## 2. 覆盖的 11 类指标

1. `Recall@K`（$K \in \{5, 10, 20, 50\}$，Track A）
2. `MRR`（Track A）
3. `NDCG@K`（增益 $2^{\text{grade}}-1$、折损 $\log_2(\text{rank}+1)$，Track A）
4. `ANN Recall@K`（以 Exact Top-K 为真值计算交集占比，Track A & B）
5. 延迟分位 `P50 / P95 / P99` (ms，nearest-rank，区分 `retrievalOnly` 与 `endToEnd`)
6. 吞吐 `QPS`（并发梯度 `1, 4, 8`，单独记录 `errorRate`）
7. 资源占用（Python 进程 `peakRssMb`、`cpuTimeMs`、`avgCpuPercent`）
8. `indexBuildTimeMs`（索引构建与加载时间）
9. `updateVisibilityLatencyMs`（新增/更新至可检索延迟 `upsertToVisible` 与下架/删除即时失效延迟 `invalidateToGone`）
10. `startupRecoveryTimeMs`（冷启动从持久化向量恢复并完成首条 Top-K 查询耗时）
11. `RAGAS`（`context_relevancy` / `faithfulness` / `answer_relevancy` / `context_precision` / `context_recall`，未配真实 Judge 时标 `NOT_RUN`）

每次运行在指定输出目录（默认 `ai-service/var/evaluation/vector-bench/<run-id>/`）生成：
- `manifest.json`（Git commit、随机种子、规模/维度、数据集 SHA-256、主机 CPU/RAM 快照、`SKIPPED_*` / `NOT_RUN` 原因）
- `results.json` 与 `metrics.json`（结构化全量指标）
- `summary.md` 与 `report.md`（双轨道严格分章的 Markdown 对比报告）

---

## 3. 常用复现命令（在 `ai-service/` 目录执行）

### 3.1 本地 Exact 冒烟运行（1,000 向量合成轨道）

```powershell
python -m evaluation.vector_bench `
  --track synthetic_scale `
  --scales 1000 `
  --dim 256 `
  --backends exact `
  --concurrency 1 `
  --min-queries 50 `
  --qps-duration-sec 0.2 `
  --output-dir var/verify/vector-bench-smoke
```

### 3.2 Track A：真实业务数据集 Exact 基准（含未配置 Milvus/RAGAS 诚实标注 `NOT_RUN`）

```powershell
python -m evaluation.vector_bench `
  --track real_business `
  --dataset campus-shopping-v2 `
  --split test `
  --dim 256 `
  --backends exact,milvus_hnsw,milvus_ivf `
  --top-k 5,10,20,50 `
  --output-dir var/evaluation/vector-bench/run-real-exact
```

自定义导出 JSONL 数据集：

```powershell
python -m evaluation.vector_bench `
  --track real_business `
  --dataset path/to/exported_business.jsonl `
  --dim 1024 `
  --backends exact `
  --output-dir var/evaluation/vector-bench/run-real-export
```

### 3.3 连接真实 Milvus 进行 Exact vs HNSW vs IVF_FLAT 完整对比

```powershell
# Track A（真实业务数据集 + 真实 Milvus）
python -m evaluation.vector_bench `
  --track real_business `
  --dataset campus-shopping-v2 `
  --dim 1024 `
  --backends exact,milvus_hnsw,milvus_ivf `
  --milvus-uri http://127.0.0.1:19530 `
  --top-k 5,10,20,50 `
  --concurrency 1,4,8 `
  --output-dir var/evaluation/vector-bench/run-real-milvus

# Track B（梯度规模压测 + 内存前置门禁）
python -m evaluation.vector_bench `
  --track synthetic_scale `
  --scales 1000,10000,100000,1000000 `
  --dim 1024 `
  --backends exact,milvus_hnsw,milvus_ivf `
  --milvus-uri http://127.0.0.1:19530 `
  --concurrency 1,4,8 `
  --top-k 10,20,50 `
  --output-dir var/evaluation/vector-bench/run-scale-milvus
```

### 3.4 独立单元测试

```powershell
python -m pytest tests/test_vector_benchmark.py -q
```

---

## 4. 硬件内存估算表（RAM 前置门禁参考）

门禁阈值公式：`required_ram_bytes = 1.8 * N * dim * 4B`（包含 `float32` 向量矩阵、元数据与检索工作集余量）。

| 向量规模 `N` | `dim = 256` 原始向量 | `dim = 256` 门禁阈值 (1.8x) | `dim = 768` 原始向量 | `dim = 768` 门禁阈值 (1.8x) | `dim = 1024` 原始向量 | `dim = 1024` 门禁阈值 (1.8x) |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `1,000` | `0.98 MB` | `1.76 MB` | `2.93 MB` | `5.27 MB` | `3.91 MB` | `7.03 MB` |
| `10,000` | `9.77 MB` | `17.58 MB` | `29.30 MB` | `52.73 MB` | `39.06 MB` | `70.31 MB` |
| `100,000` | `97.66 MB` | `175.78 MB` | `292.97 MB` | `527.34 MB` | `390.63 MB` | `703.13 MB` |
| `1,000,000` | `976.56 MB` | `1,757.81 MB (~1.72 GB)` | `2,929.69 MB (~2.86 GB)` | `5,273.44 MB (~5.15 GB)` | `3,906.25 MB (~3.81 GB)` | `7,031.25 MB (~6.87 GB)` |

当宿主机可用 RAM（或 `--max-memory-mb` / `VECTOR_BENCH_MAX_MEMORY_MB` 上限）低于门禁阈值时，对应规模档位自动记录 `SKIPPED_INSUFFICIENT_MEMORY` 并保留真实宿主机硬件快照。

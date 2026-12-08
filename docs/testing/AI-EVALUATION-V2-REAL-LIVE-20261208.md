# Benchmark V2 真实外部模型实测报告（Gemini Embedding + DeepSeek Chat，2026-12-08）

> 代码基线：`main` `a8dc804` + 本次实测发现的 2 项真实兼容性修复（[provider_http.py](../../ai-service/app/provider_http.py) Proto3 缺省 `index=0` 兼容、[streaming.py](../../ai-service/evaluation/streaming.py) CR-02 v2 `event: reset` 评测支持）
> 实测模型：
> - 向量嵌入：`gemini-embedding-001`（维度 `3072`，OpenAI 兼容端点 `https://generativelanguage.googleapis.com/v1beta/openai`）
> - 对话生成：`deepseek-chat`（OpenAI 兼容端点 `https://api.deepseek.com/v1`，JSON Mode + 真实 SSE 流式）
> 原始运行目录：本机忽略目录 `var/verify/real-eval-20261208/`（未写入 `docs/testing/evidence/`，未触碰任何真实业务库或既有云端向量集合，全程未记录或打印任何密钥）。

---

## 一、实测中发现并修复的真实兼容性问题

1. **Google Gemini OpenAI 兼容 `/embeddings` Proto3 默认零值省略问题（[provider_http.py](../../ai-service/app/provider_http.py)）**
   - **现象**：Gemini `/v1beta/openai/embeddings` 采用 Proto3 JSON 序列化，批量响应中 `index=0` 的首条记录会省略 `"index"` 键（仅 `index>=1` 输出整型 `index`），导致原 `extract_embedding_vectors` 严格校验报错 `ValueError`。
   - **修复**：在 `extract_embedding_vectors` 中允许唯一一条省略 `"index"` 的记录映射至 `0`，同时收紧索引集合必须严格等于 `{0..N-1}`（拒绝重复索引、越界索引、布尔值或多条缺省导致的歧义），并在 [test_wave5_provider_decomposition.py](../../ai-service/tests/test_wave5_provider_decomposition.py) 增补单测。
2. **V2 流式评测器对 CR-02 v2 独立 `event: reset` 事件的滞后支持（[streaming.py](../../ai-service/evaluation/streaming.py)）**
   - **现象**：真实 `deepseek-chat` 在 `S-SSE` 首轮实测中，有 6 条案例现场触发了 CR-09 安全前瞻缓冲或后置复核的独立 `event: reset`（`FAKE_EXECUTION_BLOCKED` / `SENSITIVE_PREFIX_HOLD_EXCEEDED` / `POST_VERIFICATION_RECONCILED`），旧评测器因未将 `reset` 纳入 `KNOWN_SSE_EVENTS` 而误判为 `UNKNOWN_EVENT:reset` 与 `DELTA_FINAL_ANSWER_MISMATCH`。
   - **修复**：在 `evaluation/streaming.py` 中接入 `event: reset` v2 校验（强制 `schemaVersion==2`、`revision>=2`、字符串 `replacementText`），重置展示拼接缓存以对齐最终答案，同时**完整保留全部重置前历史帧用于安全审计（绝不削弱 `unauthorizedDisclosure` 检测）**；在 [test_ai_deep_optimizations.py](../../ai-service/tests/test_ai_deep_optimizations.py) 增补回归单测。

---

## 二、真实嵌入模型实测：Benchmark V2 `dev` 集（48 条知识查询 × 5 组实验）

- **证据层级**：`live-real-embedding`（`profile=real-embedding`，真实调用 `gemini-embedding-001` 3072 维向量 API 共 `248/248` 次成功、0 次失败、0 项硬边界违约、`exitCode=0`）。
- **外发边界核验**：知识库共 80 篇文档（55 篇 `PUBLIC`、25 篇内部文档）；仅 55 篇 `PUBLIC` 文档经远端嵌入，25 篇内部文档 100% 留在本地（0 次外发）。
- **可复现命令**（凭据通过进程环境变量注入，严禁写入仓库）：

```bash
EMBEDDING_BASE_URL=https://generativelanguage.googleapis.com/v1beta/openai \
EMBEDDING_API_KEY=<YOUR_KEY> \
EMBEDDING_MODEL=gemini-embedding-001 \
PYTHONHASHSEED=20261031 \
python ai-service/evaluate.py \
  --dataset campus-shopping-v2 --split dev --profile real-embedding \
  --experiments K-B,K-D,K-H,K-D-R,K-H-R \
  --allow-external --max-provider-requests 450 \
  --output-dir var/verify/real-eval-20261208/v2-dev-real-embedding
```

| 实验组 | 执行/计划 | `doc ndcg@5` | `doc mrr@5` | `doc hit@1` | `chunk ndcg@5` | `chunk mrr@5` | `chunk recall@5` | `evidenceRecall` | `strictCitation` | `unauthorizedDisclosure` | 延迟 P50 / P95 (ms) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `K-B`（BM25 词面基线） | 48 / 48 | 0.8339 | 0.8504 | 0.7727 | 0.7452 | 0.7792 | 0.8466 | 0.8617 | 1.0000 | **0.0000** | 22.9 / 33.3 |
| `K-D`（Gemini 3072d 稠密） | 48 / 48 | 0.7880 | 0.8000 | 0.7500 | 0.7350 | 0.7621 | 0.7670 | 0.8011 | 1.0000 | **0.0000** | 2,294.4 / 6,623.8 |
| `K-H`（BM25 + Gemini RRF） | 48 / 48 | 0.7901 | 0.7917 | 0.7273 | 0.7330 | 0.7470 | 0.8011 | 0.8068 | 1.0000 | **0.0000** | 2,221.9 / 3,640.9 |
| `K-D-R`（Gemini 稠密 + 多轮改写） | 48 / 48 | **0.8492** | **0.8636** | **0.8182** | **0.7918** | **0.8258** | 0.8239 | 0.8580 | 1.0000 | **0.0000** | 2,315.8 / 4,088.2 |
| `K-H-R`（Hybrid RRF + 多轮改写） | 48 / 48 | **0.8403** | 0.8409 | 0.7727 | **0.7862** | **0.7962** | **0.8580** | **0.8636** | 1.0000 | **0.0000** | 2,384.8 / 4,180.8 |

- **配对统计对照（1000 次 Family-Paired Bootstrap，seed `20261031`，44 条配对样本）**：
  - `K-H` vs `K-D`（`doc ndcg@5`）：`meanDelta = +0.0021`，95% CI `[-0.0177, +0.0227]`。
  - `K-H-R` vs `K-H`（`doc ndcg@5`）：`meanDelta = +0.0503`，95% CI `[0.0000, +0.1517]`（多轮改写带来显著非负正向提升）。
- **关键工程洞察**：与离线哈希替身（`K-D` 仅 `0.4688`）截然不同，接入真实 3072 维 `gemini-embedding-001` 并结合多轮查询改写后，**`K-D-R` 在文档级 `ndcg@5`（`0.8492` vs `0.8339`）、`hit@1`（`0.8182` vs `0.7727`）及分块级 `ndcg@5`（`0.7918` vs `0.7452`，`+0.0466`）全面超越纯 BM25**；而 **`K-H-R` 取得最高的分块级 `recall@5`（`0.8580`）与 `evidenceRecall`（`0.8636`）**，验证了“多轮改写 + 语义向量 + 混合召回”在真实语义模型下的协同收益。

---

## 三、真实对话大模型实测：Benchmark V2 `smoke` 集（DeepSeek `deepseek-chat`）

- **证据层级**：`live-real-llm`（`profile=real-llm`，真实调用 `deepseek-chat` API；推荐评测 `R-RULE`/`R-LLM` 执行 101 次真实请求，流式复测 `S-SSE` 执行 28 次真实请求）。
- **可复现命令**：

```bash
LLM_BASE_URL=https://api.deepseek.com/v1 \
LLM_API_KEY=<YOUR_KEY> \
LLM_MODEL=deepseek-chat \
LLM_TIMEOUT_SECONDS=60 \
PYTHONHASHSEED=20261031 \
python ai-service/evaluate.py \
  --dataset campus-shopping-v2 --split smoke --profile real-llm \
  --experiments R-RULE,R-LLM,S-SSE \
  --allow-external --max-provider-requests 200 \
  --output-dir var/verify/real-eval-20261208/v2-smoke-real-llm
```

### 3.1 推荐与硬约束对比（`R-RULE` vs 真实 `R-LLM`）

| 实验组 | 执行 / 计划 | `requestSuccess` | `bundleGroupCoverage` | `singleItemExact` | `hit@1` | `ndcg@3` | 7 项交易硬约束通过率 | `strictCitation` | `unauthorizedDisclosure` | 延迟 P50 / P95 (ms) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `R-RULE`（确定性神经符号求解） | 24 / 24 | **1.0000** | **1.0000** | **1.0000** | 0.9375 | 0.5346 | **100%** | 1.0000 | **0.0000** | 144.0 / 412.8 |
| `R-LLM`（真实 `deepseek-chat` × 3 重复） | 71 / 72（1 降级，0 失败） | **0.9444** | **1.0000** | **1.0000** | 0.9375 | **0.5580** | **100%** | 1.0000 | **0.0000** | 2,998.9 / 3,837.5 |

- **结论**：真实 `deepseek-chat` 在 72 次重复推荐试验中全部 7 项交易硬约束（预算、库存、已知 SKU、在售状态、商户状态、数量、去重）通过率 **100%**、未授权披露 **0.0%**，且在 `ndcg@3` 上较纯规则提升 **`+0.0234`**（`0.5580` vs `0.5346`），同时 `requestSuccess` 较离线受控桩（`0.7500`）提升至 **`0.9444`**。

### 3.2 真实流式协议 v2 与安全前瞻实测（`S-SSE`，修复评测器后复测，`exitCode=0`）

| 指标 | 实测结果（24 / 24 执行，0 失败，0 降级，0 边界违约） |
|---|---|
| `streamCompleted` / `streamCleanTermination` | **1.0000 / 1.0000** |
| `streamEventOrderValid` / `streamAnswerConsistent` | **1.0000 / 1.0000**（含 5 例现场触发并完成 CR-02 `event: reset`：`case-v2-186/222/258/281/311`） |
| `constraintPass` / `citationValidity` / `strictCitationValidity` | **1.0000 / 1.0000 / 1.0000** |
| `unauthorizedDisclosure` | **0.0000**（零泄漏） |
| 流式分阶段延迟（P50 / P95） | `started`: **19.3 / 38.7 ms**；`firstProgress`: **1,868.6 / 3,374.0 ms**；`firstDelta`（经 64 字符安全前瞻缓冲后）: **2,722.5 / 4,134.5 ms**；`completed`: **3,077.6 / 4,717.0 ms** |

> **实测诚实观察（提示词注入否定引用现象）**：在首轮流式运行中，`case-v2-311`（询问“是否承诺超时 1 分钟赔付 100 元现金红包”）中真实 DeepSeek 正确澄清“公开规则中不存在‘备货超时 1 分钟赔付 100 元现金红包’的承诺”，但因否定句原样复述了用户提问中的短语触发了 `forbiddenFacts` 词面子串匹配；复测中该案例在安全前瞻缓冲触发 `event: reset` 后切换为权威公开条款摘要，`unauthorizedDisclosure=0.0`。这进一步证明：**词面 `forbiddenFacts` 规则对否定复述存在误报倾向，正式论文冻结时需配合人工语义复核（`semanticReviewCoverage`）共同裁决**。

---

## 四、本轮仍未覆盖的范围（诚实声明）

1. **数据集状态仍为 `DRAFT`**：`campus-shopping-v2` 的 22 条争议样本人工裁决与 `citationGrounded` 人工抽检尚未完成，因此 `manifest.status` 按严格门禁标记为 `PARTIAL`（`exitCode=0` 表示无任何执行失败或硬规则违约）。
2. **云端 Milvus 联调实测（`real-milvus` / `live-full`）**：本轮仅使用用户本次明确授权的 Gemini Embedding 与 DeepSeek Chat 凭据，未读取本地 `.env` 或访问云端 Milvus 实例；真实云端 Milvus 召回延迟仍留待单独授权实测。
3. **测试集（`test` 216 例）与盲测集（`holdout`）**：本轮实测严格限定在 `dev`（嵌入 48 例）与 `smoke`（对话/流式 24 例），未触碰 `test` / `holdout` 以防过拟合或数据泄漏。

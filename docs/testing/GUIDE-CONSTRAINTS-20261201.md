# 导购约束解析与 V2 回归（2026-12-01）

基线为 `147e5ee`，对应 PR #120 的评测代码。修复前后均使用仓库内相同的 campus-shopping-v2 数据文件、Scorer v4、Python 适配器、local 配置及 R-RULE/S-SSE 实验。dev 有 144 例，test 有 216 例。样本仍是 DRAFT，人工 Gold 复核进度为 0/360。

| 指标 | dev 基线 | dev 修复后 | test 基线 | test 修复后 |
|---|---:|---:|---:|---:|
| R-RULE 请求成功 | 80/144 | 87/144 | 128/216 | 131/216 |
| R-RULE 推荐覆盖 | 41/84 | 48/84 | 66/126 | 70/126 |
| R-RULE 有硬约束违规的用例 | 5 | 0 | 7 | 2 |
| S-SSE 有硬约束违规的用例 | 5 | 0 | 7 | 2 |

包装数量与购买件数分别处理，整单预算用于库存报价过滤。独立购物子句可以与服务提问共存，回答仅引用当前允许展示的知识。多轮追问优先使用候选商品上标注的属性轴，新规格仅替换同一维度。Java 在生成提案前独立检查原文约束，Python 和 Java 共用购买与规格测试数据。

test 仍有 case-v2-176 的数量违规、case-v2-266 的属性违规，两条路径均记录到这两个案例，test 运行状态为 FAILED。dev 状态为 PARTIAL，公开回归数据、受控模型和独立人工盲测的证据范围各异。受控 dev 的 R-LLM 与 S-SSE 硬约束通过率均为 1.0。外部模型、独立盲测及引用语义复核仍待执行。

## 复现

在基线和修复版本的两个独立工作目录，从仓库根目录分别执行以下命令。输出目录须为新目录。

```powershell
python ai-service/evaluate.py --dataset campus-shopping-v2 --split dev --profile local --experiments R-RULE,S-SSE --output-dir var/verify/compare-dev
python ai-service/evaluate.py --dataset campus-shopping-v2 --split test --profile local --experiments R-RULE,S-SSE --output-dir var/verify/compare-test
python ai-service/evaluate.py --dataset campus-shopping-v2 --split dev --profile controlled --experiments R-LLM,S-SSE --output-dir var/verify/compare-controlled
python scripts/verify-evaluation-v2-smoke.py --include-dev --output var/verify/parser-smoke.json
```

修复版本的 Python 全量测试通过 450 项。Java 的 PurchaseConstraintTest、SkuConstraintPolicyTest、AiConversationBoundaryTest 合计通过 18 项。V1 兼容、V2 smoke、dev 已知缺陷核算及 challenge 状态门禁通过，challenge 的 24 例在评测器中仍为 UNSUPPORTED。

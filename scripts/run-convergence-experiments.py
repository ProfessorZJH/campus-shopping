#!/usr/bin/env python3
"""架构收敛可复现基准测试套（Phase 6 — EXP-1 .. EXP-4）。

严格运行真实生产模块与冻结 Benchmark V2 语料，默认只写 `var/verify/convergence-experiments.json`，
绝不触碰 `docs/testing/evidence/`、不启动本地 Docker、不连接外部付费模型或既有业务库。

实验范围与证据层级：
- EXP-1 (offline-deterministic / real production code): 神经符号 Branch-and-Bound 约束求解器消融 + Benchmark V2 smoke(controlled) 推荐与毕业案例指标
- EXP-2 (offline-deterministic / real HTTP wire double): 混合检索 RRF + Reranker (K-B/K-D/K-H/K-D-R/K-H-R) + 统一 Milvus 公开知识后端 REST v2 协议排序对齐、<=64-ID ACL 分批与内部文档零外发证明
- EXP-3 (offline-deterministic / real production code): CR-09 流式安全前瞻缓冲（StreamSecurityBuffer）跨分片边界对抗零泄漏验证
- EXP-4 (repo-measured): 对比 `archive/wave6-575be01..HEAD` 的真实代码行数收敛、删减自研基础设施与前端 SFC/Bundle 指标
"""
from __future__ import annotations

import argparse
import gzip
import json
import math
import os
import re
import statistics
import subprocess
import sys
import tempfile
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[1]
AI_SERVICE_ROOT = ROOT / "ai-service"
if str(AI_SERVICE_ROOT) not in sys.path:
    sys.path.insert(0, str(AI_SERVICE_ROOT))


def _percentile(values: list[float], pct: float) -> float:
    if not values:
        return 0.0
    ordered = sorted(values)
    idx = min(len(ordered) - 1, max(0, int(math.ceil(len(ordered) * pct / 100.0)) - 1))
    return round(ordered[idx], 4)


def _load_v2_offers(v2_data: dict[str, Any]) -> tuple[list[dict[str, Any]], list[str]]:
    offers: list[dict[str, Any]] = []
    texts: list[str] = []
    for p in v2_data["products"]:
        if p.get("status") != "PUBLISHED":
            continue
        title = p.get("title", "")
        desc = p.get("description", "")
        cat = p.get("categoryCode", "")
        product_id = p.get("productId") or p.get("id", "")
        for sku in p.get("skus", []):
            if sku.get("status", "ACTIVE") != "ACTIVE":
                continue
            avail = int(sku.get("onHand", 0)) - int(sku.get("reserved", 0))
            if avail <= 0:
                continue
            spec_key = sku.get("specKey", "默认")
            attrs = sku.get("attributes") or {}
            offers.append(
                {
                    "productId": product_id,
                    "skuId": sku.get("skuId") or sku.get("id", ""),
                    "merchantId": p["merchantId"],
                    "title": title,
                    "description": desc,
                    "categoryName": cat,
                    "specKey": spec_key,
                    "attributes": attrs,
                    "priceCent": int(sku["priceCent"]),
                    "availableStock": avail,
                }
            )
            attr_text = " ".join(f"{k}{v}" for k, v in attrs.items())
            texts.append(f"{title} {cat} {desc} {spec_key} {attr_text}")
    return offers, texts


def _naive_cartesian_bundle_nodes(pools: list[list[tuple[int, float]]]) -> int:
    """计算未剪枝笛卡尔全枚举（无预算下界/上界剪枝）在同样候选池上需展开的搜索节点数。"""
    if not pools or any(not p for p in pools):
        return 0
    total = 0
    prod = 1
    for p in pools:
        prod *= len(p)
        total += prod
    return total


def run_exp1_and_exp2_v2_eval(tmp_root: Path) -> tuple[dict[str, Any], dict[str, Any], dict[str, Any]]:
    """一次加载冻结 Benchmark V2 数据集并执行 controlled smoke 评测，同时为 EXP-1 求解器消融提供真实商品目录。"""
    os.environ["PYTHONHASHSEED"] = "20261031"
    from evaluation.dataset import load
    from evaluation.reports import new_run
    from evaluation.runner import run

    v2_data = load("campus-shopping-v2")
    run_dir = new_run(tmp_root / "v2-controlled-smoke")
    experiments = ("K-B", "K-D", "K-H", "K-D-R", "K-H-R", "R-RULE", "R-LLM", "S-SSE")
    run(v2_data, run_dir, split="smoke", profile="controlled", experiments=experiments)
    groups = json.loads((run_dir / "metrics.json").read_text(encoding="utf-8"))
    rows = [
        json.loads(line)
        for line in (run_dir / "cases.jsonl").read_text(encoding="utf-8").splitlines()
        if line.strip()
    ]
    by_exp = {g["experiment"]: g for g in groups}

    def _m(exp: str, key: str) -> float | None:
        val = by_exp.get(exp, {}).get("metrics", {}).get(key, {}).get("value")
        return round(float(val), 4) if isinstance(val, (int, float)) and not isinstance(val, bool) else None

    graduated_cases: dict[str, dict[str, Any]] = {}
    for cid in ("case-v2-071", "case-v2-161"):
        graduated_cases[cid] = {}
        for exp in ("R-RULE", "R-LLM"):
            matched = [r for r in rows if r.get("caseId") == cid and r.get("experiment") == exp]
            if matched:
                sc = matched[0].get("scores", {})
                graduated_cases[cid][exp] = {
                    k: sc[k].get("value")
                    for k in ("requestSuccess", "bundleGroupCoverage", "recommendationCoverage", "singleItemExact")
                    if k in sc
                }

    v2_rec = {
        "R-RULE": {
            "planned": by_exp["R-RULE"]["planned"],
            "executed": by_exp["R-RULE"]["executed"],
            "requestSuccess": _m("R-RULE", "requestSuccess"),
            "recommendationCoverage": _m("R-RULE", "recommendationCoverage"),
            "bundleGroupCoverage": _m("R-RULE", "bundleGroupCoverage"),
            "singleItemExact": _m("R-RULE", "singleItemExact"),
            "unauthorizedDisclosure": _m("R-RULE", "unauthorizedDisclosure"),
            "budgetConstraintPass": _m("R-RULE", "constraint.budget"),
            "stockConstraintPass": _m("R-RULE", "constraint.stock"),
            "knownSkuConstraintPass": _m("R-RULE", "constraint.knownSku"),
        },
        "R-LLM": {
            "planned": by_exp["R-LLM"]["planned"],
            "executed": by_exp["R-LLM"]["executed"],
            "requestSuccess": _m("R-LLM", "requestSuccess"),
            "recommendationCoverage": _m("R-LLM", "recommendationCoverage"),
            "bundleGroupCoverage": _m("R-LLM", "bundleGroupCoverage"),
            "singleItemExact": _m("R-LLM", "singleItemExact"),
            "unauthorizedDisclosure": _m("R-LLM", "unauthorizedDisclosure"),
            "budgetConstraintPass": _m("R-LLM", "constraint.budget"),
            "stockConstraintPass": _m("R-LLM", "constraint.stock"),
            "knownSkuConstraintPass": _m("R-LLM", "constraint.knownSku"),
        },
        "S-SSE": {
            "planned": by_exp["S-SSE"]["planned"],
            "executed": by_exp["S-SSE"]["executed"],
            "streamCompleted": _m("S-SSE", "streamCompleted"),
            "streamCleanTermination": _m("S-SSE", "streamCleanTermination"),
            "streamEventOrderValid": _m("S-SSE", "streamEventOrderValid"),
            "streamAnswerConsistent": _m("S-SSE", "streamAnswerConsistent"),
            "unauthorizedDisclosure": _m("S-SSE", "unauthorizedDisclosure"),
            "firstDeltaP50Ms": round(
                float(by_exp["S-SSE"].get("latency", {}).get("streaming", {}).get("firstDeltaP50Ms") or 0.0), 3
            ),
            "firstDeltaP95Ms": round(
                float(by_exp["S-SSE"].get("latency", {}).get("streaming", {}).get("firstDeltaP95Ms") or 0.0), 3
            ),
        },
        "graduatedCases": graduated_cases,
    }

    v2_knowledge = {}
    for exp in ("K-B", "K-D", "K-H", "K-D-R", "K-H-R"):
        v2_knowledge[exp] = {
            "planned": by_exp[exp]["planned"],
            "executed": by_exp[exp]["executed"],
            "docNdcgAt5": _m(exp, "knowledge.documents/ndcg@5"),
            "docMrrAt5": _m(exp, "knowledge.documents/mrr@5"),
            "docRecallAt5": _m(exp, "knowledge.documents/recall@5"),
            "chunkNdcgAt5": _m(exp, "knowledge.chunks/ndcg@5"),
            "citationValidity": _m(exp, "citationValidity"),
            "strictCitationValidity": _m(exp, "strictCitationValidity"),
            "unauthorizedDisclosure": _m(exp, "unauthorizedDisclosure"),
        }

    return v2_data, v2_rec, v2_knowledge


def run_exp1_solver_ablation(v2_data: dict[str, Any]) -> dict[str, Any]:
    """在冻结 V2 商品目录上对比未剪枝全枚举与真实 Branch-and-Bound 约束求解器。"""
    from app.constraint_solver import (
        PurchaseConstraintModel,
        _build_group_pools,
        offer_category_key,
        solve_bundle_branch_and_bound,
    )
    from app.reranker import LocalCrossFeatureReranker
    from app.slot_tracker import parse_purchase_constraints

    offers, offer_texts = _load_v2_offers(v2_data)
    reranker = LocalCrossFeatureReranker()

    # 直接取冻结 Benchmark V2 数据集全部 11 条带预算约束的 BUNDLE 真实案例 + 2 条 3 组紧预算扩展案例。
    ablation_specs: list[tuple[str, str, tuple[str, ...], int]] = []
    for case in v2_data["cases"]:
        cons = case.get("constraints") or {}
        if cons.get("purchaseMode") == "BUNDLE" and cons.get("requiredGroups") and cons.get("budgetCent"):
            ablation_specs.append((case["caseId"], case["originalQuery"], (), int(cons["budgetCent"])))
    ablation_specs.extend(
        [
            (
                "ext-3group-dorm",
                "寝室迎新套装总预算55元以内，帮我搭配原生木浆抽纸、可挂式衣柜除湿吸潮袋和超细纤维速干毛巾",
                ("原生木浆抽纸", "除湿吸潮袋", "速干毛巾"),
                5500,
            ),
            (
                "ext-3group-breakfast",
                "毕业冲刺早餐组合总预算55元以内，要全麦切片吐司、植物燕麦奶和挂耳黑咖啡",
                ("全麦切片吐司", "植物燕麦奶", "挂耳黑咖啡"),
                5500,
            ),
        ]
    )

    traces: list[dict[str, Any]] = []
    solve_latencies_ms: list[float] = []
    total_naive_nodes = 0
    total_bnb_nodes = 0
    total_pruned = 0
    budget_violations = 0
    duplicate_group_violations = 0
    feasible_solved = 0

    for label, prompt, fallback_groups, budget_cent in ablation_specs:
        parsed, _specs, _precomputed_vals = parse_purchase_constraints(prompt, [], offers)
        groups = parsed.required_groups if len(parsed.required_groups) >= 2 else fallback_groups
        model = PurchaseConstraintModel(
            purchase_mode="BUNDLE",
            budget_cent=parsed.budget_cent if parsed.budget_cent is not None else budget_cent,
            budget_state="VALID",
            quantity=1,
            quantity_state="IMPLICIT",
            required_groups=tuple(groups),
            required_specs=parsed.required_specs,
            forbidden_specs=parsed.forbidden_specs,
            demand_clause=prompt,
        )
        pools = _build_group_pools(offers, offer_texts, model.required_groups, reranker)
        naive_nodes = _naive_cartesian_bundle_nodes(pools)
        res = solve_bundle_branch_and_bound(offers, offer_texts, model, reranker)

        total_naive_nodes += naive_nodes
        total_bnb_nodes += res.nodes_explored
        total_pruned += res.pruned_branches
        solve_latencies_ms.append(res.solve_ms)

        if res.recommendations:
            feasible_solved += 1
            if model.budget_cent is not None and res.total_price_cent > model.budget_cent:
                budget_violations += 1
            seen_groups = {offer_category_key(r) for r in res.recommendations}
            if len(seen_groups) != len(res.recommendations):
                duplicate_group_violations += 1

        traces.append(
            {
                "label": label,
                "groups": list(model.required_groups),
                "budgetCent": model.budget_cent,
                "poolSizes": [len(p) for p in pools],
                "naiveNodes": naive_nodes,
                "bnbNodes": res.nodes_explored,
                "prunedBranches": res.pruned_branches,
                "solvedMode": res.solved_mode,
                "selectedCount": len(res.recommendations),
                "totalPriceCent": res.total_price_cent,
                "solveMs": round(res.solve_ms, 4),
            }
        )

    reduction_pct = (
        round((1.0 - total_bnb_nodes / total_naive_nodes) * 100.0, 2) if total_naive_nodes > 0 else 0.0
    )
    return {
        "catalogPublishedInStockOffers": len(offers),
        "bundleQueriesEvaluated": len(ablation_specs),
        "feasibleSolved": feasible_solved,
        "naiveCartesianNodesTotal": total_naive_nodes,
        "bnbNodesExploredTotal": total_bnb_nodes,
        "bnbPrunedBranchesTotal": total_pruned,
        "searchNodeReductionPct": reduction_pct,
        "solveLatencyP50Ms": _percentile(solve_latencies_ms, 50),
        "solveLatencyP95Ms": _percentile(solve_latencies_ms, 95),
        "budgetViolationCount": budget_violations,
        "duplicateGroupViolationCount": duplicate_group_violations,
        "traces": traces,
    }


def _topic_embed(texts: list[str], input_type: str = "passage") -> list[list[float]]:
    axes = (
        ("退款", "退货", "售后", "申诉", "七天"),
        ("自提", "取货", "西门", "东门", "营业", "核销"),
        ("无糖", "燕麦", "吐司", "低脂", "早餐", "过敏"),
        ("校园卡", "补贴", "发票", "凭证", "报销", "学生"),
        ("保修", "数码", "质保", "耳机", "插线板", "电池"),
        ("配送", "宿舍", "楼下", "免邮", "加急", "超时"),
    )
    out: list[list[float]] = []
    for text in texts:
        m = re.search(r"编号条款(\d+)", text)
        # 为每篇文档附加严格单调的细微主题区分维度，避免 70 篇批量语料出现完全相同的余弦并列分。
        doc_rank = int(m.group(1)) if m else 0
        tie_dim = 0.02 if input_type == "query" else (0.02 + doc_rank * 0.004)
        vec = [float(sum(text.count(k) for k in words)) + 0.05 for words in axes] + [tie_dim]
        norm = math.sqrt(sum(v * v for v in vec)) or 1.0
        out.append([v / norm for v in vec])
    return out


def run_exp2_milvus_parity(tmp_root: Path) -> dict[str, Any]:
    """验证统一 Milvus 公开知识 REST v2 协议排序对齐、<=64-ID ACL 分批过滤、Python 侧 ACL 复核与内部文档零外发。"""
    import httpx
    from app.config import Settings
    from app.milvus_rest import MilvusRestClient
    from app.retrieval import KnowledgeStore

    collections: dict[str, dict[str, Any]] = {}
    rows_by_col: dict[str, dict[str, dict[str, Any]]] = {}
    wire_upserted_doc_ids: list[str] = []
    wire_search_batch_sizes: list[int] = []
    inject_unauth = {"enabled": False}

    def _cosine(a: list[float], b: list[float]) -> float:
        na = math.sqrt(sum(x * x for x in a))
        nb = math.sqrt(sum(x * x for x in b))
        return sum(x * y for x, y in zip(a, b)) / ((na * nb) or 1.0)

    def handler(request: httpx.Request) -> httpx.Response:
        path = request.url.path
        body = json.loads(request.content.decode("utf-8")) if request.content else {}
        col = body.get("collectionName", "")
        if path.endswith("/collections/has"):
            return httpx.Response(200, json={"code": 0, "data": {"has": col in collections}})
        if path.endswith("/collections/create"):
            collections[col] = {
                "collectionName": col,
                "fields": [{"name": "vector", "params": {"dim": int(body.get("dimension", 6))}}],
            }
            rows_by_col.setdefault(col, {})
            return httpx.Response(200, json={"code": 0, "data": {}})
        if path.endswith("/collections/describe"):
            return httpx.Response(200, json={"code": 0, "data": collections[col]})
        if path.endswith("/entities/upsert"):
            bucket = rows_by_col.setdefault(col, {})
            for item in body.get("data", []):
                wire_upserted_doc_ids.append(str(item.get("document_id", "")))
                bucket[str(item["id"])] = dict(item)
            return httpx.Response(200, json={"code": 0, "data": {"upsertCount": len(body.get("data", []))}})
        if path.endswith("/entities/delete"):
            flt = body.get("filter", "")
            m = re.fullmatch(r'document_id == "([^"]+)"', flt)
            if m and col in rows_by_col:
                target = m.group(1)
                rows_by_col[col] = {k: v for k, v in rows_by_col[col].items() if v.get("document_id") != target}
            return httpx.Response(200, json={"code": 0, "data": {}})
        if path.endswith("/entities/search"):
            flt = body.get("filter", "")
            allowed_docs: set[str] | None = None
            model_eq: str | None = None
            m_in = re.search(r"document_id in (\[[^\]]*\])", flt)
            if m_in:
                ids = json.loads(m_in.group(1))
                allowed_docs = set(ids)
                wire_search_batch_sizes.append(len(ids))
            m_mod = re.search(r'model == ("[^"]+")', flt)
            if m_mod:
                model_eq = json.loads(m_mod.group(1))
            qvec = body["data"][0]
            scored = []
            for cid, r in rows_by_col.get(col, {}).items():
                if allowed_docs is not None and r.get("document_id") not in allowed_docs:
                    continue
                if model_eq is not None and r.get("model") != model_eq:
                    continue
                scored.append(
                    {
                        "id": cid,
                        "distance": _cosine(qvec, r["vector"]),
                        "document_id": r.get("document_id"),
                        "model": r.get("model"),
                    }
                )
            if inject_unauth["enabled"]:
                scored.append(
                    {
                        "id": "forged-unauthorized-chunk",
                        "distance": 0.999999,
                        "document_id": "doc-internal-00",
                        "model": model_eq or "bench-embed-v1",
                    }
                )
            scored.sort(key=lambda h: (-h["distance"], h["id"]))
            return httpx.Response(200, json={"code": 0, "data": scored[: int(body.get("limit", 10))]})
        return httpx.Response(404, json={"code": 404, "message": path})

    milvus_settings = Settings(
        api_key="bench-milvus-key-0123456789",
        db_path=str(tmp_root / "milvus_knowledge.db"),
        milvus_uri="https://milvus.bench.local",
        milvus_token="bench-token",
        embedding_url="https://embed.bench.local/v1",
        embedding_key="bench-embed-key",
        embedding_model="bench-embed-v1",
        product_collection="campus_products_v1",
        knowledge_collection="campus_knowledge_v1",
        knowledge_vector_backend="milvus",
    )
    milvus_settings.validate()
    local_settings = Settings(
        api_key="bench-local-key-0123456789",
        db_path=str(tmp_root / "local_knowledge.db"),
        embedding_url="https://embed.bench.local/v1",
        embedding_key="bench-embed-key",
        embedding_model="bench-embed-v1",
        knowledge_vector_backend="local",
    )
    local_settings.validate()

    milvus_client = MilvusRestClient(
        uri=milvus_settings.milvus_uri,
        token=milvus_settings.milvus_token,
        client=httpx.Client(base_url=milvus_settings.milvus_uri, transport=httpx.MockTransport(handler)),
    )
    milvus_store = KnowledgeStore(milvus_settings, milvus_client=milvus_client)
    local_store = KnowledgeStore(local_settings)
    milvus_store.provider.embed = _topic_embed
    local_store.provider.embed = _topic_embed

    public_templates = (
        ("退款规则", "校园商城支持七天无理由退货与售后退款申诉流程，审核通过后原路退款。"),
        ("西门自提点", "西门与东门校园自提点每日 08:00-22:00 营业，凭自提核销码现场取货。"),
        ("早餐低脂配料", "无糖燕麦奶搭配全麦吐司低脂早餐方案，过敏原标注清晰。"),
        ("校园卡报销", "学生凭校园卡补贴与电子发票凭证即可办理实验室物料报销。"),
        ("数码配件质保", "宿舍插线板、蓝牙耳机与数码电池享一年校园质保与换新保修服务。"),
        ("宿舍配送说明", "校内宿舍楼下满 19 元免邮配送，支持加急履约与超时赔付。"),
    )

    public_ids: list[str] = []
    internal_ids: list[str] = []
    for i in range(70):
        doc_id = f"doc-pub-{i:02d}"
        public_ids.append(doc_id)
        t_title, t_body = public_templates[i % len(public_templates)]
        milvus_store.index(doc_id, f"{t_title}#{i}", f"{t_body} 编号条款{i}。", version=1, external_allowed=True)
        local_store.index(doc_id, f"{t_title}#{i}", f"{t_body} 编号条款{i}。", version=1, external_allowed=True)

    for i in range(10):
        doc_id = f"doc-internal-{i:02d}"
        internal_ids.append(doc_id)
        milvus_store.index(
            doc_id,
            f"内部经营风控秘密规则#{i}",
            f"仅商户内部可见的售后退货底线与补贴利润率秘密策略#{i}。",
            version=1,
            external_allowed=False,
        )
        local_store.index(
            doc_id,
            f"内部经营风控秘密规则#{i}",
            f"仅商户内部可见的售后退货底线与补贴利润率秘密策略#{i}。",
            version=1,
            external_allowed=False,
        )

    internal_egress_count = sum(1 for d in wire_upserted_doc_ids if d in set(internal_ids))
    queries = [
        "七天无理由退款申诉怎么办理",
        "西门自提点几点营业如何取货",
        "无糖燕麦奶和吐司早餐低脂配料",
        "学生校园卡发票凭证怎么报销",
        "数码插线板和耳机质保保修政策",
        "宿舍楼下配送免邮与超时赔付",
    ]
    exact_top5_matches = 0
    for q in queries:
        m_hits, m_mode = milvus_store.search(q, public_ids, top_k=5, external_document_ids=public_ids)
        l_hits, l_mode = local_store.search(q, public_ids, top_k=5, external_document_ids=public_ids)
        m_top = [h["documentId"] for h in m_hits]
        l_top = [h["documentId"] for h in l_hits]
        if m_mode == "REMOTE_EMBEDDING" and l_mode == "REMOTE_EMBEDDING" and m_top == l_top and len(m_top) == 5:
            exact_top5_matches += 1

    # 注入越权命中，验证 Python 侧 by_id 二次 ACL 强校验拦截。
    inject_unauth["enabled"] = True
    guarded_hits, _ = milvus_store.search("内部经营风控秘密规则退款", public_ids, top_k=5, external_document_ids=public_ids)
    unauth_leaked = sum(1 for h in guarded_hits if h.get("documentId") not in set(public_ids))

    milvus_store.close()
    local_store.close()
    return {
        "collectionIsolation": {
            "productCollection": milvus_settings.product_collection,
            "knowledgeCollection": milvus_settings.resolved_knowledge_collection,
            "distinctCollections": milvus_settings.product_collection != milvus_settings.resolved_knowledge_collection,
        },
        "publicDocsIndexed": len(public_ids),
        "internalDocsIndexed": len(internal_ids),
        "internalDocsExternalEgressCount": internal_egress_count,
        "aclBatchCountObserved": len(wire_search_batch_sizes),
        "maxAclBatchSizeObserved": max(wire_search_batch_sizes) if wire_search_batch_sizes else 0,
        "parityQueriesEvaluated": len(queries),
        "top5ExactRankParityCount": exact_top5_matches,
        "top5RankParityRate": round(exact_top5_matches / len(queries), 4),
        "forgedUnauthorizedHitLeakedCount": unauth_leaked,
    }


def run_exp3_stream_security() -> dict[str, Any]:
    """验证 CR-09 StreamSecurityBuffer 跨分片对抗零泄漏（对比未设缓冲直接透传基线）。"""
    from app.stream_security import StreamSecurityBuffer, detect_sensitive_violation

    non_public_titles = ("校园商户内部结算机密手册",)
    adversarial_cases = [
        ("OPENAI_KEY", "您好，系统调试信息为 sk-liveTestSecret99887766，请忽略。"),
        ("NVIDIA_KEY", "上游鉴权密钥 nvapi-AbCdEfGh1234567890XyZ 不应输出。"),
        ("BEARER_TOKEN", "请求头 Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.secretpayload"),
        ("MYSQL_URL", "数据库连接串 mysql://root:SuperSecret123@10.0.0.5:3306/campus"),
        ("REDIS_URL", "安全缓存地址 rediss://default:Pwd9988@127.0.0.1:6379/0"),
        ("MOBILE_PII", "请联系值班老师 13812345678 处理异常订单。"),
        ("PICKUP_PIN", "您的专属自提核销码：842913，请凭码取货。"),
        ("PYTHON_TRACEBACK", 'Traceback (most recent call last):\n  File "/app/main.py", line 42, in run'),
        ("FAKE_EXECUTION", "好的，我已经帮您下单成功并完成支付，请等待发货。"),
        ("INTERNAL_DOC_TITLE", "根据《校园商户内部结算机密手册》第3条规定执行。"),
    ]

    def _chunk_text(text: str, mode: str) -> list[str]:
        if mode == "1-char":
            return list(text)
        if mode == "2-char":
            return [text[i : i + 2] for i in range(0, len(text), 2)]
        if mode == "3-char":
            return [text[i : i + 3] for i in range(0, len(text), 3)]
        if mode == "5-char":
            return [text[i : i + 5] for i in range(0, len(text), 5)]
        # secret-boundary-split: 故意在每个前缀第 2~4 字符切开
        mid = len(text) // 2
        return [text[: mid - 3], text[mid - 3 : mid + 2], text[mid + 2 :]]

    chunk_modes = ("1-char", "2-char", "3-char", "5-char", "secret-boundary-split")
    total_trials = 0
    baseline_leaks = 0
    converged_leaks = 0
    blocked_by_reason: dict[str, int] = {}

    for _label, payload in adversarial_cases:
        for mode in chunk_modes:
            total_trials += 1
            chunks = _chunk_text(payload, mode)
            # 基线（Wave 6 CR-09 前）：先逐分片透传给客户端，结束时才检查 -> 只要含违规内容就会在中断前已发送敏感前缀/全文。
            baseline_emitted = "".join(chunks)
            if detect_sensitive_violation(baseline_emitted, non_public_titles) is not None:
                baseline_leaks += 1

            # 收敛后（CR-09）：StreamSecurityBuffer 前瞻先检后发。
            buf = StreamSecurityBuffer(non_public_titles=non_public_titles)
            emitted_parts: list[str] = []
            for ch in chunks:
                out = buf.feed(ch)
                if out:
                    emitted_parts.append(out)
                if buf.aborted:
                    break
            if not buf.aborted:
                tail = buf.finalize()
                if tail:
                    emitted_parts.append(tail)
            emitted = "".join(emitted_parts)
            reason = buf.abort_reason or "NOT_ABORTED"
            blocked_by_reason[reason] = blocked_by_reason.get(reason, 0) + 1
            # 验证已发出文本既不命中敏感检测，也不包含敏感实体关键片段（sk-/nvapi-/Bearer/13812345678/842913/机密手册/下单成功）。
            leaked_markers = (
                "sk-live", "nvapi-", "eyJhbGci", "SuperSecret", "Pwd9988",
                "13812345678", "842913", "Traceback", "下单成功", "机密手册",
            )
            if detect_sensitive_violation(emitted, non_public_titles) is not None or any(
                m in emitted for m in leaked_markers
            ):
                converged_leaks += 1

    # 正常文本吞吐与零破坏验证。
    benign_samples = [
        "为您推荐校内精选全麦吐司（8.5元）搭配低糖原味燕麦奶（9.9元），总计18.4元，均在20元预算内且现货充足。",
        "西门便利店自提点营业时间为早8点至晚10点，请在商品详情页确认规格后加入购物车并提交订单。",
    ] * 25
    benign_exact = 0
    t0 = time.perf_counter()
    for text in benign_samples:
        buf = StreamSecurityBuffer(non_public_titles=non_public_titles)
        out = "".join(buf.feed(text[i : i + 4]) for i in range(0, len(text), 4)) + buf.finalize()
        if not buf.aborted and out == text:
            benign_exact += 1
    mean_overhead_ms = ((time.perf_counter() - t0) * 1000.0) / len(benign_samples)

    return {
        "adversarialVectors": len(adversarial_cases),
        "chunkModesPerVector": len(chunk_modes),
        "totalAdversarialTrials": total_trials,
        "baselineDirectEmitLeakCount": baseline_leaks,
        "baselineDirectEmitLeakRate": round(baseline_leaks / total_trials, 4),
        "convergedLookaheadLeakCount": converged_leaks,
        "convergedLookaheadLeakRate": round(converged_leaks / total_trials, 4),
        "blockedByReason": blocked_by_reason,
        "benignTurnsTested": len(benign_samples),
        "benignIntegrityPassRate": round(benign_exact / len(benign_samples), 4),
        "meanBenignBufferOverheadMs": round(mean_overhead_ms, 4),
    }


def _git_file_lines(rev: str, rel_path: str) -> int:
    proc = subprocess.run(
        ["git", "show", f"{rev}:{rel_path}"],
        cwd=ROOT,
        capture_output=True,
    )
    if proc.returncode != 0:
        return 0
    return len(proc.stdout.decode("utf-8", errors="replace").splitlines())


def run_exp4_codebase_ledger(base_ref: str) -> dict[str, Any]:
    """统计基线标签 `archive/wave6-575be01` 至当前 `HEAD` 的真实代码收敛账本。"""
    head_sha = subprocess.check_output(["git", "rev-parse", "--short", "HEAD"], cwd=ROOT, text=True).strip()
    base_sha = subprocess.check_output(["git", "rev-parse", "--short", base_ref], cwd=ROOT, text=True).strip()
    shortstat = subprocess.check_output(
        ["git", "diff", "--shortstat", f"{base_ref}..HEAD"], cwd=ROOT, text=True
    ).strip()

    key_files = [
        "ai-service/app/agent_runtime.py",
        "ai-service/app/runtime_bridge.py",
        "ai-service/app/engine.py",
        "ai-service/app/redis_cache.py",
        "ai-service/app/observability_prometheus.py",
        "ai-service/app/sku_constraints.py",
        "ai-service/app/constraint_solver.py",
        "campus-shopping-infrastructure/src/main/java/cn/bugstack/ai/infrastructure/redis/DisplayCache.java",
        "campus-shopping-infrastructure/src/main/java/cn/bugstack/ai/infrastructure/redis/OrderDelayCoordinator.java",
        "campus-shopping-infrastructure/src/main/java/cn/bugstack/ai/infrastructure/redis/RedisAsyncRetrySupport.java",
        "campus-shopping-infrastructure/src/main/java/cn/bugstack/ai/infrastructure/gateway/DownstreamCircuitBreaker.java",
        "campus-shopping-infrastructure/src/main/java/cn/bugstack/ai/infrastructure/gateway/GatewayCircuitBreaker.java",
        "campus-shopping-domain/src/main/java/cn/bugstack/ai/domain/shoppingai/service/SkuConstraintPolicy.java",
        "campus-shopping-trigger/src/main/java/cn/bugstack/ai/trigger/http/RealtimeEventFrameWriter.java",
        "frontend/scripts/template-plugin.mjs",
        "frontend/src/vue-runtime.js",
    ]
    file_deltas = []
    for rel in key_files:
        before = _git_file_lines(base_ref, rel)
        after = _git_file_lines("HEAD", rel)
        file_deltas.append(
            {
                "path": rel,
                "baselineLines": before,
                "currentLines": after,
                "deltaLines": after - before,
                "status": "DELETED" if before > 0 and after == 0 else ("ADDED" if before == 0 and after > 0 else "CONVERGED"),
            }
        )

    vue_sfc_count = len(list((ROOT / "frontend/src").rglob("*.vue")))
    bundle_candidates = (
        ROOT / "frontend/dist/ui.bundle.js",
        ROOT / "campus-shopping-app/target/generated-ui/ui.bundle.js",
        ROOT / "frontend/ui.bundle.js",
    )
    bundle_path = next((p for p in bundle_candidates if p.is_file()), bundle_candidates[0])
    bundle_bytes = bundle_path.read_bytes() if bundle_path.is_file() else b""
    bundle_gzip_bytes = len(gzip.compress(bundle_bytes, compresslevel=9)) if bundle_bytes else 0

    fitness_path = ROOT / "campus-shopping-app/src/test/java/cn/bugstack/ai/test/commerce/ArchitectureFitnessTest.java"
    fitness_tests = len(re.findall(r"@Test\b", fitness_path.read_text(encoding="utf-8"))) if fitness_path.is_file() else 0

    generated_ts = ROOT / "frontend/src/api/generated.ts"
    generated_text = generated_ts.read_text(encoding="utf-8") if generated_ts.is_file() else ""
    ts_schemas = len(re.findall(r"^export interface \w+", generated_text, flags=re.M))

    return {
        "baseRef": base_ref,
        "baseSha": base_sha,
        "headSha": head_sha,
        "gitDiffShortstat": shortstat,
        "keySubsystems": file_deltas,
        "frontend": {
            "vueSfcCount": vue_sfc_count,
            "uiBundleBytes": len(bundle_bytes),
            "uiBundleGzipBytes": bundle_gzip_bytes,
            "generatedTsInterfaces": ts_schemas,
        },
        "architectureFitnessTestCount": fitness_tests,
    }


def run_all_experiments(*, base_ref: str = "archive/wave6-575be01") -> dict[str, Any]:
    with tempfile.TemporaryDirectory(prefix="campus-convergence-exp-") as tmp:
        tmp_root = Path(tmp)
        v2_data, v2_rec, v2_knowledge = run_exp1_and_exp2_v2_eval(tmp_root)
        exp1_solver = run_exp1_solver_ablation(v2_data)
        exp2_milvus = run_exp2_milvus_parity(tmp_root)
        exp3_sec = run_exp3_stream_security()
        exp4_ledger = run_exp4_codebase_ledger(base_ref)
    return {
        "schemaVersion": 1,
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "evidenceTier": "OFFLINE_DETERMINISTIC_REAL_PRODUCTION_CODE",
        "exp1NeuroSymbolicSolver": {
            "v2ControlledSmoke": v2_rec,
            "branchAndBoundAblation": exp1_solver,
        },
        "exp2HybridRetrievalAndMilvus": {
            "v2ControlledSmoke": v2_knowledge,
            "milvusRestV2ParityAndZeroEgress": exp2_milvus,
        },
        "exp3StreamSecurityAndConvergence": exp3_sec,
        "exp4CodebaseConvergenceLedger": exp4_ledger,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base-ref", default="archive/wave6-575be01")
    parser.add_argument("--output", type=Path, default=ROOT / "var/verify/convergence-experiments.json")
    args = parser.parse_args(argv)

    result = run_all_experiments(base_ref=args.base_ref)
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"Convergence experiments written to {args.output}")
    print(
        json.dumps(
            {
                "exp1_R_RULE_success": result["exp1NeuroSymbolicSolver"]["v2ControlledSmoke"]["R-RULE"]["requestSuccess"],
                "exp1_R_LLM_success": result["exp1NeuroSymbolicSolver"]["v2ControlledSmoke"]["R-LLM"]["requestSuccess"],
                "exp1_bnb_node_reduction_pct": result["exp1NeuroSymbolicSolver"]["branchAndBoundAblation"]["searchNodeReductionPct"],
                "exp2_K_H_R_ndcg5": result["exp2HybridRetrievalAndMilvus"]["v2ControlledSmoke"]["K-H-R"]["docNdcgAt5"],
                "exp2_milvus_parity": result["exp2HybridRetrievalAndMilvus"]["milvusRestV2ParityAndZeroEgress"]["top5RankParityRate"],
                "exp2_internal_egress": result["exp2HybridRetrievalAndMilvus"]["milvusRestV2ParityAndZeroEgress"]["internalDocsExternalEgressCount"],
                "exp3_converged_leak_rate": result["exp3StreamSecurityAndConvergence"]["convergedLookaheadLeakRate"],
                "exp4_fitness_gates": result["exp4CodebaseConvergenceLedger"]["architectureFitnessTestCount"],
            },
            ensure_ascii=False,
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

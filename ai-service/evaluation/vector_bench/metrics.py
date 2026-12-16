"""All 11 metric categories: IR accuracy, ANN Recall@K, nearest-rank latency, QPS, and resources."""
from __future__ import annotations

from collections.abc import Sequence
import math
from typing import Any

from .models import QueryItem


def nearest_rank_percentile(values: Sequence[float], p: float) -> float | None:
    """Compute nearest-rank percentile (0 < p <= 1); returns None on empty sequence."""
    if not values:
        return None
    if p <= 0.0:
        return float(min(values))
    if p >= 1.0:
        return float(max(values))
    ordered = sorted(float(v) for v in values)
    idx = max(0, math.ceil(p * len(ordered)) - 1)
    return ordered[idx]


def compute_latency_summary(samples_ms: Sequence[float]) -> dict[str, Any]:
    """Compute P50/P95/P99/mean/min/max latency statistics using nearest-rank percentiles."""
    if not samples_ms:
        return {
            "count": 0,
            "p50Ms": None,
            "p95Ms": None,
            "p99Ms": None,
            "meanMs": None,
            "minMs": None,
            "maxMs": None,
            "status": "NOT_RUN",
        }
    vals = [float(v) for v in samples_ms]
    return {
        "count": len(vals),
        "p50Ms": round(nearest_rank_percentile(vals, 0.50) or 0.0, 4),
        "p95Ms": round(nearest_rank_percentile(vals, 0.95) or 0.0, 4),
        "p99Ms": round(nearest_rank_percentile(vals, 0.99) or 0.0, 4),
        "meanMs": round(sum(vals) / len(vals), 4),
        "minMs": round(min(vals), 4),
        "maxMs": round(max(vals), 4),
        "status": "SCORED",
    }


def compute_recall_at_k(ranked_ids: Sequence[str], grades: dict[str, int], k: int) -> float | None:
    """Compute Recall@K = |H_K ∩ R| / |R| where R = {id | grade > 0}; None if R is empty."""
    relevant = {item_id for item_id, grade in grades.items() if grade > 0}
    if not relevant:
        return None
    top_k = list(dict.fromkeys(ranked_ids))[:k]
    hits = len(set(top_k) & relevant)
    return hits / len(relevant)


def compute_mrr(ranked_ids: Sequence[str], grades: dict[str, int]) -> float | None:
    """Compute Reciprocal Rank for first relevant item; None if R is empty."""
    relevant = {item_id for item_id, grade in grades.items() if grade > 0}
    if not relevant:
        return None
    deduped = list(dict.fromkeys(ranked_ids))
    for rank, item_id in enumerate(deduped, 1):
        if item_id in relevant:
            return 1.0 / rank
    return 0.0


def compute_ndcg_at_k(ranked_ids: Sequence[str], grades: dict[str, int], k: int) -> float | None:
    """Compute NDCG@K with gain = 2^grade - 1 and discount = log2(rank + 1)."""
    pos_grades = sorted((g for g in grades.values() if g > 0), reverse=True)
    if not pos_grades:
        return None
    top_k = list(dict.fromkeys(ranked_ids))[:k]
    dcg = 0.0
    for rank, item_id in enumerate(top_k, 1):
        grade = grades.get(item_id, 0)
        if grade > 0:
            dcg += (2 ** grade - 1) / math.log2(rank + 1)
    idcg = sum((2 ** g - 1) / math.log2(rank + 1) for rank, g in enumerate(pos_grades[:k], 1))
    if idcg <= 0.0:
        return None
    return dcg / idcg


def compute_ann_recall_at_k(
    candidate_ids: Sequence[str],
    exact_ids: Sequence[str],
    k: int,
) -> float | None:
    """Compute ANN Recall@K = |M_K ∩ E_K| / |E_K| using Exact top-K as absolute ground truth."""
    exact_top_k = list(dict.fromkeys(exact_ids))[:k]
    if not exact_top_k:
        return None
    cand_top_k = set(list(dict.fromkeys(candidate_ids))[:k])
    return len(cand_top_k & set(exact_top_k)) / len(exact_top_k)


def _macro_average(values: Sequence[float | None]) -> dict[str, Any]:
    scored = [v for v in values if v is not None]
    if not scored:
        return {"value": None, "scoredCount": 0, "naCount": len(values), "status": "N/A"}
    return {
        "value": round(sum(scored) / len(scored), 6),
        "scoredCount": len(scored),
        "naCount": len(values) - len(scored),
        "status": "SCORED",
    }


def aggregate_ir_metrics(
    rankings_by_query: dict[str, list[str]],
    queries: Sequence[QueryItem],
    k_values: Sequence[int],
    *,
    exact_rankings_by_query: dict[str, list[str]] | None = None,
    include_gold_ir: bool = True,
) -> dict[str, Any]:
    """Aggregate Recall@K, MRR, NDCG@K, and ANN Recall@K across queries."""
    out: dict[str, Any] = {
        "recallAtK": {},
        "ndcgAtK": {},
        "annRecallAtK": {},
    }
    if include_gold_ir:
        mrr_vals = [
            compute_mrr(rankings_by_query.get(q.query_id, []), q.relevant_grades)
            for q in queries
        ]
        out["mrr"] = _macro_average(mrr_vals)
        for k in k_values:
            recall_vals = [
                compute_recall_at_k(rankings_by_query.get(q.query_id, []), q.relevant_grades, k)
                for q in queries
            ]
            ndcg_vals = [
                compute_ndcg_at_k(rankings_by_query.get(q.query_id, []), q.relevant_grades, k)
                for q in queries
            ]
            out["recallAtK"][str(k)] = _macro_average(recall_vals)
            out["ndcgAtK"][str(k)] = _macro_average(ndcg_vals)
    else:
        out["mrr"] = {"value": None, "scoredCount": 0, "naCount": len(queries), "status": "N/A"}
        for k in k_values:
            out["recallAtK"][str(k)] = {"value": None, "scoredCount": 0, "naCount": len(queries), "status": "N/A"}
            out["ndcgAtK"][str(k)] = {"value": None, "scoredCount": 0, "naCount": len(queries), "status": "N/A"}

    for k in k_values:
        if exact_rankings_by_query is None:
            out["annRecallAtK"][str(k)] = {"value": None, "scoredCount": 0, "naCount": len(queries), "status": "NOT_RUN"}
        else:
            ann_vals = [
                compute_ann_recall_at_k(
                    rankings_by_query.get(q.query_id, []),
                    exact_rankings_by_query.get(q.query_id, []),
                    k,
                )
                for q in queries
            ]
            out["annRecallAtK"][str(k)] = _macro_average(ann_vals)
    return out

"""纯检索排名融合原语；不访问存储、供应商或业务事实。"""
from __future__ import annotations

from collections.abc import Callable, Mapping, Sequence
from typing import TypeVar


ItemT = TypeVar("ItemT")
RankedItem = tuple[ItemT, float]


def reciprocal_rank_contribution(rank: int, *, k: int = 60) -> float:
    """返回一个显式排名在 RRF 中的贡献分数。"""
    if k < 0:
        raise ValueError("RRF 常数不能为负数")
    if rank < 1:
        raise ValueError("排名必须从 1 开始")
    return 1 / (k + rank)


def reciprocal_rank_fusion(
    *rankings: Sequence[RankedItem],
    k: int = 60,
    weights: Sequence[float] | None = None,
) -> dict[ItemT, float]:
    """按既有 RRF 公式（可选加权）合并多个有序排名。

    排名从 1 开始，函数保留输入排名的遍历顺序，以便调用方在分数相同时
    继续使用自己的稳定 tie-break。相同 item 在同一或不同排名中的出现会
    逐项累加，调用方负责在进入这里前维护候选排名的去重语义。
    """
    if weights is not None:
        if len(weights) != len(rankings):
            raise ValueError("RRF 权重数量必须与排名列表数量一致")
        for weight in weights:
            if weight < 0:
                raise ValueError("RRF 权重不能为负数")
        effective_weights = tuple(float(w) for w in weights)
    else:
        effective_weights = (1.0,) * len(rankings)

    scores: dict[ItemT, float] = {}
    for ranking, weight in zip(rankings, effective_weights):
        if weight == 0.0:
            continue
        for rank, (item, _) in enumerate(ranking, 1):
            contribution = reciprocal_rank_contribution(rank, k=k)
            scores[item] = scores.get(item, 0.0) + (
                contribution if weight == 1.0 else weight * contribution
            )
    return scores


def stable_top_k(
    scores: Mapping[ItemT, float],
    *,
    tie_breaker: Callable[[ItemT], object],
    limit: int | None = None,
) -> list[ItemT]:
    """按分数降序和调用方 tie-break 稳定选择排名项。"""
    ordered = sorted(scores, key=lambda item: (-scores[item], tie_breaker(item)))
    return ordered if limit is None else ordered[:limit]


def mmr_category_rerank(
    items: Sequence[ItemT],
    scores: Mapping[ItemT, float],
    *,
    category_fn: Callable[[ItemT], object],
    limit: int = 3,
    lambda_param: float = 0.7,
    similarity_fn: Callable[[ItemT, ItemT], float] | None = None,
    tie_breaker: Callable[[ItemT], object] | None = None,
) -> list[ItemT]:
    """基于品类/槽位去重的最大边际相关性（MMR）重排，用于组合/套餐多样化选择。

    在保证相关性的同时惩罚与已选商品同品类/同槽位的冗余项，避免同款多规格挤占全部推荐位。
    """
    if limit <= 0 or not items:
        return []
    if not 0.0 <= lambda_param <= 1.0:
        raise ValueError("MMR lambda_param 必须位于 [0.0, 1.0]")

    unique_items = list(dict.fromkeys(items))
    raw_scores = [float(scores.get(item, 0.0)) for item in unique_items]
    min_score = min(raw_scores)
    max_score = max(raw_scores)
    span = max_score - min_score
    norm_rel: dict[ItemT, float] = {}
    for item, raw in zip(unique_items, raw_scores):
        if span > 1e-12:
            norm_rel[item] = (raw - min_score) / span
        else:
            norm_rel[item] = 1.0 if raw > 0.0 else 0.0

    categories = {item: category_fn(item) for item in unique_items}
    index_map = {item: idx for idx, item in enumerate(unique_items)}

    def _sim(a: ItemT, b: ItemT) -> float:
        if similarity_fn is not None:
            return max(0.0, min(1.0, float(similarity_fn(a, b))))
        cat_a, cat_b = categories[a], categories[b]
        if cat_a is None or cat_b is None:
            return 0.0
        return 1.0 if cat_a == cat_b else 0.0

    def _tb(item: ItemT) -> object:
        return tie_breaker(item) if tie_breaker is not None else index_map[item]

    selected: list[ItemT] = []
    remaining = list(unique_items)
    target = min(limit, len(remaining))
    while remaining and len(selected) < target:
        best_item: ItemT | None = None
        best_key: tuple[float, object] | None = None
        for cand in remaining:
            redundancy = max((_sim(cand, picked) for picked in selected), default=0.0)
            mmr_score = lambda_param * norm_rel[cand] - (1.0 - lambda_param) * redundancy
            key = (-mmr_score, _tb(cand))
            if best_key is None or key < best_key:
                best_key = key
                best_item = cand
        assert best_item is not None
        selected.append(best_item)
        remaining.remove(best_item)
    return selected

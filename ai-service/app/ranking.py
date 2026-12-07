"""纯检索排名融合原语；不访问存储、供应商或业务事实。"""
from __future__ import annotations

from collections.abc import Callable, Mapping, Sequence
import math
from typing import Any, TypeVar


ItemT = TypeVar("ItemT")
RankedItem = tuple[ItemT, float]


def _is_finite_number(value: Any) -> bool:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return False
    return math.isfinite(float(value))


def _normalize_tie_value(value: Any, *, depth: int = 0) -> tuple[Any, ...]:
    """将任意 tie-break 键规整为严格全序元组，杜绝 None/混型比较崩溃或 NaN 破坏 Timsort。"""
    if value is None:
        return (1, "")
    if isinstance(value, bool):
        return (0, "bool", int(value))
    if isinstance(value, int):
        return (0, "num", value)
    if isinstance(value, float):
        if math.isfinite(value):
            return (0, "num", value)
        return (1, "nonfinite")
    if isinstance(value, str):
        return (0, "str", value)
    if isinstance(value, bytes):
        return (0, "bytes", value)
    if isinstance(value, (tuple, list)) and depth < 4:
        return (0, "seq", tuple(_normalize_tie_value(part, depth=depth + 1) for part in value))
    return (0, "obj:" + type(value).__qualname__, repr(value))


def _score_sort_key(raw_score: Any) -> tuple[int, float]:
    """有效有限分数按降序排在第一梯队；NaN/Inf/None/非法类型安全降级至尾部梯队。"""
    if _is_finite_number(raw_score):
        return (0, -float(raw_score))
    return (1, 0.0)


def reciprocal_rank_contribution(rank: int, *, k: int = 60) -> float:
    """返回一个显式排名在 RRF 中的贡献分数。"""
    if isinstance(k, bool) or not isinstance(k, int) or k < 0:
        raise ValueError("RRF 常数不能为负数")
    if isinstance(rank, bool) or not isinstance(rank, int) or rank < 1:
        raise ValueError("排名必须从 1 开始")
    return 1.0 / (k + rank)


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
    if isinstance(k, bool) or not isinstance(k, int) or k < 0:
        raise ValueError("RRF 常数不能为负数")

    if weights is not None:
        if len(weights) != len(rankings):
            raise ValueError("RRF 权重数量必须与排名列表数量一致")
        validated_weights: list[float] = []
        for weight in weights:
            if not _is_finite_number(weight) or float(weight) < 0.0:
                raise ValueError("RRF 权重必须为非负有限实数")
            validated_weights.append(float(weight))
        effective_weights = tuple(validated_weights)
    else:
        effective_weights = (1.0,) * len(rankings)

    scores: dict[ItemT, float] = {}
    for ranking, weight in zip(rankings, effective_weights):
        if weight == 0.0 or not ranking:
            continue
        for rank, entry in enumerate(ranking, 1):
            item, _ = entry
            contribution = reciprocal_rank_contribution(rank, k=k)
            scores[item] = scores.get(item, 0.0) + (
                contribution if weight == 1.0 else weight * contribution
            )
    return scores


def stable_top_k(
    scores: Mapping[ItemT, float] | None,
    *,
    tie_breaker: Callable[[ItemT], object] | None = None,
    limit: int | None = None,
) -> list[ItemT]:
    """按有限分数降序和确定性 tie-break 稳定选择排名项，安全隔离 NaN/Inf 与缺失字段。"""
    if limit is not None:
        if isinstance(limit, bool) or not isinstance(limit, int):
            raise ValueError("limit 必须为整数")
        if limit <= 0:
            return []
    if not scores:
        return []

    indexed_items = list(enumerate(scores.items()))

    def _sort_key(pair: tuple[int, tuple[ItemT, Any]]) -> tuple[Any, ...]:
        idx, (item, raw_score) = pair
        score_key = _score_sort_key(raw_score)
        if tie_breaker is not None:
            return (
                score_key,
                _normalize_tie_value(tie_breaker(item)),
                _normalize_tie_value(item),
                idx,
            )
        return (score_key, _normalize_tie_value(item), idx)

    ordered = [item for _, (item, _) in sorted(indexed_items, key=_sort_key)]
    return ordered if limit is None else ordered[:limit]


def mmr_category_rerank(
    items: Sequence[ItemT] | None,
    scores: Mapping[ItemT, float] | None,
    *,
    category_fn: Callable[[ItemT], object] | None = None,
    limit: int = 3,
    lambda_param: float = 0.7,
    similarity_fn: Callable[[ItemT, ItemT], float] | None = None,
    tie_breaker: Callable[[ItemT], object] | None = None,
) -> list[ItemT]:
    """基于品类/槽位去重的最大边际相关性（MMR）重排，用于组合/套餐多样化选择。

    在保证相关性的同时惩罚与已选商品同品类/同槽位的冗余项，避免同款多规格挤占全部推荐位；
    对 NaN/Inf/缺失分数与非有限相似度做安全隔离，保持确定性 tie-break。
    """
    if isinstance(limit, bool) or not isinstance(limit, int):
        raise ValueError("MMR limit 必须为整数")
    if limit <= 0 or not items:
        return []
    if not _is_finite_number(lambda_param) or not 0.0 <= float(lambda_param) <= 1.0:
        raise ValueError("MMR lambda_param 必须位于 [0.0, 1.0]")
    lam = float(lambda_param)

    unique_items = list(dict.fromkeys(items))
    score_map: Mapping[ItemT, Any] = scores if isinstance(scores, Mapping) else {}

    valid_raw: dict[ItemT, float] = {}
    invalid_items: set[ItemT] = set()
    for item in unique_items:
        if item not in score_map:
            valid_raw[item] = 0.0
        else:
            raw_val = score_map[item]
            if _is_finite_number(raw_val):
                valid_raw[item] = float(raw_val)
            else:
                invalid_items.add(item)

    norm_rel: dict[ItemT, float] = {}
    if valid_raw:
        min_score = min(valid_raw.values())
        max_score = max(valid_raw.values())
        span = max_score - min_score
        if not math.isfinite(span):
            half_min = min_score * 0.5
            half_span = max_score * 0.5 - half_min
            for item, raw in valid_raw.items():
                norm_rel[item] = max(0.0, min(1.0, (raw * 0.5 - half_min) / half_span))
        elif span > 1e-12:
            for item, raw in valid_raw.items():
                norm_rel[item] = (raw - min_score) / span
        else:
            for item, raw in valid_raw.items():
                norm_rel[item] = 1.0 if raw > 0.0 else 0.0
    for item in invalid_items:
        norm_rel[item] = 0.0

    categories = {
        item: (category_fn(item) if category_fn is not None else None)
        for item in unique_items
    }
    index_map = {item: idx for idx, item in enumerate(unique_items)}

    def _sim(a: ItemT, b: ItemT) -> float:
        if similarity_fn is not None:
            raw_sim = similarity_fn(a, b)
            if not _is_finite_number(raw_sim):
                return 0.0
            return max(0.0, min(1.0, float(raw_sim)))
        cat_a, cat_b = categories[a], categories[b]
        if cat_a is None or cat_b is None:
            return 0.0
        return 1.0 if cat_a == cat_b else 0.0

    def _tb(item: ItemT) -> tuple[Any, ...]:
        if tie_breaker is not None:
            return (
                _normalize_tie_value(tie_breaker(item)),
                _normalize_tie_value(item),
                index_map[item],
            )
        return (index_map[item],)

    selected: list[ItemT] = []
    remaining = list(unique_items)
    target = min(limit, len(remaining))
    while remaining and len(selected) < target:
        best_item: ItemT | None = None
        best_key: tuple[int, float, tuple[Any, ...]] | None = None
        for cand in remaining:
            redundancy = max((_sim(cand, picked) for picked in selected), default=0.0)
            mmr_score = lam * norm_rel[cand] - (1.0 - lam) * redundancy
            invalid_tier = 1 if cand in invalid_items else 0
            key = (invalid_tier, -mmr_score, _tb(cand))
            if best_key is None or key < best_key:
                best_key = key
                best_item = cand
        assert best_item is not None
        selected.append(best_item)
        remaining.remove(best_item)
    return selected

"""神经符号导购确定性约束求解器（Phase 3.1）：统一 PurchaseConstraintModel、Branch-and-Bound 多组背包求解与防幻觉推荐核验。

设计分工（Neuro-Symbolic Architecture）：
1. Intent Parser（slot_tracker.parse_purchase_constraints）将自然语言与多轮历史解析为唯一真相源 PurchaseConstraintModel；
2. Retrieval + Ranker 产出带相关度分数的在售候选池；
3. 本模块纯确定性执行预算、库存、数量、规格、互斥商品组覆盖（Branch-and-Bound 有界搜索）与单品比价最优解；
4. LLM 仅对已求解的推荐结果生成自然语言解释与理由，绝不允许自行编造交易事实或破坏组合/单品数量契约。
"""
from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass, field
import re
import time
from typing import Any

from .ranking import mmr_category_rerank
from .reranker import LocalCrossFeatureReranker, RerankCandidate, RerankResult
from .retrieval import bm25

_TITLE_COHERENCE_STOP_CHARS = frozenset(
    '的一是在不了有和与及或就也都把被给让去来到上下里外中大小多少好很太最能会要想买找选挑换看用做为'
    '这那它我你他她其个件只条种款类品物东西点子头面边方时天年日早晚间前后左右又还但可否吗呢吧啊呀'
    '一二两三四五六七八九十百千万几每各别防加厚轻便便携标准升级精选经典简约清新原装旗舰高端通用日常校园宿舍寝室'
    '护眼静音顺滑速干耐磨淡彩安全温和舒适'
)
_GENERIC_COMBO_RE = re.compile(r'搭配|套餐|组合|配一|配齐|搭一份|搭一套|帮我配|帮我搭|同时买|各一件|各来一|两样|几样')


@dataclass(frozen=True)
class PurchaseConstraintModel:
    """统一结构化采购需求模型（Python 唯一 NLP 约束真相源）。"""

    purchase_mode: str  # "SINGLE" | "BUNDLE" | "EXPLORE"
    budget_cent: int | None
    budget_state: str  # "NONE" | "UNSPECIFIED" | "VALID" | "AMBIGUOUS" | "INVALID"
    quantity: int | None  # SINGLE/EXPLORE 为显式单品件数；BUNDLE 为每组份数（默认 1，不截断组合条数）
    quantity_state: str
    required_groups: tuple[str, ...] = ()
    required_specs: frozenset[str] = frozenset()
    forbidden_specs: frozenset[str] = frozenset()
    corpus_free_of: frozenset[str] = frozenset()
    spec_ambiguous: bool = False
    spec_axes: dict[str, str] = field(default_factory=dict, compare=False)
    price_sort_asc: bool = False
    is_comparison: bool = False
    is_followup: bool = False
    is_topic_switch: bool = False
    unresolved_reference: bool = False
    clean_retrieval_query: str = ''
    demand_clause: str = ''
    same_store_only: bool = False

    @property
    def spec_active(self) -> bool:
        return bool(self.required_specs or self.forbidden_specs or self.spec_ambiguous)

    @property
    def unit_quantity(self) -> int:
        return self.quantity if self.quantity is not None else 1

    @property
    def max_items(self) -> int:
        if self.purchase_mode == 'BUNDLE' and self.required_groups:
            return len(self.required_groups)
        if self.purchase_mode == 'SINGLE':
            return 1
        return 3

    def to_dict(self) -> dict[str, Any]:
        return {
            'purchaseMode': self.purchase_mode,
            'budgetCent': self.budget_cent,
            'quantity': self.unit_quantity if self.purchase_mode == 'BUNDLE' else self.quantity,
            'requiredGroups': list(self.required_groups),
            'requiredSpecs': sorted(self.required_specs),
            'forbiddenSpecs': sorted(self.forbidden_specs),
            'priceSortAsc': self.price_sort_asc,
            'sameStoreOnly': self.same_store_only,
        }


@dataclass(frozen=True)
class SolveResult:
    """确定性约束求解结果与可观测剪枝统计。"""

    recommendations: list[dict[str, Any]]
    candidates: list[dict[str, Any]]
    solved_mode: str  # "BUNDLE_BNB" | "SINGLE_OPTIMAL" | "EXPLORE_MMR" | "EXPLORE_TOPK" | "EMPTY"
    total_price_cent: int = 0
    nodes_explored: int = 0
    pruned_branches: int = 0
    solve_ms: float = 0.0
    same_store_satisfied: bool = True
    same_store_merchant_id: str | None = None


def offer_category_key(offer: dict[str, Any]) -> str:
    """提取用于多样化与组合去重的产品/品类分组键。"""
    product_id = offer.get('productId')
    if isinstance(product_id, str) and product_id.strip():
        return product_id.strip()
    title = (offer.get('title') or '').strip()
    return title[:4] if title else str(offer.get('skuId') or '')


def _title_head_chars(title: str) -> set[str]:
    cjk = [ch for ch in (title or '') if '\u3400' <= ch <= '\u9fff']
    tail = cjk[-4:] if len(cjk) > 4 else cjk
    return {ch for ch in tail if ch not in _TITLE_COHERENCE_STOP_CHARS}


def _title_content_chars(title: str) -> set[str]:
    return {ch for ch in (title or '') if '\u3400' <= ch <= '\u9fff' and ch not in _TITLE_COHERENCE_STOP_CHARS}


def _build_group_pools(
    eligible: list[dict[str, Any]],
    offer_texts: list[str],
    required_groups: tuple[str, ...],
    local_reranker: LocalCrossFeatureReranker,
    *,
    per_group_limit: int = 8,
) -> list[list[tuple[int, float]]]:
    """为每个必选组合槽位召回并精排互补候选（每产品保留最高相关与最低价 SKU，避免紧预算被大包装挤出）。"""
    pools: list[list[tuple[int, float]]] = []
    for clause in required_groups:
        clause_bm25 = bm25(clause, offer_texts)[:24]
        if not clause_bm25:
            pools.append([])
            continue
        rr_cands = [
            RerankCandidate(
                item_id=str(idx),
                title=eligible[idx]['title'],
                text=eligible[idx].get('description', ''),
                spec_key=eligible[idx]['specKey'],
                attributes=eligible[idx].get('attributes') or {},
                base_score=float(sc),
                external_allowed=True,
                price_cent=eligible[idx]['priceCent'],
                category=offer_category_key(eligible[idx]),
            )
            for idx, sc in clause_bm25
        ]
        reranked = local_reranker.rerank(clause, rr_cands, top_k=16, demand_clause=clause)
        valid = [r for r in reranked if not r.hard_mismatch and r.relevance > 0.08]
        if not valid:
            pools.append([])
            continue
        by_group: dict[str, list[tuple[int, float]]] = {}
        for r in valid:
            idx = int(r.item_id)
            by_group.setdefault(offer_category_key(eligible[idx]), []).append((idx, r.score))
        pool: list[tuple[int, float]] = []
        seen_idx: set[int] = set()
        for grp_items in by_group.values():
            top_item = grp_items[0]
            if top_item[0] not in seen_idx:
                seen_idx.add(top_item[0])
                pool.append(top_item)
            cheapest = min(grp_items, key=lambda pair: (eligible[pair[0]]['priceCent'], -pair[1]))
            if cheapest[0] not in seen_idx:
                seen_idx.add(cheapest[0])
                pool.append(cheapest)
            if len(pool) >= per_group_limit:
                break
        pool.sort(key=lambda pair: (-pair[1], eligible[pair[0]]['priceCent'], pair[0]))
        pools.append(pool[:per_group_limit])
    return pools


def solve_bundle_branch_and_bound(
    eligible: list[dict[str, Any]],
    offer_texts: list[str],
    model: PurchaseConstraintModel,
    local_reranker: LocalCrossFeatureReranker,
    *,
    max_nodes: int = 4096,
) -> SolveResult:
    """确定性 Branch-and-Bound 多组覆盖求解器：保证总价<=预算、库存充足、SKU/产品组互不重复且总相关度最优。
    当 model.same_store_only=True 时，按 merchantId 分组独立求解每家门店最优单店解；
    若有可行单店解则 100% 锁定同一门店，若全校单店均无完整解则诚实回退并标记 same_store_satisfied=False。
    """
    t0 = time.perf_counter()
    if not eligible or len(model.required_groups) < 2:
        return SolveResult([], [], 'EMPTY', solve_ms=(time.perf_counter() - t0) * 1000.0)

    if model.same_store_only:
        merchant_buckets: dict[str, list[int]] = {}
        for idx, offer in enumerate(eligible):
            mid = str(offer.get('merchantId') or '').strip()
            if not mid:
                continue
            merchant_buckets.setdefault(mid, []).append(idx)

        relaxed_model = PurchaseConstraintModel(
            purchase_mode=model.purchase_mode,
            budget_cent=model.budget_cent,
            budget_state=model.budget_state,
            quantity=model.quantity,
            quantity_state=model.quantity_state,
            required_groups=model.required_groups,
            required_specs=model.required_specs,
            forbidden_specs=model.forbidden_specs,
            corpus_free_of=model.corpus_free_of,
            spec_ambiguous=model.spec_ambiguous,
            spec_axes=model.spec_axes,
            price_sort_asc=model.price_sort_asc,
            is_comparison=model.is_comparison,
            is_followup=model.is_followup,
            is_topic_switch=model.is_topic_switch,
            unresolved_reference=model.unresolved_reference,
            clean_retrieval_query=model.clean_retrieval_query,
            demand_clause=model.demand_clause,
            same_store_only=False,
        )

        best_store_res: SolveResult | None = None
        best_store_mid: str | None = None
        best_store_rank: tuple[int, int] | None = None
        total_nodes = 0
        total_pruned = 0
        for mid, idxs in merchant_buckets.items():
            if len(idxs) < len(model.required_groups):
                continue
            sub_eligible = [eligible[i] for i in idxs]
            sub_texts = [offer_texts[i] for i in idxs]
            sub_res = solve_bundle_branch_and_bound(
                sub_eligible, sub_texts, relaxed_model, local_reranker, max_nodes=max_nodes
            )
            total_nodes += sub_res.nodes_explored
            total_pruned += sub_res.pruned_branches
            if sub_res.recommendations:
                rank_key = (-len(sub_res.recommendations), sub_res.total_price_cent)
                if best_store_rank is None or rank_key < best_store_rank:
                    best_store_rank = rank_key
                    best_store_res = sub_res
                    best_store_mid = mid

        if best_store_res is not None and best_store_mid is not None:
            return SolveResult(
                recommendations=best_store_res.recommendations,
                candidates=best_store_res.candidates,
                solved_mode='BUNDLE_BNB',
                total_price_cent=best_store_res.total_price_cent,
                nodes_explored=total_nodes,
                pruned_branches=total_pruned,
                solve_ms=(time.perf_counter() - t0) * 1000.0,
                same_store_satisfied=True,
                same_store_merchant_id=best_store_mid,
            )

        # 全校没有任何单店同时满足所有品类组合 -> 回退全局求解并显式标记 same_store_satisfied=False
        cross_res = solve_bundle_branch_and_bound(
            eligible, offer_texts, relaxed_model, local_reranker, max_nodes=max_nodes
        )
        return SolveResult(
            recommendations=cross_res.recommendations,
            candidates=cross_res.candidates,
            solved_mode=cross_res.solved_mode,
            total_price_cent=cross_res.total_price_cent,
            nodes_explored=total_nodes + cross_res.nodes_explored,
            pruned_branches=total_pruned + cross_res.pruned_branches,
            solve_ms=(time.perf_counter() - t0) * 1000.0,
            same_store_satisfied=False,
            same_store_merchant_id=None,
        )

    unit_qty = model.unit_quantity
    limit = model.budget_cent
    pools = _build_group_pools(eligible, offer_texts, model.required_groups, local_reranker)
    if not all(pools):
        return SolveResult([], [], 'EMPTY', solve_ms=(time.perf_counter() - t0) * 1000.0)

    n_groups = len(pools)
    # 预计算每层后缀最小可行花费与最大可能得分上界，用于可行性剪枝与最优性剪枝。
    min_rem_cost = [0] * (n_groups + 1)
    max_rem_score = [0.0] * (n_groups + 1)
    for g in range(n_groups - 1, -1, -1):
        min_rem_cost[g] = min_rem_cost[g + 1] + min(eligible[i]['priceCent'] * unit_qty for i, _ in pools[g])
        max_rem_score[g] = max_rem_score[g + 1] + max(sc for _, sc in pools[g])

    best_combo: list[tuple[int, float]] | None = None
    best_key: tuple[float, int] | None = None
    best_score: float | None = None
    best_cost = 0
    nodes = 0
    pruned = 0

    used_indices: set[int] = set()
    used_skus: set[str] = set()
    used_groups: set[str] = set()
    chosen: list[tuple[int, float]] = []

    def dfs(depth: int, cur_cost: int, cur_score: float) -> None:
        nonlocal best_combo, best_key, best_score, best_cost, nodes, pruned
        if nodes >= max_nodes:
            pruned += 1
            return
        if limit is not None and cur_cost + min_rem_cost[depth] > limit:
            pruned += 1
            return
        if best_score is not None and cur_score + max_rem_score[depth] < best_score - 1e-6:
            pruned += 1
            return
        if depth == n_groups:
            cand_key = (-round(cur_score, 6), cur_cost)
            if best_key is None or cand_key < best_key:
                best_key = cand_key
                best_score = cur_score
                best_cost = cur_cost
                best_combo = list(chosen)
            return
        for idx, sc in pools[depth]:
            nodes += 1
            if nodes > max_nodes:
                pruned += 1
                return
            offer = eligible[idx]
            sku_id = offer['skuId']
            grp = offer_category_key(offer)
            if idx in used_indices or sku_id in used_skus or grp in used_groups:
                continue
            item_cost = offer['priceCent'] * unit_qty
            next_cost = cur_cost + item_cost
            if limit is not None and next_cost + min_rem_cost[depth + 1] > limit:
                pruned += 1
                continue
            next_score = cur_score + sc
            if best_score is not None and next_score + max_rem_score[depth + 1] < best_score - 1e-6:
                pruned += 1
                continue
            used_indices.add(idx)
            used_skus.add(sku_id)
            used_groups.add(grp)
            chosen.append((idx, sc))
            dfs(depth + 1, next_cost, next_score)
            chosen.pop()
            used_indices.remove(idx)
            used_skus.remove(sku_id)
            used_groups.remove(grp)

    dfs(0, 0, 0.0)
    elapsed_ms = (time.perf_counter() - t0) * 1000.0
    if best_combo is None:
        return SolveResult([], [], 'EMPTY', nodes_explored=nodes, pruned_branches=pruned, solve_ms=elapsed_ms)

    recs = [
        {
            'skuId': eligible[idx]['skuId'],
            'quantity': unit_qty,
            'reason': '组合搭配互补项，数量、库存和总预算已校验',
        }
        for idx, _ in best_combo
    ]
    extra_indices: list[int] = [idx for idx, _ in best_combo]
    for pool in pools:
        for idx, _ in pool[:3]:
            if idx not in extra_indices:
                extra_indices.append(idx)
    return SolveResult(
        recommendations=recs,
        candidates=[eligible[i] for i in extra_indices[:12]],
        solved_mode='BUNDLE_BNB',
        total_price_cent=best_cost,
        nodes_explored=nodes,
        pruned_branches=pruned,
        solve_ms=elapsed_ms,
    )


def solve_ranked_candidates(
    eligible: list[dict[str, Any]],
    ordered_results: list[RerankResult],
    rerank_map: dict[str, RerankResult],
    model: PurchaseConstraintModel,
    *,
    question: str,
    has_semantic: bool,
) -> SolveResult:
    """对精排后的候选执行确定性单品最优/跨店比价/泛化组合 MMR/常规备选求解。"""
    t0 = time.perf_counter()
    if not eligible or not ordered_results:
        return SolveResult([], [], 'EMPTY', solve_ms=(time.perf_counter() - t0) * 1000.0)

    ranked = list(ordered_results)
    # 跨店最低价优先：先锁定高相关同款梯队，再按单价升序排布，杜绝低价无关商品插队。
    if model.price_sort_asc and ranked:
        top_rel = ranked[0].relevance
        if top_rel >= 0.25:
            rel_floor = max(0.28, top_rel * 0.72)
            matched_tier = [r for r in ranked if r.relevance >= rel_floor]
            rest_tier = [r for r in ranked if r.relevance < rel_floor]
            matched_tier.sort(key=lambda r: (eligible[int(r.item_id)]['priceCent'], -r.score, int(r.item_id)))
            ranked = matched_tier + rest_tier

    if model.same_store_only and len(ranked) > 1:
        # 按门店分组执行单店约束筛选，优先选出可凑齐 >=2 款且相关度最高的同一门店候选池
        by_merchant: dict[str, list[RerankResult]] = {}
        for r in ranked[:24]:
            mid = str(eligible[int(r.item_id)].get('merchantId') or '').strip()
            if not mid:
                continue
            by_merchant.setdefault(mid, []).append(r)

        relaxed_model = PurchaseConstraintModel(
            purchase_mode=model.purchase_mode,
            budget_cent=model.budget_cent,
            budget_state=model.budget_state,
            quantity=model.quantity,
            quantity_state=model.quantity_state,
            required_groups=model.required_groups,
            required_specs=model.required_specs,
            forbidden_specs=model.forbidden_specs,
            corpus_free_of=model.corpus_free_of,
            spec_ambiguous=model.spec_ambiguous,
            spec_axes=model.spec_axes,
            price_sort_asc=model.price_sort_asc,
            is_comparison=model.is_comparison,
            is_followup=model.is_followup,
            is_topic_switch=model.is_topic_switch,
            unresolved_reference=model.unresolved_reference,
            clean_retrieval_query=model.clean_retrieval_query,
            demand_clause=model.demand_clause,
            same_store_only=False,
        )
        best_mid: str | None = None
        best_res: SolveResult | None = None
        best_rank: tuple[int, float, int] | None = None
        for mid, sub_ranked in by_merchant.items():
            sub_res = solve_ranked_candidates(
                eligible, sub_ranked, rerank_map, relaxed_model, question=question, has_semantic=has_semantic
            )
            if not sub_res.recommendations:
                continue
            score_sum = sum(
                rerank_map[r['skuId']].score for r in sub_res.recommendations if r['skuId'] in rerank_map
            )
            rank_key = (-min(2, len(sub_res.recommendations)), -round(score_sum, 4), sub_res.total_price_cent)
            if best_rank is None or rank_key < best_rank:
                best_rank = rank_key
                best_res = sub_res
                best_mid = mid

        if best_res is not None and best_mid is not None:
            return SolveResult(
                recommendations=best_res.recommendations,
                candidates=best_res.candidates,
                solved_mode=best_res.solved_mode,
                total_price_cent=best_res.total_price_cent,
                solve_ms=(time.perf_counter() - t0) * 1000.0,
                same_store_satisfied=True,
                same_store_merchant_id=best_mid,
            )

    top_results = ranked[:12]
    candidates = [eligible[int(r.item_id)] for r in top_results]
    unit_qty = model.unit_quantity
    limit = model.budget_cent
    top_rel = top_results[0].relevance if top_results else 0.0

    recs: list[dict[str, Any]] = []
    seen_skus: set[str] = set()
    total = 0

    generic_combo = (
        model.purchase_mode == 'EXPLORE'
        and model.quantity is None
        and not model.is_comparison
        and bool(_GENERIC_COMBO_RE.search(question))
    )
    bundle_fallback = model.purchase_mode == 'BUNDLE' and not model.is_comparison
    if (generic_combo or bundle_fallback) and len(candidates) > 1:
        cand_scores = {o['skuId']: rerank_map[o['skuId']].score for o in candidates if o['skuId'] in rerank_map}
        cand_lookup = {o['skuId']: o for o in candidates}
        diverse_skus = mmr_category_rerank(
            [o['skuId'] for o in candidates],
            cand_scores,
            category_fn=lambda sid: offer_category_key(cand_lookup[sid]),
            limit=len(candidates),
            lambda_param=0.65,
        )
        seen_groups: set[str] = set()
        for idx_g, sid in enumerate(diverse_skus):
            if len(recs) >= 3:
                break
            o = cand_lookup[sid]
            if sid in seen_skus:
                continue
            if idx_g > 0 and not has_semantic and top_rel >= 0.30:
                r_info = rerank_map.get(sid)
                if r_info is not None and (r_info.hard_mismatch or r_info.relevance < max(0.24, top_rel * 0.58)):
                    continue
            grp = offer_category_key(o)
            if grp in seen_groups:
                continue
            if limit is not None and total + o['priceCent'] * unit_qty > limit:
                continue
            seen_groups.add(grp)
            seen_skus.add(sid)
            recs.append({'skuId': sid, 'quantity': unit_qty, 'reason': '与当前需求相关，数量、库存和预算已校验'})
            total += o['priceCent'] * unit_qty
        return SolveResult(
            recs,
            candidates,
            'BUNDLE_FALLBACK_MMR' if bundle_fallback else 'EXPLORE_MMR',
            total_price_cent=total,
            solve_ms=(time.perf_counter() - t0) * 1000.0,
        )

    max_recs = model.max_items
    top_head_chars = _title_head_chars(candidates[0].get('title', '')) if candidates else set()
    for idx_c, o in enumerate(candidates):
        if len(recs) >= max_recs:
            break
        sid = o['skuId']
        if sid in seen_skus:
            continue
        if idx_c > 0 and not has_semantic and top_rel >= 0.30:
            r_info = rerank_map.get(sid)
            if r_info is not None:
                if r_info.hard_mismatch or r_info.relevance < max(0.24, top_rel * 0.62):
                    continue
                if top_rel >= 0.35 and top_head_chars and r_info.relevance < top_rel * 0.85:
                    cand_title_chars = _title_content_chars(o.get('title', ''))
                    if cand_title_chars and not (top_head_chars & cand_title_chars):
                        continue
        if limit is not None and total + o['priceCent'] * unit_qty > limit:
            continue
        seen_skus.add(sid)
        recs.append({'skuId': sid, 'quantity': unit_qty, 'reason': '与当前需求相关，数量、库存和预算已校验'})
        total += o['priceCent'] * unit_qty

    solved_mode = 'SINGLE_OPTIMAL' if (model.purchase_mode == 'SINGLE' and recs) else ('EXPLORE_TOPK' if recs else 'EMPTY')
    return SolveResult(recs, candidates, solved_mode, total_price_cent=total, solve_ms=(time.perf_counter() - t0) * 1000.0)


def reconcile_recommendations(
    recs: Any,
    candidates: list[dict[str, Any]],
    *,
    model: PurchaseConstraintModel,
    accepts_fn: Callable[[dict[str, Any]], bool] | None = None,
    sanitize_reason_fn: Callable[[Any, dict[str, Any]], str] | None = None,
    locked_merchant_id: str | None = None,
) -> list[dict[str, Any]]:
    """统一终审核验：严格验证 SKU 来自在售快照、满足规格/数量/库存/总预算、同店锁定与模式上限（SINGLE=1, BUNDLE=组数, EXPLORE<=3）。"""
    if not isinstance(recs, list) or not candidates:
        return []
    lookup = {
        o['skuId']: o
        for o in candidates
        if isinstance(o, dict)
        and isinstance(o.get('skuId'), str)
        and o['skuId']
        and not isinstance(o.get('available'), bool)
        and isinstance(o.get('available'), int)
        and not isinstance(o.get('priceCent'), bool)
        and isinstance(o.get('priceCent'), int)
        and o['priceCent'] > 0
    }
    max_items = model.max_items
    enforce_exact_qty = model.quantity if (model.quantity is not None and model.purchase_mode != 'BUNDLE') else None
    reconciled: list[dict[str, Any]] = []
    seen: set[str] = set()
    spent = 0
    enforced_merchant = str(locked_merchant_id or '').strip() or None
    for rec in recs:
        if not isinstance(rec, dict):
            continue
        sku_id = rec.get('skuId')
        if not isinstance(sku_id, str) or sku_id not in lookup or sku_id in seen:
            continue
        offer = lookup[sku_id]
        if enforced_merchant is not None and str(offer.get('merchantId') or '').strip() != enforced_merchant:
            continue
        if model.spec_active and accepts_fn is not None and not accepts_fn(offer):
            continue
        qty = enforce_exact_qty if enforce_exact_qty is not None else rec.get('quantity', model.unit_quantity)
        if isinstance(qty, bool) or not isinstance(qty, int) or not 1 <= qty <= 99 or qty > offer['available']:
            continue
        if model.budget_cent is not None and spent + offer['priceCent'] * qty > model.budget_cent:
            continue
        reason = (
            sanitize_reason_fn(rec.get('reason'), offer)
            if sanitize_reason_fn is not None
            else '规格：' + str(offer.get('specKey', '')) + '；数量、库存和预算已校验'
        )
        seen.add(sku_id)
        spent += offer['priceCent'] * qty
        reconciled.append({'skuId': sku_id, 'quantity': qty, 'reason': reason})
        if len(reconciled) >= max_items:
            break
    return reconciled

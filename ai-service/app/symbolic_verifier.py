"""神经符号导购 v2 · Stage 3 确定性符号核验器（精简自原 constraint_solver.py）。"""
from __future__ import annotations
from collections.abc import Callable, Iterable, Mapping
from dataclasses import dataclass, replace
import re, time, unicodedata
from typing import Any
from .hybrid_retriever import LightweightAttributeReranker, RerankCandidate, RerankResult, build_offer_index_text
from .intent_parser import PurchaseConstraintModel, _extract_canonical_attribute_cues, extract_canvas_add_clause
from .ranking import mmr_category_rerank, reciprocal_rank_contribution
from .retrieval import bm25
from .vector_backend import matches_structured_attributes

_GROUP_OR_SPLIT_RE = re.compile(r'\s*(?:或者|或|/)\s*')
_TITLE_PACK_NOISE_RE = re.compile(r'\d+(?:\.\d+)?\s*(?:ml|g|kg|l|支|包|袋|盒|瓶|罐|片|个|只|装)|[\s()（）【】\[\]·\-_/]+', re.IGNORECASE)
_GENERIC_COMBO_RE = re.compile(r'搭配|套餐|组合|配一|配齐|搭一份|搭一套|帮我配|帮我搭|同时买|各一件|各来一|两样|几样')
_SWAP_BOILERPLATE_RE = re.compile(r'把[^，,。；;]{1,28}?(?:换成|换为|换掉|替换|换同店|换更)|换成|换一款|换一个|另一款|替代品|保留其余|总价|预算|以内|以下')
_SWAP_LOWER_PRICE_RE, _SWAP_SIMILAR_PRICE_RE = re.compile(r'便宜|实惠|划算|性价比|低价|省钱'), re.compile(r'差不多|相近|同价位')
_TITLE_STOP_CHARS = frozenset('的了和与及装款色版型大小瓶盒包袋支个片杯桶罐校园宿舍学生日常专用精选优质便携即食')

@dataclass(frozen=True)
class SolveResult:
    recommendations: list[dict[str, Any]]; candidates: list[dict[str, Any]]; solved_mode: str
    total_price_cent: int = 0; nodes_explored: int = 0; pruned_branches: int = 0; solve_ms: float = 0.0
    same_store_satisfied: bool = True; same_store_merchant_id: str | None = None; total_relevance: float = 0.0

def offer_category_key(offer: Mapping[str, Any]) -> str:
    pid = offer.get('productId')
    return pid.strip() if (isinstance(pid, str) and pid.strip()) else ((title[:4] if (title := str(offer.get('title') or '').strip()) else str(offer.get('skuId') or '')))

def offer_category_code(offer: Mapping[str, Any]) -> str:
    raw = offer.get('categoryCode') or (offer['attributes'].get('categoryCode') or offer['attributes'].get('category') if isinstance(offer.get('attributes'), Mapping) else '')
    return str(raw or '').strip().lower()

def _normalized_title_dedup_key(title: str) -> str:
    norm = unicodedata.normalize('NFKC', str(title or '')).casefold(); return _TITLE_PACK_NOISE_RE.sub('', norm) or norm

def _title_head_chars(title: str) -> set[str]:
    cjk = [c for c in str(title or '') if '\u3400' <= c <= '\u9fff' and c not in _TITLE_STOP_CHARS]; return set(cjk[-4:] if len(cjk) > 4 else cjk)

def verify_offer_attributes(offer: Mapping[str, Any], model: PurchaseConstraintModel, *, populated_keys: set[str] | None = None) -> bool:
    if not model.attribute_filters and not model.excluded_attributes: return True
    req = {k: v for k, v in model.attribute_filters.items() if k in populated_keys} if populated_keys is not None else model.attribute_filters
    return matches_structured_attributes(offer.get('attributes') if isinstance(offer.get('attributes'), Mapping) else None, required_attributes=req, excluded_attributes=model.excluded_attributes, category_code=offer_category_code(offer))

def _build_group_pools(eligible: list[dict[str, Any]], offer_texts: list[str], groups: tuple[str, ...], local_reranker: LightweightAttributeReranker, *, semantic_sku_ids: list[str] | None = None, pool_per_group: int = 8) -> list[list[tuple[int, float]]]:
    sem_rank, pools = {sid: r for r, sid in enumerate(semantic_sku_ids or [], 1)}, []
    for raw_group in groups:
        best_by_idx: dict[int, float] = {}
        for clause in ([p.strip() for p in _GROUP_OR_SPLIT_RE.split(raw_group) if p.strip()] or [raw_group]):
            bm25_map = dict(bm25(clause, offer_texts))
            c_pos = {k: v for k, v in _extract_canonical_attribute_cues([clause])[0].items() if any(k in (o.get('attributes') or {}) for o in eligible)}
            cands = [RerankCandidate(str(i), o['title'], o.get('description', ''), o['specKey'], o.get('attributes') or {}, bm25_map.get(i, 0.0) + (reciprocal_rank_contribution(sem_rank[o['skuId']]) if o['skuId'] in sem_rank else 0.0), True, o['priceCent'], offer_category_code(o)) for i, o in enumerate(eligible)]
            for r in local_reranker.rerank(clause, cands, top_k=len(cands), demand_clause=clause, attribute_filters=c_pos or None):
                idx, direct = int(r.item_id), clause.lower() in offer_texts[int(r.item_id)].lower()
                if not r.hard_mismatch and (direct or r.relevance >= 0.08) and (sc := float(r.score) + (0.35 if direct else 0.0)) > best_by_idx.get(idx, -1e9):
                    best_by_idx[idx] = sc
        pools.append(sorted(best_by_idx.items(), key=lambda it: (-round(it[1], 6), eligible[it[0]]['priceCent'], it[0]))[:pool_per_group])
    return pools

def solve_bundle_branch_and_bound(eligible: list[dict[str, Any]], offer_texts: list[str], model: PurchaseConstraintModel, local_reranker: LightweightAttributeReranker, *, max_nodes: int = 4096, semantic_sku_ids: list[str] | None = None) -> SolveResult:
    t0 = time.perf_counter()
    if not eligible or len(model.required_groups) < 2: return SolveResult([], [], 'EMPTY', solve_ms=(time.perf_counter() - t0) * 1000.0)
    if model.same_store_only:
        buckets: dict[str, list[int]] = {}
        for idx, o in enumerate(eligible):
            if mid := str(o.get('merchantId') or '').strip(): buckets.setdefault(mid, []).append(idx)
        relaxed, best_res, best_mid, best_rk, nodes_acc, pruned_acc = replace(model, same_store_only=False), None, None, None, 0, 0
        for mid, idxs in buckets.items():
            if len(idxs) < len(model.required_groups): continue
            sr = solve_bundle_branch_and_bound([eligible[i] for i in idxs], [offer_texts[i] for i in idxs], relaxed, local_reranker, max_nodes=max_nodes, semantic_sku_ids=semantic_sku_ids)
            nodes_acc, pruned_acc = nodes_acc + sr.nodes_explored, pruned_acc + sr.pruned_branches
            if sr.recommendations:
                rk = (-len(sr.recommendations), -round(sr.total_relevance, 4), sr.total_price_cent)
                if best_rk is None or rk < best_rk:
                    best_rk, best_res, best_mid = rk, sr, mid
        if best_res is not None and best_mid is not None:
            return replace(best_res, solved_mode='BUNDLE_BNB', nodes_explored=nodes_acc, pruned_branches=pruned_acc, solve_ms=(time.perf_counter() - t0) * 1000.0, same_store_satisfied=True, same_store_merchant_id=best_mid)
        cross = solve_bundle_branch_and_bound(eligible, offer_texts, relaxed, local_reranker, max_nodes=max_nodes, semantic_sku_ids=semantic_sku_ids)
        return replace(cross, nodes_explored=nodes_acc + cross.nodes_explored, pruned_branches=pruned_acc + cross.pruned_branches, solve_ms=(time.perf_counter() - t0) * 1000.0, same_store_satisfied=False, same_store_merchant_id=None)

    unit_qty, limit = model.unit_quantity, model.budget_cent
    pools = _build_group_pools(eligible, offer_texts, model.required_groups, local_reranker, semantic_sku_ids=semantic_sku_ids)
    if not all(pools): return SolveResult([], [], 'EMPTY', solve_ms=(time.perf_counter() - t0) * 1000.0)
    n = len(pools)
    min_rem_cost, max_rem_score = [0] * (n + 1), [0.0] * (n + 1)
    for g in range(n - 1, -1, -1):
        min_rem_cost[g], max_rem_score[g] = min_rem_cost[g + 1] + min(eligible[i]['priceCent'] * unit_qty for i, _ in pools[g]), max_rem_score[g + 1] + max(sc for _, sc in pools[g])
    best_combo, best_key, best_score = None, None, None
    best_cost = nodes = pruned = 0; used_skus, used_groups, chosen = set(), set(), []

    def dfs(depth: int, cost: int, score: float) -> None:
        nonlocal best_combo, best_key, best_score, best_cost, nodes, pruned
        if nodes >= max_nodes or (limit is not None and cost + min_rem_cost[depth] > limit) or (best_score is not None and score + max_rem_score[depth] < best_score - 1e-6): pruned += 1; return
        if depth == n:
            if best_key is None or (-round(score, 6), cost) < best_key: best_key, best_score, best_cost, best_combo = (-round(score, 6), cost), score, cost, list(chosen)
            return
        for idx, sc in pools[depth]:
            nodes += 1
            if nodes > max_nodes: pruned += 1; return
            sid, grp = (o := eligible[idx])['skuId'], offer_category_key(o)
            if sid in used_skus or grp in used_groups: continue
            nc, ns = cost + o['priceCent'] * unit_qty, score + sc
            if (limit is not None and nc + min_rem_cost[depth + 1] > limit) or (best_score is not None and ns + max_rem_score[depth + 1] < best_score - 1e-6): pruned += 1; continue
            used_skus.add(sid); used_groups.add(grp); chosen.append((idx, sc))
            dfs(depth + 1, nc, ns)
            chosen.pop(); used_skus.remove(sid); used_groups.remove(grp)

    dfs(0, 0, 0.0); elapsed = (time.perf_counter() - t0) * 1000.0
    if best_combo is None: return SolveResult([], [], 'EMPTY', nodes_explored=nodes, pruned_branches=pruned, solve_ms=elapsed)
    recs = [{'skuId': eligible[i]['skuId'], 'quantity': unit_qty, 'reason': '组合搭配互补项，数量、库存和总预算已校验'} for i, _ in best_combo]
    extra = list(dict.fromkeys([i for i, _ in best_combo] + [i for pool in pools for i, _ in pool[:3]]))
    return SolveResult(recs, [eligible[i] for i in extra[:12]], 'BUNDLE_BNB', best_cost, nodes, pruned, elapsed, total_relevance=float(best_score or 0.0))

def solve_ranked_candidates(eligible: list[dict[str, Any]], ordered_results: list[RerankResult], rerank_map: dict[str, RerankResult], model: PurchaseConstraintModel, *, question: str, has_semantic: bool) -> SolveResult:
    t0 = time.perf_counter()
    if not eligible or not ordered_results: return SolveResult([], [], 'EMPTY', solve_ms=(time.perf_counter() - t0) * 1000.0)
    ranked = list(ordered_results)
    if not has_semantic and not model.attribute_filters and not model.required_specs and ranked[0].relevance < 0.08: return SolveResult([], [], 'EMPTY', solve_ms=(time.perf_counter() - t0) * 1000.0)
    if model.price_sort_asc and ranked and ranked[0].relevance >= 0.20:
        floor = max(0.20, ranked[0].relevance * 0.70)
        q_alnum = [t for t in re.findall(r'[a-z0-9]+', (model.clean_retrieval_query or question).lower()) if re.search(rf'(?<![a-z0-9]){re.escape(t)}(?![a-z0-9])', str(eligible[int(ranked[0].item_id)].get('title') or '').lower())]
        def _qual(r: RerankResult) -> bool:
            if r.relevance < floor: return False
            if not q_alnum: return True
            ct = str(eligible[int(r.item_id)].get('title') or '').lower()
            return all(re.search(rf'(?<![a-z0-9]){re.escape(t)}(?![a-z0-9])', ct) for t in q_alnum)
        ranked = sorted([r for r in ranked if _qual(r)], key=lambda r: (eligible[int(r.item_id)]['priceCent'], -r.score, int(r.item_id))) + [r for r in ranked if not _qual(r)]
    if model.same_store_only and len(ranked) > 1:
        by_m: dict[str, list[RerankResult]] = {}
        for r in ranked[:24]:
            if mid := str(eligible[int(r.item_id)].get('merchantId') or '').strip(): by_m.setdefault(mid, []).append(r)
        relaxed, best_mid, best_res, best_rk = replace(model, same_store_only=False), None, None, None
        for mid, sub_r in by_m.items():
            sr = solve_ranked_candidates(eligible, sub_r, rerank_map, relaxed, question=question, has_semantic=has_semantic)
            if sr.recommendations:
                rk = (-min(2, len(sr.recommendations)), -round(sum(rerank_map[rec['skuId']].score for rec in sr.recommendations if rec['skuId'] in rerank_map), 4), sr.total_price_cent)
                if best_rk is None or rk < best_rk:
                    best_rk, best_res, best_mid = rk, sr, mid
        if best_res is not None and best_mid is not None:
            return replace(best_res, solve_ms=(time.perf_counter() - t0) * 1000.0, same_store_satisfied=True, same_store_merchant_id=best_mid)

    top_results, candidates = ranked[:12], [eligible[int(r.item_id)] for r in ranked[:12]]
    unit_qty, limit, top_rel = model.unit_quantity, model.budget_cent, (top_results[0].relevance if top_results else 0.0)
    recs, seen_skus, total = [], set(), 0
    generic_combo = model.purchase_mode == 'EXPLORE' and model.quantity is None and not model.is_comparison and bool(_GENERIC_COMBO_RE.search(question))
    bundle_fb = model.purchase_mode == 'BUNDLE' and not model.is_comparison
    if (generic_combo or bundle_fb) and len(candidates) > 1:
        cand_lookup = {o['skuId']: o for o in candidates}
        diverse = mmr_category_rerank([o['skuId'] for o in candidates], {o['skuId']: rerank_map[o['skuId']].score for o in candidates if o['skuId'] in rerank_map}, category_fn=lambda sid: offer_category_key(cand_lookup[sid]), limit=len(candidates), lambda_param=0.65)
        seen_groups: set[str] = set()
        for idx_g, sid in enumerate(diverse):
            if len(recs) >= 3: break
            o, r_info = cand_lookup[sid], rerank_map.get(sid)
            if idx_g > 0 and not has_semantic and top_rel >= 0.28 and r_info is not None and (r_info.hard_mismatch or r_info.relevance < max(0.18, top_rel * 0.55)): continue
            if (grp := offer_category_key(o)) in seen_groups or (limit is not None and total + o['priceCent'] * unit_qty > limit): continue
            seen_groups.add(grp); recs.append({'skuId': sid, 'quantity': unit_qty, 'reason': '与当前需求相关，数量、库存和预算已校验'}); total += o['priceCent'] * unit_qty
        return SolveResult(recs, candidates, 'BUNDLE_FALLBACK_MMR' if bundle_fb else 'EXPLORE_MMR', total_price_cent=total, solve_ms=(time.perf_counter() - t0) * 1000.0)

    ordered_cands = list(candidates)
    if len(model.or_branches) >= 2 and model.purchase_mode == 'EXPLORE' and not model.is_comparison and len(candidates) >= 2:
        picks, picked_ids = [], set()
        for br in model.or_branches:
            for o in candidates:
                if o['skuId'] not in picked_ids and br.lower() in build_offer_index_text(o).lower(): picks.append(o); picked_ids.add(o['skuId']); break
        if len(picks) >= 2: ordered_cands = picks + [o for o in candidates if o['skuId'] not in picked_ids]

    max_recs, top_heads, top_cat = model.max_items, (_title_head_chars(ordered_cands[0].get('title', '')) if ordered_cands else set()), (offer_category_code(ordered_cands[0]) if ordered_cands else '')
    dedup_titles, seen_tkeys = (not model.is_comparison) and len({_normalized_title_dedup_key(o.get('title', '')) for o in ordered_cands}) >= 2, set()
    for idx_c, o in enumerate(ordered_cands):
        if len(recs) >= max_recs: break
        sid, tkey, raw_t = o['skuId'], _normalized_title_dedup_key(o.get('title', '')), str(o.get('title') or '').strip()
        if sid in seen_skus or (dedup_titles and not (raw_t and raw_t in question) and tkey in seen_tkeys): continue
        if idx_c > 0 and not has_semantic and not model.attribute_filters and not model.or_branches and top_rel >= 0.30 and (r_info := rerank_map.get(sid)) is not None:
            if r_info.hard_mismatch or r_info.relevance < max(0.18, top_rel * 0.55): continue
            if not (top_cat and offer_category_code(o) == top_cat) and not model.requested_item_count and top_heads and (ch := _title_head_chars(raw_t)) and r_info.relevance < top_rel * 0.85 and not (top_heads & ch): continue
        if limit is not None and total + o['priceCent'] * unit_qty > limit: continue
        seen_skus.add(sid); seen_tkeys.add(tkey); recs.append({'skuId': sid, 'quantity': unit_qty, 'reason': '与当前需求相关，数量、库存和预算已校验'}); total += o['priceCent'] * unit_qty
    return SolveResult(recs, candidates, 'SINGLE_OPTIMAL' if (model.purchase_mode == 'SINGLE' and recs) else ('EXPLORE_TOPK' if recs else 'EMPTY'), total_price_cent=total, solve_ms=(time.perf_counter() - t0) * 1000.0, total_relevance=sum(rerank_map[r['skuId']].score for r in recs if r['skuId'] in rerank_map))

def solve_targeted_swap(
    offers: list[dict[str, Any]], eligible: list[dict[str, Any]], prior_proposal: dict[str, Any] | None, model: PurchaseConstraintModel,
    local_reranker: LightweightAttributeReranker, *, accepts_fn: Callable[[dict[str, Any]], bool] | None = None, semantic_sku_ids: list[str] | None = None, product_query: str = '', exclude_sku_ids: Iterable[str] = (),
) -> SolveResult:
    del accepts_fn; t0 = time.perf_counter()
    if not isinstance(raw_items := (prior_proposal.get('items') if isinstance(prior_proposal, dict) else None), list) or not raw_items or not model.swapped_sku_ids:
        return SolveResult([], [], 'EMPTY', solve_ms=(time.perf_counter() - t0) * 1000.0)
    offer_by_sku, swapped_set, kept_set = {o['skuId']: o for o in offers if isinstance(o, dict) and isinstance(o.get('skuId'), str) and o['skuId']}, set(model.swapped_sku_ids), set(model.kept_sku_ids)
    excluded_set, unit_qty = ({str(s).strip() for s in exclude_sku_ids if isinstance(s, str) and str(s).strip()} - kept_set) | swapped_set, model.unit_quantity
    slot_plan, verified_kept, swapped_meta, kept_cent = [], [], [], 0
    for it in raw_items:
        if not isinstance(it, dict) or not (sid := str(it.get('skuId') or '').strip()): continue
        if sid in swapped_set: slot_plan.append(('swap', it)); swapped_meta.append(it)
        elif sid in kept_set and (live := offer_by_sku.get(sid)) is not None:
            rq = model.active_item_quantities.get(sid, it.get('quantity', 1))
            qty = rq if (isinstance(rq, int) and not isinstance(rq, bool) and 1 <= rq <= 99) else 1
            if live['available'] >= qty and live['priceCent'] > 0: slot_plan.append(('keep', {'offer': live, 'quantity': qty})); verified_kept.append((live, qty)); kept_cent += live['priceCent'] * qty
    if not swapped_meta or (model.budget_cent is not None and kept_cent >= model.budget_cent): return SolveResult([], [], 'EMPTY', solve_ms=(time.perf_counter() - t0) * 1000.0)

    rem_budget, kept_ids = (model.budget_cent - kept_cent) if model.budget_cent is not None else None, {o['skuId'] for o, _ in verified_kept}
    kept_merchants, swapped_cats = {str(o.get('merchantId') or '').strip() for o, _ in verified_kept if o.get('merchantId')}, {offer_category_code(offer_by_sku[s]) for s in swapped_set if s in offer_by_sku and offer_category_code(offer_by_sku[s])}
    pool = [o for o in eligible if o['skuId'] not in excluded_set and o['skuId'] not in kept_set and o['skuId'] not in kept_ids and o.get('available', 0) >= unit_qty and o.get('priceCent', 0) > 0 and (rem_budget is None or o['priceCent'] * unit_qty <= rem_budget)]
    if swapped_cats and (same_cat := [o for o in pool if offer_category_code(o) in swapped_cats]): pool = same_cat
    if model.same_store_only and kept_merchants and (ss_pool := [o for o in pool if str(o.get('merchantId') or '').strip() in kept_merchants]): pool = ss_pool
    if not pool: return SolveResult([], [], 'EMPTY', solve_ms=(time.perf_counter() - t0) * 1000.0)

    swapped_titles = ' '.join(str(it.get('title') or '').strip() for it in swapped_meta if it.get('title')).strip()
    swap_q = f"{swapped_titles} {_SWAP_BOILERPLATE_RE.sub(' ', product_query or '').strip()}".strip() or swapped_titles or product_query
    bm25_hits, sem_rank = dict(bm25(swap_q, [build_offer_index_text(o) for o in pool])), {sid: r for r, sid in enumerate(semantic_sku_ids or [], 1)}
    rr_cands = [RerankCandidate(str(i), o['title'], o.get('description', ''), o['specKey'], o.get('attributes') or {}, bm25_hits.get(i, 0.0) + (reciprocal_rank_contribution(sem_rank[o['skuId']]) if o['skuId'] in sem_rank else 0.0) + (0.15 if str(o.get('merchantId') or '').strip() in kept_merchants else 0.0), True, o['priceCent'], offer_category_code(o)) for i, o in enumerate(pool)]
    reranked = local_reranker.rerank(swap_q, rr_cands, top_k=min(16, len(rr_cands)), demand_clause=swapped_titles or swap_q)
    ranked_pool, lower_p = [r for r in reranked if not r.hard_mismatch] or list(reranked), model.price_sort_asc or bool(_SWAP_LOWER_PRICE_RE.search(product_query or ''))
    if (lower_p or _SWAP_SIMILAR_PRICE_RE.search(product_query or '')) and ranked_pool:
        sw_p = [p for it in swapped_meta if (p := int((offer_by_sku.get(str(it.get('skuId') or '')) or it).get('priceCent') or 0)) > 0]
        if lower_p: ranked_pool.sort(key=lambda r: (pool[int(r.item_id)]['priceCent'], -r.score, int(r.item_id)))
        elif sw_p: ranked_pool.sort(key=lambda r: (abs(pool[int(r.item_id)]['priceCent'] - round(sum(sw_p) / len(sw_p))), -r.score, int(r.item_id)))

    used_skus, used_groups, spent, picked = set(kept_ids), {offer_category_key(o) for o, _ in verified_kept}, kept_cent, []
    for _ in swapped_meta:
        if (chosen := next((cand for distinct in (True, False) for r in ranked_pool if (cand := pool[int(r.item_id)])['skuId'] not in used_skus and (model.budget_cent is None or spent + cand['priceCent'] * unit_qty <= model.budget_cent) and (not distinct or offer_category_key(cand) not in used_groups)), None)) is not None:
            picked.append(chosen); used_skus.add(chosen['skuId']); used_groups.add(offer_category_key(chosen)); spent += chosen['priceCent'] * unit_qty
    if not picked: return SolveResult([], [], 'EMPTY', solve_ms=(time.perf_counter() - t0) * 1000.0)

    recs, cands_out, seen_c, rep_it = [], [], set(), iter(picked)
    for kind, payload in slot_plan:
        if kind == 'swap' and (rep := next(rep_it, None)) is not None:
            recs.append({'skuId': rep['skuId'], 'quantity': unit_qty, 'reason': '已按要求替换原搭配项，库存与预算已实时核验'})
            if rep['skuId'] not in seen_c: cands_out.append(rep); seen_c.add(rep['skuId'])
        elif kind == 'keep':
            lo, lq = payload['offer'], payload['quantity']
            recs.append({'skuId': lo['skuId'], 'quantity': lq, 'reason': '保留上一轮已选搭配，实时库存与预算已复验'})
            if lo['skuId'] not in seen_c: cands_out.append(lo); seen_c.add(lo['skuId'])
    for r in ranked_pool[:6]:
        if (ex := pool[int(r.item_id)])['skuId'] not in seen_c: cands_out.append(ex); seen_c.add(ex['skuId'])
    rec_map = {c['skuId']: c for c in cands_out}
    merchants = {str(rec_map[r['skuId']].get('merchantId') or '').strip() for r in recs if r['skuId'] in rec_map and rec_map[r['skuId']].get('merchantId')}
    return SolveResult(recs, cands_out[:12], 'SWAP_LOCKED', spent, solve_ms=(time.perf_counter() - t0) * 1000.0, same_store_satisfied=(not model.same_store_only) or len(merchants) <= 1, same_store_merchant_id=next(iter(merchants)) if len(merchants) == 1 else None)

def solve_canvas_add(offers: list[dict[str, Any]], eligible: list[dict[str, Any]], model: PurchaseConstraintModel, local_reranker: LightweightAttributeReranker, *, rank_fn: Any = None, semantic_sku_ids: list[str] | None = None, question: str = '') -> SolveResult:
    t0 = time.perf_counter()
    if not offers or not model.is_canvas_add or not model.active_selected_sku_ids: return SolveResult([], [], 'EMPTY', solve_ms=(time.perf_counter() - t0) * 1000.0)
    live_by_sku = {o['skuId']: o for o in offers if isinstance(o, dict) and o.get('skuId')}
    kept_pairs = [(lo, qty) for sid in model.active_selected_sku_ids if (lo := live_by_sku.get(sid)) is not None and lo['available'] >= (qty := model.active_item_quantities.get(sid, 1)) and lo['priceCent'] > 0]
    eff_cent = sum(lo['priceCent'] * q for lo, q in kept_pairs) if kept_pairs else (model.live_selected_total_cent or 0)
    rem_budget = (model.budget_cent - eff_cent) if model.budget_cent is not None else None
    if rem_budget is not None and rem_budget <= 0: return SolveResult([], [], 'EMPTY', solve_ms=(time.perf_counter() - t0) * 1000.0)

    kept_ids, unit_qty = set(model.active_selected_sku_ids), model.unit_quantity
    if not (add_pool := [o for o in eligible if o['skuId'] not in kept_ids and (rem_budget is None or o['priceCent'] * unit_qty <= rem_budget)]):
        return SolveResult([], [], 'EMPTY', solve_ms=(time.perf_counter() - t0) * 1000.0)
    if add_clause := (model.canvas_add_clause or extract_canvas_add_clause(question)).strip():
        texts = [build_offer_index_text(o) for o in add_pool]
        bm25_map, sem_set = dict(bm25(add_clause, texts)), set(semantic_sku_ids or ())
        if not (add_pool := [o for i, o in enumerate(add_pool) if add_clause.lower() in texts[i].lower() or bm25_map.get(i, 0.0) > 0.0 or o['skuId'] in sem_set]):
            return SolveResult([], [], 'EMPTY', solve_ms=(time.perf_counter() - t0) * 1000.0)

    kept_merchants = {str(o.get('merchantId') or '').strip() for o, _ in kept_pairs if o.get('merchantId')}
    ss_pool = [o for o in add_pool if str(o.get('merchantId') or '').strip() in kept_merchants] if kept_merchants else []
    add_cnt, add_q, chosen = model.requested_item_count or 1, add_clause or model.clean_retrieval_query or question, SolveResult([], [], 'EMPTY')
    for cand_pool in ([ss_pool, add_pool] if (ss_pool and len(ss_pool) < len(add_pool)) else [ss_pool or add_pool]):
        add_texts = [build_offer_index_text(o) for o in cand_pool]
        add_m = replace(model, budget_cent=rem_budget, requested_item_count=add_cnt, purchase_mode='EXPLORE', demand_clause=add_q, clean_retrieval_query=add_q, is_canvas_add=False, same_store_only=False)
        res = SolveResult([], [], 'EMPTY')
        if callable(rank_fn):
            if (ord_r := rank_fn(cand_pool, add_texts, add_q, add_m)[0]):
                res = solve_ranked_candidates(cand_pool, ord_r, {cand_pool[int(r.item_id)]['skuId']: r for r in ord_r}, add_m, question=add_q, has_semantic=bool(semantic_sku_ids))
        elif (d_ord := local_reranker.rerank(add_q, [RerankCandidate(str(i), o['title'], o.get('description', ''), o['specKey'], o.get('attributes') or {}, 1.0, True, o['priceCent'], offer_category_code(o)) for i, o in enumerate(cand_pool)], top_k=len(cand_pool), demand_clause=add_q)) and d_ord[0].relevance >= 0.08:
            res = solve_ranked_candidates(cand_pool, d_ord, {cand_pool[int(r.item_id)]['skuId']: r for r in d_ord}, add_m, question=add_q, has_semantic=bool(semantic_sku_ids))
        if res.recommendations: chosen = res; break
    if not chosen.recommendations: return SolveResult([], [], 'EMPTY', solve_ms=(time.perf_counter() - t0) * 1000.0)

    merged_recs = [{'skuId': ko['skuId'], 'quantity': kq, 'reason': '保留画布已选商品，实时库存与预算已复验'} for ko, kq in kept_pairs] + chosen.recommendations[:add_cnt]
    merged_cands = [ko for ko, _ in kept_pairs] + [ac for ac in chosen.candidates if ac.get('skuId') and ac['skuId'] not in {ko['skuId'] for ko, _ in kept_pairs}]
    cmap = {c['skuId']: c for c in merged_cands}
    merchants = {str(cmap[r['skuId']].get('merchantId') or '').strip() for r in merged_recs if r['skuId'] in cmap and cmap[r['skuId']].get('merchantId')}
    return SolveResult(merged_recs, merged_cands[:12], 'CANVAS_ADD_LOCKED' if kept_pairs else chosen.solved_mode, eff_cent + chosen.total_price_cent, solve_ms=(time.perf_counter() - t0) * 1000.0, same_store_satisfied=len(merchants) <= 1, same_store_merchant_id=next(iter(merchants)) if len(merchants) == 1 else None, total_relevance=chosen.total_relevance)

def reconcile_recommendations(recs: Any, candidates: list[dict[str, Any]], *, model: PurchaseConstraintModel, accepts_fn: Callable[[dict[str, Any]], bool] | None = None, sanitize_reason_fn: Callable[[Any, dict[str, Any]], str] | None = None, locked_merchant_id: str | None = None) -> list[dict[str, Any]]:
    if not isinstance(recs, list) or not candidates: return []
    lookup = {o['skuId']: o for o in candidates if isinstance(o, dict) and isinstance(o.get('skuId'), str) and o['skuId'] and not isinstance(o.get('available'), bool) and isinstance(o.get('available'), int) and not isinstance(o.get('priceCent'), bool) and isinstance(o.get('priceCent'), int) and o['priceCent'] > 0}
    pop_keys = {k for o in lookup.values() for k in ((o.get('attributes') or {}).keys())} | ({'categoryCode', 'category'} if any(offer_category_code(o) for o in lookup.values()) else set())
    max_items, exact_qty, enforced_m = model.max_items, (model.quantity if (model.quantity is not None and model.purchase_mode != 'BUNDLE') else None), str(locked_merchant_id or '').strip() or None
    reconciled, seen, spent = [], set(), 0
    for rec in recs:
        if not isinstance(rec, dict) or not isinstance((sid := rec.get('skuId')), str) or sid not in lookup or sid in seen: continue
        offer = lookup[sid]
        if enforced_m is not None and str(offer.get('merchantId') or '').strip() != enforced_m: continue
        if not ((model.is_canvas_add and sid in model.active_selected_sku_ids) or (bool(model.swapped_sku_ids) and sid in model.kept_sku_ids)):
            if (accepts_fn is not None and (model.required_specs or model.forbidden_specs or model.spec_ambiguous or model.corpus_free_of) and not accepts_fn(offer)) or not verify_offer_attributes(offer, model, populated_keys=pop_keys): continue
        qty = model.active_item_quantities[sid] if (sid in model.active_item_quantities and (model.is_canvas_add or sid in model.kept_sku_ids)) else (exact_qty if exact_qty is not None else rec.get('quantity', model.unit_quantity))
        if isinstance(qty, bool) or not isinstance(qty, int) or not (1 <= qty <= 99) or qty > offer['available'] or (model.budget_cent is not None and spent + offer['priceCent'] * qty > model.budget_cent): continue
        seen.add(sid); spent += offer['priceCent'] * qty
        reconciled.append({'skuId': sid, 'quantity': qty, 'reason': sanitize_reason_fn(rec.get('reason'), offer) if sanitize_reason_fn else f"规格：{offer.get('specKey', '')}；数量、库存和预算已校验"})
        if len(reconciled) >= max_items: break
    return reconciled

@dataclass(frozen=True)
class BundleSuggestion:
    items: list[dict[str, Any]]
    total_price_cent: int
    same_store: bool
    merchant_id: str | None

def solve_budget_bundle(
    candidates: Sequence[Mapping[str, Any]],
    *,
    budget_cent: int | None = None,
    same_store_only: bool = False,
    max_items: int = 4,
) -> BundleSuggestion | None:
    """确定性贪心/同店组合建议算子：在给定实时有货候选中挑选总价不超预算的最优组合。"""
    sellable = [
        dict(c)
        for c in candidates
        if isinstance(c, Mapping)
        and c.get("skuId")
        and int(c.get("priceCent") or 0) > 0
        and int(c.get("available") or 0) > 0
    ]
    if not sellable:
        return None

    pools: list[tuple[str | None, list[dict[str, Any]]]] = []
    if same_store_only:
        by_merchant: dict[str, list[dict[str, Any]]] = {}
        for item in sellable:
            mid = str(item.get("merchantId") or "").strip()
            if mid:
                by_merchant.setdefault(mid, []).append(item)
        pools = sorted(by_merchant.items(), key=lambda kv: (-len(kv[1]), kv[0]))
    else:
        pools = [(None, sellable)]

    best: BundleSuggestion | None = None
    for merchant_id, pool in pools:
        picked: list[dict[str, Any]] = []
        seen_products: set[str] = set()
        total = 0
        for item in sorted(pool, key=lambda x: (int(x["priceCent"]), str(x["skuId"]))):
            if len(picked) >= max(1, min(10, max_items)):
                break
            pk = offer_category_key(item)
            if pk in seen_products:
                continue
            price = int(item["priceCent"])
            if budget_cent is not None and total + price > budget_cent:
                continue
            seen_products.add(pk)
            picked.append({"skuId": str(item["skuId"]), "quantity": 1, "priceCent": price, "merchantId": item.get("merchantId")})
            total += price
        if not picked:
            continue
        merchants = {str(x.get("merchantId") or "") for x in picked if x.get("merchantId")}
        cand = BundleSuggestion(items=picked, total_price_cent=total, same_store=len(merchants) <= 1, merchant_id=merchant_id)
        if best is None or (len(cand.items), cand.total_price_cent) > (len(best.items), best.total_price_cent):
            best = cand
    return best

"""Phase 3.1 神经符号约束求解器专项测试：PurchaseConstraintModel、Branch-and-Bound 多组背包与 SINGLE/BUNDLE 模式锁。"""
from __future__ import annotations

from dataclasses import replace
import time

from app.config import Settings
from app.constraint_solver import (
    PurchaseConstraintModel,
    reconcile_recommendations,
    solve_bundle_branch_and_bound,
)
from app.engine import answer
from app.reranker import LocalCrossFeatureReranker
from app.retrieval import KnowledgeStore
from app.slot_tracker import parse_purchase_constraints


def _make_store(tmp_path, *, llm_key: str = '') -> KnowledgeStore:
    return KnowledgeStore(
        Settings(
            api_key='solver-test-key-0123456789abcdef',
            db_path=str(tmp_path / 'solver.db'),
            llm_key=llm_key,
            llm_url='https://llm.local.invalid/v1' if llm_key else '',
            llm_model='stub-explainer' if llm_key else '',
        )
    )


def test_parse_purchase_constraints_unifies_bundle_and_single_modes():
    offers = [
        {'skuId': 't1', 'productId': 'p-toast', 'title': '粗粮全麦切片吐司', 'specKey': '切片装', 'priceCent': 1200, 'available': 10},
        {'skuId': 'o1', 'productId': 'p-oat', 'title': '植物燕麦奶', 'specKey': '250ml', 'priceCent': 1100, 'available': 10},
    ]
    bundle_q = '早八来不及去食堂排队，二十五块钱以内帮我搭一份粗粮全麦切片吐司配植物燕麦奶当早餐。'
    model, specs, _ = parse_purchase_constraints(bundle_q, [], offers)
    assert model.purchase_mode == 'BUNDLE'
    assert model.budget_cent == 2500
    assert model.unit_quantity == 1
    assert model.max_items == 2
    assert len(model.required_groups) == 2
    assert not specs.active

    single_q = '校内好几家店都有卖500ml单瓶装的无糖原叶萃取乌龙茶，帮我横向比个价，挑最便宜且有现货的那家。'
    tea_offers = [
        {'skuId': 'tea-a', 'productId': 'p-a', 'title': '原叶萃取乌龙茶', 'specKey': '容量:500ml;包装:单瓶装;甜度:无糖', 'attributes': {'volume': '500ml', 'pack': '单瓶装', 'sugar': '无糖'}, 'priceCent': 550, 'available': 10},
        {'skuId': 'tea-b', 'productId': 'p-b', 'title': '原叶萃取乌龙茶', 'specKey': '容量:500ml;包装:单瓶装;甜度:无糖', 'attributes': {'volume': '500ml', 'pack': '单瓶装', 'sugar': '无糖'}, 'priceCent': 420, 'available': 5},
    ]
    single_model, tea_specs, _ = parse_purchase_constraints(single_q, [], tea_offers)
    assert single_model.purchase_mode == 'SINGLE'
    assert single_model.price_sort_asc is True
    assert single_model.max_items == 1
    assert {'500ml', '单瓶装', '无糖'} <= tea_specs.required


def test_branch_and_bound_bundle_solver_enforces_budget_group_coverage_and_pruning():
    eligible = [
        # 吐司组：两个不同品牌商品（高价 1800 分 vs 平价 1200 分）
        {'skuId': 'toast-hi', 'productId': 'p-toast-hi', 'title': '粗粮全麦切片吐司甄选装', 'specKey': '800g', 'description': '全麦切片吐司早餐', 'priceCent': 1800, 'available': 8},
        {'skuId': 'toast-lo', 'productId': 'p-toast-lo', 'title': '粗粮全麦切片吐司', 'specKey': '400g', 'description': '全麦切片吐司早餐', 'priceCent': 1200, 'available': 8},
        # 燕麦奶组：两个不同品牌商品（高价 1600 分 vs 平价 1100 分）
        {'skuId': 'oat-hi', 'productId': 'p-oat-hi', 'title': '植物燕麦奶礼盒装', 'specKey': '1L', 'description': '植物燕麦奶早餐', 'priceCent': 1600, 'available': 6},
        {'skuId': 'oat-lo', 'productId': 'p-oat-lo', 'title': '植物燕麦奶', 'specKey': '250ml', 'description': '植物燕麦奶早餐', 'priceCent': 1100, 'available': 6},
        # 干扰商品：更便宜的矿泉水，不应破坏必选组覆盖
        {'skuId': 'water-1', 'productId': 'p-water', 'title': '校园矿泉水', 'specKey': '500ml', 'description': '解渴饮用水', 'priceCent': 200, 'available': 50},
    ]
    offer_texts = [o['title'] + ' ' + o['specKey'] + ' ' + o['description'] for o in eligible]
    model = PurchaseConstraintModel(
        purchase_mode='BUNDLE',
        budget_cent=2500,
        budget_state='VALID',
        quantity=None,
        quantity_state='UNSPECIFIED',
        required_groups=('粗粮全麦切片吐司', '植物燕麦奶'),
    )
    t0 = time.perf_counter()
    res = solve_bundle_branch_and_bound(eligible, offer_texts, model, LocalCrossFeatureReranker())
    elapsed_ms = (time.perf_counter() - t0) * 1000.0
    assert res.solved_mode == 'BUNDLE_BNB'
    assert [r['skuId'] for r in res.recommendations] == ['toast-lo', 'oat-lo']
    assert res.total_price_cent == 2300 <= 2500
    assert res.pruned_branches >= 1, '高价超预算分支必须被 Branch-and-Bound 剪枝'
    assert elapsed_ms < 50.0

    # 预算收紧至 2000 分时无可行解，不得悄悄退化为单品或换用矿泉水。
    impossible = replace(model, budget_cent=2000)
    res_empty = solve_bundle_branch_and_bound(eligible, offer_texts, impossible, LocalCrossFeatureReranker())
    assert res_empty.solved_mode == 'EMPTY'
    assert res_empty.recommendations == []


def test_single_price_compare_llm_cannot_expand_beyond_single_cheapest_sku(tmp_path, monkeypatch):
    store = _make_store(tmp_path, llm_key='stub-key-for-solver-lock')
    try:
        offers = [
            {'skuId': 'tea-m1', 'merchantId': 'm1', 'productId': 'p1', 'title': '无糖原叶萃取乌龙茶', 'specKey': '容量:500ml;包装:单瓶装;甜度:无糖', 'attributes': {'volume': '500ml', 'pack': '单瓶装', 'sugar': '无糖'}, 'description': '无糖茶饮', 'priceCent': 550, 'available': 12},
            {'skuId': 'tea-m2', 'merchantId': 'm2', 'productId': 'p2', 'title': '无糖原叶萃取乌龙茶', 'specKey': '容量:500ml;包装:单瓶装;甜度:无糖', 'attributes': {'volume': '500ml', 'pack': '单瓶装', 'sugar': '无糖'}, 'description': '无糖茶饮', 'priceCent': 410, 'available': 8},
            {'skuId': 'tea-m3', 'merchantId': 'm3', 'productId': 'p3', 'title': '无糖原叶萃取乌龙茶', 'specKey': '容量:500ml;包装:单瓶装;甜度:无糖', 'attributes': {'volume': '500ml', 'pack': '单瓶装', 'sugar': '无糖'}, 'description': '无糖茶饮', 'priceCent': 480, 'available': 15},
        ]
        # 模拟受控或偏长 LLM 试图一口气推荐 3 个候选，神经符号求解器必须锁死为唯一最便宜现货单品（tea-m2）。
        monkeypatch.setattr(
            store.provider,
            'complete',
            lambda system, payload: {
                'answer': '已对比三家门店，推荐价格最低的门店单瓶装。',
                'recommendations': [{'skuId': c['skuId'], 'quantity': 1, 'reason': '备选'} for c in payload['candidates'][:3]],
            },
        )
        res = answer(
            store,
            '校内好几家店都有卖500ml单瓶装的无糖原叶萃取乌龙茶，帮我横向比个价，挑最便宜且有现货的那家。',
            [],
            offers,
            [],
        )
        assert res['mode'] == 'LLM'
        assert [(r['skuId'], r['quantity']) for r in res['recommendations']] == [('tea-m2', 1)]
    finally:
        store.close()


def test_reconcile_recommendations_respects_mode_cap_budget_and_stock():
    candidates = [
        {'skuId': 's1', 'specKey': '标准装', 'priceCent': 800, 'available': 5},
        {'skuId': 's2', 'specKey': '标准装', 'priceCent': 900, 'available': 5},
        {'skuId': 's3', 'specKey': '标准装', 'priceCent': 700, 'available': 5},
    ]
    single_model = PurchaseConstraintModel(purchase_mode='SINGLE', budget_cent=3000, budget_state='VALID', quantity=None, quantity_state='UNSPECIFIED')
    out_single = reconcile_recommendations(
        [{'skuId': 's1', 'quantity': 1}, {'skuId': 's2', 'quantity': 1}],
        candidates,
        model=single_model,
    )
    assert [r['skuId'] for r in out_single] == ['s1']

    bundle_model = PurchaseConstraintModel(
        purchase_mode='BUNDLE',
        budget_cent=1700,
        budget_state='VALID',
        quantity=None,
        quantity_state='UNSPECIFIED',
        required_groups=('吐司', '燕麦奶'),
    )
    out_bundle = reconcile_recommendations(
        [{'skuId': 's1', 'quantity': 1}, {'skuId': 's2', 'quantity': 1}, {'skuId': 's3', 'quantity': 1}],
        candidates,
        model=bundle_model,
    )
    assert [r['skuId'] for r in out_bundle] == ['s1', 's2']

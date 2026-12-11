"""确定性同店自提约束求解（same_store_only）回归测试。"""
from __future__ import annotations

from app.constraint_solver import (
    reconcile_recommendations,
    solve_bundle_branch_and_bound,
    solve_ranked_candidates,
)
from app.engine import answer
from app.reranker import LocalCrossFeatureReranker, RerankCandidate
from app.slot_tracker import parse_purchase_constraints
from app.retrieval import KnowledgeStore
from app.config import Settings


def _offer(sku: str, merchant: str, title: str, spec: str, price: int, available: int = 20):
    return {
        "skuId": sku,
        "productId": "prod-" + sku,
        "merchantId": merchant,
        "title": title,
        "specKey": spec,
        "description": title + " " + spec,
        "priceCent": price,
        "available": available,
    }


def test_same_store_bundle_solver_picks_single_merchant_over_cheaper_cross_store():
    # 跨店更便宜（m_b 泡面 6 元 + m_c 乌龙茶 5 元 = 11 元），但 m_a 单店同时有泡面 10 元 + 乌龙茶 8 元 = 18 元
    offers = [
        _offer("sku-noodle-a", "m_a", "日式豚骨泡面杯面", "大杯", 1000),
        _offer("sku-tea-a", "m_a", "无糖原叶乌龙茶", "500ml", 800),
        _offer("sku-noodle-b", "m_b", "日式豚骨泡面杯面", "大杯", 600),
        _offer("sku-tea-c", "m_c", "无糖原叶乌龙茶", "500ml", 500),
    ]
    texts = [o["title"] + " " + o["specKey"] for o in offers]
    reranker = LocalCrossFeatureReranker()

    # 1. 不限制同店 -> 跨店最优（m_b + m_c，合计 11 元）
    m_cross, _, _ = parse_purchase_constraints("预算25元以内，帮我配泡面和乌龙茶", [], offers)
    assert m_cross.same_store_only is False
    res_cross = solve_bundle_branch_and_bound(offers, texts, m_cross, reranker)
    assert res_cross.total_price_cent == 1100
    assert {next(o["merchantId"] for o in offers if o["skuId"] == r["skuId"]) for r in res_cross.recommendations} == {"m_b", "m_c"}

    # 2. 开启同店自提硬约束 -> 100% 锁定 m_a 单店解（合计 18 元，same_store_satisfied=True）
    m_same, _, _ = parse_purchase_constraints("预算25元以内，帮我配泡面和乌龙茶，要同一家校内自提点", [], offers)
    assert m_same.same_store_only is True
    res_same = solve_bundle_branch_and_bound(offers, texts, m_same, reranker)
    assert res_same.same_store_satisfied is True
    assert res_same.same_store_merchant_id == "m_a"
    assert res_same.total_price_cent == 1800
    assert {next(o["merchantId"] for o in offers if o["skuId"] == r["skuId"]) for r in res_same.recommendations} == {"m_a"}


def test_same_store_bundle_honestly_reports_unsatisfied_when_no_single_store_exists(tmp_path):
    # m_coffee 只有咖啡，m_fruit 只有水果杯 -> 客观上没有单店同时在售
    offers = [
        _offer("sku-coffee", "m_coffee", "生椰燕麦冰拿铁咖啡", "中杯", 1390),
        _offer("sku-fruit", "m_fruit", "当晨现切草莓水果杯", "标准杯", 1590),
    ]
    settings = Settings("test-key", str(tmp_path / "same_store.db"))
    store = KnowledgeStore(settings)
    res = answer(
        store,
        "预算40元以内，帮我配生椰拿铁咖啡和草莓水果杯，要同店自提",
        [],
        offers,
        [],
    )
    assert len(res["recommendations"]) == 2
    assert "暂无单家自提点同时售卖" in (res.get("warning") or "")


def test_same_store_followup_inherits_prior_combo_and_locks_single_store():
    offers = [
        _offer("sku-noodle-a", "m_a", "红烧泡面", "碗装", 900),
        _offer("sku-tea-a", "m_a", "无糖乌龙茶", "500ml", 600),
        _offer("sku-noodle-b", "m_b", "红烧泡面", "碗装", 700),
    ]
    history = [
        {"role": "user", "content": "预算25元以内，帮我搭配泡面和乌龙茶"},
        {"role": "assistant", "content": "为你推荐泡面和乌龙茶"},
    ]
    model, _, _ = parse_purchase_constraints(
        "结合上一轮需求，换成同一家校内自提点的现货重新推荐",
        history,
        offers,
    )
    assert model.is_followup is True
    assert model.same_store_only is True
    assert model.budget_cent == 2500
    assert model.purchase_mode == "BUNDLE"
    assert len(model.required_groups) == 2

    texts = [o["title"] + " " + o["specKey"] for o in offers]
    res = solve_bundle_branch_and_bound(offers, texts, model, LocalCrossFeatureReranker())
    assert res.same_store_satisfied is True
    assert res.same_store_merchant_id == "m_a"
    assert {next(o["merchantId"] for o in offers if o["skuId"] == r["skuId"]) for r in res.recommendations} == {"m_a"}


def test_reconcile_recommendations_blocks_cross_store_llm_hallucination():
    offers = [
        _offer("sku-1", "m_a", "泡面", "碗装", 800),
        _offer("sku-2", "m_b", "乌龙茶", "500ml", 600),
    ]
    model, _, _ = parse_purchase_constraints("预算20元以内同店自提推荐泡面和乌龙茶", [], offers)
    reconciled = reconcile_recommendations(
        [{"skuId": "sku-1", "quantity": 1}, {"skuId": "sku-2", "quantity": 1}],
        offers,
        model=model,
        locked_merchant_id="m_a",
    )
    assert [r["skuId"] for r in reconciled] == ["sku-1"]

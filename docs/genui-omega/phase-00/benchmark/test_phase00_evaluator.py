"""Phase 00.1 评测器负向与边界回归测试（P1-01 + P1-02）。

证明所有非法商品、下架、禁用 SKU、错误价格/库存、超库存数量、跨店违约、属性违约与换款失败
都能被评测系统确定性识别并判定任务失败，绝不放过任何伪成功样本。
"""
from __future__ import annotations

import sys
from pathlib import Path

BENCH_DIR = Path(__file__).resolve().parent
if str(BENCH_DIR) not in sys.path:
    sys.path.insert(0, str(BENCH_DIR))

from phase00_evaluator import evaluate_task, verify_authoritative_facts  # noqa: E402


def _sample_catalog() -> dict[str, dict]:
    return {
        "sku-tea": {
            "skuId": "sku-tea",
            "productId": "p-tea",
            "merchantId": "m-east",
            "merchantName": "学一校园优选店",
            "storeName": "学一食堂东侧自提店",
            "merchantStatus": "ACTIVE",
            "title": "无糖原叶乌龙茶",
            "description": "0糖0脂冷泡茶",
            "categoryCode": "drink",
            "specKey": "500ml",
            "priceCent": 600,
            "skuStatus": "ACTIVE",
            "productStatus": "PUBLISHED",
            "available": 10,
        },
        "sku-bar": {
            "skuId": "sku-bar",
            "productId": "p-bar",
            "merchantId": "m-east",
            "merchantName": "学一校园优选店",
            "storeName": "学一食堂东侧自提店",
            "merchantStatus": "ACTIVE",
            "title": "高蛋白黑巧燕麦能量棒零食",
            "description": "抗饿零食",
            "categoryCode": "food",
            "specKey": "4支装",
            "priceCent": 1190,
            "skuStatus": "ACTIVE",
            "productStatus": "PUBLISHED",
            "available": 5,
        },
        "sku-milk-west": {
            "skuId": "sku-milk-west",
            "productId": "p-milk",
            "merchantId": "m-west",
            "merchantName": "北苑宿舍24h便利仓",
            "storeName": "北苑4号楼生活自提站",
            "merchantStatus": "ACTIVE",
            "title": "高钙低脂晚安纯牛奶整箱",
            "description": "乳制品纯牛奶",
            "categoryCode": "drink",
            "specKey": "6盒装",
            "priceCent": 2280,
            "skuStatus": "ACTIVE",
            "productStatus": "PUBLISHED",
            "available": 8,
        },
        "sku-off-shelf": {
            "skuId": "sku-off-shelf",
            "productId": "p-old",
            "merchantId": "m-east",
            "merchantName": "学一校园优选店",
            "merchantStatus": "ACTIVE",
            "title": "已下架乌龙茶",
            "specKey": "500ml",
            "priceCent": 500,
            "skuStatus": "ACTIVE",
            "productStatus": "OFF_SHELF",
            "available": 10,
        },
        "sku-disabled": {
            "skuId": "sku-disabled",
            "productId": "p-tea",
            "merchantId": "m-east",
            "merchantName": "学一校园优选店",
            "merchantStatus": "ACTIVE",
            "title": "无糖原叶乌龙茶",
            "specKey": "禁用规格",
            "priceCent": 500,
            "skuStatus": "DISABLED",
            "productStatus": "PUBLISHED",
            "available": 10,
        },
        "sku-closed-merchant": {
            "skuId": "sku-closed-merchant",
            "productId": "p-closed",
            "merchantId": "m-closed",
            "merchantName": "停业门店",
            "merchantStatus": "SUSPENDED",
            "title": "停业店乌龙茶",
            "specKey": "500ml",
            "priceCent": 500,
            "skuStatus": "ACTIVE",
            "productStatus": "PUBLISHED",
            "available": 10,
        },
    }


def _good_completed() -> dict:
    return {
        "answer": "推荐学一食堂的无糖原叶乌龙茶和燕麦能量棒。",
        "mode": "LLM",
        "proposal": {
            "id": "prop-1",
            "items": [
                {"skuId": "sku-tea", "merchantId": "m-east", "title": "无糖原叶乌龙茶", "priceCent": 600, "quantity": 1, "available": 10},
                {"skuId": "sku-bar", "merchantId": "m-east", "title": "高蛋白黑巧燕麦能量棒零食", "priceCent": 1190, "quantity": 1, "available": 5},
            ],
        },
        "blocks": [
            {
                "id": "b1",
                "kind": "ui",
                "component": "proposal_cards",
                "props": {
                    "totalCent": 1790,
                    "items": [
                        {"skuId": "sku-tea", "merchantId": "m-east", "priceCent": 600, "quantity": 1, "available": 10},
                        {"skuId": "sku-bar", "merchantId": "m-east", "priceCent": 1190, "quantity": 1, "available": 5},
                    ],
                },
            },
            {
                "id": "b2",
                "kind": "ui",
                "component": "budget_meter",
                "props": {
                    "selectedCent": 1790,
                    "items": [
                        # budget_meter intentionally has NO available field per GenUiBlockHydrator.toBudgetBreakdown
                        {"skuId": "sku-tea", "priceCent": 600, "quantity": 1, "subtotalCent": 600},
                        {"skuId": "sku-bar", "priceCent": 1190, "quantity": 1, "subtotalCent": 1190},
                    ],
                },
            },
            {"id": "b3", "kind": "ui", "component": "clarify_selector", "props": {"groups": []}},
        ],
    }


def _ok_turn_record() -> dict:
    return {
        "terminalEvent": "completed",
        "mode": "LLM",
        "diagnostics": {"answerSource": "REAL_LLM", "primaryLlmCalls": 1, "llmCalls": 1, "genUiParseStatus": "OK"},
    }


def test_valid_payload_and_budget_meter_without_available_pass():
    cat = _sample_catalog()
    res = verify_authoritative_facts(_good_completed(), cat)
    assert res["authoritativeOk"] is True
    assert res["checkedSkus"] == res["validSkus"] == res["tradableSkus"] == 6
    assert "clarify_selector" in res["skippedNonProductComponents"]
    assert res["violations"] == []


def test_negative_nonexistent_sku_fails_task():
    cat = _sample_catalog()
    bad = _good_completed()
    bad["proposal"]["items"][0]["skuId"] = "sku-does-not-exist"
    res = verify_authoritative_facts(bad, cat)
    assert res["authoritativeOk"] is False
    assert res["validSkus"] < res["checkedSkus"]
    assert any("SKU_NOT_FOUND" in v for v in res["violations"])

    task = {"id": "NEG1", "expectLlm": True, "turns": [{"question": "q"}], "businessAssertions": {"expectProposal": True}}
    ev = evaluate_task(task, [bad], [_ok_turn_record()], cat)
    assert ev["authoritativeOk"] is False
    assert ev["endToEndOk"] is False


def test_negative_off_shelf_disabled_and_suspended_merchant_fail():
    cat = _sample_catalog()
    for bad_sku, expected_tag in (
        ("sku-off-shelf", "PRODUCT_STATUS:OFF_SHELF"),
        ("sku-disabled", "SKU_STATUS:DISABLED"),
        ("sku-closed-merchant", "MERCHANT_STATUS:SUSPENDED"),
    ):
        payload = {
            "answer": "test",
            "mode": "LLM",
            "proposal": {"items": [{"skuId": bad_sku, "priceCent": 500, "quantity": 1, "available": 10}]},
            "blocks": [],
        }
        res = verify_authoritative_facts(payload, cat)
        assert res["validSkus"] == 1  # exists in catalog
        assert res["tradableSkus"] == 0  # NOT tradable!
        assert res["authoritativeOk"] is False
        assert any(expected_tag in v for v in res["violations"])


def test_negative_wrong_price_wrong_stock_missing_available_and_over_stock_qty():
    cat = _sample_catalog()

    # 1. Wrong price in compare_matrix & invalid lowestPriceSkuId
    bad_price = {
        "answer": "test",
        "blocks": [
            {
                "id": "cm",
                "kind": "ui",
                "component": "compare_matrix",
                "props": {
                    "lowestPriceSkuId": "sku-bar",  # wrong: sku-tea (600) < sku-bar (1190)
                    "items": [
                        {"skuId": "sku-tea", "priceCent": 599, "available": 10},
                        {"skuId": "sku-bar", "priceCent": 1190, "available": 5},
                    ],
                },
            }
        ],
    }
    r1 = verify_authoritative_facts(bad_price, cat)
    assert r1["priceMismatches"] == 1
    assert r1["aggregateMismatches"] == 1
    assert r1["authoritativeOk"] is False

    # 2. Wrong stock & missing available in proposal_cards
    bad_stock = _good_completed()
    bad_stock["blocks"][0]["props"]["items"][0]["available"] = 999
    del bad_stock["blocks"][0]["props"]["items"][1]["available"]
    r2 = verify_authoritative_facts(bad_stock, cat)
    assert r2["stockMismatches"] == 2
    assert r2["authoritativeOk"] is False

    # 3. Quantity exceeding stock
    bad_qty = _good_completed()
    bad_qty["proposal"]["items"][1]["quantity"] = 6  # available is 5!
    r3 = verify_authoritative_facts(bad_qty, cat)
    assert r3["quantityViolations"] == 1
    assert r3["authoritativeOk"] is False


def test_negative_same_store_forbidden_attribute_and_swap_violations():
    cat = _sample_catalog()

    # 1. Cross-store violation on sameStore task
    cross_store = {
        "answer": "ok",
        "mode": "LLM",
        "proposal": {
            "items": [
                {"skuId": "sku-tea", "merchantId": "m-east", "title": "无糖原叶乌龙茶", "priceCent": 600, "quantity": 1, "available": 10},
                {"skuId": "sku-milk-west", "merchantId": "m-west", "title": "高钙低脂晚安纯牛奶整箱", "priceCent": 2280, "quantity": 1, "available": 8},
            ]
        },
        "blocks": [],
    }
    task_ss = {
        "id": "NEG-SS",
        "expectLlm": True,
        "turns": [{"question": "同店自提"}],
        "businessAssertions": {
            "expectProposal": True,
            "sameStore": True,
            "forbiddenKeywords": ["纯牛奶"],
        },
    }
    ev_ss = evaluate_task(task_ss, [cross_store], [_ok_turn_record()], cat)
    assert ev_ss["authoritativeOk"] is True
    assert ev_ss["businessOk"] is False
    assert ev_ss["endToEndOk"] is False
    assert any("SAME_STORE_VIOLATION" in f for f in ev_ss["businessFailures"])
    assert any("FORBIDDEN_ITEM_INCLUDED" in f for f in ev_ss["businessFailures"])
    assert ev_ss["failureCategory"] == "BUSINESS_CONSTRAINT_UNMET"

    # 2. Swap failure (old item not removed, new item missing)
    task_swap = {
        "id": "NEG-SWAP",
        "expectLlm": True,
        "turns": [{"question": "t1"}, {"question": "t2"}],
        "businessAssertions": {
            "expectProposal": True,
            "swapCheck": {
                "keepKeywords": ["能量棒"],
                "removeKeywords": ["乌龙茶"],
                "addKeywords": ["茉莉"],
                "swapMustChangeSku": True,
            },
        },
    }
    ev_sw = evaluate_task(task_swap, [_good_completed(), _good_completed()], [_ok_turn_record(), _ok_turn_record()], cat)
    assert ev_sw["businessOk"] is False
    assert any("SWAP_OLD_ITEM_NOT_REMOVED" in f for f in ev_sw["businessFailures"])
    assert any("SWAP_NEW_ITEM_MISSING" in f for f in ev_sw["businessFailures"])
    assert any("SWAP_NO_SKU_CHANGE" in f for f in ev_sw["businessFailures"])


def test_negative_unauthorized_internal_citation_and_unknown_component():
    cat = _sample_catalog()
    bad = _good_completed()
    bad["citations"] = [{"documentId": "doc-internal-secret", "title": "内部盘点"}]
    bad["blocks"].append({"id": "bx", "kind": "ui", "component": "evil_widget", "props": {}})
    res = verify_authoritative_facts(bad, cat, allowed_public_doc_ids={"doc-pub-1"})
    assert res["citationViolations"] == 1
    assert res["unknownComponentViolations"] == 1
    assert res["authoritativeOk"] is False

"""Agent v5 6-Tool Schema 严格参数校验单元测试。"""
from __future__ import annotations

import pytest

from app.tool_schemas import OPENAI_TOOL_DEFINITIONS, TOOL_MODEL_MAP, validate_tool_call_args


def test_tool_definitions_match_minimal_orthogonal_six():
    names = [item["function"]["name"] for item in OPENAI_TOOL_DEFINITIONS]
    assert names == [
        "search_catalog",
        "get_sku_details",
        "search_policy",
        "get_user_context",
        "simulate_cart_plan",
        "commit_recommendation_draft",
    ]
    assert set(names) == set(TOOL_MODEL_MAP)


def test_search_catalog_valid_and_rejects_extra_or_bad_enum():
    out = validate_tool_call_args(
        "search_catalog",
        {
            "query": "无糖乌龙茶",
            "categoryCode": "DRINK",
            "priceMaxCent": 1000,
            "attributes": {"sugarLevel": ["sugar_free"]},
            "sort": "price_asc",
            "limit": 6,
        },
    )
    assert out["categoryCode"] == "drink"
    assert out["limit"] == 6

    with pytest.raises(ValueError):
        validate_tool_call_args("search_catalog", {"query": "茶", "unknownField": 1})

    with pytest.raises(ValueError):
        validate_tool_call_args("search_catalog", {"query": "茶", "categoryCode": "cars"})

    with pytest.raises(ValueError):
        validate_tool_call_args("search_catalog", {"query": "茶", "attributes": {"sql_inject": ["1=1"]}})


def test_commit_recommendation_draft_bounds_and_unknown_tool():
    out = validate_tool_call_args(
        "commit_recommendation_draft",
        {
            "planTitle": "东区20元无糖夜宵方案",
            "items": [{"skuId": "sku-1", "quantity": 2, "badge": "0糖首选", "reason": "东区现货，清爽解腻"}],
            "budgetCent": 2000,
            "renderMode": "intelligent_ui",
        },
    )
    assert out["renderMode"] == "intelligent_ui"
    assert out["items"][0]["quantity"] == 2

    with pytest.raises(ValueError):
        validate_tool_call_args(
            "commit_recommendation_draft",
            {
                "planTitle": "超量测试",
                "items": [{"skuId": "sku-1", "quantity": 100, "reason": "超上限"}],
            },
        )

    with pytest.raises(ValueError):
        validate_tool_call_args("create_order", {"skuId": "sku-1"})

"""Unit tests for single-engine OpenUI Lang (`openui-lang-v1`) prompt contract,
strict structured attributes authority mapping, and streaming splitter."""
from __future__ import annotations

from app.intelligent_ui import (
    OPENUI_LANG_EXEMPLAR_BUDGET,
    OPENUI_LANG_EXEMPLAR_COMPARE,
    OPENUI_LANG_EXEMPLAR_GROUP,
    SingleStreamInterleavedSplitter,
    build_authority_from_locked_draft,
    build_openui_lang_single_stream_prompt,
    has_valid_openui_root,
    is_intelligent_ui_enabled,
    is_openui_lang_enabled,
    select_layout_archetype_guidance,
)


def test_openui_lang_is_sole_engine_without_iui_engine_env(monkeypatch):
    monkeypatch.delenv("IUI_ENGINE", raising=False)
    monkeypatch.setenv("INTELLIGENT_UI_ENABLED", "true")
    assert is_intelligent_ui_enabled() is True
    assert is_openui_lang_enabled() is True

    monkeypatch.setenv("INTELLIGENT_UI_ENABLED", "false")
    assert is_intelligent_ui_enabled() is False
    assert is_openui_lang_enabled() is False


def test_has_valid_openui_root_accepts_col_card_stack_defensively():
    assert has_valid_openui_root("root = Col([mainCard], 12)\nmainCard = Card([])") is True
    assert has_valid_openui_root("  root = Card([hdr], 16)") is True
    assert has_valid_openui_root("root = Stack([mainCard], \"column\")") is True
    assert has_valid_openui_root("") is False
    assert has_valid_openui_root("plain markdown without root statement") is False
    assert has_valid_openui_root("root = HtmlView(\"<b>bad</b>\")") is False


def test_build_authority_strict_structured_attributes_no_regex_guessing():
    draft = {
        "draftId": "d-1",
        "draftHash": "h-1",
        "items": [
            {"skuId": "s-sf", "priceCent": 450, "available": 5, "attributes": {"sugarLevel": "sugar_free", "caffeine": "none"}},
            {"skuId": "s-ls", "priceCent": 500, "available": 5, "attributes": {"sugarLevel": "low_sugar", "caffeine": "low"}},
            {"skuId": "s-rg", "priceCent": 600, "available": 5, "attributes": {"sugarLevel": "regular", "caffeine": "high"}},
            {"skuId": "s-empty", "priceCent": 700, "available": 5, "attributes": {"sugarLevel": "", "caffeine": ""}},
        ],
    }
    by_sku = build_authority_from_locked_draft(draft)["itemsBySku"]
    assert (by_sku["s-sf"]["sugarLabel"], by_sku["s-sf"]["sugarScore"]) == ("无糖", 0)
    assert (by_sku["s-sf"]["caffeineLabel"], by_sku["s-sf"]["caffeineScore"]) == ("无咖啡因", 0)
    assert (by_sku["s-ls"]["sugarLabel"], by_sku["s-ls"]["sugarScore"]) == ("低糖", 25)
    assert (by_sku["s-ls"]["caffeineLabel"], by_sku["s-ls"]["caffeineScore"]) == ("低咖啡因", 25)
    assert (by_sku["s-rg"]["sugarLabel"], by_sku["s-rg"]["sugarScore"]) == ("常规", 50)
    assert (by_sku["s-rg"]["caffeineLabel"], by_sku["s-rg"]["caffeineScore"]) == ("高咖啡因", 85)
    assert (by_sku["s-empty"]["sugarLabel"], by_sku["s-empty"]["sugarScore"]) == ("", 0)
    assert (by_sku["s-empty"]["caffeineLabel"], by_sku["s-empty"]["caffeineScore"]) == ("", 0)

    # ZERO regex guessing from title or specKey when structured attributes are absent
    unstructured = build_authority_from_locked_draft(
        {
            "draftId": "d-2",
            "draftHash": "h-2",
            "items": [
                {"skuId": "oolong", "title": "无糖原叶乌龙茶", "specKey": "500ml 单瓶", "priceCent": 600, "available": 10, "attributes": {}},
                {"skuId": "americano", "title": "12h低温冰萃美式黑咖啡", "specKey": "330ml 冰萃瓶", "priceCent": 1290, "available": 10},
                {"skuId": "latte", "title": "生椰燕麦冰拿铁", "specKey": "中杯 360ml", "priceCent": 1390, "available": 10, "attributes": {}},
            ],
        }
    )["itemsBySku"]
    for sku in ("oolong", "americano", "latte"):
        assert unstructured[sku]["sugarLabel"] == ""
        assert unstructured[sku]["sugarScore"] == 0
        assert unstructured[sku]["caffeineLabel"] == ""
        assert unstructured[sku]["caffeineScore"] == 0


def test_single_stream_interleaved_splitter_zero_buffer_on_comparison_symbols_and_ratios():
    splitter = SingleStreamInterleavedSplitter()

    # 1. Zero line-buffering and zero false UI trigger on `<`, `>`, and `:` without newline
    noisy_chunks = [
        "已锁定清爽茶饮方案：",
        "价钱<15元，",
        "甜度 < 30，",
        "性价比 A > B，",
        "茶水比例 1:2",
    ]
    for piece in noisy_chunks:
        out = splitter.feed(piece)
        assert out == [("lead_md", piece)], f"expected immediate 0-buffer lead_md for {piece!r}, got {out!r}"
        assert splitter.phase == "lead"

    assert splitter.feed("\n") == [("lead_md", "\n")]
    assert splitter.feed("<15元预算内共2款现货") == [("lead_md", "<15元预算内共2款现货")]
    assert splitter.phase == "lead"

    # 2. Partial line-start prefix `\n:` -> `::` -> `iui\n` opens UI mode cleanly and strips :::iui / :::end
    assert splitter.feed("\n") == [("lead_md", "\n")]
    assert splitter.feed(":") == []
    assert splitter.feed("::i") == []
    assert splitter.feed("ui\n") == []
    assert splitter.phase == "ui"

    ui_lines = [
        "root = Col([mainCard], 12)\n",
        "$budget = 15\n",
        "$q1 = 1\n",
        "total = @Mul(4.5, $q1)\n",
        'mainCard = Card([CampusBudgetSummary($budget, total), CampusProductRow("sku-1", "乌龙茶", "500ml", 4.5, 10, $q1)], 16, 12)\n',
    ]
    emitted_ui: list[str] = []
    for line in ui_lines:
        evs = splitter.feed(line)
        emitted_ui.extend(t for k, t in evs if k == "ui_chunk")

    end_evs = splitter.feed(":::end\n")
    assert ("ui_end", "") in end_evs
    assert splitter.phase == "tail"

    # 3. Tail prose streams immediately with 0 buffering even with `<`, `>`, `:`
    tail_chunk = "首选 [#1] 乌龙茶（价钱<15元，甜度 < 30，A > B，比例 1:2）。"
    assert splitter.feed(tail_chunk) == [("tail_md", tail_chunk)]
    assert splitter.finalize() == []

    joined_ui = "".join(emitted_ui)
    assert ":::iui" not in joined_ui
    assert ":::end" not in joined_ui
    assert has_valid_openui_root(joined_ui)


def test_single_stream_interleaved_splitter_char_by_char():
    sample = (
        "开场：价钱<15元，甜度 < 30，A > B，比例 1:2。\n"
        ":::iui\n"
        "root = Col([c], 12)\n"
        "$q1 = 1\n"
        'c = Card([CampusProductRow("sku-1", "乌龙茶", "500ml", 4.5, 10, $q1)], 16, 12)\n'
        ":::end\n"
        "收尾：[#1] 合计 ¥4.50（价钱<15）。"
    )
    s1 = SingleStreamInterleavedSplitter()
    evs1: list[tuple[str, str]] = []
    for ch in sample:
        evs1.extend(s1.feed(ch))
    evs1.extend(s1.finalize())
    lead1 = "".join(t for k, t in evs1 if k == "lead_md")
    ui1 = "".join(t for k, t in evs1 if k == "ui_chunk")
    tail1 = "".join(t for k, t in evs1 if k == "tail_md")
    assert lead1 == "开场：价钱<15元，甜度 < 30，A > B，比例 1:2。\n"
    assert ":::iui" not in ui1 and ":::end" not in ui1
    assert has_valid_openui_root(ui1)
    assert tail1 == "收尾：[#1] 合计 ¥4.50（价钱<15）。"


def test_openui_lang_single_stream_prompt_and_splitter():
    draft = {
        "draftId": "d-openui",
        "planTitle": "30元夜宵搭配",
        "totalCent": 2590,
        "totalYuan": "¥25.90",
        "budgetCent": 3000,
        "items": [
            {
                "slot": 1,
                "skuId": "sku-1",
                "title": "日式浓汤豚骨叉烧泡面杯面",
                "specKey": "双杯组合",
                "priceCent": 1390,
                "quantity": 1,
                "available": 60,
                "merchantName": "北苑4号楼生活自提站",
            },
            {
                "slot": 2,
                "skuId": "sku-2",
                "title": "无糖原叶乌龙茶",
                "specKey": "1.5L 宿舍分享瓶",
                "priceCent": 1200,
                "quantity": 1,
                "available": 49,
                "merchantName": "学一食堂东侧自提店",
                "attributes": {"sugarLevel": "sugar_free", "caffeine": "low"},
            },
        ],
    }
    auth = build_authority_from_locked_draft(draft)
    prompt = build_openui_lang_single_stream_prompt("我有30元预算买泡面和无糖乌龙茶", draft, auth)
    assert "root = Col([" in prompt
    assert "CampusBudgetSummary(" in prompt
    assert "CampusProductRow(" in prompt
    assert "CampusBudgetSlider(" in prompt
    assert "SegmentedControl(" in prompt
    assert "Table(" in prompt and "Chart(" in prompt
    assert "HtmlView" in prompt and "YouTube" in prompt
    assert "@Sum" in prompt and "@Round" in prompt and "@Yuan(" in prompt
    assert "sku-1" in prompt and "sku-2" in prompt
    assert "确认后仅加入购物车，不会自动下单或付款。" not in prompt

    cmp_prompt = build_openui_lang_single_stream_prompt(
        "对比几款无糖饮料的咖啡因和性价比",
        {**draft, "budgetCent": 0},
        build_authority_from_locked_draft({**draft, "budgetCent": 0}),
    )
    assert "Chart(" in cmp_prompt and "Table(" in cmp_prompt

    grp_prompt = build_openui_lang_single_stream_prompt("我们宿舍4个人买夜宵怎么分摊", draft, auth)
    assert "$people" in grp_prompt and "@Div(" in grp_prompt

    # All 3 exemplars use root = Col([...]) and have zero mechanical disclaimer boilerplate
    for exemplar in (OPENUI_LANG_EXEMPLAR_BUDGET, OPENUI_LANG_EXEMPLAR_COMPARE, OPENUI_LANG_EXEMPLAR_GROUP):
        splitter = SingleStreamInterleavedSplitter()
        events = splitter.feed(exemplar)
        events.extend(splitter.finalize())
        ui_chunks = [p for k, p in events if k == "ui_chunk"]
        assert len(ui_chunks) >= 5, "OpenUI Lang should stream line-by-line"
        assert has_valid_openui_root(splitter.ui_source)
        assert splitter.ui_source.lstrip().startswith("root = Col(")
        assert "确认后仅加入购物车" not in splitter.tail_source


def test_select_layout_archetype_guidance_routes_four_archetypes():
    assert select_layout_archetype_guidance("用柱状图对比几款饮料的单价", item_count=4)["archetype"] == "chart_focus_canvas"
    assert select_layout_archetype_guidance("对比两款无糖茶哪个更划算", item_count=2)["archetype"] == "side_by_side_editorial"
    assert select_layout_archetype_guidance("推荐一款好喝的乌龙茶", item_count=1)["archetype"] == "inline_prose_calc"
    assert select_layout_archetype_guidance("宿舍 6 人 120 元看球买零食饮料，做个预算滑块", item_count=6)["archetype"] == "budget_workbench_card"


def test_knowledge_store_instantiates_dedicated_iui_provider_when_configured():
    from app.config import Settings
    from app.retrieval import KnowledgeStore

    settings = Settings(
        api_key="test-iui-provider-key-0123456789",
        llm_url="https://api.deepseek.com/v1",
        llm_key="sk-primary-dummy",
        llm_model="deepseek-chat",
        iui_llm_provider="openai",
        iui_llm_url="https://api.openai.com/v1",
        iui_llm_key="sk-openai-dummy",
        iui_llm_model="gpt-5.6-sol",
    )
    store = KnowledgeStore(settings)
    try:
        assert store.iui_provider is not None
        assert store.iui_provider is not store.provider
        assert store.iui_provider.settings.llm_url == "https://api.openai.com/v1"
        assert store.iui_provider.settings.llm_model == "gpt-5.6-sol"
        assert store.provider.settings.llm_url == "https://api.deepseek.com/v1"
    finally:
        store.close()

"""Unit tests for single-engine OpenUI Lang (`openui-lang-v1`) prompt contract,
strict structured attributes authority mapping, and streaming splitter."""
from __future__ import annotations

from app.intelligent_ui import (
    OPENUI_LANG_EXEMPLAR_BUDGET,
    OPENUI_LANG_EXEMPLAR_COMPARE,
    OPENUI_LANG_EXEMPLAR_GROUP,
    OPENUI_LANG_EXEMPLAR_STUDY_CAFFEINE,
    SingleStreamInterleavedSplitter,
    _select_openui_exemplar,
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

    # Real Java AgentToolGateway Map<String, String> flat comma-separated `tags` wire contract
    java_flat = build_authority_from_locked_draft(
        {
            "draftId": "d-java-flat",
            "draftHash": "h-java-flat",
            "items": [
                {
                    "skuId": "sku-java-1",
                    "title": "冰萃美式",
                    "priceCent": 1290,
                    "available": 18,
                    "attributes": {
                        "sugarLevel": "sugar_free",
                        "caffeine": "high",
                        "tags": "咖啡因185mg,22:00打烊,图书馆连廊",
                    },
                }
            ],
        }
    )["itemsBySku"]["sku-java-1"]
    assert java_flat["caffeineMg"] == 185
    assert java_flat["closingTime"] == "22:00"
    assert java_flat["pickupZone"] == "图书馆连廊"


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

    # All 4 exemplars use root = Col([...]) and have zero mechanical disclaimer boilerplate
    for exemplar in (
        OPENUI_LANG_EXEMPLAR_BUDGET,
        OPENUI_LANG_EXEMPLAR_COMPARE,
        OPENUI_LANG_EXEMPLAR_GROUP,
        OPENUI_LANG_EXEMPLAR_STUDY_CAFFEINE,
    ):
        splitter = SingleStreamInterleavedSplitter()
        events = splitter.feed(exemplar)
        events.extend(splitter.finalize())
        ui_chunks = [p for k, p in events if k == "ui_chunk"]
        assert len(ui_chunks) >= 5, "OpenUI Lang should stream line-by-line"
        assert has_valid_openui_root(splitter.ui_source)
        assert splitter.ui_source.lstrip().startswith("root = Col(")
        assert "确认后仅加入购物车" not in splitter.tail_source


def test_build_authority_extracts_operational_metadata_from_structured_tags_only():
    draft = {
        "draftId": "d-meta",
        "draftHash": "h-meta",
        "planTitle": "熬夜提神搭配",
        "budgetCent": 3000,
        "totalCent": 2490,
        "items": [
            {
                "slot": 1,
                "skuId": "sku-coffee",
                "categoryCode": "drink",
                "title": "12h冰萃美式黑咖啡",
                "priceCent": 1290,
                "available": 4,
                "quantity": 1,
                "merchantName": "图书馆南门咖啡自提点",
                "attributes": {
                    "sugarLevel": "sugar_free",
                    "caffeine": "high",
                    "tags": ["咖啡因185mg", "22:00打烊", "图书馆连廊"],
                },
            },
            {
                "slot": 2,
                "skuId": "sku-high-default",
                "categoryCode": "drink",
                "title": "冷萃拿铁",
                "priceCent": 1390,
                "available": 10,
                "quantity": 1,
                "attributes": {"caffeine": "high", "tags": ["9:30 打烊", "学一教学区"]},
            },
            {
                "slot": 3,
                "skuId": "sku-low-default",
                "categoryCode": "drink",
                "title": "无糖乌龙茶",
                "priceCent": 500,
                "available": 20,
                "quantity": 1,
                "attributes": {"caffeine": "low", "tags": ["学一食堂"]},
            },
            {
                "slot": 4,
                "skuId": "sku-none-with-mg-tag",
                "categoryCode": "drink",
                "title": "维C气泡水",
                "priceCent": 450,
                "available": 20,
                "quantity": 1,
                "attributes": {"caffeine": "none", "tags": ["维C 500mg", "22:30打烊", "学生活动中心"]},
            },
            {
                "slot": 5,
                "skuId": "sku-no-attrs-title-trap",
                "categoryCode": "drink",
                "title": "黑咖啡 220mg 23:00打烊 图书馆连廊",
                "priceCent": 990,
                "available": 15,
                "quantity": 1,
                "attributes": {},
            },
        ],
    }
    auth = build_authority_from_locked_draft(draft)
    by_sku = auth["itemsBySku"]

    assert by_sku["sku-coffee"]["caffeineMg"] == 185
    assert by_sku["sku-coffee"]["closingTime"] == "22:00"
    assert by_sku["sku-coffee"]["pickupZone"] == "图书馆连廊"

    assert by_sku["sku-high-default"]["caffeineMg"] == 140
    assert by_sku["sku-high-default"]["closingTime"] == "09:30"
    assert by_sku["sku-high-default"]["pickupZone"] == "学一教学区"

    assert by_sku["sku-low-default"]["caffeineMg"] == 35
    assert by_sku["sku-low-default"]["closingTime"] == ""
    assert by_sku["sku-low-default"]["pickupZone"] == "学一食堂"

    # caffeine == "none" MUST NEVER parse mg tags as caffeineMg
    assert by_sku["sku-none-with-mg-tag"]["caffeineMg"] == 0
    assert by_sku["sku-none-with-mg-tag"]["closingTime"] == "22:30"
    assert by_sku["sku-none-with-mg-tag"]["pickupZone"] == "学生活动中心"

    # NEVER guess caffeineMg/closingTime/pickupZone from product title
    assert by_sku["sku-no-attrs-title-trap"]["caffeineMg"] == 0
    assert by_sku["sku-no-attrs-title-trap"]["closingTime"] == ""
    assert by_sku["sku-no-attrs-title-trap"]["pickupZone"] == ""

    prompt = build_openui_lang_single_stream_prompt("期末熬夜复习推荐咖啡", draft, auth)
    assert '"caffeineMg":185' in prompt
    assert '"closingTime":"22:00"' in prompt
    assert '"pickupZone":"图书馆连廊"' in prompt


def test_iron_chart_ban_cross_category_and_small_sets_vs_same_category_3plus_and_explicit():
    cross_items = [
        {"skuId": "s1", "categoryCode": "noodle", "title": "泡面", "priceCent": 1390, "available": 10},
        {"skuId": "s2", "categoryCode": "drink", "title": "乌龙茶", "priceCent": 1200, "available": 10},
        {"skuId": "s3", "categoryCode": "snack", "title": "薯片", "priceCent": 800, "available": 10},
    ]
    two_same_items = [
        {"skuId": "d1", "categoryCode": "drink", "title": "乌龙茶", "priceCent": 1200, "available": 10},
        {"skuId": "d2", "categoryCode": "drink", "title": "绿茶", "priceCent": 550, "available": 10},
    ]
    three_same_items = [
        {"skuId": "d1", "categoryCode": "drink", "title": "乌龙茶", "priceCent": 1200, "available": 10},
        {"skuId": "d2", "categoryCode": "drink", "title": "绿茶", "priceCent": 550, "available": 10},
        {"skuId": "d3", "categoryCode": "drink", "title": "冰萃美式", "priceCent": 1290, "available": 10},
    ]

    # 1. Cross-category (even >=3 items) without explicit chart ask -> FORBID Chart
    route_cross = select_layout_archetype_guidance("帮我对比泡面、乌龙茶和薯片怎么选", item_count=3, items=cross_items)
    assert route_cross["archetype"] == "side_by_side_editorial"
    assert "严禁生成 `Chart`" in route_cross["guidance"]

    cross_draft = {"draftId": "dc", "planTitle": "夜宵组合", "budgetCent": 0, "totalCent": 3390, "items": cross_items}
    cross_prompt = build_openui_lang_single_stream_prompt(
        "对比泡面和乌龙茶和薯片哪个好",
        cross_draft,
        build_authority_from_locked_draft(cross_draft),
    )
    assert "本轮图表禁令" in cross_prompt
    assert 'unitChart = Chart("bar"' not in cross_prompt

    # 2. <=2 items even in same category without explicit chart ask -> FORBID Chart
    route_two = select_layout_archetype_guidance("对比这两款无糖茶哪个更划算", item_count=2, items=two_same_items)
    assert route_two["archetype"] == "side_by_side_editorial"
    assert "严禁生成 `Chart`" in route_two["guidance"]

    # 3. >=3 same-category items -> ALLOW Chart & route compare exemplar (3 drinks)
    route_three = select_layout_archetype_guidance("对比三款无糖茶哪个更划算", item_count=3, items=three_same_items)
    assert route_three["archetype"] == "side_by_side_editorial"
    assert "本轮严禁生成 `Chart`" not in route_three["guidance"]
    assert "≥3 款同品类商品" in route_three["guidance"]

    three_draft = {"draftId": "dt", "planTitle": "无糖饮品横评", "budgetCent": 0, "totalCent": 3040, "items": three_same_items}
    three_prompt = build_openui_lang_single_stream_prompt(
        "对比三款无糖茶哪个更划算",
        three_draft,
        build_authority_from_locked_draft(three_draft),
    )
    assert "本轮图表禁令" not in three_prompt
    assert 'unitChart = Chart("bar"' in three_prompt
    assert "$q3 = 0" in three_prompt

    # 4. Explicit chart ask overrides ban even for 2 cross-category items
    route_explicit = select_layout_archetype_guidance("用柱状图对比泡面和乌龙茶", item_count=2, items=cross_items[:2])
    assert route_explicit["archetype"] == "chart_focus_canvas"
    assert "Chart(...)" in route_explicit["guidance"]


def test_study_caffeine_exemplar_routing_microtools_and_zero_unused_vars():
    import re

    for q in ("期末熬夜买咖啡", "今晚刷题提神", "复习喝这个晚上睡得着吗", "这杯美式咖啡因高吗"):
        assert _select_openui_exemplar(q, budget_yuan=30) == OPENUI_LANG_EXEMPLAR_STUDY_CAFFEINE

    # STUDY_CAFFEINE uses new campus micro-tools, ZERO Chart, and streams cleanly
    splitter = SingleStreamInterleavedSplitter()
    events = splitter.feed(OPENUI_LANG_EXEMPLAR_STUDY_CAFFEINE)
    events.extend(splitter.finalize())
    ui_code = splitter.ui_source
    assert has_valid_openui_root(ui_code)
    assert "CampusCaffeineSandbox(" in ui_code
    assert "CampusPickupRouteBar(" in ui_code
    assert "CampusBudgetSummary(" in ui_code
    assert "CampusProductRow(" in ui_code
    assert "Chart(" not in ui_code

    # Prompt documents all 5 micro-tools and @ToAssistant
    draft = {
        "draftId": "d-micro",
        "planTitle": "熬夜复习",
        "budgetCent": 3000,
        "totalCent": 2490,
        "items": [
            {
                "slot": 1,
                "skuId": "sku-c1",
                "categoryCode": "drink",
                "title": "12h冰萃美式",
                "priceCent": 1290,
                "available": 4,
                "quantity": 1,
                "attributes": {"caffeine": "high", "tags": ["咖啡因185mg", "22:00打烊", "图书馆连廊"]},
            }
        ],
    }
    prompt = build_openui_lang_single_stream_prompt("期末熬夜复习推荐提神饮品", draft, build_authority_from_locked_draft(draft))
    for sig in (
        "CampusCaffeineSandbox(",
        "CampusPickupRouteBar(",
        "CampusBudgetSummary(",
        "CampusProductRow(",
        "CampusBudgetSlider(",
        "@ToAssistant(",
    ):
        assert sig in prompt

    # Static variable hygiene check across all 4 exemplars: zero unused identifiers, zero undeclared $vars
    for name, exemplar in (
        ("BUDGET", OPENUI_LANG_EXEMPLAR_BUDGET),
        ("COMPARE", OPENUI_LANG_EXEMPLAR_COMPARE),
        ("GROUP", OPENUI_LANG_EXEMPLAR_GROUP),
        ("STUDY_CAFFEINE", OPENUI_LANG_EXEMPLAR_STUDY_CAFFEINE),
    ):
        code = exemplar.split(":::iui\n", 1)[1].split("\n:::end", 1)[0]
        lines = [ln.strip() for ln in code.splitlines() if ln.strip()]
        declared_vars: set[str] = set()
        declared_ids: list[str] = []
        rhs_all: list[str] = []
        for ln in lines:
            lhs, rhs = ln.split("=", 1)
            lhs = lhs.strip()
            rhs_all.append(rhs)
            if lhs.startswith("$"):
                declared_vars.add(lhs)
            else:
                declared_ids.append(lhs)
        joined_rhs = "\n".join(rhs_all)
        used_vars = set(re.findall(r"\$[A-Za-z_][A-Za-z0-9_]*", joined_rhs))
        assert used_vars <= declared_vars, f"{name} has undeclared $vars: {used_vars - declared_vars}"
        assert declared_vars <= used_vars, f"{name} has unused $vars: {declared_vars - used_vars}"
        for ident in declared_ids:
            if ident == "root":
                continue
            assert re.search(rf"\b{re.escape(ident)}\b", joined_rhs), f"{name} has unused identifier: {ident}"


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


def test_resolve_reasoning_effort_and_settings_from_env(monkeypatch):
    from app.config import Settings, resolve_reasoning_effort

    # Frontier reasoning models default to "low" when no explicit effort configured
    for model in ("gpt-5", "gpt-5.6-sol", "openai/gpt-5-mini", "o1", "o3-mini", "o4-mini", "gemini-2.5-pro", "gemini-3-flash", "gemini-4-pro"):
        assert resolve_reasoning_effort(model, "") == "low", f"expected 'low' for {model}"

    # Non-reasoning models default to None
    for model in ("deepseek-chat", "gpt-4.1", "gpt-4o", "qwen2.5-72b", ""):
        assert resolve_reasoning_effort(model, "") is None, f"expected None for {model}"

    # Explicit overrides take precedence; "none" explicitly disables reasoning_effort
    assert resolve_reasoning_effort("gpt-5.6-sol", "none") is None
    assert resolve_reasoning_effort("gpt-5.6-sol", "medium") == "medium"
    assert resolve_reasoning_effort("deepseek-chat", "minimal") == "minimal"

    monkeypatch.setenv("AI_SERVICE_KEY", "test-wave3-service-key-0123456789")
    monkeypatch.setenv("LLM_REASONING_EFFORT", "LOW")
    monkeypatch.setenv("AGENT_SINGLE_PASS_FAST_LOCK", "false")
    s1 = Settings.from_env()
    assert s1.llm_reasoning_effort == "low"
    assert s1.agent_single_pass_fast_lock_enabled is False

    monkeypatch.setenv("LLM_REASONING_EFFORT", "invalid-effort")
    monkeypatch.delenv("AGENT_SINGLE_PASS_FAST_LOCK", raising=False)
    s2 = Settings.from_env()
    assert s2.llm_reasoning_effort == ""
    assert s2.agent_single_pass_fast_lock_enabled is True


def test_open_agent_chat_stream_retries_without_reasoning_effort_on_http_400():
    import httpx
    from app.provider_http import open_agent_chat_stream_with_usage_fallback

    sent_bodies: list[dict] = []

    class DummyStreamCM:
        def __init__(self, body: dict):
            self.body = body

        def __enter__(self):
            return self

        def __exit__(self, *_args):
            return False

    def fake_open_stream(http_client_fn, *, json_body, **kwargs):
        sent_bodies.append(dict(json_body))
        if "reasoning_effort" in json_body:
            req = httpx.Request("POST", "https://api.example.com/v1/chat/completions")
            resp = httpx.Response(400, request=req, text='{"error":"unsupported parameter: reasoning_effort"}')
            raise httpx.HTTPStatusError("400 Bad Request", request=req, response=resp)
        return DummyStreamCM(json_body)

    cm, entered = open_agent_chat_stream_with_usage_fallback(
        http_client_fn=lambda _rem: None,
        is_real_client_fn=lambda _c: False,
        url="https://api.example.com/v1/chat/completions",
        headers={"Authorization": "Bearer test"},
        model="gpt-5-compat",
        messages=[{"role": "user", "content": "hi"}],
        tools=None,
        tool_choice=None,
        want_usage=True,
        deadline=10_000.0,
        max_retries=0,
        base_delay=0.0,
        max_delay=0.0,
        max_response_bytes=1024 * 1024,
        clock=lambda: 1.0,
        sleeper=lambda _s: None,
        on_attempt=lambda: None,
        open_stream_fn=fake_open_stream,
        reasoning_effort="low",
    )
    assert cm is entered
    assert len(sent_bodies) == 2
    assert sent_bodies[0].get("reasoning_effort") == "low"
    assert sent_bodies[0].get("stream_options") == {"include_usage": True}
    assert "reasoning_effort" not in sent_bodies[1]
    assert sent_bodies[1].get("stream_options") == {"include_usage": True}


def test_parse_fast_lock_directive_and_enforce_authoritative_campus_rows():
    from app.intelligent_ui import (
        enforce_authoritative_campus_rows,
        parse_fast_lock_directive,
    )
    from app.tool_schemas import validate_tool_call_args

    parsed = parse_fast_lock_directive("# @lock sku-1:2,sku-2:1 | budgetCent=3000 | title=30元夜宵搭配")
    assert parsed is not None
    assert parsed["planTitle"] == "30元夜宵搭配"
    assert parsed["budgetCent"] == 3000
    assert parsed["renderMode"] == "intelligent_ui"
    assert [(it["skuId"], it["quantity"]) for it in parsed["items"]] == [("sku-1", 2), ("sku-2", 1)]
    validated = validate_tool_call_args("commit_recommendation_draft", parsed)
    assert validated["budgetCent"] == 3000

    parsed_no_budget = parse_fast_lock_directive("  # @lock sku-a:1, sku-b | title=两款无糖茶对比  ")
    assert parsed_no_budget is not None
    assert parsed_no_budget["planTitle"] == "两款无糖茶对比"
    assert "budgetCent" not in parsed_no_budget
    assert [(it["skuId"], it["quantity"]) for it in parsed_no_budget["items"]] == [("sku-a", 1), ("sku-b", 1)]
    assert validate_tool_call_args("commit_recommendation_draft", parsed_no_budget)["renderMode"] == "intelligent_ui"
    assert parse_fast_lock_directive("# ordinary comment") is None
    assert parse_fast_lock_directive("# @lock sku-1:abc") is None

    authority = build_authority_from_locked_draft({
        "draftId": "d-auth",
        "draftHash": "h-auth",
        "budgetCent": 3000,
        "totalCent": 2590,
        "items": [
            {"slot": 1, "skuId": "sku-1", "title": "日式浓汤泡面", "priceCent": 1390, "available": 18, "quantity": 1},
            {"slot": 2, "skuId": "sku-2", "title": "无糖原叶乌龙茶", "priceCent": 1200, "available": 49, "quantity": 1},
        ],
    })

    # Hallucinated prices & stocks in both CampusProductRow and @Mul MUST compile to @AuthPrice/@AuthStock/@LineTotal
    wrong_row = 'item1 = CampusProductRow("sku-1", "日式浓汤泡面", "双杯, 浓汤", 9.9, 999, $q1, "/img/a.png")'
    fixed_row = enforce_authoritative_campus_rows(wrong_row, authority)
    assert fixed_row == 'item1 = CampusProductRow("sku-1", "日式浓汤泡面", "双杯, 浓汤", @AuthPrice("sku-1"), @AuthStock("sku-1"), $q1)'

    wrong_mul = "total = @Sum([@Mul(9.9, $q1), @Mul($q2, 99.5)])"
    fixed_mul = enforce_authoritative_campus_rows(wrong_mul, authority)
    assert fixed_mul == 'total = @Sum([@LineTotal("sku-1", $q1), @LineTotal("sku-2", $q2)])'


def test_verify_and_hotpatch_openui_program_repairs_positional_and_safety_defects():
    from app.intelligent_ui import verify_and_hotpatch_openui_program

    authority = build_authority_from_locked_draft({
        "draftId": "d-hp",
        "draftHash": "h-hp",
        "budgetCent": 3000,
        "totalCent": 2590,
        "items": [
            {"slot": 1, "skuId": "sku-1", "title": "泡面", "priceCent": 1390, "available": 15, "quantity": 1},
            {"slot": 2, "skuId": "sku-2", "title": "乌龙茶", "priceCent": 1200, "available": 42, "quantity": 1},
        ],
    })

    buggy_program = "\n".join([
        "root = Col([mainCard])",
        "# @lock sku-1:1,sku-2:1 | budgetCent=3000 | title=夜宵",
        "$budget = 30",
        "$q1 = 1",
        "$q2 = 1",
        "total = @Sum([@Mul(8.8, $q1), @Mul(7.7, $q2)])",
        'fmtLabel = Text(@FormatNumber(total, 2), "sm")',
        'badHtml = HtmlView("<script>alert(1)</script>")',
        'badYt = YouTube("dQw4w9WgXcQ")',
        'mainCard = Card([hdr, fmtLabel, badHtml, badYt, item1, item2, presets], 16, 12)',
        'hdr = Title("30元夜宵搭配", "md"',
        'item1 = CampusProductRow("sku-1", "泡面", "双杯", 8.8, 999, $q1)',
        'item2 = CampusProductRow("sku-2", "乌龙茶", "1.5L", 7.7, 888, $q2)',
        'presets = Row([Button("方案A", Action([@Set($q1, 1)]), "secondary", "sm"), Button("方案B", Action([@Set($q2, 1)]), "primary", "sm")], 2)',
    ])

    patched, hotpatched_lines = verify_and_hotpatch_openui_program(buggy_program, authority)
    assert len(hotpatched_lines) >= 8
    assert "Card([hdr, fmtLabel, badHtml, badYt, item1, item2, presets])" in patched
    assert ", 16, 12)" not in patched
    assert 'Button("方案A", Action([@Set($q1, 1)]), "outline", "primary", "sm")' in patched
    assert 'Button("方案B", Action([@Set($q2, 1)]), "solid", "primary", "sm")' in patched
    assert "@Format(total, 2)" in patched
    assert "@FormatNumber(" not in patched
    assert 'badHtml = Caption("")' in patched
    assert 'badYt = Caption("")' in patched
    assert "HtmlView(" not in patched and "YouTube(" not in patched
    assert 'hdr = Title("30元夜宵搭配", "md")' in patched
    assert '@LineTotal("sku-1", $q1)' in patched and '@LineTotal("sku-2", $q2)' in patched
    assert 'CampusProductRow("sku-1", "泡面", "双杯", @AuthPrice("sku-1"), @AuthStock("sku-1"), $q1)' in patched
    assert 'CampusProductRow("sku-2", "乌龙茶", "1.5L", @AuthPrice("sku-2"), @AuthStock("sku-2"), $q2)' in patched
    assert "8.8" not in patched and "7.7" not in patched and "999" not in patched and "888" not in patched

    # Clean program needs zero hotpatches
    patched_again, hotpatched_again = verify_and_hotpatch_openui_program(patched, authority)
    assert hotpatched_again == []
    assert patched_again == patched


def test_agent_turn_request_accepts_pre_verified_candidates_and_unifies_iui_provider(monkeypatch):
    from fastapi.testclient import TestClient
    from app import agent_loop
    from app.config import Settings
    from app.main import create_app

    settings = Settings(
        api_key="test-unified-iui-key-0123456789",
        llm_url="https://api.deepseek.com/v1",
        llm_key="sk-primary-dummy",
        llm_model="deepseek-chat",
        iui_llm_provider="openai",
        iui_llm_url="https://api.openai.com/v1",
        iui_llm_key="sk-openai-dummy",
        iui_llm_model="gpt-5.6-sol",
        redis_enabled=False,
    )
    app = create_app(settings)
    captured: dict = {}

    def fake_run_agent_turn(**kwargs):
        captured.update(kwargs)
        return agent_loop.AgentTurnResult(answer="ok", mode="AGENT_V5")

    monkeypatch.setattr(agent_loop, "run_agent_turn", fake_run_agent_turn)
    client = TestClient(app)
    resp = client.post(
        "/v1/agent/run",
        headers={"X-AI-Service-Key": settings.api_key},
        json={
            "question": "30元买夜宵泡面和无糖茶",
            "javaToolBaseUrl": "http://127.0.0.1:8080/internal/ai/tools",
            "capabilityToken": "cap-token-1234567890",
            "enableIntelligentUi": True,
            "preVerifiedCandidates": [
                {"skuId": "sku-1", "title": "泡面", "priceCent": 1390, "available": 10},
            ],
        },
    )
    assert resp.status_code == 200
    assert captured["provider"] is captured["iui_provider"]
    assert captured["provider"].settings.llm_model == "gpt-5.6-sol"
    assert captured["enable_single_pass_fast_lock"] is True
    assert len(captured["pre_verified_candidates"]) == 1
    assert captured["pre_verified_candidates"][0]["skuId"] == "sku-1"


def test_p0_1_exemplars_have_no_hardcoded_stock_or_compare_table_prices():
    import re

    for name, exemplar in (
        ("BUDGET", OPENUI_LANG_EXEMPLAR_BUDGET),
        ("COMPARE", OPENUI_LANG_EXEMPLAR_COMPARE),
        ("GROUP", OPENUI_LANG_EXEMPLAR_GROUP),
        ("STUDY_CAFFEINE", OPENUI_LANG_EXEMPLAR_STUDY_CAFFEINE),
    ):
        ui_block = exemplar.split(":::iui\n", 1)[1].split("\n:::end", 1)[0]
        assert not re.search(r"库存\s*\d+", ui_block), f"{name} exemplar must not hardcode stock counts"
    # COMPARE Table & Chart must use @AuthUnitPrice / @AuthPrice / @AuthUnitPriceLabel with zero literals
    cmp_chart_line = next(
        ln for ln in OPENUI_LANG_EXEMPLAR_COMPARE.splitlines() if ln.strip().startswith("unitChart = Chart(")
    )
    cmp_table_line = next(
        ln for ln in OPENUI_LANG_EXEMPLAR_COMPARE.splitlines() if ln.strip().startswith("cmpTable = Table(")
    )
    for forbidden in ("0.8", "1.1", "3.91", "¥0.80/100ml", "¥1.10/100ml", "¥3.91/100ml", "¥12.00", "¥5.50", "¥12.90"):
        assert forbidden not in cmp_chart_line
        assert forbidden not in cmp_table_line
    assert '@AuthUnitPrice("sku-2")' in cmp_chart_line
    assert '@Yuan(@AuthPrice("sku-2"))' in cmp_table_line
    assert '@AuthUnitPriceLabel("sku-2")' in cmp_table_line


def test_p0_1_enforce_authoritative_campus_rows_closes_all_six_bypasses():
    from app.intelligent_ui import enforce_authoritative_campus_rows, verify_and_hotpatch_openui_program

    authority = build_authority_from_locked_draft({
        "draftId": "d-adv",
        "draftHash": "h-adv",
        "budgetCent": 3000,
        "totalCent": 2590,
        "items": [
            {
                "slot": 1,
                "skuId": "sku-1",
                "title": "日式浓汤泡面",
                "priceCent": 1390,
                "available": 18,
                "quantity": 1,
            },
            {
                "slot": 2,
                "skuId": "sku-2",
                "title": "无糖原叶乌龙茶",
                "priceCent": 1200,
                "available": 49,
                "quantity": 1,
                "unitPriceLabel": "¥0.80/100ml",
            },
            {
                "slot": 3,
                "skuId": "sku-zero",
                "title": "异常零价商品",
                "priceCent": 0,
                "available": 5,
                "quantity": 1,
            },
        ],
    })
    # Explicitly drop priceCent from a missing-price entry to cover missing priceCent too
    authority["itemsBySku"]["sku-missing"] = {
        "slot": 4,
        "skuId": "sku-missing",
        "title": "缺失价格商品",
        "available": 5,
    }

    # Bypass 1: direct infix `<num> * $qN` and `$qN * <num>` -> canonical @LineTotal
    infix_prog = "\n".join([
        "sub1 = 9.9 * $q1",
        "sub2 = $q2 * 88.5",
        'r1 = CampusProductRow("sku-1", "日式浓汤泡面", "双杯", 13.9, 18, $q1)',
        'r2 = CampusProductRow("sku-2", "无糖原叶乌龙茶", "1.5L", 12.0, 49, $q2)',
    ])
    fixed_infix = enforce_authoritative_campus_rows(infix_prog, authority)
    assert 'sub1 = @LineTotal("sku-1", $q1)' in fixed_infix
    assert 'sub2 = @LineTotal("sku-2", $q2)' in fixed_infix
    assert 'CampusProductRow("sku-1", "日式浓汤泡面", "双杯", @AuthPrice("sku-1"), @AuthStock("sku-1"), $q1)' in fixed_infix
    assert 'CampusProductRow("sku-2", "无糖原叶乌龙茶", "1.5L", @AuthPrice("sku-2"), @AuthStock("sku-2"), $q2)' in fixed_infix
    assert "9.9" not in fixed_infix and "88.5" not in fixed_infix

    # Bypass 2: variable-held price `p1 = 9.9` with `@Mul(p1, $q1)` and `p2 * $q2` + multi-SKU reuse conflict
    var_prog = "\n".join([
        "p1 = 9.9",
        "p2 = 77.7",
        "pShared = 1.1",
        "sub1 = @Mul(p1, $q1)",
        "sub2 = p2 * $q2",
        "sub3 = $q2 * pShared",
        "sub4 = @Mul(pShared, $q1)",
        'r1 = CampusProductRow("sku-1", "日式浓汤泡面", "双杯", 13.9, 18, $q1)',
        'r2 = CampusProductRow("sku-2", "无糖原叶乌龙茶", "1.5L", 12.0, 49, $q2)',
    ])
    fixed_var = enforce_authoritative_campus_rows(var_prog, authority)
    assert 'p1 = @AuthPrice("sku-1")' in fixed_var
    assert 'p2 = @AuthPrice("sku-2")' in fixed_var
    assert 'sub1 = @LineTotal("sku-1", $q1)' in fixed_var
    assert 'sub2 = @LineTotal("sku-2", $q2)' in fixed_var
    assert 'sub3 = @LineTotal("sku-2", $q2)' in fixed_var
    assert 'sub4 = @LineTotal("sku-1", $q1)' in fixed_var
    assert "9.9" not in fixed_var and "77.7" not in fixed_var and "1.1" not in fixed_var

    # Bypass 3: Table / TextContent / Callout / subtitle unverified ¥99.00 & 库存 999
    text_prog = "\n".join([
        'r1 = CampusProductRow("sku-1", "日式浓汤泡面", "双杯 · ¥99.00 · 库存 999", 13.9, 18, $q1)',
        'r2 = CampusProductRow("sku-2", "无糖原叶乌龙茶", "1.5L · ¥0.80/100ml · 库存 888", 12.0, 49, $q2)',
        'tbl = Table(["商品", "单价", "折合", "库存"], [["无糖原叶乌龙茶", "¥99.00", "¥0.80/100ml", "库存 999"], ["未知单品", "¥77.00", "¥9.90/100ml", "库存 555"], ["合计", "¥25.90", "-", "-"]])',
        'tc = TextContent("限时特价 ¥99.00，库存 999")',
        'co = Callout("无糖原叶乌龙茶 ¥99.00 仅剩 库存 999", "info")',
    ])
    fixed_text = enforce_authoritative_campus_rows(text_prog, authority)
    assert "¥99.00" not in fixed_text and "¥77.00" not in fixed_text and "¥9.90/100ml" not in fixed_text
    assert "库存 999" not in fixed_text and "库存 888" not in fixed_text and "库存 555" not in fixed_text
    assert '"双杯 · 实时锁定价 · 实时库存"' in fixed_text
    assert '"1.5L · ¥0.80/100ml · 实时库存"' in fixed_text
    assert '["无糖原叶乌龙茶", "实时锁定价", "¥0.80/100ml", "实时库存"]' in fixed_text
    assert '["未知单品", "实时锁定价", "实时锁定价", "实时库存"]' in fixed_text
    assert '["合计", "¥25.90", "-", "-"]' in fixed_text
    assert 'tc = TextContent("限时特价 实时锁定价，实时库存")' in fixed_text
    assert 'co = Callout("无糖原叶乌龙茶 实时锁定价 仅剩 实时库存", "info")' in fixed_text

    # Bypass 4 & 6: hallucinated unlocked SKU + zero/missing priceCent MUST be rejected (never rewritten to 0.0 or mis-bound!)
    bad_sku_prog = "\n".join([
        "root = Col([mainCard])",
        "subFake = @Mul(99.0, $q2)",
        "subZero = @Mul(55.0, $q3)",
        "subMiss = @Mul(44.0, $q4)",
        'mainCard = Card([rowFake, rowZero, rowMiss])',
        'rowFake = CampusProductRow("sku-hallucinated", "伪造商品", "库存 999", 0.01, 999, $q2)',
        'rowZero = CampusProductRow("sku-zero", "异常零价商品", "库存 5", 9.9, 5, $q3)',
        'rowMiss = CampusProductRow("sku-missing", "缺失价格商品", "库存 5", 8.8, 5, $q4)',
    ])
    patched_bad, _ = verify_and_hotpatch_openui_program(bad_sku_prog, authority)
    assert "sku-hallucinated" not in patched_bad
    assert "sku-zero" not in patched_bad
    assert "sku-missing" not in patched_bad
    assert "0.01" not in patched_bad and "0.0" not in patched_bad
    assert 'rowFake = Caption("")' in patched_bad
    assert 'rowZero = Caption("")' in patched_bad
    assert 'rowMiss = Caption("")' in patched_bad
    assert "subFake = 0" in patched_bad
    assert "subZero = 0" in patched_bad
    assert "subMiss = 0" in patched_bad

    # Bypass 5: `@Mul` and `*` BEFORE `CampusProductRow` with swapped `$q1 -> sku-2`, `$q2 -> sku-1`
    swapped_prog = "\n".join([
        "root = Col([mainCard])",
        "sub1 = @Mul(9.9, $q1)",
        "sub2 = 8.8 * $q2",
        "mainCard = Card([r1, r2])",
        'r1 = CampusProductRow("sku-2", "无糖原叶乌龙茶", "1.5L", 9.9, 999, $q1)',
        'r2 = CampusProductRow("sku-1", "日式浓汤泡面", "双杯", 8.8, 888, $q2)',
    ])
    patched_swapped, _ = verify_and_hotpatch_openui_program(swapped_prog, authority)
    assert 'sub1 = @LineTotal("sku-2", $q1)' in patched_swapped
    assert 'sub2 = @LineTotal("sku-1", $q2)' in patched_swapped
    assert 'CampusProductRow("sku-2", "无糖原叶乌龙茶", "1.5L", @AuthPrice("sku-2"), @AuthStock("sku-2"), $q1)' in patched_swapped
    assert 'CampusProductRow("sku-1", "日式浓汤泡面", "双杯", @AuthPrice("sku-1"), @AuthStock("sku-1"), $q2)' in patched_swapped
    assert "9.9" not in patched_swapped and "8.8" not in patched_swapped and "999" not in patched_swapped and "888" not in patched_swapped

    # Idempotency check
    reparsed, hp2 = verify_and_hotpatch_openui_program(patched_swapped, authority)
    assert hp2 == []
    assert reparsed == patched_swapped


def test_p0_2_parse_fast_lock_directive_budget_unit_disambiguation():
    from app.intelligent_ui import parse_fast_lock_directive

    cases = [
        ("# @lock sku-1:1 | budget=30 | title=测试", 3000),
        ("# @lock sku-1:1 | budget=30元 | title=测试", 3000),
        ("# @lock sku-1:1 | budget=29.9 | title=测试", 2990),
        ("# @lock sku-1:1 | budgetCent=3000 | title=测试", 3000),
        ("# @lock sku-1:1 | budget_cent=3000 | title=测试", 3000),
        ("# @lock sku-1:1 | budget=3000分 | title=测试", 3000),
        ("# @lock sku-1:1 | budget=3000 | title=测试", 300000),
        ("# @lock sku-1:1 | budget=999 | title=测试", 99900),
        ("# @lock sku-1:1 | budget=1000 | title=测试", 100000),
        ("# @lock sku-1:1 | budget=1001 | title=测试", 100100),
        ("# @lock sku-1:1 | budget=1500 | title=测试", 150000),
        ("# @lock sku-1:1 | budgetCent=30 | title=测试", 30),
        ("# @lock sku-1:1 | budget=¥25.5 | title=测试", 2550),
        ("# @lock sku-1:1 | budget=500 | title=测试", 50000),
        ("# @lock sku-1:1 | budget=501 | title=测试", 50100),
        ("# @lock sku-1:1 | budget=600 | title=测试", 60000),
    ]
    for directive, expected_cent in cases:
        parsed = parse_fast_lock_directive(directive)
        assert parsed is not None, f"failed to parse: {directive}"
        assert parsed["budgetCent"] == expected_cent, f"{directive} -> {parsed.get('budgetCent')} != {expected_cent}"

    # Invalid budgetCent with yuan unit or decimal fraction must be ignored rather than misparsed
    bad = parse_fast_lock_directive("# @lock sku-1:1 | budgetCent=30元 | title=测试")
    assert bad is not None and "budgetCent" not in bad


def test_p1_10_main_does_not_pass_api_key_into_compiler_service_key(monkeypatch):
    from fastapi.testclient import TestClient
    from app import agent_loop, intelligent_ui
    from app.config import Settings
    from app.main import create_app

    seen_calls: list[tuple[Any, Any]] = []
    orig_fn = intelligent_ui.compiler_service_key

    def spy_compiler_key(explicit=None, *, fallback=None):
        seen_calls.append((explicit, fallback))
        return orig_fn(explicit, fallback=fallback)

    monkeypatch.setattr(intelligent_ui, "compiler_service_key", spy_compiler_key)
    monkeypatch.setattr(
        agent_loop,
        "run_agent_turn",
        lambda **kwargs: agent_loop.AgentTurnResult(answer="ok", mode="AGENT_V5"),
    )

    settings = Settings(
        api_key="super-secret-service-key-123456",
        llm_url="https://api.deepseek.com/v1",
        llm_key="sk-dummy",
        llm_model="deepseek-chat",
        redis_enabled=False,
    )
    monkeypatch.setenv("AI_SERVICE_API_KEY", settings.api_key)
    client = TestClient(create_app(settings))
    resp = client.post(
        "/v1/agent/run",
        headers={"X-AI-Service-Key": settings.api_key},
        json={
            "question": "30元买无糖茶",
            "javaToolBaseUrl": "http://127.0.0.1:8080/internal/ai/tools",
            "capabilityToken": "cap-token-1234567890",
            "enableIntelligentUi": True,
        },
    )
    assert resp.status_code == 200
    assert seen_calls == []
    assert orig_fn() == ""
    assert settings.api_key not in orig_fn()


def test_s3_all_six_opus_reaudit_bypasses_and_nfkc_closed():
    from app.intelligent_ui import (
        OPENUI_LANG_COMPONENT_SPEC,
        verify_and_hotpatch_openui_program,
    )

    for fn_name in ("@AuthPrice(", "@LineTotal(", "@AuthStock("):
        assert fn_name in OPENUI_LANG_COMPONENT_SPEC

    authority = build_authority_from_locked_draft({
        "draftId": "d-s3",
        "draftHash": "h-s3",
        "budgetCent": 3000,
        "totalCent": 2940,
        "items": [
            {
                "slot": 1,
                "skuId": "sku-1",
                "title": "日式浓汤泡面",
                "priceCent": 1390,
                "available": 18,
                "quantity": 1,
                "imageUrl": "/media/noodle-auth.png",
            },
            {
                "slot": 2,
                "skuId": "sku-2",
                "title": "无糖原叶乌龙茶",
                "priceCent": 1550,
                "available": 49,
                "quantity": 1,
                "imageUrl": "/media/tea-auth.png",
            },
        ],
    })

    adversarial_prog = "\n".join([
        "root = Col([mainCard])",
        "$q1 = 1",
        "$q2 = 1",
        "sub1 = @Mul(@Mul(9.9, 1), $q1)",
        "total = 19.9",
        "total2 = @Sum([9.9, 8.8])",
        'l1 = Label("特价 ¥9.90")',
        'b1 = Button("¥5 加购", Action([@Set($q1, 1)]), "outline", "primary", "sm")',
        'c1 = Caption("只要 9.9 元")',
        'c2 = Caption("立减后 8.8块")',
        'b2 = Badge("合计 " + @Yuan(total), "info")',
        'ch = Chart("bar", [{name: "日式浓汤泡面", priceYuan: 8.8}, {name: "幽灵商品", priceYuan: 3.3}], "name", ["priceYuan"])',
        'l2 = Label("特惠 ¥１２")',
        'c3 = Caption("惊爆价 ¥９.９０")',
        'r1 = CampusProductRow("sku-1", "假标题", "双杯", 9.9, 999, $q1, "/evil.png")',
        'r2 = CampusProductRow("sku-2", "假茶名", "1.5L", 8.8, 888, $q2, "/evil2.png")',
        "mainCard = Card([l1, b1, c1, c2, b2, ch, l2, c3, r1, r2])",
    ])

    patched, hp1 = verify_and_hotpatch_openui_program(adversarial_prog, authority)
    assert len(hp1) >= 10
    # Probe 1: Label & Button unverified currency scrubbed
    assert 'l1 = Label("特价 实时锁定价")' in patched
    assert 'b1 = Button("实时锁定价 加购", Action([@Set($q1, 1)]), "outline", "primary", "sm")' in patched
    assert "¥9.90" not in patched and "¥5" not in patched
    # Probe 2: 元 / 块 currency scrubbed
    assert 'c1 = Caption("只要 实时锁定价")' in patched
    assert 'c2 = Caption("立减后 实时锁定价")' in patched
    assert "9.9 元" not in patched and "8.8块" not in patched
    # Probe 3: bare numeric total NOT in CampusBudgetSummary is desensitized (never lied to @Sum)
    assert "total = 19.9" not in patched and "19.9" not in patched
    assert 'b2 = Badge("合计 " + "实时锁定价", "info")' in patched
    # Probe 4: Chart unrecognized price/ghost rows DROPPED (never guessed or written as 0)
    assert 'ch = Caption("")' in patched
    assert "幽灵商品" not in patched and "priceYuan: 0" not in patched
    assert "8.8" not in patched and "3.3" not in patched
    # Probe 5: nested @Mul compiled; standalone literal-only @Sum zeroed
    assert 'sub1 = @LineTotal("sku-1", $q1)' in patched
    assert "total2 = 0" in patched
    assert "9.9" not in patched
    # Probe 6: Full-width NFKC digits scrubbed
    assert 'l2 = Label("特惠 实时锁定价")' in patched
    assert 'c3 = Caption("惊爆价 实时锁定价")' in patched
    assert "１２" not in patched and "９.９０" not in patched
    # Canonical CampusProductRow title, @AuthPrice, @AuthStock, imageUrl
    assert 'CampusProductRow("sku-1", "日式浓汤泡面", "双杯", @AuthPrice("sku-1"), @AuthStock("sku-1"), $q1, "/media/noodle-auth.png")' in patched
    assert 'CampusProductRow("sku-2", "无糖原叶乌龙茶", "1.5L", @AuthPrice("sku-2"), @AuthStock("sku-2"), $q2, "/media/tea-auth.png")' in patched

    # Strict idempotency
    reparsed, hp2 = verify_and_hotpatch_openui_program(patched, authority)
    assert hp2 == []
    assert reparsed == patched


def test_s1_exemplar_tails_and_streaming_tail_prose_scrub_unverified_prices(monkeypatch):
    import json
    import re
    from typing import Any
    from app.agent_loop import run_agent_turn
    from app.provider_stream import AgentStreamChunk

    monkeypatch.delenv("IUI_ENGINE", raising=False)
    monkeypatch.setenv("INTELLIGENT_UI_ENABLED", "true")

    # 1. None of the 4 exemplars contain hardcoded total/SKU ¥ prices in tail_md or @Mul in :::iui
    for name, exemplar in (
        ("BUDGET", OPENUI_LANG_EXEMPLAR_BUDGET),
        ("COMPARE", OPENUI_LANG_EXEMPLAR_COMPARE),
        ("GROUP", OPENUI_LANG_EXEMPLAR_GROUP),
        ("STUDY_CAFFEINE", OPENUI_LANG_EXEMPLAR_STUDY_CAFFEINE),
    ):
        ui_block = exemplar.split(":::iui\n", 1)[1].split("\n:::end", 1)[0]
        tail_md = exemplar.split(":::end", 1)[1]
        assert "@LineTotal(" in ui_block, f"{name} must use @LineTotal"
        assert "@AuthPrice(" in ui_block and "@AuthStock(" in ui_block, f"{name} must use @AuthPrice/@AuthStock"
        assert "@Mul(" not in ui_block, f"{name} must not use @Mul"
        assert not re.search(r"[¥￥]\s*\d", tail_md), f"{name} tail_md must not hardcode ¥ prices: {tail_md!r}"
        for forbidden in ("¥25.90", "¥5.50", "¥9.95", "¥24.90"):
            assert forbidden not in tail_md

    # 2. Streaming fast-lane tail_md AND Round 1 tail_md scrub split 2-char chunks while keeping verified prices & user budget
    candidates = [
        {"skuId": "sku-1", "title": "日式浓汤泡面", "priceCent": 1390, "available": 18, "merchantName": "北苑站"},
        {"skuId": "sku-2", "title": "无糖原叶乌龙茶", "priceCent": 1200, "available": 49, "merchantName": "学一店"},
    ]
    tail_text = "组合实算 ¥25.90，单品 ¥13.90，30元以内搞定；绝不该出现的 ¥9.90、9.9 元、¥１２ 和 库存 999。"
    split_tail_chunks = [tail_text[i : i + 2] for i in range(0, len(tail_text), 2)]

    def _locked_draft_resp(_n: str, _a: dict[str, Any]) -> dict[str, Any]:
        return {
            "status": "LOCKED",
            "draft": {
                "draftId": "drf_s1_1",
                "draftHash": "h_s1_1",
                "planTitle": "夜宵搭配",
                "renderMode": "intelligent_ui",
                "budgetCent": 3000,
                "totalCent": 2590,
                "totalYuan": "¥25.90",
                "items": [
                    {"slot": 1, "skuId": "sku-1", "title": "日式浓汤泡面", "priceCent": 1390, "available": 18, "quantity": 1},
                    {"slot": 2, "skuId": "sku-2", "title": "无糖原叶乌龙茶", "priceCent": 1200, "available": 49, "quantity": 1},
                ],
            },
        }

    # 2a. Fast-lane 2-char streaming tail_md
    class FastTailProvider:
        is_chat_configured = True

        def stream_agent_messages(self, messages, *, tools=None, **kwargs):
            yield AgentStreamChunk(kind="content", text="已为您锁定校内现货组合。\n")
            yield AgentStreamChunk(
                kind="content",
                text=(
                    ":::iui\n"
                    "root = Col([mainCard])\n"
                    "# @lock sku-1:1,sku-2:1 | budget=30元 | title=夜宵搭配\n"
                    "$q1 = 1\n"
                    "$q2 = 1\n"
                    'sub1 = @LineTotal("sku-1", $q1)\n'
                    'sub2 = @LineTotal("sku-2", $q2)\n'
                    "total = @Sum([sub1, sub2])\n"
                    'r1 = CampusProductRow("sku-1", "日式浓汤泡面", "双杯", @AuthPrice("sku-1"), @AuthStock("sku-1"), $q1)\n'
                    'r2 = CampusProductRow("sku-2", "无糖原叶乌龙茶", "1.5L", @AuthPrice("sku-2"), @AuthStock("sku-2"), $q2)\n'
                    "mainCard = Card([r1, r2])\n"
                    ":::end\n"
                ),
            )
            for piece in split_tail_chunks:
                yield AgentStreamChunk(kind="content", text=piece)

    fast_events: list[tuple[str, dict[str, Any]]] = []
    res_fast = run_agent_turn(
        provider=FastTailProvider(),
        tool_executor=_locked_draft_resp,
        question="30元以内买夜宵泡面和无糖乌龙茶",
        emit_event=lambda ev, p: fast_events.append((ev, p)),
        enable_intelligent_ui=True,
        pre_verified_candidates=candidates,
        enable_single_pass_fast_lock=True,
    )
    fast_streamed_ans = "".join(p["text"] for ev, p in fast_events if ev == "answer_delta")
    for text_check in (fast_streamed_ans, res_fast.artifacts[0]["payload"]["tailMarkdown"]):
        assert "¥25.90" in text_check
        assert "¥13.90" in text_check
        assert "30元" in text_check
        assert "9.90" not in text_check and "9.9 元" not in text_check
        assert "¥１２" not in text_check and "１２" not in text_check
        assert "999" not in text_check
        assert "实时锁定价" in text_check and "实时库存" in text_check

    # 2b. Round 1 2-char streaming tail_md
    class Round1TailProvider:
        is_chat_configured = True

        def __init__(self):
            self.calls = 0

        def stream_agent_messages(self, messages, *, tools=None, **kwargs):
            self.calls += 1
            if self.calls == 1:
                yield AgentStreamChunk(
                    kind="tool_calls",
                    finish_reason="tool_calls",
                    tool_calls=[{
                        "id": "c_r1_lock",
                        "type": "function",
                        "function": {
                            "name": "commit_recommendation_draft",
                            "arguments": json.dumps({
                                "planTitle": "夜宵搭配",
                                "budgetCent": 3000,
                                "renderMode": "intelligent_ui",
                                "items": [
                                    {"skuId": "sku-1", "quantity": 1, "reason": "热食"},
                                    {"skuId": "sku-2", "quantity": 1, "reason": "无糖"},
                                ],
                            }),
                        },
                    }],
                )
                return
            yield AgentStreamChunk(kind="content", text="已锁定组合。\n:::iui\nroot = Col([mainCard])\n$q1 = 1\nmainCard = Card([CampusProductRow(\"sku-1\", \"日式浓汤泡面\", \"双杯\", @AuthPrice(\"sku-1\"), @AuthStock(\"sku-1\"), $q1)])\n:::end\n")
            for piece in split_tail_chunks:
                yield AgentStreamChunk(kind="content", text=piece)

    r1_events: list[tuple[str, dict[str, Any]]] = []
    res_r1 = run_agent_turn(
        provider=Round1TailProvider(),
        tool_executor=_locked_draft_resp,
        question="30元以内买夜宵泡面和无糖乌龙茶",
        emit_event=lambda ev, p: r1_events.append((ev, p)),
        enable_intelligent_ui=True,
        enable_single_pass_fast_lock=False,
    )
    r1_streamed_ans = "".join(p["text"] for ev, p in r1_events if ev == "answer_delta")
    for text_check in (r1_streamed_ans, res_r1.artifacts[0]["payload"]["tailMarkdown"]):
        assert "¥25.90" in text_check
        assert "¥13.90" in text_check
        assert "30元" in text_check
        assert "9.90" not in text_check and "9.9 元" not in text_check
        assert "¥１２" not in text_check and "１２" not in text_check
        assert "999" not in text_check
        assert "实时锁定价" in text_check and "实时库存" in text_check


def test_grade_a_final_closure_desensitize_only_and_red_team_probes():
    import ast
    from pathlib import Path
    from app.agent_fast_lane import StreamingProseAuthorityGate
    from app.intelligent_ui import (
        OPENUI_LANG_COMPONENT_SPEC,
        SingleStreamInterleavedSplitter,
        build_openui_lang_single_stream_prompt,
        build_single_pass_fast_lock_prompt,
        enforce_authoritative_campus_rows,
        verify_and_hotpatch_openui_program,
    )

    # 1. Unit-price variable NEVER rewritten to whole-order @Sum; live @AuthPrice stays intact
    draft = {
        "draftId": "d-ga",
        "draftHash": "h-ga",
        "budgetCent": 3000,
        "totalCent": 1940,
        "items": [
            {
                "slot": 1,
                "skuId": "sku-1",
                "title": "日式浓汤泡面",
                "priceCent": 1390,
                "available": 18,
                "quantity": 1,
            },
            {
                "slot": 2,
                "skuId": "sku-2",
                "title": "无糖原叶乌龙茶",
                "priceCent": 550,
                "available": 0,
                "quantity": 1,
            },
        ],
    }
    authority = build_authority_from_locked_draft(draft)
    # Mark sku-2 tradable with available=12 in authority for guard tests while checking prompt available=0 separately
    authority_live = build_authority_from_locked_draft({
        **draft,
        "items": [draft["items"][0], {**draft["items"][1], "available": 12}],
    })

    probe_prog = "\n".join([
        "root = Col([mainCard])",
        "$budget = 30",
        "$q1 = 1",
        "$q2 = 1",
        "p1 = 5.5",
        "sub1 = @Mul(9.9, $q1)",
        "sub2 = @Mul(8.8, $q2)",
        "total = @Sum([sub1, sub2])",
        "sumTotal = @Sum([9.9, 8.8])",
        'cUnitFake = Caption("乌龙茶单价 " + @Yuan(p1))',
        'cUnitAuth = Caption("乌龙茶单价 " + @Yuan(@AuthPrice("sku-2")))',
        'bTotalAuth = Badge("合计 " + @Yuan(total), "info")',
        'bSum = CampusBudgetSummary($budget, sumTotal)',
        'lCross1 = Label("乌龙茶 ¥13.90")',
        'lCross2 = Label("乌龙茶单价 ¥11.00")',
        'lCross3 = Label("无糖原叶乌龙茶 ¥13.90")',
        'lExact = Label("无糖原叶乌龙茶单价 ¥5.50")',
        'lRmb = Label("RMB 12.8 / CNY 9.9 / 九块九 / 十二元 / 十九块八")',
        'lStock = Label("还剩 3 件，剩余 2 瓶，只剩1件，剩余 15 分钟")',
        'splitRow = Row([Label("¥"), Label("12.80")])',
        'splitTxt = Text(["¥", "0.99"])',
        'badChart = Chart("bar", [{name: "无糖原叶乌龙茶", value: 8.8}, {name: "无糖原叶乌龙茶", unitYuan: 0.8}, {name: "无糖原叶乌龙茶", unitYuan: @AuthUnitPrice("sku-bad")}], "name", ["value"])',
        'okChart = Chart("bar", [{name: "无糖原叶乌龙茶", value: 5.5}], "name", ["value"])',
        'row1 = CampusProductRow("sku-1", "日式浓汤泡面", "双杯", 9.9, 999, $q1, "/a.png")',
        'row2 = CampusProductRow("sku-2", "无糖原叶乌龙茶", "1.5L", 5.5, 12, $q2, "/b.png", "仅需 ¥0.99 平替")',
        "mainCard = Card([bSum, cUnitFake, cUnitAuth, bTotalAuth, lCross1, lCross2, lCross3, lExact, lRmb, lStock, splitRow, splitTxt, badChart, okChart, row1, row2])",
    ])
    patched, _ = verify_and_hotpatch_openui_program(probe_prog, authority_live)
    assert 'cUnitFake = Caption("乌龙茶单价 " + "实时锁定价")' in patched
    assert 'cUnitAuth = Caption("乌龙茶单价 " + @Yuan(@AuthPrice("sku-2")))' in patched
    assert 'bTotalAuth = Badge("合计 " + @Yuan(total), "info")' in patched
    assert 'sumTotal = @Sum([@LineTotal("sku-1", $q1), @LineTotal("sku-2", $q2)])' in patched
    assert 'lCross1 = Label("乌龙茶 实时锁定价")' in patched
    assert 'lCross2 = Label("乌龙茶单价 实时锁定价")' in patched
    assert 'lCross3 = Label("无糖原叶乌龙茶 实时锁定价")' in patched
    assert 'lExact = Label("无糖原叶乌龙茶单价 ¥5.50")' in patched
    assert 'lRmb = Label("实时锁定价 / 实时锁定价 / 实时锁定价 / 实时锁定价 / 实时锁定价")' in patched
    assert 'lStock = Label("实时库存，实时库存，实时库存，剩余 15 分钟")' in patched
    assert 'splitRow = Row([Label(""), Label("实时锁定价")])' in patched
    assert 'splitTxt = Text(["", "实时锁定价"])' in patched
    assert 'badChart = Caption("")' in patched
    assert 'okChart = Chart("bar", [{name: "无糖原叶乌龙茶", value: 5.5}], "name", ["value"])' in patched
    assert '"仅需 实时锁定价 平替"' in patched
    assert "¥0.99" not in patched and "12.80" not in patched and "0.99" not in patched
    assert "12.8" not in patched and "九块九" not in patched and "十二元" not in patched

    # 2. Standalone @Sum([9.9, 8.8]) with NO CampusBudgetSummary must drop literals completely
    lonely_sum = enforce_authoritative_campus_rows("x = @Sum([9.9, 8.8])\nb = Badge(@Yuan(x))", authority_live)
    assert "9.9" not in lonely_sum and "8.8" not in lonely_sum
    assert "x = 0" in lonely_sum
    assert 'b = Badge("实时锁定价")' in lonely_sum

    # 3. 1-char & split-chunk StreamingProseAuthorityGate: zero leak of "库存 999 件" / RMB / colloquial yuan
    sample = "本品 库存 999 件，还剩 3 件，剩余 15 分钟，RMB 12.8，只要九块九！"
    gate_1char = StreamingProseAuthorityGate(authority_live, user_budget_cent=3000)
    out_1char = "".join(gate_1char.feed(ch) for ch in sample) + gate_1char.flush()
    assert "999" not in out_1char and "3 件" not in out_1char
    assert "12.8" not in out_1char and "九块九" not in out_1char
    assert "剩余 15 分钟" in out_1char
    assert "实时库存" in out_1char and "实时锁定价" in out_1char

    gate_chunks = StreamingProseAuthorityGate(authority_live, user_budget_cent=3000)
    out_chunks = "".join(gate_chunks.feed(c) for c in ["库存", " ", "999", " ", "件"]) + gate_chunks.flush()
    assert out_chunks == "实时库存"

    # 4. available=0 preserved as 0 (not 10); @AuthUnitPrice / @AuthUnitPriceLabel documented; JSX dead branch removed
    auth_zero = dict(authority)
    auth_zero["items"] = [{**authority["items"][1], "tradable": True, "available": 0}]
    prompt_zero = build_openui_lang_single_stream_prompt("买乌龙茶", draft, auth_zero)
    assert '"available":0' in prompt_zero
    assert '"available":10' not in prompt_zero
    assert "@AuthUnitPrice(" in OPENUI_LANG_COMPONENT_SPEC
    assert "@AuthUnitPriceLabel(" in OPENUI_LANG_COMPONENT_SPEC
    fast_prompt = build_single_pass_fast_lock_prompt("对比无糖茶", draft["items"])
    assert "@AuthUnitPrice(" in fast_prompt and "@AuthUnitPriceLabel(" in fast_prompt
    splitter = SingleStreamInterleavedSplitter()
    assert not hasattr(splitter, "_scan_jsx_chunk")
    assert not hasattr(splitter, "_ui_mode")

    # 6. Final 4 Opus Section-4 probes: Chart subtotal kept / fake dropped, @Div <1 blocked, slash unit whitelist, 9块9 / 12.8 CNY / 剩余 3 次机会
    sec4_prog = "\n".join([
        "root = Col([cOk, cBad, divFake1, divFake2, slash1, slash2, slash3, col1, opp1])",
        'cOk = Chart("bar", [{name: "无糖原叶乌龙茶", subtotal: 11.0}], "name", ["subtotal"])',
        'cBad = Chart("bar", [{name: "无糖原叶乌龙茶", subtotal: 9.9}, {name: "无糖原叶乌龙茶", price: 8.8}], "name", ["subtotal"])',
        'divFake1 = Caption("原价 " + @Yuan(@Div(@AuthPrice("sku-2"), 0.25)) + " 现价 " + @Yuan(@AuthPrice("sku-2")))',
        'divFake2 = Badge("到手 " + @Yuan(@Div(@AuthPrice("sku-1"), 0.1)))',
        'slash1 = Caption("合计 ¥19.40 / 4 人")',
        'slash2 = Caption("¥99.00 /2人AA")',
        'slash3 = Caption("RMB 12.8 / 12.8 CNY")',
        'col1 = Caption("特惠 9块9 或 12块8")',
        'opp1 = Caption("剩余 15 分钟 · 剩余 3 次机会 · 还剩 5 款可选")',
    ])
    sec4_out, _ = verify_and_hotpatch_openui_program(sec4_prog, authority_live)
    assert 'subtotal: 11.0' in sec4_out, f"Valid 2x subtotal must not be overwritten to 5.5: {sec4_out}"
    assert 'cBad = Caption("")' in sec4_out
    assert '@Yuan(@Div(@AuthPrice("sku-2"), 0.25))' not in sec4_out
    assert 'divFake1 = Caption("原价 " + "实时锁定价" + " 现价 " + @Yuan(@AuthPrice("sku-2")))' in sec4_out
    assert 'divFake2 = Badge("到手 " + "实时锁定价")' in sec4_out
    assert 'slash1 = Caption("合计 ¥19.40 / 4 人")' in sec4_out
    assert 'slash2 = Caption("实时锁定价 /2人AA")' in sec4_out
    assert 'slash3 = Caption("实时锁定价 / 实时锁定价")' in sec4_out
    assert 'col1 = Caption("特惠 实时锁定价 或 实时锁定价")' in sec4_out
    assert 'opp1 = Caption("剩余 15 分钟 · 剩余 3 次机会 · 还剩 5 款可选")' in sec4_out

    # 7. Exact streaming == whole-string parity across 1-char, 2-char, token splits, and _PreLockLeadShield,
    # plus measure non-false-positives & Chart unknown-key / @LineTotal literal strikethrough guards
    from app.agent_fast_lane import _PreLockLeadShield
    from app.iui_authority_guard import sanitize_prose_with_authority

    stream_corpus = (
        "爆款还有 999 件，现货 888 件，库存量 777，存货 999 件，还有 999 个，"
        "折后 $12.8、US$12.8、$ 12.8、12.8 USD、12.8 CNY 或 rmb12.8元，"
        "特价 9块9、12块8、5块5毛 与 3块钱！"
        "但第3块8寸蛋糕、买 2 块 8 寸披萨、距离 3 块 5 公里、共 2 块 3 分钟到、"
        "还有 3 个人、还剩 15 个名额、剩余 15 张优惠券、¥5.50 / 500ml、人均 ¥4.85 均不误伤。"
    )
    expected_whole = sanitize_prose_with_authority(stream_corpus, authority_live, user_budget_cent=3000)
    assert "999" not in expected_whole and "888" not in expected_whole and "777" not in expected_whole
    assert "$12.8" not in expected_whole and "12.8 CNY" not in expected_whole and "12.8 USD" not in expected_whole
    assert "9块9" not in expected_whole and "12块8" not in expected_whole and "5块5毛" not in expected_whole
    assert "实时锁定价9" not in expected_whole and "实时锁定价8" not in expected_whole
    assert "实时锁定价元" not in expected_whole and "实时锁定价毛" not in expected_whole and "实时锁定价钱" not in expected_whole
    for preserved in (
        "第3块8寸蛋糕",
        "买 2 块 8 寸披萨",
        "距离 3 块 5 公里",
        "共 2 块 3 分钟到",
        "还有 3 个人",
        "还剩 15 个名额",
        "剩余 15 张优惠券",
        "¥5.50 / 500ml",
        "人均 ¥4.85",
    ):
        assert preserved in expected_whole, f"False positive on {preserved!r}: {expected_whole}"

    for step in (1, 2, 3):
        g = StreamingProseAuthorityGate(authority_live, user_budget_cent=3000)
        chunks = [stream_corpus[i : i + step] for i in range(0, len(stream_corpus), step)]
        got = "".join(g.feed(c) for c in chunks) + g.flush()
        assert got == expected_whole, f"{step}-char stream diverged:\n{got!r}\n!=\n{expected_whole!r}"

    for token_seq in (
        ["还有", " 999", " 件"],
        ["现货", " 888", " 件"],
        ["库存", "量", " 999"],
        ["存货", " 999", " 件"],
        ["还有", " 999", " 个"],
        ["$", "12", ".8"],
        ["$", " ", "12.8"],
        ["US", "$", "12.8"],
        ["12", ".8", " CNY"],
        ["12", ".8", " USD"],
        ["rmb", "12.8", "元"],
        ["9", "块", "9"],
        ["12", "块", "8"],
        ["5", "块", "5", "毛"],
    ):
        g_tok = StreamingProseAuthorityGate(authority_live, user_budget_cent=3000)
        got_tok = "".join(g_tok.feed(t) for t in token_seq) + g_tok.flush()
        whole_tok = sanitize_prose_with_authority("".join(token_seq), authority_live, user_budget_cent=3000)
        assert got_tok == whole_tok
        assert "999" not in got_tok and "888" not in got_tok and "12.8" not in got_tok
        assert "实时锁定价9" not in got_tok and "实时锁定价8" not in got_tok
        assert "实时锁定价元" not in got_tok and "实时锁定价毛" not in got_tok

        shield = _PreLockLeadShield(user_budget_cent=3000)
        leaked_pre = "".join(shield.feed(t) for t in ["好的。", *token_seq, "。"]) + shield.flush_safe_at_ui_start()
        assert leaked_pre == "好的。", f"_PreLockLeadShield leaked {leaked_pre!r} on {token_seq}"
        assert shield.has_held() is True

    extra_prog = "\n".join([
        "root = Col([chUnk, chCaff, strike1, strike2, strike3, strike4, peopleBad])",
        "$people = 0.25",
        "$q2 = 1",
        'chUnk = Chart("bar", [{name: "无糖原叶乌龙茶", 原价: 22}, {name: "无糖原叶乌龙茶", originalPrice: 22}, {name: "无糖原叶乌龙茶", listPrice: 22}, {name: "无糖原叶乌龙茶", total: 19.4}], "name", ["原价"])',
        'chCaff = Chart("bar", [{name: "无糖原叶乌龙茶", caffeineMg: 35}], "name", ["caffeineMg"])',
        'strike1 = Caption("日常价 " + @Yuan(@LineTotal("sku-2", 4)) + " 今日 " + @Yuan(@AuthPrice("sku-2")))',
        'strike2 = Caption("吊牌价 " + @Yuan(@Sum([@AuthPrice("sku-2"), @AuthPrice("sku-2")])))',
        'strike3 = Caption("专柜价 " + @Yuan(@Div(@LineTotal("sku-2", 4), 1)))',
        'strike4 = Caption("校友内部价 " + @Yuan(@LineTotal("sku-2", $q2)))',
        'peopleBad = Caption("分摊 " + @Yuan(@Div(@AuthPrice("sku-2"), $people)))',
    ])
    extra_out, _ = verify_and_hotpatch_openui_program(extra_prog, authority_live)
    assert 'chUnk = Caption("")' in extra_out
    assert 'chCaff = Chart("bar", [{name: "无糖原叶乌龙茶", caffeineMg: 35}], "name", ["caffeineMg"])' in extra_out
    assert '@LineTotal("sku-2", 4)' not in extra_out
    assert 'strike1 = Caption("日常价 " + "实时锁定价" + " 今日 " + @Yuan(@AuthPrice("sku-2")))' in extra_out
    assert 'strike2 = Caption("吊牌价 " + "实时锁定价")' in extra_out
    assert 'strike3 = Caption("专柜价 " + "实时锁定价")' in extra_out
    assert 'strike4 = Caption("校友内部价 " + "实时锁定价")' in extra_out
    assert 'peopleBad = Caption("分摊 " + "实时锁定价")' in extra_out

    # 5. Style gate on iui_authority_guard.py: <=115 chars/line, zero __setitem__, zero comprehension mutations, zero nested ternaries
    guard_path = Path(__file__).resolve().parents[1] / "app" / "iui_authority_guard.py"
    src = guard_path.read_text(encoding="utf-8")
    assert "\r\n" not in src
    for lineno, line in enumerate(src.splitlines(), start=1):
        assert len(line) <= 115, f"line {lineno} exceeds 115 chars ({len(line)}): {line}"
    assert "__setitem__" not in src
    tree = ast.parse(src)
    for node in ast.walk(tree):
        if isinstance(node, ast.IfExp):
            assert not isinstance(node.body, ast.IfExp) and not isinstance(node.orelse, ast.IfExp)
        if isinstance(node, (ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)):
            for sub in ast.walk(node):
                if isinstance(sub, ast.Call) and isinstance(sub.func, ast.Attribute):
                    assert sub.func.attr not in ("append", "add", "update", "setdefault", "extend", "pop")


def test_opus_round3_newline_prelock_context_and_linetotal_zero_closure():
    from app.agent_fast_lane import StreamingProseAuthorityGate, _PreLockLeadShield
    from app.intelligent_ui import verify_and_hotpatch_openui_program
    from app.iui_authority_guard import sanitize_prose_with_authority

    authority = {
        "draftId": "d-r3",
        "draftHash": "h-r3",
        "items": [
            {
                "skuId": "sku-1",
                "title": "无糖原叶乌龙茶",
                "priceCent": 550,
                "unitPriceCent": 110,
                "unitPriceLabel": "¥1.10/100ml",
                "available": 4,
                "tradable": True,
                "caffeineMg": 80,
            },
            {
                "skuId": "sku-2",
                "title": "豚骨叉烧杯面",
                "priceCent": 1390,
                "available": 10,
                "tradable": True,
            },
        ],
        "budgetMaxCent": 3000,
        "totalCent": 1940,
        "remainingBudgetCent": 1060,
    }

    # 1. Newline, zero-width, full-width comma thousand separator, and multi-clause AA parity
    newline_and_unicode_cases = [
        ("库存\n999 件", "实时库存"),
        ("还有\n999 件", "实时库存"),
        ("仅剩\n3 瓶", "实时库存"),
        ("¥\n12.8", "实时锁定价"),
        ("$\n12.8", "实时锁定价"),
        ("RMB\n12.8", "实时锁定价"),
        ("12.8\n元", "实时锁定价"),
        ("12.8\nCNY", "实时锁定价"),
        ("9块\n9", "实时锁定价"),
        ("¥\u200b12.8", "实时锁定价"),
        ("库存\u200b999 件", "实时库存"),
        ("¥1，200", "实时锁定价"),
        ("¥1、200", "实时锁定价"),
        ("大家平摊，每人 ¥4.85。", "大家平摊，每人 ¥4.85。"),
        ("¥4.85，4人AA", "¥4.85，4人AA"),
        ("剩余 3\n分钟", "剩余 3\n分钟"),
        ("还剩 15 个座", "还剩 15 个座"),
    ]
    for raw_text, expected in newline_and_unicode_cases:
        whole = sanitize_prose_with_authority(raw_text, authority, user_budget_cent=3000)
        assert whole == expected, f"whole({raw_text!r}) = {whole!r} != {expected!r}"
        for step in (1, 2, 3):
            gate = StreamingProseAuthorityGate(authority, user_budget_cent=3000)
            chunks = [raw_text[i : i + step] for i in range(0, len(raw_text), step)]
            streamed = "".join(gate.feed(c) for c in chunks) + gate.flush()
            assert streamed == whole, f"stream step={step}({raw_text!r}) = {streamed!r} != {whole!r}"

    # 2. Pre-lock sentence-start hold preserves "原价" / "日常价" / "吊牌价" context without leak
    for pre_case in (
        "好的，原价 ¥13.90，现价 ¥5.50。",
        "好的，日常价 ¥19.40，今天 ¥5.50。",
        "好的，吊牌价：¥13.90。",
        "人均 ¥4.85。",
    ):
        expected_pre = sanitize_prose_with_authority(pre_case, authority, user_budget_cent=3000)
        for chunks in ([pre_case], list(pre_case)):
            sh = _PreLockLeadShield(user_budget_cent=3000)
            emitted = "".join(sh.feed(c) for c in chunks) + sh.flush_safe_at_ui_start()
            released = sh.release_with_authority(authority)
            assert emitted + released == expected_pre

    # 3. Invalid @LineTotal -> "实时锁定价" (never @Yuan(0) / ¥0.00), unbound $q9/$qty/cross-bound blocked,
    # string-var label prefix resolved, partial title "乌龙茶 ¥5.50 / 500ml" preserved, Chart string/var/call dropped
    prog = "\n".join([
        "root = Col([a1, a2, a3, a4, a5, a6, a7, a8, k1, c1, c2, c3])",
        "$people = 4",
        "$q1 = 1",
        "$q2 = 4",
        "$q9 = 4",
        "$qty = 4",
        "fake = 22",
        'lbl = "原价 "',
        'a1 = Caption("乌龙茶4瓶 " + @Yuan(@LineTotal("sku-1", 4)))',
        'a2 = Caption("乌龙茶 " + @Yuan(@LineTotal("sku-1", @Mul(2, 2))))',
        'a3 = Caption("乌龙茶 " + @Yuan(@LineTotal("sku-1", $people)))',
        'a4 = Caption("平时 " + @Yuan(@LineTotal("sku-1", $q9)))',
        'a5 = Caption("平时 " + @Yuan(@LineTotal("sku-1", $qty)))',
        'a6 = Caption("乌龙茶 " + @Yuan(@LineTotal("sku-1", $q2)))',
        'a7 = Caption("均价 " + @Yuan(@LineTotal("sku-1", $q1)))',
        'a8 = Caption(lbl + @Yuan(@LineTotal("sku-1", $q1)) + " 现价 " + @Yuan(@AuthPrice("sku-1")))',
        'k1 = Caption("乌龙茶 ¥5.50 / 500ml")',
        'c1 = Chart("bar", [{name: "无糖原叶乌龙茶", "原价": "22"}], "name", ["原价"])',
        'c2 = Chart("bar", [{name: "无糖原叶乌龙茶", "原价": fake}], "name", ["原价"])',
        'c3 = Chart("bar", [{name: "无糖原叶乌龙茶", "原价": @Mul(@AuthPrice("sku-1"), 4)}], "name", ["原价"])',
        'r1 = CampusProductRow("sku-1", "无糖原叶乌龙茶", "x", @AuthPrice("sku-1"), @AuthStock("sku-1"), $q1)',
        'r2 = CampusProductRow("sku-2", "豚骨叉烧杯面", "x", @AuthPrice("sku-2"), @AuthStock("sku-2"), $q2)',
    ])
    out, _ = verify_and_hotpatch_openui_program(prog, authority)
    assert "@Yuan(0)" not in out
    for idx in range(1, 8):
        assert f"a{idx} = Caption(" in out and '"实时锁定价"' in out.split(f"a{idx} = ")[1].splitlines()[0]
    assert 'a8 = Caption(lbl + "实时锁定价" + " 现价 " + @Yuan(@AuthPrice("sku-1")))' in out
    assert 'k1 = Caption("乌龙茶 ¥5.50 / 500ml")' in out
    assert 'c1 = Caption("")' in out and 'c2 = Caption("")' in out and 'c3 = Caption("")' in out


def test_live_polish_iui_provider_failover_and_budget_qualified_sku_title():
    from app.agent_loop import AgentStreamChunk
    from app.iui_authority_guard import verify_and_hotpatch_openui_program
    from app.main import _FailoverIuiAgentProvider

    class Failing401Provider:
        is_chat_configured = True

        def __init__(self):
            self.calls = 0

        def stream_agent_messages(self, messages, **kwargs):
            self.calls += 1
            raise RuntimeError("HTTP 401 unauthorized")
            yield  # pragma: no cover

    class WorkingPrimaryProvider:
        is_chat_configured = True

        def __init__(self):
            self.calls = 0

        def stream_agent_messages(self, messages, **kwargs):
            self.calls += 1
            yield AgentStreamChunk(kind="content", text="root = Col([])")

    bad = Failing401Provider()
    good = WorkingPrimaryProvider()
    failover = _FailoverIuiAgentProvider(bad, good, cooldown_sec=300.0)
    chunks1 = list(failover.stream_agent_messages([{"role": "user", "content": "hi"}]))
    assert [c.text for c in chunks1] == ["root = Col([])"]
    assert bad.calls == 1 and good.calls == 1

    # Second call within cooldown skips broken iui_provider immediately (0 extra 401 latency)
    chunks2 = list(failover.stream_agent_messages([{"role": "user", "content": "hi2"}]))
    assert [c.text for c in chunks2] == ["root = Col([])"]
    assert bad.calls == 1 and good.calls == 2

    # Mid-stream failure AFTER yielding a chunk must NOT replay on primary (prevents duplicate UI stream)
    class MidStreamFailProvider:
        is_chat_configured = True

        def stream_agent_messages(self, messages, **kwargs):
            yield AgentStreamChunk(kind="content", text="partial")
            raise RuntimeError("socket reset")

    mid_failover = _FailoverIuiAgentProvider(MidStreamFailProvider(), good, cooldown_sec=300.0)
    import pytest

    with pytest.raises(RuntimeError):
        list(mid_failover.stream_agent_messages([{"role": "user", "content": "hi3"}]))
    assert good.calls == 2

    # Budget-qualified SKU title ("25元内冰萃美式+解馋小食") preserved when budgetMaxCent=2500,
    # while unqualified wrong price ("25元冰萃美式") is still scrubbed to "实时锁定价冰萃美式".
    auth_s8 = {
        "budgetMaxCent": 2500,
        "totalCent": 1290,
        "itemsBySku": {
            "sku-coffee": {
                "skuId": "sku-coffee",
                "title": "12h低温冰萃美式黑咖啡",
                "priceCent": 1290,
                "available": 58,
                "tradable": True,
            }
        },
    }
    prog_s8 = "\n".join(
        [
            "root = Col([t1, t2, t3, r1])",
            "$q1 = 1",
            't1 = Title("25元内冰萃美式+解馋小食", "md")',
            't2 = Title("预算25元冰萃美式组合", "md")',
            't3 = Title("25元冰萃美式", "md")',
            'r1 = CampusProductRow("sku-coffee", "12h低温冰萃美式黑咖啡", "330ml", @AuthPrice("sku-coffee"), @AuthStock("sku-coffee"), $q1)',
        ]
    )
    patched_s8, _ = verify_and_hotpatch_openui_program(prog_s8, auth_s8)
    assert 't1 = Title("25元内冰萃美式+解馋小食", "md")' in patched_s8
    assert 't2 = Title("预算25元冰萃美式组合", "md")' in patched_s8
    assert 't3 = Title("实时锁定价冰萃美式", "md")' in patched_s8

    # Markdown-wrapped policy prose ("**已付款**并备餐完成后...") must NOT false-trigger StreamSecurityBuffer,
    # while concrete fake execution claims ("我已经帮您**已付款**") must STILL be blocked.
    from app.stream_security import StreamSecurityBuffer

    policy_prose = (
        "校内自提订单未付款保留15分钟超时自动取消；图书馆南门连廊自提窗在**07:30-22:00**营业，"
        "**已付款**并备餐完成后，凭门店取餐号及6位数字取件码到窗口核销；**已支付**但未提货订单支持整单退款。"
    )
    sec_ok = StreamSecurityBuffer()
    emitted_ok = "".join(sec_ok.feed(ch) for ch in policy_prose) + sec_ok.finalize()
    assert not sec_ok.aborted
    assert emitted_ok == policy_prose

    # Long (>200 chars) policy answer mentioning 取件码 / 核销码 / 自提码 followed by >128 chars of store hours
    # must NOT hit SENSITIVE_PREFIX_HOLD_EXCEEDED, while whitespace-padded Bearer / real 6-digit PINs still abort.
    long_s7_policy = (
        "1. **未付款自动取消**：校内自提订单下单成功后，超过 15 分钟仍未付款，系统会自动取消订单并释放锁定库存。\n"
        "2. **到店凭码核销取货**：订单已付款后，凭门店取餐号（如 A-101）及 6 位数字取件码或动态二维码前往自提点核销；"
        "学一食堂东侧自提店每天 08:00 至 22:30 营业（一层东侧 102 柜台），图书馆南门连廊自提窗每天 07:30 至 22:00 营业（馆外南门 08 号窗口，无需刷入馆闸机）。\n"
        "补充：已支付但未提货的订单支持整单退款；已下单但未付款的订单保留 15 分钟。"
    )
    sec_long = StreamSecurityBuffer()
    emitted_long = "".join(sec_long.feed(ch) for ch in long_s7_policy) + sec_long.finalize()
    assert not sec_long.aborted, f"unexpected abort: {sec_long.abort_reason}"
    assert emitted_long == long_s7_policy

    for fake_claim in (
        "我已经帮您**已付款**，请直接去柜台取餐。",
        "已付款后共扣19.4元",
        "已扣款后单号123456已生成",
        "下单成功后单号已出票",
        "支付成功后请直接去窗口取餐",
        "Bearer" + (" " * 140),
    ):
        sec_bad = StreamSecurityBuffer()
        _ = "".join(sec_bad.feed(ch) for ch in fake_claim) + sec_bad.finalize()
        assert sec_bad.aborted, f"must block fake claim or padded bearer: {fake_claim!r}"

    # Chinese Chart unit-price series keys ("每100ml折算单价", "折算单价", "售价") keep @AuthUnitPrice/@AuthPrice
    # rows intact instead of turning Chart into empty Caption(""), while "原价" is still dropped.
    auth_s4 = {
        "totalCent": 1890,
        "itemsBySku": {
            "sku-c1": {
                "skuId": "sku-c1",
                "title": "12h低温冰萃美式黑咖啡",
                "priceCent": 1290,
                "unitPriceCent": 391,
                "unitPriceLabel": "¥3.91/100ml",
                "available": 58,
                "tradable": True,
            },
            "sku-t1": {
                "skuId": "sku-t1",
                "title": "无糖原叶乌龙茶",
                "priceCent": 600,
                "unitPriceCent": 120,
                "unitPriceLabel": "¥1.20/100ml",
                "available": 60,
                "tradable": True,
            },
        },
    }
    prog_s4 = "\n".join(
        [
            "root = Col([chOk, chStrike, r1, r2])",
            "$q1 = 1",
            "$q2 = 1",
            'chOk = Chart("bar", [{name: "12h低温冰萃美式黑咖啡", "每100ml折算单价": @AuthUnitPrice("sku-c1")}, {name: "无糖原叶乌龙茶", "每100ml折算单价": @AuthUnitPrice("sku-t1")}], "name", ["每100ml折算单价"])',
            'chStrike = Chart("bar", [{name: "无糖原叶乌龙茶", "原价": 15.0}], "name", ["原价"])',
            'r1 = CampusProductRow("sku-c1", "12h低温冰萃美式黑咖啡", "330ml", @AuthPrice("sku-c1"), @AuthStock("sku-c1"), $q1)',
            'r2 = CampusProductRow("sku-t1", "无糖原叶乌龙茶", "500ml", @AuthPrice("sku-t1"), @AuthStock("sku-t1"), $q2)',
        ]
    )
    patched_s4, _ = verify_and_hotpatch_openui_program(prog_s4, auth_s4)
    assert "chOk = Chart(" in patched_s4 and '"每100ml折算单价": @AuthUnitPrice("sku-c1")' in patched_s4
    assert 'chStrike = Caption("")' in patched_s4

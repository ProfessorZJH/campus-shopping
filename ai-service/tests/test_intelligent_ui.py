"""Unit tests for OpenAI-style Intelligent UI prompt contract, Golden Exemplar RAG, and markup detection."""
from app.intelligent_ui import (
    GOLDEN_EXEMPLARS,
    IncrementalCompileClient,
    IuiStreamSplitter,
    SingleStreamInterleavedSplitter,
    build_authority_from_locked_draft,
    build_intelligent_ui_prompt,
    build_single_stream_interleaved_prompt,
    compiler_available,
    has_interactive_markup,
    select_golden_exemplars,
    verify_program_in_quickjs,
)


def test_six_golden_exemplars_registered():
    assert len(GOLDEN_EXEMPLARS) == 6
    ids = {ex.id for ex in GOLDEN_EXEMPLARS}
    assert ids == {
        "side_by_side_compare",
        "svg_visual_explainer",
        "prose_inline_scaler",
        "budget_bundle_optimizer",
        "compact_decision_wizard",
        "pure_prose_restraint",
    }


def test_select_exemplars_by_intent():
    policy = select_golden_exemplars("校内自提点一般几点关门？买错了怎么退？", has_candidates=False, is_knowledge_only=True)
    assert [e.id for e in policy] == ["pure_prose_restraint"]

    compare = select_golden_exemplars("帮我对比校内几款适合熬夜赶论文的提神饮品，性价比和低糖", has_candidates=True)
    assert any(e.id == "side_by_side_compare" for e in compare)

    svg = select_golden_exemplars("画一个饮品价格和糖度分布象限示意图", has_candidates=True)
    assert any(e.id == "svg_visual_explainer" for e in svg)

    for chart_q in (
        "在工作台里用柱状图（BarChart）对比4款饮品单价",
        "用环形图（DonutChart）展示期末备考包各项花费占比",
        "用折线图（LineChart）展示周一到周五累计花费趋势",
    ):
        picked = select_golden_exemplars(chart_q, has_candidates=True)
        assert all(e.id != "svg_visual_explainer" for e in picked), f"{chart_q} must not pick quadrant exemplar"

    bundle = select_golden_exemplars("6个人宿舍看球赛，预算120元买零食饮料，不要辣，尽量同店自提", has_candidates=True)
    assert any(e.id in ("budget_bundle_optimizer", "prose_inline_scaler") for e in bundle)
    assert len(bundle) <= 2


def test_editorial_taste_prompt_removes_card_wrapper_mandate():
    prompt = build_intelligent_ui_prompt("宿舍6人120元看球买零食饮料", has_candidates=True)
    assert "一张大气优雅的 elevated 白底工作台" in prompt
    assert "unitPriceLabel" in prompt
    assert "__CATALOG__" in prompt
    assert "syncProposalDraft" in prompt
    assert "<Media skuId" in prompt
    assert "<Svg>" in prompt
    assert "100% 输出纯净 Markdown" in prompt


def test_exemplars_enforce_truth_lock_zero_english_overbudget_and_svg_collision_rules():
    by_id = {ex.id: ex for ex in GOLDEN_EXEMPLARS}
    # 1. Zero English leakage like "BUDGET USED" across all exemplars
    for ex in GOLDEN_EXEMPLARS:
        assert "BUDGET USED" not in ex.snippet
        assert "今日预算" not in ex.snippet

    # 2. All 5 interactive exemplars initialize from defaultSkuIds + proposalQuantities
    for ex_id in (
        "budget_bundle_optimizer",
        "side_by_side_compare",
        "svg_visual_explainer",
        "prose_inline_scaler",
        "compact_decision_wizard",
    ):
        snip = by_id[ex_id].snippet
        assert "__CATALOG__.defaultSkuIds" in snip, f"{ex_id} must use defaultSkuIds"
        assert "__CATALOG__.proposalQuantities" in snip, f"{ex_id} must use proposalQuantities"
        assert "syncProposalDraft(" in snip

    # 3. budget_bundle_optimizer removes redundant Progress & item-count KPI, uses uncapped rawPct, danger tone, and line subtotals
    budget_snip = by_id["budget_bundle_optimizer"].snippet
    assert "预算已用" in budget_snip
    assert "<Progress" not in budget_snip
    assert "已选件数" not in budget_snip
    assert "rawPct" in budget_snip
    assert 'tone={over ? "danger" : "accent"}' in budget_snip
    assert "{ budgetCent }" in budget_snip
    assert "q > 1 ? it.priceCent * q : it.priceCent" in budget_snip
    assert "× {q}" in budget_snip

    # 4. side_by_side_compare removes opaque 综合分/score bars, ranks by factual criteria, and shows factual columns + 库存
    cmp_snip = by_id["side_by_side_compare"].snippet
    assert "hasUnitPrice" in cmp_snip
    assert "综合分" not in cmp_snip
    assert '"评分"' not in cmp_snip
    assert "综合匹配得分条" not in cmp_snip
    assert "折合单价优先" in cmp_snip
    assert "单价优先" in cmp_snip
    assert "低咖啡因优先" in cmp_snip
    assert '["商品", "规格", "单价", "折合单价", "甜度", "咖啡因", "库存"]' in cmp_snip

    # 5. svg_visual_explainer uses Chart.js v4 declarative <LineChart mode="quadrant" /> with truthful y=sugarScore ?? 0, sameSugarTier subtitle, sliders, and syncProposalDraft
    svg_snip = by_id["svg_visual_explainer"].snippet
    assert "rotate(-90" not in svg_snip
    assert "labelBoxes" not in svg_snip
    assert '<LineChart' in svg_snip
    assert 'mode="quadrant"' in svg_snip
    assert 'title="价格 × 甜度分布象限"' in svg_snip
    assert "sameSugarTier" in svg_snip
    assert "it.sugarScore ?? 0" in svg_snip
    assert "xThreshold={priceCap}" in svg_snip
    assert "yThreshold={sugarCap}" in svg_snip
    assert 'quadrantLabels={["实惠偏甜", "高价偏甜", "实惠清爽", "高价清爽"]}' in svg_snip
    assert "onSelect={(skuId) => toggleSku(String(skuId))}" in svg_snip
    assert "<Slider" in svg_snip


def test_build_authority_caffeine_wording_mapping():
    draft = {
        "draftId": "d-1",
        "draftHash": "h-1",
        "items": [
            {"skuId": "s-empty", "priceCent": 400, "available": 5, "attributes": {"caffeine": ""}},
            {"skuId": "s-none", "priceCent": 400, "available": 5, "attributes": {"caffeine": "none"}},
            {"skuId": "s-zero", "priceCent": 400, "available": 5, "attributes": {"caffeine": "zero"}},
            {"skuId": "s-free", "priceCent": 400, "available": 5, "attributes": {"caffeine": "caffeine_free"}},
            {"skuId": "s-low", "priceCent": 500, "available": 5, "attributes": {"caffeine": "low"}},
            {"skuId": "s-mid", "priceCent": 600, "available": 5, "attributes": {"caffeine": "medium"}},
            {"skuId": "s-high", "priceCent": 700, "available": 5, "attributes": {"caffeine": "high"}},
        ],
    }
    auth = build_authority_from_locked_draft(draft)
    by_sku = auth["itemsBySku"]
    for sku in ("s-empty", "s-none", "s-zero", "s-free"):
        assert (by_sku[sku]["caffeineLabel"], by_sku[sku]["caffeineScore"]) == ("无咖啡因", 0)
    assert (by_sku["s-low"]["caffeineLabel"], by_sku["s-low"]["caffeineScore"]) == ("低咖啡因", 25)
    assert (by_sku["s-mid"]["caffeineLabel"], by_sku["s-mid"]["caffeineScore"]) == ("中咖啡因", 55)
    assert (by_sku["s-high"]["caffeineLabel"], by_sku["s-high"]["caffeineScore"]) == ("高咖啡因", 85)

    inferred = build_authority_from_locked_draft(
        {
            "draftId": "d-2",
            "draftHash": "h-2",
            "items": [
                {"skuId": "oolong", "title": "无糖原叶乌龙茶", "specKey": "500ml 单瓶", "priceCent": 600, "available": 10, "attributes": {}},
                {"skuId": "jasmine", "title": "冷泡茉莉雪芽绿茶", "specKey": "500ml 单瓶", "priceCent": 580, "available": 10, "attributes": {}},
                {"skuId": "americano", "title": "12h低温冰萃美式黑咖啡", "specKey": "330ml 冰萃瓶", "priceCent": 1290, "available": 10, "attributes": {}},
                {"skuId": "latte", "title": "生椰燕麦冰拿铁", "specKey": "中杯 360ml", "priceCent": 1390, "available": 10, "attributes": {}},
            ],
        }
    )["itemsBySku"]
    assert (inferred["oolong"]["sugarScore"], inferred["oolong"]["caffeineScore"]) == (0, 25)
    assert (inferred["jasmine"]["sugarScore"], inferred["jasmine"]["caffeineScore"]) == (20, 25)
    assert (inferred["americano"]["sugarScore"], inferred["americano"]["caffeineScore"]) == (0, 85)
    assert (inferred["latte"]["sugarScore"], inferred["latte"]["caffeineScore"]) == (55, 55)


def test_prompt_mandates_truthful_svg_y_axis_subtotals_and_zero_opaque_score():
    prompt = build_intelligent_ui_prompt("对比几款无糖饮品并画象限图", has_candidates=True)
    assert "严禁沿 Y 轴虚假上移散点" in prompt
    assert 'y1="44"' in prompt and 'y2="204"' in prompt
    assert "严禁杜撰不透明的 `综合分`" in prompt
    assert "行小计" in prompt


def test_has_interactive_markup():
    assert not has_interactive_markup("根据门店公开说明，自提点通常 08:00-22:00 营业，未核销可申请取消。")
    assert has_interactive_markup(":::js\nconst [n, setN] = useState(0);\n:::\n<Box />")
    assert has_interactive_markup("先看对比：\n<Svg viewBox=\"0 0 100 20\"><Rect x=\"0\" y=\"0\" width=\"50\" height=\"10\" /></Svg>")


def test_stream_splitter_three_phase_live_streaming():
    splitter = IuiStreamSplitter()
    sample = (
        "给你搭了一个采购工作台。\n\n"
        ":::js\nconst [n, setN] = useState(1);\nconst fake = \"</Box>\";\n:::\n\n"
        "<Box surface=\"card\">\n"
        "  <Text>{n}</Text>\n"
        "  <Svg viewBox=\"0 0 10 10\"><Rect x=\"0\" y=\"0\" width=\"10\" height=\"10\" /></Svg>\n"
        "</Box>\n\n"
        "### 选购建议\n\n按需调整即可。\n"
    )
    events = []
    for i in range(0, len(sample), 5):
        events.extend(splitter.feed(sample[i:i + 5]))
    events.extend(splitter.finalize())

    lead = "".join(t for k, t in events if k == "lead_md")
    ui = "".join(t for k, t in events if k == "ui_chunk")
    tail = "".join(t for k, t in events if k == "tail_md")
    assert "给你搭了一个采购工作台。" in lead
    assert ":::js" in ui and "<Box" in ui and "</Box>" in ui
    assert "### 选购建议" in tail and "按需调整即可。" in tail
    assert any(k == "ui_end" for k, _ in events)


def test_stream_splitter_pure_markdown_streams_immediately():
    splitter = IuiStreamSplitter()
    first = splitter.feed("校内自提点通常 08:00 营业")
    assert first and all(k == "lead_md" for k, _ in first)
    rest = splitter.finalize()
    assert not any(k == "ui_chunk" for k, _ in first + rest)


def test_stream_splitter_handles_split_tags_and_arrow_attrs():
    sample = (
        "按你的条件整理好了。\n\n"
        ":::js\nconst [p, setP] = useState('a');\n:::\n\n"
        "<Box surface=\"card\" border=\"hairline\">\n"
        "  <Box direction=\"row\" justify=\"between\">\n"
        "    <Text>工作台</Text>\n"
        "    <Button label=\"切换\" onClick={() => setP('b')} />\n"
        "  </Box>\n"
        "  <Box align=\"center\">\n"
        "    <Text>主体内容</Text>\n"
        "  </Box>\n"
        "</Box>\n\n"
        "### 选购小结\n\n记得确认自提门店。\n"
    )
    # 逐 1 字符喂入，专门压测 '<B' + 'ox' 与 '=>' 边界
    splitter = IuiStreamSplitter()
    events = []
    for ch in sample:
        events.extend(splitter.feed(ch))
    events.extend(splitter.finalize())

    lead = "".join(t for k, t in events if k == "lead_md")
    ui = "".join(t for k, t in events if k == "ui_chunk")
    tail = "".join(t for k, t in events if k == "tail_md")
    assert "按你的条件整理好了。" in lead
    assert "主体内容" in ui and ui.rstrip().endswith("</Box>")
    assert "主体内容" not in tail
    assert tail.lstrip().startswith("### 选购小结")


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

    # Even `<` right at the start of a new line must NOT hold back or trigger UI mode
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
        ":::js\n",
        "const [cap, setCap] = useState(15);\n",
        ":::\n",
        '<Box surface="card" border="hairline" radius="xl" p="xl">\n',
        "  <Text>{cap < 20 ? '实惠' : '常规'}</Text>\n",
        "</Box>\n",
    ]
    emitted_ui: list[str] = []
    for line in ui_lines:
        evs = splitter.feed(line)
        emitted_ui.extend(t for k, t in evs if k == "ui_chunk")

    end_evs = splitter.feed(":::end\n")
    assert ("ui_end", "") in end_evs
    assert splitter.phase == "tail"

    # 3. Tail prose streams immediately with 0 buffering even with `<`, `>`, `:`
    tail_chunk = "首选 [#1] 乌龙茶（价钱<15元，甜度 < 30，A > B，比例 1:2），确认后仅加入购物车，不会自动下单或付款。"
    assert splitter.feed(tail_chunk) == [("tail_md", tail_chunk)]
    assert splitter.finalize() == []

    joined_ui = "".join(emitted_ui)
    assert ":::iui" not in joined_ui
    assert ":::end" not in joined_ui
    assert ":::js" in joined_ui and "<Box" in joined_ui and "</Box>" in joined_ui


def test_single_stream_interleaved_splitter_char_by_char_and_fallback_js():
    sample = (
        "开场：价钱<15元，甜度 < 30，A > B，比例 1:2。\n"
        ":::iui\n"
        ":::js\nconst [x, setX] = useState(1);\n:::\n"
        "<Box surface=\"card\"><Button label=\"点我\" onClick={() => setX(2)} /></Box>\n"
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
    assert "<Box" in ui1 and "</Box>" in ui1
    assert tail1 == "收尾：[#1] 合计 ¥4.50（价钱<15）。"

    # Fallback when model omits :::iui and starts directly with line-start :::js
    fallback_sample = (
        "开场：甜度 < 30。\n"
        ":::js\nconst a = 1;\n:::\n"
        "<Box surface=\"card\"><Text>{a}</Text></Box>\n"
        "收尾：[#1] 合计 ¥4.50。"
    )
    s2 = SingleStreamInterleavedSplitter()
    evs2 = s2.feed(fallback_sample) + s2.finalize()
    assert "甜度 < 30" in "".join(t for k, t in evs2 if k == "lead_md")
    assert "<Box" in "".join(t for k, t in evs2 if k == "ui_chunk")
    assert "合计 ¥4.50" in "".join(t for k, t in evs2 if k == "tail_md")


def test_build_single_stream_prompt_and_urlopen_monkeypatch_compat(monkeypatch):
    from urllib import request as urllib_request

    draft = {
        "draftId": "drf-p1",
        "draftHash": "h-p1",
        "planTitle": "象限选茶",
        "totalCent": 450,
        "totalYuan": "¥4.50",
        "budgetCent": 1500,
        "items": [{"slot": 1, "skuId": "sku-1", "title": "东方树叶", "priceCent": 450, "priceYuan": "¥4.50", "available": 8, "quantity": 1}],
    }
    auth = build_authority_from_locked_draft(draft)
    prompt = build_single_stream_interleaved_prompt("画一个价格和甜度分布象限图", draft, auth)
    assert ":::iui" in prompt and ":::end" in prompt
    assert 'mode="quadrant"' in prompt
    assert "¥4.50" in prompt
    assert "确认后仅加入购物车，不会自动下单或付款。" in prompt

    # Verify monkeypatching urllib.request.urlopen still intercepts health/verify/push/dispose cleanly
    called_urls: list[str] = []

    class _FakeResp:
        status = 200

        def __init__(self, payload: dict):
            self._raw = __import__("json").dumps(payload).encode("utf-8")

        def read(self):
            return self._raw

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

    def _fake_urlopen(req, timeout=None):
        url = req.full_url if hasattr(req, "full_url") else str(req)
        called_urls.append(url)
        if url.endswith("/api/health"):
            return _FakeResp({"ok": True})
        if url.endswith("/api/compile/session/verify"):
            return _FakeResp({"ok": True, "executesModelJs": False})
        return _FakeResp({"program": {"programVersion": 1, "code": "ok"}})

    monkeypatch.setattr(urllib_request, "urlopen", _fake_urlopen)
    assert compiler_available() is True
    assert verify_program_in_quickjs({"code": "ok"}, auth)["ok"] is True
    cli = IncrementalCompileClient("s1", "c1", "m1")
    assert cli.push_chunk("<Box />", is_final=True)["program"]["programVersion"] == 1
    cli.dispose()
    assert len(called_urls) == 4


def test_protocol_spec_ssot_matches_genui_engine_and_drives_python_whitelist():
    from pathlib import Path

    from app.intelligent_ui import (
        SINGLE_STREAM_COMPONENT_WHITELIST,
        load_protocol_spec,
    )

    repo_root = Path(__file__).resolve().parents[2]
    engine_spec_path = repo_root / "genui-engine" / "protocol" / "spec.json"
    python_spec_path = repo_root / "ai-service" / "app" / "iui_protocol_spec.json"

    assert engine_spec_path.exists()
    assert python_spec_path.exists()
    assert python_spec_path.read_text(encoding="utf-8") == engine_spec_path.read_text(encoding="utf-8")

    spec = load_protocol_spec()
    assert spec["schemaVersion"] == "iui-protocol-spec/1.0"
    assert len(spec["components"]) == 40
    assert [h["name"] for h in spec["fnHelpers"]] == [
        "clamp",
        "percent",
        "round",
        "formatYuan",
        "sum",
        "stats",
        "groupBy",
        "sortBy",
    ]

    # Prompt whitelist dynamically reflects spec.json props & Fn.* helpers
    assert "spec.json" in SINGLE_STREAM_COMPONENT_WHITELIST
    for helper in spec["fnHelpers"]:
        assert helper["signature"] in SINGLE_STREAM_COMPONENT_WHITELIST
    assert "`selectedLabel`" in SINGLE_STREAM_COMPONENT_WHITELIST
    assert "`quadrantLabels`" in SINGLE_STREAM_COMPONENT_WHITELIST

    prompt = build_intelligent_ui_prompt("帮我做个预算滑块", has_candidates=True)
    assert "Fn.formatYuan" in prompt
    assert "Fn.sortBy" in prompt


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


def test_openui_lang_single_stream_prompt_and_splitter():
    from app.intelligent_ui import (
        OPENUI_LANG_EXEMPLAR_BUDGET,
        SingleStreamInterleavedSplitter,
        build_openui_lang_single_stream_prompt,
        has_valid_openui_root,
    )

    draft = {
        "draftId": "d-openui",
        "planTitle": "30元夜宵搭配",
        "totalCent": 2590,
        "totalYuan": "¥25.90",
        "budgetMaxCent": 3000,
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
            },
        ],
    }
    auth = build_authority_from_locked_draft(draft)
    prompt = build_openui_lang_single_stream_prompt("我有30元预算买泡面和无糖乌龙茶", draft, auth)
    assert "root = Stack([" in prompt
    assert "CampusProductRow(" in prompt
    assert "VisualCardBlock(" in prompt
    assert 'BoldText("text"' in prompt
    assert "SingleStackedBarChart(" in prompt
    assert "sugarScore" in prompt and "caffeineScore" in prompt
    assert "@Yuan(" in prompt
    assert "sku-1" in prompt and "sku-2" in prompt

    cmp_prompt = build_openui_lang_single_stream_prompt(
        "对比几款无糖饮料的咖啡因和性价比",
        {**draft, "budgetMaxCent": 0},
        build_authority_from_locked_draft({**draft, "budgetMaxCent": 0}),
    )
    assert "RadarChart(" in cmp_prompt and "RadialChart(" in cmp_prompt

    grp_prompt = build_openui_lang_single_stream_prompt("我们宿舍4个人买夜宵怎么分摊", draft, auth)
    assert "Steps(" in grp_prompt and "@Div(" in grp_prompt

    splitter = SingleStreamInterleavedSplitter()
    events = splitter.feed(OPENUI_LANG_EXEMPLAR_BUDGET)
    events.extend(splitter.finalize())
    ui_chunks = [p for k, p in events if k == "ui_chunk"]
    assert len(ui_chunks) >= 5, "OpenUI Lang should stream line-by-line"
    assert has_valid_openui_root(splitter.ui_source)
    assert "确认后仅加入购物车" in splitter.tail_source




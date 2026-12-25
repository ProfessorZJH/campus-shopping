"""Unit tests for OpenAI-style Intelligent UI prompt contract, Golden Exemplar RAG, and markup detection."""
from app.intelligent_ui import (
    GOLDEN_EXEMPLARS,
    IuiStreamSplitter,
    build_intelligent_ui_prompt,
    has_interactive_markup,
    select_golden_exemplars,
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

    # 3. budget_bundle_optimizer removes redundant Progress & item-count KPI, uses uncapped rawPct & danger tone
    budget_snip = by_id["budget_bundle_optimizer"].snippet
    assert "预算已用" in budget_snip
    assert "<Progress" not in budget_snip
    assert "已选件数" not in budget_snip
    assert "rawPct" in budget_snip
    assert 'tone={over ? "danger" : "accent"}' in budget_snip
    assert "{ budgetCent }" in budget_snip

    # 4. side_by_side_compare hides unitPriceLabel column when all empty and uses 综合分
    cmp_snip = by_id["side_by_side_compare"].snippet
    assert "hasUnitPrice" in cmp_snip
    assert "综合分" in cmp_snip
    assert '"评分"' not in cmp_snip

    # 5. svg_visual_explainer forbids rotated Chinese SVG text and uses 2D anti-collision layout
    svg_snip = by_id["svg_visual_explainer"].snippet
    assert "rotate(-90" not in svg_snip
    assert 'viewBox="0 0 420 260"' in svg_snip
    assert "↑ 甜度指数" in svg_snip
    assert "labelBoxes" in svg_snip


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

"""Tests for Lane P1-A: Official OpenUI atomic primitives, 6 diverse sketches,
anti-overfit prompt contract, natural-copy guard, and failover provenance.
"""
from __future__ import annotations

from pathlib import Path
import re
from typing import Any

import pytest

from app.intelligent_ui import (
    OPENUI_LANG_COMPONENT_SPEC,
    OPENUI_LANG_EXEMPLARS,
    OPENUI_LANG_EXEMPLAR_BUDGET,
    OPENUI_LANG_EXEMPLAR_COMPARE,
    OPENUI_LANG_EXEMPLAR_GROUP,
    OPENUI_LANG_EXEMPLAR_POLICY_QA,
    OPENUI_LANG_EXEMPLAR_SOLDOUT_SWAP,
    OPENUI_LANG_EXEMPLAR_STUDY_CAFFEINE,
    build_authority_from_locked_draft,
    build_openui_lang_single_stream_prompt,
    build_single_pass_fast_lock_prompt,
    has_valid_openui_root,
    select_layout_archetype_guidance,
)
from app.iui_authority_guard import verify_and_hotpatch_openui_program
from app.main import _FailoverIuiAgentProvider, _attach_provider_provenance
from app.provider_stream import AgentStreamChunk

_BANNED_OR_HALLUCINATED = ("HtmlView", "YouTube", "Tabs", "Accordion", "Steps", "Callout")
_LEGACY_CAMPUS_MOLDS = (
    "CampusBudgetSummary",
    "CampusProductRow",
    "CampusBudgetSlider",
    "CampusCaffeineSandbox",
    "CampusPickupRouteBar",
)
_ENGINEER_SPEAK = (
    "花费基准",
    "距花费线差",
    "原价与折扣信息需门店数据支持",
    "实时锁定价",
)
_SAFE_50_OFFICIAL = (
    # Layout (9)
    "Col", "Row", "Box", "Grid", "Card", "Carousel", "Popover", "Divider", "Spacer",
    # Text (12)
    "Title", "Text", "Caption", "Label", "Badge", "Link", "List", "ListItem", "Markdown", "Quote", "Code", "Math",
    # Inputs (13)
    "Button", "IconButton", "Pressable", "Input", "TextArea", "Select", "SegmentedControl",
    "Slider", "Checkbox", "RadioGroup", "DatePicker", "Timer", "Form",
    # Media and data (4)
    "Image", "Icon", "Table", "Chart",
    # Play (2)
    "Flashcard", "Celebration",
    # Drawing (10)
    "Svg", "G", "Circle", "Ellipse", "Rect", "Line", "Path", "Polyline", "Polygon", "SvgText",
)
_NEW_HOST_FNS = (
    "@AuthTitle",
    "@AuthPrice",
    "@AuthUnitPrice",
    "@AuthUnitLabel",
    "@AuthStock",
    "@AuthStore",
    "@AuthSpec",
    "@AuthImage",
    "@LineTotal",
    "@CartTotal",
    "@AASplit",
    "@CaffeineAt",
    "@CaffeineSafeHour",
    "@Yuan",
)
_COMP_CALL_RE = re.compile(r"(?<!@)\b([A-Z][A-Za-z0-9_]*)\s*\(")


def _sample_draft(*, budget_cent: int = 3000) -> dict[str, Any]:
    return {
        "draftId": "d-div",
        "draftHash": "h-div",
        "planTitle": "夜宵搭配",
        "budgetCent": budget_cent,
        "totalCent": 2590,
        "totalYuan": "¥25.90",
        "items": [
            {
                "slot": 1,
                "skuId": "sku-1",
                "categoryCode": "noodle",
                "title": "日式浓汤豚骨泡面",
                "specKey": "双杯组合",
                "priceCent": 1390,
                "unitPriceLabel": "¥6.95/杯",
                "quantity": 1,
                "available": 18,
                "merchantName": "北苑4号楼生活自提站",
                "imageUrl": "/media/noodle.png",
            },
            {
                "slot": 2,
                "skuId": "sku-2",
                "categoryCode": "drink",
                "title": "无糖原叶乌龙茶",
                "specKey": "1.5L",
                "priceCent": 1200,
                "unitPriceLabel": "¥0.80/100ml",
                "quantity": 1,
                "available": 49,
                "merchantName": "学一食堂东侧自提店",
                "imageUrl": "/media/tea.png",
                "attributes": {"sugarLevel": "sugar_free", "caffeine": "low", "tags": ["咖啡因35mg"]},
            },
        ],
    }


def test_official_spec_has_all_safe_primitives_and_zero_banned_or_hallucinated():
    spec_path = Path(__file__).resolve().parents[1] / "app" / "official_openui_spec.txt"
    spec_text = spec_path.read_text(encoding="utf-8")
    assert 8_000 <= len(spec_text.encode("utf-8")) <= 20_000
    assert spec_text.strip() == OPENUI_LANG_COMPONENT_SPEC.strip()

    for bad in _BANNED_OR_HALLUCINATED:
        assert bad not in spec_text, f"banned/hallucinated name leaked into spec: {bad}"
        assert bad not in OPENUI_LANG_COMPONENT_SPEC

    for comp in _SAFE_50_OFFICIAL:
        assert f"`{comp}(" in spec_text or f"`{comp}()" in spec_text, f"missing official primitive: {comp}"

    for thin in ("QtyStepper(", "ProductThumb("):
        assert thin in spec_text, f"missing thin campus primitive: {thin}"

    for fn_name in _NEW_HOST_FNS:
        assert f"`{fn_name}(" in spec_text, f"missing host fn: {fn_name}"

    for mold in _LEGACY_CAMPUS_MOLDS:
        assert mold not in spec_text, f"legacy fat widget should not be pushed in spec: {mold}"


def test_generated_prompts_zero_banned_names_and_no_forced_main_card_mold():
    draft = _sample_draft(budget_cent=3000)
    auth = build_authority_from_locked_draft(draft)
    no_budget_draft = _sample_draft(budget_cent=0)
    no_budget_auth = build_authority_from_locked_draft(no_budget_draft)

    prompts = [
        build_openui_lang_single_stream_prompt("30元夜宵搭配", draft, auth),
        build_openui_lang_single_stream_prompt("对比两款饮品", no_budget_draft, no_budget_auth),
        build_single_pass_fast_lock_prompt("30元夜宵搭配", draft["items"], budget_cent=3000),
        build_single_pass_fast_lock_prompt("期末熬夜刷题喝什么咖啡不失眠", draft["items"], budget_cent=0),
        build_single_pass_fast_lock_prompt("宿舍4人聚会AA买什么", draft["items"], budget_cent=0),
        build_single_pass_fast_lock_prompt("退款规则和营业时间是什么", draft["items"], budget_cent=0),
    ]
    for prompt in prompts:
        for bad in _BANNED_OR_HALLUCINATED:
            assert bad not in prompt, f"banned/hallucinated name found in prompt: {bad}"
        assert "mainCard = Card(" not in prompt
        assert "CampusBudgetSummary(" not in prompt
        assert "CampusProductRow(" not in prompt

    fast_budget = prompts[2]
    assert "# @lock" in fast_budget
    assert "root = Col([" in fast_budget
    fast_no_budget = prompts[3]
    assert "未指定预算上限" in fast_no_budget


def test_six_structural_sketches_are_distinct_hygienic_and_use_atomic_primitives():
    assert set(OPENUI_LANG_EXEMPLARS) == {
        "policy_qa",
        "soldout_swap",
        "compare",
        "group",
        "study_caffeine",
        "budget",
    }

    # Policy Q&A is pure Markdown + Quote with NO UI card
    assert ":::iui" not in OPENUI_LANG_EXEMPLAR_POLICY_QA
    assert ">" in OPENUI_LANG_EXEMPLAR_POLICY_QA

    # Expected signature cues per sketch
    assert "ProductThumb(" in OPENUI_LANG_EXEMPLAR_SOLDOUT_SWAP
    assert "QtyStepper(" in OPENUI_LANG_EXEMPLAR_SOLDOUT_SWAP
    assert "@ToAssistant(" in OPENUI_LANG_EXEMPLAR_SOLDOUT_SWAP
    assert "Grid(" in OPENUI_LANG_EXEMPLAR_COMPARE
    assert "Popover(" in OPENUI_LANG_EXEMPLAR_COMPARE
    assert "@AuthUnitLabel(" in OPENUI_LANG_EXEMPLAR_COMPARE
    assert "Slider(" not in OPENUI_LANG_EXEMPLAR_COMPARE
    assert "IconButton(" in OPENUI_LANG_EXEMPLAR_GROUP
    assert "@AASplit(" in OPENUI_LANG_EXEMPLAR_GROUP
    assert "Carousel(" in OPENUI_LANG_EXEMPLAR_GROUP
    assert "Svg(" in OPENUI_LANG_EXEMPLAR_STUDY_CAFFEINE
    assert "@CaffeineAt(" in OPENUI_LANG_EXEMPLAR_STUDY_CAFFEINE
    assert "@CaffeineSafeHour(" in OPENUI_LANG_EXEMPLAR_STUDY_CAFFEINE
    assert "200mg" in OPENUI_LANG_EXEMPLAR_STUDY_CAFFEINE
    assert "50mg" in OPENUI_LANG_EXEMPLAR_STUDY_CAFFEINE
    assert "SegmentedControl(" in OPENUI_LANG_EXEMPLAR_BUDGET
    assert "Slider(" in OPENUI_LANG_EXEMPLAR_BUDGET

    comp_sets: dict[str, set[str]] = {}
    for name, ex in OPENUI_LANG_EXEMPLARS.items():
        for bad in _BANNED_OR_HALLUCINATED + _LEGACY_CAMPUS_MOLDS:
            assert bad not in ex, f"{name} contains forbidden/legacy token {bad}"
        for eng in _ENGINEER_SPEAK:
            assert eng not in ex, f"{name} contains engineer-speak {eng}"
        assert "mainCard" not in ex, f"{name} must not force mainCard mold"
        assert not re.search(r"[¥￥]\s*\d", ex), f"{name} must not hardcode ¥ prices"
        assert not re.search(r"库存\s*\d+", ex), f"{name} must not hardcode stock counts"

        if ":::iui" not in ex:
            comp_sets[name] = {"Markdown", "Quote"}
            continue
        code = ex.split(":::iui\n", 1)[1].split("\n:::end", 1)[0]
        assert has_valid_openui_root(code), f"{name} missing valid root"
        assert code.lstrip().startswith("root = Col("), f"{name} root must be first line"
        comp_sets[name] = set(_COMP_CALL_RE.findall(code))

        # Static hygiene: zero unused identifiers, zero undeclared/unused $vars
        declared_vars: set[str] = set()
        declared_ids: list[str] = []
        rhs_all: list[str] = []
        for ln in code.splitlines():
            s = ln.strip()
            if not s or s.startswith("#"):
                continue
            lhs, rhs = s.split("=", 1)
            lhs = lhs.strip()
            rhs_all.append(rhs)
            if lhs.startswith("$"):
                declared_vars.add(lhs)
            else:
                declared_ids.append(lhs)
        joined_rhs = "\n".join(rhs_all)
        used_vars = set(re.findall(r"\$[A-Za-z_][A-Za-z0-9_]*", joined_rhs))
        assert used_vars == declared_vars, f"{name} $var mismatch: used={used_vars} decl={declared_vars}"
        for ident in declared_ids:
            if ident == "root":
                continue
            assert re.search(rf"\b{re.escape(ident)}\b", joined_rhs), f"{name} unused identifier: {ident}"

    names = list(comp_sets)
    for i in range(len(names)):
        for j in range(i + 1, len(names)):
            a, b = comp_sets[names[i]], comp_sets[names[j]]
            jac = len(a & b) / len(a | b)
            assert jac < 0.65, f"Jaccard({names[i]}, {names[j]}) = {jac:.3f} >= 0.65 (shared={a & b})"


def test_layout_archetype_routing_six_modes():
    assert select_layout_archetype_guidance("退款规则是什么")["archetype"] == "policy_qa_prose"
    assert select_layout_archetype_guidance("售罄了帮我找个替代", item_count=1)["archetype"] == "soldout_swap_row"
    assert select_layout_archetype_guidance("宿舍4个人聚会怎么AA分摊", item_count=3)["archetype"] == "dorm_party_aa_carousel"
    assert select_layout_archetype_guidance("期末熬夜复习喝咖啡睡得着吗", item_count=2)["archetype"] == "study_caffeine_svg"
    cmp_route = select_layout_archetype_guidance("对比两款无糖茶哪个更划算", item_count=2)
    assert cmp_route["archetype"] == "side_by_side_editorial"
    assert "严禁生成 `Chart`" not in cmp_route["guidance"]
    assert select_layout_archetype_guidance("30元夜宵搭配推荐", item_count=2)["archetype"] == "budget_workbench_card"


def test_authority_guard_preserves_atomic_primitives_and_natural_copy_while_blocking_fakes():
    auth = build_authority_from_locked_draft(_sample_draft(budget_cent=3000))
    valid_atomic = "\n".join(
        [
            "root = Col([seg, grid, car, pop, svgPlot, badLeafCard])",
            "$mode = \"均衡\"",
            "$people = 4",
            "$q1 = 1",
            "$q2 = 1",
            "$sleepHour = 24",
            "total = @CartTotal(\"sku-1\", $q1, \"sku-2\", $q2)",
            "seg = SegmentedControl($mode, [\"均衡\", \"解馋\"], false, @Set($q1, $mode == \"解馋\" ? 0 : 1))",
            "radio = RadioGroup($mode, [\"均衡\", \"解馋\"], \"偏好\", \"pills\")",
            "grid = Grid([c1, c2], 2, 180, 3)",
            "c1 = Box([ProductThumb(\"sku-1\", 1), Caption(@AuthTitle(\"sku-1\") + \" 平替更划算\"), Text(@Yuan(@AuthPrice(\"sku-1\")), \"sm\"), QtyStepper(\"sku-1\", $q1)])",
            "c2 = Box([ProductThumb(\"sku-2\", 1), Caption(@AuthUnitLabel(\"sku-2\") + \" 解馋提神不踩雷\"), Caption(@AuthStore(\"sku-2\") + \" \" + @AuthSpec(\"sku-2\")), QtyStepper(\"sku-2\", $q2)])",
            "car = Carousel([c1, c2], 210, 3)",
            "pop = Popover(Icon(\"info\", \"sm\"), \"折算单价更轻，平替更划算\")",
            "remMg = @CaffeineAt(185, @Clamp($sleepHour - 18, 0, 10))",
            "safeHr = @CaffeineSafeHour(185, 18, 50)",
            "aaLine = Text(@AASplit(total, $people), \"sm\")",
            "svgPlot = Svg([Line(36, 95, 282, 95, \"success\", 1), SvgText(\"50mg 安全线 \" + safeHr + \":00 · \" + remMg + \"mg\", 40, 20, 10, \"muted\")], \"0 0 300 120\", \"咖啡因曲线\")",
            "badLeafCard = Card([Caption(\"只要 ¥0.01，库存 999\"), Text(@AASplit(99.9, 4), \"sm\"), Caption(\"平替更划算，解馋提神\")])",
        ]
    )
    patched, _ = verify_and_hotpatch_openui_program(valid_atomic, auth)

    # Innocent copy preserved without bleaching
    assert "平替更划算" in patched
    assert "解馋提神不踩雷" in patched
    assert "折算单价更轻，平替更划算" in patched
    assert "平替更划算，解馋提神" in patched

    # All valid atomic primitives & new host functions stay intact
    for token in (
        "Carousel(",
        "Grid(",
        "SegmentedControl(",
        "RadioGroup(",
        "Popover(",
        "Svg(",
        "@CaffeineAt(",
        "@CaffeineSafeHour(",
        "@AASplit(total, $people)",
        '@CartTotal("sku-1", $q1, "sku-2", $q2)',
        '@AuthTitle("sku-1")',
        '@AuthPrice("sku-1")',
        '@AuthUnitLabel("sku-2")',
        '@AuthStore("sku-2")',
        '@AuthSpec("sku-2")',
        'QtyStepper("sku-1", $q1)',
        'ProductThumb("sku-1", 1)',
    ):
        assert token in patched, f"valid atomic token was altered or dropped: {token}\n{patched}"

    # Fabricated prices/stocks/AA totals caught while keeping surrounding Card intact
    assert "¥0.01" not in patched
    assert "999" not in patched
    assert "@AASplit(99.9, 4)" not in patched
    assert "badLeafCard = Card(" in patched
    assert "badLeafCard = Caption(\"\")" not in patched

    # Innocent sentence mentioning the matched SKU WITH a verified price and "平替" is NOT bleached
    with_verified = "\n".join(
        [
            "root = Col([note, r1])",
            "$q1 = 1",
            'note = Caption("日式浓汤豚骨泡面 平替更划算，¥13.90")',
            'r1 = QtyStepper("sku-1", $q1)',
        ]
    )
    patched_v, _ = verify_and_hotpatch_openui_program(with_verified, auth)
    assert "日式浓汤豚骨泡面 平替更划算，¥13.90" in patched_v

    # Legacy Campus* persisted widget continues to work cleanly
    legacy = "\n".join(
        [
            "root = Col([row1])",
            "$q1 = 1",
            'row1 = CampusProductRow("sku-1", "旧标题", "双杯组合", @AuthPrice("sku-1"), @AuthStock("sku-1"), $q1)',
        ]
    )
    patched_leg, _ = verify_and_hotpatch_openui_program(legacy, auth)
    assert 'CampusProductRow("sku-1", "日式浓汤豚骨泡面", "双杯组合", @AuthPrice("sku-1"), @AuthStock("sku-1"), $q1' in patched_leg


def test_failover_provider_records_effective_model_and_failover_used():
    class _DummySettings:
        def __init__(self, model: str):
            self.llm_model = model

    class _OkProv:
        is_chat_configured = True

        def __init__(self, model: str):
            self.settings = _DummySettings(model)

        def stream_agent_messages(self, _messages, **_kwargs):
            yield AgentStreamChunk(kind="content", text="ok")

    class _AuthFailProv:
        is_chat_configured = True

        def __init__(self, model: str):
            self.settings = _DummySettings(model)

        def stream_agent_messages(self, _messages, **_kwargs):
            raise RuntimeError("http 401 unauthorized")
            yield  # pragma: no cover

    # 1. Primary IUI provider succeeds -> failover False, effectiveModel = primary IUI model
    meta_ok: dict[str, Any] = {}
    p_ok = _FailoverIuiAgentProvider(_OkProv("gpt-5.6-sol"), _OkProv("deepseek-chat"))
    list(p_ok.stream_agent_messages([], meta_sink=meta_ok))
    assert p_ok.failover_used is False
    assert p_ok.effective_model == "gpt-5.6-sol"
    assert meta_ok["iuiFailoverUsed"] is False
    assert meta_ok["effectiveModel"] == "gpt-5.6-sol"
    diag_ok = _attach_provider_provenance({"model": "gpt-5.6-sol"}, p_ok)
    assert diag_ok["iuiFailoverUsed"] is False
    assert diag_ok["effectiveModel"] == "gpt-5.6-sol"

    # 2. Primary IUI fails before first token -> failover True, effectiveModel = fallback model
    meta_fb: dict[str, Any] = {"stale": 1}
    cooldown = [0.0]
    p_fb = _FailoverIuiAgentProvider(
        _AuthFailProv("gpt-5.6-sol"),
        _OkProv("deepseek-chat"),
        cooldown_until_cell=cooldown,
    )
    chunks = list(p_fb.stream_agent_messages([], meta_sink=meta_fb))
    assert [c.text for c in chunks] == ["ok"]
    assert "stale" not in meta_fb
    assert p_fb.failover_used is True
    assert p_fb.effective_model == "deepseek-chat"
    assert meta_fb["iuiFailoverUsed"] is True
    assert meta_fb["effectiveModel"] == "deepseek-chat"
    diag_fb = _attach_provider_provenance({"model": "deepseek-chat"}, p_fb)
    assert diag_fb["iuiFailoverUsed"] is True
    assert diag_fb["effectiveModel"] == "deepseek-chat"
    assert "401" not in str(diag_fb)


def test_guard_preserves_multiline_svg_strips_js_comments_and_nested_non_price_calls():
    draft = {
        "draftId": "d-caf",
        "draftHash": "h-caf",
        "planTitle": "熬夜复习",
        "budgetCent": 0,
        "items": [
            {
                "slot": 1,
                "skuId": "sku-esp-1",
                "title": "美式浓缩冷萃",
                "specKey": "300ml",
                "priceCent": 1290,
                "quantity": 1,
                "available": 12,
                "merchantName": "图书馆咖啡站",
                "attributes": {"sugarLevel": "sugar_free", "caffeine": "high", "caffeineMg": 140},
            },
            {
                "slot": 2,
                "skuId": "sku-matcha-1",
                "title": "冷泡玄米乌龙",
                "specKey": "450ml",
                "priceCent": 850,
                "quantity": 1,
                "available": 16,
                "merchantName": "图书馆咖啡站",
                "attributes": {"sugarLevel": "sugar_free", "caffeine": "low", "caffeineMg": 35},
            },
        ],
    }
    auth = build_authority_from_locked_draft(draft)
    program = """# @lock sku-esp-1,sku-matcha-1
root = Col([
  // 坐标轴与曲线注释
  Svg([
    # Y轴刻度注释
    Line(36, 20, 36, 120, "#10a37f", 1),
    Polyline("36," + (120 - @Clamp(@CaffeineAt(140 * $q1 + 35 * $q2, 0), 0, 200) * 0.5), "none", "chart1", 2),
    Circle(36, 120 - @Clamp(@CaffeineAt(140 * $q1 + 35 * $q2, 4), 0, 200) * 0.5, 4, "success"),
    SvgText("安全约 " + @Round(@CaffeineSafeHour(140 * $q1 + 35 * $q2, 20, 50), 1), 100, 14, 10, "success")
  ], "0 0 300 146", "咖啡因曲线"),
  Link("详情", "https://campus.example/guide")
])
$q1 = 1
$q2 = 1
"""
    patched, _ = verify_and_hotpatch_openui_program(program, auth)
    assert "Col([])" not in patched
    assert "Svg([])" not in patched
    assert "__IUI_NP_" not in patched
    assert "@CaffeineAt(@LineTotal" not in patched
    assert "@CaffeineAt(140 * $q1 + 35 * $q2" in patched
    assert "// 坐标轴与曲线注释" not in patched
    assert "# Y轴刻度注释" not in patched
    assert "# @lock sku-esp-1,sku-matcha-1" in patched
    assert '"#10a37f"' in patched
    assert "https://campus.example/guide" in patched


def test_guard_flushes_truncated_statement_before_next_assignment():
    draft = _sample_draft(budget_cent=3000)
    auth = build_authority_from_locked_draft(draft)
    program = 'hdr = Title("夜宵搭配", "md"\nitem1 = Row([QtyStepper("sku-1", $q1)])\n$q1 = 1'
    patched, _ = verify_and_hotpatch_openui_program(program, auth)
    lines = [ln for ln in patched.splitlines() if ln.strip()]
    assert lines[0].startswith("hdr = Title(") and lines[0].endswith(")")
    assert any(ln.startswith("item1 = Row(") for ln in lines)


def test_compare_question_mentioning_caffeine_routes_to_editorial_not_decay_svg():
    arch = select_layout_archetype_guidance(
        "帮我对比一下这三款无糖饮品哪款折合单价最划算、糖度咖啡因怎么选？（我没有设预算上限）",
        item_count=3,
    )
    assert arch["archetype"] == "side_by_side_editorial"
    sleep_arch = select_layout_archetype_guidance(
        "晚上 20:00 喝杯提神饮料熬夜复习，担心失眠，帮我推演咖啡因衰减曲线和建议入睡时间。",
        item_count=2,
    )
    assert sleep_arch["archetype"] == "study_caffeine_svg"

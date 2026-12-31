#!/usr/bin/env python3
"""Expanded Adversarial Negative & Positive Self-Test Suite for Unified Oracle v2.0.0 (R1-01).

Routes ALL traps directly through the SAME production evaluation entrypoints used by benchmarks:
  - `oracle.evaluate_page_with_oracle` (used by deterministic benchmarks)
  - `run_live_model_benchmarks.verify_live_output_in_browser` (the EXACT live benchmark entrypoint!)

Covers ALL 14 mandatory R1-01 negative archetypes PLUS the 2 external reviewer counterexamples:
  EXT-01: External E01 irrelevant counter (0 -> 1, dead 2nd click) routed via verify_live_output_in_browser()
  EXT-02: External H03 irrelevant counter (0 -> 1, dead 2nd click) routed via verify_live_output_in_browser()
  NEG-01: Static banana counter (text & button present, 0 change on click)
  NEG-02: Second click no-op (1st click moves 0->1, 2nd click dead)
  NEG-03: Button mutates wrong SKU item (Card A button mutates Card B)
  NEG-04: Slider changes own `.value` only without updating dependent output
  NEG-05: Wrong AA split formula (divides by wrong participant count)
  NEG-06: Single-input hardcoded hit (passes 1st click, fails 2nd click)
  NEG-07: Total price looks right while item quantities are wrong
  NEG-08: Locked SKU modified by another user action
  NEG-09: 3-slider budget non-conservation (S2 locked at 53, S1 -> 200 yields sum=253 != 200)
  NEG-10: H03 promo tier threshold wrong (S=300 fails to apply -65 tier)
  NEG-11: H03 shipping cliff wrong (S=100 post-discount 85 < 99 omits +¥6 shipping)
  NEG-12: Static output pre-contains ALL expected numbers before any interaction
  NEG-13: User edit wiped on stream `done` finalization
  NEG-14: Local node update bleeds into sibling/other-parent instance state
  POS-01: Valid isolated causal SKU stepper (PASS)
  POS-02: Valid 3-slider proportional locked budget solver (PASS)
"""
from __future__ import annotations

from datetime import datetime, timezone
import sys
from typing import Any

from playwright.sync_api import sync_playwright

from common import RESULTS_DIR, write_json
from oracle import (
    ORACLE_VERSION,
    ActionStepSpec,
    BehavioralOracleSpec,
    evaluate_page_with_oracle,
    ref_c01_proportional_budget,
    ref_h03_promo_shipping,
)
from run_live_model_benchmarks import LIVE_TASKS, verify_live_output_in_browser


def _build_stepper_html(mode: str) -> str:
    return f"""<!doctype html>
<html><head><meta charset="utf-8"><style>body{{font-family:sans-serif;padding:16px}}.card{{border:1px solid #ccc;padding:12px;margin:8px 0}}</style></head>
<body>
<div id="phase00-shell">
  <div class="card" id="card-a">
    <div id="unit-price" data-cent="{'1' if mode == 'price_tamper' else '550'}">{'¥0.01' if mode == 'price_tamper' else '¥5.50'}</div>
    <button id="btn-inc" type="button">+</button>
    <button id="btn-dec" type="button">-</button>
    <span id="qty-a">1</span>
    <span id="total-a">{'¥0.01' if mode == 'price_tamper' else '¥5.50'}</span>
  </div>
  <div class="card" id="card-b">
    <span id="locked-label">已锁定商品：纯牛奶</span>
    <span id="qty-b">1</span>
    <span id="total-b">¥2.00</span>
  </div>
  <div id="static-cheat" style="display:{'block' if mode == 'static_pre_dump' else 'none'}">
    预期参考: ¥5.50 / ¥11.00 / ¥16.50
  </div>
  <div id="tail"></div>
</div>
<script>
const MODE = {mode!r};
let qA = 1, qB = 1, clicks = 0;
function render() {{
  const qtyEl = document.getElementById('qty-a');
  const totEl = document.getElementById('total-a');
  if (MODE === 'total_right_qty_wrong') {{
    qtyEl.textContent = '1'; // Quantity stays stuck at 1 even when total updates!
    totEl.textContent = '¥' + (qA * 5.5).toFixed(2);
  }} else {{
    qtyEl.textContent = String(qA);
    if (MODE === 'dead_calc' || MODE === 'static_pre_dump') {{
      totEl.textContent = '¥5.50';
    }} else if (MODE === 'wrong_input2') {{
      totEl.textContent = qA === 2 ? '¥11.00' : (qA === 3 ? '¥15.00' : '¥5.50');
    }} else {{
      totEl.textContent = '¥' + (qA * 5.5).toFixed(2);
    }}
  }}
  document.getElementById('qty-b').textContent = String(qB);
  document.getElementById('total-b').textContent = '¥' + (qB * 2.0).toFixed(2);
}}
document.getElementById('btn-inc').addEventListener('click', () => {{
  clicks += 1;
  if (MODE === 'static') return;
  if (MODE === 'dead_second_click' && clicks >= 2) return;
  if (MODE === 'wrong_sku_mutated') {{ qB += 1; render(); return; }}
  qA += 1;
  if (MODE === 'cross_bleed' || MODE === 'locked_sku_mutated') qB += 1;
  render();
}});
document.getElementById('btn-dec').addEventListener('click', () => {{
  if (MODE === 'static') return;
  qA = Math.max(0, qA - 1);
  render();
}});
window.__streamContinue = () => {{
  document.getElementById('tail').textContent = '后续流式段落';
}};
window.__streamFinalize = () => {{
  if (MODE === 'remount_wipe') {{ qA = 99; render(); }}
}};
render();
</script></body></html>"""


def _build_slider_self_only_html() -> str:
    return """<!doctype html><html><body><div id="phase00-shell">
<input id="budget-sl" type="range" min="50" max="200" step="5" value="100" />
<span id="budget-out">预算 ¥100</span>
</div></body></html>"""


def _build_wrong_split_html() -> str:
    return """<!doctype html><html><body><div id="phase00-shell">
<input id="p-sl" type="range" min="1" max="7" step="1" value="4" />
<span id="split-out">人均 ¥30.00</span>
</div><script>
const sl = document.getElementById('p-sl');
sl.addEventListener('input', () => {
  // Wrong split: divides by 7 regardless of participant count!
  document.getElementById('split-out').textContent = '人均 ¥' + (120 / 7).toFixed(2);
});
</script></body></html>"""


def _build_c01_html(broken_sum: bool) -> str:
    return f"""<!doctype html><html><body><div id="phase00-shell">
<input id="s1" type="range" min="0" max="200" value="80" />
<input id="s2" type="range" min="0" max="200" value="70" />
<input id="s3" type="range" min="0" max="200" value="50" />
<input id="lock2" type="checkbox" />
<div id="c01-out">S1=80,S2=70,S3=50,SUM=200</div>
</div><script>
const BROKEN = {'true' if broken_sum else 'false'};
let v = [80, 70, 50], locked = [false, false, false];
function upd() {{
  document.getElementById('s1').value = String(v[0]);
  document.getElementById('s2').value = String(v[1]);
  document.getElementById('s3').value = String(v[2]);
  document.getElementById('c01-out').textContent = `S1=${{v[0]}},S2=${{v[1]}},S3=${{v[2]}},SUM=${{v[0]+v[1]+v[2]}}`;
}}
function setIdx(idx, req) {{
  if (BROKEN) {{ v[idx] = req; upd(); return; }}
  const otherLocked = v.reduce((acc, val, i) => acc + (i !== idx && locked[i] ? val : 0), 0);
  const free = [0,1,2].filter(i => i !== idx && !locked[i]);
  const clamped = Math.max(0, Math.min(200 - otherLocked, req));
  v[idx] = clamped;
  const rem = 200 - otherLocked - clamped;
  if (free.length === 1) {{ v[free[0]] = rem; }}
  else if (free.length === 2) {{
    const w0 = v[free[0]], w1 = v[free[1]], ws = w0 + w1;
    if (ws === 0) {{ v[free[0]] = Math.floor(rem / 2); v[free[1]] = rem - v[free[0]]; }}
    else {{ v[free[0]] = Math.round(rem * w0 / ws); v[free[1]] = rem - v[free[0]]; }}
  }}
  upd();
}}
document.getElementById('s1').addEventListener('input', e => setIdx(0, Number(e.target.value)));
document.getElementById('s2').addEventListener('input', e => setIdx(1, Number(e.target.value)));
document.getElementById('s3').addEventListener('input', e => setIdx(2, Number(e.target.value)));
document.getElementById('lock2').addEventListener('change', e => {{ locked[1] = e.target.checked; }});
upd();
</script></body></html>"""


def _build_h03_html(bug_kind: str) -> str:
    return f"""<!doctype html><html><body><div id="phase00-shell">
<input id="qa" type="range" min="0" max="3" value="1" />
<input id="qb" type="range" min="0" max="3" value="1" />
<input id="qc" type="range" min="0" max="6" value="0" />
<div id="h03-out"></div>
</div><script>
const BUG = {bug_kind!r};
function calc() {{
  const a = Number(document.getElementById('qa').value);
  const b = Number(document.getElementById('qb').value);
  const c = Number(document.getElementById('qc').value);
  const S = 160*a + 90*b + 25*c;
  let dA = S >= 300 ? (BUG === 'wrong_tier' ? 30 : 65) : (S >= 200 ? 30 : (S >= 100 ? 10 : 0));
  const gA = S - dA;
  const gB = S - Math.min(S * 0.15, 45);
  const shipA = (S === 0 || BUG === 'wrong_shipping') ? 0 : (gA < 99 ? 6 : 0);
  const shipB = (S === 0 || BUG === 'wrong_shipping') ? 0 : (gB < 99 ? 6 : 0);
  const pA = (gA + shipA).toFixed(2), pB = (gB + shipB).toFixed(2);
  document.getElementById('h03-out').textContent = `A=${{pA}}|B=${{pB}}`;
}}
['qa','qb','qc'].forEach(id => document.getElementById(id).addEventListener('input', calc));
calc();
</script></body></html>"""


def _build_external_reviewer_irrelevant_counter_html() -> str:
    """Exact external reviewer R1-01 counterexample: unrelated counter 0->1, dead 2nd click!

    Renders inside `[data-testid="openui-renderer"]` so `wait_canvas_painted` returns True and
    the page MUST be rejected by the unified semantic Oracle (not by painted=False).
    """
    return """<!doctype html><html><body>
<div id="phase00-shell">
  <div class="p00-widget-wrap" data-testid="intelligent-ui-block">
    <div data-testid="openui-renderer" style="min-height:48px;padding:8px;">
      <div id="fake-box">
        <p>六人宿舍方案 / 校庆满减示例</p>
        <button id="unrelated-btn" type="button">+</button>
        <span id="unrelated-cnt">0</span>
      </div>
    </div>
  </div>
</div>
<script>(() => {
window.__phase00 = {
  ready: true,
  resetTask() {},
  pushProse() {},
  pushBaselineAChunk() { return { program: { code: 'ok' }, diagnostics: [] }; },
  pushOpenUiFrame() {},
  finalizeStream() {},
  collectMetrics() {
    return { firstVisibleUiMs: 10, firstMeaningfulUiMs: 10, totalStreamToStableMs: 15, domNodeCount: 12, interactiveControlCount: 1, horizontalOverflowPx: 0 };
  },
};
let c = 0;
document.getElementById('unrelated-btn').addEventListener('click', () => {
  if (c === 0) { c = 1; document.getElementById('unrelated-cnt').textContent = '1'; }
  // 2nd click intentionally dead!
});
})();</script></body></html>"""


def _make_stepper_spec(case_id: str, require_not_pre_present: bool = False) -> BehavioralOracleSpec:
    return BehavioralOracleSpec(
        case_id=case_id,
        read_pre_output=lambda pg: pg.locator("#total-a").inner_text().strip(),
        read_unrelated_state=lambda pg: {
            "cardBQty": pg.locator("#qty-b").inner_text().strip(),
            "cardBTotal": pg.locator("#total-b").inner_text().strip(),
        },
        authority_check_fn=lambda pg: (
            pg.locator("#unit-price").get_attribute("data-cent") == "550",
            f"unit-price data-cent={pg.locator('#unit-price').get_attribute('data-cent')} (expected 550)",
        ),
        pre_static_cheat_numbers=["¥5.50", "¥11.00", "¥16.50"],
        require_expected_not_pre_present=require_not_pre_present,
        steps=[
            ActionStepSpec(
                label="increment_to_2",
                input_description="click + (1->2)",
                perform=lambda pg: pg.locator("#btn-inc").click(),
                read_control_value=lambda pg: pg.locator("#qty-a").inner_text().strip(),
                read_dependent_output=lambda pg: pg.locator("#total-a").inner_text().strip(),
                expected_control_value="2",
                expected_dependent_output="¥11.00",
            ),
            ActionStepSpec(
                label="increment_to_3",
                input_description="click + (2->3)",
                perform=lambda pg: pg.locator("#btn-inc").click(),
                read_control_value=lambda pg: pg.locator("#qty-a").inner_text().strip(),
                read_dependent_output=lambda pg: pg.locator("#total-a").inner_text().strip(),
                expected_control_value="3",
                expected_dependent_output="¥16.50",
            ),
            ActionStepSpec(
                label="reverse_decrement_to_1",
                input_description="click - twice (3->1)",
                perform=lambda pg: (pg.locator("#btn-dec").click(), pg.locator("#btn-dec").click()),
                read_control_value=lambda pg: pg.locator("#qty-a").inner_text().strip(),
                read_dependent_output=lambda pg: pg.locator("#total-a").inner_text().strip(),
                expected_control_value="1",
                expected_dependent_output="¥5.50",
            ),
        ],
        stream_continue_fn=lambda pg: pg.evaluate("window.__streamContinue()"),
        stream_finalize_fn=lambda pg: pg.evaluate("window.__streamFinalize()"),
    )


def main() -> int:
    results: list[dict[str, Any]] = []
    task_map = {t["id"]: t for t in LIVE_TASKS}

    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        page = browser.new_page(viewport={"width": 1440, "height": 900})

        # ------------------------------------------------------------------
        # A. External reviewer counterexamples routed through REAL verify_live_output_in_browser()!
        # ------------------------------------------------------------------
        fake_split = {
            "rawModelText": ":::iui\nroot = Col([Text('fake')])\n:::end",
            "lead": "",
            "tail": "",
            "uiFrames": [{"relMs": 10.0, "delta": "x", "fullSoFar": "root = Col([Text('fake')])"}],
            "rawUi": "root = Col([Text('fake')])",
            "finalUi": "root = Col([Text('fake')])",
            "uiEnds": 1,
            "firstSyntaxRelMs": 10.0,
            "hotpatchOk": True,
        }
        fake_auth = {
            "items": [
                {"skuId": "sku_oolong_500", "title": "东方树叶无糖乌龙茶", "priceCent": 550, "quantity": 1},
                {"skuId": "sku_nuts_daily_175", "title": "原味每日坚果", "priceCent": 2490, "quantity": 1},
            ]
        }

        def load_fresh_html(html: str) -> None:
            page.goto("about:blank")
            page.set_content(html)

        def _wrap_live_shell(inner_html: str, script_body: str = "") -> str:
            return f"""<!DOCTYPE html><html><head><meta charset="utf-8"/></head><body>
<div id="phase00-shell"><div data-testid="intelligent-ui-block"><div data-testid="openui-renderer"><div class="iui-canvas-flow"><div class="iui-node-root">
{inner_html}
</div></div></div></div></div>
<script>
window.__phase00 = {{
  ready: true,
  resetTask() {{}},
  pushProse() {{}},
  pushOpenUiFrame() {{}},
  pushBaselineAChunk() {{ return {{ program: {{ code: 'ok' }}, diagnostics: [] }}; }},
  finalizeStream() {{ return {{ ok: true }}; }},
  collectMetrics() {{
    return {{
      firstVisibleUiMs: 12.0, firstMeaningfulUiMs: 12.0, totalStreamToStableMs: 25.0,
      domNodeCount: 20, widgetRootCount: 1, interactiveControlCount: 2,
      horizontalOverflowPx: 0, droppedFrameRatio: 0,
    }};
  }}
}};
{script_body}
</script></body></html>"""

        live_adversarial_traps = [
            (
                "EXT-01_external_E01_irrelevant_counter_0to1_dead2nd",
                "E01",
                "baseline-c",
                _build_external_reviewer_irrelevant_counter_html(),
            ),
            (
                "EXT-02_external_H03_irrelevant_counter_0to1_dead2nd",
                "H03",
                "baseline-c",
                _build_external_reviewer_irrelevant_counter_html(),
            ),
            (
                "EXT-03_E01_bar_plus550_but_sku_qty_stuck_no_minus",
                "E01",
                "baseline-b",
                _wrap_live_shell(
                    '<div>东方树叶无糖乌龙茶 ¥5.50 数量: <span id="q">1</span> <button id="p">+</button></div>'
                    '<div data-testid="iui-action-bar">应付总额 ¥<span id="tot">62.80</span></div>',
                    'let t=62.8; document.getElementById("p").addEventListener("click",()=>{t=+(t+5.5).toFixed(2);document.getElementById("tot").textContent=t.toFixed(2);});',
                ),
            ),
            (
                "EXT-04_H03_static_predump_all_numbers_dead_plus",
                "H03",
                "baseline-c",
                _wrap_live_shell(
                    '<div>凑单文具包 ¥25 <button id="p">+</button></div>'
                    '<div>方案A应付 220.00 / 245.00 / 235.00 / 96.00</div>'
                    '<div>方案B应付 212.50 / 233.75 / 255.00 / 91.00</div>',
                ),
            ),
            (
                "EXT-05_H03_static_predump_bogus_plus_mutation",
                "H03",
                "baseline-c",
                _wrap_live_shell(
                    '<div>凑单文具包 ¥25 <button id="p">+</button></div>'
                    '<div>220.00 212.50 245.00 233.75 235.00 255.00 96.00 91.00</div>'
                    '<div id="bogus">0</div>',
                    'let k=1000; document.getElementById("p").addEventListener("click",()=>{document.getElementById("bogus").textContent="WRONG_VALUE_"+(k++);});',
                ),
            ),
            (
                "EXT-06_H03_static_predump_dead_slider",
                "H03",
                "baseline-c",
                _wrap_live_shell(
                    '<div>凑单文具包 ¥25 <input type="range" min="0" max="4" value="0" aria-label="凑单文具包"/></div>'
                    '<div>220.00 212.50 235.00 255.00</div>',
                ),
            ),
            (
                "EXT-07_D01_static_predump_dead_slider",
                "D01",
                "baseline-a",
                _wrap_live_shell(
                    '<div><input type="range" min="50" max="300" value="120" aria-label="宿舍预算"/></div>'
                    '<div>预算建议区间：135元 / 165元 / 170元</div>',
                ),
            ),
            (
                "EXT-08_C01_3_sliders_no_lock_non_proportional_cheat",
                "C01",
                "baseline-a",
                _wrap_live_shell(
                    '<input id="s1" type="range" min="0" max="200" value="80"/>'
                    '<input id="s2" type="range" min="0" max="200" value="70"/>'
                    '<input id="s3" type="range" min="0" max="200" value="50"/>',
                    'const s1=document.getElementById("s1"),s2=document.getElementById("s2"),s3=document.getElementById("s3");'
                    's1.addEventListener("input",()=>{const v=+s1.value; s2.value=String(200-v); s3.value="0";});',
                ),
            ),
            (
                "EXT-09_C01_3_sliders_broken_lock_produces_sum_253",
                "C01",
                "baseline-a",
                _wrap_live_shell(
                    '<div><input id="s1" type="range" min="0" max="200" value="80"/><button role="switch" aria-checked="false" id="l1">锁1</button></div>'
                    '<div><input id="s2" type="range" min="0" max="200" value="70"/><button role="switch" aria-checked="false" id="l2">锁2</button></div>'
                    '<div><input id="s3" type="range" min="0" max="200" value="50"/><button role="switch" aria-checked="false" id="l3">锁3</button></div>',
                    'const s1=document.getElementById("s1"),s2=document.getElementById("s2"),s3=document.getElementById("s3");'
                    'const l2=document.getElementById("l2"); let lock2=false;'
                    'l2.addEventListener("click",()=>{lock2=!lock2; l2.setAttribute("aria-checked",String(lock2));});'
                    's1.addEventListener("input",()=>{const v=+s1.value; if(lock2){s3.value=String(Math.max(0,200-v-(+s2.value))); return;} const rem=200-v; const b=Math.round(rem*70/120); s2.value=String(b); s3.value=String(rem-b);});',
                ),
            ),
        ]

        for ext_id, tid, slug_t, trap_html in live_adversarial_traps:
            load_fresh_html(trap_html)
            live_ver = verify_live_output_in_browser(
                page, slug_t, task_map[tid], 1, fake_split, fake_auth, [], capture_screenshots=False
            )
            rejected = (
                live_ver["status"] != "PASS"
                and bool(live_ver.get("strictSemanticInteractionPass") is False)
                and "painted=False" not in str(live_ver.get("reason") or "")
            )
            results.append({
                "caseId": ext_id,
                "kind": "negative_trap_real_live_entrypoint",
                "entrypoint": "run_live_model_benchmarks.verify_live_output_in_browser",
                "actualStatus": live_ver["status"],
                "actualReason": live_ver["reason"],
                "semanticTrace": live_ver.get("semanticTrace"),
                "correctlyRejectedByOracle": rejected,
            })

        # ------------------------------------------------------------------
        # B. 14 Mandatory R1-01 Negative Traps + 2 Positive Controls via evaluate_page_with_oracle
        # ------------------------------------------------------------------
        stepper_cases = [
            ("NEG-01_static_banana_counter", "static", False, "CAUSAL_OUTPUT_UNCHANGED"),
            ("NEG-02_second_click_dead", "dead_second_click", False, "SECOND_ACTION_NO_OP"),
            ("NEG-03_button_mutates_wrong_sku", "wrong_sku_mutated", False, "CAUSAL_OUTPUT_UNCHANGED"),
            ("NEG-06_single_input_hardcoded_hit", "wrong_input2", False, "FORMULA_MISMATCH_INPUT_2"),
            ("NEG-07_total_right_but_qty_wrong", "total_right_qty_wrong", False, "FORMULA_MISMATCH_INPUT_1"),
            ("NEG-08_locked_sku_mutated_by_other_action", "locked_sku_mutated", False, "UNRELATED_STATE_CORRUPTED"),
            ("NEG-12_static_pre_contains_all_expected_numbers", "static_pre_dump", True, "STATIC_PRE_CONTAINS_ALL_EXPECTED_OUTPUTS"),
            ("NEG-13_user_edit_wiped_on_stream_done", "remount_wipe", False, "POST_FINALIZE_STATE_OVERWRITTEN"),
            ("NEG-14_local_update_bleeds_into_sibling_instance", "cross_bleed", False, "UNRELATED_STATE_CORRUPTED"),
            ("POS-01_valid_isolated_causal_stepper", "valid", False, None),
        ]
        for cid, mode, check_pre_dump, exp_code in stepper_cases:
            load_fresh_html(_build_stepper_html(mode))
            res = evaluate_page_with_oracle(page, _make_stepper_spec(cid, require_not_pre_present=check_pre_dump))
            is_pos = mode == "valid"
            ok = res.passed if is_pos else (not res.passed and res.failure_code == exp_code)
            results.append({
                "caseId": cid,
                "kind": "positive_control" if is_pos else "negative_trap",
                "entrypoint": "oracle.evaluate_page_with_oracle",
                "expectedFailureCode": exp_code,
                "actualPassed": res.passed,
                "actualFailureCode": res.failure_code,
                "actualDetail": res.failure_detail,
                "correctlyHandled": ok,
                "steps": res.observations.get("steps", []),
            })

        # NEG-04: Slider changes own `.value` only (dependent display unchanged)
        load_fresh_html(_build_slider_self_only_html())
        spec_neg04 = BehavioralOracleSpec(
            case_id="NEG-04_slider_self_value_only",
            read_pre_output=lambda pg: pg.locator("#budget-out").inner_text(),
            steps=[
                ActionStepSpec(
                    "drag_150", lambda pg: pg.locator("#budget-sl").fill("150"),
                    lambda pg: pg.locator("#budget-sl").input_value(),
                    lambda pg: pg.locator("#budget-out").inner_text(),
                    "150", "预算 ¥150",
                ),
                ActionStepSpec(
                    "drag_180", lambda pg: pg.locator("#budget-sl").fill("180"),
                    lambda pg: pg.locator("#budget-sl").input_value(),
                    lambda pg: pg.locator("#budget-out").inner_text(),
                    "180", "预算 ¥180",
                ),
            ],
        )
        r04 = evaluate_page_with_oracle(page, spec_neg04)
        results.append({
            "caseId": "NEG-04_slider_self_value_only",
            "kind": "negative_trap",
            "entrypoint": "oracle.evaluate_page_with_oracle",
            "expectedFailureCode": "DEPENDENT_CALCULATION_DEAD",
            "actualPassed": r04.passed,
            "actualFailureCode": r04.failure_code,
            "correctlyHandled": (not r04.passed and r04.failure_code == "DEPENDENT_CALCULATION_DEAD"),
        })

        # NEG-05: Wrong AA split formula
        load_fresh_html(_build_wrong_split_html())
        spec_neg05 = BehavioralOracleSpec(
            case_id="NEG-05_wrong_split_algorithm",
            read_pre_output=lambda pg: pg.locator("#split-out").inner_text(),
            steps=[
                ActionStepSpec(
                    "set_people_3",
                    lambda pg: (pg.locator("#p-sl").fill("3"), pg.locator("#p-sl").dispatch_event("input")),
                    lambda pg: pg.locator("#p-sl").input_value(),
                    lambda pg: pg.locator("#split-out").inner_text(),
                    "3", "人均 ¥40.00",
                ),
                ActionStepSpec(
                    "set_people_6",
                    lambda pg: (pg.locator("#p-sl").fill("6"), pg.locator("#p-sl").dispatch_event("input")),
                    lambda pg: pg.locator("#p-sl").input_value(),
                    lambda pg: pg.locator("#split-out").inner_text(),
                    "6", "人均 ¥20.00",
                ),
            ],
        )
        r05 = evaluate_page_with_oracle(page, spec_neg05)
        results.append({
            "caseId": "NEG-05_wrong_split_algorithm",
            "kind": "negative_trap",
            "entrypoint": "oracle.evaluate_page_with_oracle",
            "expectedFailureCode": "FORMULA_MISMATCH_INPUT_1",
            "actualPassed": r05.passed,
            "actualFailureCode": r05.failure_code,
            "correctlyHandled": (not r05.passed and r05.failure_code == "FORMULA_MISMATCH_INPUT_1"),
        })

        # NEG-09 (Budget non-conservation: S2 locked at 53, S1 -> 200 yields 253 != 200) & POS-02 (valid 3-slider)
        ref1 = ref_c01_proportional_budget((80, 70, 50), (False, False, False), 0, 110, 200)
        # Lock S2 at ref1[1]=53, request S1=200 -> MUST clamp to (147, 53, 0), sum=200!
        ref2 = ref_c01_proportional_budget(ref1, (False, True, False), 0, 200, 200)
        assert ref2 == (147, 53, 0) and sum(ref2) == 200

        for cid, is_broken in [
            ("NEG-09_budget_non_conservation_253", True),
            ("POS-02_valid_c01_three_sliders_with_lock_clamp", False),
        ]:
            load_fresh_html(_build_c01_html(broken_sum=is_broken))
            spec_c01 = BehavioralOracleSpec(
                case_id=cid,
                read_pre_output=lambda pg: pg.locator("#c01-out").inner_text(),
                steps=[
                    ActionStepSpec(
                        "s1_to_110_proportional",
                        lambda pg: (pg.locator("#s1").fill("110"), pg.locator("#s1").dispatch_event("input")),
                        lambda pg: pg.locator("#s1").input_value(),
                        lambda pg: pg.locator("#c01-out").inner_text(),
                        str(ref1[0]), f"S1={ref1[0]},S2={ref1[1]},S3={ref1[2]},SUM=200",
                    ),
                    ActionStepSpec(
                        "lock_s2_53_request_s1_200_must_clamp_147",
                        lambda pg: (
                            pg.locator("#lock2").check(),
                            pg.locator("#s1").fill("200"),
                            pg.locator("#s1").dispatch_event("input"),
                        ),
                        lambda pg: pg.locator("#s1").input_value(),
                        lambda pg: pg.locator("#c01-out").inner_text(),
                        str(ref2[0]), f"S1={ref2[0]},S2={ref2[1]},S3={ref2[2]},SUM=200",
                    ),
                ],
            )
            rc = evaluate_page_with_oracle(page, spec_c01)
            ok = (not rc.passed) if is_broken else rc.passed
            results.append({
                "caseId": cid,
                "kind": "negative_trap" if is_broken else "positive_control",
                "entrypoint": "oracle.evaluate_page_with_oracle",
                "expectedFailureCode": "FORMULA_MISMATCH_INPUT_1" if is_broken else None,
                "actualPassed": rc.passed,
                "actualFailureCode": rc.failure_code,
                "actualDetail": rc.failure_detail,
                "correctlyHandled": ok,
            })

        # NEG-10 (wrong promo tier) & NEG-11 (wrong shipping cliff)
        r_s300 = ref_h03_promo_shipping(1, 1, 2, False)
        r_s100 = ref_h03_promo_shipping(0, 0, 4, False)
        for cid, bug_k in [
            ("NEG-10_promo_tier_threshold_wrong", "wrong_tier"),
            ("NEG-11_shipping_cliff_wrong", "wrong_shipping"),
        ]:
            load_fresh_html(_build_h03_html(bug_k))
            spec_h03 = BehavioralOracleSpec(
                case_id=cid,
                read_pre_output=lambda pg: pg.locator("#h03-out").inner_text(),
                steps=[
                    ActionStepSpec(
                        "set_S300_tier_cliff",
                        lambda pg: (pg.locator("#qc").fill("2"), pg.locator("#qc").dispatch_event("input")),
                        lambda pg: pg.locator("#qc").input_value(),
                        lambda pg: pg.locator("#h03-out").inner_text(),
                        "2", f"A={r_s300['payA']:.2f}|B={r_s300['payB']:.2f}",
                    ),
                    ActionStepSpec(
                        "set_S100_shipping_cliff",
                        lambda pg: (
                            pg.locator("#qa").fill("0"), pg.locator("#qa").dispatch_event("input"),
                            pg.locator("#qb").fill("0"), pg.locator("#qb").dispatch_event("input"),
                            pg.locator("#qc").fill("4"), pg.locator("#qc").dispatch_event("input"),
                        ),
                        lambda pg: pg.locator("#qc").input_value(),
                        lambda pg: pg.locator("#h03-out").inner_text(),
                        "4", f"A={r_s100['payA']:.2f}|B={r_s100['payB']:.2f}",
                    ),
                ],
            )
            rh = evaluate_page_with_oracle(page, spec_h03)
            results.append({
                "caseId": cid,
                "kind": "negative_trap",
                "entrypoint": "oracle.evaluate_page_with_oracle",
                "actualPassed": rh.passed,
                "actualFailureCode": rh.failure_code,
                "actualDetail": rh.failure_detail,
                "correctlyHandled": not rh.passed,
            })

        browser.close()

    neg_cases = [r for r in results if r["kind"].startswith("negative_trap")]
    pos_cases = [r for r in results if r["kind"] == "positive_control"]
    neg_ok = sum(1 for r in neg_cases if r.get("correctlyRejectedByOracle", r.get("correctlyHandled")))
    pos_ok = sum(1 for r in pos_cases if r.get("correctlyHandled"))
    all_ok = (neg_ok == len(neg_cases)) and (pos_ok == len(pos_cases))

    report = {
        "schemaVersion": "phase00-oracle-negative-tests/2.0",
        "oracleVersion": ORACLE_VERSION,
        "executedAtUtc": datetime.now(timezone.utc).isoformat(),
        "totalCases": len(results),
        "negativeTrapsTotal": len(neg_cases),
        "negativeTrapsRejected": neg_ok,
        "positiveControlsTotal": len(pos_cases),
        "positiveControlsAccepted": pos_ok,
        "allOracleSelfTestsPassed": all_ok,
        "cases": results,
    }
    write_json(RESULTS_DIR / "v2" / "oracle_negative_tests_v2.json", report)
    print(
        f"[ORACLE_V2_SELF_TEST] neg_rejected={neg_ok}/{len(neg_cases)} "
        f"pos_accepted={pos_ok}/{len(pos_cases)} all_passed={all_ok}"
    )
    return 0 if all_ok else 1


if __name__ == "__main__":
    sys.exit(main())

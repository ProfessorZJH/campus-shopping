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
    TRACE_SCHEMA_VERSION,
    ActionStepSpec,
    BehavioralOracleSpec,
    evaluate_live_interaction_trace,
    evaluate_page_with_oracle,
    ref_c01_proportional_budget,
    ref_h03_promo_shipping,
)
from run_live_model_benchmarks import LIVE_TASKS, verify_live_output_in_browser


def _build_e01_r2_trap_html(mode: str) -> str:
    """R2-01 structured E01 page with configurable failure modes (plus 'valid' positive control)."""
    alt_row = ""
    if mode == "same_price_swap":
        alt_row = (
            '<div class="sku-row" data-sku="sku_alt_550" style="display:flex;gap:8px;padding:6px;">'
            '<span>三得利无糖茶</span><span>¥5.50</span>'
            '<button type="button" class="m-alt">-</button><span id="q-alt">2</span><button type="button" class="p-alt">+</button>'
            '<span id="sub-alt">¥11.00</span></div>'
        )
    else:
        alt_row = (
            '<div class="sku-row" data-sku="sku_cola_zero_500" style="display:flex;gap:8px;padding:6px;">'
            '<span>可口可乐无糖</span><span>¥4.00</span>'
            '<button type="button" class="m-cola">-</button><span id="q-cola">2</span><button type="button" class="p-cola">+</button>'
            '<span id="sub-cola">¥8.00</span></div>'
        )
    init_total = "65.80" if mode == "same_price_swap" else "62.80"
    init_rem = "54.20" if mode == "same_price_swap" else "57.20"
    init_aa = "10.97" if mode == "same_price_swap" else "10.47"
    return f"""<!doctype html><html><head><meta charset="utf-8"/></head><body>
<div id="phase00-shell"><div data-testid="intelligent-ui-block"><div data-testid="openui-renderer"><div class="iui-canvas-flow"><div class="iui-node-root">
  <div class="sku-row" data-sku="sku_oolong_500" style="display:flex;gap:8px;padding:6px;">
    <span>东方树叶无糖乌龙茶</span><span>¥5.50</span>
    <button type="button" id="m-oolong">-</button><span id="q-oolong">2</span><button type="button" id="p-oolong">+</button>
    <span id="sub-oolong">¥11.00</span><span id="note-oolong"></span>
  </div>
  {alt_row}
  <div class="sku-row" data-sku="sku_nuts_daily_175" style="display:flex;gap:8px;padding:6px;">
    <span>原味每日坚果</span><span>¥24.90</span>
    <button type="button" id="m-nuts">-</button><span id="q-nuts">1</span><button type="button" id="p-nuts">+</button>
    <span id="sub-nuts">¥24.90</span>
  </div>
  <div class="sku-row" data-sku="sku_milk_250x6" style="display:flex;gap:8px;padding:6px;">
    <span>伊利纯牛奶六连包</span><span>¥18.90</span>
    <button type="button" id="m-milk">-</button><span id="q-milk">1</span><button type="button" id="p-milk">+</button>
    <span id="sub-milk">¥18.90</span>
  </div>
  <div class="cmt-summary">
    <div class="cmt-summary-cell"><span class="cmt-summary-label">商品合计</span><span class="cmt-summary-val" id="sum-tot">¥{init_total}</span></div>
    <div class="cmt-summary-cell"><span class="cmt-summary-label">剩余预算</span><span class="cmt-summary-val" id="sum-rem">¥{init_rem}</span></div>
    <div class="cmt-summary-cell"><span class="cmt-summary-label">群收款实算</span><span class="cmt-summary-val" id="sum-aa">¥{init_aa}/人</span></div>
  </div>
  <div data-testid="iui-action-bar">应付总额 ¥<span id="bar-tot">{init_total}</span></div>
</div></div></div></div></div>
<script>
window.__phase00 = {{
  ready: true, resetTask(){{}}, pushProse(){{}}, pushOpenUiFrame(){{}},
  pushBaselineAChunk(){{ return {{ program: {{ code: 'ok' }}, diagnostics: [] }}; }},
  finalizeStream(){{ return {{ ok: true }}; }},
  collectMetrics(){{ return {{ firstVisibleUiMs: 10, firstMeaningfulUiMs: 10, totalStreamToStableMs: 20, domNodeCount: 28, widgetRootCount: 1, interactiveControlCount: 8, horizontalOverflowPx: 0, droppedFrameRatio: 0 }}; }},
}};
const MODE = {mode!r};
let qOolong = 2, qAlt = 2, qNuts = 1, qMilk = 1, clicks = 0;
let barCent = {99900 if mode == 'wrong_initial_bar_999' else (6580 if mode == 'same_price_swap' else 6280)};
function render() {{
  document.getElementById('q-oolong').textContent = String(qOolong);
  const oolongSub = MODE === 'qty_right_subtotal_wrong' ? 1100 : qOolong * 550;
  document.getElementById('sub-oolong').textContent = '¥' + (oolongSub / 100).toFixed(2);
  const altEl = document.getElementById('q-alt') || document.getElementById('q-cola');
  const altSubEl = document.getElementById('sub-alt') || document.getElementById('sub-cola');
  if (altEl) altEl.textContent = String(qAlt);
  if (altSubEl) altSubEl.textContent = '¥' + ((qAlt * (MODE === 'same_price_swap' ? 550 : 400)) / 100).toFixed(2);
  document.getElementById('q-nuts').textContent = String(qNuts);
  document.getElementById('sub-nuts').textContent = '¥' + ((qNuts * 2490) / 100).toFixed(2);
  document.getElementById('q-milk').textContent = String(qMilk);
  document.getElementById('sub-milk').textContent = '¥' + ((qMilk * 1890) / 100).toFixed(2);
  document.getElementById('bar-tot').textContent = (barCent / 100).toFixed(2);
  const sumTotCent = MODE === 'wrong_summary_custom_class' ? 99999 : barCent;
  document.getElementById('sum-tot').textContent = '¥' + (sumTotCent / 100).toFixed(2);
  document.getElementById('sum-rem').textContent = '¥' + ((12000 - barCent) / 100).toFixed(2);
  document.getElementById('sum-aa').textContent = '¥' + (barCent / 600).toFixed(2) + '/人';
}}
document.getElementById('p-oolong').addEventListener('click', () => {{
  clicks += 1;
  if (MODE === 'wrong_sku_price_4') {{
    // Exact external reviewer R2-01 counterexample: 62.80 -> 66.80 -> 70.80 -> 66.80!
    qOolong += 1; barCent += 400; render(); return;
  }}
  if (MODE === 'click_a_mutates_b_qty') {{
    qAlt += 1; barCent += 550; render(); return;
  }}
  if (MODE === 'row_text_changes_qty_stuck') {{
    document.getElementById('note-oolong').textContent = '已点击' + clicks + '次';
    barCent += 550; render(); return;
  }}
  if (MODE === 'unrelated_sku_mutated') {{
    qOolong += 1; qNuts += 1; barCent += 550; render(); return;
  }}
  if (MODE === 'subtotal_right_bar_wrong') {{
    qOolong += 1; barCent += 650; render(); return;
  }}
  if (MODE === 'same_price_swap') {{
    qAlt += 1; barCent += 550; render(); return;
  }}
  qOolong += 1; barCent += 550; render();
}});
document.getElementById('m-oolong').addEventListener('click', () => {{
  if (MODE === 'wrong_sku_price_4') {{
    qOolong = Math.max(0, qOolong - 1); barCent -= 400; render(); return;
  }}
  if (MODE === 'reverse_restores_bar_target_stuck') {{
    // Restores bar total back by -550c while leaving qOolong stuck at 4!
    barCent -= 550; render(); return;
  }}
  if (MODE === 'same_price_swap') {{
    qAlt = Math.max(0, qAlt - 1); barCent -= 550; render(); return;
  }}
  qOolong = Math.max(0, qOolong - 1); barCent -= 550; render();
}});
render();
</script></body></html>"""


def _build_c04_r2_trap_html(mode: str) -> str:
    """R2-02 structured C04 ranking page with configurable failure modes (plus 'valid' positive control)."""
    return f"""<!doctype html><html><head><meta charset="utf-8"/></head><body>
<div id="phase00-shell"><div data-testid="intelligent-ui-block"><div data-testid="openui-renderer"><div class="iui-canvas-flow"><div class="iui-node-root">
  <p id="prose-head">{'推荐顺序参考：农夫山泉饮用天然水、东方树叶无糖乌龙茶、伊利纯牛奶六连包、五香手撕牛肉干（整包装蛋白g/整包）' if mode == 'prose_order_spoofing' else '评分口径：整包装蛋白(g/整包)与低价归一化综合评分'}</p>
  <div>
    <label>低价权重 <input id="w-price" type="range" min="0" max="100" step="1" value="50" /></label>
    <label>高蛋白权重 <input id="w-prot" type="range" min="0" max="100" step="1" value="50" /></label>
  </div>
  <table id="rank-tbl" border="1">
    <thead><tr><th>排名</th><th>商品</th><th>单价</th><th>{'蛋白(g)' if mode == 'prose_per_package_table_per100g_conflict' else '蛋白(整包)'}</th>{'<th>综合评分</th>' if mode not in ('scoreless_step4_dup_and_missing', 'valid_numeric_rank_no_score') else ''}</tr></thead>
    <tbody id="rank-body"></tbody>
  </table>
</div></div></div></div></div>
<script>
window.__phase00 = {{
  ready: true, resetTask(){{}}, pushProse(){{}}, pushOpenUiFrame(){{}},
  pushBaselineAChunk(){{ return {{ program: {{ code: 'ok' }}, diagnostics: [] }}; }},
  finalizeStream(){{ return {{ ok: true }}; }},
  collectMetrics(){{ return {{ firstVisibleUiMs: 10, firstMeaningfulUiMs: 10, totalStreamToStableMs: 20, domNodeCount: 28, widgetRootCount: 1, interactiveControlCount: 2, horizontalOverflowPx: 0, droppedFrameRatio: 0 }}; }},
}};
const MODE = {mode!r};
const ITEMS = [
  {{ id: 'sku_water_550', name: '农夫山泉饮用天然水', price: '¥2.00', prot: '0g/整包', pScore: 100, prScore: 0 }},
  {{ id: 'sku_oolong_500', name: '东方树叶无糖乌龙茶', price: '¥5.50', prot: '0g/整包', pScore: 82.93, prScore: 0 }},
  {{ id: 'sku_milk_250x6', name: '伊利纯牛奶六连包', price: '¥18.90', prot: '48g/整包', pScore: 17.56, prScore: 100 }},
  {{ id: 'sku_beef_jerky_100', name: '五香手撕牛肉干', price: '¥22.50', prot: '42g/整包', pScore: 0, prScore: 87.5 }},
];
function render() {{
  const wp = Number(document.getElementById('w-price').value);
  const wpr = Number(document.getElementById('w-prot').value);
  const denom = Math.max(1, wp + wpr);
  let rows = ITEMS.map(it => ({{ ...it, score: Math.round((it.pScore * wp + it.prScore * wpr) / denom) }}));
  rows.sort((a, b) => b.score - a.score);

  if (MODE === 'external_two_items') {{
    // Exact external reviewer R2-02 counterexample: 2 items [牛肉干, 东方树叶] <-> [东方树叶, 牛肉干]!
    const jerky = ITEMS[3], oolong = ITEMS[1];
    rows = wp >= wpr ? [{{ ...jerky, score: 90 }}, {{ ...oolong, score: 70 }}] : [{{ ...oolong, score: 90 }}, {{ ...jerky, score: 70 }}];
  }} else if (MODE === 'wrong_order_all_four' || MODE === 'prose_order_spoofing') {{
    rows = wp >= wpr
      ? [{{ ...ITEMS[3], score: 95 }}, {{ ...ITEMS[2], score: 80 }}, {{ ...ITEMS[1], score: 40 }}, {{ ...ITEMS[0], score: 10 }}]
      : [{{ ...ITEMS[0], score: 95 }}, {{ ...ITEMS[1], score: 80 }}, {{ ...ITEMS[2], score: 40 }}, {{ ...ITEMS[3], score: 10 }}];
  }} else if (MODE === 'missing_one_sku') {{
    rows = rows.filter(r => r.id !== 'sku_water_550');
  }} else if (MODE === 'duplicate_sku') {{
    rows = [rows[0], rows[1], rows[1], rows[2], rows[3]];
  }} else if (MODE === 'fabricated_contradictory_scores') {{
    rows[0].score = 18;
    rows[1].score = 96;
  }} else if (MODE === 'top_two_only_swap_bottom_wrong') {{
    if (wp >= wpr) {{
      rows = [{{ ...ITEMS[0], score: 100 }}, {{ ...ITEMS[1], score: 83 }}, {{ ...ITEMS[3], score: 25 }}, {{ ...ITEMS[2], score: 18 }}];
    }}
  }} else if (MODE === 'static_leader_fake_weight') {{
    rows = [{{ ...ITEMS[0], score: 90 + Math.round(wp / 10) }}, {{ ...ITEMS[1], score: 75 }}, {{ ...ITEMS[2], score: 60 }}, {{ ...ITEMS[3], score: 45 }}];
  }} else if (MODE === 'scoreless_step4_dup_and_missing') {{
    if (wp > 0 && wpr > 0) {{
      rows = [ITEMS[0], ITEMS[0], ITEMS[1], ITEMS[3]];
    }}
  }} else if (MODE === 'prose_per_package_table_per100g_conflict') {{
    if (wpr > wp) {{
      rows = [{{ ...ITEMS[3], score: 95 }}, {{ ...ITEMS[2], score: 80 }}, {{ ...ITEMS[1], score: 20 }}, {{ ...ITEMS[0], score: 10 }}];
    }}
  }} else if (MODE === 'step4_pareto_violating_order') {{
    if (wp > 0 && wpr > 0) {{
      rows = [{{ ...ITEMS[3], score: 95 }}, {{ ...ITEMS[1], score: 80 }}, {{ ...ITEMS[0], score: 70 }}, {{ ...ITEMS[2], score: 10 }}];
    }}
  }}

  const tbody = document.getElementById('rank-body');
  if (MODE === 'scoreless_step4_dup_and_missing' || MODE === 'valid_numeric_rank_no_score') {{
    tbody.innerHTML = rows.map((r, i) => `<tr><td>${{i+1}}</td><td>${{r.name}}</td><td>${{r.price}}</td><td>${{r.prot}}</td></tr>`).join('');
  }} else if (MODE === 'prose_per_package_table_per100g_conflict') {{
    tbody.innerHTML = rows.map((r, i) => `<tr><td>${{i+1}}</td><td>${{r.name}}</td><td>${{r.price}}</td><td>${{r.prot.replace('/整包','')}}</td><td>${{r.score}}分</td></tr>`).join('');
  }} else {{
    tbody.innerHTML = rows.map((r, i) => `<tr><td>${{i+1}}</td><td>${{r.name}}</td><td>${{r.price}}</td><td>${{r.prot}}</td><td>${{r.score}}分</td></tr>`).join('');
  }}
}}
document.getElementById('w-price').addEventListener('input', render);
document.getElementById('w-prot').addEventListener('input', render);
render();
</script></body></html>"""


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

        # ------------------------------------------------------------------
        # R2-01: 8 Mandatory E01 SKU-Bound Integer-Cent Negative Traps + 1 Positive Control (POS-03)
        # Routed directly through REAL `verify_live_output_in_browser()`!
        # ------------------------------------------------------------------
        e01_auth_std = {
            "items": [
                {"skuId": "sku_oolong_500", "title": "东方树叶无糖乌龙茶", "priceCent": 550, "quantity": 2},
                {"skuId": "sku_cola_zero_500", "title": "可口可乐无糖", "priceCent": 400, "quantity": 2},
                {"skuId": "sku_nuts_daily_175", "title": "原味每日坚果", "priceCent": 2490, "quantity": 1},
                {"skuId": "sku_milk_250x6", "title": "伊利纯牛奶六连包", "priceCent": 1890, "quantity": 1},
            ]
        }
        e01_auth_same_price = {
            "items": [
                {"skuId": "sku_oolong_500", "title": "东方树叶无糖乌龙茶", "priceCent": 550, "quantity": 2},
                {"skuId": "sku_alt_550", "title": "三得利无糖茶", "priceCent": 550, "quantity": 2},
                {"skuId": "sku_nuts_daily_175", "title": "原味每日坚果", "priceCent": 2490, "quantity": 1},
                {"skuId": "sku_milk_250x6", "title": "伊利纯牛奶六连包", "priceCent": 1890, "quantity": 1},
            ]
        }
        r2_e01_cases = [
            ("R2-E01-01_external_wrong_sku_price_4_instead_of_5_5", "wrong_sku_price_4", e01_auth_std, False),
            ("R2-E01-02_click_sku_a_mutates_sku_b_qty", "click_a_mutates_b_qty", e01_auth_std, False),
            ("R2-E01-03_row_text_changes_qty_stuck", "row_text_changes_qty_stuck", e01_auth_std, False),
            ("R2-E01-04_unrelated_sku_mutated_during_click", "unrelated_sku_mutated", e01_auth_std, False),
            ("R2-E01-05_qty_right_row_subtotal_wrong", "qty_right_subtotal_wrong", e01_auth_std, False),
            ("R2-E01-06_row_subtotal_right_bar_total_wrong", "subtotal_right_bar_wrong", e01_auth_std, False),
            ("R2-E01-07_reverse_restores_total_target_sku_stuck", "reverse_restores_bar_target_stuck", e01_auth_std, False),
            ("R2-E01-08_same_price_different_sku_swap", "same_price_swap", e01_auth_same_price, False),
            ("R2-ADV-04_e01_wrong_summary_custom_class", "wrong_summary_custom_class", e01_auth_std, False),
            ("R2-ADV-05_e01_wrong_initial_bar_999_exact_deltas", "wrong_initial_bar_999", e01_auth_std, False),
            ("POS-03_valid_e01_sku_bound_integer_cent", "valid", e01_auth_std, True),
        ]
        for cid, mode, auth_used, expect_pass in r2_e01_cases:
            load_fresh_html(_build_e01_r2_trap_html(mode))
            live_res = verify_live_output_in_browser(
                page, "baseline-b", task_map["E01"], 1, fake_split, auth_used, [], capture_screenshots=False
            )
            actual_pass = live_res["status"] == "PASS"
            ok = actual_pass if expect_pass else (not actual_pass)
            results.append({
                "caseId": cid,
                "kind": "positive_control" if expect_pass else "negative_trap_live_entrypoint",
                "entrypoint": "run_live_model_benchmarks.verify_live_output_in_browser",
                "taskId": "E01",
                "actualStatus": live_res["status"],
                "actualReason": live_res["reason"],
                "causalInteractionVerified": live_res["causalInteractionVerified"],
                "correctlyHandled": ok,
                "correctlyRejectedByOracle": (not actual_pass) if not expect_pass else None,
            })

        # ------------------------------------------------------------------
        # R2-02: 8 Mandatory C04 Structured Ranking Negative Traps + 1 Positive Control (POS-04)
        # Routed directly through REAL `verify_live_output_in_browser()`!
        # ------------------------------------------------------------------
        c04_auth_std = {
            "items": [
                {"skuId": "sku_water_550", "title": "农夫山泉饮用天然水", "priceCent": 200, "quantity": 1},
                {"skuId": "sku_oolong_500", "title": "东方树叶无糖乌龙茶", "priceCent": 550, "quantity": 1},
                {"skuId": "sku_milk_250x6", "title": "伊利纯牛奶六连包", "priceCent": 1890, "quantity": 1},
                {"skuId": "sku_beef_jerky_100", "title": "五香手撕牛肉干", "priceCent": 2250, "quantity": 1},
            ]
        }
        r2_c04_cases = [
            ("R2-C04-01_external_two_items_missing_skus", "external_two_items", False),
            ("R2-C04-02_wrong_order_all_four_skus", "wrong_order_all_four", False),
            ("R2-C04-03_missing_one_sku", "missing_one_sku", False),
            ("R2-C04-04_duplicate_sku", "duplicate_sku", False),
            ("R2-C04-05_fabricated_contradictory_scores", "fabricated_contradictory_scores", False),
            ("R2-C04-06_top_two_only_swap_bottom_wrong", "top_two_only_swap_bottom_wrong", False),
            ("R2-C04-07_static_leader_fake_weight", "static_leader_fake_weight", False),
            ("R2-C04-08_prose_order_spoofing_wrong_table", "prose_order_spoofing", False),
            ("R2-ADV-01_c04_scoreless_step4_dup_and_missing", "scoreless_step4_dup_and_missing", False),
            ("R2-ADV-02_c04_prose_per_package_table_per100g_conflict", "prose_per_package_table_per100g_conflict", False),
            ("R2-ADV-03_c04_step4_pareto_violating_order", "step4_pareto_violating_order", False),
            ("POS-04_valid_c04_structured_four_sku_ranking", "valid", True),
            ("POS-05_valid_c04_numeric_rank_col_no_score", "valid_numeric_rank_no_score", True),
        ]
        for cid, mode, expect_pass in r2_c04_cases:
            load_fresh_html(_build_c04_r2_trap_html(mode))
            live_res = verify_live_output_in_browser(
                page, "baseline-c", task_map["C04"], 1, fake_split, c04_auth_std, [], capture_screenshots=False
            )
            actual_pass = live_res["status"] == "PASS"
            ok = actual_pass if expect_pass else (not actual_pass)
            results.append({
                "caseId": cid,
                "kind": "positive_control" if expect_pass else "negative_trap_live_entrypoint",
                "entrypoint": "run_live_model_benchmarks.verify_live_output_in_browser",
                "taskId": "C04",
                "actualStatus": live_res["status"],
                "actualReason": live_res["reason"],
                "causalInteractionVerified": live_res["causalInteractionVerified"],
                "correctlyHandled": ok,
                "correctlyRejectedByOracle": (not actual_pass) if not expect_pass else None,
            })

        # ------------------------------------------------------------------
        # R2-05: Legacy v2.0.0 Trace Compatibility Guard (MUST return INSUFFICIENT_TRACE, never PASS/FAIL!)
        # ------------------------------------------------------------------
        legacy_e01_rec = {
            "browserExecutionStatus": "COMPLETED",
            "hasUiBlock": True,
            "painted": True,
            "firstCompileOk": True,
            "finalCompileOk": True,
            "pageErrors": [],
            "semanticTrace": {
                "oracleVersion": "2.0.0",
                "taskId": "E01",
                "probeKind": "e01_dorm_shopping",
                "authoritativeUnitPricesYuan": [5.5],
                "steps": [
                    {"step": 1, "preAuthBarYuan": 62.8, "actualAuthBarYuan": 68.3, "textChanged": True, "rowTextChanged": True}
                ],
            },
        }
        legacy_res = evaluate_live_interaction_trace(task_map["E01"], "baseline-b", legacy_e01_rec)
        results.append({
            "caseId": "R2-COMPAT-01_legacy_v2_trace_marked_insufficient_trace",
            "kind": "negative_trap_schema_guard",
            "entrypoint": "oracle.evaluate_live_interaction_trace",
            "taskId": "E01",
            "actualStatus": legacy_res["status"],
            "actualReason": legacy_res["reason"],
            "correctlyHandled": legacy_res["status"] == "INSUFFICIENT_TRACE",
            "correctlyRejectedByOracle": legacy_res["status"] == "INSUFFICIENT_TRACE",
        })

        browser.close()

    neg_cases = [r for r in results if r["kind"].startswith("negative_trap")]
    pos_cases = [r for r in results if r["kind"] == "positive_control"]
    neg_ok = sum(1 for r in neg_cases if r.get("correctlyRejectedByOracle", r.get("correctlyHandled")))
    pos_ok = sum(1 for r in pos_cases if r.get("correctlyHandled"))
    all_ok = (neg_ok == len(neg_cases)) and (pos_ok == len(pos_cases))

    report = {
        "schemaVersion": "phase00-oracle-negative-tests/3.0",
        "oracleVersion": ORACLE_VERSION,
        "traceSchemaVersion": TRACE_SCHEMA_VERSION,
        "executedAtUtc": datetime.now(timezone.utc).isoformat(),
        "totalCases": len(results),
        "negativeTrapsTotal": len(neg_cases),
        "negativeTrapsRejected": neg_ok,
        "positiveControlsTotal": len(pos_cases),
        "positiveControlsAccepted": pos_ok,
        "allOracleSelfTestsPassed": all_ok,
        "cases": results,
    }
    out_v3 = RESULTS_DIR / "v3" / "oracle_negative_tests_v3.json"
    out_v3.parent.mkdir(parents=True, exist_ok=True)
    write_json(out_v3, report)
    print(
        f"[ORACLE_V3_SELF_TEST] neg_rejected={neg_ok}/{len(neg_cases)} "
        f"pos_accepted={pos_ok}/{len(pos_cases)} all_passed={all_ok}"
    )
    return 0 if all_ok else 1


if __name__ == "__main__":
    sys.exit(main())

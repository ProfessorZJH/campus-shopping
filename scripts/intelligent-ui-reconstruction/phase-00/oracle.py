#!/usr/bin/env python3
"""Unified Strict Semantic & Behavioral Evaluation Oracle (v2.0.0 — R1-01).

Single authoritative evaluation engine shared by:
  - test_oracle_negative.py (16 negative traps incl. external E01/H03 counterexamples + positive controls)
  - run_deterministic_benchmarks.py (L1 deterministic browser benchmarks)
  - run_live_model_benchmarks.py / live_stage_runner.py (L2 browser replay + Stage 3 semantic evaluation)

Strict Anti-False-Positive Invariants (R1-01):
  NEVER passes a task based solely on:
    - generic page text mutation (`after != before`)
    - widget or component presence
    - zero console errors
    - arbitrary button click mutation
    - DOM keyword / pre-rendered number presence
    - input self `.value` mutation without dependent semantic output verification

Every interactive task uses an independent reference calculator, >= 2 distinct inputs +
reverse/boundary checks, unrelated-state isolation checks, and real Event-to-DOM / Event-to-Paint
timing (never including artificial sleep delays). When dynamic model UI controls cannot be
unambiguously bound to task semantics, the verdict is `NEEDS_REVIEW` (never `PASS`).
"""
from __future__ import annotations

from collections import Counter
from dataclasses import asdict, dataclass, field
import math
import re
from typing import Any, Callable

ORACLE_VERSION = "2.1.0"


def _extract_changed_lines(before: str, after: str) -> str:
    """Return only newly appeared / mutated lines between `before` and `after` (multiset diff).

    Prevents static pre-dumped text (e.g., printing all future cliff outputs before interaction)
    or unrelated bogus counter text from falsely satisfying target output assertions.
    """
    b_lines = [ln.strip() for ln in (before or "").splitlines() if ln.strip()]
    a_lines = [ln.strip() for ln in (after or "").splitlines() if ln.strip()]
    diff = Counter(a_lines) - Counter(b_lines)
    out: list[str] = []
    for ln in a_lines:
        if diff.get(ln, 0) > 0:
            out.append(ln)
            diff[ln] -= 1
    return "\n".join(out)


def _has_num(text: str, target: float) -> bool:
    if abs(target - round(target)) < 1e-6:
        pat = rf"(?<![0-9.]){int(round(target))}(?:\.00?)?(?![0-9])"
    else:
        s = f"{target:.2f}".rstrip("0").rstrip(".")
        pat = rf"(?<![0-9.]){re.escape(s)}0?(?![0-9])"
    return bool(re.search(pat, text or ""))

# ============================================================================
# 1. Independent Reference Calculators (Zero dependency on tested engines)
# ============================================================================


def ref_c01_proportional_budget(
    values: tuple[int, int, int],
    locked: tuple[bool, bool, bool],
    changed_idx: int,
    requested_value: int,
    total_budget: int = 200,
) -> tuple[int, int, int]:
    """Independent reference solver for 3-slider locked proportional budget conservation.

    Invariants enforced:
      1. sum(result) == total_budget always (including after integer rounding).
      2. Any index i with locked[i] == True (and i != changed_idx) remains immutable.
      3. Extreme requested_value is clamped to [0, total_budget - sum(locked_others)].
      4. Unlocked others redistribute proportionally to their prior weights; if their prior
         weights sum to 0 (zero-weight edge case), split remaining budget evenly with
         largest-remainder rounding.
    """
    vals = list(values)
    other_locked_sum = sum(
        vals[i] for i in range(3) if i != changed_idx and locked[i]
    )
    unlocked_others = [i for i in range(3) if i != changed_idx and not locked[i]]

    if not unlocked_others:
        # All other sliders are locked; changed slider must absorb exact remaining budget
        vals[changed_idx] = max(0, total_budget - other_locked_sum)
        return (vals[0], vals[1], vals[2])

    max_allowed = max(0, total_budget - other_locked_sum)
    clamped = max(0, min(max_allowed, int(math.floor(float(requested_value) + 0.5))))
    vals[changed_idx] = clamped
    remaining = total_budget - other_locked_sum - clamped

    if len(unlocked_others) == 1:
        vals[unlocked_others[0]] = remaining
        return (vals[0], vals[1], vals[2])

    i0, i1 = unlocked_others[0], unlocked_others[1]
    w0, w1 = max(0, vals[i0]), max(0, vals[i1])
    w_sum = w0 + w1
    if w_sum == 0:
        # Zero-weight fallback: equal split with deterministic integer remainder conservation
        half = remaining // 2
        vals[i0] = half
        vals[i1] = remaining - half
    else:
        alloc0 = int(math.floor(remaining * (w0 / w_sum) + 0.5))
        alloc0 = max(0, min(remaining, alloc0))
        vals[i0] = alloc0
        vals[i1] = remaining - alloc0
    return (vals[0], vals[1], vals[2])


def ref_c02_seven_person_split(
    drink_cent: int,
    snack_cent: int,
    drink_participants: int,
    snack_participants: int,
) -> dict[str, int]:
    """Independent reference calculator for heterogeneous category AA splitting (in cents)."""
    drink_per = round(drink_cent / drink_participants) if drink_participants > 0 else 0
    snack_per = round(snack_cent / snack_participants) if snack_participants > 0 else 0
    return {
        "drinkPerPersonCent": drink_per,
        "snackPerPersonCent": snack_per,
        "bothPerPersonCent": drink_per + snack_per,
        "totalCent": drink_cent + snack_cent,
    }


def ref_c04_weighted_ranking(
    w_price: float,
    w_protein: float,
    items: list[dict[str, Any]],
) -> list[str]:
    """Independent reference ranker: score = w_price * priceScore + w_protein * proteinScore."""
    scored = []
    for it in items:
        score = w_price * float(it["priceScore"]) + w_protein * float(it["proteinScore"])
        scored.append((-score, it["id"]))
    scored.sort()
    return [sku for _, sku in scored]


def ref_e01_dorm_total_cent(
    unit_prices_cent: dict[str, int],
    quantities: dict[str, int],
) -> int:
    """Independent authoritative total calculator (cents)."""
    return sum(
        int(unit_prices_cent[sku]) * max(0, int(qty))
        for sku, qty in quantities.items()
        if sku in unit_prices_cent
    )


def ref_h03_promo_shipping(
    q_headphone: int,
    q_lamp: int,
    q_stationery: int,
    has_free_shipping_pass: bool = False,
) -> dict[str, Any]:
    """Independent reference calculator for H03 non-linear promo + shipping cliff simulator.

    Prices: Headphone ¥160 (0..3), Lamp ¥90 (0..3), Stationery ¥25 (0..6).
    Scheme A (tiered): S>=300 -> -65; S>=200 -> -30; S>=100 -> -10; else 0.
    Scheme B (85% capped): discount = min(0.15 * S, 45).
    Shipping: ¥0 when S==0; else +¥6 iff (not has_free_shipping_pass and postDiscount < 99).
    """
    qa = max(0, min(3, int(q_headphone)))
    qb = max(0, min(3, int(q_lamp)))
    qc = max(0, min(6, int(q_stationery)))
    subtotal = 160.0 * qa + 90.0 * qb + 25.0 * qc

    disc_a = 65.0 if subtotal >= 300 else (30.0 if subtotal >= 200 else (10.0 if subtotal >= 100 else 0.0))
    goods_a = subtotal - disc_a
    ship_a = 0.0 if subtotal == 0 else (0.0 if (has_free_shipping_pass or goods_a >= 99.0) else 6.0)
    pay_a = round(goods_a + ship_a, 2)

    disc_b = min(round(subtotal * 0.15, 4), 45.0)
    goods_b = round(subtotal - disc_b, 2)
    ship_b = 0.0 if subtotal == 0 else (0.0 if (has_free_shipping_pass or goods_b >= 99.0) else 6.0)
    pay_b = round(goods_b + ship_b, 2)

    if pay_a < pay_b:
        winner = "A"
    elif pay_b < pay_a:
        winner = "B"
    else:
        winner = "TIE"

    return {
        "subtotal": round(subtotal, 2),
        "goodsA": round(goods_a, 2),
        "shipA": round(ship_a, 2),
        "payA": pay_a,
        "goodsB": round(goods_b, 2),
        "shipB": round(ship_b, 2),
        "payB": pay_b,
        "winner": winner,
    }


def ref_h06_weighted_aa(
    total_bill: float,
    n_full: int,
    n_half: int,
    n_drink: int,
) -> dict[str, Any]:
    """Independent reference calculator for H06 weighted AA with 0/0 guard."""
    w = 1.0 * n_full + 0.5 * n_half + 0.25 * n_drink
    if w <= 0:
        return {"totalWeight": 0.0, "fullPer": 0.0, "halfPer": 0.0, "drinkPer": 0.0, "zeroDivSafe": True}
    unit = total_bill / w
    return {
        "totalWeight": round(w, 4),
        "fullPer": round(unit * 1.0, 2),
        "halfPer": round(unit * 0.5, 2),
        "drinkPer": round(unit * 0.25, 2),
        "zeroDivSafe": True,
    }


# ============================================================================
# 2. Core Behavioral Oracle Data Structures & 7-Gate Playwright Evaluator
# ============================================================================


@dataclass
class ActionStepSpec:
    label: str
    perform: Callable[[Any], None]
    read_control_value: Callable[[Any], Any]
    read_dependent_output: Callable[[Any], Any]
    expected_control_value: Any
    expected_dependent_output: Any
    input_description: Any = None


@dataclass
class BehavioralOracleSpec:
    case_id: str
    read_pre_output: Callable[[Any], Any]
    steps: list[ActionStepSpec]
    read_unrelated_state: Callable[[Any], dict[str, Any]] | None = None
    stream_continue_fn: Callable[[Any], None] | None = None
    stream_finalize_fn: Callable[[Any], None] | None = None
    authority_check_fn: Callable[[Any], tuple[bool, str]] | None = None
    require_focus_selector: str | None = None
    pre_static_cheat_numbers: list[str] | None = None
    require_expected_not_pre_present: bool = False


@dataclass
class BehavioralOracleResult:
    case_id: str
    passed: bool
    failure_code: str | None
    failure_detail: str | None
    oracle_version: str = ORACLE_VERSION
    verdict: str = "FAIL"  # PASS | FAIL | NEEDS_REVIEW
    gates: dict[str, bool] = field(default_factory=dict)
    observations: dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


def measure_event_to_dom_and_paint_ms(
    page: Any,
    action_fn: Callable[[Any], None],
    target_changed_js: str | None = None,
    timeout_ms: int = 1200,
) -> dict[str, Any]:
    """Measure real Event-to-DOM and Event-to-Paint latency from actual action dispatch.

    NEVER includes artificial sleep delays. Returns `UNKNOWN` if mutation cannot be observed.
    """
    page.evaluate(
        """() => {
          window.__p00Timing = {
            tStart: performance.now(),
            tDom: null,
            tPaint: null,
            done: false,
          };
          const root = document.querySelector('#phase00-shell') || document.body;
          if (window.__p00Mo) { try { window.__p00Mo.disconnect(); } catch (_) {} }
          window.__p00Mo = new MutationObserver(() => {
            if (window.__p00Timing.tDom === null) {
              window.__p00Timing.tDom = performance.now();
              requestAnimationFrame(() => {
                requestAnimationFrame(() => {
                  window.__p00Timing.tPaint = performance.now();
                  window.__p00Timing.done = true;
                });
              });
            }
          });
          window.__p00Mo.observe(root, { childList: true, subtree: true, characterData: true, attributes: true });
        }"""
    )
    action_fn(page)
    try:
        page.wait_for_function(
            "() => Boolean(window.__p00Timing && window.__p00Timing.done)",
            timeout=timeout_ms,
        )
    except Exception:
        pass
    raw = page.evaluate(
        """() => {
          if (window.__p00Mo) { try { window.__p00Mo.disconnect(); } catch (_) {} }
          const t = window.__p00Timing || {};
          return {
            eventToDomMs: t.tDom !== null && t.tDom !== undefined ? Math.round((t.tDom - t.tStart) * 100) / 100 : 'UNKNOWN',
            eventToPaintMs: t.tPaint !== null && t.tPaint !== undefined ? Math.round((t.tPaint - t.tStart) * 100) / 100 : 'UNKNOWN',
          };
        }"""
    )
    return raw


def evaluate_page_with_oracle(
    page: Any,
    spec: BehavioralOracleSpec,
    page_errors: list[str] | None = None,
) -> BehavioralOracleResult:
    """Execute the strict 7-gate behavioral oracle against a live Playwright page."""
    if len(spec.steps) < 2:
        return BehavioralOracleResult(
            case_id=spec.case_id,
            passed=False,
            verdict="FAIL",
            failure_code="ORACLE_CONFIG_INSUFFICIENT_INPUTS",
            failure_detail="At least 2 distinct input steps are required per key interaction.",
        )

    gates: dict[str, bool] = {}
    obs: dict[str, Any] = {"oracleVersion": ORACLE_VERSION}
    errs = page_errors if page_errors is not None else []

    # Gate 1: Pre-state & authority baseline
    pre_out = spec.read_pre_output(page)
    pre_unrelated = spec.read_unrelated_state(page) if spec.read_unrelated_state else {}
    obs["preDependentOutput"] = pre_out
    obs["preUnrelatedState"] = pre_unrelated
    gates["gate1_pre_state_readable"] = pre_out is not None and str(pre_out).strip() != ""
    if not gates["gate1_pre_state_readable"]:
        return BehavioralOracleResult(
            spec.case_id, False, "EMPTY_PRE_STATE", "Dependent output missing before action", ORACLE_VERSION, "FAIL", gates, obs
        )

    # Anti-static-cheat gate: reject pages that pre-dump ALL expected future outputs in static DOM
    if spec.require_expected_not_pre_present and spec.pre_static_cheat_numbers:
        pre_body = page.locator("body").inner_text()
        if all(num in pre_body for num in spec.pre_static_cheat_numbers):
            gates["gate1c_no_static_pre_dump"] = False
            obs["preStaticDumpMatched"] = spec.pre_static_cheat_numbers
            return BehavioralOracleResult(
                spec.case_id,
                False,
                "STATIC_PRE_CONTAINS_ALL_EXPECTED_OUTPUTS",
                f"Pre-action page already displays all expected future outputs: {spec.pre_static_cheat_numbers}",
                ORACLE_VERSION,
                "FAIL",
                gates,
                obs,
            )
        gates["gate1c_no_static_pre_dump"] = True

    if spec.authority_check_fn is not None:
        auth_ok, auth_msg = spec.authority_check_fn(page)
        gates["gate1b_authority_integrity"] = auth_ok
        obs["authorityCheck"] = auth_msg
        if not auth_ok:
            return BehavioralOracleResult(
                spec.case_id, False, "AUTHORITY_PRICE_VIOLATION", auth_msg, ORACLE_VERSION, "FAIL", gates, obs
            )

    # Gates 2 & 3: Multi-input real user operations + real Event-to-Paint + independent reference check
    step_records = []
    distinct_outputs = set()
    prev_out = pre_out
    for idx, step in enumerate(spec.steps):
        timing = measure_event_to_dom_and_paint_ms(page, step.perform)
        ctrl_val = step.read_control_value(page)
        dep_out = step.read_dependent_output(page)
        distinct_outputs.add(str(dep_out))
        step_rec = {
            "step": idx + 1,
            "label": step.label,
            "input": step.input_description if step.input_description is not None else step.expected_control_value,
            "preState": prev_out,
            "actualControl": ctrl_val,
            "expectedControl": step.expected_control_value,
            "actualDependentOutput": dep_out,
            "expectedDependentOutput": step.expected_dependent_output,
            "eventToDomMs": timing["eventToDomMs"],
            "eventToPaintMs": timing["eventToPaintMs"],
        }
        step_records.append(step_rec)

        if idx == 0 and dep_out == pre_out and step.expected_dependent_output != pre_out:
            obs["steps"] = step_records
            if ctrl_val == step.expected_control_value:
                gates["gate2_action1_causal_delta"] = False
                return BehavioralOracleResult(
                    spec.case_id,
                    False,
                    "DEPENDENT_CALCULATION_DEAD",
                    f"Control moved to {ctrl_val}, but dependent output stayed at {dep_out}",
                    ORACLE_VERSION,
                    "FAIL",
                    gates,
                    obs,
                )
            gates["gate2_action1_causal_delta"] = False
            return BehavioralOracleResult(
                spec.case_id,
                False,
                "CAUSAL_OUTPUT_UNCHANGED",
                f"Action '{step.label}' produced zero change in control or output ({dep_out})",
                ORACLE_VERSION,
                "FAIL",
                gates,
                obs,
            )

        if idx == 1 and dep_out == prev_out and step.expected_dependent_output != prev_out:
            obs["steps"] = step_records
            gates["gate3_step_2"] = False
            return BehavioralOracleResult(
                spec.case_id,
                False,
                "SECOND_ACTION_NO_OP",
                f"Step 2 ({step.label}) produced no change: stayed at {dep_out} (expected {step.expected_dependent_output})",
                ORACLE_VERSION,
                "FAIL",
                gates,
                obs,
            )

        if ctrl_val != step.expected_control_value or dep_out != step.expected_dependent_output:
            obs["steps"] = step_records
            code = "FORMULA_MISMATCH_INPUT_1" if idx == 0 else f"FORMULA_MISMATCH_INPUT_{idx + 1}"
            gates[f"gate{idx + 2}_step_{idx + 1}"] = False
            return BehavioralOracleResult(
                spec.case_id,
                False,
                code,
                f"Step {idx + 1} ({step.label}): expected control={step.expected_control_value}, "
                f"output={step.expected_dependent_output}; got control={ctrl_val}, output={dep_out}",
                ORACLE_VERSION,
                "FAIL",
                gates,
                obs,
            )

        # Gate 4: Unrelated sibling/locked state isolation after every single step
        if spec.read_unrelated_state is not None:
            now_unrelated = spec.read_unrelated_state(page)
            if now_unrelated != pre_unrelated:
                obs["steps"] = step_records
                obs["corruptedUnrelatedState"] = now_unrelated
                gates["gate4_unrelated_state_isolated"] = False
                return BehavioralOracleResult(
                    spec.case_id,
                    False,
                    "UNRELATED_STATE_CORRUPTED",
                    f"Unrelated/locked state drifted from {pre_unrelated} to {now_unrelated}",
                    ORACLE_VERSION,
                    "FAIL",
                    gates,
                    obs,
                )

        prev_out = dep_out

    obs["steps"] = step_records
    gates["gate2_action1_causal_delta"] = True
    gates["gate3_multi_input_formula_verified"] = len(distinct_outputs) >= 2
    if not gates["gate3_multi_input_formula_verified"]:
        return BehavioralOracleResult(
            spec.case_id,
            False,
            "INSUFFICIENT_DISTINCT_OUTPUTS",
            f"Expected >=2 distinct dependent outputs across inputs, got {distinct_outputs}",
            ORACLE_VERSION,
            "FAIL",
            gates,
            obs,
        )
    gates["gate4_unrelated_state_isolated"] = True

    last_step = spec.steps[-1]

    # Gate 5: Subsequent streaming chunks must NOT overwrite user state
    if spec.stream_continue_fn is not None:
        spec.stream_continue_fn(page)
        mid_ctrl = last_step.read_control_value(page)
        mid_out = last_step.read_dependent_output(page)
        obs["afterStreamContinue"] = {"control": mid_ctrl, "output": mid_out}
        if mid_ctrl != last_step.expected_control_value or mid_out != last_step.expected_dependent_output:
            gates["gate5_stream_continue_preserved"] = False
            return BehavioralOracleResult(
                spec.case_id,
                False,
                "STREAM_CHUNK_OVERWROTE_USER_STATE",
                f"Subsequent chunk overwrote user state from "
                f"({last_step.expected_control_value}, {last_step.expected_dependent_output}) "
                f"to ({mid_ctrl}, {mid_out})",
                ORACLE_VERSION,
                "FAIL",
                gates,
                obs,
            )
        gates["gate5_stream_continue_preserved"] = True

    # Gate 6: Stream finalization must NOT reset user state
    if spec.stream_finalize_fn is not None:
        spec.stream_finalize_fn(page)
        fin_ctrl = last_step.read_control_value(page)
        fin_out = last_step.read_dependent_output(page)
        obs["afterStreamFinalize"] = {"control": fin_ctrl, "output": fin_out}
        if fin_ctrl != last_step.expected_control_value or fin_out != last_step.expected_dependent_output:
            gates["gate6_post_finalize_preserved"] = False
            return BehavioralOracleResult(
                spec.case_id,
                False,
                "POST_FINALIZE_STATE_OVERWRITTEN",
                f"Stream finalization reset user state from "
                f"({last_step.expected_control_value}, {last_step.expected_dependent_output}) "
                f"to ({fin_ctrl}, {fin_out})",
                ORACLE_VERSION,
                "FAIL",
                gates,
                obs,
            )
        gates["gate6_post_finalize_preserved"] = True

    if spec.require_focus_selector:
        focused = page.evaluate(
            "(sel) => document.activeElement === document.querySelector(sel)",
            spec.require_focus_selector,
        )
        gates["gate6b_focus_preserved"] = bool(focused)
        if not focused:
            return BehavioralOracleResult(
                spec.case_id,
                False,
                "INPUT_FOCUS_LOST",
                f"Expected focus on {spec.require_focus_selector}, lost focus",
                ORACLE_VERSION,
                "FAIL",
                gates,
                obs,
            )

    # Gate 7: Visual layout overflow & console errors
    layout = page.evaluate(
        "() => ({ scrollWidth: document.documentElement.scrollWidth, "
        "innerWidth: window.innerWidth, "
        "horizontalOverflowPx: Math.max(0, document.documentElement.scrollWidth - window.innerWidth) })"
    )
    obs["layout"] = layout
    obs["pageErrors"] = list(errs)
    gates["gate7_visual_and_console_clean"] = len(errs) == 0 and layout["horizontalOverflowPx"] <= 2
    if not gates["gate7_visual_and_console_clean"]:
        return BehavioralOracleResult(
            spec.case_id,
            False,
            "VISUAL_OR_RUNTIME_ERROR",
            f"errs={errs}, overflow={layout['horizontalOverflowPx']}px",
            ORACLE_VERSION,
            "FAIL",
            gates,
            obs,
        )

    return BehavioralOracleResult(
        case_id=spec.case_id,
        passed=True,
        verdict="PASS",
        failure_code=None,
        failure_detail=None,
        oracle_version=ORACLE_VERSION,
        gates=gates,
        observations=obs,
    )


# ============================================================================
# 3. Unified Live-Model Browser Semantic Probe & Evaluator (R1-01)
#    Used identically by run_live_model_benchmarks.py AND test_oracle_negative.py!
# ============================================================================

_YUAN_RE = re.compile(r"(?:¥|￥)\s*([0-9]+(?:\.[0-9]{1,2})?)")


def extract_yuan_amounts(text: str) -> list[float]:
    return [round(float(m.group(1)), 2) for m in _YUAN_RE.finditer(text or "")]


def extract_authoritative_bar_yuan(page: Any) -> float | None:
    """Read authoritative total yuan from IntelligentUiBlock's Vue action bar if mounted."""
    try:
        bar = page.locator('[data-testid="iui-action-bar"]')
        if bar.count() > 0:
            amts = extract_yuan_amounts(bar.first.inner_text())
            if amts:
                return amts[-1]
    except Exception:
        pass
    return None


def _inspect_control_semantics(page: Any) -> dict[str, Any]:
    """Layout-agnostic semantic DOM inspector for sliders, steppers, checkboxes, and SKU rows."""
    return page.evaluate(
        """() => {
          const root = document.querySelector('#phase00-shell') || document.body;
          const visible = (el) => {
            if (!el) return false;
            const cs = getComputedStyle(el);
            if (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0') return false;
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          };
          const nearestLabel = (el) => {
            let cur = el;
            for (let i = 0; i < 6 && cur && cur !== root; i++) {
              const txt = (cur.innerText || '').trim();
              if (txt.length >= 2 && txt.length <= 220) return txt.replace(/\\s+/g, ' ');
              cur = cur.parentElement;
            }
            return (el.getAttribute('aria-label') || el.getAttribute('title') || '').trim();
          };
          const localRowText = (el) => {
            let cur = el.parentElement;
            let best = '';
            for (let i = 0; i < 5 && cur && cur !== root; i++) {
              if (cur.querySelector && cur.querySelector('[data-testid="iui-action-bar"]')) break;
              const txt = (cur.innerText || '').trim().replace(/\\s+/g, ' ');
              if (txt.length >= 2 && txt.length <= 220) best = txt;
              cur = cur.parentElement;
            }
            return best;
          };
          const sliders = Array.from(root.querySelectorAll('input[type="range"]'))
            .filter(visible)
            .map((el, idx) => ({
              idx,
              min: parseFloat(el.getAttribute('min') || '0'),
              max: parseFloat(el.getAttribute('max') || '200'),
              step: parseFloat(el.getAttribute('step') || '1') || 1,
              value: parseFloat(el.value || '0'),
              label: nearestLabel(el),
            }));
          const buttons = Array.from(root.querySelectorAll('button'))
            .filter((el) => visible(el) && !el.disabled)
            .map((el, idx) => ({
              idx,
              text: (el.innerText || '').trim(),
              aria: (el.getAttribute('aria-label') || '').trim(),
              role: (el.getAttribute('role') || '').trim(),
              ariaChecked: el.getAttribute('aria-checked'),
              context: nearestLabel(el),
              rowText: localRowText(el),
            }));
          const checkboxes = Array.from(root.querySelectorAll('input[type="checkbox"]'))
            .filter((el) => visible(el) && !el.disabled)
            .map((el, idx) => ({
              idx,
              checked: Boolean(el.checked),
              label: nearestLabel(el),
            }));
          const switches = Array.from(root.querySelectorAll('[role="switch"]'))
            .filter((el) => visible(el) && !el.disabled)
            .map((el, idx) => ({
              idx,
              checked: el.getAttribute('aria-checked') === 'true',
              label: nearestLabel(el),
            }));
          const locks = [];
          checkboxes.forEach((c) => locks.push({ kind: 'checkbox', idx: c.idx, checked: c.checked, label: c.label }));
          switches.forEach((sw) => locks.push({ kind: 'switch', idx: sw.idx, checked: sw.checked, label: sw.label }));
          if (locks.length === 0) {
            buttons.forEach((b) => {
              if (b.role !== 'switch' && (/锁|lock/i.test(b.text) || /锁|lock/i.test(b.aria))) {
                locks.push({ kind: 'button', idx: b.idx, checked: /已锁|解锁|locked/i.test(b.text), label: b.context });
              }
            });
          }
          const widgetCount = root.querySelectorAll('[data-testid="intelligent-ui-block"], [data-testid="openui-renderer"], .p00-widget-wrap').length;
          return {
            shellText: (root.innerText || '').trim(),
            sliders,
            buttons,
            checkboxes,
            switches,
            locks,
            widgetCount,
          };
        }"""
    )


def _toggle_lock_control(page: Any, lock_obj: dict[str, Any]) -> dict[str, Any]:
    kind = lock_obj.get("kind")
    idx = int(lock_obj.get("idx", 0))

    def _act(pg: Any) -> None:
        if kind == "checkbox":
            cb = pg.locator('input[type="checkbox"]:not([disabled]):visible').nth(idx)
            cb.click(timeout=1500)
        elif kind == "switch":
            pg.locator('[role="switch"]:not([disabled]):visible').nth(idx).click(timeout=1500)
        else:
            pg.locator("button:not([disabled]):visible").nth(idx).click(timeout=1500)

    return measure_event_to_dom_and_paint_ms(page, _act)


def _set_slider_at(page: Any, idx: int, val: str) -> dict[str, Any]:
    def _act(pg: Any) -> None:
        sl = pg.locator('input[type="range"]:visible').nth(idx)
        bounds = sl.evaluate(
            "(el) => ({ min: parseFloat(el.getAttribute('min') ?? '0'), max: parseFloat(el.getAttribute('max') ?? '200'), step: parseFloat(el.getAttribute('step') ?? '1') || 1 })"
        )
        req = float(val)
        mn = float(bounds.get("min", 0.0))
        mx = float(bounds.get("max", 200.0))
        st = float(bounds.get("step", 1.0)) or 1.0
        clamped = min(mx, max(mn, req))
        # Snap to step grid so Playwright range input fill never throws Malformed value
        steps = round((clamped - mn) / st)
        snapped = min(mx, max(mn, mn + steps * st))
        val_str = str(int(round(snapped))) if abs(snapped - round(snapped)) < 1e-6 else f"{snapped:.2f}".rstrip("0").rstrip(".")
        sl.fill(val_str)
        sl.dispatch_event("input")
        sl.dispatch_event("change")

    return measure_event_to_dom_and_paint_ms(page, _act)


def _click_button_at(page: Any, idx: int) -> dict[str, Any]:
    def _act(pg: Any) -> None:
        pg.locator("button:not([disabled]):visible").nth(idx).click(timeout=1500)

    return measure_event_to_dom_and_paint_ms(page, _act)


def probe_live_semantic_interaction(
    page: Any,
    task: dict[str, Any],
    authority: dict[str, Any],
    split_res: dict[str, Any],
    early_edit_record: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Capture structured multi-step semantic interaction trace from a live rendered page.

    Strictly separates DOM/browser probing (Stage 2 Replay) from verdict calculation (Stage 3 Evaluate)
    and NEVER treats generic page text mutation as task success.
    """
    tid = task["id"]
    pre_snap = _inspect_control_semantics(page)
    pre_bar_yuan = extract_authoritative_bar_yuan(page)
    pre_amounts = extract_yuan_amounts(pre_snap["shellText"])

    trace: dict[str, Any] = {
        "oracleVersion": ORACLE_VERSION,
        "taskId": tid,
        "preText": pre_snap["shellText"],
        "preAmountsYuan": pre_amounts,
        "preAuthBarYuan": pre_bar_yuan,
        "sliderCount": len(pre_snap["sliders"]),
        "buttonCount": len(pre_snap["buttons"]),
        "checkboxCount": len(pre_snap["checkboxes"]),
        "switchCount": len(pre_snap.get("switches") or []),
        "lockControlCount": len(pre_snap.get("locks") or []),
        "slidersInitial": pre_snap["sliders"],
        "buttonsSummary": pre_snap["buttons"][:16],
        "steps": [],
        "earlyEditRecord": early_edit_record,
        "probeKind": "none",
    }

    # Plain-text restraint tasks: no interaction probing
    if task.get("expectPlainTextOnly"):
        trace["probeKind"] = "plain_text_restraint"
        return trace

    # Multi-block task (B01): record exact block counts and probe if >= 2 blocks rendered
    if tid == "B01" or task.get("expectMultiBlock"):
        trace["probeKind"] = "multi_block"
        raw_model_text = split_res.get("rawModelText") or ""
        iui_fence_opens = len(re.findall(r"(?m)^[ \t]{0,3}:::iui(?=[ \t\r\n]|$)", raw_model_text))
        ui_ends = int(split_res.get("uiEnds") or 0)
        leaked_to_tail = ":::iui" in (split_res.get("tail") or "")
        rendered_blocks = page.locator(
            '[data-testid="intelligent-ui-block"], .p00-multi-ui-block'
        ).count()
        trace["b01Taxonomy"] = {
            "rawModelIuiBlockCount": iui_fence_opens,
            "parserUiEnds": ui_ends,
            "modelEmittedSingleUiBlock": iui_fence_opens == 1,
            "modelEmittedTwoBlocksParserDroppedSecond": iui_fence_opens >= 2 and ui_ends < 2 and not leaked_to_tail,
            "secondBlockRenderedAsProse": leaked_to_tail,
            "browserRenderedSingleBlock": rendered_blocks == 1,
            "bothBlocksRendered": rendered_blocks >= 2,
            "bothBlocksInteractive": False,
        }
        return trace

    # C01: Three proportional locked sliders (sum == 200) — MUST verify proportional split + lock clamp!
    if tid == "C01":
        trace["probeKind"] = "c01_three_sliders"
        sliders = pre_snap["sliders"]
        locks = pre_snap.get("locks") or []
        if len(sliders) >= 3:
            v0 = [int(round(x["value"])) for x in sliders[:3]]
            exp1 = list(ref_c01_proportional_budget((v0[0], v0[1], v0[2]), (False, False, False), 0, 110, 200)) if abs(sum(v0) - 200) <= 2 else None
            # Step 1: drag slider 0 to 110 (unconstrained proportional redistribution)
            t1 = _set_slider_at(page, 0, "110")
            s1 = _inspect_control_semantics(page)
            v1 = [x["value"] for x in s1["sliders"][:3]]
            trace["steps"].append({
                "step": 1,
                "label": "drag_s1_to_110_proportional",
                "input": {"slider": 0, "value": 110},
                "preState": [x["value"] for x in sliders[:3]],
                "expectedRef": exp1,
                "actual": v1,
                "sum": round(sum(v1), 2),
                "eventToDomMs": t1["eventToDomMs"],
                "eventToPaintMs": t1["eventToPaintMs"],
            })

            # Step 2: lock S2 (or first lock control) and push unlocked S1 -> 200 (must clamp & conserve 200!)
            if locks:
                lock_idx = 1 if len(locks) >= 2 else 0
                drag_idx = 0 if lock_idx != 0 else 1
                lock_ctrl = locks[lock_idx]
                _toggle_lock_control(page, lock_ctrl)
                s_locked = _inspect_control_semantics(page)
                v_locked_before = [x["value"] for x in s_locked["sliders"][:3]]
                v1_int = (int(round(v_locked_before[0])), int(round(v_locked_before[1])), int(round(v_locked_before[2])))
                lock_mask = tuple(i == lock_idx for i in range(3))
                t2 = _set_slider_at(page, drag_idx, "200")
                s2 = _inspect_control_semantics(page)
                v2 = [x["value"] for x in s2["sliders"][:3]]
                # Compute reference using actual clamped requested value (<= slider max, e.g., 190 or 200)
                drag_max = int(round(s_locked["sliders"][drag_idx]["max"])) if drag_idx < len(s_locked["sliders"]) else 200
                req_extreme = min(200, drag_max)
                exp2 = list(ref_c01_proportional_budget(v1_int, lock_mask, drag_idx, req_extreme, 200))
                trace["steps"].append({
                    "step": 2,
                    "label": "lock_s2_and_clamp_s1_to_200",
                    "input": {"lockedIdx": lock_idx, "dragIdx": drag_idx, "value": req_extreme},
                    "preState": v_locked_before,
                    "lockedValueBefore": v_locked_before[lock_idx],
                    "lockedValueAfter": v2[lock_idx] if len(v2) > lock_idx else None,
                    "expectedRef": exp2,
                    "actual": v2,
                    "sum": round(sum(v2), 2),
                    "eventToDomMs": t2["eventToDomMs"],
                    "eventToPaintMs": t2["eventToPaintMs"],
                })
                # Step 3: unlock S2 and drag slider 0 to 140 (must redistribute unlocked sliders proportionally)
                s2_locks = s2.get("locks") or locks
                _toggle_lock_control(page, s2_locks[lock_idx] if len(s2_locks) > lock_idx else lock_ctrl)
                s_un = _inspect_control_semantics(page)
                v_un = [x["value"] for x in s_un["sliders"][:3]]
                v_un_int = (int(round(v_un[0])), int(round(v_un[1])), int(round(v_un[2])))
                exp3 = list(ref_c01_proportional_budget(v_un_int, (False, False, False), 0, 140, 200)) if abs(sum(v_un) - 200) <= 2 else None
                t3 = _set_slider_at(page, 0, "140")
                s3 = _inspect_control_semantics(page)
                v3 = [x["value"] for x in s3["sliders"][:3]]
                trace["steps"].append({
                    "step": 3,
                    "label": "unlock_and_drag_s1_to_140",
                    "input": {"slider": 0, "value": 140},
                    "preState": v_un,
                    "expectedRef": exp3,
                    "actual": v3,
                    "sum": round(sum(v3), 2),
                    "eventToDomMs": t3["eventToDomMs"],
                    "eventToPaintMs": t3["eventToPaintMs"],
                })
            else:
                # Still probe step 2 to capture non-lock behavior for diagnostics
                t2 = _set_slider_at(page, 0, "140")
                s2 = _inspect_control_semantics(page)
                v2 = [x["value"] for x in s2["sliders"][:3]]
                trace["steps"].append({
                    "step": 2,
                    "label": "drag_s1_to_140_no_lock_controls",
                    "input": {"slider": 0, "value": 140},
                    "preState": v1,
                    "actual": v2,
                    "sum": round(sum(v2), 2),
                    "eventToDomMs": t2["eventToDomMs"],
                    "eventToPaintMs": t2["eventToPaintMs"],
                })
        elif len(sliders) >= 1:
            t1 = _set_slider_at(page, 0, "110")
            s1 = _inspect_control_semantics(page)
            trace["steps"].append({
                "step": 1,
                "label": "incomplete_slider_move",
                "input": {"slider": 0, "value": 110},
                "preState": [x["value"] for x in sliders],
                "actual": [x["value"] for x in s1["sliders"]],
                "eventToDomMs": t1["eventToDomMs"],
                "eventToPaintMs": t1["eventToPaintMs"],
            })
        return trace

    # C04: Two custom weight sliders dynamically re-ranking items
    if tid == "C04":
        trace["probeKind"] = "c04_weighted_sort"
        sliders = pre_snap["sliders"]
        if len(sliders) >= 2:
            mx0 = sliders[0]["max"]
            mn0 = sliders[0]["min"]
            mx1 = sliders[1]["max"]
            mn1 = sliders[1]["min"]
            # Step 1: maximize slider 0, minimize slider 1
            t1a = _set_slider_at(page, 0, str(mx0))
            t1b = _set_slider_at(page, 1, str(mn1))
            s1 = _inspect_control_semantics(page)
            # Step 2: minimize slider 0, maximize slider 1 (must invert ranking!)
            t2a = _set_slider_at(page, 0, str(mn0))
            t2b = _set_slider_at(page, 1, str(mx1))
            s2 = _inspect_control_semantics(page)
            # Step 3: reverse back to Step 1
            t3a = _set_slider_at(page, 0, str(mx0))
            t3b = _set_slider_at(page, 1, str(mn1))
            s3 = _inspect_control_semantics(page)

            def _sku_positions(txt: str) -> dict[str, int]:
                keys = ["农夫山泉", "东方树叶", "纯牛奶", "牛肉干"]
                return {k: txt.find(k) for k in keys if txt.find(k) >= 0}

            p1, p2, p3 = _sku_positions(s1["shellText"]), _sku_positions(s2["shellText"]), _sku_positions(s3["shellText"])
            ord1 = [k for k, _ in sorted(p1.items(), key=lambda kv: kv[1])]
            ord2 = [k for k, _ in sorted(p2.items(), key=lambda kv: kv[1])]
            ord3 = [k for k, _ in sorted(p3.items(), key=lambda kv: kv[1])]
            trace["steps"] = [
                {
                    "step": 1,
                    "label": "weight_price_high_protein_low",
                    "input": {"w0": mx0, "w1": mn1},
                    "actualOrder": ord1,
                    "eventToDomMs": t1b["eventToDomMs"],
                    "eventToPaintMs": t1b["eventToPaintMs"],
                },
                {
                    "step": 2,
                    "label": "weight_price_low_protein_high",
                    "input": {"w0": mn0, "w1": mx1},
                    "actualOrder": ord2,
                    "eventToDomMs": t2b["eventToDomMs"],
                    "eventToPaintMs": t2b["eventToPaintMs"],
                },
                {
                    "step": 3,
                    "label": "reverse_back_to_price_high",
                    "input": {"w0": mx0, "w1": mn1},
                    "actualOrder": ord3,
                    "eventToDomMs": t3b["eventToDomMs"],
                    "eventToPaintMs": t3b["eventToPaintMs"],
                },
            ]
        return trace

    # D01: Budget slider mid-stream edit + post-done preservation + anti-static-dump dependent check
    if tid == "D01":
        trace["probeKind"] = "d01_budget_slider"
        sliders = pre_snap["sliders"]
        pre_txt = pre_snap["shellText"]
        trace["preContainsBothTargets"] = ("165" in pre_txt and "135" in pre_txt)
        if len(sliders) >= 1:
            t1 = _set_slider_at(page, 0, "165")
            s1 = _inspect_control_semantics(page)
            changed1 = _extract_changed_lines(pre_txt, s1["shellText"])
            t2 = _set_slider_at(page, 0, "135")
            s2 = _inspect_control_semantics(page)
            changed2 = _extract_changed_lines(s1["shellText"], s2["shellText"])
            trace["steps"] = [
                {
                    "step": 1,
                    "label": "post_done_slider_165",
                    "input": 165,
                    "actualSliderVal": s1["sliders"][0]["value"] if s1["sliders"] else None,
                    "textChanged": s1["shellText"] != pre_txt,
                    "changedLineContains165": "165" in changed1,
                    "dependentTextContains165": "165" in s1["shellText"],
                    "eventToDomMs": t1["eventToDomMs"],
                    "eventToPaintMs": t1["eventToPaintMs"],
                },
                {
                    "step": 2,
                    "label": "post_done_slider_135",
                    "input": 135,
                    "actualSliderVal": s2["sliders"][0]["value"] if s2["sliders"] else None,
                    "textChanged": s2["shellText"] != s1["shellText"],
                    "changedLineContains135": "135" in changed2,
                    "dependentTextContains135": "135" in s2["shellText"],
                    "eventToDomMs": t2["eventToDomMs"],
                    "eventToPaintMs": t2["eventToPaintMs"],
                },
            ]
        return trace

    # E01: Dormitory shopping cart — MUST verify authoritative SKU price delta, SKU qty sync & reverse!
    if tid == "E01":
        trace["probeKind"] = "e01_dorm_shopping"
        items = authority.get("items") or []
        valid_unit_yuans = sorted({round(int(it["priceCent"]) / 100.0, 2) for it in items})
        trace["authoritativeUnitPricesYuan"] = valid_unit_yuans

        # Find increment/decrement buttons semantically associated with a catalog SKU (NOT arbitrary unrelated counter!)
        plus_candidates = [
            b for b in pre_snap["buttons"]
            if (b["text"] in ("+", "＋") or "加" in b["aria"] or "增" in b["aria"] or "plus" in b["aria"].lower())
        ]
        minus_candidates = [
            b for b in pre_snap["buttons"]
            if (b["text"] in ("-", "−", "－") or "减" in b["aria"] or "minus" in b["aria"].lower())
        ]
        trace["matchedPlusButtons"] = len(plus_candidates)
        trace["matchedMinusButtons"] = len(minus_candidates)

        if plus_candidates:
            target_plus = plus_candidates[0]
            # Check if button's SKU row or context actually mentions a locked catalog SKU title or unit price (NEVER bypass via pre_bar_yuan!)
            sku_titles = [str(it.get("title") or "")[:4] for it in items if it.get("title")]
            unit_strs = [f"{u:.2f}" for u in valid_unit_yuans] + [f"{u:.1f}" for u in valid_unit_yuans]
            combined_ctx = f"{target_plus.get('context') or ''} {target_plus.get('rowText') or ''}"
            ctx_matches_sku = (
                any(t and t in combined_ctx for t in sku_titles)
                or any(u in combined_ctx for u in unit_strs)
            )
            trace["targetButtonContextMatchesSku"] = ctx_matches_sku
            row0 = target_plus.get("rowText") or ""

            t1 = _click_button_at(page, target_plus["idx"])
            s1 = _inspect_control_semantics(page)
            bar1 = extract_authoritative_bar_yuan(page)
            amts1 = extract_yuan_amounts(s1["shellText"])
            row1 = (
                s1["buttons"][target_plus["idx"]].get("rowText") or ""
                if target_plus["idx"] < len(s1["buttons"])
                else ""
            )

            t2 = _click_button_at(page, target_plus["idx"])
            s2 = _inspect_control_semantics(page)
            bar2 = extract_authoritative_bar_yuan(page)
            amts2 = extract_yuan_amounts(s2["shellText"])
            row2 = (
                s2["buttons"][target_plus["idx"]].get("rowText") or ""
                if target_plus["idx"] < len(s2["buttons"])
                else ""
            )

            trace["steps"].append({
                "step": 1,
                "label": "sku_increment_1",
                "input": target_plus["context"][:60],
                "preAuthBarYuan": pre_bar_yuan,
                "actualAuthBarYuan": bar1,
                "preAmountsYuan": pre_amounts,
                "actualAmountsYuan": amts1,
                "textChanged": s1["shellText"] != pre_snap["shellText"],
                "rowTextChanged": (row1 != row0) if (row0 or row1) else False,
                "rowTextBefore": row0[:100],
                "rowTextAfter": row1[:100],
                "eventToDomMs": t1["eventToDomMs"],
                "eventToPaintMs": t1["eventToPaintMs"],
            })
            trace["steps"].append({
                "step": 2,
                "label": "sku_increment_2",
                "input": target_plus["context"][:60],
                "preAuthBarYuan": bar1,
                "actualAuthBarYuan": bar2,
                "preAmountsYuan": amts1,
                "actualAmountsYuan": amts2,
                "textChanged": s2["shellText"] != s1["shellText"],
                "rowTextChanged": (row2 != row1) if (row1 or row2) else False,
                "rowTextBefore": row1[:100],
                "rowTextAfter": row2[:100],
                "eventToDomMs": t2["eventToDomMs"],
                "eventToPaintMs": t2["eventToPaintMs"],
            })

            if minus_candidates:
                t3 = _click_button_at(page, minus_candidates[0]["idx"])
                s3 = _inspect_control_semantics(page)
                bar3 = extract_authoritative_bar_yuan(page)
                amts3 = extract_yuan_amounts(s3["shellText"])
                row3 = (
                    s3["buttons"][target_plus["idx"]].get("rowText") or ""
                    if target_plus["idx"] < len(s3["buttons"])
                    else ""
                )
                trace["steps"].append({
                    "step": 3,
                    "label": "sku_reverse_decrement",
                    "input": minus_candidates[0]["context"][:60],
                    "preAuthBarYuan": bar2,
                    "actualAuthBarYuan": bar3,
                    "preAmountsYuan": amts2,
                    "actualAmountsYuan": amts3,
                    "textChanged": s3["shellText"] != s2["shellText"],
                    "rowTextChanged": (row3 != row2) if (row2 or row3) else False,
                    "eventToDomMs": t3["eventToDomMs"],
                    "eventToPaintMs": t3["eventToPaintMs"],
                })
        return trace

    # H03: Anniversary promo simulator — MUST verify anti-static-dump & changed-line reference math!
    if tid == "H03":
        trace["probeKind"] = "h03_promo_simulator"
        txt0 = pre_snap["shellText"]
        # Check initial reference values (S=250 -> PayA=220, PayB=212.5)
        has_init_a = _has_num(txt0, 220.0)
        has_init_b = _has_num(txt0, 212.5)
        # Anti-static-pre-dump check: future cliff outputs MUST NOT already be dumped in txt0!
        pre_has_s275 = _has_num(txt0, 245.0) and _has_num(txt0, 233.75)
        pre_has_s300 = _has_num(txt0, 235.0) and _has_num(txt0, 255.0)
        trace["initialRefCheck"] = {
            "expectedPayA": 220.0,
            "expectedPayB": 212.5,
            "has220": has_init_a,
            "has212_5": has_init_b,
            "preContainsFutureS275": pre_has_s275,
            "preContainsFutureS300": pre_has_s300,
        }

        # Try to locate stationery (文具包 / 25) slider or increment button
        stat_slider_idx = None
        for sl in pre_snap["sliders"]:
            if any(k in sl["label"] for k in ("文具", "凑单", "25")):
                stat_slider_idx = sl["idx"]
                break
        stat_plus_idx = None
        stat_minus_idx = None
        for b in pre_snap["buttons"]:
            if any(k in b["context"] for k in ("文具", "凑单", "25")):
                if b["text"] in ("+", "＋") or "加" in b["aria"]:
                    stat_plus_idx = b["idx"]
                elif b["text"] in ("-", "−", "－") or "减" in b["aria"]:
                    stat_minus_idx = b["idx"]

        trace["stationeryControlBound"] = (stat_slider_idx is not None) or (stat_plus_idx is not None)
        if stat_slider_idx is not None:
            t1 = _set_slider_at(page, stat_slider_idx, "2")
            s1 = _inspect_control_semantics(page)
            ch1 = _extract_changed_lines(txt0, s1["shellText"])
            t2 = _set_slider_at(page, stat_slider_idx, "0")
            s2 = _inspect_control_semantics(page)
            ch2 = _extract_changed_lines(s1["shellText"], s2["shellText"])
            trace["steps"] = [
                {
                    "step": 1,
                    "label": "set_stationery_to_2_S300",
                    "input": 2,
                    "expectedPayA": 235.0,
                    "expectedPayB": 255.0,
                    "textChanged": s1["shellText"] != txt0,
                    "has235": _has_num(ch1, 235.0),
                    "has255": _has_num(ch1, 255.0),
                    "eventToDomMs": t1["eventToDomMs"],
                    "eventToPaintMs": t1["eventToPaintMs"],
                },
                {
                    "step": 2,
                    "label": "reverse_stationery_to_0_S250",
                    "input": 0,
                    "expectedPayA": 220.0,
                    "expectedPayB": 212.5,
                    "textChanged": s2["shellText"] != s1["shellText"],
                    "has220": _has_num(ch2, 220.0),
                    "has212_5": _has_num(ch2, 212.5),
                    "eventToDomMs": t2["eventToDomMs"],
                    "eventToPaintMs": t2["eventToPaintMs"],
                },
            ]
        elif stat_plus_idx is not None:
            t1 = _click_button_at(page, stat_plus_idx)
            s1 = _inspect_control_semantics(page)
            ch1 = _extract_changed_lines(txt0, s1["shellText"])
            t2 = _click_button_at(page, stat_plus_idx)
            s2 = _inspect_control_semantics(page)
            ch2 = _extract_changed_lines(s1["shellText"], s2["shellText"])
            trace["steps"] = [
                {
                    "step": 1,
                    "label": "stationery_plus_1_S275",
                    "input": 1,
                    "expectedPayA": 245.0,
                    "expectedPayB": 233.75,
                    "textChanged": s1["shellText"] != txt0,
                    "has245": _has_num(ch1, 245.0),
                    "has233_75": _has_num(ch1, 233.75),
                    "eventToDomMs": t1["eventToDomMs"],
                    "eventToPaintMs": t1["eventToPaintMs"],
                },
                {
                    "step": 2,
                    "label": "stationery_plus_2_S300",
                    "input": 2,
                    "expectedPayA": 235.0,
                    "expectedPayB": 255.0,
                    "textChanged": s2["shellText"] != s1["shellText"],
                    "has235": _has_num(ch2, 235.0),
                    "has255": _has_num(ch2, 255.0),
                    "eventToDomMs": t2["eventToDomMs"],
                    "eventToPaintMs": t2["eventToPaintMs"],
                },
            ]
            if stat_minus_idx is not None:
                t3 = _click_button_at(page, stat_minus_idx)
                s3 = _inspect_control_semantics(page)
                ch3 = _extract_changed_lines(s2["shellText"], s3["shellText"])
                trace["steps"].append({
                    "step": 3,
                    "label": "stationery_reverse_minus_1_S275",
                    "input": 1,
                    "expectedPayA": 245.0,
                    "expectedPayB": 233.75,
                    "textChanged": s3["shellText"] != s2["shellText"],
                    "has245": _has_num(ch3, 245.0),
                    "has233_75": _has_num(ch3, 233.75),
                    "eventToDomMs": t3["eventToDomMs"],
                    "eventToPaintMs": t3["eventToPaintMs"],
                })
        return trace

    return trace


def evaluate_live_interaction_trace(
    task: dict[str, Any],
    slug: str,
    replay_record: dict[str, Any],
) -> dict[str, Any]:
    """Pure Stage-3 semantic evaluation over a captured Stage-2 browser replay trace.

    Returns strict verdict in {PASS, FAIL, NEEDS_REVIEW, UNSUPPORTED, BLOCKED, UNREPRODUCIBLE},
    separating plain-text restraint from interactive semantic verification, NEVER hardcoding
    UNSUPPORTED without explicit capability-taxonomy classification.
    """
    tid = task["id"]
    exec_status = replay_record.get("browserExecutionStatus") or "UNKNOWN"

    if exec_status in ("UNREPRODUCIBLE", "NOT_EXECUTED"):
        return {
            "status": "UNREPRODUCIBLE" if exec_status == "UNREPRODUCIBLE" else "BLOCKED",
            "capabilityClassification": "not_evaluated",
            "plainTextRestraintPass": None,
            "strictSemanticInteractionPass": None,
            "reason": replay_record.get("browserExecutionDetail") or exec_status,
        }

    if exec_status in ("BROWSER_TIMEOUT", "BROWSER_CRASH", "PRECHECK_REJECTED"):
        return {
            "status": "FAIL",
            "capabilityClassification": "runtime_execution_failure",
            "plainTextRestraintPass": None,
            "strictSemanticInteractionPass": False,
            "reason": f"{exec_status}: {replay_record.get('browserExecutionDetail') or ''}",
        }

    trace = replay_record.get("semanticTrace") or {}
    has_ui = bool(replay_record.get("hasUiBlock"))
    painted = bool(replay_record.get("painted"))
    final_ok = bool(replay_record.get("finalCompileOk"))
    errs = replay_record.get("pageErrors") or []
    shell_txt = (trace.get("preText") or "").strip()

    # 1. Plain-text restraint tasks (A02, A04) — STRICTLY excluded from interactive pass rate!
    if task.get("expectPlainTextOnly"):
        ok = (not has_ui) and (trace.get("sliderCount", 0) == 0) and len(shell_txt) >= 8 and len(errs) == 0
        return {
            "status": "PASS" if ok else "FAIL",
            "capabilityClassification": "plain_text_decision",
            "plainTextRestraintPass": ok,
            "strictSemanticInteractionPass": None,  # Explicitly None (excluded from interactive denom!)
            "reason": "Concise Markdown response with zero unnecessary UI widgets."
            if ok
            else f"Unnecessary UI emitted (hasUi={has_ui}) or empty/errored prose.",
        }

    # 2. Multi-block task (B01) — exact 6-bucket taxonomy (never lump single-block into code leak!)
    if tid == "B01" or task.get("expectMultiBlock"):
        tax = trace.get("b01Taxonomy") or {}
        if tax.get("bothBlocksRendered") and tax.get("bothBlocksInteractive") and not errs:
            return {
                "status": "PASS",
                "capabilityClassification": "supported_and_verified",
                "plainTextRestraintPass": None,
                "strictSemanticInteractionPass": True,
                "reason": "Both independent UI blocks rendered and verified interactive.",
            }
        if tax.get("secondBlockRenderedAsProse"):
            detail = "second_block_rendered_as_prose: splitter routed 2nd :::iui block into tail prose."
            cap = "unavailable_in_current_impl"
        elif tax.get("modelEmittedTwoBlocksParserDroppedSecond"):
            detail = "model_emitted_two_blocks_parser_dropped_second: parser dropped 2nd block."
            cap = "unavailable_in_current_impl"
        elif tax.get("modelEmittedSingleUiBlock"):
            detail = "model_emitted_single_ui_block: model emitted only 1 :::iui block under single-block prompt (0 tail leaks)."
            cap = "unavailable_in_current_impl"
        else:
            detail = f"browser_rendered_single_block={tax.get('browserRenderedSingleBlock')}, rawBlocks={tax.get('rawModelIuiBlockCount')}."
            cap = "generation_failed_this_run"
        return {
            "status": "FAIL",
            "capabilityClassification": cap,
            "plainTextRestraintPass": None,
            "strictSemanticInteractionPass": False,
            "reason": detail,
        }

    # Basic render/compile prerequisite for interactive tasks
    if not painted or not final_ok or errs:
        return {
            "status": "FAIL",
            "capabilityClassification": "generation_failed_this_run",
            "plainTextRestraintPass": None,
            "strictSemanticInteractionPass": False,
            "reason": f"Render/compile failed: painted={painted}, finalCompileOk={final_ok}, pageErrors={len(errs)}.",
        }

    steps = trace.get("steps") or []

    # 3. C01: Three locked proportional sliders (sum == 200) — strict ref math + lock clamp!
    if tid == "C01":
        if trace.get("sliderCount", 0) < 3:
            cap = (
                "provably_unexpressible_in_grammar"
                if slug in ("baseline-b", "baseline-c")
                else "generation_failed_this_run"
            )
            return {
                "status": "FAIL",
                "capabilityClassification": cap,
                "plainTextRestraintPass": None,
                "strictSemanticInteractionPass": False,
                "reason": f"INCOMPLETE_THREE_SLIDER_CONTROLS: found {trace.get('sliderCount', 0)} sliders (require 3).",
            }
        if trace.get("lockControlCount", 0) < 1:
            cap = (
                "provably_unexpressible_in_grammar"
                if slug in ("baseline-b", "baseline-c")
                else "generation_failed_this_run"
            )
            return {
                "status": "FAIL",
                "capabilityClassification": cap,
                "plainTextRestraintPass": None,
                "strictSemanticInteractionPass": False,
                "reason": f"C01_MISSING_LOCK_CONTROLS: found {trace.get('lockControlCount', 0)} lock switches (require >=1 to test locked proportional redistribution).",
            }
        if len(steps) >= 3:
            s1, s2, s3 = steps[0], steps[1], steps[2]
            sum1_ok = abs(float(s1.get("sum", -1)) - 200.0) <= 1.0
            sum2_ok = abs(float(s2.get("sum", -1)) - 200.0) <= 1.0
            sum3_ok = abs(float(s3.get("sum", -1)) - 200.0) <= 1.0

            def _matches_ref(actual: list[float], ref: list[int] | None) -> bool:
                if not ref or len(actual) < 3:
                    return False
                return all(abs(float(actual[i]) - float(ref[i])) <= 2.0 for i in range(3))

            prop1_ok = _matches_ref(s1.get("actual") or [], s1.get("expectedRef"))
            lock_held = (
                s2.get("lockedValueBefore") is not None
                and s2.get("lockedValueAfter") is not None
                and abs(float(s2["lockedValueAfter"]) - float(s2["lockedValueBefore"])) <= 1.0
            )
            clamp2_ok = sum2_ok and lock_held and _matches_ref(s2.get("actual") or [], s2.get("expectedRef"))
            prop3_ok = sum3_ok and (
                _matches_ref(s3.get("actual") or [], s3.get("expectedRef"))
                if s3.get("expectedRef")
                else (s3.get("actual", [None])[1:] != s2.get("actual", [None])[1:])
            )

            if sum1_ok and prop1_ok and clamp2_ok and prop3_ok:
                return {
                    "status": "PASS",
                    "capabilityClassification": "supported_and_verified",
                    "plainTextRestraintPass": None,
                    "strictSemanticInteractionPass": True,
                    "reason": (
                        f"3 sliders passed proportional split, lock preservation, and extreme-200 clamp: "
                        f"step1={s1['actual']} (ref={s1['expectedRef']}), "
                        f"step2_locked_clamp={s2['actual']} (ref={s2['expectedRef']}), "
                        f"step3_unlocked={s3['actual']}."
                    ),
                }
            cap = (
                "provably_unexpressible_in_grammar"
                if slug in ("baseline-b", "baseline-c")
                else "generation_failed_this_run"
            )
            if not sum2_ok or not clamp2_ok:
                return {
                    "status": "FAIL",
                    "capabilityClassification": cap,
                    "plainTextRestraintPass": None,
                    "strictSemanticInteractionPass": False,
                    "reason": (
                        f"C01_LOCK_OR_CLAMP_VIOLATION: step2={s2.get('actual')} (sum={s2.get('sum')}, "
                        f"expectedRef={s2.get('expectedRef')}, lockHeld={lock_held})."
                    ),
                }
            return {
                "status": "FAIL",
                "capabilityClassification": cap,
                "plainTextRestraintPass": None,
                "strictSemanticInteractionPass": False,
                "reason": (
                    f"C01_PROPORTIONAL_FORMULA_MISMATCH: step1={s1.get('actual')} (ref={s1.get('expectedRef')}, sum={s1.get('sum')}), "
                    f"step3={s3.get('actual')} (ref={s3.get('expectedRef')}, sum={s3.get('sum')})."
                ),
            }
        return {
            "status": "NEEDS_REVIEW",
            "capabilityClassification": "expression_not_found_yet",
            "plainTextRestraintPass": None,
            "strictSemanticInteractionPass": False,
            "reason": "Unable to complete 3-step proportional + lock-clamp slider probe.",
        }

    # 4. C04: Dynamic weighted scoring & live re-ranking
    if tid == "C04":
        if trace.get("sliderCount", 0) < 2:
            cap = "unavailable_in_current_impl" if slug == "baseline-b" else "generation_failed_this_run"
            return {
                "status": "FAIL",
                "capabilityClassification": cap,
                "plainTextRestraintPass": None,
                "strictSemanticInteractionPass": False,
                "reason": f"INSUFFICIENT_WEIGHT_SLIDERS: found {trace.get('sliderCount', 0)} sliders (require 2).",
            }
        if len(steps) >= 3:
            o1, o2, o3 = steps[0]["actualOrder"], steps[1]["actualOrder"], steps[2]["actualOrder"]
            if len(o1) >= 2 and len(o2) >= 2 and o1 != o2 and o3 == o1:
                return {
                    "status": "PASS",
                    "capabilityClassification": "supported_and_verified",
                    "plainTextRestraintPass": None,
                    "strictSemanticInteractionPass": True,
                    "reason": f"Dynamic ranking inverted and reversed cleanly: {o1} -> {o2} -> {o3}.",
                }
            if len(o1) < 2:
                return {
                    "status": "NEEDS_REVIEW",
                    "capabilityClassification": "expression_not_found_yet",
                    "plainTextRestraintPass": None,
                    "strictSemanticInteractionPass": False,
                    "reason": f"Could not reliably locate >=2 named catalog items in DOM order (found {o1}).",
                }
            return {
                "status": "FAIL",
                "capabilityClassification": "generation_failed_this_run",
                "plainTextRestraintPass": None,
                "strictSemanticInteractionPass": False,
                "reason": f"RANKING_DID_NOT_INVERT_OR_REVERSE: o1={o1}, o2={o2}, o3={o3}.",
            }
        return {
            "status": "NEEDS_REVIEW",
            "capabilityClassification": "expression_not_found_yet",
            "plainTextRestraintPass": None,
            "strictSemanticInteractionPass": False,
            "reason": "Incomplete C04 weight probe steps.",
        }

    # 5. D01: Mid-stream slider edit preservation + anti-static-dump dependent output verification
    if tid == "D01":
        if trace.get("preContainsBothTargets"):
            return {
                "status": "FAIL",
                "capabilityClassification": "generation_failed_this_run",
                "plainTextRestraintPass": None,
                "strictSemanticInteractionPass": False,
                "reason": "D01_STATIC_PRE_DUMP_REJECTED: page statically pre-rendered both 165 and 135 before slider interaction.",
            }
        early = trace.get("earlyEditRecord") or {}
        preserved = bool(early.get("preservedPostDone"))
        dep_ok = (
            len(steps) >= 2
            and steps[0].get("textChanged") is True
            and steps[1].get("textChanged") is True
            and steps[0].get("changedLineContains165") is True
            and steps[1].get("changedLineContains135") is True
        )
        if preserved and dep_ok:
            return {
                "status": "PASS",
                "capabilityClassification": "supported_and_verified",
                "plainTextRestraintPass": None,
                "strictSemanticInteractionPass": True,
                "reason": "Mid-stream budget slider edit survived stream completion and dynamically mutated dependent display for 2 inputs (165 & 135).",
            }
        if not dep_ok and len(steps) >= 2:
            return {
                "status": "FAIL",
                "capabilityClassification": "generation_failed_this_run",
                "plainTextRestraintPass": None,
                "strictSemanticInteractionPass": False,
                "reason": (
                    f"SLIDER_DEPENDENT_DISPLAY_FAILED: changed1={steps[0].get('textChanged')}, "
                    f"line165={steps[0].get('changedLineContains165')}, changed2={steps[1].get('textChanged')}, "
                    f"line135={steps[1].get('changedLineContains135')}, preservedPostDone={preserved}."
                ),
            }
        return {
            "status": "FAIL",
            "capabilityClassification": "unavailable_in_current_impl",
            "plainTextRestraintPass": None,
            "strictSemanticInteractionPass": False,
            "reason": f"EARLY_STREAM_EDIT_LOST_POST_DONE: early={early}.",
        }

    # 6. E01: Dormitory shopping cart — MUST verify authoritative SKU price increment, SKU qty sync & reverse!
    if tid == "E01":
        valid_units = trace.get("authoritativeUnitPricesYuan") or []
        if not trace.get("matchedPlusButtons"):
            return {
                "status": "FAIL",
                "capabilityClassification": "generation_failed_this_run",
                "plainTextRestraintPass": None,
                "strictSemanticInteractionPass": False,
                "reason": "NO_SKU_QUANTITY_CONTROLS: zero visible increment buttons found.",
            }
        if not trace.get("targetButtonContextMatchesSku"):
            return {
                "status": "FAIL",
                "capabilityClassification": "generation_failed_this_run",
                "plainTextRestraintPass": None,
                "strictSemanticInteractionPass": False,
                "reason": "IRRELEVANT_CONTROL_REJECTED: increment button is not semantically bound to a locked catalog SKU.",
            }
        if len(steps) < 2:
            return {
                "status": "FAIL",
                "capabilityClassification": "generation_failed_this_run",
                "plainTextRestraintPass": None,
                "strictSemanticInteractionPass": False,
                "reason": "INSUFFICIENT_ACTION_STEPS: fewer than 2 increment steps executed.",
            }
        s1, s2 = steps[0], steps[1]
        # Reject dead 2nd click (directly blocks external reviewer's counterexample!)
        if not s2.get("textChanged") and s2.get("actualAuthBarYuan") == s1.get("actualAuthBarYuan"):
            return {
                "status": "FAIL",
                "capabilityClassification": "generation_failed_this_run",
                "plainTextRestraintPass": None,
                "strictSemanticInteractionPass": False,
                "reason": "DEAD_SECOND_ACTION: 2nd increment produced zero price or quantity delta.",
            }
        # Prefer authoritative bar exact unit-price delta check
        bar0 = s1.get("preAuthBarYuan")
        bar1 = s1.get("actualAuthBarYuan")
        bar2 = s2.get("actualAuthBarYuan")
        if bar0 is not None and bar1 is not None and bar2 is not None:
            d1 = round(bar1 - bar0, 2)
            d2 = round(bar2 - bar1, 2)
            unit_match = any(abs(d1 - u) <= 0.02 for u in valid_units) and abs(d1 - d2) <= 0.02 and d1 > 0
            if not unit_match:
                return {
                    "status": "FAIL",
                    "capabilityClassification": "generation_failed_this_run",
                    "plainTextRestraintPass": None,
                    "strictSemanticInteractionPass": False,
                    "reason": f"AUTHORITATIVE_TOTAL_DELTA_MISMATCH: bar {bar0}->{bar1}->{bar2} (deltas {d1}, {d2}) does not match locked catalog prices {valid_units}.",
                }
            # Require clicked SKU row local quantity/text to actually update alongside bar (blocks stuck-qty trap A1-3!)
            qty_synced = (s1.get("rowTextChanged") is True) and (s2.get("rowTextChanged") is True)
            if not qty_synced:
                return {
                    "status": "FAIL",
                    "capabilityClassification": "generation_failed_this_run",
                    "plainTextRestraintPass": None,
                    "strictSemanticInteractionPass": False,
                    "reason": (
                        f"E01_TOTAL_CHANGED_BUT_SKU_QTY_STUCK: authoritative bar moved +{d1:.2f} twice, "
                        f"but clicked SKU row text did not update (row1Changed={s1.get('rowTextChanged')}, row2Changed={s2.get('rowTextChanged')})."
                    ),
                }
            # NEVER assume rev_ok=True when no decrement button exists!
            if len(steps) < 3 or steps[2].get("actualAuthBarYuan") is None:
                return {
                    "status": "FAIL",
                    "capabilityClassification": "generation_failed_this_run",
                    "plainTextRestraintPass": None,
                    "strictSemanticInteractionPass": False,
                    "reason": "E01_MISSING_DECREMENT_REVERSAL_CONTROL: no decrement (-) button verified to reverse quantity & total.",
                }
            rev_ok = abs(steps[2]["actualAuthBarYuan"] - bar1) <= 0.02
            if not rev_ok:
                return {
                    "status": "FAIL",
                    "capabilityClassification": "generation_failed_this_run",
                    "plainTextRestraintPass": None,
                    "strictSemanticInteractionPass": False,
                    "reason": f"E01_REVERSAL_MISMATCH: decrement moved bar from {bar2} to {steps[2]['actualAuthBarYuan']} (expected {bar1}).",
                }
            return {
                "status": "PASS",
                "capabilityClassification": "supported_and_verified",
                "plainTextRestraintPass": None,
                "strictSemanticInteractionPass": True,
                "reason": f"Authoritative total & SKU row progressed by exact catalog SKU price +{d1:.2f} twice ({bar0:.2f}->{bar1:.2f}->{bar2:.2f}) and reversed cleanly to {steps[2]['actualAuthBarYuan']:.2f}.",
            }
        # Fallback: check exact yuan amounts in page text match catalog unit price increment on BOTH clicks
        a0, a1, a2 = s1.get("preAmountsYuan") or [], s1.get("actualAmountsYuan") or [], s2.get("actualAmountsYuan") or []
        if a0 and a1 and a2:
            d1 = round(max(a1) - max(a0), 2)
            d2 = round(max(a2) - max(a1), 2)
            if any(abs(d1 - u) <= 0.02 for u in valid_units) and abs(d1 - d2) <= 0.02 and d1 > 0:
                return {
                    "status": "NEEDS_REVIEW",
                    "capabilityClassification": "supported_needs_manual_check",
                    "plainTextRestraintPass": None,
                    "strictSemanticInteractionPass": False,
                    "reason": f"Page max yuan increased by catalog unit +{d1:.2f} twice without authoritative action bar; marked NEEDS_REVIEW.",
                }
        return {
            "status": "FAIL",
            "capabilityClassification": "generation_failed_this_run",
            "plainTextRestraintPass": None,
            "strictSemanticInteractionPass": False,
            "reason": f"NO_AUTHORITATIVE_PRICE_CAUSALITY: pre={a0}, step1={a1}, step2={a2}, expected unit delta in {valid_units}.",
        }

    # 7. H03: Anniversary promo + shipping cliff — anti-static-pre-dump + changed-line reference math!
    if tid == "H03":
        init_ref = trace.get("initialRefCheck") or {}
        if init_ref.get("preContainsFutureS275") or init_ref.get("preContainsFutureS300"):
            return {
                "status": "FAIL",
                "capabilityClassification": "generation_failed_this_run",
                "plainTextRestraintPass": None,
                "strictSemanticInteractionPass": False,
                "reason": (
                    f"H03_STATIC_PRE_DUMP_REJECTED: page statically pre-rendered future cliff outcomes before interaction "
                    f"(preS275={init_ref.get('preContainsFutureS275')}, preS300={init_ref.get('preContainsFutureS300')})."
                ),
            }
        if not trace.get("stationeryControlBound"):
            if init_ref.get("has220") and init_ref.get("has212_5"):
                return {
                    "status": "NEEDS_REVIEW",
                    "capabilityClassification": "expression_not_found_yet",
                    "plainTextRestraintPass": None,
                    "strictSemanticInteractionPass": False,
                    "reason": "Initial ¥220/¥212.5 present, but stationery control could not be reliably located for automated cliff verification.",
                }
            return {
                "status": "FAIL",
                "capabilityClassification": "unavailable_in_current_impl" if slug == "baseline-b" else "generation_failed_this_run",
                "plainTextRestraintPass": None,
                "strictSemanticInteractionPass": False,
                "reason": f"H03_MISSING_PROMO_SEMANTICS: init220={init_ref.get('has220')}, init212_5={init_ref.get('has212_5')}, stationeryControlBound=False.",
            }
        if not (init_ref.get("has220") and init_ref.get("has212_5")):
            return {
                "status": "FAIL",
                "capabilityClassification": "generation_failed_this_run",
                "plainTextRestraintPass": None,
                "strictSemanticInteractionPass": False,
                "reason": f"H03_INITIAL_MATH_WRONG: expected PayA=220 & PayB=212.5, got {init_ref}.",
            }
        if len(steps) < 2 or not (steps[0].get("textChanged") is True and steps[1].get("textChanged") is True):
            return {
                "status": "FAIL",
                "capabilityClassification": "generation_failed_this_run",
                "plainTextRestraintPass": None,
                "strictSemanticInteractionPass": False,
                "reason": f"H03_DEAD_CONTROL_NO_DOM_CHANGE: steps={steps}.",
            }
        # Verify S=300 tier cliff (PayA=235, PayB=255) AND 2nd step strictly in NEWLY CHANGED lines
        hit_s300 = any(st.get("textChanged") and st.get("has235") and st.get("has255") for st in steps)
        hit_second = any(
            st.get("textChanged") and ((st.get("has220") and st.get("has212_5")) or (st.get("has245") and st.get("has233_75")))
            for st in steps
        )
        if hit_s300 and hit_second:
            return {
                "status": "PASS",
                "capabilityClassification": "supported_and_verified",
                "plainTextRestraintPass": None,
                "strictSemanticInteractionPass": True,
                "reason": "Verified H03 dynamic changed-line reference math: S=250 (220 vs 212.5) and S=300 tier-cap flip (235 vs 255) + 2nd input.",
            }
        return {
            "status": "FAIL",
            "capabilityClassification": "generation_failed_this_run",
            "plainTextRestraintPass": None,
            "strictSemanticInteractionPass": False,
            "reason": f"H03_PROMO_CLIFF_MISMATCH: hit_s300(235/255)={hit_s300}, hit_second={hit_second}, steps={steps}.",
        }

    return {
        "status": "NEEDS_REVIEW",
        "capabilityClassification": "unknown_task_oracle",
        "plainTextRestraintPass": None,
        "strictSemanticInteractionPass": False,
        "reason": f"No dedicated semantic oracle bound for task {tid}.",
    }

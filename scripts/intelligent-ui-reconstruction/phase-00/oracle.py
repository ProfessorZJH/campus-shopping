#!/usr/bin/env python3
"""Unified Strict Semantic & Behavioral Evaluation Oracle (v3.0.0 — R1-01 + R2-01/02/05/06).

Single authoritative evaluation engine shared by:
  - test_oracle_negative.py (40 negative traps incl. R1/R2 external counterexamples + 4 positive controls)
  - run_deterministic_benchmarks.py (L1 deterministic browser benchmarks)
  - run_live_model_benchmarks.py / live_stage_runner.py (L2 browser replay + Stage 3 semantic evaluation)
  - verify_l3_realtime_stream.py (L3 real-time streaming & v2 trace compatibility audit)

Strict Anti-False-Positive Invariants (R1-01, R2-01, R2-02, R2-05, R2-06):
  NEVER passes a task based solely on:
    - generic page text mutation (`after != before`)
    - widget or component presence
    - zero console errors
    - arbitrary button click mutation or `any(delta == unitPrice)` unbound to clicked SKU
    - DOM keyword / prose `txt.find()` / pre-rendered number presence
    - input self `.value` mutation without dependent semantic output verification

Every interactive task uses integer-cent authoritative pricing, structured data-region extraction,
independent reference calculation, >= 2 distinct inputs + reverse/boundary checks, unrelated-state
isolation checks, pure `rAF` animation settlement, and real Event-to-DOM / Event-to-Paint timing
(never including artificial sleep delays). Legacy traces lacking v3 schema fields return
`INSUFFICIENT_TRACE` (never upgraded to `PASS` or mislabeled as product `FAIL`).
"""
from __future__ import annotations

from collections import Counter
from dataclasses import asdict, dataclass, field
from decimal import Decimal, InvalidOperation, ROUND_HALF_UP
import json
import math
from pathlib import Path
import re
from typing import Any, Callable

ORACLE_VERSION = "3.0.0"
TRACE_SCHEMA_VERSION = "3.0.0"


def yuan_str_to_cent(raw: str | float | int | None) -> int | None:
    """Convert a yuan numeric string/number into exact integer cents via Decimal (zero float drift)."""
    if raw is None:
        return None
    try:
        s = str(raw).strip().replace(",", "")
        s = re.sub(r"^[¥￥\s]+", "", s)
        if not s:
            return None
        d = Decimal(s)
        return int((d * Decimal("100")).quantize(Decimal("1"), rounding=ROUND_HALF_UP))
    except (InvalidOperation, ValueError):
        return None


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


def extract_yuan_cents(text: str) -> list[int]:
    out: list[int] = []
    for m in _YUAN_RE.finditer(text or ""):
        c = yuan_str_to_cent(m.group(1))
        if c is not None:
            out.append(c)
    return out


def extract_authoritative_bar_yuan(page: Any) -> float | None:
    """Read authoritative total yuan from IntelligentUiBlock's Vue action bar if mounted."""
    c = extract_authoritative_bar_cent(page)
    return round(c / 100.0, 2) if c is not None else None


def extract_authoritative_bar_cent(page: Any) -> int | None:
    """Read authoritative total in EXACT integer cents from Vue action bar `[data-testid="iui-action-bar"]`."""
    try:
        bar = page.locator('[data-testid="iui-action-bar"]')
        if bar.count() > 0:
            cents = extract_yuan_cents(bar.first.inner_text())
            if cents:
                return cents[-1]
    except Exception:
        pass
    return None


_CATALOG_FIXTURE_CACHE: dict[str, dict[str, Any]] | None = None


def _get_catalog_fixture_by_sku() -> dict[str, dict[str, Any]]:
    global _CATALOG_FIXTURE_CACHE
    if _CATALOG_FIXTURE_CACHE is None:
        cat_path = Path(__file__).resolve().parent / "catalog_fixture.json"
        if cat_path.exists():
            data = json.loads(cat_path.read_text(encoding="utf-8"))
            _CATALOG_FIXTURE_CACHE = {str(it["skuId"]): it for it in (data.get("items") or [])}
        else:
            _CATALOG_FIXTURE_CACHE = {}
    return _CATALOG_FIXTURE_CACHE


def _normalize_authority_items(authority_or_items: Any) -> list[dict[str, Any]]:
    """Normalize authority payload whether passed as `list[item]`, `dict[skuId, item]`,
    or full `authority` dict (`{"items": list|dict}`), enriching nutrition/unit fields from catalog_fixture.
    """
    raw = authority_or_items
    if isinstance(raw, dict):
        if "items" in raw and isinstance(raw["items"], (list, dict)):
            raw = raw["items"]
    if isinstance(raw, dict):
        items_list = [v for v in raw.values() if isinstance(v, dict)]
    elif isinstance(raw, list):
        items_list = [v for v in raw if isinstance(v, dict)]
    else:
        items_list = []

    cat_map = _get_catalog_fixture_by_sku()
    normalized: list[dict[str, Any]] = []
    for it in items_list:
        sid = str(it.get("skuId") or "")
        cat = cat_map.get(sid) or {}
        attrs = it.get("attributes") if isinstance(it.get("attributes"), dict) else {}
        merged = dict(it)
        if merged.get("proteinG") is None:
            merged["proteinG"] = attrs.get("proteinG") if attrs.get("proteinG") is not None else cat.get("proteinG")
        if merged.get("unitWeightG") is None:
            merged["unitWeightG"] = cat.get("unitWeightG")
        if merged.get("unitVolumeMl") is None:
            merged["unitVolumeMl"] = cat.get("unitVolumeMl")
        normalized.append(merged)
    return normalized


def _build_sku_match_specs(authority_items: Any) -> list[dict[str, Any]]:
    """Build unambiguous per-SKU identity descriptors from frozen/locked authority items."""
    aliases_by_id = {
        "sku_water_550": ["农夫山泉", "饮用天然水"],
        "sku_oolong_500": ["东方树叶", "无糖乌龙茶"],
        "sku_cola_zero_500": ["可口可乐零度", "零度无糖汽水", "零度可乐"],
        "sku_iced_tea_1000": ["康师傅冰红茶", "冰红茶"],
        "sku_americano_300": ["隅田川", "冷萃冰美式"],
        "sku_milk_250x6": ["伊利纯牛奶", "纯牛奶"],
        "sku_nuts_daily_175": ["三只松鼠", "每日坚果"],
        "sku_chips_sea_135": ["乐事海盐", "大包薯片"],
        "sku_konjac_spicy_20": ["卫龙香辣", "魔芋爽"],
        "sku_beef_jerky_100": ["科尔沁", "风干牛肉干", "牛肉干"],
        "sku_noodle_tomato_5": ["白象番茄", "番茄牛腩面"],
        "sku_tissue_pack_6": ["维达超韧", "三层抽纸"],
    }
    raw_specs: list[dict[str, Any]] = []
    for it in _normalize_authority_items(authority_items):
        sid = str(it.get("skuId") or "")
        title = str(it.get("title") or "").strip()
        toks: list[str] = []
        if title:
            toks.append(title)
            base_word = re.split(r"[\s·/（(]", title)[0].strip()
            if len(base_word) >= 3 and base_word not in toks:
                toks.append(base_word)
            if len(title) >= 4 and title[:4] not in toks:
                toks.append(title[:4])
        for al in aliases_by_id.get(sid, []):
            if al not in toks:
                toks.append(al)
        raw_specs.append({
            "skuId": sid,
            "title": title,
            "priceCent": int(it.get("priceCent", 0)),
            "proteinG": it.get("proteinG"),
            "unitWeightG": it.get("unitWeightG"),
            "unitVolumeMl": it.get("unitVolumeMl"),
            "tokens": toks,
        })
    for sp in raw_specs:
        other_titles = " ".join(o["title"] for o in raw_specs if o["skuId"] != sp["skuId"])
        uniq = [t for t in sp["tokens"] if t and t not in other_titles]
        sp["tokens"] = uniq if uniq else ([sp["title"]] if sp["title"] else [sp["skuId"]])
    return raw_specs


def inspect_e01_sku_rows_and_summary(
    page: Any,
    authority_items: list[dict[str, Any]],
) -> dict[str, Any]:
    """R2-01 & R2-06: Extract per-SKU row bindings (exact integer qty, row subtotal cents,
    exact +/- button indices) and page budget summary numbers without relying on `rowTextChanged`.
    """
    specs = _build_sku_match_specs(authority_items)
    raw = page.evaluate(
        """(specs) => {
          const root = document.querySelector('#phase00-shell') || document.body;
          const visible = (el) => {
            if (!el) return false;
            const cs = getComputedStyle(el);
            if (cs.display === 'none' || cs.visibility === 'hidden') return false;
            if (cs.opacity === '0' && !(typeof el.getAnimations === 'function' && el.getAnimations().length > 0)) return false;
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          };
          const allButtons = Array.from(root.querySelectorAll('button')).filter((b) => visible(b) && !b.disabled);
          const btnIndexOf = (el) => allButtons.indexOf(el);
          const isPlusBtn = (b) => {
            const t = (b.innerText || '').trim();
            const a = (b.getAttribute('aria-label') || '').trim();
            return t === '+' || t === '＋' || t === '+1' || /加|增|plus/i.test(a);
          };
          const isMinusBtn = (b) => {
            const t = (b.innerText || '').trim();
            const a = (b.getAttribute('aria-label') || '').trim();
            return t === '-' || t === '−' || t === '－' || t === '-1' || /减|minus/i.test(a);
          };

          const matchSkusInText = (txt) => {
            const hits = [];
            for (const sp of specs) {
              if (sp.tokens.some((tok) => tok && txt.includes(tok))) hits.push(sp.skuId);
            }
            return hits;
          };

          const candidates = Array.from(root.querySelectorAll('div, li, tr, section, article')).filter((el) => {
            if (!visible(el)) return false;
            if (el.closest('[data-testid="iui-action-bar"]')) return false;
            if (el.querySelector('[data-testid="iui-action-bar"]')) return false;
            const txt = (el.innerText || '').trim();
            return txt.length >= 4 && txt.length <= 360;
          });

          const bySku = {};
          for (const el of candidates) {
            const txt = (el.innerText || '').trim().replace(/\\s+/g, ' ');
            const hits = matchSkusInText(txt);
            if (hits.length !== 1) continue;
            const skuId = hits[0];
            const elBtns = Array.from(el.querySelectorAll('button')).filter((b) => visible(b) && !b.disabled);
            const plusBtns = elBtns.filter(isPlusBtn);
            const minusBtns = elBtns.filter(isMinusBtn);
            const numInputs = Array.from(el.querySelectorAll('input[type="number"]')).filter(visible);
            const hasCtrl = plusBtns.length > 0 || minusBtns.length > 0 || numInputs.length > 0;
            const prev = bySku[skuId];
            if (!prev) {
              bySku[skuId] = { el, txt, plusBtns, minusBtns, numInputs, hasCtrl };
            } else if (hasCtrl && !prev.hasCtrl) {
              bySku[skuId] = { el, txt, plusBtns, minusBtns, numInputs, hasCtrl };
            } else if (hasCtrl === prev.hasCtrl && txt.length < prev.txt.length) {
              bySku[skuId] = { el, txt, plusBtns, minusBtns, numInputs, hasCtrl };
            }
          }

          const parseQty = (el, txt, plusBtns, minusBtns, numInputs) => {
            if (numInputs.length > 0) {
              const v = parseInt(numInputs[0].value, 10);
              if (!Number.isNaN(v)) return v;
            }
            const qtyEl = el.querySelector('[data-testid*="qty"], [class*="qty-val"], [class*="stepper__val"], [class*="stepper-val"], [class*="stepper-value"]');
            if (qtyEl && visible(qtyEl)) {
              const m = (qtyEl.innerText || '').trim().match(/^(\\d+)$/);
              if (m) return parseInt(m[1], 10);
            }
            if (plusBtns.length > 0) {
              const spParent = plusBtns[0].parentElement;
              if (spParent) {
                const spTxt = (spParent.innerText || '').trim().replace(/\\s+/g, ' ');
                const mStep = spTxt.match(/(?:[-−－]\\s*)?(\\d+)\\s*[+＋]/);
                if (mStep) return parseInt(mStep[1], 10);
                const mStep2 = spTxt.match(/[+＋]\\s*(\\d+)/);
                if (mStep2) return parseInt(mStep2[1], 10);
              }
            }
            const cleaned = txt.replace(/\\d+\\s*(?:ml|ML|g|G|kg|L)/g, '').replace(/库存\\s*\\d+/g, '');
            const mMul = cleaned.match(/[¥￥]\\s*[0-9]+(?:\\.[0-9]{1,2})?\\s*[×xX*]\\s*(\\d+)/);
            if (mMul) return parseInt(mMul[1], 10);
            const mLbl = cleaned.match(/(?:数量|件数|份数|已选|qty)\\s*[:：=]?\\s*(\\d+)/i);
            if (mLbl) return parseInt(mLbl[1], 10);
            return null;
          };

          const parseSubtotalStr = (el, txt, unitPriceCent) => {
            const subEl = el.querySelector('[data-testid*="subtotal"], [class*="subtotal"], [class*="row-total"]');
            if (subEl && visible(subEl)) {
              const m = (subEl.innerText || '').match(/[¥￥]\\s*([0-9]+(?:\\.[0-9]{1,2})?)/);
              if (m) return m[1];
            }
            const mLbl = txt.match(/(?:小计|行小计|合计)\\s*[:：]?\\s*[¥￥]\\s*([0-9]+(?:\\.[0-9]{1,2})?)/);
            if (mLbl) return mLbl[1];
            const stripped = txt
              .replace(/[¥￥]\\s*[0-9]+(?:\\.[0-9]{1,2})?\\s*[×xX*]\\s*\\d+/g, ' ')
              .replace(/·\\s*[¥￥]\\s*[0-9]+(?:\\.[0-9]{1,2})?\\s*(?:·|$)/g, ' ');
            const matches = [...stripped.matchAll(/[¥￥]\\s*([0-9]+(?:\\.[0-9]{1,2})?)/g)].map((m) => m[1]);
            if (matches.length === 1) {
              const hasMulOrSubtotalCue = /[×xX*]\\s*\\d+|小计|·\\s*[¥￥]/.test(txt);
              if (hasMulOrSubtotalCue) return matches[0];
              const cents = Math.round(parseFloat(matches[0]) * 100);
              if (cents !== unitPriceCent) return matches[0];
            } else if (matches.length >= 2) {
              const nonUnit = matches.find((v) => Math.round(parseFloat(v) * 100) !== unitPriceCent);
              return nonUnit || matches[matches.length - 1];
            }
            return null;
          };

          const rows = [];
          for (const sp of specs) {
            const rec = bySku[sp.skuId];
            if (!rec) continue;
            const qty = parseQty(rec.el, rec.txt, rec.plusBtns, rec.minusBtns, rec.numInputs);
            const subStr = parseSubtotalStr(rec.el, rec.txt, sp.priceCent);
            rows.push({
              skuId: sp.skuId,
              title: sp.title,
              authoritativeUnitPriceCent: sp.priceCent,
              qty,
              rowSubtotalYuanStr: subStr,
              rowText: rec.txt.slice(0, 180),
              plusButtonIdx: rec.plusBtns.length > 0 ? btnIndexOf(rec.plusBtns[0]) : null,
              minusButtonIdx: rec.minusBtns.length > 0 ? btnIndexOf(rec.minusBtns[0]) : null,
              plusCountInRow: rec.plusBtns.length,
              minusCountInRow: rec.minusBtns.length,
            });
          }

          const shellTxt = (root.innerText || '').trim().replace(/\\s+/g, ' ');
          const isFlowing = Boolean(root.querySelector('.is-flowing'));
          let summaryTotalStr = null;
          let summaryBudgetStr = null;
          let summaryRemainStr = null;
          let summaryRemainIsOver = false;
          let summaryPerPersonStr = null;
          let summaryPeople = null;
          let aaBaseStr = null;
          let aaRemCount = null;
          let aaRemStr = null;

          const cells = Array.from(
            root.querySelectorAll('.iui-dil-summary__cell, .cmt-summary-cell, [data-testid*="summary-cell"], [class*="summary-cell"], [class*="summary__cell"]')
          ).filter(visible);
          for (const c of cells) {
            const lblEl = c.querySelector('.iui-dil-summary__label, .cmt-summary-label, [class*="summary-label"], [class*="summary__label"]');
            const valEl = c.querySelector('.iui-dil-summary__val, .cmt-summary-val, [class*="summary-val"], [class*="summary__val"]');
            const lbl = ((lblEl ? lblEl.innerText : c.innerText) || '').trim();
            const val = ((valEl ? valEl.innerText : c.innerText) || '').trim();
            const mVal = val.match(/(-?)[¥￥]\\s*([0-9]+(?:\\.[0-9]{1,2})?)/);
            if (/当前预算|总预算/.test(lbl) && mVal) summaryBudgetStr = mVal[2];
            if (/商品合计|预算已用/.test(lbl)) {
              if (mVal) summaryTotalStr = mVal[2];
              const mPp = lbl.match(/人均\\s*[¥￥]\\s*([0-9]+(?:\\.[0-9]{1,2})?)/);
              if (mPp) summaryPerPersonStr = mPp[1];
            }
            if (/剩余预算|超出预算|预算余量/.test(lbl) && mVal) {
              summaryRemainStr = mVal[2];
              summaryRemainIsOver = /超出预算/.test(lbl) || mVal[1] === '-';
            }
          }
          const mPpl = shellTxt.match(/人均分摊\\s*\\((\\d+)人\\)/) || shellTxt.match(/共\\s*(\\d+)\\s*人/);
          if (mPpl) summaryPeople = parseInt(mPpl[1], 10);
          const mAa = shellTxt.match(/群收款实算：人均\\s*[¥￥]([0-9]+\\.[0-9]{2})(?:（其中\\s*(\\d+)\\s*人\\s*[¥￥]([0-9]+\\.[0-9]{2})）)?/);
          if (mAa) {
            aaBaseStr = mAa[1];
            aaRemCount = mAa[2] ? parseInt(mAa[2], 10) : 0;
            aaRemStr = mAa[3] || null;
          }
          const barEl = root.querySelector('[data-testid="iui-action-bar"]');
          let barTotalStr = null;
          if (barEl && visible(barEl)) {
            const ms = [...(barEl.innerText || '').matchAll(/[¥￥]\\s*([0-9]+(?:\\.[0-9]{1,2})?)/g)];
            if (ms.length) barTotalStr = ms[ms.length - 1][1];
          }

          return {
            rows,
            summary: {
              hasBudgetSummaryCells: cells.length > 0,
              isFlowing,
              summaryTotalStr,
              summaryBudgetStr,
              summaryRemainStr,
              summaryRemainIsOver,
              summaryPerPersonStr,
              summaryPeople,
              aaBaseStr,
              aaRemCount,
              aaRemStr,
              barTotalStr,
            },
          };
        }""",
        specs,
    )

    for r in raw["rows"]:
        r["rowSubtotalCent"] = yuan_str_to_cent(r.get("rowSubtotalYuanStr"))
    sm = raw["summary"]
    sm["summaryTotalCent"] = yuan_str_to_cent(sm.get("summaryTotalStr"))
    sm["summaryBudgetCent"] = yuan_str_to_cent(sm.get("summaryBudgetStr"))
    rem_c = yuan_str_to_cent(sm.get("summaryRemainStr"))
    sm["summaryRemainCent"] = (-rem_c if (rem_c is not None and sm.get("summaryRemainIsOver")) else rem_c)
    sm["summaryPerPersonCent"] = yuan_str_to_cent(sm.get("summaryPerPersonStr"))
    sm["aaBaseCent"] = yuan_str_to_cent(sm.get("aaBaseStr"))
    sm["aaRemCent"] = yuan_str_to_cent(sm.get("aaRemStr"))
    sm["barTotalCent"] = yuan_str_to_cent(sm.get("barTotalStr"))
    return raw


def wait_for_animation_settlement(
    page: Any,
    timeout_ms: float = 1500.0,
    stable_frames: int = 3,
) -> dict[str, Any]:
    """R2-06: Wait via pure `requestAnimationFrame` convergence (ZERO fixed sleep!) until animated
    summary numbers stop moving (`.is-flowing` cleared AND values identical across `stable_frames`
    consecutive rAF frames), returning first-captured, intermediate, and final settled values + ms.
    """
    res = page.evaluate(
        """({ timeoutMs, stableFrames }) => new Promise((resolve) => {
          const root = document.querySelector('#phase00-shell') || document.body;
          const t0 = performance.now();
          const readSnap = () => {
            const isFlowing = Boolean(root.querySelector('.is-flowing'));
            const cells = Array.from(root.querySelectorAll('.iui-dil-summary__cell'));
            let totalStr = null, remainStr = null;
            for (const c of cells) {
              const lbl = (c.querySelector('.iui-dil-summary__label')?.innerText || '').trim();
              const val = (c.querySelector('.iui-dil-summary__val')?.innerText || '').trim();
              const m = val.match(/(-?[¥￥]\\s*[0-9]+(?:\\.[0-9]{1,2})?)/);
              if (/商品合计/.test(lbl) && m) totalStr = m[1];
              if (/剩余预算|超出预算/.test(lbl) && m) remainStr = m[1];
            }
            const barEl = root.querySelector('[data-testid="iui-action-bar"]');
            let barStr = null;
            if (barEl) {
              const ms = [...(barEl.innerText || '').matchAll(/[¥￥]\\s*([0-9]+(?:\\.[0-9]{1,2})?)/g)];
              if (ms.length) barStr = ms[ms.length - 1][1];
            }
            return { isFlowing, totalStr, remainStr, barStr, hasSummary: cells.length > 0 };
          };

          const firstSnap = readSnap();
          const intermediates = [];
          if (firstSnap.totalStr !== null) intermediates.push(firstSnap.totalStr);
          let lastSig = JSON.stringify([firstSnap.totalStr, firstSnap.remainStr, firstSnap.barStr]);
          let stableCount = firstSnap.isFlowing ? 0 : 1;
          let plateauStartMs = firstSnap.isFlowing ? null : 0.0;
          let frameCount = 1;

          const tick = () => {
            const nowRel = Math.round((performance.now() - t0) * 100) / 100;
            const cur = readSnap();
            frameCount += 1;
            if (cur.totalStr !== null && intermediates[intermediates.length - 1] !== cur.totalStr) {
              intermediates.push(cur.totalStr);
            }
            const sig = JSON.stringify([cur.totalStr, cur.remainStr, cur.barStr]);
            if (!cur.isFlowing && sig === lastSig) {
              if (stableCount === 0) plateauStartMs = nowRel;
              stableCount += 1;
            } else {
              stableCount = cur.isFlowing ? 0 : 1;
              plateauStartMs = cur.isFlowing ? null : nowRel;
              lastSig = sig;
            }
            if (stableCount >= stableFrames) {
              resolve({
                hasAnimatedSummary: cur.hasSummary,
                settled: true,
                timedOut: false,
                framesObserved: frameCount,
                animationSettledMs: plateauStartMs !== null ? plateauStartMs : nowRel,
                firstCapturedTotalStr: firstSnap.totalStr,
                firstCapturedWasFlowing: firstSnap.isFlowing,
                intermediateTotalsStr: intermediates.slice(0, 24),
                finalSettledTotalStr: cur.totalStr,
                finalSettledRemainStr: cur.remainStr,
                finalSettledBarStr: cur.barStr,
              });
              return;
            }
            if (nowRel >= timeoutMs) {
              resolve({
                hasAnimatedSummary: cur.hasSummary,
                settled: false,
                timedOut: true,
                framesObserved: frameCount,
                animationSettledMs: 'UNKNOWN',
                firstCapturedTotalStr: firstSnap.totalStr,
                firstCapturedWasFlowing: firstSnap.isFlowing,
                intermediateTotalsStr: intermediates.slice(0, 24),
                finalSettledTotalStr: cur.totalStr,
                finalSettledRemainStr: cur.remainStr,
                finalSettledBarStr: cur.barStr,
              });
              return;
            }
            requestAnimationFrame(tick);
          };
          requestAnimationFrame(tick);
        })""",
        {"timeoutMs": timeout_ms, "stableFrames": stable_frames},
    )
    res["firstCapturedTotalCent"] = yuan_str_to_cent(res.get("firstCapturedTotalStr"))
    res["intermediateTotalsCent"] = [
        c for c in (yuan_str_to_cent(x) for x in (res.get("intermediateTotalsStr") or [])) if c is not None
    ]
    res["finalSettledTotalCent"] = yuan_str_to_cent(res.get("finalSettledTotalStr"))
    res["finalSettledBarCent"] = yuan_str_to_cent(res.get("finalSettledBarStr"))
    return res


def inspect_c04_ranking_region(
    page: Any,
    authority_items: list[dict[str, Any]],
) -> dict[str, Any]:
    """R2-02: Locate the actual structured ranking/data display region (table rows, list items,
    or sibling product cards) and extract ordered SKUs, duplicate/missing counts, rendered scores,
    and declared protein unit basis. NEVER scans whole-page prose with `txt.find()`.
    """
    specs = _build_sku_match_specs(authority_items)
    return page.evaluate(
        """(specs) => {
          const root =
            document.querySelector('[data-testid="openui-renderer"]') ||
            document.querySelector('.iui-canvas-flow') ||
            document.querySelector('#phase00-shell') ||
            document.body;
          const visible = (el) => {
            if (!el) return false;
            const cs = getComputedStyle(el);
            if (cs.display === 'none' || cs.visibility === 'hidden') return false;
            if (cs.opacity === '0' && !(typeof el.getAnimations === 'function' && el.getAnimations().length > 0)) return false;
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          };
          const matchSkus = (txt) => {
            const hits = [];
            for (const sp of specs) {
              if (sp.tokens.some((t) => t && txt.includes(t))) hits.push(sp.skuId);
            }
            return hits;
          };

          const detectUnitBasis = (txt) => {
            const hasPer100 = /(?:每\\s*100\\s*(?:g|ml)|\\/\\s*100\\s*(?:g|ml)|每百克)/i.test(txt);
            const hasPerPkg = /(?:整包|整袋|整提|每提|每袋|每份|整包装|每件蛋白)/i.test(txt);
            if (hasPer100 && hasPerPkg) return 'mixed';
            if (hasPer100) return 'per_100g';
            if (hasPerPkg) return 'per_package';
            return 'unspecified';
          };

          const extractScore = (el, txt) => {
            const scEl = el.querySelector('[data-testid*="score"], [class*="score"]');
            if (scEl && visible(scEl)) {
              const m = (scEl.innerText || '').match(/(-?[0-9]+(?:\\.[0-9]+)?)/);
              if (m) return parseFloat(m[1]);
            }
            const mLbl = txt.match(/(?:综合评分|综合分|评分|得分|总分|分数|score)\\s*[:：=]?\\s*([0-9]+(?:\\.[0-9]+)?)/i);
            if (mLbl) return parseFloat(mLbl[1]);
            const mSuffix = txt.match(/([0-9]+(?:\\.[0-9]+)?)\\s*分(?![钟])/);
            if (mSuffix) return parseFloat(mSuffix[1]);
            if (el.tagName === 'TR') {
              const tbl = el.closest('table');
              const headers = tbl
                ? Array.from(tbl.querySelectorAll('thead th, tr:first-child th')).map((th) => (th.innerText || '').trim())
                : [];
              const cells = Array.from(el.querySelectorAll('td')).map((td) => (td.innerText || '').trim());
              for (let i = cells.length - 1; i >= 0; i--) {
                const hdr = headers[i] || '';
                if (/排名|序号|名次|rank|^#$|^no\\.?$/i.test(hdr)) continue;
                if (i === 0 && cells.length >= 3 && /^[1-9]\\d*$/.test(cells[i])) continue;
                if (/^[0-9]+(?:\\.[0-9]+)?$/.test(cells[i])) return parseFloat(cells[i]);
              }
            }
            return null;
          };

          let regionKind = 'none';
          let rowEls = [];
          let regionText = '';

          // Strategy 1: Structured table rows (tbody tr)
          const tables = Array.from(root.querySelectorAll('table')).filter(visible);
          for (const tbl of tables) {
            const trs = Array.from(tbl.querySelectorAll('tbody tr')).filter(visible);
            const matchedTrs = trs.filter((tr) => matchSkus((tr.innerText || '').trim()).length === 1);
            if (matchedTrs.length >= 2) {
              regionKind = 'table';
              rowEls = matchedTrs;
              regionText = (tbl.innerText || '').trim();
              break;
            }
          }

          // Strategy 2: Explicit ranking list (ol/ul or [data-testid*="ranking"])
          if (rowEls.length === 0) {
            const lists = Array.from(root.querySelectorAll('ol, ul, [data-testid*="ranking"], [data-testid*="rank-list"]')).filter(visible);
            for (const lst of lists) {
              const kids = Array.from(lst.children).filter(visible);
              const matchedKids = kids.filter((k) => !k.querySelector('input[type="range"]') && matchSkus((k.innerText || '').trim()).length === 1);
              if (matchedKids.length >= 2) {
                regionKind = 'list';
                rowEls = matchedKids;
                regionText = (lst.innerText || '').trim();
                break;
              }
            }
          }

          // Strategy 3: Repeated sibling cards/rows inside a single container (strictly excludes <p> prose & slider containers)
          if (rowEls.length === 0) {
            let bestContainer = null;
            let bestKids = [];
            const containers = Array.from(root.querySelectorAll('div, section, main')).filter(visible);
            for (const cont of containers) {
              const kids = Array.from(cont.children).filter((k) => {
                if (!visible(k)) return false;
                if (k.tagName === 'P' || k.tagName === 'H1' || k.tagName === 'H2' || k.tagName === 'H3') return false;
                if (k.querySelector('input[type="range"]')) return false;
                return matchSkus((k.innerText || '').trim()).length === 1;
              });
              if (kids.length >= 2 && kids.length > bestKids.length) {
                bestKids = kids;
                bestContainer = cont;
              }
            }
            if (bestKids.length >= 2) {
              regionKind = 'sibling_cards';
              rowEls = bestKids;
              regionText = (bestContainer.innerText || '').trim();
            }
          }

          const rows = rowEls.map((el, idx) => {
            const txt = (el.innerText || '').trim().replace(/\\s+/g, ' ');
            const hits = matchSkus(txt);
            const skuId = hits[0] || null;
            const sp = specs.find((s) => s.skuId === skuId);
            return {
              rowIndex: idx,
              skuId,
              title: sp ? sp.title : null,
              renderedScore: extractScore(el, txt),
              rowText: txt.slice(0, 140),
            };
          });

          const skuList = rows.map((r) => r.skuId).filter(Boolean);
          const expectedIds = specs.map((s) => s.skuId);
          const counts = {};
          for (const id of skuList) counts[id] = (counts[id] || 0) + 1;
          const duplicateSkus = Object.keys(counts).filter((k) => counts[k] > 1);
          const missingSkus = expectedIds.filter((id) => !counts[id]);
          const fullText = (root.innerText || '').trim();
          const regBasis = detectUnitBasis(regionText);
          const pageBasis = detectUnitBasis(fullText);
          let unitBasis = regBasis;
          if (regBasis === 'mixed' || pageBasis === 'mixed') {
            unitBasis = 'mixed';
          } else if (regBasis !== 'unspecified' && pageBasis !== 'unspecified' && regBasis !== pageBasis) {
            unitBasis = 'mixed';
          } else if (regBasis === 'unspecified') {
            unitBasis = pageBasis;
          }

          return {
            rankingRegionFound: rows.length >= 2,
            regionKind,
            rows,
            orderedSkuIds: skuList,
            expectedSkuIds: expectedIds,
            missingSkus,
            duplicateSkus,
            proteinUnitBasis: unitBasis,
          };
        }""",
        specs,
    )


def _inspect_control_semantics(page: Any) -> dict[str, Any]:
    """Layout-agnostic semantic DOM inspector for sliders, steppers, checkboxes, and SKU rows."""
    return page.evaluate(
        """() => {
          const root = document.querySelector('#phase00-shell') || document.body;
          const visible = (el) => {
            if (!el) return false;
            const cs = getComputedStyle(el);
            if (cs.display === 'none' || cs.visibility === 'hidden') return false;
            if (cs.opacity === '0' && !(typeof el.getAnimations === 'function' && el.getAnimations().length > 0)) return false;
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
    pre_bar_cent = extract_authoritative_bar_cent(page)
    pre_bar_yuan = round(pre_bar_cent / 100.0, 2) if pre_bar_cent is not None else None
    pre_amounts = extract_yuan_amounts(pre_snap["shellText"])

    trace: dict[str, Any] = {
        "oracleVersion": ORACLE_VERSION,
        "traceSchemaVersion": TRACE_SCHEMA_VERSION,
        "taskId": tid,
        "preText": pre_snap["shellText"],
        "preAmountsYuan": pre_amounts,
        "preAuthBarYuan": pre_bar_yuan,
        "preAuthBarCent": pre_bar_cent,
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

    # C04: R2-02 Structured ranking-region extraction, completeness, uniqueness, unit clarity & dominance checks
    if tid == "C04":
        trace["probeKind"] = "c04_weighted_sort_v3"
        sliders = pre_snap["sliders"]
        auth_items = _normalize_authority_items(authority)
        trace["candidateCatalogItems"] = [
            {
                "skuId": it.get("skuId"),
                "title": it.get("title"),
                "priceCent": int(it.get("priceCent", 0)),
                "proteinG": it.get("proteinG"),
                "unitWeightG": it.get("unitWeightG"),
                "unitVolumeMl": it.get("unitVolumeMl"),
            }
            for it in auth_items
        ]
        # Map sliders semantically by label (do NOT assume index 0/1 blindly)
        price_idx = None
        prot_idx = None
        for sl in sliders:
            lbl = sl.get("label") or ""
            if price_idx is None and any(k in lbl for k in ("低价", "价格", "性价比", "price", "Price")):
                price_idx = sl["idx"]
            elif prot_idx is None and any(k in lbl for k in ("蛋白", "protein", "Protein")):
                prot_idx = sl["idx"]
        # Unambiguous 2-slider fallback if one is clearly labelled and there are exactly 2 sliders
        if len(sliders) == 2:
            if price_idx is not None and prot_idx is None:
                prot_idx = 1 - price_idx
            elif prot_idx is not None and price_idx is None:
                price_idx = 1 - prot_idx
        trace["c04SliderMapping"] = {
            "priceSliderIdx": price_idx,
            "proteinSliderIdx": prot_idx,
            "sliderLabels": [s.get("label", "")[:80] for s in sliders],
        }
        trace["c04InitialRanking"] = inspect_c04_ranking_region(page, auth_items)
        if len(sliders) >= 2 and price_idx is not None and prot_idx is not None:
            sl_p = sliders[price_idx]
            sl_r = sliders[prot_idx]
            p_min, p_max = sl_p["min"], sl_p["max"]
            r_min, r_max = sl_r["min"], sl_r["max"]
            p_mid = round((p_min + p_max) / 2.0)
            r_mid = round((r_min + r_max) / 2.0)

            # Step 1: Pure low-price priority (wPrice = max, wProtein = min)
            _set_slider_at(page, price_idx, str(p_max))
            t1 = _set_slider_at(page, prot_idx, str(r_min))
            rk1 = inspect_c04_ranking_region(page, auth_items)

            # Step 2: Pure high-protein priority (wPrice = min, wProtein = max)
            _set_slider_at(page, price_idx, str(p_min))
            t2 = _set_slider_at(page, prot_idx, str(r_max))
            rk2 = inspect_c04_ranking_region(page, auth_items)

            # Step 3: Reverse back to pure low-price priority (wPrice = max, wProtein = min)
            _set_slider_at(page, price_idx, str(p_max))
            t3 = _set_slider_at(page, prot_idx, str(r_min))
            rk3 = inspect_c04_ranking_region(page, auth_items)

            # Step 4: Balanced mid-point causal score check (wPrice = mid, wProtein = mid)
            _set_slider_at(page, price_idx, str(p_mid))
            t4 = _set_slider_at(page, prot_idx, str(r_mid))
            rk4 = inspect_c04_ranking_region(page, auth_items)

            trace["steps"] = [
                {
                    "step": 1,
                    "label": "pure_low_price_priority",
                    "input": {"wPrice": p_max, "wProtein": r_min},
                    "ranking": rk1,
                    "actualOrder": rk1["orderedSkuIds"],
                    "eventToDomMs": t1["eventToDomMs"],
                    "eventToPaintMs": t1["eventToPaintMs"],
                },
                {
                    "step": 2,
                    "label": "pure_high_protein_priority",
                    "input": {"wPrice": p_min, "wProtein": r_max},
                    "ranking": rk2,
                    "actualOrder": rk2["orderedSkuIds"],
                    "eventToDomMs": t2["eventToDomMs"],
                    "eventToPaintMs": t2["eventToPaintMs"],
                },
                {
                    "step": 3,
                    "label": "reverse_pure_low_price_priority",
                    "input": {"wPrice": p_max, "wProtein": r_min},
                    "ranking": rk3,
                    "actualOrder": rk3["orderedSkuIds"],
                    "eventToDomMs": t3["eventToDomMs"],
                    "eventToPaintMs": t3["eventToPaintMs"],
                },
                {
                    "step": 4,
                    "label": "balanced_midpoint_causal",
                    "input": {"wPrice": p_mid, "wProtein": r_mid},
                    "ranking": rk4,
                    "actualOrder": rk4["orderedSkuIds"],
                    "eventToDomMs": t4["eventToDomMs"],
                    "eventToPaintMs": t4["eventToPaintMs"],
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

    # E01: R2-01 & R2-06 Exact integer-cent SKU-bound verification + rAF animation settlement!
    if tid == "E01":
        trace["probeKind"] = "e01_dorm_shopping_v3"
        items = _normalize_authority_items(authority)
        trace["authoritativeCatalogCents"] = {
            str(it.get("skuId")): {
                "title": str(it.get("title") or ""),
                "priceCent": int(it.get("priceCent", 0)),
            }
            for it in items
        }

        # Wait for initial render animation (e.g. CampusBudgetSummary useSpringNumber) to settle before Step 0!
        init_settle = wait_for_animation_settlement(page, timeout_ms=1500.0, stable_frames=3)
        snap0 = inspect_e01_sku_rows_and_summary(page, items)
        trace["initialAnimationSettlement"] = init_settle
        trace["skuRowsInitial"] = snap0["rows"]
        trace["summaryInitial"] = snap0["summary"]
        trace["preAuthBarCent"] = snap0["summary"].get("barTotalCent")
        trace["preAuthBarYuan"] = (
            round(snap0["summary"]["barTotalCent"] / 100.0, 2)
            if snap0["summary"].get("barTotalCent") is not None
            else None
        )

        # Pick first SKU row uniquely bound to a locked catalog SKU that owns a visible `+` button & readable integer qty
        operable_rows = [
            r for r in snap0["rows"]
            if r.get("plusButtonIdx") is not None
        ]
        trace["matchedSkuBoundRows"] = len(operable_rows)
        trace["matchedPlusButtons"] = sum(
            1 for b in pre_snap["buttons"]
            if (b["text"] in ("+", "＋", "+1") or "加" in b["aria"] or "增" in b["aria"] or "plus" in b["aria"].lower())
        )
        trace["matchedMinusButtons"] = sum(
            1 for b in pre_snap["buttons"]
            if (b["text"] in ("-", "−", "－", "-1") or "减" in b["aria"] or "minus" in b["aria"].lower())
        )

        if operable_rows:
            target_row = operable_rows[0]
            target_sku = target_row["skuId"]
            trace["targetSkuId"] = target_sku
            trace["targetSkuTitle"] = target_row["title"]
            trace["targetSkuUnitPriceCent"] = int(target_row["authoritativeUnitPriceCent"])
            trace["targetButtonContextMatchesSku"] = True

            def _snapshot_qty_map(rows_list: list[dict[str, Any]]) -> dict[str, dict[str, Any]]:
                return {
                    r["skuId"]: {
                        "qty": r.get("qty"),
                        "rowSubtotalCent": r.get("rowSubtotalCent"),
                        "unitPriceCent": r.get("authoritativeUnitPriceCent"),
                    }
                    for r in rows_list
                }

            def _run_e01_step(step_no: int, label: str, btn_idx: int, pre_state: dict[str, Any]) -> tuple[dict[str, Any], dict[str, Any]]:
                t_act = _click_button_at(page, btn_idx)
                settle = wait_for_animation_settlement(page, timeout_ms=1500.0, stable_frames=3)
                after = inspect_e01_sku_rows_and_summary(page, items)
                e2p = t_act.get("eventToPaintMs")
                set_rel = settle.get("animationSettledMs")
                anim_total_ms: float | str = (
                    round(float(e2p) + float(set_rel), 2)
                    if isinstance(e2p, (int, float)) and isinstance(set_rel, (int, float))
                    else "UNKNOWN"
                )
                step_rec = {
                    "step": step_no,
                    "label": label,
                    "targetSkuId": target_sku,
                    "targetUnitPriceCent": int(target_row["authoritativeUnitPriceCent"]),
                    "preAuthBarCent": pre_state["summary"].get("barTotalCent"),
                    "actualAuthBarCent": after["summary"].get("barTotalCent"),
                    "preSkuState": _snapshot_qty_map(pre_state["rows"]),
                    "actualSkuState": _snapshot_qty_map(after["rows"]),
                    "summaryAfterSettlement": after["summary"],
                    "animationSettlement": settle,
                    "eventToDomMs": t_act["eventToDomMs"],
                    "eventToPaintMs": t_act["eventToPaintMs"],
                    "animationSettledMs": anim_total_ms,
                }
                return step_rec, after

            # Step 1: Click target SKU's `+` button
            st1, snap1 = _run_e01_step(1, "target_sku_increment_1", int(target_row["plusButtonIdx"]), snap0)
            trace["steps"].append(st1)

            # Re-locate target SKU's `+` button in snap1 in case DOM re-ordered
            t1_row = next((r for r in snap1["rows"] if r["skuId"] == target_sku), None)
            plus_idx_2 = t1_row["plusButtonIdx"] if (t1_row and t1_row.get("plusButtonIdx") is not None) else target_row["plusButtonIdx"]
            st2, snap2 = _run_e01_step(2, "target_sku_increment_2", int(plus_idx_2), snap1)
            trace["steps"].append(st2)

            # Step 3: Reverse — click THIS target SKU's own `-` button!
            t2_row = next((r for r in snap2["rows"] if r["skuId"] == target_sku), None)
            minus_idx = t2_row["minusButtonIdx"] if (t2_row and t2_row.get("minusButtonIdx") is not None) else target_row.get("minusButtonIdx")
            if minus_idx is not None:
                st3, _snap3 = _run_e01_step(3, "target_sku_reverse_decrement", int(minus_idx), snap2)
                trace["steps"].append(st3)
        else:
            trace["targetButtonContextMatchesSku"] = False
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
    #    R2-05 item 7: NEVER label a single live model generation failure as `provably_unexpressible_in_grammar`
    #    solely from `slug`; grammar-level capability proofs live independently in static grammar analysis!
    if tid == "C01":
        if trace.get("sliderCount", 0) < 3:
            cap = "unavailable_in_current_impl" if slug == "baseline-b" else "generation_failed_this_run"
            return {
                "status": "FAIL",
                "capabilityClassification": cap,
                "plainTextRestraintPass": None,
                "strictSemanticInteractionPass": False,
                "reason": f"INCOMPLETE_THREE_SLIDER_CONTROLS: found {trace.get('sliderCount', 0)} sliders (require 3).",
            }
        if trace.get("lockControlCount", 0) < 1:
            cap = "unavailable_in_current_impl" if slug == "baseline-b" else "generation_failed_this_run"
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
            cap = "unavailable_in_current_impl" if slug == "baseline-b" else "generation_failed_this_run"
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

    # 4. C04: R2-02 Structured ranking-region completeness, uniqueness, unit clarity & dominance checks!
    if tid == "C04":
        # R2-05 Trace Schema Compatibility Guard: legacy v2 traces lack structured ranking-region extraction
        if trace.get("traceSchemaVersion") != TRACE_SCHEMA_VERSION or "c04SliderMapping" not in trace:
            return {
                "status": "INSUFFICIENT_TRACE",
                "capabilityClassification": "insufficient_trace_schema",
                "plainTextRestraintPass": None,
                "strictSemanticInteractionPass": None,
                "reason": (
                    f"INSUFFICIENT_TRACE: traceSchemaVersion={trace.get('traceSchemaVersion')!r} "
                    f"(oracle v{ORACLE_VERSION} requires v{TRACE_SCHEMA_VERSION} structured C04 ranking-region trace)."
                ),
            }
        if trace.get("sliderCount", 0) < 2:
            cap = "unavailable_in_current_impl" if slug == "baseline-b" else "generation_failed_this_run"
            return {
                "status": "FAIL",
                "capabilityClassification": cap,
                "plainTextRestraintPass": None,
                "strictSemanticInteractionPass": False,
                "reason": f"INSUFFICIENT_WEIGHT_SLIDERS: found {trace.get('sliderCount', 0)} sliders (require 2).",
            }
        smap = trace.get("c04SliderMapping") or {}
        if smap.get("priceSliderIdx") is None or smap.get("proteinSliderIdx") is None:
            return {
                "status": "NEEDS_REVIEW",
                "capabilityClassification": "expression_not_found_yet",
                "plainTextRestraintPass": None,
                "strictSemanticInteractionPass": False,
                "reason": f"C04_SLIDER_SEMANTICS_AMBIGUOUS: could not map price & protein sliders from labels {smap.get('sliderLabels')}.",
            }
        if len(steps) < 3:
            return {
                "status": "NEEDS_REVIEW",
                "capabilityClassification": "expression_not_found_yet",
                "plainTextRestraintPass": None,
                "strictSemanticInteractionPass": False,
                "reason": "C04_INCOMPLETE_PROBE_STEPS: fewer than 3 ranking probe steps recorded.",
            }

        cat_items = trace.get("candidateCatalogItems") or []
        by_id = {str(it["skuId"]): it for it in cat_items}
        expected_ids = [str(it["skuId"]) for it in cat_items]
        expected_low_price_order = [
            it["skuId"] for it in sorted(cat_items, key=lambda x: int(x.get("priceCent", 0)))
        ]
        high_prot_skus = {
            it["skuId"] for it in cat_items if (it.get("proteinG") or 0) > 0
        }
        zero_prot_skus = {
            it["skuId"] for it in cat_items if (it.get("proteinG") or 0) == 0
        }

        def _validate_step_structure(step_obj: dict[str, Any]) -> tuple[bool, str | None, str]:
            rk = step_obj.get("ranking") or {}
            if not rk.get("rankingRegionFound"):
                return False, "NEEDS_REVIEW", f"C04_RANKING_REGION_NOT_LOCATED at step {step_obj.get('step')}: structured table/list/card rows not found."
            if rk.get("duplicateSkus"):
                return False, "FAIL", f"C04_DUPLICATE_CANDIDATE_SKU at step {step_obj.get('step')}: duplicates={rk['duplicateSkus']}."
            if rk.get("missingSkus"):
                return False, "FAIL", f"C04_INCOMPLETE_CANDIDATE_SET at step {step_obj.get('step')}: missing={rk['missingSkus']} (found {rk.get('orderedSkuIds')})."
            if set(rk.get("orderedSkuIds") or []) != set(expected_ids) or len(rk.get("orderedSkuIds") or []) != len(expected_ids):
                return False, "FAIL", f"C04_CANDIDATE_SET_MISMATCH at step {step_obj.get('step')}: expected {expected_ids}, got {rk.get('orderedSkuIds')}."
            if rk.get("proteinUnitBasis") == "mixed":
                return False, "FAIL", f"C04_MIXED_PROTEIN_UNITS at step {step_obj.get('step')}: incompatible per-100g and per-package protein units mixed."
            # Score-order monotonic consistency check whenever numeric scores are displayed
            rows = rk.get("rows") or []
            scores = [r.get("renderedScore") for r in rows]
            if any(s is not None for s in scores):
                if not all(isinstance(s, (int, float)) and math.isfinite(s) for s in scores):
                    return False, "FAIL", f"C04_INVALID_OR_PARTIAL_SCORES at step {step_obj.get('step')}: scores={scores}."
                for i in range(len(scores) - 1):
                    if float(scores[i]) < float(scores[i + 1]) - 1e-6:
                        return False, "FAIL", (
                            f"C04_SCORE_ORDER_CONTRADICTION at step {step_obj.get('step')}: "
                            f"row {i} ({rows[i]['skuId']}={scores[i]}) < row {i+1} ({rows[i+1]['skuId']}={scores[i+1]})."
                        )
            return True, None, ""

        for st_check in steps[:3]:
            ok_s, fail_st, fail_msg = _validate_step_structure(st_check)
            if not ok_s:
                return {
                    "status": fail_st,
                    "capabilityClassification": "expression_not_found_yet" if fail_st == "NEEDS_REVIEW" else "generation_failed_this_run",
                    "plainTextRestraintPass": None,
                    "strictSemanticInteractionPass": False,
                    "reason": fail_msg,
                }

        o1 = steps[0]["ranking"]["orderedSkuIds"]
        o2 = steps[1]["ranking"]["orderedSkuIds"]
        o3 = steps[2]["ranking"]["orderedSkuIds"]

        # Property 1: Pure low-price priority (wPrice=max, wProtein=0) -> strict ascending price order!
        if o1 != expected_low_price_order:
            return {
                "status": "FAIL",
                "capabilityClassification": "generation_failed_this_run",
                "plainTextRestraintPass": None,
                "strictSemanticInteractionPass": False,
                "reason": (
                    f"C04_LOW_PRICE_DOMINANCE_VIOLATED: under wPrice=max & wProtein=0, "
                    f"expected ascending price order {expected_low_price_order}, got {o1}."
                ),
            }

        # Property 2: Pure high-protein priority (wPrice=0, wProtein=max) -> high-protein items strictly ahead of 0g items!
        n_high = len(high_prot_skus)
        if n_high > 0 and zero_prot_skus:
            if set(o2[:n_high]) != high_prot_skus or set(o2[n_high:]) != zero_prot_skus:
                return {
                    "status": "FAIL",
                    "capabilityClassification": "generation_failed_this_run",
                    "plainTextRestraintPass": None,
                    "strictSemanticInteractionPass": False,
                    "reason": (
                        f"C04_HIGH_PROTEIN_DOMINANCE_VIOLATED: under wPrice=0 & wProtein=max, "
                        f"expected top {n_high} in {sorted(high_prot_skus)} and bottom in {sorted(zero_prot_skus)}, got {o2}."
                    ),
                }
            # If explicit protein unit basis is declared, verify intra-high-protein ordering matches that declared basis!
            basis2 = steps[1]["ranking"].get("proteinUnitBasis")
            if basis2 == "per_package" and "sku_milk_250x6" in by_id and "sku_beef_jerky_100" in by_id:
                if o2.index("sku_milk_250x6") > o2.index("sku_beef_jerky_100"):
                    return {
                        "status": "FAIL",
                        "capabilityClassification": "generation_failed_this_run",
                        "plainTextRestraintPass": None,
                        "strictSemanticInteractionPass": False,
                        "reason": f"C04_PROTEIN_PER_PACKAGE_ORDER_WRONG: per-package milk(48g) must beat beef_jerky(42g), got {o2}.",
                    }
            elif basis2 == "per_100g" and "sku_milk_250x6" in by_id and "sku_beef_jerky_100" in by_id:
                if o2.index("sku_beef_jerky_100") > o2.index("sku_milk_250x6"):
                    return {
                        "status": "FAIL",
                        "capabilityClassification": "generation_failed_this_run",
                        "plainTextRestraintPass": None,
                        "strictSemanticInteractionPass": False,
                        "reason": f"C04_PROTEIN_PER_100G_ORDER_WRONG: per-100g beef_jerky(42g/100g) must beat milk(3.2g/100ml), got {o2}.",
                    }

        # Property 3: Leader must shift from cheapest SKU to a high-protein SKU and reverse cleanly!
        if o1[0] == o2[0]:
            return {
                "status": "FAIL",
                "capabilityClassification": "generation_failed_this_run",
                "plainTextRestraintPass": None,
                "strictSemanticInteractionPass": False,
                "reason": f"C04_STATIC_LEADER_REJECTED: leader stayed {o1[0]} across opposite weight extremes.",
            }
        if o3 != o1:
            return {
                "status": "FAIL",
                "capabilityClassification": "generation_failed_this_run",
                "plainTextRestraintPass": None,
                "strictSemanticInteractionPass": False,
                "reason": f"C04_REVERSE_RESTORE_FAILED: step1={o1}, step2={o2}, step3_reverse={o3}.",
            }

        # Property 4: If numeric scores are rendered, verify scores actually changed causally across steps!
        sc1 = [r.get("renderedScore") for r in steps[0]["ranking"]["rows"]]
        sc2 = [r.get("renderedScore") for r in steps[1]["ranking"]["rows"]]
        if all(s is not None for s in sc1) and all(s is not None for s in sc2):
            map1 = {r["skuId"]: r["renderedScore"] for r in steps[0]["ranking"]["rows"]}
            map2 = {r["skuId"]: r["renderedScore"] for r in steps[1]["ranking"]["rows"]}
            if map1 == map2:
                return {
                    "status": "FAIL",
                    "capabilityClassification": "generation_failed_this_run",
                    "plainTextRestraintPass": None,
                    "strictSemanticInteractionPass": False,
                    "reason": f"C04_STATIC_SCORES_REJECTED: per-SKU scores did not respond to weight changes ({map1}).",
                }

        # Property 5: ALWAYS validate Step 4 (midpoint) completeness, uniqueness, score-order & Pareto dominance
        # regardless of whether numeric scores are rendered!
        if len(steps) >= 4:
            ok4, fail_st4, fail_msg4 = _validate_step_structure(steps[3])
            if not ok4:
                return {
                    "status": fail_st4,
                    "capabilityClassification": "generation_failed_this_run",
                    "plainTextRestraintPass": None,
                    "strictSemanticInteractionPass": False,
                    "reason": fail_msg4,
                }
            o4 = steps[3]["ranking"]["orderedSkuIds"]
            if "sku_water_550" in o4 and "sku_oolong_500" in o4:
                if o4.index("sku_water_550") > o4.index("sku_oolong_500"):
                    return {
                        "status": "FAIL",
                        "capabilityClassification": "generation_failed_this_run",
                        "plainTextRestraintPass": None,
                        "strictSemanticInteractionPass": False,
                        "reason": (
                            f"C04_MIDPOINT_PARETO_VIOLATED: sku_water_550 (¥2.00, 0g) strictly dominates "
                            f"sku_oolong_500 (¥5.50, 0g) at positive weights, but got order {o4}."
                        ),
                    }
            ub4 = steps[3]["ranking"].get("proteinUnitBasis") or unit_basis
            if ub4 == "per_package" and "sku_milk_250x6" in o4 and "sku_beef_jerky_100" in o4:
                if o4.index("sku_milk_250x6") > o4.index("sku_beef_jerky_100"):
                    return {
                        "status": "FAIL",
                        "capabilityClassification": "generation_failed_this_run",
                        "plainTextRestraintPass": None,
                        "strictSemanticInteractionPass": False,
                        "reason": (
                            f"C04_MIDPOINT_PARETO_VIOLATED: under per_package basis, sku_milk_250x6 (¥18.90, 48g) "
                            f"strictly dominates sku_beef_jerky_100 (¥22.50, 42g), but got order {o4}."
                        ),
                    }

        return {
            "status": "PASS",
            "capabilityClassification": "supported_and_verified",
            "plainTextRestraintPass": None,
            "strictSemanticInteractionPass": True,
            "reason": (
                f"Verified C04 structured ranking region ({steps[0]['ranking']['regionKind']}, "
                f"{len(expected_ids)}/{len(expected_ids)} unique SKUs, unitBasis={steps[1]['ranking'].get('proteinUnitBasis')}): "
                f"lowPrice={o1} -> highProtein={o2} -> reverse={o3}."
            ),
        }

    # 5. D01: Mid-stream slider edit preservation + anti-static-dump dependent output verification
    if tid == "D01":
        if (
            len(steps) >= 2
            and (
                "textChanged" not in steps[0]
                or "changedLineContains165" not in steps[0]
                or "changedLineContains135" not in steps[1]
            )
        ):
            return {
                "status": "INSUFFICIENT_TRACE",
                "capabilityClassification": "insufficient_trace_schema",
                "plainTextRestraintPass": None,
                "strictSemanticInteractionPass": None,
                "reason": (
                    f"INSUFFICIENT_TRACE: legacy D01 trace (oracle={trace.get('oracleVersion')!r}, "
                    f"schema={trace.get('traceSchemaVersion')!r}) lacks changedLineContains165/135 & textChanged fields required by oracle v{ORACLE_VERSION}."
                ),
            }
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

    # 6. E01: R2-01 & R2-06 Exact integer-cent target-SKU binding + unrelated SKU invariance + animation settlement!
    if tid == "E01":
        # R2-05 Trace Schema Compatibility Guard: legacy v2 traces lack per-SKU integer qty / subtotal / settlement fields
        if trace.get("traceSchemaVersion") != TRACE_SCHEMA_VERSION or "authoritativeCatalogCents" not in trace:
            return {
                "status": "INSUFFICIENT_TRACE",
                "capabilityClassification": "insufficient_trace_schema",
                "plainTextRestraintPass": None,
                "strictSemanticInteractionPass": None,
                "reason": (
                    f"INSUFFICIENT_TRACE: traceSchemaVersion={trace.get('traceSchemaVersion')!r} "
                    f"(oracle v{ORACLE_VERSION} requires v{TRACE_SCHEMA_VERSION} integer-cent per-SKU & animation-settlement trace)."
                ),
            }
        if not trace.get("matchedPlusButtons"):
            return {
                "status": "FAIL",
                "capabilityClassification": "generation_failed_this_run",
                "plainTextRestraintPass": None,
                "strictSemanticInteractionPass": False,
                "reason": "NO_SKU_QUANTITY_CONTROLS: zero visible increment buttons found.",
            }
        target_sku = trace.get("targetSkuId")
        if not target_sku or not trace.get("targetButtonContextMatchesSku"):
            return {
                "status": "FAIL",
                "capabilityClassification": "generation_failed_this_run",
                "plainTextRestraintPass": None,
                "strictSemanticInteractionPass": False,
                "reason": "IRRELEVANT_CONTROL_REJECTED: no increment button uniquely bound to a locked catalog SKU row.",
            }
        cat_cents = trace.get("authoritativeCatalogCents") or {}
        if target_sku not in cat_cents:
            return {
                "status": "NEEDS_REVIEW",
                "capabilityClassification": "expression_not_found_yet",
                "plainTextRestraintPass": None,
                "strictSemanticInteractionPass": False,
                "reason": f"E01_TARGET_SKU_NOT_IN_AUTHORITY: targetSkuId={target_sku!r} absent from locked catalog snapshot.",
            }
        unit_cent = int(cat_cents[target_sku]["priceCent"])
        if unit_cent <= 0:
            return {
                "status": "NEEDS_REVIEW",
                "capabilityClassification": "expression_not_found_yet",
                "plainTextRestraintPass": None,
                "strictSemanticInteractionPass": False,
                "reason": f"E01_INVALID_AUTHORITATIVE_PRICE: targetSkuId={target_sku} has priceCent={unit_cent}.",
            }
        if len(steps) < 2:
            return {
                "status": "FAIL",
                "capabilityClassification": "generation_failed_this_run",
                "plainTextRestraintPass": None,
                "strictSemanticInteractionPass": False,
                "reason": "INSUFFICIENT_ACTION_STEPS: fewer than 2 target-SKU increment steps executed.",
            }

        def _verify_sku_step(
            st_obj: dict[str, Any],
            expected_qty_delta: int,
            expected_bar_delta_cent: int,
        ) -> tuple[bool, str | None, str]:
            pre_map = st_obj.get("preSkuState") or {}
            act_map = st_obj.get("actualSkuState") or {}
            pre_t = pre_map.get(target_sku) or {}
            act_t = act_map.get(target_sku) or {}
            q_pre = pre_t.get("qty")
            q_act = act_t.get("qty")
            if q_pre is None or q_act is None:
                return False, "NEEDS_REVIEW", (
                    f"E01_TARGET_SKU_QTY_UNREADABLE at step {st_obj.get('step')}: "
                    f"target={target_sku} q_pre={q_pre}, q_act={q_act}."
                )
            q_exp = int(q_pre) + expected_qty_delta
            if int(q_act) != q_exp:
                return False, "FAIL", (
                    f"E01_TARGET_SKU_QTY_MISMATCH at step {st_obj.get('step')} ({st_obj.get('label')}): "
                    f"target={target_sku} expected qty {q_pre}->{q_exp}, got {q_act}."
                )
            # Check target row subtotal in EXACT integer cents if rendered
            sub_act = act_t.get("rowSubtotalCent")
            if sub_act is not None:
                exp_sub = q_exp * unit_cent
                if int(sub_act) != exp_sub:
                    return False, "FAIL", (
                        f"E01_ROW_SUBTOTAL_MISMATCH at step {st_obj.get('step')}: "
                        f"target={target_sku} qty={q_exp} * unit={unit_cent}c expected subtotal {exp_sub}c, got {sub_act}c."
                    )
            # Check EVERY unrelated SKU remained strictly invariant (blocks mutating SKU B or same-price swap!)
            for other_id, pre_o in pre_map.items():
                if other_id == target_sku:
                    continue
                act_o = act_map.get(other_id) or {}
                if act_o.get("qty") != pre_o.get("qty") or act_o.get("rowSubtotalCent") != pre_o.get("rowSubtotalCent"):
                    return False, "FAIL", (
                        f"E01_UNRELATED_SKU_MUTATED at step {st_obj.get('step')}: "
                        f"clicked {target_sku} but unrelated {other_id} drifted {pre_o} -> {act_o}."
                    )
            # Check authoritative total bar delta in EXACT integer cents bound to THIS target SKU's unitPriceCent!
            b_pre = st_obj.get("preAuthBarCent")
            b_act = st_obj.get("actualAuthBarCent")
            if b_pre is None or b_act is None:
                return False, "NEEDS_REVIEW", (
                    f"E01_AUTHORITATIVE_BAR_MISSING at step {st_obj.get('step')}: pre={b_pre}, act={b_act}."
                )
            actual_delta = int(b_act) - int(b_pre)
            if actual_delta != expected_bar_delta_cent:
                return False, "FAIL", (
                    f"E01_WRONG_SKU_UNIT_PRICE_DELTA at step {st_obj.get('step')} ({st_obj.get('label')}): "
                    f"target={target_sku} (unit={unit_cent}c) expected bar delta {expected_bar_delta_cent:+d}c "
                    f"({b_pre}c->{int(b_pre) + expected_bar_delta_cent}c), got {actual_delta:+d}c ({b_pre}c->{b_act}c)."
                )
            # When ALL locked catalog SKUs are rendered with readable integer quantities, verify
            # exact row-sum == authoritative bar total in integer cents (blocks wrong initial bar!).
            if (
                len(cat_cents) >= 2
                and set(cat_cents.keys()).issubset(set(act_map.keys()))
                and all(act_map[sid].get("qty") is not None for sid in cat_cents)
            ):
                expected_row_sum_cent = sum(
                    int(act_map[sid]["qty"]) * int(cat_cents[sid]["priceCent"])
                    for sid in cat_cents
                )
                if int(b_act) != expected_row_sum_cent:
                    return False, "FAIL", (
                        f"E01_AUTHORITATIVE_TOTAL_ROW_SUM_MISMATCH at step {st_obj.get('step')}: "
                        f"sum(qty * unitPriceCent)={expected_row_sum_cent}c != authoritative bar={b_act}c."
                    )
            # R2-06: Check post-settlement page summary consistency in EXACT integer cents if summary cells exist
            sm = st_obj.get("summaryAfterSettlement") or {}
            anim = st_obj.get("animationSettlement") or {}
            if sm.get("hasBudgetSummaryCells"):
                if not anim.get("settled"):
                    return False, "FAIL", (
                        f"E01_ANIMATION_DID_NOT_SETTLE at step {st_obj.get('step')}: "
                        f"timedOut={anim.get('timedOut')}, first={anim.get('firstCapturedTotalCent')}c, "
                        f"last={anim.get('finalSettledTotalCent')}c, bar={b_act}c."
                    )
                sm_tot = sm.get("summaryTotalCent")
                if sm_tot is not None and int(sm_tot) != int(b_act):
                    return False, "FAIL", (
                        f"E01_POST_SETTLEMENT_SUMMARY_MISMATCH at step {st_obj.get('step')}: "
                        f"settled page total={sm_tot}c != authoritative bar={b_act}c."
                    )
                sm_bud = sm.get("summaryBudgetCent")
                sm_rem = sm.get("summaryRemainCent")
                if sm_bud is not None and sm_bud > 0 and sm_rem is not None:
                    exp_rem = int(sm_bud) - int(b_act)
                    if int(sm_rem) != exp_rem:
                        return False, "FAIL", (
                            f"E01_POST_SETTLEMENT_REMAIN_MISMATCH at step {st_obj.get('step')}: "
                            f"budget={sm_bud}c - total={b_act}c expected remain={exp_rem}c, got {sm_rem}c."
                        )
                ppl = sm.get("summaryPeople")
                if ppl and int(ppl) > 1:
                    if sm.get("aaBaseCent") is not None:
                        exp_base = int(b_act) // int(ppl)
                        exp_rem_cnt = int(b_act) % int(ppl)
                        if int(sm["aaBaseCent"]) != exp_base or int(sm.get("aaRemCount") or 0) != exp_rem_cnt:
                            return False, "FAIL", (
                                f"E01_POST_SETTLEMENT_AA_MISMATCH at step {st_obj.get('step')}: "
                                f"expected base={exp_base}c remCount={exp_rem_cnt}, "
                                f"got base={sm.get('aaBaseCent')}c remCount={sm.get('aaRemCount')}."
                            )
                    elif sm.get("summaryPerPersonCent") is not None:
                        exp_pp_round = int((Decimal(int(b_act)) / Decimal(int(ppl))).quantize(Decimal("1"), rounding=ROUND_HALF_UP))
                        if abs(int(sm["summaryPerPersonCent"]) - exp_pp_round) > 1:
                            return False, "FAIL", (
                                f"E01_POST_SETTLEMENT_PER_PERSON_MISMATCH at step {st_obj.get('step')}: "
                                f"expected ~{exp_pp_round}c, got {sm['summaryPerPersonCent']}c."
                            )
            return True, None, ""

        # Verify Step 1 (+1), Step 2 (+1), and mandatory Step 3 (-1 on THIS target SKU!)
        ok1, st1_v, msg1 = _verify_sku_step(steps[0], +1, +unit_cent)
        if not ok1:
            return {
                "status": st1_v,
                "capabilityClassification": "expression_not_found_yet" if st1_v == "NEEDS_REVIEW" else "generation_failed_this_run",
                "plainTextRestraintPass": None,
                "strictSemanticInteractionPass": False,
                "reason": msg1,
            }
        ok2, st2_v, msg2 = _verify_sku_step(steps[1], +1, +unit_cent)
        if not ok2:
            return {
                "status": st2_v,
                "capabilityClassification": "expression_not_found_yet" if st2_v == "NEEDS_REVIEW" else "generation_failed_this_run",
                "plainTextRestraintPass": None,
                "strictSemanticInteractionPass": False,
                "reason": msg2,
            }
        if len(steps) < 3:
            return {
                "status": "FAIL",
                "capabilityClassification": "generation_failed_this_run",
                "plainTextRestraintPass": None,
                "strictSemanticInteractionPass": False,
                "reason": f"E01_MISSING_DECREMENT_REVERSAL_CONTROL: target SKU {target_sku} lacks verified (-) decrement control.",
            }
        ok3, st3_v, msg3 = _verify_sku_step(steps[2], -1, -unit_cent)
        if not ok3:
            return {
                "status": st3_v,
                "capabilityClassification": "expression_not_found_yet" if st3_v == "NEEDS_REVIEW" else "generation_failed_this_run",
                "plainTextRestraintPass": None,
                "strictSemanticInteractionPass": False,
                "reason": msg3,
            }

        b0 = int(steps[0]["preAuthBarCent"])
        b1 = int(steps[0]["actualAuthBarCent"])
        b2 = int(steps[1]["actualAuthBarCent"])
        b3 = int(steps[2]["actualAuthBarCent"])
        q0 = int(steps[0]["preSkuState"][target_sku]["qty"])
        return {
            "status": "PASS",
            "capabilityClassification": "supported_and_verified",
            "plainTextRestraintPass": None,
            "strictSemanticInteractionPass": True,
            "reason": (
                f"Verified exact integer-cent SKU binding for {target_sku} (unit={unit_cent}c): "
                f"qty {q0}->{q0+1}->{q0+2}->{q0+1}, bar {b0}c->{b1}c->{b2}c->{b3}c, "
                f"all unrelated SKUs invariant, post-settlement summary consistent."
            ),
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

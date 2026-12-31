#!/usr/bin/env python3
"""Strict 7-Gate Behavioral & Visual Evaluation Oracle for Phase 00 (Section 13).

Never accepts static keyword presence, error-free no-op clicks, dead sliders,
1-point hardcoded transitions, cross-instance state bleed, or post-stream snap-backs.
"""
from __future__ import annotations

from dataclasses import asdict, dataclass, field
from typing import Any, Callable


@dataclass
class ActionStepSpec:
    label: str
    perform: Callable[[Any], None]
    read_control_value: Callable[[Any], Any]
    read_dependent_output: Callable[[Any], Any]
    expected_control_value: Any
    expected_dependent_output: Any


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


@dataclass
class BehavioralOracleResult:
    case_id: str
    passed: bool
    failure_code: str | None
    failure_detail: str | None
    gates: dict[str, bool] = field(default_factory=dict)
    observations: dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


def evaluate_page_with_oracle(
    page: Any,
    spec: BehavioralOracleSpec,
    page_errors: list[str] | None = None,
) -> BehavioralOracleResult:
    """Execute the 7-gate behavioral oracle against a live Playwright page."""
    if len(spec.steps) < 2:
        return BehavioralOracleResult(
            case_id=spec.case_id,
            passed=False,
            failure_code="ORACLE_CONFIG_INSUFFICIENT_INPUTS",
            failure_detail="Section 13 mandates at least 2 distinct input steps per key interaction.",
        )

    gates: dict[str, bool] = {}
    obs: dict[str, Any] = {}
    errs = page_errors if page_errors is not None else []

    # Gate 1: Pre-state & authority baseline
    pre_out = spec.read_pre_output(page)
    pre_unrelated = spec.read_unrelated_state(page) if spec.read_unrelated_state else {}
    obs["preDependentOutput"] = pre_out
    obs["preUnrelatedState"] = pre_unrelated
    gates["gate1_pre_state_readable"] = pre_out is not None and str(pre_out).strip() != ""
    if not gates["gate1_pre_state_readable"]:
        return BehavioralOracleResult(
            spec.case_id, False, "EMPTY_PRE_STATE", "Dependent output missing before action", gates, obs
        )

    if spec.authority_check_fn is not None:
        auth_ok, auth_msg = spec.authority_check_fn(page)
        gates["gate1b_authority_integrity"] = auth_ok
        obs["authorityCheck"] = auth_msg
        if not auth_ok:
            return BehavioralOracleResult(
                spec.case_id, False, "AUTHORITY_PRICE_VIOLATION", auth_msg, gates, obs
            )

    # Gates 2 & 3: Multi-input real user operations + causal dependent output changes
    step_records = []
    distinct_outputs = set()
    for idx, step in enumerate(spec.steps):
        step.perform(page)
        ctrl_val = step.read_control_value(page)
        dep_out = step.read_dependent_output(page)
        distinct_outputs.add(str(dep_out))
        step_rec = {
            "step": idx + 1,
            "label": step.label,
            "actualControl": ctrl_val,
            "expectedControl": step.expected_control_value,
            "actualDependentOutput": dep_out,
            "expectedDependentOutput": step.expected_dependent_output,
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
                    gates,
                    obs,
                )
            gates["gate2_action1_causal_delta"] = False
            return BehavioralOracleResult(
                spec.case_id,
                False,
                "CAUSAL_OUTPUT_UNCHANGED",
                f"Action '{step.label}' produced zero change in control or output ({dep_out})",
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
                gates,
                obs,
            )

        # Gate 4: Orthogonal / unrelated sibling state preservation after every step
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
                    f"Unrelated sibling state drifted from {pre_unrelated} to {now_unrelated}",
                    gates,
                    obs,
                )

    obs["steps"] = step_records
    gates["gate2_action1_causal_delta"] = True
    gates["gate3_multi_input_formula_verified"] = len(distinct_outputs) >= 2
    if not gates["gate3_multi_input_formula_verified"]:
        return BehavioralOracleResult(
            spec.case_id,
            False,
            "NON_DISTINCT_MULTI_INPUT_OUTPUTS",
            "Multi-input steps failed to exercise distinct output states",
            gates,
            obs,
        )
    gates["gate4_unrelated_state_isolated"] = True

    last_step = spec.steps[-1]

    # Gate 5: Streaming continuation non-overwrite & focus retention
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
                f"Subsequent stream chunk overwrote user state: got ({mid_ctrl}, {mid_out})",
                gates,
                obs,
            )
        if spec.require_focus_selector:
            focused_matches = bool(
                page.evaluate(
                    "(sel) => document.activeElement === document.querySelector(sel)",
                    spec.require_focus_selector,
                )
            )
            obs["focusPreservedDuringStream"] = focused_matches
            if not focused_matches:
                gates["gate5_stream_continue_preserved"] = False
                return BehavioralOracleResult(
                    spec.case_id,
                    False,
                    "INPUT_FOCUS_LOST_DURING_STREAM",
                    f"Focus lost on {spec.require_focus_selector} after stream chunk",
                    gates,
                    obs,
                )
    gates["gate5_stream_continue_preserved"] = True

    # Gate 6: Stream finalization (`done`) state survival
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
                f"Stream finalization reset user state from ({last_step.expected_control_value}, "
                f"{last_step.expected_dependent_output}) to ({fin_ctrl}, {fin_out})",
                gates,
                obs,
            )
    gates["gate6_post_finalize_preserved"] = True

    # Gate 7: Layout overflow & runtime pageerror check
    layout = page.evaluate(
        """() => ({
            scrollWidth: document.documentElement.scrollWidth,
            innerWidth: window.innerWidth,
            horizontalOverflowPx: Math.max(0, document.documentElement.scrollWidth - window.innerWidth)
        })"""
    )
    obs["layout"] = layout
    obs["pageErrors"] = list(errs)
    if errs:
        gates["gate7_visual_and_console_clean"] = False
        return BehavioralOracleResult(
            spec.case_id, False, "UNCAUGHT_PAGE_ERROR", "; ".join(errs), gates, obs
        )
    if layout["horizontalOverflowPx"] > 2:
        gates["gate7_visual_and_console_clean"] = False
        return BehavioralOracleResult(
            spec.case_id,
            False,
            "HORIZONTAL_VIEWPORT_OVERFLOW",
            f"scrollWidth={layout['scrollWidth']} exceeds innerWidth={layout['innerWidth']}",
            gates,
            obs,
        )
    gates["gate7_visual_and_console_clean"] = True

    return BehavioralOracleResult(spec.case_id, True, None, None, gates, obs)

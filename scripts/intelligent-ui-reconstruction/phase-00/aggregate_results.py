#!/usr/bin/env python3
"""Aggregate Phase 00 v1 (pre-review), v2 (R1), & v3 (R2) reproducible evidence.

Outputs strictly to `results/v3/` (preserving BOTH `results/v1/` and `results/v2/` 100% untouched!):
  - `results/v3/animation_stability_audit.json` (R2-06)
  - `results/v3/r2_metrics_comparison.json` (v1 vs v2 vs v3 exact diff & reclassification table)
  - `results/v3/phase00_master_summary_v3.json`

Enforces strict hygiene (zero absolute local paths, zero `file:///`, zero secrets) and
no-fabricated-telemetry gates across `results/v2/`, `results/v3/`, and
`docs/architecture/intelligent-ui-reconstruction/`.
"""
from __future__ import annotations

from datetime import datetime, timezone
import json
from pathlib import Path
import re
import sys
from typing import Any

from common import DOCS_PHASE00_DIR, REPO_ROOT, RESULTS_DIR, sha256_file, write_json

V1_DIR = RESULTS_DIR / "v1"
V2_DIR = RESULTS_DIR / "v2"
V3_DIR = RESULTS_DIR / "v3"
DOCS_IUI_DIR = REPO_ROOT / "docs" / "architecture" / "intelligent-ui-reconstruction"

FORBIDDEN_PATTERNS = [
    re.compile(r"[A-Za-z]:\\\\(?:Users|develop|Temp)\\\\", re.I),
    re.compile(r"[A-Za-z]:/(?:Users|develop|Temp)/", re.I),
    re.compile(r"file:///", re.I),
    re.compile(r"sk-[A-Za-z0-9_-]{20,}"),
    re.compile(r"gho_[A-Za-z0-9_]{20,}"),
]


def load_if_exists(path: Path) -> dict[str, Any] | None:
    if not path.exists():
        return None
    return json.loads(path.read_text(encoding="utf-8"))


def load_jsonl(path: Path) -> list[dict[str, Any]]:
    if not path.exists():
        return []
    return [
        json.loads(line)
        for line in path.read_text(encoding="utf-8").splitlines()
        if line.strip()
    ]


def _key_of(rec: dict[str, Any]) -> tuple[str, str, int]:
    return (
        str(rec["baseline"]),
        str(rec["taskId"]),
        int(rec.get("repetition", rec.get("rep", 0))),
    )


def scan_hygiene(directories: list[Path]) -> list[str]:
    violations: list[str] = []
    for directory in directories:
        if not directory.exists():
            continue
        for p in sorted(directory.rglob("*")):
            if not p.is_file() or p.suffix not in (".json", ".jsonl", ".csv", ".md"):
                continue
            txt = p.read_text(encoding="utf-8", errors="ignore")
            for pat in FORBIDDEN_PATTERNS:
                if pat.search(txt):
                    rel = p.relative_to(REPO_ROOT).as_posix()
                    violations.append(f"{rel}: matched forbidden pattern {pat.pattern}")
    return violations


def audit_no_fabricated_browser_telemetry(runs_roots: list[Path]) -> list[str]:
    """Ensure BOTH replay_traces.jsonl AND evaluations.jsonl never fabricate browser metrics."""
    violations: list[str] = []
    for runs_root in runs_roots:
        if not runs_root.exists():
            continue
        for fname in ("replay_traces.jsonl", "evaluations.jsonl"):
            for ev_file in sorted(runs_root.glob(f"*/{fname}")):
                for idx, rec in enumerate(load_jsonl(ev_file), start=1):
                    st = rec.get("browserExecutionStatus")
                    status = rec.get("status")
                    tag = f"{runs_root.parent.name}/{ev_file.parent.name}/{fname}#{idx}"
                    if status == "UNREPRODUCIBLE" or rec.get("unreproducible") is True or st in ("PRECHECK_REJECTED", "NOT_EXECUTED"):
                        if rec.get("painted") is True:
                            violations.append(f"{tag}: {status}/{st} has fabricated painted=True")
                        if rec.get("pageErrorCount") not in (None, 0):
                            violations.append(f"{tag}: {status}/{st} has fabricated pageErrorCount={rec.get('pageErrorCount')}")
                        if rec.get("firstCompileOk") is True or rec.get("finalCompileOk") is True:
                            violations.append(f"{tag}: {status}/{st} has fabricated compileOk=True")
                    if st == "BROWSER_TIMEOUT":
                        if rec.get("finalCompileOk") is not None:
                            violations.append(f"{tag}: BROWSER_TIMEOUT should not claim finalCompileOk={rec.get('finalCompileOk')}")
                        if rec.get("firstCompileOk") is not None:
                            violations.append(f"{tag}: BROWSER_TIMEOUT should not claim firstCompileOk={rec.get('firstCompileOk')}")
    return violations


def build_animation_stability_audit() -> dict[str, Any]:
    """R2-06: Extract dedicated Baseline B E01 animation settlement evidence from v3 L2 & L1 runs."""
    v3_live = load_jsonl(V3_DIR / "runs" / "v3-live-1400tok" / "evaluations.jsonl")
    det_v3 = load_if_exists(V3_DIR / "deterministic_benchmarks_v3.json") or {}

    l2_b_e01: list[dict[str, Any]] = []
    for rec in v3_live:
        if rec.get("baseline") == "baseline-b" and rec.get("taskId") == "E01":
            sem = rec.get("semanticTrace") or {}
            init_settle = sem.get("initialAnimationSettlement") or {}
            init_sum = sem.get("summaryInitial") or {}
            steps_out = []
            for st in sem.get("steps") or []:
                anim = st.get("animationSettlement") or {}
                sm = st.get("summaryAfterSettlement") or {}
                steps_out.append(
                    {
                        "step": st.get("step"),
                        "label": st.get("label"),
                        "targetSkuId": st.get("targetSkuId"),
                        "targetUnitPriceCent": st.get("targetUnitPriceCent"),
                        "preAuthBarCent": st.get("preAuthBarCent"),
                        "actualAuthBarCent": st.get("actualAuthBarCent"),
                        "eventToDomMs": st.get("eventToDomMs"),
                        "eventToPaintMs": st.get("eventToPaintMs"),
                        "animationSettledMs": st.get("animationSettledMs"),
                        "firstCapturedTotalCent": anim.get("firstCapturedTotalCent"),
                        "firstCapturedWasFlowing": anim.get("firstCapturedWasFlowing"),
                        "intermediateTotalsCent": anim.get("intermediateTotalsCent"),
                        "framesObserved": anim.get("framesObserved"),
                        "settled": anim.get("settled"),
                        "finalSettledTotalCent": anim.get("finalSettledTotalCent"),
                        "finalSettledBarCent": anim.get("finalSettledBarCent"),
                        "summaryTotalCent": sm.get("summaryTotalCent"),
                        "summaryBudgetCent": sm.get("summaryBudgetCent"),
                        "summaryRemainCent": sm.get("summaryRemainCent"),
                        "summaryPerPersonCent": sm.get("summaryPerPersonCent"),
                        "aaBaseCent": sm.get("aaBaseCent"),
                        "aaRemCount": sm.get("aaRemCount"),
                        "settledEqualsAuthoritativeBar": (
                            sm.get("summaryTotalCent") == st.get("actualAuthBarCent")
                            if sm.get("hasBudgetSummaryCells")
                            else None
                        ),
                    }
                )
            l2_b_e01.append(
                {
                    "repetition": rec.get("repetition"),
                    "status": rec.get("status"),
                    "reason": rec.get("reason"),
                    "initialAnimationSettlement": {
                        "hasAnimatedSummary": init_settle.get("hasAnimatedSummary"),
                        "firstCapturedTotalCent": init_settle.get("firstCapturedTotalCent"),
                        "firstCapturedWasFlowing": init_settle.get("firstCapturedWasFlowing"),
                        "intermediateTotalsCent": init_settle.get("intermediateTotalsCent"),
                        "finalSettledTotalCent": init_settle.get("finalSettledTotalCent"),
                        "finalSettledBarCent": init_settle.get("finalSettledBarCent"),
                        "animationSettledMs": init_settle.get("animationSettledMs"),
                        "framesObserved": init_settle.get("framesObserved"),
                        "settled": init_settle.get("settled"),
                    },
                    "initialSettledSummary": init_sum,
                    "steps": steps_out,
                }
            )

    l1_b_e01 = None
    for r in det_v3.get("runs") or []:
        if r.get("baseline") == "baseline-b" and r.get("taskId") == "E01":
            l1_b_e01 = {
                "status": r.get("status"),
                "e01UnifiedV3Audit": (r.get("extraEvidence") or {}).get("e01UnifiedV3Audit"),
            }
            break

    all_settled_match = True
    mid_animation_transients_observed = 0
    for item in l2_b_e01:
        init_a = item["initialAnimationSettlement"]
        if init_a.get("firstCapturedTotalCent") != init_a.get("finalSettledTotalCent"):
            mid_animation_transients_observed += 1
        for st in item["steps"]:
            if st.get("firstCapturedTotalCent") != st.get("finalSettledTotalCent"):
                mid_animation_transients_observed += 1
            if st.get("settledEqualsAuthoritativeBar") is False:
                all_settled_match = False

    return {
        "schemaVersion": "phase00-r2-animation-stability-audit/3.0",
        "generatedAtUtc": datetime.now(timezone.utc).isoformat(),
        "sourceCodeRootCause": (
            "baseline-b/frontend/src/genui/openui/campusMicroTools.ts:550-615 (`useSpringNumber(total, 26)`) "
            "animates `商品合计` and `剩余预算` over requestAnimationFrame while `.is-flowing` is active "
            "(converging when `Math.abs(diff) < 0.008`), whereas `[data-testid='iui-action-bar']` updates synchronously. "
            "R1 captured DOM immediately after click and observed mid-spring transient values (60.20 vs 62.80, 75.52 vs 81.70, 60.19 vs 62.80)."
        ),
        "measurementMethod": (
            "Pure requestAnimationFrame convergence loop (`oracle.wait_for_animation_settlement`, 3 consecutive stable frames "
            "after `.is-flowing` clears, bounded 1500ms cap, ZERO fixed sleep). Records firstCaptured, intermediate frames, "
            "finalSettled, Event-to-DOM, Event-to-Paint, and Animation Settled separately."
        ),
        "summaryConclusion": {
            "baselineBL2E01Count": len(l2_b_e01),
            "midAnimationTransientCapturesObserved": mid_animation_transients_observed,
            "allPostSettlementTotalsMatchAuthoritativeBarExactCents": all_settled_match,
            "confirmedProductMathDefectAfterSettlement": not all_settled_match,
        },
        "l2BaselineBE01Runs": l2_b_e01,
        "l1BaselineBE01Run": l1_b_e01,
    }


def build_r2_metrics_comparison() -> dict[str, Any]:
    v1_rows = load_jsonl(V1_DIR / "live_model_benchmarks.jsonl")
    v2_full_rows = load_jsonl(V2_DIR / "runs" / "v2-live-1400tok" / "evaluations.jsonl")
    v3_audit_rows = load_jsonl(V3_DIR / "runs" / "v3-v1cache-audit" / "evaluations.jsonl")
    v3_full_rows = load_jsonl(V3_DIR / "runs" / "v3-live-1400tok" / "evaluations.jsonl")
    v3_sens_rows = load_jsonl(V3_DIR / "runs" / "v3-sensitivity-3000tok" / "evaluations.jsonl")

    v2_audit_sum = load_if_exists(V2_DIR / "runs" / "v2-v1cache-audit" / "summary.json") or {}
    v2_full_sum = load_if_exists(V2_DIR / "runs" / "v2-live-1400tok" / "summary.json") or {}
    v2_sens_sum = load_if_exists(V2_DIR / "runs" / "v2-sensitivity-3000tok" / "summary.json") or {}

    v3_audit_sum = load_if_exists(V3_DIR / "runs" / "v3-v1cache-audit" / "summary.json") or {}
    v3_full_sum = load_if_exists(V3_DIR / "runs" / "v3-live-1400tok" / "summary.json") or {}
    v3_sens_sum = load_if_exists(V3_DIR / "runs" / "v3-sensitivity-3000tok" / "summary.json") or {}

    v1_map = {_key_of(r): r for r in v1_rows}
    v2_map = {_key_of(r): r for r in v2_full_rows}
    v3_map = {_key_of(r): r for r in v3_full_rows}
    v3_sens_map = {_key_of(r): r for r in v3_sens_rows}

    v1_counts = {
        b: {
            "total": sum(1 for r in v1_rows if r["baseline"] == b),
            "pass": sum(1 for r in v1_rows if r["baseline"] == b and r.get("status") == "PASS"),
            "passAndCausalTrue": sum(
                1 for r in v1_rows
                if r["baseline"] == b and r.get("status") == "PASS" and r.get("causalInteractionVerified") is True
            ),
        }
        for b in ("baseline-a", "baseline-b", "baseline-c")
    }

    # Exact v2 -> v3 reclassification diff on full 72 (1400 tokens)
    v2_to_v3_changes: list[dict[str, Any]] = []
    for k in sorted(set(v2_map) | set(v3_map)):
        r2 = v2_map.get(k) or {}
        r3 = v3_map.get(k) or {}
        if r2.get("status") != r3.get("status"):
            v2_to_v3_changes.append(
                {
                    "baseline": k[0],
                    "taskId": k[1],
                    "repetition": k[2],
                    "v1Status": (v1_map.get(k) or {}).get("status"),
                    "v2Status": r2.get("status"),
                    "v2Reason": r2.get("reason"),
                    "v3Status": r3.get("status"),
                    "v3Reason": r3.get("reason"),
                    "v3CapabilityClassification": r3.get("capabilityClassification"),
                }
            )

    # Check L1 v2 vs v3 pass count diff
    det_v2 = load_if_exists(V2_DIR / "deterministic_benchmarks_v2.json") or {}
    det_v3 = load_if_exists(V3_DIR / "deterministic_benchmarks_v3.json") or {}

    # Token-budget sensitivity (1400 vs 3000 under Oracle v3.0.0)
    sensitivity_v3: list[dict[str, Any]] = []
    for tid in ("B01", "C01", "C04", "E01", "H03"):
        for b in ("baseline-a", "baseline-b", "baseline-c"):
            r14 = v3_map.get((b, tid, 1)) or {}
            r30 = v3_sens_map.get((b, tid, 1)) or {}
            if not r30:
                continue
            sensitivity_v3.append(
                {
                    "taskId": tid,
                    "baseline": b,
                    "rep": 1,
                    "v3_1400tok": {
                        "status": r14.get("status"),
                        "finishReason": r14.get("finishReason"),
                        "completionTokens": r14.get("completionTokens"),
                        "reason": r14.get("reason"),
                    },
                    "v3_3000tok": {
                        "status": r30.get("status"),
                        "finishReason": r30.get("finishReason"),
                        "completionTokens": r30.get("completionTokens"),
                        "reason": r30.get("reason"),
                    },
                }
            )

    return {
        "schemaVersion": "phase00-r2-metrics-comparison/3.0",
        "generatedAtUtc": datetime.now(timezone.utc).isoformat(),
        "r2RemediationBaselineSha": "f9b9a24678fdcd40d91d901f2141c8250b22bf99",
        "v1HistoricalCounts": v1_counts,
        "v2RunsSummary": {
            "v2-v1cache-audit": v2_audit_sum.get("summaryByBaseline"),
            "v2-live-1400tok": v2_full_sum.get("summaryByBaseline"),
            "v2-sensitivity-3000tok": v2_sens_sum.get("summaryByBaseline"),
        },
        "v3RunsSummary": {
            "v3-v1cache-audit": v3_audit_sum.get("summaryByBaseline"),
            "v3-live-1400tok": v3_full_sum.get("summaryByBaseline"),
            "v3-sensitivity-3000tok": v3_sens_sum.get("summaryByBaseline"),
        },
        "l1DeterministicComparison": {
            "v2SummaryByBaseline": det_v2.get("summaryByBaseline"),
            "v3SummaryByBaseline": det_v3.get("summaryByBaseline"),
        },
        "v2ToV3ReclassifiedRunsOnFull72": {
            "count": len(v2_to_v3_changes),
            "changes": v2_to_v3_changes,
        },
        "tokenBudgetSensitivityV3_1400vs3000": sensitivity_v3,
    }


def main() -> int:
    V3_DIR.mkdir(parents=True, exist_ok=True)

    baselines = load_if_exists(RESULTS_DIR / "baseline_manifest.json")
    env_info = load_if_exists(RESULTS_DIR / "environment_manifest.json")
    oracle_v3 = load_if_exists(V3_DIR / "oracle_negative_tests_v3.json")
    cache_v3 = load_if_exists(V3_DIR / "pipeline_cache_tests_v3.json")
    det_v3 = load_if_exists(V3_DIR / "deterministic_benchmarks_v3.json")
    s67_v3 = load_if_exists(V3_DIR / "sample67_reproduction_v3.json")
    l3_compat = load_if_exists(V3_DIR / "l3_v2_compatibility_audit.json")
    l3_v3 = load_if_exists(V3_DIR / "l3_realtime_streaming_v3.json")
    p00_v2 = load_if_exists(V2_DIR / "p00_reproductions_v2.json")
    guide_d01 = load_if_exists(V2_DIR / "formal_guide_d01.json")
    l4_tx = load_if_exists(V2_DIR / "l4_java_mysql_e02_e03.json")

    anim_audit = build_animation_stability_audit()
    write_json(V3_DIR / "animation_stability_audit.json", anim_audit)

    comparison = build_r2_metrics_comparison()
    write_json(V3_DIR / "r2_metrics_comparison.json", comparison)

    v1_preserved = sorted(p.name for p in V1_DIR.glob("*") if p.is_file()) if V1_DIR.exists() else []
    v2_preserved = sorted(p.name for p in V2_DIR.glob("*") if p.is_file()) if V2_DIR.exists() else []

    master_v3 = {
        "schemaVersion": "phase00-master-summary/3.0",
        "aggregatedAtUtc": datetime.now(timezone.utc).isoformat(),
        "r2RemediationBaselineSha": "f9b9a24678fdcd40d91d901f2141c8250b22bf99",
        "oracleVersion": (oracle_v3 or {}).get("oracleVersion", "3.0.0"),
        "traceSchemaVersion": (oracle_v3 or {}).get("traceSchemaVersion", "3.0.0"),
        "preservedArchives": {
            "v1Files": v1_preserved,
            "v2TopLevelFiles": v2_preserved,
        },
        "baselinesVerified": bool(baselines),
        "environmentChecked": bool(env_info),
        "experimentLayers": {
            "L0_staticSourceAndComplexityProof": {
                "executed": bool(p00_v2),
                "artifact": "results/v2/p00_reproductions_v2.json",
            },
            "L1_deterministicRuntimeAndOracleSelfTests": {
                "oracleSelfTestsV3": {
                    "executed": bool(oracle_v3),
                    "allPassed": (oracle_v3 or {}).get("allOracleSelfTestsPassed", False),
                    "negativeTrapsRejected": (oracle_v3 or {}).get("negativeTrapsRejected", 0),
                    "negativeTrapsTotal": (oracle_v3 or {}).get("negativeTrapsTotal", 0),
                    "positiveControlsAccepted": (oracle_v3 or {}).get("positiveControlsAccepted", 0),
                    "positiveControlsTotal": (oracle_v3 or {}).get("positiveControlsTotal", 0),
                },
                "pipelineCacheIntegrityTestsV3": {
                    "executed": bool(cache_v3),
                    "allPassed": (cache_v3 or {}).get("allPassed", False),
                    "passedTests": (cache_v3 or {}).get("passedTests", 0),
                    "totalTests": (cache_v3 or {}).get("totalTests", 0),
                },
                "deterministicSuiteV3": {
                    "executed": bool(det_v3),
                    "totalRuns": (det_v3 or {}).get("totalRuns", 0),
                    "summaryByBaseline": (det_v3 or {}).get("summaryByBaseline"),
                },
            },
            "L2_liveModelBrowserReplayV3": {
                "v3-v1cache-audit": (comparison["v3RunsSummary"].get("v3-v1cache-audit") or {}),
                "v3-live-1400tok": (comparison["v3RunsSummary"].get("v3-live-1400tok") or {}),
                "v3-sensitivity-3000tok": (comparison["v3RunsSummary"].get("v3-sensitivity-3000tok") or {}),
                "animationStabilityAuditR2_06": anim_audit["summaryConclusion"],
                "sample67CheckpointedWatchdogV3": {
                    "executed": bool(s67_v3),
                    "artifact": "results/v3/sample67_reproduction_v3.json",
                    "checkpoints": ((s67_v3 or {}).get("rootCauseFramingR2_07") or {}).get("stageCheckpointsSummary"),
                },
            },
            "L3_liveModelRealtimeStreaming": {
                "v2CompatibilityAudit": (l3_compat or {}).get("summaryCounts"),
                "v3TargetedConfirmation": {
                    "executed": bool(l3_v3),
                    "artifact": "results/v3/l3_realtime_streaming_v3.json",
                    "totalRuns": len((l3_v3 or {}).get("runs") or []),
                    "totalCostUsd": (l3_v3 or {}).get("totalSpendUsd", 0.0),
                    "tasksExecuted": (l3_v3 or {}).get("tasksExecuted"),
                    "statusCounts": {
                        st: sum(1 for r in ((l3_v3 or {}).get("runs") or []) if r.get("status") == st)
                        for st in ("PASS", "FAIL", "NEEDS_REVIEW", "INSUFFICIENT_TRACE", "BLOCKED")
                    },
                },
            },
            "L4_formalMallRealPageAndJavaMysqlTransactions": {
                "formalUnmodifiedGuideD01": {
                    "executed": bool(guide_d01),
                    "artifact": "results/v2/formal_guide_d01.json",
                    "results": {r["baseline"]: r.get("status") for r in ((guide_d01 or {}).get("results") or [])},
                },
                "isolatedJavaMysqlE02E03": {
                    "executed": bool(l4_tx),
                    "artifact": "results/v2/l4_java_mysql_e02_e03.json",
                    "overallStatus": (l4_tx or {}).get("overallStatus", "NOT_RUN"),
                    "e02Status": ((l4_tx or {}).get("l4_E02_stockZeroRejection") or {}).get("status"),
                    "e03Status": ((l4_tx or {}).get("l4_E03_priceDriftStaleRejectAndReconfirm") or {}).get("status"),
                },
            },
        },
    }
    write_json(V3_DIR / "phase00_master_summary_v3.json", master_v3)

    hygiene_violations = scan_hygiene([RESULTS_DIR, DOCS_IUI_DIR])
    telemetry_violations = audit_no_fabricated_browser_telemetry([V2_DIR / "runs", V3_DIR / "runs"])
    all_violations = hygiene_violations + telemetry_violations
    if all_violations:
        print("[HYGIENE_OR_TELEMETRY_FAIL]", json.dumps(all_violations, ensure_ascii=False, indent=2), file=sys.stderr)
        return 1

    print(
        f"[AGGREGATE_V3_OK] v1={len(v1_preserved)} v2={len(v2_preserved)} "
        f"oracle_v3={master_v3['experimentLayers']['L1_deterministicRuntimeAndOracleSelfTests']['oracleSelfTestsV3']['negativeTrapsRejected']}/"
        f"{master_v3['experimentLayers']['L1_deterministicRuntimeAndOracleSelfTests']['oracleSelfTestsV3']['negativeTrapsTotal']} "
        f"cache_v3={master_v3['experimentLayers']['L1_deterministicRuntimeAndOracleSelfTests']['pipelineCacheIntegrityTestsV3']['passedTests']}/"
        f"{master_v3['experimentLayers']['L1_deterministicRuntimeAndOracleSelfTests']['pipelineCacheIntegrityTestsV3']['totalTests']} "
        f"v2_to_v3_reclassified={comparison['v2ToV3ReclassifiedRunsOnFull72']['count']} "
        f"hygiene=CLEAN telemetry=CLEAN"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())

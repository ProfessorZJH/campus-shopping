#!/usr/bin/env python3
"""Aggregate Phase 00 v1 (pre-review archive) & v2 (R1 rectified) reproducible evidence.

Outputs strictly to `results/v2/`:
  - `results/v2/r1_metrics_comparison.json`
  - `results/v2/phase00_master_summary_v2.json`

Preserves all pre-review v1 artifacts (`results/v1/` and original root `results/*.json`)
untouched, and enforces strict hygiene + no-fabricated-telemetry gates across `results/v2/`
and `docs/architecture/intelligent-ui-reconstruction/`.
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


def audit_no_fabricated_browser_telemetry(runs_root: Path) -> list[str]:
    """Ensure BOTH replay_traces.jsonl AND evaluations.jsonl never fabricate browser metrics."""
    violations: list[str] = []
    if not runs_root.exists():
        return violations
    for fname in ("replay_traces.jsonl", "evaluations.jsonl"):
        for ev_file in sorted(runs_root.glob(f"*/{fname}")):
            for idx, rec in enumerate(load_jsonl(ev_file), start=1):
                st = rec.get("browserExecutionStatus")
                status = rec.get("status")
                tag = f"{ev_file.parent.name}/{fname}#{idx}"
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


def build_r1_metrics_comparison() -> dict[str, Any]:
    v1_rows = load_jsonl(V1_DIR / "live_model_benchmarks.jsonl")
    v2_audit_rows = load_jsonl(V2_DIR / "runs" / "v2-v1cache-audit" / "evaluations.jsonl")
    v2_full_rows = load_jsonl(V2_DIR / "runs" / "v2-live-1400tok" / "evaluations.jsonl")
    v2_sens_rows = load_jsonl(V2_DIR / "runs" / "v2-sensitivity-3000tok" / "evaluations.jsonl")

    v2_audit_sum = load_if_exists(V2_DIR / "runs" / "v2-v1cache-audit" / "summary.json") or {}
    v2_full_sum = load_if_exists(V2_DIR / "runs" / "v2-live-1400tok" / "summary.json") or {}
    v2_sens_sum = load_if_exists(V2_DIR / "runs" / "v2-sensitivity-3000tok" / "summary.json") or {}

    v1_map = {_key_of(r): r for r in v1_rows}
    audit_map = {_key_of(r): r for r in v2_audit_rows}
    full_map = {_key_of(r): r for r in v2_full_rows}
    sens_map = {_key_of(r): r for r in v2_sens_rows}

    # Verify external reviewer's exact v1 counts
    v1_counts: dict[str, Any] = {}
    for b in ("baseline-a", "baseline-b", "baseline-c"):
        sub = [r for r in v1_rows if r["baseline"] == b]
        v1_counts[b] = {
            "total": len(sub),
            "pass": sum(1 for r in sub if r.get("status") == "PASS"),
            "passAndCausalTrue": sum(
                1
                for r in sub
                if r.get("status") == "PASS" and r.get("causalInteractionVerified") is True
            ),
            "finishReasonLength": sum(1 for r in sub if r.get("finishReason") == "length"),
            "fail": sum(1 for r in sub if r.get("status") == "FAIL"),
            "unsupported": sum(1 for r in sub if r.get("status") == "UNSUPPORTED"),
        }
    v1_b01_leaked = [
        {
            "baseline": r["baseline"],
            "rep": int(r.get("repetition", r.get("rep", 0))),
            "leakedSecondFenceToTail": bool(r.get("leakedSecondFenceToTail")),
            "v1Status": r.get("status"),
        }
        for r in v1_rows
        if r.get("taskId") == "B01"
    ]

    # Exact list of original v1 PASS samples and their v2 status under both v1-cache audit & full-72
    v1_pass_audit: list[dict[str, Any]] = []
    v1_pass_reclassified_in_audit: list[dict[str, Any]] = []
    v1_pass_reclassified_in_full72: list[dict[str, Any]] = []

    for k in sorted(v1_map):
        r1 = v1_map[k]
        if r1.get("status") != "PASS":
            continue
        ra = audit_map.get(k) or {}
        rf = full_map.get(k) or {}
        entry = {
            "baseline": k[0],
            "taskId": k[1],
            "repetition": k[2],
            "v1Status": r1.get("status"),
            "v1CausalInteractionVerified": r1.get("causalInteractionVerified"),
            "v2AuditStatus": ra.get("status"),
            "v2AuditReason": ra.get("reason"),
            "v2Full72Status": rf.get("status"),
            "v2Full72Reason": rf.get("reason"),
            "v2Full72CapabilityClassification": rf.get("capabilityClassification"),
        }
        v1_pass_audit.append(entry)
        if ra.get("status") != "PASS":
            v1_pass_reclassified_in_audit.append(entry)
        if rf.get("status") != "PASS":
            v1_pass_reclassified_in_full72.append(entry)

    # Token-budget sensitivity table (1400 vs 3000 tokens, rep=1 on C01, E01, H03)
    sensitivity_rows: list[dict[str, Any]] = []
    for tid in ("C01", "E01", "H03"):
        for b in ("baseline-a", "baseline-b", "baseline-c"):
            r14 = full_map.get((b, tid, 1)) or {}
            r30 = sens_map.get((b, tid, 1)) or {}
            sensitivity_rows.append(
                {
                    "taskId": tid,
                    "baseline": b,
                    "rep": 1,
                    "tok1400": {
                        "status": r14.get("status"),
                        "finishReason": r14.get("finishReason"),
                        "completionTokens": r14.get("completionTokens"),
                        "costUsd": r14.get("estimatedCostUsd"),
                        "strictSemanticInteractionPass": r14.get("strictSemanticInteractionPass"),
                        "capabilityClassification": r14.get("capabilityClassification"),
                        "reason": r14.get("reason"),
                    },
                    "tok3000": {
                        "status": r30.get("status"),
                        "finishReason": r30.get("finishReason"),
                        "completionTokens": r30.get("completionTokens"),
                        "costUsd": r30.get("estimatedCostUsd"),
                        "strictSemanticInteractionPass": r30.get("strictSemanticInteractionPass"),
                        "capabilityClassification": r30.get("capabilityClassification"),
                        "reason": r30.get("reason"),
                    },
                }
            )

    return {
        "schemaVersion": "phase00-r1-metrics-comparison/2.0",
        "generatedAtUtc": datetime.now(timezone.utc).isoformat(),
        "v1ExternalReviewVerification": {
            "countsByBaseline": v1_counts,
            "b01LeakedSecondFenceToTailRecords": v1_b01_leaked,
            "b01AllFalseConfirmed": all(not x["leakedSecondFenceToTail"] for x in v1_b01_leaked),
        },
        "v1PassReclassification": {
            "totalV1PassSamples": len(v1_pass_audit),
            "reclassifiedCountInV1CacheAudit": len(v1_pass_reclassified_in_audit),
            "reclassifiedCountInFull72": len(v1_pass_reclassified_in_full72),
            "allV1PassSamples": v1_pass_audit,
            "reclassifiedInV1CacheAudit": v1_pass_reclassified_in_audit,
            "reclassifiedInFull72": v1_pass_reclassified_in_full72,
        },
        "v2RunsSummary": {
            "v2-v1cache-audit": v2_audit_sum.get("summaryByBaseline"),
            "v2-live-1400tok": v2_full_sum.get("summaryByBaseline"),
            "v2-sensitivity-3000tok": v2_sens_sum.get("summaryByBaseline"),
        },
        "tokenBudgetSensitivity1400vs3000": sensitivity_rows,
    }


def main() -> int:
    V2_DIR.mkdir(parents=True, exist_ok=True)

    baselines = load_if_exists(RESULTS_DIR / "baseline_manifest.json")
    env_info = load_if_exists(RESULTS_DIR / "environment_manifest.json")
    oracle_v2 = load_if_exists(V2_DIR / "oracle_negative_tests_v2.json")
    cache_tests = load_if_exists(V2_DIR / "pipeline_cache_tests.json")
    p00_v2 = load_if_exists(V2_DIR / "p00_reproductions_v2.json")
    det_v2 = load_if_exists(V2_DIR / "deterministic_benchmarks_v2.json")
    s67 = load_if_exists(V2_DIR / "sample67_reproduction.json")
    guide_d01 = load_if_exists(V2_DIR / "formal_guide_d01.json")
    l3_rt = load_if_exists(V2_DIR / "l3_realtime_streaming.json")
    l4_tx = load_if_exists(V2_DIR / "l4_java_mysql_e02_e03.json")

    comparison = build_r1_metrics_comparison()
    write_json(V2_DIR / "r1_metrics_comparison.json", comparison)

    screenshots_dir = DOCS_PHASE00_DIR / "assets" / "screenshots"
    screenshot_manifest = []
    if screenshots_dir.exists():
        for png in sorted(screenshots_dir.glob("*.png")):
            screenshot_manifest.append(
                {
                    "file": f"assets/screenshots/{png.name}",
                    "bytes": png.stat().st_size,
                    "sha256": sha256_file(png),
                }
            )

    v1_preserved = sorted(p.name for p in V1_DIR.glob("*") if p.is_file()) if V1_DIR.exists() else []
    raw_captures = (
        sorted(p.name for p in (V2_DIR / "raw_captures").glob("*") if p.is_file())
        if (V2_DIR / "raw_captures").exists()
        else []
    )

    master_v2 = {
        "schemaVersion": "phase00-master-summary/2.0",
        "aggregatedAtUtc": datetime.now(timezone.utc).isoformat(),
        "r1RemediationBaselineSha": "308166c000f4771641fb02492158382703b09f12",
        "v1PreReviewArchivePreserved": {
            "directory": "scripts/intelligent-ui-reconstruction/phase-00/results/v1",
            "fileCount": len(v1_preserved),
            "files": v1_preserved,
        },
        "v2SanitizedRawCaptures": {
            "directory": "scripts/intelligent-ui-reconstruction/phase-00/results/v2/raw_captures",
            "fileCount": len(raw_captures),
            "files": raw_captures,
        },
        "baselinesVerified": bool(baselines),
        "environmentChecked": bool(env_info),
        "experimentLayers": {
            "L0_staticSourceAndComplexityProof": {
                "executed": bool(p00_v2),
                "artifact": "results/v2/p00_reproductions_v2.json",
            },
            "L1_deterministicRuntimeAndOracleSelfTests": {
                "oracleSelfTests": {
                    "executed": bool(oracle_v2),
                    "allPassed": oracle_v2.get("allOracleSelfTestsPassed") if oracle_v2 else False,
                    "negativeTrapsRejected": oracle_v2.get("negativeTrapsRejected") if oracle_v2 else 0,
                    "positiveControlsAccepted": oracle_v2.get("positiveControlsAccepted") if oracle_v2 else 0,
                },
                "pipelineCacheIsolationTests": {
                    "executed": bool(cache_tests),
                    "allPassed": cache_tests.get("allPassed") if cache_tests else False,
                    "passedCount": cache_tests.get("passedCount") if cache_tests else 0,
                },
                "deterministicSuite": {
                    "executed": bool(det_v2),
                    "totalRuns": det_v2.get("totalRuns") if det_v2 else 0,
                    "summaryByBaseline": det_v2.get("summaryByBaseline") if det_v2 else None,
                },
            },
            "L2_liveModelBrowserReplay": {
                "v2-v1cache-audit": (comparison["v2RunsSummary"].get("v2-v1cache-audit") or {}),
                "v2-live-1400tok": (comparison["v2RunsSummary"].get("v2-live-1400tok") or {}),
                "v2-sensitivity-3000tok": (comparison["v2RunsSummary"].get("v2-sensitivity-3000tok") or {}),
                "sample67IsolatedWatchdog": {
                    "executed": bool(s67),
                    "artifact": "results/v2/sample67_reproduction.json",
                    "case67A": ((s67 or {}).get("isolatedExperiments") or {}).get("run67A_isolatedChromium_streamingRawUiThenFinalHotpatch", {}).get("standardizedStatus"),
                    "case67B": ((s67 or {}).get("isolatedExperiments") or {}).get("run67B_isolatedChromium_rawUiUnclosedOnly", {}).get("standardizedStatus"),
                    "case67C_rawMs": ((s67 or {}).get("isolatedExperiments") or {}).get("run67C_nodeLangCoreParseOnly", {}).get("workerResult", {}).get("rawUiParse", {}).get("parseMs"),
                    "case67C_finalMs": ((s67 or {}).get("isolatedExperiments") or {}).get("run67C_nodeLangCoreParseOnly", {}).get("workerResult", {}).get("finalUiParse", {}).get("parseMs"),
                    "case67D": ((s67 or {}).get("isolatedExperiments") or {}).get("run67D_isolatedChromium_finalUiHotpatchedOnly", {}).get("standardizedStatus"),
                },
            },
            "L3_liveModelRealtimeConcurrentStreaming": {
                "executed": bool(l3_rt),
                "artifact": "results/v2/l3_realtime_streaming.json",
                "totalRuns": len((l3_rt or {}).get("runs") or []),
                "totalCostUsd": (l3_rt or {}).get("totalSpendUsd", 0.0),
                "tasksExecuted": (l3_rt or {}).get("tasksExecuted"),
                "passByBaseline": {
                    b: sum(
                        1
                        for r in ((l3_rt or {}).get("runs") or [])
                        if r.get("baseline") == b and r.get("status") == "PASS"
                    )
                    for b in ("baseline-a", "baseline-b", "baseline-c")
                },
            },
            "L4_formalMallRealPageAndJavaMysqlTransactions": {
                "formalUnmodifiedGuideD01": {
                    "executed": bool(guide_d01),
                    "artifact": "results/v2/formal_guide_d01.json",
                    "results": {
                        r["baseline"]: r.get("status")
                        for r in ((guide_d01 or {}).get("results") or [])
                    },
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
        "visualEvidenceScreenshots": {
            "count": len(screenshot_manifest),
            "files": screenshot_manifest,
        },
    }
    write_json(V2_DIR / "phase00_master_summary_v2.json", master_v2)

    hygiene_violations = scan_hygiene([RESULTS_DIR, DOCS_IUI_DIR])
    telemetry_violations = audit_no_fabricated_browser_telemetry(V2_DIR / "runs")
    all_violations = hygiene_violations + telemetry_violations
    if all_violations:
        print("[HYGIENE_OR_TELEMETRY_FAIL]", json.dumps(all_violations, ensure_ascii=False, indent=2), file=sys.stderr)
        return 1

    print(
        f"[AGGREGATE_V2_OK] v1_preserved={len(v1_preserved)} raw_captures={len(raw_captures)} "
        f"det_v2_runs={master_v2['experimentLayers']['L1_deterministicRuntimeAndOracleSelfTests']['deterministicSuite']['totalRuns']} "
        f"l3_runs={master_v2['experimentLayers']['L3_liveModelRealtimeConcurrentStreaming']['totalRuns']} "
        f"l4_tx={master_v2['experimentLayers']['L4_formalMallRealPageAndJavaMysqlTransactions']['isolatedJavaMysqlE02E03']['overallStatus']} "
        f"screenshots={len(screenshot_manifest)} hygiene=CLEAN telemetry=CLEAN"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())

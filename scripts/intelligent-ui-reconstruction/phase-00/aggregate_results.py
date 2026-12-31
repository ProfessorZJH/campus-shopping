#!/usr/bin/env python3
"""Aggregate all Phase 00 reproducible JSON/CSV experimental results into a unified summary.

Validates that zero machine-specific absolute paths or credentials exist in committed results.
"""
from __future__ import annotations

from datetime import datetime, timezone
import json
from pathlib import Path
import re
import sys
from typing import Any

from common import DOCS_PHASE00_DIR, RESULTS_DIR, sha256_file, write_json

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


def scan_hygiene(directory: Path) -> list[str]:
    violations: list[str] = []
    for p in sorted(directory.rglob("*")):
        if not p.is_file() or p.suffix not in (".json", ".jsonl", ".csv", ".md"):
            continue
        txt = p.read_text(encoding="utf-8", errors="ignore")
        for pat in FORBIDDEN_PATTERNS:
            if pat.search(txt):
                violations.append(f"{p.name}: matched forbidden pattern {pat.pattern}")
    return violations


def main() -> int:
    baselines = load_if_exists(RESULTS_DIR / "baseline_manifest.json")
    env_info = load_if_exists(RESULTS_DIR / "environment_manifest.json")
    p00_repro = load_if_exists(RESULTS_DIR / "p00_reproductions.json")
    oracle_neg = load_if_exists(RESULTS_DIR / "oracle_negative_tests.json")
    det = load_if_exists(RESULTS_DIR / "deterministic_benchmarks.json")
    live = load_if_exists(RESULTS_DIR / "live_model_benchmarks.json")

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

    summary = {
        "schemaVersion": "phase00-master-summary/1.0",
        "aggregatedAtUtc": datetime.now(timezone.utc).isoformat(),
        "baselinesVerified": bool(baselines),
        "environmentChecked": bool(env_info),
        "oracleSelfTests": {
            "executed": bool(oracle_neg),
            "allPassed": oracle_neg.get("allOracleSelfTestsPassed") if oracle_neg else False,
            "negativeTrapsRejected": oracle_neg.get("negativeTrapsRejected") if oracle_neg else 0,
            "positiveControlsAccepted": oracle_neg.get("positiveControlsAccepted") if oracle_neg else 0,
        },
        "p00IssueReproductionsCompleted": bool(p00_repro),
        "deterministicExperiment": {
            "executed": bool(det),
            "totalRuns": det.get("totalRuns") if det else 0,
            "summaryByBaseline": det.get("summaryByBaseline") if det else None,
            "viewportRuns": len(det.get("viewportAndThemeMatrix") or []) if det else 0,
        },
        "liveModelExperiment": {
            "status": live.get("status") if live else "NOT_RUN",
            "requestedModel": live.get("requestedModel") if live else None,
            "verifiedUpstreamModel": live.get("verifiedUpstreamModel") if live else None,
            "totalCallsExecuted": live.get("totalCallsExecuted") if live else 0,
            "totalSpendUsd": live.get("totalSpendUsd") if live else 0.0,
            "summaryByBaseline": live.get("summaryByBaseline") if live else None,
        },
        "visualEvidenceScreenshots": {
            "count": len(screenshot_manifest),
            "files": screenshot_manifest,
        },
    }
    write_json(RESULTS_DIR / "phase00_master_summary.json", summary)

    violations = scan_hygiene(RESULTS_DIR)
    if violations:
        print("[HYGIENE_FAIL]", violations, file=sys.stderr)
        return 1

    print(
        f"[AGGREGATE_OK] det_runs={summary['deterministicExperiment']['totalRuns']} "
        f"live_status={summary['liveModelExperiment']['status']} "
        f"screenshots={summary['visualEvidenceScreenshots']['count']} hygiene=CLEAN"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())

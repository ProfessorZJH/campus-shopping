#!/usr/bin/env python3
"""One-command offline verification, real-browser acceptance, 5-round performance benchmark,
and historical regression entrypoint for Phase 04:
(Custom Reconciler, Platform-Neutral UI Patch Protocol & Streaming Interaction State Preservation).

Supports both one-command full execution (`--mode=all`, the default) and independent execution of
each verification pillar (`--mode=functional|browser|differential|mutation|performance|history|validate-reports`)
with a strictly decoupled report validator (`src/validate_phase04_reports.mjs`).

Executes with ZERO external paid API calls, ZERO MySQL, ZERO Java service, ZERO formal mall engine cutover.
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Any

SCRIPTS_PHASE04_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPTS_PHASE04_DIR.parents[2]
COMPILER_PKG_DIR = REPO_ROOT / "packages" / "intelligent-ui-compiler"
RUNTIME_PKG_DIR = REPO_ROOT / "packages" / "intelligent-ui-runtime"
RECONCILER_PKG_DIR = REPO_ROOT / "packages" / "intelligent-ui-reconciler"
FRONTEND_DIR = REPO_ROOT / "frontend"
SCRIPTS_PHASE00_DIR = REPO_ROOT / "scripts" / "intelligent-ui-reconstruction" / "phase-00"
SCRIPTS_PHASE01_DIR = REPO_ROOT / "scripts" / "intelligent-ui-reconstruction" / "phase-01"
SCRIPTS_PHASE02_DIR = REPO_ROOT / "scripts" / "intelligent-ui-reconstruction" / "phase-02"
SCRIPTS_PHASE03_DIR = REPO_ROOT / "scripts" / "intelligent-ui-reconstruction" / "phase-03"
DEFAULT_RESULTS_DIR = SCRIPTS_PHASE04_DIR / "results"


def sanitize_text(raw: str) -> str:
    text = raw.replace(str(REPO_ROOT), "<REPO_ROOT>").replace(REPO_ROOT.as_posix(), "<REPO_ROOT>")
    home = str(Path.home())
    if home:
        text = text.replace(home, "<USER_HOME>").replace(Path.home().as_posix(), "<USER_HOME>")
    text = text.replace(sys.executable, "python")
    return text


def run_step(name: str, cmd: list[str], cwd: Path) -> dict[str, Any]:
    t0 = dt.datetime.now(dt.timezone.utc)
    proc = subprocess.run(
        cmd,
        cwd=str(cwd),
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        shell=(sys.platform == "win32" and cmd[0] == "npm"),
    )
    elapsed_s = (dt.datetime.now(dt.timezone.utc) - t0).total_seconds()
    return {
        "name": name,
        "command": sanitize_text(" ".join(cmd)),
        "cwd": str(cwd.relative_to(REPO_ROOT).as_posix() if cwd != REPO_ROOT else "."),
        "exitCode": proc.returncode,
        "passed": proc.returncode == 0,
        "durationSeconds": round(elapsed_s, 3),
        "stdoutTail": sanitize_text(proc.stdout[-2000:]),
        "stderrTail": sanitize_text(proc.stderr[-2000:]),
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Phase 04 One-Command & Modular Verification Suite")
    parser.add_argument(
        "--mode",
        choices=[
            "all",
            "functional",
            "browser",
            "differential",
            "mutation",
            "performance",
            "history",
            "validate-reports",
        ],
        default="all",
        help="Run all Phase 04 gates or an isolated verification pillar",
    )
    parser.add_argument("--results-dir", type=Path, default=DEFAULT_RESULTS_DIR)
    parser.add_argument(
        "--skip-perf-rerun",
        action="store_true",
        help="Validate existing 5-round performance-report.json via decoupled validator without re-spawning 5 benchmark rounds",
    )
    args = parser.parse_args()

    results_dir: Path = args.results_dir.resolve()
    results_dir.mkdir(parents=True, exist_ok=True)
    mode: str = args.mode
    steps: list[dict[str, Any]] = []

    # 1. Functional Core Reconciler + Section 5 Dynamic Collision Closure
    if mode in ("all", "functional"):
        steps.append(run_step("reconciler_pkg_typecheck", ["npm", "run", "typecheck"], RECONCILER_PKG_DIR))
        steps.append(run_step("reconciler_pkg_unit_tests", ["npm", "test"], RECONCILER_PKG_DIR))
        steps.append(
            run_step(
                "phase04_dynamic_collision_closure_probe",
                [
                    "node",
                    "src/reproduce_pre_fix_dynamic_collision.mjs",
                    "--out",
                    str(results_dir / "post-fix-dynamic-collision-verification.json"),
                ],
                SCRIPTS_PHASE04_DIR,
            )
        )

    # 2. Real Playwright + Chromium + Vue 3 + QuickJS-NG WASM 30-Scenario Browser Acceptance (B01..B30)
    if mode in ("all", "browser"):
        steps.append(
            run_step(
                "phase04_playwright_chromium_30_scenarios",
                ["node", "src/run_playwright_browser_acceptance.mjs"],
                SCRIPTS_PHASE04_DIR,
            )
        )

    # 3. Independent Differential & Random Testing (250-step baseline + 12x1000-step = 12,250 steps)
    if mode in ("all", "differential"):
        steps.append(
            run_step(
                "phase04_independent_differential_12250_steps",
                ["node", "src/run_differential_suite.mjs"],
                SCRIPTS_PHASE04_DIR,
            )
        )

    # 4. Anti-Cheat 30-Mutant Behavioral Scorer (M01..M30)
    if mode in ("all", "mutation"):
        steps.append(
            run_step(
                "phase04_anti_cheat_30_mutants",
                ["node", "src/run_mutation_suite.mjs"],
                SCRIPTS_PHASE04_DIR,
            )
        )

    # 5. Five-Round Multi-Scale Performance Benchmark (32..10,000 nodes) & 100-Cycle Lifecycle Audit
    if mode == "performance" or (mode == "all" and not args.skip_perf_rerun):
        steps.append(
            run_step(
                "phase04_five_round_performance_and_100_cycle_lifecycle",
                ["node", "src/run_performance_and_lifecycle_suite.mjs"],
                SCRIPTS_PHASE04_DIR,
            )
        )

    # 6. Historical Phase 01, Phase 02, Phase 03 & Formal Mall Non-Regression Gates
    if mode in ("all", "history"):
        with tempfile.TemporaryDirectory(prefix="iui-p04-hist-") as tmp_root_str:
            tmp_root = Path(tmp_root_str)
            p01_tmp = tmp_root / "phase-01"
            p02_results_live = SCRIPTS_PHASE02_DIR / "results"
            p02_handover_live = REPO_ROOT / "docs" / "architecture" / "intelligent-ui-reconstruction" / "phase-02" / "handover-samples"
            p03_results_live = SCRIPTS_PHASE03_DIR / "results"
            p02_backup = tmp_root / "backup-phase-02-results"
            p02_handover_backup = tmp_root / "backup-phase-02-handover"
            p03_backup = tmp_root / "backup-phase-03-results"

            if p02_results_live.exists():
                shutil.copytree(p02_results_live, p02_backup)
            if p02_handover_live.exists():
                shutil.copytree(p02_handover_live, p02_handover_backup)
            if p03_results_live.exists():
                shutil.copytree(p03_results_live, p03_backup)

            if not (SCRIPTS_PHASE01_DIR / "node_modules").exists():
                run_step("bootstrap_phase01_script_deps", ["npm", "ci", "--prefer-offline", "--no-audit", "--no-fund"], SCRIPTS_PHASE01_DIR)

            try:
                # Phase 01 frozen spec & language regression (isolated temp output so tracked Phase 01 files stay clean)
                steps.append(
                    run_step(
                        "history_phase01_language_spec_regression",
                        [
                            sys.executable,
                            "-X",
                            "utf8",
                            "verify_all.py",
                            "--results-dir",
                            str(p01_tmp / "results"),
                            "--intermediate-dir",
                            str(p01_tmp / "intermediate"),
                            "--no-e2e-recursion",
                        ],
                        SCRIPTS_PHASE01_DIR,
                    )
                )

                # Phase 02 incremental compiler package + differential/manifest/patch/sourcemap/resource/validator regression
                steps.append(run_step("history_phase02_compiler_typecheck", ["npm", "run", "typecheck"], COMPILER_PKG_DIR))
                steps.append(run_step("history_phase02_compiler_unit_tests", ["npm", "test"], COMPILER_PKG_DIR))
                steps.append(
                    run_step(
                        "history_phase02_differential_and_manifest_replay",
                        ["node", "src/run_differential_and_conformance.mjs", "--mode=all"],
                        SCRIPTS_PHASE02_DIR,
                    )
                )
                steps.append(
                    run_step(
                        "history_phase02_streaming_demos_and_handover_samples",
                        ["node", "src/run_streaming_demos.mjs"],
                        SCRIPTS_PHASE02_DIR,
                    )
                )
                steps.append(
                    run_step(
                        "history_phase02_sourcemap_resource_abi_serialization",
                        ["node", "src/run_r2_review_verification.mjs"],
                        SCRIPTS_PHASE02_DIR,
                    )
                )
                steps.append(
                    run_step(
                        "history_phase02_report_validator_and_linux_gate_checks",
                        ["node", "src/run_r4_review_verification.mjs", "--mode=validator-only"],
                        SCRIPTS_PHASE02_DIR,
                    )
                )
                steps.append(
                    run_step(
                        "history_phase02_r5_runner_and_validator_isolation",
                        ["node", "src/run_r5_runner_and_validator_tests.mjs"],
                        SCRIPTS_PHASE02_DIR,
                    )
                )

                # Phase 03 runtime full regression (mandatory since Section 5 surgically touched runtimeSessionEngine.ts & quickjsAbiBootstrap.ts)
                # Note: `npm test` in packages/intelligent-ui-runtime executes all 8 suites including all 50 mutants (20 base + 15 R1 + 15 R2).
                steps.append(run_step("history_phase03_runtime_typecheck", ["npm", "run", "typecheck"], RUNTIME_PKG_DIR))
                steps.append(
                    run_step(
                        "history_phase03_runtime_unit_security_all_50_mutants",
                        ["npm", "test"],
                        RUNTIME_PKG_DIR,
                    )
                )
                steps.append(
                    run_step(
                        "history_phase03_playwright_chromium_acceptance",
                        ["node", "src/run_playwright_browser_acceptance.mjs"],
                        SCRIPTS_PHASE03_DIR,
                    )
                )
                steps.append(
                    run_step(
                        "history_phase03_r1_closure_and_lifecycle",
                        ["node", "src/run_r1_closure_and_lifecycle_suite.mjs"],
                        SCRIPTS_PHASE03_DIR,
                    )
                )
                steps.append(
                    run_step(
                        "history_phase03_r2_capture_and_recovery",
                        ["node", "src/run_r2_capture_and_recovery_suite.mjs"],
                        SCRIPTS_PHASE03_DIR,
                    )
                )
                steps.append(
                    run_step(
                        "history_phase03_performance_and_rollback_report_gate",
                        ["node", "src/run_browser_performance_benchmark.mjs"],
                        SCRIPTS_PHASE03_DIR,
                    )
                )

                # Formal mall frontend unit tests (verifies Gate M & Gate O zero regression on production Guide.vue)
                if (FRONTEND_DIR / "node_modules").exists():
                    steps.append(run_step("formal_mall_frontend_unit_tests", ["npm", "test"], FRONTEND_DIR))
            finally:
                if p02_backup.exists():
                    if p02_results_live.exists():
                        shutil.rmtree(p02_results_live)
                    shutil.copytree(p02_backup, p02_results_live)
                if p02_handover_backup.exists():
                    if p02_handover_live.exists():
                        shutil.rmtree(p02_handover_live)
                    shutil.copytree(p02_handover_backup, p02_handover_live)
                if p03_backup.exists():
                    if p03_results_live.exists():
                        shutil.rmtree(p03_results_live)
                    shutil.copytree(p03_backup, p03_results_live)

    # 7. Decoupled Report & Raw Sample Validator
    if mode in ("all", "validate-reports"):
        steps.append(
            run_step(
                "phase04_decoupled_report_validator",
                ["node", "src/validate_phase04_reports.mjs"],
                SCRIPTS_PHASE04_DIR,
            )
        )

    # 8. Governance Matrix & Repository Release / Markdown Link / DDD Boundary Verifier
    if mode == "all":
        steps.append(
            run_step(
                "capability_matrix_governance_gate",
                [sys.executable, "-X", "utf8", str(SCRIPTS_PHASE00_DIR / "verify_capability_matrix.py")],
                REPO_ROOT,
            )
        )

        out_path = results_dir / "phase04_validation_report.json"
        out_path.write_text(
            json.dumps(
                {"status": "RUNNING_RELEASE_GATE", "mode": mode, "completedSteps": len(steps)},
                ensure_ascii=False,
                indent=2,
            )
            + "\n",
            encoding="utf-8",
        )

        steps.append(
            run_step(
                "repo_verify_release_gate",
                [sys.executable, "-X", "utf8", str(REPO_ROOT / "scripts" / "verify-release.py")],
                REPO_ROOT,
            )
        )

    failed_steps = [s for s in steps if not s["passed"]]
    all_passed = len(failed_steps) == 0

    summary = {
        "generatedAt": dt.datetime.now(dt.timezone.utc).isoformat(),
        "phase": "Phase 04 — Custom Reconciler, Platform-Neutral UI Patch Protocol & Streaming Interaction State Preservation",
        "mode": mode,
        "baselinePhase03Sha": "8776c8a3bec64c4ed232c452892ac7507ae22fa9",
        "capabilityIds": [
            "IUI-ARCH-006 (PARTIAL — hierarchical node identity, cross-parent isolation, and Vue 3 streaming-to-persisted zero-remount coordinator implemented & verified; formal Guide.vue production flag cutover scheduled for Phase 06)",
            "IUI-ARCH-007 (IMPLEMENTED — O(1) Map<ScopedNodeId, NodeEntry> index & two-ended O(k log k) LIS minimal-move Custom Reconciler verified across 5,913 exhaustive permutations, 12,250 differential steps, 30 mutants, and 5-round 32..10,000-node benchmarks)",
            "IUI-ARCH-012 (PARTIAL — platform-neutral iui-ui-patch/1.0 protocol, validator, atomic ReferencePatchConsumer, and offline JSONL replayer frozen; Phase 05 29-component Vue 3 design system & Phase 11 cross-platform stress pending)",
        ],
        "verificationTier": "coded / build / unit / integration / e2e (real Playwright Chromium + Vue 3.5.45 + Dedicated Web Worker + QuickJS-NG 0.12.1 WASM)",
        "allPassed": all_passed,
        "totalSteps": len(steps),
        "passedSteps": len(steps) - len(failed_steps),
        "failedSteps": len(failed_steps),
        "failedStepNames": [s["name"] for s in failed_steps],
        "steps": steps,
    }

    report_name = (
        "phase04_validation_report.json"
        if mode == "all"
        else f"phase04_validation_report_{mode}.json"
    )
    out_path = results_dir / report_name
    out_path.write_text(json.dumps(summary, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    print(
        json.dumps(
            {
                "mode": mode,
                "allPassed": all_passed,
                "totalSteps": len(steps),
                "passedSteps": len(steps) - len(failed_steps),
                "failedStepNames": [s["name"] for s in failed_steps],
                "reportPath": str(out_path.relative_to(REPO_ROOT).as_posix()),
            },
            ensure_ascii=False,
            indent=2,
        )
    )
    return 0 if all_passed else 1


if __name__ == "__main__":
    sys.exit(main())

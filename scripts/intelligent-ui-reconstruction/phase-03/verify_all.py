#!/usr/bin/env python3
"""One-command offline verification & real-browser acceptance entrypoint for Phase 03
(Isolated QuickJS-NG WASM Client Runtime).

Executes with ZERO external paid API calls, ZERO MySQL, ZERO Java service, ZERO formal mall mutation:
1. `@campus-shopping/intelligent-ui-compiler` strict `npm run typecheck` + `npm test` (27/27 tests).
2. `@campus-shopping/intelligent-ui-runtime` strict `npm run typecheck` + `npm test`
   (8 Phase 02 handover samples + 19B streaming parity, 20 generality tests, 1,000-step seeded PRNG
   differential, 50-cycle zero-leak + OS Worker watchdog recovery, 16/16 security & fault injection,
   and 20/20 anti-cheat mutation scorer).
3. Real Playwright + Chromium browser acceptance (`C01`, `C02`, `C03`, `C04`, `H03`, `F04` +
   mid-stream slider edit across >100 trailing patches + desktop/mobile 0px horizontal overflow +
   before/after screenshots).
4. Decoupled real Chromium + Dedicated Web Worker + QuickJS-NG WASM performance & 100-cycle
   memory/handle lifecycle benchmark (`< 15 ms` normal rollback gate + raw JSON & CSV preservation).
5. Phase 00 13-phase governance & 16-capability matrix verifier (`verify_capability_matrix.py`).
6. Repository release, Markdown link & code-fence verifier (`scripts/verify-release.py`).
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import subprocess
import sys
from pathlib import Path
from typing import Any

SCRIPTS_PHASE03_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPTS_PHASE03_DIR.parents[2]
COMPILER_PKG_DIR = REPO_ROOT / "packages" / "intelligent-ui-compiler"
RUNTIME_PKG_DIR = REPO_ROOT / "packages" / "intelligent-ui-runtime"
SCRIPTS_PHASE00_DIR = REPO_ROOT / "scripts" / "intelligent-ui-reconstruction" / "phase-00"
DEFAULT_RESULTS_DIR = SCRIPTS_PHASE03_DIR / "results"


def sanitize_text(raw: str) -> str:
    text = raw.replace(str(REPO_ROOT), "<REPO_ROOT>").replace(REPO_ROOT.as_posix(), "<REPO_ROOT>")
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
    parser = argparse.ArgumentParser(description="Phase 03 One-Command Full Verification Suite")
    parser.add_argument("--results-dir", type=Path, default=DEFAULT_RESULTS_DIR)
    args = parser.parse_args()

    results_dir: Path = args.results_dir.resolve()
    results_dir.mkdir(parents=True, exist_ok=True)

    steps: list[dict[str, Any]] = []

    # 1. Phase 02 Compiler package typecheck + unit tests
    steps.append(run_step("compiler_pkg_typecheck", ["npm", "run", "typecheck"], COMPILER_PKG_DIR))
    steps.append(run_step("compiler_pkg_unit_tests", ["npm", "test"], COMPILER_PKG_DIR))

    # 2. Phase 03 Runtime package typecheck + build + full Node unit/security/mutation gates
    steps.append(run_step("runtime_pkg_typecheck", ["npm", "run", "typecheck"], RUNTIME_PKG_DIR))
    steps.append(run_step("runtime_pkg_unit_security_mutation_tests", ["npm", "test"], RUNTIME_PKG_DIR))

    # 3. Real Playwright + Chromium End-to-End Browser Behavioral Acceptance
    steps.append(
        run_step(
            "phase03_playwright_chromium_browser_acceptance",
            ["node", "src/run_playwright_browser_acceptance.mjs"],
            SCRIPTS_PHASE03_DIR,
        )
    )

    # 3b. Phase 03 R1 Closure & Lifecycle Suite (P1-01 20 tests + P1-02 20 tests + Chromium 3x Worker restart + real pointer Slider drag)
    steps.append(
        run_step(
            "phase03_r1_closure_and_lifecycle_e2e_suite",
            ["node", "src/run_r1_closure_and_lifecycle_suite.mjs"],
            SCRIPTS_PHASE03_DIR,
        )
    )

    # 3c. Phase 03 R1 Anti-Cheat Mutation Suite (15/15 R1 behavioral & validator mutants killed)
    steps.append(
        run_step(
            "phase03_r1_anti_cheat_mutation_suite",
            ["node", "src/run_r1_mutation_suite.mjs"],
            SCRIPTS_PHASE03_DIR,
        )
    )

    # 3d. Phase 03 R2 Captured-Binding, Chromium Worker Behavioral Recovery & 1,000-Step Fault-Interleaved Suite
    steps.append(
        run_step(
            "phase03_r2_capture_and_behavioral_recovery_suite",
            ["node", "src/run_r2_capture_and_recovery_suite.mjs"],
            SCRIPTS_PHASE03_DIR,
        )
    )

    # 3e. Phase 03 R2 Anti-Cheat Mutation Suite (15/15 R2 captured-param & behavioral recovery mutants killed; 50/50 total)
    steps.append(
        run_step(
            "phase03_r2_anti_cheat_mutation_suite",
            ["node", "src/run_r2_mutation_suite.mjs"],
            SCRIPTS_PHASE03_DIR,
        )
    )

    # 4. Decoupled Real Chromium + Dedicated Worker + QuickJS-NG WASM Performance Benchmark
    steps.append(
        run_step(
            "phase03_chromium_worker_quickjs_performance_benchmark",
            ["node", "src/run_browser_performance_benchmark.mjs"],
            SCRIPTS_PHASE03_DIR,
        )
    )

    # 5. Phase 00 13-phase governance & 16-capability matrix consistency gate
    steps.append(
        run_step(
            "capability_matrix_governance_gate",
            [sys.executable, "-X", "utf8", str(SCRIPTS_PHASE00_DIR / "verify_capability_matrix.py")],
            REPO_ROOT,
        )
    )

    out_path = results_dir / "phase03_validation_report.json"
    out_path.write_text(
        json.dumps({"status": "RUNNING_RELEASE_GATE", "completedSteps": len(steps)}, ensure_ascii=False, indent=2)
        + "\n",
        encoding="utf-8",
    )

    # 6. Repository release, DDD boundary, relative Markdown link & balanced code-fence gate
    steps.append(
        run_step(
            "repo_verify_release_gate",
            [sys.executable, "-X", "utf8", str(REPO_ROOT / "scripts" / "verify-release.py")],
            REPO_ROOT,
        )
    )

    failed_steps = [s for s in steps if not s["passed"]]
    all_passed = len(failed_steps) == 0

    summary_report = {
        "generatedAt": dt.datetime.now(dt.timezone.utc).isoformat(),
        "phase": "Phase 03 — Isolated JavaScript Runtime (QuickJS-NG WASM)",
        "capabilityIds": [
            "IUI-ARCH-005 (IMPLEMENTED)",
            "IUI-ARCH-002 (PARTIAL — runtime execution verified; Phase 07 live LLM eval pending)",
            "IUI-ARCH-014 (PARTIAL — F04 checkpoint rollback & watchdog recovery implemented)",
        ],
        "verificationTier": "coded / build / unit / integration / e2e (Playwright Chromium + Dedicated Web Worker + QuickJS-NG 0.12.1 WASM)",
        "allPassed": all_passed,
        "totalSteps": len(steps),
        "passedSteps": len(steps) - len(failed_steps),
        "failedSteps": len(failed_steps),
        "failedStepNames": [s["name"] for s in failed_steps],
        "steps": steps,
    }
    out_path.write_text(json.dumps(summary_report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    print(
        json.dumps(
            {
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
    raise SystemExit(main())

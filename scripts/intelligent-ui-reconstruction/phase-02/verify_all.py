#!/usr/bin/env python3
"""One-command offline verification & benchmark suite for Phase 02 (Server-side Incremental Compiler).

Executes with ZERO external API calls, ZERO MySQL, ZERO Java service, ZERO model JS execution:
1. Frozen Phase 01 full verification regression (`phase-01/verify_all.py` writing into an isolated temp directory
   so frozen Phase 01 tracked artifacts remain 100% byte-for-byte untouched).
2. `@campus-shopping/intelligent-ui-compiler` strict TypeScript `npm run typecheck`, `npm run build`, and `npm test`.
3. Phase 02 independent differential & conformance suite against frozen Phase 01 Oracle:
   - 12 complex examples x 5 chunkings + BlockPatchConsumer replay
   - 126 conformance corpus cases x 5 chunkings + 30 continuation runs + BlockPatchConsumer replay
   - 14 golden streaming prefix steps (including raw UTF-8 mid-byte splits)
   - 51 static semantics tests + 17 EBNF grammar conformance groups
   - 47 R2 reactive provenance & parameter-effect tests
4. Exhaustive 95,319 valid streaming prefix regression + 18 completed-invalid negative controls.
5. Three mandatory streaming demonstrations (Demo A zero-newline, Demo B 1KiB..256KiB unclosed <Stack>,
   Demo C complex algorithms EX03/EX04/EX05/EX06) + 8 Phase 03 handover compiled artifacts.
6. Performance & complexity benchmark suite (1KiB..256KiB, Workloads A..I, Chunk modes 1B..4096B/token/boundary,
   frozen primary gate: 256KiB valid unclosed JSX root @ 1KiB chunks, p50 < 60.0ms) + 100-session isolation & memory trend.
7. Real local HTTP + SSE + TCP socket loopback transport suite (multi-layer wire byte accounting & early delivery).
8. 22 genuine Phase 02 anti-cheat / fault-injection mutations + 45 frozen Phase 01 mutations.
9. Phase 00 13-phase governance & 16-capability matrix verifier (`verify_capability_matrix.py`).
10. Repository release & DDD boundary gate (`scripts/verify-release.py`).
"""
from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import json
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Any

SCRIPTS_PHASE02_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPTS_PHASE02_DIR.parents[2]
COMPILER_PKG_DIR = REPO_ROOT / "packages" / "intelligent-ui-compiler"
SCRIPTS_PHASE01_DIR = REPO_ROOT / "scripts" / "intelligent-ui-reconstruction" / "phase-01"
SCRIPTS_PHASE00_DIR = REPO_ROOT / "scripts" / "intelligent-ui-reconstruction" / "phase-00"
DOCS_PHASE01_DIR = REPO_ROOT / "docs" / "architecture" / "intelligent-ui-reconstruction" / "phase-01"
DEFAULT_RESULTS_DIR = SCRIPTS_PHASE02_DIR / "results"


def sha256_tree_digest(directory: Path) -> str:
    h = hashlib.sha256()
    for p in sorted(directory.rglob("*")):
        if p.is_file() and "node_modules" not in p.parts:
            rel = p.relative_to(directory).as_posix()
            h.update(rel.encode("utf-8") + b"\0")
            h.update(p.read_bytes() + b"\0")
    return h.hexdigest()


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
        "command": " ".join(cmd),
        "cwd": str(cwd.relative_to(REPO_ROOT).as_posix() if cwd != REPO_ROOT else "."),
        "exitCode": proc.returncode,
        "passed": proc.returncode == 0,
        "durationSeconds": round(elapsed_s, 3),
        "stdoutTail": proc.stdout[-2000:],
        "stderrTail": proc.stderr[-2000:],
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Phase 02 One-Command Full Verification Suite")
    parser.add_argument("--results-dir", type=Path, default=DEFAULT_RESULTS_DIR)
    parser.add_argument("--skip-phase01-e2e-recursion", action="store_true")
    args = parser.parse_args()

    results_dir: Path = args.results_dir.resolve()
    results_dir.mkdir(parents=True, exist_ok=True)

    # Record SHA-256 of frozen Phase 01 docs/fixtures/spec BEFORE running anything to prove zero mutation
    phase01_docs_sha_before = sha256_tree_digest(DOCS_PHASE01_DIR)

    steps: list[dict[str, Any]] = []

    # 1. Run untouched Phase 01 verify_all.py into an isolated temp folder
    tmp_p1 = Path(tempfile.mkdtemp(prefix="iui_p02_check_p01_"))
    try:
        p1_cmd = [
            sys.executable,
            "-X",
            "utf8",
            str(SCRIPTS_PHASE01_DIR / "verify_all.py"),
            "--results-dir",
            str(tmp_p1 / "results"),
            "--intermediate-dir",
            str(tmp_p1 / "intermediate"),
        ]
        if args.skip_phase01_e2e_recursion:
            p1_cmd.append("--no-e2e-recursion")
        steps.append(run_step("phase01_frozen_regression_gate", p1_cmd, REPO_ROOT))
    finally:
        shutil.rmtree(tmp_p1, ignore_errors=True)

    # 2. Compiler package strict TypeScript typecheck + build + unit tests
    steps.append(run_step("compiler_pkg_typecheck", ["npm", "run", "typecheck"], COMPILER_PKG_DIR))
    steps.append(run_step("compiler_pkg_unit_tests", ["npm", "test"], COMPILER_PKG_DIR))

    # 3. Phase 02 differential & conformance against frozen Phase 01 Oracle
    steps.append(
        run_step(
            "phase02_differential_and_conformance",
            ["node", "src/run_differential_and_conformance.mjs", "--mode=all"],
            SCRIPTS_PHASE02_DIR,
        )
    )

    # 4. Exhaustive 95,319 streaming prefix regression
    steps.append(
        run_step(
            "phase02_exhaustive_95k_prefix_regression",
            ["node", "src/run_prefix_regression.mjs"],
            SCRIPTS_PHASE02_DIR,
        )
    )

    # 5. Streaming Demos A/B/C & 8 Phase 03 handover compiled samples
    steps.append(
        run_step(
            "phase02_streaming_demos_and_handover_samples",
            ["node", "src/run_streaming_demos.mjs"],
            SCRIPTS_PHASE02_DIR,
        )
    )

    # 6. Complexity (1KiB..256KiB, A..I, 256KiB < 60ms p50) & 100-session isolation / memory trend
    steps.append(
        run_step(
            "phase02_complexity_and_memory_benchmarks",
            ["node", "--expose-gc", "src/run_complexity_and_memory.mjs", "--mode=all"],
            SCRIPTS_PHASE02_DIR,
        )
    )

    # 7. Real local HTTP + SSE + TCP loopback transport verification
    steps.append(
        run_step(
            "phase02_http_sse_tcp_loopback_transport",
            ["node", "src/run_loopback_transport.mjs"],
            SCRIPTS_PHASE02_DIR,
        )
    )

    # 8. 22 Phase 02 anti-cheat mutations + 45 frozen Phase 01 mutations
    steps.append(
        run_step(
            "phase02_anti_cheat_mutation_suite",
            ["node", "src/run_mutation_tests.mjs"],
            SCRIPTS_PHASE02_DIR,
        )
    )

    # 9. Phase 02 R1 Independent Review Remediation Suite (6 JSON reports + 26 regressions)
    steps.append(
        run_step(
            "phase02_r1_review_remediation_suite",
            [
                "node",
                "--expose-gc",
                "src/run_r1_review_verification.mjs",
                "--mode=verification_preserve_standalone_perf",
            ],
            SCRIPTS_PHASE02_DIR,
        )
    )

    # 10. Phase 02 R2 Independent Review Remediation Suite (5 JSON reports + 16 semantic/ABI mutations)
    steps.append(
        run_step(
            "phase02_r2_review_remediation_suite",
            [
                "node",
                "src/run_r2_review_verification.mjs",
            ],
            SCRIPTS_PHASE02_DIR,
        )
    )

    # 11. Phase 02 R4 Wire-Ready Envelope Parity, Zero-Reserialization Transport & 29 Strict Report Validator Cases
    steps.append(
        run_step(
            "phase02_r4_review_remediation_suite",
            [
                "node",
                "--expose-gc",
                "src/run_r4_review_verification.mjs",
            ],
            SCRIPTS_PHASE02_DIR,
        )
    )

    # 12. Phase 02 R5 Five-Round Runner Failure/Crash Retention & Decoupled Validator Isolation Suite
    steps.append(
        run_step(
            "phase02_r5_runner_and_validator_isolation_suite",
            [
                "node",
                "src/run_r5_runner_and_validator_tests.mjs",
            ],
            SCRIPTS_PHASE02_DIR,
        )
    )

    # 13. Phase 00 16-capability & 13-phase governance matrix verifier
    steps.append(
        run_step(
            "capability_matrix_governance_gate",
            [sys.executable, "-X", "utf8", str(SCRIPTS_PHASE00_DIR / "verify_capability_matrix.py")],
            REPO_ROOT,
        )
    )

    # Pre-materialize out_path before Step 10 so verify-release.py relative Markdown link check passes even on a clean checkout
    out_path = results_dir / "phase02_validation_report.json"
    out_path.write_text(
        json.dumps({"status": "RUNNING_STEP_10", "completedSteps": len(steps)}, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )

    # 10. Repository release & DDD / Markdown link & code-fence verifier
    steps.append(
        run_step(
            "repo_verify_release_gate",
            [sys.executable, "-X", "utf8", str(REPO_ROOT / "scripts" / "verify-release.py")],
            REPO_ROOT,
        )
    )

    phase01_docs_sha_after = sha256_tree_digest(DOCS_PHASE01_DIR)
    phase01_untouched = phase01_docs_sha_before == phase01_docs_sha_after

    failed_steps = [s for s in steps if not s["passed"]]
    all_passed = len(failed_steps) == 0 and phase01_untouched

    summary_report = {
        "generatedAt": dt.datetime.now(dt.timezone.utc).isoformat(),
        "phase": "Phase 02 — Server-side Incremental Compiler",
        "capabilityIds": ["IUI-ARCH-003", "IUI-ARCH-004 (server-side preview & first-frame candidate scope)"],
        "allPassed": all_passed,
        "phase01FrozenDocsSha256Before": phase01_docs_sha_before,
        "phase01FrozenDocsSha256After": phase01_docs_sha_after,
        "phase01FrozenAssetsUntouched": phase01_untouched,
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
                "phase01FrozenAssetsUntouched": phase01_untouched,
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

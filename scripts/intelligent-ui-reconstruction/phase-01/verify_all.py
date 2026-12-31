#!/usr/bin/env python3
"""One-command offline verification suite for Phase 01 (IUI Language Specification v1.0).

Executes with ZERO external API calls, ZERO MySQL, ZERO Java service, ZERO model JS execution:
1. Node.js offline reference recognizer, Ajv Draft 2020-12 schema checks, 12 examples x 5 chunkings,
   3 golden streaming prefix progressions, and 126 corpus cases x 5 chunkings.
2. Python independent cross-language Draft 2020-12 schema, EBNF reachability, UTF-8 byte-span,
   deduplication, 34-tag coverage, and lexical cross-check verifier.
3. 22 anti-self-verification mutation tests (Section 18 #1-#20 + 2 extras).
4. Phase 00 13-phase governance & 16-capability matrix verifier.
5. Writes consolidated machine-readable report to results/phase01_validation_report.json.
"""
from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

SCRIPTS_PHASE01_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPTS_PHASE01_DIR.parents[2]
RESULTS_DIR = SCRIPTS_PHASE01_DIR / "results"


def run_step(name: str, cmd: list[str], cwd: Path) -> dict:
    proc = subprocess.run(
        cmd,
        cwd=str(cwd),
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    return {
        "name": name,
        "exitCode": proc.returncode,
        "passed": proc.returncode == 0,
        "stdoutTail": proc.stdout[-1500:],
        "stderrTail": proc.stderr[-1500:],
    }


def main() -> int:
    steps = [
        run_step(
            "node_reference_validator",
            ["node", "src/run_node_validator.mjs"],
            SCRIPTS_PHASE01_DIR,
        ),
        run_step(
            "python_cross_language_verifier",
            [sys.executable, "-X", "utf8", "verify_cross_language.py"],
            SCRIPTS_PHASE01_DIR,
        ),
        run_step(
            "mutation_test_suite_22",
            ["node", "src/run_mutation_tests.mjs"],
            SCRIPTS_PHASE01_DIR,
        ),
        run_step(
            "capability_matrix_13phase_gate",
            [
                sys.executable,
                "-X",
                "utf8",
                str(REPO_ROOT / "scripts" / "intelligent-ui-reconstruction" / "phase-00" / "verify_capability_matrix.py"),
            ],
            REPO_ROOT,
        ),
    ]

    node_rep = json.loads((RESULTS_DIR / "node_validation_report.json").read_text(encoding="utf-8")) if (RESULTS_DIR / "node_validation_report.json").exists() else {}
    py_rep = json.loads((RESULTS_DIR / "python_cross_language_report.json").read_text(encoding="utf-8")) if (RESULTS_DIR / "python_cross_language_report.json").exists() else {}
    mut_rep = json.loads((RESULTS_DIR / "mutation_test_report.json").read_text(encoding="utf-8")) if (RESULTS_DIR / "mutation_test_report.json").exists() else {}

    all_passed = all(s["passed"] for s in steps) and bool(node_rep.get("allPassed")) and bool(py_rep.get("allPassed")) and bool(mut_rep.get("allKilled"))

    consolidated = {
        "specVersion": "1.0.0",
        "phase": "Phase 01 — Markdown + JSX + JavaScript Mixed Response Language Specification",
        "offlineOnly": True,
        "executesModelJs": False,
        "allPassed": all_passed,
        "steps": [{k: v for k, v in s.items() if k in ("name", "exitCode", "passed")} for s in steps],
        "summary": {
            "examplesPassed": f"{node_rep.get('examplesValidation', {}).get('passed', 0)}/{node_rep.get('examplesValidation', {}).get('total', 0)}",
            "exampleChunkVariantsChecked": node_rep.get("examplesValidation", {}).get("chunkVariantsChecked", 0),
            "goldenPrefixStepsPassed": f"{node_rep.get('goldenPrefixesValidation', {}).get('passedSteps', 0)}/{node_rep.get('goldenPrefixesValidation', {}).get('totalSteps', 0)}",
            "corpusValidComplete": node_rep.get("corpusValidation", {}).get("validComplete", 0),
            "corpusInvalidComplete": node_rep.get("corpusValidation", {}).get("invalidComplete", 0),
            "corpusStreamingPrefix": node_rep.get("corpusValidation", {}).get("streamingPrefix", 0),
            "corpusPassedBaseCases": f"{node_rep.get('corpusValidation', {}).get('passedBaseCases', 0)}/{node_rep.get('corpusValidation', {}).get('totalBaseCases', 0)}",
            "corpusChunkVariantsChecked": node_rep.get("corpusValidation", {}).get("chunkVariantsChecked", 0),
            "chunkInvarianceFailures": node_rep.get("corpusValidation", {}).get("chunkInvarianceFailures", -1),
            "pythonIndependentAstsValidated": py_rep.get("independentAstChecks", {}).get("totalAstsValidatedByPython", 0),
            "pythonCoverageTags": f"{py_rep.get('coverage', {}).get('coveredMandatoryTagCount', 0)}/{py_rep.get('coverage', {}).get('mandatoryTagCount', 0)}",
            "pythonDeduplicationStructuralDups": py_rep.get("deduplication", {}).get("structuralDuplicates", -1),
            "ebnfProductions": py_rep.get("ebnfVerification", {}).get("productionCount", 0),
            "ebnfValid": py_rep.get("ebnfVerification", {}).get("valid", False),
            "mutationTestsKilled": f"{mut_rep.get('killedCount', 0)}/{mut_rep.get('totalMutations', 0)}",
        },
        "failedStepDetails": [s for s in steps if not s["passed"]],
    }

    (RESULTS_DIR / "phase01_validation_report.json").write_text(
        json.dumps(consolidated, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    print(json.dumps(consolidated, ensure_ascii=False, indent=2))
    return 0 if all_passed else 1


if __name__ == "__main__":
    sys.exit(main())

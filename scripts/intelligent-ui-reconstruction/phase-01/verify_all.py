#!/usr/bin/env python3
"""One-command offline verification suite for Phase 01 R2 (IUI Language Specification v1.0).

Executes with ZERO external API calls, ZERO MySQL, ZERO Java service, ZERO model JS execution:
1. Node.js offline reference recognizer, Ajv Draft 2020-12 schema checks, 12 examples x 5 chunkings,
   3 golden streaming prefix progressions (14 steps), 126 corpus cases x 5 chunkings + 30 stitched
   [prefix, continuation] runs, independent recovery mode derivation, bidirectional node-region-aware
   boolean assertions, and 100% assertion field coverage audit (unconsumedNormativeCount === 0).
2. Exhaustive valid streaming prefix suite (95,319 real prefixes across JS UTF-16, Unicode code points,
   and raw UTF-8 byte boundaries + 18 completed-invalid negative controls).
3. Static semantics & EBNF grammar conformance suite (P01-02 indirect side-effects, P01-04 registry-driven
   component static typing, P01-05 builtin arity / const immutability / 5-context purity, 17-row EBNF matrix).
4. R2 Reactive provenance & parameter-sensitive side-effect suite (47 cases across all 26 scenarios).
5. Python independent cross-language Draft 2020-12 schema, EBNF reachability, UTF-8 byte-span,
   independent continuation + recovery mode + bidirectional boolean checks, deduplication, and 34-tag coverage verifier.
6. 45 anti-self-verification mutation tests (22 original + 16 R1 + 7 R2 semantic & boolean mutations).
7. Genuine End-to-End verify_all.py Mutation Proof on isolated temporary copies of conformance-corpus.json:
   - Mutating IUI-C097.continuation -> "WRONG" MUST cause full verify_all.py to exit non-zero (1).
   - Mutating IUI-C001.expectedRecovery.mode -> "whole_document_reject" MUST cause full verify_all.py to exit non-zero (1).
   - Flipping IUI-C126.intermediateExpectation.jsExecutionForbidden -> false MUST cause full verify_all.py to exit non-zero (1).
   - Golden fixtures are verified byte-identical via SHA-256 before & after; temp copies are always removed.
8. Phase 00 13-phase governance & 16-capability matrix verifier.
9. Writes consolidated machine-readable report to results/phase01_validation_report.json.
"""
from __future__ import annotations

import argparse
import concurrent.futures
import copy
import datetime as dt
import hashlib
import json
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Any

SCRIPTS_PHASE01_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPTS_PHASE01_DIR.parents[2]
DOCS_PHASE01_DIR = REPO_ROOT / "docs" / "architecture" / "intelligent-ui-reconstruction" / "phase-01"
GOLDEN_CORPUS_PATH = DOCS_PHASE01_DIR / "fixtures" / "conformance-corpus.json"
DEFAULT_RESULTS_DIR = SCRIPTS_PHASE01_DIR / "results"
DEFAULT_INTERMEDIATE_DIR = REPO_ROOT / "var" / "verify" / "phase-01"


def sha256_file(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def run_step(name: str, cmd: list[str], cwd: Path) -> dict[str, Any]:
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


def run_e2e_verify_all_mutation_proofs() -> dict[str, Any]:
    """Runs the REAL verify_all.py script end-to-end on two isolated temporary corpus mutations.

    Proves without any special-casing that tampering either `IUI-C097.continuation` or
    `IUI-C001.expectedRecovery.mode` causes full `verify_all.py` to return a non-zero exit code,
    while leaving the formal golden fixture byte-for-byte untouched.
    """
    golden_sha_before = sha256_file(GOLDEN_CORPUS_PATH)
    original_corpus = json.loads(GOLDEN_CORPUS_PATH.read_text(encoding="utf-8"))

    mutations_spec = [
        {
            "id": "E2E-MUT-CONTINUATION",
            "targetCaseId": "IUI-C097",
            "field": "continuation",
            "mutation": 'Replace IUI-C097.continuation with "WRONG" in isolated temp corpus and run full verify_all.py',
            "expectedFailureKeywords": ["continuation", "IUI-C097"],
            "apply": lambda doc: _mutate_case(doc, "IUI-C097", lambda c: c.__setitem__("continuation", "WRONG")),
        },
        {
            "id": "E2E-MUT-RECOVERY",
            "targetCaseId": "IUI-C001",
            "field": "expectedRecovery.mode",
            "mutation": 'Replace IUI-C001.expectedRecovery.mode from "none" to "whole_document_reject" in isolated temp corpus and run full verify_all.py',
            "expectedFailureKeywords": ["expectedRecovery.mode", "IUI-C001"],
            "apply": lambda doc: _mutate_case(
                doc, "IUI-C001", lambda c: c["expectedRecovery"].__setitem__("mode", "whole_document_reject")
            ),
        },
        {
            "id": "E2E-MUT-JS-EXEC-FORBIDDEN",
            "targetCaseId": "IUI-C126",
            "field": "intermediateExpectation.jsExecutionForbidden",
            "mutation": "Flip IUI-C126.intermediateExpectation.jsExecutionForbidden from true to false in isolated temp corpus and run full verify_all.py",
            "expectedFailureKeywords": ["jsExecutionForbidden", "IUI-C126"],
            "apply": lambda doc: _mutate_case(
                doc, "IUI-C126", lambda c: c["intermediateExpectation"].__setitem__("jsExecutionForbidden", False)
            ),
        },
    ]

    tmp_root = Path(tempfile.mkdtemp(prefix="iui_phase01_e2e_mut_"))
    try:
        def execute_one(spec: dict[str, Any]) -> dict[str, Any]:
            case_dir = tmp_root / spec["id"]
            res_dir = case_dir / "results"
            inter_dir = case_dir / "intermediate"
            case_dir.mkdir(parents=True, exist_ok=True)
            mut_doc = copy.deepcopy(original_corpus)
            spec["apply"](mut_doc)
            mut_corpus_path = case_dir / "conformance-corpus.mutated.json"
            mut_corpus_path.write_text(json.dumps(mut_doc, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

            cmd = [
                sys.executable,
                "-X",
                "utf8",
                str(SCRIPTS_PHASE01_DIR / "verify_all.py"),
                "--corpus-path",
                str(mut_corpus_path),
                "--results-dir",
                str(res_dir),
                "--intermediate-dir",
                str(inter_dir),
                "--no-e2e-recursion",
            ]
            proc = subprocess.run(
                cmd,
                cwd=str(REPO_ROOT),
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
            )
            child_report_path = res_dir / "phase01_validation_report.json"
            child_report = json.loads(child_report_path.read_text(encoding="utf-8")) if child_report_path.exists() else {}
            failed_steps = [s["name"] for s in child_report.get("failedStepDetails", [])]
            combined_logs = (proc.stdout or "") + "\n" + (proc.stderr or "")
            # Also inspect child node & python report errors
            node_r = res_dir / "node_validation_report.json"
            py_r = res_dir / "python_cross_language_report.json"
            node_errs = json.dumps(json.loads(node_r.read_text(encoding="utf-8")).get("corpusValidation", {}).get("failures", []), ensure_ascii=False) if node_r.exists() else ""
            py_errs = json.dumps(json.loads(py_r.read_text(encoding="utf-8")).get("errors", []), ensure_ascii=False) if py_r.exists() else ""
            evidence_blob = combined_logs + "\n" + node_errs + "\n" + py_errs

            keywords_hit = all(kw in evidence_blob for kw in spec["expectedFailureKeywords"])
            both_validators_caught = (
                "node_reference_validator" in failed_steps
                and "python_cross_language_verifier" in failed_steps
            )
            killed = proc.returncode != 0 and keywords_hit and both_validators_caught
            return {
                "id": spec["id"],
                "targetCaseId": spec["targetCaseId"],
                "field": spec["field"],
                "mutation": spec["mutation"],
                "verifyAllExitCode": proc.returncode,
                "failedStepsInChildVerifyAll": failed_steps,
                "caughtByNodeValidator": "node_reference_validator" in failed_steps,
                "caughtByPythonVerifier": "python_cross_language_verifier" in failed_steps,
                "expectedKeywordsMatched": keywords_hit,
                "nodeErrorExcerpt": node_errs[:300],
                "pythonErrorExcerpt": py_errs[:300],
                "killed": killed,
            }

        with concurrent.futures.ThreadPoolExecutor(max_workers=3) as pool:
            proof_results = list(pool.map(execute_one, mutations_spec))
    finally:
        shutil.rmtree(tmp_root, ignore_errors=True)

    golden_sha_after = sha256_file(GOLDEN_CORPUS_PATH)
    golden_untouched = golden_sha_before == golden_sha_after
    all_killed = golden_untouched and all(r["killed"] for r in proof_results)
    return {
        "allKilled": all_killed,
        "goldenFixtureSha256Before": golden_sha_before,
        "goldenFixtureSha256After": golden_sha_after,
        "goldenFixtureUntouched": golden_untouched,
        "tempWorkspaceCleaned": not tmp_root.exists(),
        "proofs": proof_results,
    }


def _mutate_case(doc: dict[str, Any], case_id: str, fn: Any) -> None:
    for c in doc["cases"]:
        if c["id"] == case_id:
            fn(c)
            return
    raise ValueError(f"Case {case_id} not found")


def main() -> int:
    parser = argparse.ArgumentParser(description="Phase 01 full offline verification suite")
    parser.add_argument("--corpus-path", type=Path, default=GOLDEN_CORPUS_PATH)
    parser.add_argument("--results-dir", type=Path, default=DEFAULT_RESULTS_DIR)
    parser.add_argument("--intermediate-dir", type=Path, default=DEFAULT_INTERMEDIATE_DIR)
    parser.add_argument("--no-e2e-recursion", action="store_true")
    args = parser.parse_args()

    corpus_path: Path = args.corpus_path.resolve()
    results_dir: Path = args.results_dir.resolve()
    intermediate_dir: Path = args.intermediate_dir.resolve()
    results_dir.mkdir(parents=True, exist_ok=True)
    intermediate_dir.mkdir(parents=True, exist_ok=True)

    # Step 1 must run before Python cross-language verifier (produces canonical_ast_bundle.json)
    step_node = run_step(
        "node_reference_validator",
        [
            "node",
            "src/run_node_validator.mjs",
            "--corpus-path",
            str(corpus_path),
            "--results-dir",
            str(results_dir),
            "--intermediate-dir",
            str(intermediate_dir),
        ],
        SCRIPTS_PHASE01_DIR,
    )

    # Run independent suites concurrently for fast wall-clock execution without skipping any check
    parallel_specs = [
        (
            "exhaustive_valid_prefix_suite",
            [
                "node",
                "src/run_exhaustive_prefix_tests.mjs",
                "--corpus-path",
                str(corpus_path),
                "--results-dir",
                str(results_dir),
            ],
            SCRIPTS_PHASE01_DIR,
        ),
        (
            "static_semantics_and_grammar_suite",
            ["node", "src/run_static_semantics_tests.mjs", "--results-dir", str(results_dir)],
            SCRIPTS_PHASE01_DIR,
        ),
        (
            "reactive_provenance_suite_r2",
            ["node", "src/run_reactive_provenance_tests.mjs", "--results-dir", str(results_dir)],
            SCRIPTS_PHASE01_DIR,
        ),
        (
            "python_cross_language_verifier",
            [
                sys.executable,
                "-X",
                "utf8",
                "verify_cross_language.py",
                "--corpus-path",
                str(corpus_path),
                "--results-dir",
                str(results_dir),
                "--intermediate-dir",
                str(intermediate_dir),
            ],
            SCRIPTS_PHASE01_DIR,
        ),
        (
            "mutation_test_suite_45",
            ["node", "src/run_mutation_tests.mjs", "--results-dir", str(results_dir)],
            SCRIPTS_PHASE01_DIR,
        ),
        (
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

    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
        parallel_steps = list(pool.map(lambda s: run_step(s[0], s[1], s[2]), parallel_specs))

    steps = [step_node, *parallel_steps]

    # Genuine end-to-end verify_all.py mutation proofs (on isolated temp copies, never recursing infinitely)
    e2e_proof: dict[str, Any] | None = None
    if not args.no_e2e_recursion:
        e2e_proof = run_e2e_verify_all_mutation_proofs()
        steps.append(
            {
                "name": "e2e_verify_all_mutation_proof",
                "exitCode": 0 if e2e_proof["allKilled"] else 1,
                "passed": bool(e2e_proof["allKilled"]),
                "stdoutTail": json.dumps(e2e_proof, ensure_ascii=False)[-1500:],
                "stderrTail": "",
            }
        )

    def read_if(p: Path) -> dict[str, Any]:
        return json.loads(p.read_text(encoding="utf-8")) if p.exists() else {}

    node_rep = read_if(results_dir / "node_validation_report.json")
    cov_rep = read_if(results_dir / "assertion-field-coverage-report.json")
    pref_rep = read_if(results_dir / "exhaustive-prefix-report.json")
    sem_rep = read_if(results_dir / "static-semantics-report.json")
    prov_rep = read_if(results_dir / "reactive-provenance-report.json")
    gcm_rep = read_if(results_dir / "grammar-conformance-report.json")
    py_rep = read_if(results_dir / "python_cross_language_report.json")
    mut_rep = read_if(results_dir / "mutation-test-report.json")

    # Embed E2E verify_all.py mutation proof into mutation-test-report.json on normal formal runs
    if e2e_proof is not None and mut_rep:
        mut_rep["endToEndVerifyAllMutationProof"] = e2e_proof
        mut_rep["allKilled"] = bool(mut_rep.get("allKilled")) and bool(e2e_proof["allKilled"])
        for fname in ("mutation-test-report.json", "mutation_test_report.json"):
            (results_dir / fname).write_text(
                json.dumps(mut_rep, ensure_ascii=False, indent=2) + "\n",
                encoding="utf-8",
                newline="\n",
            )

    all_passed = (
        all(s["passed"] for s in steps)
        and bool(node_rep.get("allPassed"))
        and bool(cov_rep.get("allPassed"))
        and bool(pref_rep.get("allPassed"))
        and bool(sem_rep.get("allPassed"))
        and bool(prov_rep.get("allPassed"))
        and bool(gcm_rep.get("allPassed"))
        and bool(py_rep.get("allPassed"))
        and bool(mut_rep.get("allKilled"))
        and (e2e_proof is None or bool(e2e_proof["allKilled"]))
    )

    consolidated = {
        "specVersion": "1.0.0",
        "r1ReviewBaselineCommit": "bddba1a3bcd0c34c4afe2c546a3bd22afc92c2bb",
        "r2ReviewBaselineCommit": "b398224a4fe4785846a1df3518ed4963e65dff15",
        "reviewBaselineCommit": "b398224a4fe4785846a1df3518ed4963e65dff15",
        "generatedAtUtc": dt.datetime.now(dt.timezone.utc).isoformat(),
        "phase": "Phase 01 — Markdown + JSX + JavaScript Mixed Response Language Specification (R2 Remediated)",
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
            "corpusContinuationStitchedRuns": node_rep.get("corpusValidation", {}).get("continuationStitchedRunsChecked", 0),
            "chunkInvarianceFailures": node_rep.get("corpusValidation", {}).get("chunkInvarianceFailures", -1),
            "assertionNormativeFieldsTotal": cov_rep.get("normativeFieldPaths", 0),
            "assertionUnconsumedNormativeCount": cov_rep.get("unconsumedNormativeCount", -1),
            "exhaustivePrefixesTotalABC": pref_rep.get("sampleCounts", {}).get("totalPrefixesEvaluatedAcrossABC", 0),
            "exhaustiveExamples12PrematureErrorsBeforeAfter": f"{pref_rep.get('beforeAfterComparison', {}).get('examples12JsUtf16', {}).get('beforePrematureErrorPrefixes', 425)} -> {pref_rep.get('beforeAfterComparison', {}).get('examples12JsUtf16', {}).get('afterPrematureErrorPrefixes', -1)}",
            "exhaustiveNegativeControlsPassed": f"{pref_rep.get('streamingCredibilityDimensions', {}).get('G_completedInvalidRejection', {}).get('passedRuns', 0)}/{pref_rep.get('streamingCredibilityDimensions', {}).get('G_completedInvalidRejection', {}).get('totalNegativeControlRuns', 0)}",
            "staticSemanticsPassed": f"{sem_rep.get('sampleCounts', {}).get('passed', 0)}/{sem_rep.get('sampleCounts', {}).get('total', 0)}",
            "reactiveProvenanceR2Passed": f"{prov_rep.get('sampleCounts', {}).get('passed', 0)}/{prov_rep.get('sampleCounts', {}).get('totalCases', 0)} ({prov_rep.get('sampleCounts', {}).get('scenariosCoveredCount', 0)}/26 scenarios)",
            "grammarConformanceMatrixPassed": f"{gcm_rep.get('sampleCounts', {}).get('passedGroups', 0)}/{gcm_rep.get('sampleCounts', {}).get('totalProductionGroups', 0)}",
            "pythonIndependentAstsValidated": py_rep.get("independentAstChecks", {}).get("totalAstsValidatedByPython", 0),
            "pythonIndependentContinuationChecks": py_rep.get("independentAstChecks", {}).get("independentContinuationChecksPassed", 0),
            "pythonIndependentRecoveryModeChecks": py_rep.get("independentAstChecks", {}).get("independentRecoveryModeChecksPassed", 0),
            "pythonCoverageTags": f"{py_rep.get('coverage', {}).get('coveredMandatoryTagCount', 0)}/{py_rep.get('coverage', {}).get('mandatoryTagCount', 0)}",
            "pythonDeduplicationStructuralDups": py_rep.get("deduplication", {}).get("structuralDuplicates", -1),
            "ebnfProductions": py_rep.get("ebnfVerification", {}).get("productionCount", 0),
            "ebnfValid": py_rep.get("ebnfVerification", {}).get("valid", False),
            "mutationTestsKilled": f"{mut_rep.get('killedCount', 0)}/{mut_rep.get('totalMutations', 0)}",
            "e2eVerifyAllMutationProofsPassed": (
                f"{sum(1 for p in e2e_proof['proofs'] if p['killed'])}/{len(e2e_proof['proofs'])}"
                if e2e_proof is not None
                else "SKIPPED_IN_CHILD_RECURSION"
            ),
        },
        "failedStepDetails": [s for s in steps if not s["passed"]],
    }

    (results_dir / "phase01_validation_report.json").write_text(
        json.dumps(consolidated, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
        newline="\n",
    )
    print(json.dumps(consolidated, ensure_ascii=False, indent=2))
    return 0 if all_passed else 1


if __name__ == "__main__":
    sys.exit(main())

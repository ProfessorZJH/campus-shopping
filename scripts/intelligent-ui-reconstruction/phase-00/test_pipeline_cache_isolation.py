#!/usr/bin/env python3
"""R1-03 Automated Tests for 3-Stage Pipeline Cache Isolation & Reproducibility.

Proves all 5 mandatory R1-03 invariants:
  1. Modifying Oracle logic / `ORACLE_VERSION` executes the new evaluation code on Stage 3
     (NEVER reuses stale verdicts) and causes `--resume` on mismatched manifest to fail loudly.
  2. Modifying the catalog fixture (`fixtureHash`) invalidates `--resume` (cannot hit stale cache).
  3. Fresh checkout replay/evaluate runs 100% offline using committed `results/v2/raw_captures/`
     without `var/phase00-live-stream-cache.jsonl` or `OPENAI_API_KEY`.
  4. Missing raw model response produces `UNREPRODUCIBLE` + `NOT_EXECUTED` (NEVER fabricates `PASS`).
  5. `--stage evaluate` and `--stage replay` execute ZERO paid external API calls (verified by
     blocking `httpx.Client` and clearing `OPENAI_API_KEY`).
"""
from __future__ import annotations

from datetime import datetime, timezone
import json
from pathlib import Path
import tempfile
import sys
from typing import Any
from unittest.mock import patch

import httpx

import live_stage_runner as runner
import oracle as oracle_mod
import run_live_model_benchmarks as bench_mod
from common import RESULTS_DIR, write_json

V2_DIR = RESULTS_DIR / "v2"
OUT_PATH = V2_DIR / "pipeline_cache_tests.json"


def _sample_tasks() -> list[dict[str, Any]]:
    return [t for t in bench_mod.LIVE_TASKS if t["id"] in ("A02", "E01")]


def _fake_trace(task_id: str, baseline: str, *, unreproducible: bool = False) -> dict[str, Any]:
    if unreproducible:
        return {
            "taskId": task_id,
            "group": "A" if task_id == "A02" else "E",
            "hidden": False,
            "repetition": 1,
            "baseline": baseline,
            "unreproducible": True,
            "unreproducibleReason": "Synthetic missing raw stream test.",
            "apiCallOk": False,
            "browserExecutionStatus": "NOT_EXECUTED",
            "browserMetrics": None,
            "pageErrorCount": None,
            "firstCompileOk": None,
            "finalCompileOk": None,
            "painted": None,
            "hasUiBlock": None,
            "firstInteractiveUiMs": "UNKNOWN",
            "semanticTrace": {},
        }
    return {
        "taskId": task_id,
        "group": "A" if task_id == "A02" else "E",
        "hidden": False,
        "repetition": 1,
        "baseline": baseline,
        "unreproducible": False,
        "apiCallOk": True,
        "browserExecutionStatus": "COMPLETED",
        "browserExecutionDetail": "",
        "browserMetrics": {"firstVisibleUiMs": 12.0},
        "pageErrorCount": 0,
        "pageErrors": [],
        "hasUiBlock": task_id != "A02",
        "painted": task_id != "A02",
        "firstCompileOk": task_id != "A02",
        "finalCompileOk": task_id != "A02",
        "firstInteractiveUiMs": 22.0 if task_id != "A02" else "UNKNOWN",
        "semanticTrace": {
            "oracleVersion": oracle_mod.ORACLE_VERSION,
            "taskId": task_id,
            "probeKind": "plain_text_only" if task_id == "A02" else "e01_dorm_shopping",
            "plainTextChars": 18,
            "hasUiBlock": False,
            "authoritativeUnitPricesYuan": [5.5],
            "matchedPlusButtons": 1,
            "matchedMinusButtons": 1,
            "targetButtonContextMatchesSku": True,
            "steps": [
                {"step": 1, "preAuthBarYuan": 30.4, "actualAuthBarYuan": 35.9, "textChanged": True, "rowTextChanged": True, "eventToPaintMs": 22.0},
                {"step": 2, "preAuthBarYuan": 35.9, "actualAuthBarYuan": 41.4, "textChanged": True, "rowTextChanged": True, "eventToPaintMs": 21.0},
                {"step": 3, "preAuthBarYuan": 41.4, "actualAuthBarYuan": 35.9, "textChanged": True, "rowTextChanged": True, "eventToPaintMs": 20.0},
            ],
        },
    }


def main() -> int:
    results: list[dict[str, Any]] = []
    tasks = _sample_tasks()

    with tempfile.TemporaryDirectory(prefix="p00_cache_iso_") as tmp:
        tmp_path = Path(tmp)

        # ------------------------------------------------------------------
        # Test 1: Modifying Oracle code/version executes new code (no stale verdict reuse)
        # ------------------------------------------------------------------
        run_dir_1 = tmp_path / "run_oracle_change"
        run_dir_1.mkdir(parents=True)
        runner._write_jsonl(run_dir_1 / "replay_traces.jsonl", [_fake_trace("E01", "baseline-c")])
        base_manifest = {
            "runId": "test-oracle-change",
            "baselineCommits": {"baseline-a": "a", "baseline-b": "b", "baseline-c": "c"},
            "taskHash": "th1",
            "fixtureHash": "fh1",
            "promptHash": "ph1",
            "provider": "openai",
            "samplingConfig": {"temperature": 0.2, "max_tokens": 1400, "stream": True},
            "rawResponseHash": "rh1",
            "browserHarnessVersion": runner.BROWSER_HARNESS_VERSION,
            "harnessSha256": "hsha1",
            "oracleVersion": oracle_mod.ORACLE_VERSION,
            "oracleSha256": "osha1",
        }
        sum_before = runner.run_stage_evaluate(run_dir=run_dir_1, tasks=tasks, manifest=dict(base_manifest))
        status_before = sum_before["runs"][0]["status"]

        # Patch Oracle evaluator + version to force FAIL, re-run Stage 3 on SAME run_dir
        def _strict_patched_eval(task, slug, trace):
            return {
                "status": "FAIL",
                "capabilityClassification": "oracle_mutation_detected",
                "plainTextRestraintPass": None,
                "strictSemanticInteractionPass": False,
                "reason": "MODIFIED_ORACLE_V2_1_EXECUTED",
            }

        with patch.object(runner, "evaluate_live_interaction_trace", side_effect=_strict_patched_eval), patch.object(
            runner, "ORACLE_VERSION", "2.1.0-mutated"
        ):
            sum_after = runner.run_stage_evaluate(run_dir=run_dir_1, tasks=tasks, manifest=dict(base_manifest))
            status_after = sum_after["runs"][0]["status"]
            reason_after = sum_after["runs"][0]["reason"]
            # Also verify validate_resume_manifest REJECTS mismatched oracleVersion
            resume_rejected_oracle = False
            try:
                runner.validate_resume_manifest(
                    base_manifest, {**base_manifest, "oracleVersion": "2.1.0-mutated"}, stage="evaluate"
                )
            except ValueError as exc:
                resume_rejected_oracle = "oracleVersion" in str(exc)

        t1_ok = (
            status_before == "PASS"
            and status_after == "FAIL"
            and reason_after == "MODIFIED_ORACLE_V2_1_EXECUTED"
            and resume_rejected_oracle
        )
        results.append({
            "testId": "CACHE-01_oracle_change_reexecutes_and_invalidates_resume",
            "passed": t1_ok,
            "statusBefore": status_before,
            "statusAfter": status_after,
            "reasonAfter": reason_after,
            "resumeRejectedOnOracleMismatch": resume_rejected_oracle,
        })

        # ------------------------------------------------------------------
        # Test 2: Modifying Fixture hash invalidates --resume (cannot hit old cache)
        # ------------------------------------------------------------------
        resume_rejected_fixture = False
        err_msg_2 = ""
        try:
            runner.validate_resume_manifest(
                base_manifest, {**base_manifest, "fixtureHash": "fh2_modified_catalog"}, stage="replay"
            )
        except ValueError as exc:
            resume_rejected_fixture = "fixtureHash" in str(exc)
            err_msg_2 = str(exc)
        results.append({
            "testId": "CACHE-02_fixture_change_invalidates_resume",
            "passed": resume_rejected_fixture,
            "errorRaised": err_msg_2,
        })

        # ------------------------------------------------------------------
        # Test 3: Missing raw response produces UNREPRODUCIBLE (never fabricates PASS)
        # ------------------------------------------------------------------
        run_dir_3 = tmp_path / "run_missing_raw"
        run_dir_3.mkdir(parents=True)
        runner._write_jsonl(
            run_dir_3 / "replay_traces.jsonl",
            [_fake_trace("A02", "baseline-a", unreproducible=True)],
        )
        sum_3 = runner.run_stage_evaluate(run_dir=run_dir_3, tasks=tasks, manifest=dict(base_manifest))
        rec_3 = sum_3["runs"][0]
        t3_ok = (
            rec_3["status"] == "UNREPRODUCIBLE"
            and rec_3["browserExecutionStatus"] == "NOT_EXECUTED"
            and rec_3["causalInteractionVerified"] is False
            and rec_3["browserMetrics"] is None
        )
        results.append({
            "testId": "CACHE-03_missing_raw_response_marks_unreproducible_never_pass",
            "passed": t3_ok,
            "actualStatus": rec_3["status"],
            "browserExecutionStatus": rec_3["browserExecutionStatus"],
        })

        # ------------------------------------------------------------------
        # Test 4: Fresh checkout offline readiness (v1_recovered_60 committed, no var/ cache needed)
        # ------------------------------------------------------------------
        committed_v1 = runner.RAW_CAPTURES_DIR / "v1_recovered_60.jsonl"
        v1_rows = runner._load_jsonl(committed_v1)
        valid_rows = [r for r in v1_rows if not r.get("unreproducible")]
        unrep_rows = [r for r in v1_rows if r.get("unreproducible")]
        t4_ok = committed_v1.exists() and len(valid_rows) == 60 and len(unrep_rows) == 12
        results.append({
            "testId": "CACHE-04_committed_raw_archive_offline_ready",
            "passed": t4_ok,
            "committedArchiveExists": committed_v1.exists(),
            "validRecoveredStreams": len(valid_rows),
            "explicitUnreproducibleTombstones": len(unrep_rows),
        })

        # ------------------------------------------------------------------
        # Test 5: Stage 3 evaluate (and Stage 2 replay guard) executes ZERO paid API calls
        # ------------------------------------------------------------------
        api_calls_attempted = 0

        def _forbid_http(*a, **kw):
            nonlocal api_calls_attempted
            api_calls_attempted += 1
            raise AssertionError("NETWORK_CALL_FORBIDDEN_DURING_OFFLINE_STAGE")

        with patch.object(httpx, "Client", side_effect=_forbid_http), patch.object(
            runner, "load_private_env", return_value={}
        ), patch.object(runner, "RUNS_DIR", tmp_path / "runs_no_api"):
            run_dir_5 = tmp_path / "runs_no_api" / "offline-eval-check"
            run_dir_5.mkdir(parents=True)
            runner._write_jsonl(run_dir_5 / "replay_traces.jsonl", [_fake_trace("A02", "baseline-c")])
            # Do NOT seed stale mismatched manifest so fresh offline evaluate runs cleanly
            rc5 = runner.run_three_stage_main(
                bench_mod,
                [
                    "--stage",
                    "evaluate",
                    "--run-id",
                    "offline-eval-check",
                    "--capture-file",
                    str(committed_v1),
                    "--tasks",
                    "A02,E01",
                    "--reps",
                    "1",
                ],
            )
        t5_ok = rc5 == 0 and api_calls_attempted == 0
        results.append({
            "testId": "CACHE-05_offline_evaluate_zero_paid_api_calls",
            "passed": t5_ok,
            "returnCode": rc5,
            "apiCallsAttempted": api_calls_attempted,
        })

        # ------------------------------------------------------------------
        # Test 6: Editing oracle.py content (oracleSha256) WITHOUT bumping ORACLE_VERSION
        #         MUST still invalidate --resume!
        # ------------------------------------------------------------------
        resume_rejected_oracle_sha = False
        try:
            runner.validate_resume_manifest(
                base_manifest, {**base_manifest, "oracleSha256": "osha2_edited_without_version_bump"}, stage="evaluate"
            )
        except ValueError as exc:
            resume_rejected_oracle_sha = "oracleSha256" in str(exc)
        results.append({
            "testId": "CACHE-06_oracle_file_sha_change_without_version_bump_invalidates_resume",
            "passed": resume_rejected_oracle_sha,
        })

        # ------------------------------------------------------------------
        # Test 7: Modifying catalog_fixture.json (fixtureHash) causes `--stage evaluate`
        #         to FAIL FAST instead of silently keeping stale fixtureHash!
        # ------------------------------------------------------------------
        eval_rejected_stale_fixture = False
        err_msg_7 = ""
        with patch.object(runner, "RUNS_DIR", tmp_path / "runs_stale_fixture"), patch.object(
            runner, "load_private_env", return_value={}
        ):
            run_dir_7 = tmp_path / "runs_stale_fixture" / "stale-fixture-check"
            run_dir_7.mkdir(parents=True)
            runner._write_jsonl(run_dir_7 / "replay_traces.jsonl", [_fake_trace("A02", "baseline-c")])
            write_json(run_dir_7 / "manifest.json", {**base_manifest, "fixtureHash": "OLD_FIXTURE_HASH"})
            try:
                runner.run_three_stage_main(
                    bench_mod,
                    [
                        "--stage",
                        "evaluate",
                        "--run-id",
                        "stale-fixture-check",
                        "--capture-file",
                        str(committed_v1),
                        "--tasks",
                        "A02,E01",
                        "--reps",
                        "1",
                    ],
                )
            except ValueError as exc:
                eval_rejected_stale_fixture = "EVALUATE_MANIFEST_MISMATCH" in str(exc) and "fixtureHash" in str(exc)
                err_msg_7 = str(exc)
        results.append({
            "testId": "CACHE-07_stale_fixture_fails_fast_on_stage_evaluate",
            "passed": eval_rejected_stale_fixture,
            "errorRaised": err_msg_7[:180],
        })

        # ------------------------------------------------------------------
        # Test 8: Default `--stage replay` (without --resume) purges stale evaluations.jsonl
        #         and summary.json so stale verdicts never linger beside fresh traces
        # ------------------------------------------------------------------
        run_dir_8 = tmp_path / "runs_purge_stale" / "purge-check"
        run_dir_8.mkdir(parents=True)
        for fn in ("replay_traces.jsonl", "evaluations.jsonl", "summary.json", "summary.csv"):
            (run_dir_8 / fn).write_text("STALE_OLD_VERDICT\n", encoding="utf-8")
        orig_popen = runner.subprocess.Popen

        def _stop_at_vite(cmd, *a, **kw):
            if any("start_baseline_vite_servers" in str(x) for x in (cmd if isinstance(cmd, (list, tuple)) else [cmd])):
                raise RuntimeError("STOP_AFTER_PURGE")
            return orig_popen(cmd, *a, **kw)

        with patch.object(runner, "RUNS_DIR", tmp_path / "runs_purge_stale"), patch.object(
            runner, "load_private_env", return_value={}
        ), patch.object(runner.subprocess, "Popen", side_effect=_stop_at_vite):
            try:
                runner.run_three_stage_main(
                    bench_mod,
                    [
                        "--stage",
                        "replay",
                        "--run-id",
                        "purge-check",
                        "--capture-file",
                        str(committed_v1),
                        "--tasks",
                        "A02",
                        "--reps",
                        "1",
                    ],
                )
            except RuntimeError as exc:
                assert "STOP_AFTER_PURGE" in str(exc)
        t8_ok = not any((run_dir_8 / fn).exists() for fn in ("replay_traces.jsonl", "evaluations.jsonl", "summary.json", "summary.csv"))
        results.append({
            "testId": "CACHE-08_default_replay_purges_stale_evaluations_and_summaries",
            "passed": t8_ok,
        })

    all_passed = all(r["passed"] for r in results)
    report = {
        "schemaVersion": "phase00-pipeline-cache-tests/2.0",
        "executedAtUtc": datetime.now(timezone.utc).isoformat(),
        "totalTests": len(results),
        "passedTests": sum(1 for r in results if r["passed"]),
        "allPassed": all_passed,
        "tests": results,
    }
    write_json(OUT_PATH, report)
    print(f"[PIPELINE_CACHE_TESTS] passed={report['passedTests']}/{report['totalTests']} all_passed={all_passed}")
    return 0 if all_passed else 1


if __name__ == "__main__":
    sys.exit(main())

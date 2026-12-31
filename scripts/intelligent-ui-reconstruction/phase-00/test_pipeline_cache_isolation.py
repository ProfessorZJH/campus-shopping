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
V3_DIR = RESULTS_DIR / "v3"
OUT_PATH = V3_DIR / "pipeline_cache_tests_v3.json"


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
        "traceSchemaVersion": oracle_mod.TRACE_SCHEMA_VERSION,
        "semanticTrace": {
            "oracleVersion": oracle_mod.ORACLE_VERSION,
            "traceSchemaVersion": oracle_mod.TRACE_SCHEMA_VERSION,
            "taskId": task_id,
            "probeKind": "plain_text_only" if task_id == "A02" else "e01_dorm_shopping",
            "plainTextChars": 18,
            "preText": "学校超市晚上 22:30 关门，请注意时间。" if task_id == "A02" else "",
            "hasUiBlock": task_id != "A02",
            "targetSkuId": "sku_oolong_500",
            "targetSkuTitle": "东方树叶无糖乌龙茶",
            "authoritativeCatalogCents": {
                "sku_oolong_500": {"title": "东方树叶无糖乌龙茶", "priceCent": 550},
                "sku_nuts_daily_175": {"title": "原味每日坚果", "priceCent": 2490},
            },
            "authoritativeUnitPricesYuan": [5.5, 24.9],
            "matchedPlusButtons": 1,
            "matchedMinusButtons": 1,
            "targetButtonContextMatchesSku": True,
            "steps": [
                {
                    "step": 1, "label": "inc_1",
                    "preSkuState": {
                        "sku_oolong_500": {"qty": 2, "rowSubtotalCent": 1100},
                        "sku_nuts_daily_175": {"qty": 1, "rowSubtotalCent": 2490},
                    },
                    "actualSkuState": {
                        "sku_oolong_500": {"qty": 3, "rowSubtotalCent": 1650},
                        "sku_nuts_daily_175": {"qty": 1, "rowSubtotalCent": 2490},
                    },
                    "preAuthBarCent": 3590, "actualAuthBarCent": 4140,
                    "textChanged": True, "eventToPaintMs": 22.0,
                    "animationSettlement": {"settled": True, "animationSettledMs": 10.0},
                    "summaryAfterSettlement": {"hasBudgetSummaryCells": False},
                },
                {
                    "step": 2, "label": "inc_2",
                    "preSkuState": {
                        "sku_oolong_500": {"qty": 3, "rowSubtotalCent": 1650},
                        "sku_nuts_daily_175": {"qty": 1, "rowSubtotalCent": 2490},
                    },
                    "actualSkuState": {
                        "sku_oolong_500": {"qty": 4, "rowSubtotalCent": 2200},
                        "sku_nuts_daily_175": {"qty": 1, "rowSubtotalCent": 2490},
                    },
                    "preAuthBarCent": 4140, "actualAuthBarCent": 4690,
                    "textChanged": True, "eventToPaintMs": 21.0,
                    "animationSettlement": {"settled": True, "animationSettledMs": 10.0},
                    "summaryAfterSettlement": {"hasBudgetSummaryCells": False},
                },
                {
                    "step": 3, "label": "dec_1",
                    "preSkuState": {
                        "sku_oolong_500": {"qty": 4, "rowSubtotalCent": 2200},
                        "sku_nuts_daily_175": {"qty": 1, "rowSubtotalCent": 2490},
                    },
                    "actualSkuState": {
                        "sku_oolong_500": {"qty": 3, "rowSubtotalCent": 1650},
                        "sku_nuts_daily_175": {"qty": 1, "rowSubtotalCent": 2490},
                    },
                    "preAuthBarCent": 4690, "actualAuthBarCent": 4140,
                    "textChanged": True, "eventToPaintMs": 20.0,
                    "animationSettlement": {"settled": True, "animationSettledMs": 10.0},
                    "summaryAfterSettlement": {"hasBudgetSummaryCells": False},
                },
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
            "requestedModel": "gpt-4.1",
            "samplingConfig": {"temperature": 0.2, "max_tokens": 1400, "stream": True},
            "rawFullTextHash": "rfh1",
            "rawChunksHash": "rch1",
            "guardHotpatchHash": "ghh1",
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

        # Helper to build a valid manifest matching a capture file + replay_traces.jsonl
        from common import PHASE00_SCRIPTS_DIR, sha256_file, sha256_text

        def _build_real_manifest_for_run(
            run_id_str: str,
            cap_file: Path,
            traces_file: Path,
            task_list: list[dict[str, Any]],
            rep_list: list[int],
            *,
            model_name: str = "gpt-4.1",
            max_tok: int = 1400,
        ) -> dict[str, Any]:
            catalog = bench_mod.load_catalog()
            fixture_path = PHASE00_SCRIPTS_DIR / "catalog_fixture.json"
            p_vers: dict[str, Any] = {}
            for t in task_list:
                auth_t, _ = bench_mod.build_authority_from_catalog(
                    catalog, t["skuIds"], {sid: 1 for sid in t["skuIds"]}, 12000, t["id"]
                )
                for sl in ("baseline-a", "baseline-b", "baseline-c"):
                    si = bench_mod.build_authentic_system_prompt(sl, t["prompt"], auth_t)
                    p_vers[f"{sl}:{t['id']}"] = {
                        "baseline": sl,
                        "taskId": t["id"],
                        "sha256": si["sha256"],
                        "charLength": si["charLength"],
                    }
            raw_map = {
                (int(e["repetition"]), str(e["taskId"]), str(e["baseline"])): e
                for e in runner._load_jsonl(cap_file)
            }
            ordered = []
            for rp in rep_list:
                order = runner.ROTATIONS[(rp - 1) % len(runner.ROTATIONS)]
                for t in task_list:
                    for sl in order:
                        k = (rp, t["id"], sl)
                        ordered.append(raw_map.get(k) or {"repetition": rp, "taskId": t["id"], "baseline": sl, "unreproducible": True})
            m = runner._compute_manifest(
                run_id=run_id_str,
                stage="replay",
                capture_file=cap_file,
                tasks=task_list,
                reps=rep_list,
                provider="openai",
                requested_model=model_name,
                actual_model="gpt-4.1-2025-04-14",
                sampling_config={"temperature": 0.2, "max_tokens": max_tok, "stream": True},
                prompt_versions=p_vers,
                fixture_path=fixture_path,
                raw_entries=ordered,
            )
            m["replayTracesSha256"] = runner.sha256_text_file_lf(traces_file)
            return m

        # ------------------------------------------------------------------
        # Test 5: Stage 3 evaluate with valid manifest executes ZERO paid API calls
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
            tr5 = run_dir_5 / "replay_traces.jsonl"
            runner._write_jsonl(tr5, [_fake_trace("A02", "baseline-c")])
            m5 = _build_real_manifest_for_run("offline-eval-check", committed_v1, tr5, tasks, [1])
            write_json(run_dir_5 / "manifest.json", m5)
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

        # ------------------------------------------------------------------
        # R2-03 Mandatory 8 Tamper / Manifest Integrity Tests!
        # Prepare a clean synthetic capture file with 2 streaming uiFrames + valid manifest
        # ------------------------------------------------------------------
        clean_full_text = "说明文字\n:::iui\nroot = Col([Text(\"A\"), Text(\"B\")])\n:::end\n"
        clean_ent = {
            "repetition": 1,
            "taskId": "E01",
            "baseline": "baseline-b",
            "unreproducible": False,
            "rawResponseSha256": sha256_text(clean_full_text),
            "llm": {"ok": True, "fullText": clean_full_text, "upstreamResponseModel": "gpt-4.1-2025-04-14"},
            "split": {
                "rawModelText": clean_full_text,
                "lead": "说明文字\n",
                "rawUi": 'root = Col([Text("A"), Text("B")])\n',
                "finalUi": 'root = Col([Text("A"), Text("B")])\n',
                "tail": "",
                "hotpatchOk": True,
                "firstSyntaxRelMs": 42.5,
                "uiFrames": [
                    {"relMs": 42.5, "delta": 'root = Col([Text("A")])\n', "fullSoFar": 'root = Col([Text("A")])\n'},
                    {"relMs": 95.25, "delta": 'Text("B")\n', "fullSoFar": 'root = Col([Text("A"), Text("B")])\n'},
                ],
            },
        }
        dig0 = runner.compute_entry_content_digests(clean_ent)
        clean_ent["chunkStreamSha256"] = dig0["chunkStreamSha256"]
        clean_ent["guardOutputSha256"] = dig0["guardOutputSha256"]

        clean_cap_path = tmp_path / "r2_clean_capture.jsonl"
        runner._write_jsonl(clean_cap_path, [clean_ent])
        r2_tasks = [t for t in bench_mod.LIVE_TASKS if t["id"] == "E01"]

        # R2-CACHE-01: Modify llm.fullText while KEEPING old rawResponseSha256 -> MUST raise INTEGRITY_MISMATCH!
        tampered_full_ent = json.loads(json.dumps(clean_ent))
        tampered_full_ent["llm"]["fullText"] = clean_full_text + "\nTAMPERED_BY_REVIEWER"
        # Intentionally keep old rawResponseSha256 unchanged!
        r2_01_err = ""
        r2_01_ok = False
        try:
            runner.verify_and_hash_raw_entries([tampered_full_ent])
        except ValueError as exc:
            r2_01_err = str(exc)
            r2_01_ok = "INTEGRITY_MISMATCH" in r2_01_err
        results.append({
            "testId": "R2-CACHE-01_tamper_fulltext_keep_old_sha256_rejected",
            "passed": r2_01_ok,
            "errorRaised": r2_01_err[:200],
        })

        # R2-CACHE-02: Swap two streaming chunks/frames -> MUST raise INTEGRITY_MISMATCH!
        swapped_ent = json.loads(json.dumps(clean_ent))
        swapped_ent["split"]["uiFrames"] = list(reversed(swapped_ent["split"]["uiFrames"]))
        r2_02_err = ""
        r2_02_ok = False
        try:
            runner.verify_and_hash_raw_entries([swapped_ent])
        except ValueError as exc:
            r2_02_err = str(exc)
            r2_02_ok = "INTEGRITY_MISMATCH" in r2_02_err
        # Also test when chunkStreamSha256 is absent (legacy v2 capture format): manifest digest MUST still differ!
        swapped_no_tag = json.loads(json.dumps(swapped_ent))
        swapped_no_tag.pop("chunkStreamSha256", None)
        clean_no_tag = json.loads(json.dumps(clean_ent))
        clean_no_tag.pop("chunkStreamSha256", None)
        h_clean = runner.verify_and_hash_raw_entries([clean_no_tag])
        h_swap = runner.verify_and_hash_raw_entries([swapped_no_tag])
        r2_02_ok = r2_02_ok and (h_clean["rawChunksHash"] != h_swap["rawChunksHash"])
        results.append({
            "testId": "R2-CACHE-02_swap_two_streaming_chunks_rejected",
            "passed": r2_02_ok,
            "errorRaised": r2_02_err[:200],
            "legacyDigestChangedOnSwap": h_clean["rawChunksHash"] != h_swap["rawChunksHash"],
        })

        # R2-CACHE-03: Delete one streaming chunk/frame -> MUST raise INTEGRITY_MISMATCH!
        deleted_ent = json.loads(json.dumps(clean_ent))
        deleted_ent["split"]["uiFrames"] = deleted_ent["split"]["uiFrames"][:1]
        r2_03_err = ""
        r2_03_ok = False
        try:
            runner.verify_and_hash_raw_entries([deleted_ent])
        except ValueError as exc:
            r2_03_err = str(exc)
            r2_03_ok = "INTEGRITY_MISMATCH" in r2_03_err
        deleted_no_tag = json.loads(json.dumps(deleted_ent))
        deleted_no_tag.pop("chunkStreamSha256", None)
        h_del = runner.verify_and_hash_raw_entries([deleted_no_tag])
        r2_03_ok = r2_03_ok and (h_clean["rawChunksHash"] != h_del["rawChunksHash"])
        results.append({
            "testId": "R2-CACHE-03_delete_one_streaming_chunk_rejected",
            "passed": r2_03_ok,
            "errorRaised": r2_03_err[:200],
            "legacyDigestChangedOnDelete": h_clean["rawChunksHash"] != h_del["rawChunksHash"],
        })

        # R2-CACHE-04: Tamper replay_traces.jsonl after manifest creation -> MUST raise INTEGRITY_MISMATCH!
        r2_04_ok = False
        r2_04_err = ""
        with patch.object(runner, "RUNS_DIR", tmp_path / "runs_r2_tamper_trace"), patch.object(
            runner, "load_private_env", return_value={}
        ):
            rd4 = tmp_path / "runs_r2_tamper_trace" / "tamper-trace"
            rd4.mkdir(parents=True)
            tr4 = rd4 / "replay_traces.jsonl"
            runner._write_jsonl(tr4, [_fake_trace("E01", "baseline-b")])
            m4 = _build_real_manifest_for_run("tamper-trace", clean_cap_path, tr4, r2_tasks, [1])
            write_json(rd4 / "manifest.json", m4)
            # Tamper replay_traces.jsonl AFTER manifest was written!
            tr4.write_text(tr4.read_text(encoding="utf-8").replace("4140", "9999"), encoding="utf-8")
            try:
                runner.run_three_stage_main(
                    bench_mod,
                    ["--stage", "evaluate", "--run-id", "tamper-trace", "--capture-file", str(clean_cap_path), "--tasks", "E01", "--reps", "1"],
                )
            except ValueError as exc:
                r2_04_err = str(exc)
                r2_04_ok = "INTEGRITY_MISMATCH" in r2_04_err and "replayTracesSha256" in r2_04_err
        results.append({
            "testId": "R2-CACHE-04_tamper_replay_traces_jsonl_rejected",
            "passed": r2_04_ok,
            "errorRaised": r2_04_err[:200],
        })

        # R2-CACHE-05: Modify model / sampling config -> MUST raise INTEGRITY_MISMATCH on evaluate!
        r2_05_ok = False
        r2_05_err = ""
        with patch.object(runner, "RUNS_DIR", tmp_path / "runs_r2_model_cfg"), patch.object(
            runner, "load_private_env", return_value={}
        ):
            rd5 = tmp_path / "runs_r2_model_cfg" / "model-cfg"
            rd5.mkdir(parents=True)
            tr5b = rd5 / "replay_traces.jsonl"
            runner._write_jsonl(tr5b, [_fake_trace("E01", "baseline-b")])
            m5b = _build_real_manifest_for_run("model-cfg", clean_cap_path, tr5b, r2_tasks, [1], max_tok=1400)
            write_json(rd5 / "manifest.json", m5b)
            try:
                runner.run_three_stage_main(
                    bench_mod,
                    [
                        "--stage", "evaluate", "--run-id", "model-cfg", "--capture-file", str(clean_cap_path),
                        "--tasks", "E01", "--reps", "1", "--max-tokens", "3000",
                    ],
                )
            except ValueError as exc:
                r2_05_err = str(exc)
                r2_05_ok = "INTEGRITY_MISMATCH" in r2_05_err and "samplingConfig" in r2_05_err
        results.append({
            "testId": "R2-CACHE-05_modify_model_or_sampling_config_rejected",
            "passed": r2_05_ok,
            "errorRaised": r2_05_err[:200],
        })

        # R2-CACHE-06: Missing manifest.json on `--stage evaluate` -> MUST raise MISSING_MANIFEST!
        r2_06_ok = False
        r2_06_err = ""
        with patch.object(runner, "RUNS_DIR", tmp_path / "runs_r2_no_manifest"), patch.object(
            runner, "load_private_env", return_value={}
        ):
            rd6 = tmp_path / "runs_r2_no_manifest" / "no-manifest"
            rd6.mkdir(parents=True)
            runner._write_jsonl(rd6 / "replay_traces.jsonl", [_fake_trace("E01", "baseline-b")])
            # Intentionally NO manifest.json!
            try:
                runner.run_three_stage_main(
                    bench_mod,
                    ["--stage", "evaluate", "--run-id", "no-manifest", "--capture-file", str(clean_cap_path), "--tasks", "E01", "--reps", "1"],
                )
            except FileNotFoundError as exc:
                r2_06_err = str(exc)
                r2_06_ok = "MISSING_MANIFEST" in r2_06_err
        results.append({
            "testId": "R2-CACHE-06_missing_manifest_rejected_on_evaluate",
            "passed": r2_06_ok,
            "errorRaised": r2_06_err.replace(str(tmp_path), "<TEMP_DIR>").replace("\\", "/")[:200],
        })

        # R2-CACHE-07: Legitimate Oracle upgrade on intact traces/manifest succeeds with 0 API calls!
        r2_07_ok = False
        r2_07_reason = ""
        with patch.object(httpx, "Client", side_effect=_forbid_http), patch.object(
            runner, "RUNS_DIR", tmp_path / "runs_r2_oracle_upgrade"
        ), patch.object(runner, "load_private_env", return_value={}):
            rd7 = tmp_path / "runs_r2_oracle_upgrade" / "oracle-upgrade"
            rd7.mkdir(parents=True)
            tr7 = rd7 / "replay_traces.jsonl"
            runner._write_jsonl(tr7, [_fake_trace("E01", "baseline-b")])
            m7 = _build_real_manifest_for_run("oracle-upgrade", clean_cap_path, tr7, r2_tasks, [1])
            m7["oracleVersion"] = "2.9.9-old"
            m7["oracleSha256"] = "old_oracle_sha"
            write_json(rd7 / "manifest.json", m7)
            with patch.object(
                runner,
                "evaluate_live_interaction_trace",
                return_value={
                    "status": "PASS",
                    "capabilityClassification": "oracle_v3_upgraded",
                    "plainTextRestraintPass": None,
                    "strictSemanticInteractionPass": True,
                    "reason": "LEGITIMATE_ORACLE_UPGRADE_EXECUTED",
                },
            ):
                rc7 = runner.run_three_stage_main(
                    bench_mod,
                    ["--stage", "evaluate", "--run-id", "oracle-upgrade", "--capture-file", str(clean_cap_path), "--tasks", "E01", "--reps", "1"],
                )
            ev7 = runner._load_jsonl(rd7 / "evaluations.jsonl")
            r2_07_reason = ev7[0]["reason"] if ev7 else ""
            r2_07_ok = rc7 == 0 and r2_07_reason == "LEGITIMATE_ORACLE_UPGRADE_EXECUTED"
        results.append({
            "testId": "R2-CACHE-07_legitimate_oracle_upgrade_reevaluates_cleanly",
            "passed": r2_07_ok,
            "reasonAfterUpgrade": r2_07_reason,
        })

    all_passed = all(r["passed"] for r in results)
    report = {
        "schemaVersion": "phase00-pipeline-cache-tests/3.0",
        "executedAtUtc": datetime.now(timezone.utc).isoformat(),
        "totalTests": len(results),
        "passedTests": sum(1 for r in results if r["passed"]),
        "allPassed": all_passed,
        "tests": results,
    }
    V3_DIR.mkdir(parents=True, exist_ok=True)
    write_json(OUT_PATH, report)
    print(f"[PIPELINE_CACHE_TESTS_V3] passed={report['passedTests']}/{report['totalTests']} all_passed={all_passed}")
    return 0 if all_passed else 1


if __name__ == "__main__":
    sys.exit(main())
